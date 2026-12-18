'use strict';
const { transaction } = require('../db');
const { AppError, randomToken, nowIso } = require('../util');

const OPEN = new Set(['created', 'pending']);
const SYNC_THROTTLE_MS = 4000;

/**
 * Orchestrateur des paiements, indépendant du prestataire.
 *
 * Chaque prestataire (« provider ») expose la même interface :
 *   createCheckout({ order, items, payment, urls }) -> { providerRef, checkoutUrl }
 *   parseWebhook({ rawBody, headers })              -> [événement normalisé]   (vérifie la signature)
 *   retrieveStatus(payment)                         -> événement normalisé     (optionnel)
 *   expireCheckout(payment)                         -> void                     (optionnel)
 *   refund(payment)                                 -> void                     (optionnel)
 *
 * Événement normalisé : { id, type, providerRef, providerPaymentId?, amount?, currency?, methodDetails?, failureReason?, raw? }
 * avec type ∈ succeeded | failed | cancelled | expired | refunded | pending.
 */
function createPayments({ db, config, orders, providers, log }) {
  const plain = (row) => (row ? { ...row } : null);
  const getPayment = (id) => plain(db.prepare('SELECT * FROM payments WHERE id = ?').get(id));
  const latestPayment = (orderId) =>
    plain(db.prepare('SELECT * FROM payments WHERE order_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(orderId));

  function updatePayment(id, fields) {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE payments SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => fields[k]), nowIso(), id);
  }

  /** Lance le paiement d'une commande auprès du prestataire choisi et renvoie l'URL de paiement. */
  async function startCheckout(order, providerName) {
    const provider = providers.get(providerName);
    if (!provider) throw new AppError(400, 'Moyen de paiement indisponible.');
    const payment = {
      id: `pay_${randomToken(12)}`,
      order_id: order.id,
      provider: provider.name,
      status: 'created',
      amount: order.total,
      currency: order.currency,
    };
    db.prepare('INSERT INTO payments (id, order_id, provider, status, amount, currency) VALUES (?, ?, ?, ?, ?, ?)')
      .run(payment.id, payment.order_id, payment.provider, payment.status, payment.amount, payment.currency);

    const urls = {
      success: `${config.baseUrl}/commande?id=${order.id}`,
      cancel: `${config.baseUrl}/commande?id=${order.id}&retour=annule`,
      notify: `${config.baseUrl}/webhooks/${provider.name}`,
    };
    try {
      const { providerRef, checkoutUrl } = await provider.createCheckout({ order, items: orders.getItems(order.id), payment, urls });
      updatePayment(payment.id, { provider_ref: providerRef, checkout_url: checkoutUrl, status: 'pending' });
      log.info(`Paiement ${payment.id} créé chez ${provider.name} pour ${order.reference}`);
      return checkoutUrl;
    } catch (err) {
      log.error(`Échec de création du paiement ${provider.name} pour ${order.reference} :`, err.message);
      transaction(db, () => {
        updatePayment(payment.id, { status: 'failed', failure_reason: String(err.message).slice(0, 300) });
        orders.close(order.id, 'failed');
      });
      if (err instanceof AppError) throw err;
      throw new AppError(502, 'Le service de paiement est momentanément indisponible. Merci de réessayer dans quelques instants.');
    }
  }

  /**
   * Applique un changement d'état (issu d'un webhook ou d'une synchronisation) à un paiement
   * et à sa commande. Idempotent et tolérant aux événements reçus dans le désordre.
   */
  function applyUpdate(paymentId, update) {
    return transaction(db, () => {
      const payment = getPayment(paymentId);
      if (!payment) return { changed: false, reason: 'paiement inconnu' };
      const order = orders.get(payment.order_id);
      const { type } = update;

      if (type === 'succeeded') {
        if (payment.status === 'succeeded' || payment.status === 'refunded') return { changed: false };
        const amountMismatch = update.amount != null && Number(update.amount) !== payment.amount;
        const currencyMismatch = update.currency && String(update.currency).toUpperCase() !== payment.currency;
        if (amountMismatch || currencyMismatch) {
          const reason = `Montant reçu incohérent : ${update.amount} ${update.currency || ''} au lieu de ${payment.amount} ${payment.currency}.`;
          updatePayment(payment.id, { status: 'failed', failure_reason: reason });
          orders.addNote(order.id, `ALERTE — ${reason} Commande non validée automatiquement.`);
          log.warn(`Paiement ${payment.id} : ${reason}`);
          return { changed: true, anomaly: true };
        }
        updatePayment(payment.id, {
          status: 'succeeded',
          provider_payment_id: update.providerPaymentId || payment.provider_payment_id,
          method_details: update.methodDetails || payment.method_details,
          failure_reason: '',
        });
        orders.markPaid(order.id);
        log.info(`Paiement ${payment.id} confirmé — commande ${order.reference} payée`);
        return { changed: true };
      }

      if (type === 'failed' || type === 'cancelled' || type === 'expired') {
        if (!OPEN.has(payment.status)) return { changed: false };
        updatePayment(payment.id, { status: type, failure_reason: update.failureReason || '' });
        // On ne clôture la commande que si ce paiement est bien le dernier tenté pour elle.
        if (order.status === 'pending' && latestPayment(order.id)?.id === payment.id) {
          orders.close(order.id, type);
        }
        return { changed: true };
      }

      if (type === 'refunded') {
        if (payment.status === 'refunded') return { changed: false };
        updatePayment(payment.id, { status: 'refunded' });
        orders.markRefunded(order.id);
        return { changed: true };
      }

      if (type === 'pending' && payment.status === 'created') {
        updatePayment(payment.id, { status: 'pending' });
        return { changed: true };
      }
      return { changed: false };
    });
  }

  /** Enregistre un événement de webhook (une seule fois) puis l'applique. */
  function recordEvent(providerName, event) {
    return transaction(db, () => {
      const inserted = db.prepare(
        `INSERT INTO payment_events (provider, event_id, type, provider_ref, payload) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (provider, event_id) DO NOTHING`
      ).run(providerName, String(event.id), event.type, event.providerRef ?? null, JSON.stringify(event.raw ?? null).slice(0, 8000));
      if (inserted.changes === 0) return { event: event.id, outcome: 'duplicate' };

      const payment = db.prepare('SELECT id FROM payments WHERE provider = ? AND provider_ref = ?').get(providerName, String(event.providerRef ?? ''));
      let outcome = 'ignored';
      if (payment) {
        const result = applyUpdate(payment.id, event);
        outcome = result.anomaly ? 'anomaly' : result.changed ? 'applied' : 'no-change';
      }
      db.prepare('UPDATE payment_events SET payment_id = ?, outcome = ? WHERE id = ?')
        .run(payment?.id ?? null, outcome, inserted.lastInsertRowid);
      return { event: event.id, outcome };
    });
  }

  async function handleWebhook(providerName, { rawBody, headers }) {
    const provider = providers.get(providerName);
    if (!provider || typeof provider.parseWebhook !== 'function') throw new AppError(404, 'Prestataire inconnu.');
    const events = await provider.parseWebhook({ rawBody, headers });
    return events.map((event) => recordEvent(provider.name, event));
  }

  /** Interroge le prestataire (filet de sécurité si un webhook est perdu ou injoignable). */
  async function syncPayment(payment, { force = false } = {}) {
    const provider = providers.get(payment.provider);
    if (!provider?.retrieveStatus || !payment.provider_ref || !OPEN.has(payment.status)) return payment;
    if (!force && payment.last_synced_at && Date.now() - Date.parse(payment.last_synced_at) < SYNC_THROTTLE_MS) return payment;
    db.prepare('UPDATE payments SET last_synced_at = ? WHERE id = ?').run(nowIso(), payment.id);
    const status = await provider.retrieveStatus(payment);
    if (status && status.type !== 'pending') applyUpdate(payment.id, status);
    return getPayment(payment.id);
  }

  async function syncOrder(orderId, options) {
    const payment = latestPayment(orderId);
    if (payment) await syncPayment(payment, options);
    return orders.get(orderId);
  }

  /** Expire les commandes non payées dans le délai imparti et libère leur stock. */
  async function expireOverdueOrders() {
    let expired = 0;
    for (const orderId of orders.listOverdue()) {
      const payment = latestPayment(orderId);
      const provider = payment && providers.get(payment.provider);
      try {
        if (payment) await syncPayment(payment, { force: true });
        if (orders.get(orderId).status !== 'pending') continue;
        if (provider?.expireCheckout && payment.provider_ref) {
          try {
            await provider.expireCheckout(payment);
          } catch (err) {
            // Le paiement vient peut-être d'aboutir : on revérifie avant d'expirer.
            log.warn(`Expiration refusée par ${provider.name} pour ${payment.id} : ${err.message}`);
            await syncPayment(getPayment(payment.id), { force: true });
            if (orders.get(orderId).status !== 'pending') continue;
          }
        }
        transaction(db, () => {
          const fresh = payment && getPayment(payment.id);
          if (fresh && OPEN.has(fresh.status)) updatePayment(fresh.id, { status: 'expired' });
          if (orders.close(orderId, 'expired')?.status === 'expired') expired += 1;
        });
      } catch (err) {
        log.error(`Expiration de la commande ${orderId} impossible :`, err.message);
      }
    }
    return expired;
  }

  async function refundOrder(orderId, { manual = false } = {}) {
    const order = orders.get(orderId);
    if (!order) throw new AppError(404, 'Commande introuvable.');
    if (!['paid', 'shipped'].includes(order.status)) throw new AppError(409, 'Seule une commande payée ou expédiée peut être remboursée.');
    const payment = plain(db.prepare("SELECT * FROM payments WHERE order_id = ? AND status = 'succeeded' ORDER BY created_at DESC LIMIT 1").get(orderId));
    if (!payment) throw new AppError(409, 'Aucun paiement réussi trouvé pour cette commande.');
    const provider = providers.get(payment.provider);
    if (!manual) {
      if (!provider?.refund) {
        throw new AppError(400, `Le remboursement automatique n’est pas disponible pour « ${payment.provider} ». Remboursez depuis l’espace du prestataire puis marquez la commande comme remboursée.`);
      }
      await provider.refund(payment);
    }
    applyUpdate(payment.id, { type: 'refunded' });
    orders.addNote(orderId, manual ? 'Commande marquée remboursée manuellement.' : `Remboursement effectué via ${payment.provider}.`);
    return orders.get(orderId);
  }

  return {
    startCheckout,
    handleWebhook,
    applyUpdate,
    syncPayment,
    syncOrder,
    expireOverdueOrders,
    refundOrder,
    latestPayment,
    getPayment,
    listForOrder: (orderId) => db.prepare('SELECT * FROM payments WHERE order_id = ? ORDER BY created_at, rowid').all(orderId).map(plain),
    listEventsForOrder: (orderId) => db.prepare(
      `SELECT e.provider, e.event_id, e.type, e.outcome, e.received_at FROM payment_events e
       JOIN payments p ON p.id = e.payment_id WHERE p.order_id = ? ORDER BY e.id`
    ).all(orderId).map(plain),
  };
}

module.exports = { createPayments };
