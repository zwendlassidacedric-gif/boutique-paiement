'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, CUSTOMER, sessionIdFrom } = require('./helpers');
const { buildConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { openDatabase } = require('../src/db');
const { createLogger } = require('../src/util');
const { formatMoney } = require('../src/money');

const FCFA = { SHOP_CURRENCY: 'XOF', SHOP_COUNTRY: 'CI' };
const CLIENT_CI = { ...CUSTOMER, phone: '+225 07 07 07 07 07', city: 'Abidjan', postalCode: '', country: 'CI' };

test('par défaut, la boutique est en francs CFA (Côte d’Ivoire)', () => {
  const config = buildConfig({ NODE_ENV: 'test' });
  assert.equal(config.currency, 'XOF');
  assert.equal(config.defaultCountry, 'CI');
  assert.equal(config.shippingFee, 2000);
  assert.equal(config.freeShippingFrom, 40000);
  assert.equal(formatMoney(9800, 'XOF'), '9\u202f800\u00a0F\u202fCFA');
  assert.equal(buildConfig({ NODE_ENV: 'test', SHOP_CURRENCY: 'XAF', SHOP_COUNTRY: 'CM' }).currency, 'XAF');
});

test('montants multiples de 5 imposés en F CFA (exigence Mobile Money)', async () => {
  assert.throws(() => buildConfig({ NODE_ENV: 'test', SHIPPING_FEE: '2002' }), /multiple de 5/);
  assert.throws(() => buildConfig({ NODE_ENV: 'test', SHOP_CURRENCY: 'XAF', FREE_SHIPPING_FROM: '40001' }), /multiple de 5/);
  assert.doesNotThrow(() => buildConfig({ NODE_ENV: 'test', SHOP_CURRENCY: 'EUR', SHIPPING_FEE: '4.99' }));

  const t = await startServer(FCFA);
  try {
    const cookie = (await t.api('POST', '/admin/api/login', { password: 'mot-de-passe-test' })).headers.get('set-cookie').split(';')[0];
    const bad = await t.api('POST', '/admin/api/products', { name: 'Pagne wax', price: 12_502, stock: 3 }, { cookie });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /multiple de 5/);
    assert.match(bad.data.error, /12\s500\sF\sCFA/, 'le message propose le montant arrondi');
    const ok = await t.api('POST', '/admin/api/products', { name: 'Pagne wax', price: 12_500, stock: 3 }, { cookie });
    assert.equal(ok.status, 201);
  } finally { await t.close(); }
});

test('parcours en F CFA : prix ronds, livraison 2 000 F, Mobile Money', async () => {
  const t = await startServer(FCFA);
  try {
    const cfg = (await t.api('GET', '/api/config')).data;
    assert.equal(cfg.currency, 'XOF');
    assert.equal(cfg.currencyDecimals, 0);
    assert.equal(cfg.defaultCountry, 'CI');

    const products = (await t.api('GET', '/api/products')).data;
    assert.ok(products.every((p) => p.price % 100 === 0), 'prix de démonstration arrondis à la centaine');
    const mug = t.product('mug-aube');
    assert.equal(mug.price, 9800, '14,90 € ≈ 9 800 F CFA');

    const res = await t.api('POST', '/api/checkout', { items: [{ productId: mug.id, quantity: 2 }], customer: CLIENT_CI, provider: 'sandbox' });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const sid = sessionIdFrom(res.data.checkoutUrl);
    const mm = { method: 'mobile_money', operator: 'wave', phone: '+225 01 23 45 67 89' };
    assert.equal((await t.api('POST', `/sandbox/checkout/${sid}/pay`, mm)).data.status, 'otp_required');
    assert.equal((await t.api('POST', `/sandbox/checkout/${sid}/pay`, { ...mm, otp: '123456' })).data.status, 'succeeded');

    const order = (await t.api('GET', `/api/orders/${res.data.orderId}`)).data;
    assert.equal(order.status, 'paid');
    assert.equal(order.currency, 'XOF');
    assert.equal(order.subtotal, 19_600);
    assert.equal(order.shipping, 2000);
    assert.equal(order.total, 21_600);
    assert.equal(order.total % 5, 0);
  } finally { await t.close(); }
});

test('changer de devise sur une base existante est refusé (les prix seraient faux)', () => {
  const db = openDatabase(':memory:');
  const log = createLogger({ silent: true });
  try {
    createApp({ config: buildConfig({ NODE_ENV: 'test', ...FCFA }), db, log });
    assert.throws(
      () => createApp({ config: buildConfig({ NODE_ENV: 'test', SHOP_CURRENCY: 'EUR' }), db, log }),
      /La base de données est en XOF mais SHOP_CURRENCY vaut EUR/,
    );
    assert.doesNotThrow(() => createApp({ config: buildConfig({ NODE_ENV: 'test', ...FCFA }), db, log }));
  } finally { db.close(); }
});

test('hébergement : URL publique et proxy détectés automatiquement', () => {
  const prod = { NODE_ENV: 'production', ADMIN_PASSWORD: 'un-mot-de-passe-solide', SESSION_SECRET: 'x'.repeat(64) };
  const render = buildConfig({ ...prod, RENDER: 'true', RENDER_EXTERNAL_URL: 'https://ma-boutique.onrender.com' });
  assert.equal(render.baseUrl, 'https://ma-boutique.onrender.com');
  assert.equal(render.trustProxy, true);
  const railway = buildConfig({ ...prod, RAILWAY_ENVIRONMENT: 'production', RAILWAY_PUBLIC_DOMAIN: 'boutique.up.railway.app' });
  assert.equal(railway.baseUrl, 'https://boutique.up.railway.app');
  assert.equal(railway.trustProxy, true);
  const custom = buildConfig({ ...prod, RENDER: 'true', RENDER_EXTERNAL_URL: 'https://x.onrender.com', BASE_URL: 'https://www.ma-boutique.ci/' });
  assert.equal(custom.baseUrl, 'https://www.ma-boutique.ci', 'BASE_URL (domaine personnalisé) reste prioritaire');
  assert.equal(buildConfig({ NODE_ENV: 'test' }).trustProxy, false);
});

test('configuration e-mail : Gmail détecté, mot de passe d’application nettoyé, absence signalée sans bloquer', () => {
  const prod = { NODE_ENV: 'production', ADMIN_PASSWORD: 'un-mot-de-passe-solide', SESSION_SECRET: 'x'.repeat(64), BASE_URL: 'https://b.example' };
  const gmail = buildConfig({
    ...prod, SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'Boutique@gmail.com', SMTP_PASS: 'abcd efgh ijkl mnop', SHOP_NOTIFY_EMAIL: 'gerant@example.com',
  });
  assert.equal(gmail.mail.transport, 'smtp');
  assert.equal(gmail.mail.smtp.pass, 'abcdefghijklmnop');
  assert.equal(gmail.mail.smtp.port, 465);
  assert.equal(gmail.mail.smtp.secure, true);
  assert.equal(gmail.mail.from, 'boutique@gmail.com', 'expéditeur = compte Gmail par défaut');
  assert.equal(gmail.mail.replyTo, 'gerant@example.com');
  assert.deepEqual(gmail.warnings, []);

  const none = buildConfig(prod);
  assert.equal(none.mail.transport, 'none');
  assert.ok(none.warnings.some((w) => /confirmation de commande/.test(w)), 'avertissement, pas de plantage');

  const incomplete = buildConfig({ ...prod, SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'boutique@gmail.com' });
  assert.equal(incomplete.mail.transport, 'none');
  assert.match(incomplete.mail.disabledReason, /SMTP_PASS/);

  assert.throws(() => buildConfig({ ...prod, SHOP_NOTIFY_EMAIL: 'pas-une-adresse' }), /SHOP_NOTIFY_EMAIL/);
  assert.throws(() => buildConfig({ ...prod, MAIL_TRANSPORT: 'pigeon' }), /MAIL_TRANSPORT invalide/);
});
