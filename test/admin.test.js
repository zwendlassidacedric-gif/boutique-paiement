'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, CUSTOMER, sessionIdFrom } = require('./helpers');

async function login(t) {
  const res = await t.api('POST', '/admin/api/login', { password: 'mot-de-passe-test' });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  return cookie.split(';')[0];
}

async function paidOrder(t, slug = 'casque-audio') {
  const res = await t.api('POST', '/api/checkout', { items: [{ productId: t.product(slug).id, quantity: 1 }], customer: CUSTOMER, provider: 'sandbox' });
  await t.api('POST', `/sandbox/checkout/${sessionIdFrom(res.data.checkoutUrl)}/pay`, { method: 'card', number: '4242424242424242', expiry: '12/34', cvc: '123' });
  return res.data.orderId;
}

test('authentification administrateur', async () => {
  const t = await startServer();
  try {
    assert.equal((await t.api('GET', '/admin/api/stats')).status, 401);
    assert.equal((await t.api('POST', '/admin/api/login', { password: 'faux' })).status, 401);
    const cookie = await login(t);
    assert.equal((await t.api('GET', '/admin/api/stats', undefined, { cookie })).status, 200);
    const tampered = cookie.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
    assert.equal((await t.api('GET', '/admin/api/stats', undefined, { cookie: tampered })).status, 401);
    assert.equal((await t.api('GET', '/admin/api/me', undefined, { cookie })).data.authenticated, true);
  } finally { await t.close(); }
});

test('protection CSRF : origine étrangère et format non JSON refusés', async () => {
  const t = await startServer();
  try {
    const cookie = await login(t);
    const foreign = await t.api('POST', '/admin/api/products', { name: 'X', price: 1, stock: 1 }, { cookie, headers: { origin: 'https://pirate.example' } });
    assert.equal(foreign.status, 403);
    const form = await t.api('POST', '/admin/api/products', undefined, { cookie, raw: 'name=X', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(form.status, 415);
  } finally { await t.close(); }
});

test('gestion des produits : création, slug unique, modification, suppression ou archivage', async () => {
  const t = await startServer();
  try {
    const cookie = await login(t);
    const created = await t.api('POST', '/admin/api/products', { name: 'Thé vert Sencha', price: 950, stock: 10, category: 'Épicerie' }, { cookie });
    assert.equal(created.status, 201);
    assert.equal(created.data.slug, 'the-vert-sencha');
    const dup = await t.api('POST', '/admin/api/products', { name: 'Thé vert Sencha', price: 950, stock: 1 }, { cookie });
    assert.equal(dup.status, 409);
    const badImage = await t.api('POST', '/admin/api/products', { name: 'Image', price: 1, stock: 1, image_url: 'javascript:alert(1)' }, { cookie });
    assert.equal(badImage.status, 400);

    const updated = await t.api('PUT', `/admin/api/products/${created.data.id}`, { price: 1200, active: false }, { cookie });
    assert.equal(updated.data.price, 1200);
    assert.equal(updated.data.active, 0);
    assert.ok(!(await t.api('GET', '/api/products')).data.some((p) => p.id === created.data.id), 'produit inactif masqué');
    assert.deepEqual((await t.api('DELETE', `/admin/api/products/${created.data.id}`, {}, { cookie })).data, { deleted: true });

    await paidOrder(t, 'mug-aube');
    const mugId = t.product('mug-aube').id;
    assert.deepEqual((await t.api('DELETE', `/admin/api/products/${mugId}`, {}, { cookie })).data, { archived: true });
  } finally { await t.close(); }
});

test('commandes : expédition, remboursement et statistiques', async () => {
  const t = await startServer();
  try {
    const cookie = await login(t);
    const a = await paidOrder(t, 'casque-audio');
    const b = await paidOrder(t, 'montre-minimaliste');
    let stats = (await t.api('GET', '/admin/api/stats', undefined, { cookie })).data;
    assert.equal(stats.paidOrders, 2);
    assert.equal(stats.daily.length, 14);
    assert.equal(stats.daily.at(-1).orders, 2);

    const shipped = await t.api('POST', `/admin/api/orders/${a}/ship`, {}, { cookie });
    assert.equal(shipped.data.order.status, 'shipped');
    assert.equal((await t.api('POST', `/admin/api/orders/${a}/ship`, {}, { cookie })).status, 409);

    const refunded = await t.api('POST', `/admin/api/orders/${b}/refund`, {}, { cookie });
    assert.equal(refunded.status, 200, JSON.stringify(refunded.data));
    assert.equal(refunded.data.order.status, 'refunded');
    assert.equal(refunded.data.payments[0].status, 'refunded');
    assert.ok(!('checkout_url' in refunded.data.payments[0]));

    stats = (await t.api('GET', '/admin/api/stats', undefined, { cookie })).data;
    assert.equal(stats.paidOrders, 1, 'les commandes remboursées sortent du chiffre d’affaires');
    const list = (await t.api('GET', '/admin/api/orders?status=refunded', undefined, { cookie })).data;
    assert.deepEqual(list.map((o) => o.id), [b]);
    const search = (await t.api('GET', '/admin/api/orders?q=awa@example', undefined, { cookie })).data;
    assert.equal(search.length, 2);
  } finally { await t.close(); }
});
