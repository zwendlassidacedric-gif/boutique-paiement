'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Stripe = require('stripe');
const { startServer, CUSTOMER } = require('./helpers');
const { createStripeProvider } = require('../src/providers/stripe');

test('Stripe : session Checkout construite avec les montants serveur et une clé d’idempotence', async () => {
  let captured;
  const fakeClient = { checkout: { sessions: { create: async (params, opts) => { captured = { params, opts }; return { id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }; } } } };
  const provider = createStripeProvider({ config: { stripe: { webhookSecret: 'whsec_x' } }, stripeClient: fakeClient });
  const order = { id: 'o1', reference: 'CMD-ABC123', currency: 'EUR', shipping: 490, customer_email: 'a@b.co', expires_at: new Date(Date.now() + 30 * 60_000).toISOString() };
  const res = await provider.createCheckout({
    order,
    items: [{ name: 'Mug', unit_price: 1490, quantity: 2 }],
    payment: { id: 'pay_1' },
    urls: { success: 'https://shop/s', cancel: 'https://shop/c' },
  });
  assert.equal(res.providerRef, 'cs_test_1');
  assert.equal(captured.opts.idempotencyKey, 'checkout_pay_1');
  assert.deepEqual(captured.params.line_items.map((l) => [l.price_data.unit_amount, l.quantity]), [[1490, 2], [490, 1]]);
  assert.equal(captured.params.line_items[0].price_data.currency, 'eur');
  assert.ok(captured.params.expires_at >= Math.floor(Date.now() / 1000) + 30 * 60, 'Stripe impose au moins 30 minutes');
});

test('Stripe : webhook signé checkout.session.completed → commande payée', async () => {
  const t = await startServer({ STRIPE_SECRET_KEY: 'sk_test_factice', STRIPE_WEBHOOK_SECRET: 'whsec_test_secret' });
  try {
    assert.ok(t.ctx.providers.isAvailable('stripe'));
    const order = t.ctx.orders.createOrder({ items: [{ productId: t.product('carnet-a5').id, quantity: 1 }], customer: CUSTOMER, provider: 'stripe' });
    t.db.prepare("INSERT INTO payments (id, order_id, provider, provider_ref, status, amount, currency) VALUES ('pay_s', ?, 'stripe', 'cs_test_42', 'pending', ?, 'EUR')")
      .run(order.id, order.total);
    const payload = JSON.stringify({
      id: 'evt_stripe_1',
      object: 'event',
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_42', object: 'checkout.session', status: 'complete', payment_status: 'paid', amount_total: order.total, currency: 'eur', payment_intent: 'pi_42' } },
    });
    const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_test_secret' });
    const tampered = header.replace(/v1=(.)/, (_, c) => `v1=${c === '0' ? '1' : '0'}`);
    const bad = await t.api('POST', '/webhooks/stripe', undefined, { raw: payload, headers: { 'stripe-signature': tampered } });
    assert.equal(bad.status, 400);
    const ok = await t.api('POST', '/webhooks/stripe', undefined, { raw: payload, headers: { 'stripe-signature': header } });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(t.ctx.orders.get(order.id).status, 'paid');
    assert.equal(t.ctx.payments.getPayment('pay_s').provider_payment_id, 'pi_42');
  } finally { await t.close(); }
});

test('CinetPay (XOF) : initialisation, notification vérifiée via l’API, commande payée', async () => {
  const calls = [];
  let remoteStatus = 'PENDING';
  let expectedAmount = 0;
  const fakeFetch = async (url, init) => {
    if (!String(url).startsWith('https://api-checkout.cinetpay.com')) return fetch(url, init);
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });
    const json = String(url).endsWith('/payment/check')
      ? { code: remoteStatus === 'ACCEPTED' ? '00' : '662', message: remoteStatus, data: { status: remoteStatus, amount: String(expectedAmount), currency: 'XOF', payment_method: 'OM' } }
      : { code: '201', message: 'CREATED', data: { payment_token: 'tok', payment_url: 'https://checkout.cinetpay.com/payment/tok' } };
    return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const t = await startServer({ SHOP_CURRENCY: 'XOF', CINETPAY_API_KEY: 'cle', CINETPAY_SITE_ID: '445566' }, { fetchImpl: fakeFetch });
  try {
    const providers = (await t.api('GET', '/api/config')).data.providers.map((p) => p.name);
    assert.deepEqual(providers, ['sandbox', 'cinetpay']);

    const res = await t.api('POST', '/api/checkout', { items: [{ productId: t.product('mug-aube').id, quantity: 1 }], customer: CUSTOMER, provider: 'cinetpay' });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.equal(res.data.checkoutUrl, 'https://checkout.cinetpay.com/payment/tok');
    const init = calls[0].body;
    expectedAmount = init.amount;
    assert.equal(init.currency, 'XOF');
    assert.equal(init.amount % 5, 0);
    assert.match(init.transaction_id, /^[A-Z0-9]+$/);
    assert.match(init.notify_url, /\/webhooks\/cinetpay$/);

    const notify = (siteId) => t.api('POST', '/webhooks/cinetpay', undefined, {
      raw: new URLSearchParams({ cpm_trans_id: init.transaction_id, cpm_site_id: siteId }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    assert.equal((await notify('999')).status, 400, 'site_id étranger refusé');
    assert.deepEqual((await notify('445566')).data.results, [], 'paiement encore en attente');
    remoteStatus = 'ACCEPTED';
    assert.equal((await notify('445566')).data.results[0].outcome, 'applied');
    const order = (await t.api('GET', `/api/orders/${res.data.orderId}`)).data;
    assert.equal(order.status, 'paid');
    assert.equal(order.payment.methodDetails, 'Mobile Money (OM)');
  } finally { await t.close(); }
});

test('une boutique en euros ne propose pas CinetPay', async () => {
  const t = await startServer({ CINETPAY_API_KEY: 'cle', CINETPAY_SITE_ID: '1' });
  try {
    const res = await t.api('POST', '/api/checkout', { items: [{ productId: t.product('mug-aube').id, quantity: 1 }], customer: CUSTOMER, provider: 'cinetpay' });
    assert.equal(res.status, 400);
  } finally { await t.close(); }
});

test('prestataire indisponible : erreur claire et stock restitué', async () => {
  const t = await startServer({ SHOP_CURRENCY: 'XOF', CINETPAY_API_KEY: 'cle', CINETPAY_SITE_ID: '1' }, {
    fetchImpl: async (url, init) => (String(url).includes('cinetpay') ? Promise.reject(new Error('ECONNRESET')) : fetch(url, init)),
  });
  try {
    const mug = t.product('mug-aube');
    const res = await t.api('POST', '/api/checkout', { items: [{ productId: mug.id, quantity: 1 }], customer: CUSTOMER, provider: 'cinetpay' });
    assert.equal(res.status, 502);
    assert.equal(t.product('mug-aube').stock, mug.stock);
  } finally { await t.close(); }
});

test('la production refuse une configuration dangereuse', () => {
  const { buildConfig } = require('../src/config');
  assert.throws(() => buildConfig({ NODE_ENV: 'production' }), /ADMIN_PASSWORD/);
  assert.throws(() => buildConfig({ NODE_ENV: 'production', ADMIN_PASSWORD: 'court' }), /12 caractères/);
  assert.throws(() => buildConfig({ NODE_ENV: 'production', ADMIN_PASSWORD: 'un-mot-de-passe-long', SESSION_SECRET: 'x', BASE_URL: 'http://shop.example' }), /https/);
  const ok = buildConfig({ NODE_ENV: 'production', ADMIN_PASSWORD: 'un-mot-de-passe-long', SESSION_SECRET: 'x', BASE_URL: 'https://shop.example' });
  assert.equal(ok.sandbox.enabled, false, 'mode test désactivé par défaut en production');
});
