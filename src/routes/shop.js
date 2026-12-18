'use strict';
const express = require('express');
const { AppError } = require('../util');
const { isUuid } = require('../validation');
const { currencyDecimals } = require('../money');
const { rateLimit, sameOriginJson } = require('../security');

function shopRoutes(ctx) {
  const { config, catalog, orders, payments, providers, log } = ctx;
  const router = express.Router();

  function publicOrder(order) {
    const payment = payments.latestPayment(order.id);
    const provider = payment && providers.get(payment.provider);
    return {
      id: order.id,
      reference: order.reference,
      status: order.status,
      statusLabel: orders.STATUS_LABELS[order.status],
      currency: order.currency,
      subtotal: order.subtotal,
      shipping: order.shipping,
      total: order.total,
      createdAt: order.created_at,
      paidAt: order.paid_at,
      expiresAt: order.expires_at,
      customer: { name: order.customer_name, email: order.customer_email, city: order.city, country: order.country },
      items: orders.getItems(order.id).map((i) => ({ name: i.name, quantity: i.quantity, unitPrice: i.unit_price, lineTotal: i.line_total })),
      payment: payment && {
        provider: payment.provider,
        providerLabel: provider?.label ?? payment.provider,
        status: payment.status,
        methodDetails: payment.method_details,
        resumeUrl: order.status === 'pending' && payment.status === 'pending' ? payment.checkout_url : null,
      },
    };
  }

  router.get('/config', (req, res) => {
    res.json({
      shopName: config.shopName,
      currency: config.currency,
      currencyDecimals: currencyDecimals(config.currency),
      locale: config.locale,
      defaultCountry: config.defaultCountry,
      shippingFee: config.shippingFee,
      freeShippingFrom: config.freeShippingFrom,
      orderTtlMinutes: config.orderTtlMinutes,
      providers: providers.available().map((p) => ({ name: p.name, label: p.label, description: p.description, test: p.name === 'sandbox' })),
    });
  });

  router.get('/products', (req, res) => res.json(catalog.listActive()));

  router.get('/products/:slug', (req, res) => {
    const product = catalog.getActiveBySlug(req.params.slug);
    if (!product) throw new AppError(404, 'Produit introuvable.');
    res.json(product);
  });

  router.post('/checkout', rateLimit({ windowMs: 10 * 60_000, max: 30 }), sameOriginJson(config), async (req, res) => {
    const { items, customer, provider } = req.body ?? {};
    if (!providers.isAvailable(provider)) throw new AppError(400, 'Choisissez un moyen de paiement disponible.');
    const order = orders.createOrder({ items, customer, provider });
    const checkoutUrl = await payments.startCheckout(order, provider);
    res.status(201).json({ orderId: order.id, reference: order.reference, checkoutUrl });
  });

  router.get('/orders/:id', async (req, res) => {
    if (!isUuid(req.params.id)) throw new AppError(404, 'Commande introuvable.');
    let order = orders.get(req.params.id);
    if (!order) throw new AppError(404, 'Commande introuvable.');
    if (order.status === 'pending') {
      // Filet de sécurité : si le webhook n'est pas (encore) arrivé, on interroge le prestataire.
      try { order = await payments.syncOrder(order.id); } catch (err) { log.warn(`Synchronisation ${order.reference} impossible : ${err.message}`); }
    }
    res.set('Cache-Control', 'no-store').json(publicOrder(order));
  });

  return router;
}

module.exports = { shopRoutes };
