'use strict';
const { createTransport, MailError } = require('./transports');
const templates = require('./templates');
const { nowIso } = require('../util');

// Délais entre deux tentatives : 1 min, 5 min, 15 min, 1 h, 6 h — puis abandon (statut « failed »).
const RETRY_DELAYS_MIN = [1, 5, 15, 60, 360];
const MAX_ATTEMPTS = RETRY_DELAYS_MIN.length + 1;
const BATCH = 20;

/**
 * File d'envoi des e-mails (« outbox » transactionnelle).
 *
 * Les e-mails sont INSÉRÉS en base dans la même transaction que le changement d'état de la
 * commande (payée, expédiée, remboursée) : impossible d'avoir une commande payée sans e-mail
 * prévu, ni un e-mail pour une commande dont la mise à jour a échoué. L'envoi réel se fait
 * ensuite, hors transaction, avec relances automatiques. La contrainte UNIQUE
 * (commande, type, destinataire) garantit qu'un webhook rejoué n'envoie jamais de doublon.
 */
function createMailer(ctx, { transport: injected } = {}) {
  const { db, config, log } = ctx;
  const mail = config.mail;
  const transport = injected || createTransport(mail, { fetchImpl: ctx.fetchImpl, log });
  const plain = (row) => (row ? { ...row } : null);

  // ------------------------------------------------------------ mise en file

  function orderData(orderId) {
    const order = plain(db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId));
    if (!order) return null;
    const items = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(orderId).map(plain);
    const payment = plain(db.prepare(
      "SELECT provider, method_details FROM payments WHERE order_id = ? AND status IN ('succeeded','refunded') ORDER BY updated_at DESC LIMIT 1"
    ).get(orderId));
    return { config, order, items, payment };
  }

  /** À appeler DANS la transaction qui change l'état de la commande. Idempotent. */
  function enqueue(kind, orderId, recipient, { replyTo = mail.replyTo } = {}) {
    const data = orderData(orderId);
    if (!data || !recipient) return false;
    const { subject, html, text } = templates.render(kind, data);
    const r = db.prepare(
      `INSERT INTO emails (order_id, kind, recipient, reply_to, subject, html, text, status, next_attempt_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
       ON CONFLICT (order_id, kind, recipient) DO NOTHING`
    ).run(orderId, kind, recipient.toLowerCase(), replyTo || '', subject, html, text, nowIso());
    if (r.changes > 0) scheduleFlush();
    return r.changes > 0;
  }

  /**
   * Ces appels ont lieu PENDANT la transaction du paiement : une erreur ici (modèle défaillant…)
   * ne doit jamais annuler la validation de la commande. Elle est journalisée et signalée sur la commande.
   */
  function safeEnqueue(kind, orderId, recipient, options) {
    try {
      return enqueue(kind, orderId, recipient, options);
    } catch (err) {
      log.error(`E-mail ${kind} pour la commande ${orderId} non préparé :`, err);
      try {
        db.prepare("UPDATE orders SET note = trim(note || char(10) || ?, char(10)) WHERE id = ?")
          .run(`[${nowIso()}] E-mail « ${templates.KIND_LABELS[kind] || kind} » non préparé : ${String(err.message).slice(0, 200)}`, orderId);
      } catch { /* la note est un bonus : ne jamais bloquer */ }
      return false;
    }
  }

  const events = {
    orderPaid(orderId) {
      const order = db.prepare('SELECT customer_email FROM orders WHERE id = ?').get(orderId);
      if (!order) return;
      safeEnqueue('order_confirmation', orderId, order.customer_email);
      // Les réponses à la notification marchand partent directement chez le client.
      for (const address of mail.notify) safeEnqueue('merchant_new_order', orderId, address, { replyTo: order.customer_email });
    },
    orderShipped(orderId) {
      const order = db.prepare('SELECT customer_email FROM orders WHERE id = ?').get(orderId);
      if (order) safeEnqueue('order_shipped', orderId, order.customer_email);
    },
    orderRefunded(orderId) {
      const order = db.prepare('SELECT customer_email FROM orders WHERE id = ?').get(orderId);
      if (order) safeEnqueue('order_refunded', orderId, order.customer_email);
    },
  };

  // ------------------------------------------------------------ envoi

  const fromHeader = () => ({ name: mail.fromName, email: mail.from });

  /** Réserve un e-mail (pending → sending) ; renvoie null s'il a été pris entre-temps. */
  function claim(id) {
    const r = db.prepare(
      "UPDATE emails SET status = 'sending', attempts = attempts + 1 WHERE id = ? AND status = 'pending'"
    ).run(id);
    return r.changes ? plain(db.prepare('SELECT * FROM emails WHERE id = ?').get(id)) : null;
  }

  async function deliver(email) {
    if (transport.disabled) {
      db.prepare("UPDATE emails SET status = 'skipped', last_error = ? WHERE id = ?")
        .run(`Non envoyé : ${transport.reason}.`, email.id);
      return 'skipped';
    }
    try {
      const { messageId } = await transport.send({
        from: fromHeader(), to: email.recipient, replyTo: email.reply_to, subject: email.subject, html: email.html, text: email.text,
      });
      db.prepare("UPDATE emails SET status = 'sent', sent_at = ?, last_error = '', provider_message_id = ? WHERE id = ?")
        .run(nowIso(), messageId ? String(messageId).slice(0, 200) : null, email.id);
      log.info(`E-mail ${email.kind} envoyé à ${email.recipient}`);
      return 'sent';
    } catch (err) {
      const message = String(err.message || err).slice(0, 500);
      const giveUp = err.permanent || email.attempts >= MAX_ATTEMPTS;
      if (giveUp) {
        db.prepare("UPDATE emails SET status = 'failed', last_error = ? WHERE id = ?").run(message, email.id);
        log.error(`E-mail ${email.kind} pour ${email.recipient} abandonné après ${email.attempts} tentative(s) : ${message}`);
        return 'failed';
      }
      const delay = RETRY_DELAYS_MIN[email.attempts - 1] * 60_000;
      db.prepare("UPDATE emails SET status = 'pending', last_error = ?, next_attempt_at = ? WHERE id = ?")
        .run(message, new Date(Date.now() + delay).toISOString(), email.id);
      log.warn(`E-mail ${email.kind} pour ${email.recipient} : échec (tentative ${email.attempts}), nouvel essai dans ${delay / 60_000} min — ${message}`);
      return 'retry';
    }
  }

  let running = null;
  let again = false;

  /** Envoie les e-mails dus. Un seul envoi à la fois ; un appel pendant un envoi relance un tour ensuite. */
  function flush() {
    if (running) { again = true; return running; }
    running = (async () => {
      const totals = { sent: 0, failed: 0, retry: 0, skipped: 0 };
      do {
        again = false;
        const due = db.prepare(
          "SELECT id FROM emails WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT ?"
        ).all(nowIso(), BATCH);
        for (const { id } of due) {
          const email = claim(id);
          if (email) totals[await deliver(email)] += 1;
        }
        if (due.length === BATCH) again = true;
      } while (again);
      return totals;
    })().finally(() => { running = null; });
    return running;
  }

  let scheduled = false;
  /** Envoi différé au prochain tour de boucle : après le COMMIT de la transaction en cours. */
  function scheduleFlush() {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      flush().catch((err) => log.error('Envoi des e-mails :', err));
    });
  }

  /** Au démarrage : un envoi interrompu par un arrêt brutal repart dans la file. */
  function recover() {
    return db.prepare("UPDATE emails SET status = 'pending', next_attempt_at = ? WHERE status = 'sending'").run(nowIso()).changes;
  }

  // ------------------------------------------------------------ administration

  const SUMMARY = 'id, order_id, kind, recipient, subject, status, attempts, last_error, created_at, next_attempt_at, sent_at';
  const withLabel = (row) => ({ ...row, kindLabel: templates.KIND_LABELS[row.kind] || row.kind });

  return {
    transport,
    events,
    enqueue,
    flush,
    recover,
    scheduleFlush,
    get: (id) => plain(db.prepare('SELECT * FROM emails WHERE id = ?').get(id)),
    listForOrder: (orderId) => db.prepare(`SELECT ${SUMMARY} FROM emails WHERE order_id = ? ORDER BY id`).all(orderId).map(withLabel),

    /** Remet un e-mail dans la file (après correction de la configuration, par exemple) et l'envoie. */
    async resend(id) {
      const r = db.prepare(
        "UPDATE emails SET status = 'pending', attempts = 0, last_error = '', next_attempt_at = ? WHERE id = ? AND status != 'sending'"
      ).run(nowIso(), id);
      if (r.changes) await flush();
      const email = db.prepare(`SELECT ${SUMMARY} FROM emails WHERE id = ?`).get(id);
      return email ? withLabel(email) : null;
    },

    /** Envoi immédiat d'un e-mail de test ; l'erreur éventuelle est renvoyée telle quelle à l'administrateur. */
    async sendTest(to) {
      if (transport.disabled) throw new MailError(`Envoi d’e-mails non configuré : ${transport.reason}.`);
      const { subject, html, text } = templates.testEmail({ config, transportLabel: transport.label });
      return transport.send({ from: fromHeader(), to, replyTo: mail.replyTo, subject, html, text });
    },

    status() {
      const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM emails GROUP BY status').all().map((r) => [r.status, r.n]));
      return {
        transport: transport.name,
        label: transport.label,
        enabled: !transport.disabled,
        reason: transport.disabled ? transport.reason : '',
        from: transport.disabled ? '' : mail.from,
        notify: mail.notify,
        counts: { pending: counts.pending || 0, sending: counts.sending || 0, sent: counts.sent || 0, failed: counts.failed || 0, skipped: counts.skipped || 0 },
      };
    },
  };
}

module.exports = { createMailer, RETRY_DELAYS_MIN, MAX_ATTEMPTS };
