'use strict';
const crypto = require('node:crypto');
const { AppError, WebhookError } = require('../util');

/**
 * CinetPay — Mobile Money (Orange Money, MTN, Moov, Wave…) et cartes en Afrique de l'Ouest et centrale.
 * Doc : https://docs.cinetpay.com/api/1.0-fr/checkout/initialisation
 *
 * Sécurité : la notification (notify_url) n'est jamais crue sur parole. On relit toujours le statut
 * via l'API authentifiée /payment/check avant de valider une commande.
 */
const CURRENCIES = new Set(['XOF', 'XAF', 'CDF', 'GNF', 'USD']);

function createCinetPayProvider({ config, fetchImpl = fetch }) {
  const { apiKey, siteId, apiBase } = config.cinetpay;

  async function call(path, body) {
    const res = await fetchImpl(`${apiBase}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ apikey: apiKey, site_id: siteId, ...body }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json().catch(() => ({}));
    return { httpStatus: res.status, ...data };
  }

  function mapStatus(res) {
    const status = String(res.data?.status || '').toUpperCase();
    if (status === 'ACCEPTED') return 'succeeded';
    if (status === 'REFUSED') return 'failed';
    if (status === 'CANCELED' || status === 'CANCELLED' || res.code === '627') return 'cancelled';
    return 'pending';
  }

  async function retrieveStatus(payment) {
    const res = await call('/payment/check', { transaction_id: payment.provider_ref });
    if (!res.data) throw new Error(`CinetPay /payment/check : ${res.message || `HTTP ${res.httpStatus}`}`);
    return {
      type: mapStatus(res),
      providerRef: payment.provider_ref,
      amount: res.data.amount != null ? Number(res.data.amount) : undefined,
      currency: res.data.currency,
      methodDetails: res.data.payment_method ? `Mobile Money (${res.data.payment_method})` : 'CinetPay',
      failureReason: mapStatus(res) === 'failed' ? (res.message || 'Paiement refusé') : '',
    };
  }

  return {
    name: 'cinetpay',
    label: 'Mobile Money',
    description: 'Orange Money, MTN MoMo, Moov, Wave ou carte — via CinetPay.',
    supportsCurrency: (currency) => CURRENCIES.has(currency),
    supportsRefund: false, // remboursements à effectuer depuis l'espace marchand CinetPay

    async createCheckout({ order, urls }) {
      if (!CURRENCIES.has(order.currency)) throw new AppError(400, `CinetPay ne prend pas en charge la devise ${order.currency}.`);
      if (['XOF', 'XAF'].includes(order.currency) && order.total % 5 !== 0) {
        throw new AppError(400, 'Le montant doit être un multiple de 5 pour un paiement Mobile Money.');
      }
      const transactionId = crypto.randomBytes(10).toString('hex').toUpperCase();
      const [firstName, ...others] = order.customer_name.split(/\s+/);
      const res = await call('/payment', {
        transaction_id: transactionId,
        amount: order.total,
        currency: order.currency,
        description: `Commande ${order.reference}`.replace(/[^A-Za-z0-9 ]/g, ' '),
        notify_url: urls.notify,
        return_url: urls.success,
        channels: 'ALL',
        lang: 'FR',
        metadata: order.id,
        customer_id: order.id,
        customer_name: others.join(' ') || firstName,
        customer_surname: firstName,
        customer_email: order.customer_email,
        customer_phone_number: order.customer_phone.replace(/[^\d+]/g, ''),
        customer_address: order.address_line,
        customer_city: order.city,
        customer_country: order.country,
        customer_state: order.country,
        customer_zip_code: order.postal_code || '00000',
      });
      if (res.code !== '201' || !res.data?.payment_url) {
        throw new Error(`CinetPay : ${res.description || res.message || `HTTP ${res.httpStatus}`}`);
      }
      return { providerRef: transactionId, checkoutUrl: res.data.payment_url };
    },

    async parseWebhook({ rawBody, headers }) {
      const body = rawBody.toString('utf8');
      let fields;
      try {
        fields = String(headers['content-type'] || '').includes('application/json')
          ? JSON.parse(body)
          : Object.fromEntries(new URLSearchParams(body));
      } catch {
        throw new WebhookError('Notification CinetPay illisible.');
      }
      const transactionId = fields.cpm_trans_id;
      if (!transactionId || String(fields.cpm_site_id) !== String(siteId)) {
        throw new WebhookError('Notification CinetPay invalide (site ou transaction).');
      }
      const status = await retrieveStatus({ provider_ref: transactionId });
      if (status.type === 'pending') return [];
      return [{ ...status, id: `${transactionId}:${status.type}`, raw: { cpm_trans_id: transactionId, status: status.type } }];
    },

    retrieveStatus,
  };
}

module.exports = { createCinetPayProvider };
