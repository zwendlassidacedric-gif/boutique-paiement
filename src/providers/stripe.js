'use strict';
const Stripe = require('stripe');
const { WebhookError } = require('../util');

/**
 * Stripe Checkout : la saisie de carte se fait sur la page hébergée par Stripe,
 * notre serveur ne voit jamais de numéro de carte (périmètre PCI-DSS minimal, SAQ A).
 */
function createStripeProvider({ config, stripeClient }) {
  const stripe = stripeClient || new Stripe(config.stripe.secretKey, { maxNetworkRetries: 2, timeout: 15_000 });
  const webhookSecret = config.stripe.webhookSecret;

  const fromSession = (session) => {
    const paid = session.status === 'complete' && ['paid', 'no_payment_required'].includes(session.payment_status);
    const pi = session.payment_intent;
    const card = typeof pi === 'object' && pi?.payment_method?.card;
    return {
      type: paid ? 'succeeded' : session.status === 'expired' ? 'expired' : 'pending',
      providerRef: session.id,
      providerPaymentId: typeof pi === 'string' ? pi : pi?.id,
      amount: session.amount_total,
      currency: session.currency?.toUpperCase(),
      methodDetails: card ? `${card.brand.toUpperCase()} •••• ${card.last4}` : 'Paiement Stripe',
    };
  };

  return {
    name: 'stripe',
    label: 'Carte bancaire',
    description: 'Visa, Mastercard, Apple Pay, Google Pay… paiement sécurisé par Stripe.',
    supportsCurrency: () => true,
    supportsRefund: true,

    async createCheckout({ order, items, payment, urls }) {
      const currency = order.currency.toLowerCase();
      const lineItems = items.map((item) => ({
        quantity: item.quantity,
        price_data: { currency, unit_amount: item.unit_price, product_data: { name: item.name } },
      }));
      if (order.shipping > 0) {
        lineItems.push({ quantity: 1, price_data: { currency, unit_amount: order.shipping, product_data: { name: 'Livraison' } } });
      }
      // Stripe impose une expiration comprise entre 30 min et 24 h.
      const now = Math.floor(Date.now() / 1000);
      const expiresAt = Math.min(now + 86_000, Math.max(now + 31 * 60, Math.floor(Date.parse(order.expires_at) / 1000)));
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: lineItems,
        customer_email: order.customer_email,
        client_reference_id: order.id,
        locale: 'fr',
        expires_at: expiresAt,
        metadata: { order_id: order.id, order_reference: order.reference, payment_id: payment.id },
        payment_intent_data: { metadata: { order_id: order.id, payment_id: payment.id } },
        success_url: urls.success,
        cancel_url: urls.cancel,
      }, { idempotencyKey: `checkout_${payment.id}` });
      return { providerRef: session.id, checkoutUrl: session.url };
    },

    async parseWebhook({ rawBody, headers }) {
      if (!webhookSecret) throw new WebhookError('Webhooks Stripe désactivés : STRIPE_WEBHOOK_SECRET manquant.');
      let event;
      try {
        event = stripe.webhooks.constructEvent(rawBody, headers['stripe-signature'], webhookSecret);
      } catch (err) {
        throw new WebhookError(`Signature Stripe invalide : ${err.message}`);
      }
      const session = event.data?.object;
      let type;
      switch (event.type) {
        case 'checkout.session.completed':
          type = ['paid', 'no_payment_required'].includes(session.payment_status) ? 'succeeded' : 'pending';
          break;
        case 'checkout.session.async_payment_succeeded': type = 'succeeded'; break;
        case 'checkout.session.async_payment_failed': type = 'failed'; break;
        case 'checkout.session.expired': type = 'expired'; break;
        default: return []; // événement non utilisé : accusé de réception simple
      }
      return [{ ...fromSession(session), id: event.id, type, raw: { id: event.id, type: event.type, session: session.id } }];
    },

    async retrieveStatus(payment) {
      const session = await stripe.checkout.sessions.retrieve(payment.provider_ref, { expand: ['payment_intent.payment_method'] });
      return fromSession(session);
    },

    async expireCheckout(payment) {
      await stripe.checkout.sessions.expire(payment.provider_ref);
    },

    async refund(payment) {
      if (!payment.provider_payment_id) throw new Error('PaymentIntent Stripe inconnu pour ce paiement.');
      await stripe.refunds.create({ payment_intent: payment.provider_payment_id }, { idempotencyKey: `refund_${payment.id}` });
    },
  };
}

module.exports = { createStripeProvider };
