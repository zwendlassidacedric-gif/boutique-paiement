'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, CUSTOMER, sessionIdFrom } = require('./helpers');
const { sign } = require('../src/providers/sandbox');

const CARD_OK = { method: 'card', number: '4242 4242 4242 4242', expiry: '12/34', cvc: '123' };
const CARD_DECLINED = { ...CARD_OK, number: '4000 0000 0000 0002' };

async function checkout(t, items, provider = 'sandbox') {
  return t.api('POST', '/api/checkout', { items, customer: CUSTOMER, provider });
}

test('parcours complet : commande, refus de carte, paiement accepté, webhook, commande payée', async () => {
  const t = await startServer();
  try {
    const mug = t.product('mug-aube');
    const res = await checkout(t, [{ productId: mug.id, quantity: 2 }]);
    assert.equal(res.status, 201, JSON.stringify(res.data));
    assert.match(res.data.checkoutUrl, /\/sandbox\/checkout\/sbx_/);
    assert.equal(t.product('mug-aube').stock, mug.stock - 2, 'stock réservé dès la commande');

    const page = await fetch(res.data.checkoutUrl).then((r) => r.text());
    assert.match(page, /MODE TEST/);

    const sid = sessionIdFrom(res.data.checkoutUrl);
    const declined = await t.api('POST', `/sandbox/checkout/${sid}/pay`, CARD_DECLINED);
    assert.equal(declined.data.status, 'declined');
    assert.equal((await t.api('GET', `/api/orders/${res.data.orderId}`)).data.status, 'pending');

    const paid = await t.api('POST', `/sandbox/checkout/${sid}/pay`, CARD_OK);
    assert.equal(paid.data.status, 'succeeded');
    assert.match(paid.data.redirect, new RegExp(`/commande\\?id=${res.data.orderId}`));

    const order = (await t.api('GET', `/api/orders/${res.data.orderId}`)).data;
    assert.equal(order.status, 'paid');
    assert.equal(order.total, mug.price * 2 + t.config.shippingFee);
    assert.equal(order.payment.methodDetails, 'Visa •••• 4242');
    const events = t.db.prepare('SELECT outcome FROM payment_events').all();
    assert.deepEqual(events.map((e) => e.outcome), ['applied']);

    const again = await t.api('POST', `/sandbox/checkout/${sid}/pay`, CARD_OK);
    assert.equal(again.status, 409, 'impossible de payer deux fois la même session');
  } finally { await t.close(); }
});

test('les prix sont calculés côté serveur et la livraison est offerte au-delà du seuil', async () => {
  const t = await startServer();
  try {
    const casque = t.product('casque-audio');
    const res = await checkout(t, [{ productId: casque.id, quantity: 1, price: 1 }]);
    const order = (await t.api('GET', `/api/orders/${res.data.orderId}`)).data;
    assert.equal(order.subtotal, casque.price, 'le prix envoyé par le client est ignoré');
    assert.equal(order.shipping, 0);

    const carnet = t.product('carnet-a5');
    const small = await checkout(t, [{ productId: carnet.id, quantity: 1 }, { productId: carnet.id, quantity: 1 }]);
    const smallOrder = (await t.api('GET', `/api/orders/${small.data.orderId}`)).data;
    assert.equal(smallOrder.items.length, 1, 'lignes identiques fusionnées');
    assert.equal(smallOrder.items[0].quantity, 2);
    assert.equal(smallOrder.shipping, t.config.shippingFee);
  } finally { await t.close(); }
});

test('validation : stock insuffisant, rupture, panier vide, client invalide, prestataire inconnu', async () => {
  const t = await startServer();
  try {
    const montre = t.product('montre-minimaliste');
    const tooMany = await checkout(t, [{ productId: montre.id, quantity: montre.stock + 1 }]);
    assert.equal(tooMany.status, 409);
    assert.match(tooMany.data.error, /Stock insuffisant/);
    assert.equal(t.product('montre-minimaliste').stock, montre.stock, 'aucune réservation partielle');

    const soldOut = await checkout(t, [{ productId: t.product('enceinte-portable').id, quantity: 1 }]);
    assert.equal(soldOut.status, 409);
    assert.match(soldOut.data.error, /rupture/);

    assert.equal((await checkout(t, [])).status, 400);
    const badEmail = await t.api('POST', '/api/checkout', {
      items: [{ productId: montre.id, quantity: 1 }], customer: { ...CUSTOMER, email: 'pas-un-email' }, provider: 'sandbox',
    });
    assert.equal(badEmail.status, 400);
    assert.match(badEmail.data.error, /e-mail/);
    assert.equal((await checkout(t, [{ productId: montre.id, quantity: 1 }], 'paypal')).status, 400);
  } finally { await t.close(); }
});

test('annulation par le client : commande annulée et stock restitué', async () => {
  const t = await startServer();
  try {
    const sac = t.product('sac-cabas-toile');
    const res = await checkout(t, [{ productId: sac.id, quantity: 3 }]);
    assert.equal(t.product('sac-cabas-toile').stock, sac.stock - 3);
    const cancel = await t.api('POST', `/sandbox/checkout/${sessionIdFrom(res.data.checkoutUrl)}/cancel`, {});
    assert.match(cancel.data.redirect, /retour=annule/);
    const order = (await t.api('GET', `/api/orders/${res.data.orderId}`)).data;
    assert.equal(order.status, 'cancelled');
    assert.equal(t.product('sac-cabas-toile').stock, sac.stock);
  } finally { await t.close(); }
});

test('Mobile Money : code de validation requis puis paiement accepté', async () => {
  const t = await startServer();
  try {
    const res = await checkout(t, [{ productId: t.product('bougie-figue-cedre').id, quantity: 1 }]);
    const sid = sessionIdFrom(res.data.checkoutUrl);
    const mm = { method: 'mobile_money', operator: 'orange', phone: '+225 07 07 07 07 07' };
    assert.equal((await t.api('POST', `/sandbox/checkout/${sid}/pay`, mm)).data.status, 'otp_required');
    assert.equal((await t.api('POST', `/sandbox/checkout/${sid}/pay`, { ...mm, otp: '000000' })).data.status, 'declined');
    assert.equal((await t.api('POST', `/sandbox/checkout/${sid}/pay`, { ...mm, otp: '123456' })).data.status, 'succeeded');
    const order = (await t.api('GET', `/api/orders/${res.data.orderId}`)).data;
    assert.equal(order.status, 'paid');
    assert.equal(order.payment.methodDetails, 'Orange Money •••• 07');
  } finally { await t.close(); }
});

test('webhooks : signature vérifiée, rejeu idempotent, montant incohérent rejeté', async () => {
  const t = await startServer();
  try {
    const res = await checkout(t, [{ productId: t.product('carnet-a5').id, quantity: 1 }]);
    const sid = sessionIdFrom(res.data.checkoutUrl);
    const secret = t.config.sandbox.webhookSecret;
    const send = (event, signature) => {
      const body = JSON.stringify(event);
      return t.api('POST', '/webhooks/sandbox', undefined, { raw: body, headers: { 'x-sandbox-signature': signature ?? sign(secret, body) } });
    };
    const total = (await t.api('GET', `/api/orders/${res.data.orderId}`)).data.total;

    const forged = { id: 'evt_forged', type: 'payment.succeeded', data: { session_id: sid, amount: total, currency: 'EUR' } };
    assert.equal((await send(forged, sign('mauvais-secret', JSON.stringify(forged)))).status, 400);
    assert.equal((await send(forged, `t=${Math.floor(Date.now() / 1000) - 3600},v1=00`)).status, 400);

    const wrongAmount = { id: 'evt_low', type: 'payment.succeeded', data: { session_id: sid, amount: 1, currency: 'EUR' } };
    assert.equal((await send(wrongAmount)).data.results[0].outcome, 'anomaly');
    let order = t.ctx.orders.get(res.data.orderId);
    assert.equal(order.status, 'pending', 'un montant incohérent ne valide jamais la commande');
    assert.match(order.note, /ALERTE/);
  } finally { await t.close(); }
});

test('rejeu d’un webhook valide : traité une seule fois', async () => {
  const t = await startServer();
  try {
    const res = await checkout(t, [{ productId: t.product('carnet-a5').id, quantity: 1 }]);
    const sid = sessionIdFrom(res.data.checkoutUrl);
    const total = (await t.api('GET', `/api/orders/${res.data.orderId}`)).data.total;
    const body = JSON.stringify({ id: 'evt_once', type: 'payment.succeeded', data: { session_id: sid, amount: total, currency: 'EUR' } });
    const headers = { 'x-sandbox-signature': sign(t.config.sandbox.webhookSecret, body) };
    const first = await t.api('POST', '/webhooks/sandbox', undefined, { raw: body, headers });
    const second = await t.api('POST', '/webhooks/sandbox', undefined, { raw: body, headers });
    assert.equal(first.data.results[0].outcome, 'applied');
    assert.equal(second.data.results[0].outcome, 'duplicate');
    assert.equal(t.ctx.orders.get(res.data.orderId).status, 'paid');
  } finally { await t.close(); }
});

test('expiration : stock libéré, puis paiement tardif accepté et stock repris', async () => {
  const t = await startServer();
  try {
    const stylo = t.product('stylo-plume-laiton');
    const res = await checkout(t, [{ productId: stylo.id, quantity: 2 }]);
    t.db.prepare("UPDATE orders SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(res.data.orderId);
    assert.equal(await t.ctx.payments.expireOverdueOrders(), 1);
    assert.equal(t.ctx.orders.get(res.data.orderId).status, 'expired');
    assert.equal(t.product('stylo-plume-laiton').stock, stylo.stock);
    const pay = await t.api('POST', `/sandbox/checkout/${sessionIdFrom(res.data.checkoutUrl)}/pay`, CARD_OK);
    assert.equal(pay.status, 409, 'la session de test est expirée elle aussi');

    // Un prestataire réel peut confirmer un paiement après notre expiration : on l'accepte.
    const sid = sessionIdFrom(res.data.checkoutUrl);
    const body = JSON.stringify({ id: 'evt_late', type: 'payment.succeeded', data: { session_id: sid, amount: t.ctx.orders.get(res.data.orderId).total, currency: 'EUR' } });
    await t.api('POST', '/webhooks/sandbox', undefined, { raw: body, headers: { 'x-sandbox-signature': sign(t.config.sandbox.webhookSecret, body) } });
    const order = t.ctx.orders.get(res.data.orderId);
    assert.equal(order.status, 'paid');
    assert.match(order.note, /Stock à nouveau réservé/);
    assert.equal(t.product('stylo-plume-laiton').stock, stylo.stock - 2);
  } finally { await t.close(); }
});

test('webhook perdu : le statut est rattrapé en interrogeant le prestataire', async () => {
  const failingWebhooks = (url, init) => (String(url).includes('/webhooks/')
    ? Promise.reject(new Error('réseau coupé'))
    : fetch(url, init));
  const t = await startServer({}, { fetchImpl: failingWebhooks });
  try {
    const res = await checkout(t, [{ productId: t.product('mug-aube').id, quantity: 1 }]);
    const pay = await t.api('POST', `/sandbox/checkout/${sessionIdFrom(res.data.checkoutUrl)}/pay`, CARD_OK);
    assert.equal(pay.data.status, 'succeeded');
    assert.equal(t.ctx.orders.get(res.data.orderId).status, 'pending', 'aucun webhook reçu');
    const order = (await t.api('GET', `/api/orders/${res.data.orderId}`)).data;
    assert.equal(order.status, 'paid', 'synchronisé à la consultation');
  } finally { await t.close(); }
});
