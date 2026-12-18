'use strict';
const crypto = require('node:crypto');
const { AppError, WebhookError, randomToken, nowIso } = require('../util');

/**
 * Passerelle de paiement de TEST intégrée.
 * Elle se comporte comme un vrai prestataire : session de paiement, page hébergée,
 * webhook signé (HMAC-SHA256 horodaté) avec relances, remboursements.
 * Aucune donnée de carte n'est conservée : seuls la marque et les 4 derniers chiffres le sont.
 */

const SIGNATURE_HEADER = 'x-sandbox-signature';
const SIGNATURE_TOLERANCE_S = 300;
const RETRY_DELAYS_MS = [2_000, 10_000, 30_000];

const TEST_CARDS = {
  '4242424242424242': { ok: true, brand: 'Visa' },
  '5555555555554444': { ok: true, brand: 'Mastercard' },
  '4000000000000002': { ok: false, reason: 'Carte refusée par la banque émettrice.' },
  '4000000000009995': { ok: false, reason: 'Fonds insuffisants.' },
  '4000000000000069': { ok: false, reason: 'Carte expirée.' },
};
const OPERATORS = { orange: 'Orange Money', mtn: 'MTN MoMo', moov: 'Moov Money', wave: 'Wave' };
const TEST_OTP = '123456';

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

function simulateCard({ number, expiry, cvc } = {}) {
  const digits = String(number ?? '').replace(/[\s-]/g, '');
  if (!/^\d{12,19}$/.test(digits) || !luhn(digits)) return { ok: false, reason: 'Numéro de carte invalide.' };
  const m = /^\s*(\d{2})\s*\/\s*(\d{2})\s*$/.exec(String(expiry ?? ''));
  if (!m || Number(m[1]) < 1 || Number(m[1]) > 12) return { ok: false, reason: 'Date d’expiration invalide (MM/AA).' };
  const endOfMonth = new Date(Date.UTC(2000 + Number(m[2]), Number(m[1]), 1));
  if (endOfMonth <= new Date()) return { ok: false, reason: 'Carte expirée.' };
  if (!/^\d{3,4}$/.test(String(cvc ?? ''))) return { ok: false, reason: 'Cryptogramme (CVC) invalide.' };
  const card = TEST_CARDS[digits];
  if (!card) return { ok: false, reason: 'Carte non reconnue en mode test. Utilisez par exemple 4242 4242 4242 4242.' };
  if (!card.ok) return card;
  return { ok: true, details: `${card.brand} •••• ${digits.slice(-4)}` };
}

function simulateMobileMoney({ phone, operator, otp } = {}) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return { ok: false, reason: 'Numéro de téléphone invalide.' };
  const label = OPERATORS[operator];
  if (!label) return { ok: false, reason: 'Choisissez votre opérateur.' };
  if (!otp) return { otpRequired: true };
  if (String(otp).trim() !== TEST_OTP) return { ok: false, reason: 'Code de validation incorrect.' };
  if (digits.endsWith('0000')) return { ok: false, reason: 'Solde Mobile Money insuffisant.' };
  return { ok: true, details: `${label} •••• ${digits.slice(-2)}` };
}

function sign(secret, body, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

function verifySignature(secret, rawBody, header) {
  const parts = Object.fromEntries(String(header ?? '').split(',').map((kv) => kv.trim().split('=')));
  const timestamp = Number(parts.t);
  if (!timestamp || !parts.v1) throw new WebhookError('Signature absente ou mal formée.');
  if (Math.abs(Date.now() / 1000 - timestamp) > SIGNATURE_TOLERANCE_S) throw new WebhookError('Signature expirée.');
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
  const received = Buffer.from(String(parts.v1), 'hex');
  if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) {
    throw new WebhookError('Signature invalide.');
  }
}

const EVENT_TO_STATUS = {
  'payment.succeeded': 'succeeded',
  'payment.cancelled': 'cancelled',
  'payment.expired': 'expired',
  'payment.refunded': 'refunded',
};
const SESSION_TO_STATUS = { open: 'pending', succeeded: 'succeeded', cancelled: 'cancelled', expired: 'expired', refunded: 'refunded' };

function createSandboxProvider({ db, config, log, fetchImpl = fetch }) {
  const secret = config.sandbox.webhookSecret;
  const getSession = (id) => {
    const row = db.prepare('SELECT * FROM sandbox_sessions WHERE id = ?').get(String(id));
    return row ? { ...row } : null;
  };
  const setSession = (id, fields, whereStatus) => {
    const keys = Object.keys(fields);
    const sql = `UPDATE sandbox_sessions SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`
      + (whereStatus ? ' AND status = ?' : '');
    const args = [...keys.map((k) => fields[k]), nowIso(), id];
    if (whereStatus) args.push(whereStatus);
    return db.prepare(sql).run(...args).changes;
  };

  /** Envoie le webhook signé au marchand ; relance en arrière-plan en cas d'échec. */
  async function deliverWebhook(session, type, attempt = 0, body = null) {
    const payload = body ?? JSON.stringify({
      id: `evt_${randomToken(12)}`,
      type,
      created: Math.floor(Date.now() / 1000),
      data: {
        session_id: session.id,
        merchant_ref: session.merchant_ref,
        amount: session.amount,
        currency: session.currency,
        method_details: session.method_details,
      },
    });
    try {
      const res = await fetchImpl(session.notify_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [SIGNATURE_HEADER]: sign(secret, payload) },
        body: payload,
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return true;
    } catch (err) {
      const delay = RETRY_DELAYS_MS[attempt];
      log.warn(`[sandbox] Webhook ${type} non délivré (tentative ${attempt + 1}) : ${err.message}`);
      if (delay !== undefined) {
        setTimeout(() => deliverWebhook(session, type, attempt + 1, payload), delay).unref();
      }
      return false;
    }
  }

  function assertOpen(session) {
    if (!session) throw new AppError(404, 'Session de paiement introuvable.');
    if (session.status === 'open' && Date.parse(session.expires_at) <= Date.now()) {
      setSession(session.id, { status: 'expired' }, 'open');
      deliverWebhook({ ...session, status: 'expired' }, 'payment.expired');
      throw new AppError(410, 'Cette session de paiement a expiré.');
    }
    if (session.status !== 'open') {
      const err = new AppError(409, 'Cette session de paiement est déjà finalisée.');
      err.details = { redirect: session.status === 'succeeded' ? session.success_url : session.cancel_url };
      throw err;
    }
  }

  return {
    name: 'sandbox',
    label: 'Paiement de test',
    description: 'Carte bancaire ou Mobile Money simulés — aucun débit réel.',
    supportsCurrency: () => true,
    supportsRefund: true,

    async createCheckout({ order, payment, urls }) {
      const id = `sbx_${randomToken(16)}`;
      db.prepare(
        `INSERT INTO sandbox_sessions (id, merchant_ref, merchant_name, description, amount, currency, customer_email,
           success_url, cancel_url, notify_url, status, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`
      ).run(id, payment.id, config.shopName, `Commande ${order.reference}`, payment.amount, payment.currency,
        order.customer_email, urls.success, urls.cancel, urls.notify, order.expires_at);
      return { providerRef: id, checkoutUrl: `${config.baseUrl}/sandbox/checkout/${id}` };
    },

    async parseWebhook({ rawBody, headers }) {
      const body = rawBody.toString('utf8');
      verifySignature(secret, body, headers[SIGNATURE_HEADER]);
      let event;
      try { event = JSON.parse(body); } catch { throw new WebhookError('Corps JSON invalide.'); }
      const type = EVENT_TO_STATUS[event.type];
      if (!type || !event.id || !event.data?.session_id) return [];
      return [{
        id: event.id,
        type,
        providerRef: event.data.session_id,
        amount: event.data.amount,
        currency: event.data.currency,
        methodDetails: event.data.method_details,
        raw: event,
      }];
    },

    async retrieveStatus(payment) {
      const s = getSession(payment.provider_ref);
      if (!s) return null;
      return { type: SESSION_TO_STATUS[s.status], amount: s.amount, currency: s.currency, methodDetails: s.method_details };
    },

    async expireCheckout(payment) {
      if (setSession(payment.provider_ref, { status: 'expired' }, 'open') === 0) {
        const s = getSession(payment.provider_ref);
        if (s?.status === 'succeeded') throw new Error('session déjà payée');
      }
    },

    async refund(payment) {
      if (setSession(payment.provider_ref, { status: 'refunded' }, 'succeeded') === 0) {
        throw new AppError(409, 'La session de test n’est pas dans un état remboursable.');
      }
    },

    // --- Côté « prestataire » : utilisé par la page de paiement hébergée (routes/sandbox.js).
    gateway: {
      getSession,
      operators: OPERATORS,
      async pay(id, input = {}) {
        const session = getSession(id);
        assertOpen(session);
        let outcome;
        if (input.method === 'card') outcome = simulateCard(input);
        else if (input.method === 'mobile_money') outcome = simulateMobileMoney(input);
        else throw new AppError(400, 'Méthode de paiement inconnue.');

        if (outcome.otpRequired) {
          return { status: 'otp_required', message: `Un code de validation a été envoyé au ${input.phone}. (Mode test : saisissez ${TEST_OTP}.)` };
        }
        db.prepare('UPDATE sandbox_sessions SET attempts = attempts + 1 WHERE id = ?').run(id);
        if (!outcome.ok) return { status: 'declined', message: outcome.reason };

        // Transition atomique open -> succeeded : un double clic ne peut pas payer deux fois.
        if (setSession(id, { status: 'succeeded', method_details: outcome.details }, 'open') === 0) {
          throw new AppError(409, 'Cette session de paiement est déjà finalisée.');
        }
        await deliverWebhook(getSession(id), 'payment.succeeded');
        return { status: 'succeeded', redirect: session.success_url };
      },
      async cancel(id) {
        const session = getSession(id);
        assertOpen(session);
        if (setSession(id, { status: 'cancelled' }, 'open') > 0) await deliverWebhook(getSession(id), 'payment.cancelled');
        return { status: 'cancelled', redirect: session.cancel_url };
      },
    },
  };
}

module.exports = { createSandboxProvider, sign, verifySignature, simulateCard, simulateMobileMoney, luhn, TEST_OTP };
