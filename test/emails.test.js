'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer, CUSTOMER, sessionIdFrom, fakeMailTransport, settleMail } = require('./helpers');
const { sign } = require('../src/providers/sandbox');
const templates = require('../src/mail/templates');

const CARD_OK = { method: 'card', number: '4242 4242 4242 4242', expiry: '12/34', cvc: '123' };
const CLIENT_CI = { ...CUSTOMER, phone: '+225 07 07 07 07 07', city: 'Abidjan', postalCode: '', country: 'CI', address: 'Cocody, rue des Jardins' };
const MAIL_ENV = { SHOP_CURRENCY: 'XOF', SHOP_COUNTRY: 'CI', SHOP_NAME: 'Boutique Test', MAIL_FROM: 'boutique@example.com', SHOP_NOTIFY_EMAIL: 'gerant@example.com' };

async function login(t) {
  const res = await t.api('POST', '/admin/api/login', { password: 'mot-de-passe-test' });
  return res.headers.get('set-cookie').split(';')[0];
}

async function payOrder(t, { slug = 'mug-aube', customer = CLIENT_CI } = {}) {
  const res = await t.api('POST', '/api/checkout', { items: [{ productId: t.product(slug).id, quantity: 1 }], customer, provider: 'sandbox' });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  const sid = sessionIdFrom(res.data.checkoutUrl);
  const paid = await t.api('POST', `/sandbox/checkout/${sid}/pay`, CARD_OK);
  assert.equal(paid.data.status, 'succeeded');
  return { orderId: res.data.orderId, sid };
}

const emailsOf = (t, orderId) => t.db.prepare('SELECT * FROM emails WHERE order_id = ? ORDER BY id').all(orderId).map((r) => ({ ...r }));

test('paiement : confirmation au client et alerte au marchand, jamais en double', async () => {
  const mail = fakeMailTransport();
  const t = await startServer(MAIL_ENV, { mailTransport: mail });
  try {
    const { orderId, sid } = await payOrder(t);
    await settleMail(t.ctx);
    const order = t.ctx.orders.get(orderId);

    assert.equal(mail.sent.length, 2);
    const [client, merchant] = mail.sent;
    assert.equal(client.to, 'awa@example.com');
    assert.deepEqual(client.from, { name: 'Boutique Test', email: 'boutique@example.com' });
    assert.equal(client.replyTo, 'gerant@example.com', 'le client répond au gérant');
    assert.match(client.subject, new RegExp(`Commande ${order.reference} confirmée`));
    assert.match(client.html, /Merci pour votre commande, Awa/);
    assert.match(client.html, /F\sCFA/, 'montants en francs CFA');
    assert.match(client.html, /Côte d’Ivoire/);
    assert.match(client.html, /Visa •••• 4242/);
    assert.ok(client.text.includes(`${t.base}/commande?id=${orderId}`), 'lien de suivi dans la version texte');

    assert.equal(merchant.to, 'gerant@example.com');
    assert.equal(merchant.replyTo, 'awa@example.com', 'le gérant répond directement au client');
    assert.match(merchant.subject, new RegExp(`Nouvelle commande ${order.reference}`));
    assert.match(merchant.html, new RegExp(`/admin/#commande=${orderId}`));
    assert.match(merchant.html, /\+225 07 07 07 07 07/);

    const rows = emailsOf(t, orderId);
    assert.deepEqual(rows.map((r) => [r.kind, r.status, r.attempts]), [['order_confirmation', 'sent', 1], ['merchant_new_order', 'sent', 1]]);
    assert.ok(rows.every((r) => r.provider_message_id && r.sent_at));

    // Rejeu : un second webhook « payé » ne renvoie rien.
    const body = JSON.stringify({ id: 'evt_rejeu', type: 'payment.succeeded', data: { session_id: sid, amount: order.total, currency: 'XOF' } });
    await t.api('POST', '/webhooks/sandbox', undefined, { raw: body, headers: { 'x-sandbox-signature': sign(t.config.sandbox.webhookSecret, body) } });
    await t.api('GET', `/api/orders/${orderId}`);
    await settleMail(t.ctx);
    assert.equal(mail.sent.length, 2);
    assert.equal(emailsOf(t, orderId).length, 2);
  } finally { await t.close(); }
});

test('panne temporaire : nouvel essai programmé, puis envoi', async () => {
  const mail = fakeMailTransport();
  mail.failNext = 1;
  const t = await startServer({ ...MAIL_ENV, SHOP_NOTIFY_EMAIL: '' }, { mailTransport: mail });
  try {
    const { orderId } = await payOrder(t);
    await settleMail(t.ctx);
    let [row] = emailsOf(t, orderId);
    assert.equal(row.status, 'pending');
    assert.equal(row.attempts, 1);
    assert.match(row.last_error, /ETIMEDOUT/);
    const delay = Date.parse(row.next_attempt_at) - Date.now();
    assert.ok(delay > 50_000 && delay <= 60_000, `nouvel essai dans ~1 min (${delay} ms)`);

    await t.ctx.mailer.flush();
    assert.equal(mail.sent.length, 0, 'pas de nouvel essai avant l’heure prévue');

    t.db.prepare('UPDATE emails SET next_attempt_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), row.id);
    await t.ctx.mailer.flush();
    [row] = emailsOf(t, orderId);
    assert.equal(row.status, 'sent');
    assert.equal(row.attempts, 2);
    assert.equal(row.last_error, '');
    assert.equal(mail.sent.length, 1);
  } finally { await t.close(); }
});

test('erreur définitive puis renvoi manuel depuis l’administration', async () => {
  const mail = fakeMailTransport();
  mail.failNext = 1;
  mail.failPermanently = true;
  const t = await startServer({ ...MAIL_ENV, SHOP_NOTIFY_EMAIL: '' }, { mailTransport: mail });
  try {
    const { orderId } = await payOrder(t);
    await settleMail(t.ctx);
    let [row] = emailsOf(t, orderId);
    assert.equal(row.status, 'failed', 'une erreur définitive n’est pas réessayée');

    const cookie = await login(t);
    const stats = (await t.api('GET', '/admin/api/stats', undefined, { cookie })).data;
    assert.equal(stats.mail.counts.failed, 1);
    const detail = (await t.api('GET', `/admin/api/orders/${orderId}`, undefined, { cookie })).data;
    assert.equal(detail.emails[0].kindLabel, 'Confirmation de commande (client)');
    assert.ok(!('html' in detail.emails[0]), 'la liste ne transporte pas le contenu');

    const resent = await t.api('POST', `/admin/api/emails/${row.id}/resend`, {}, { cookie });
    assert.equal(resent.status, 200);
    assert.equal(resent.data.status, 'sent');
    assert.equal(mail.sent.length, 1);
  } finally { await t.close(); }
});

test('abandon après 6 tentatives', async () => {
  const mail = fakeMailTransport();
  mail.failNext = 99;
  const t = await startServer({ ...MAIL_ENV, SHOP_NOTIFY_EMAIL: '' }, { mailTransport: mail });
  try {
    const { orderId } = await payOrder(t);
    await settleMail(t.ctx);
    for (let i = 0; i < 6; i += 1) {
      t.db.prepare("UPDATE emails SET next_attempt_at = ? WHERE status = 'pending'").run(new Date(Date.now() - 1000).toISOString());
      await t.ctx.mailer.flush();
    }
    const [row] = emailsOf(t, orderId);
    assert.equal(row.status, 'failed');
    assert.equal(row.attempts, 6);
  } finally { await t.close(); }
});

test('expédition et remboursement : le client est prévenu', async () => {
  const mail = fakeMailTransport();
  const t = await startServer({ ...MAIL_ENV, SHOP_NOTIFY_EMAIL: '' }, { mailTransport: mail });
  try {
    const cookie = await login(t);
    const a = await payOrder(t, { slug: 'casque-audio' });
    const b = await payOrder(t, { slug: 'carnet-a5' });
    await t.api('POST', `/admin/api/orders/${a.orderId}/ship`, {}, { cookie });
    await t.api('POST', `/admin/api/orders/${b.orderId}/refund`, {}, { cookie });
    await settleMail(t.ctx);
    const subjects = mail.sent.map((m) => m.subject);
    assert.equal(subjects.filter((s) => /confirmée/.test(s)).length, 2);
    assert.ok(subjects.some((s) => /est en route/.test(s)));
    assert.ok(subjects.some((s) => /Remboursement de votre commande/.test(s)));
    const shipped = mail.sent.find((m) => /en route/.test(m.subject));
    assert.match(shipped.html, /\+225 07 07 07 07 07/, 'le numéro du client est rappelé pour le livreur');
  } finally { await t.close(); }
});

test('sécurité : données client échappées, aperçu réservé à l’administrateur', async () => {
  const mail = fakeMailTransport();
  const t = await startServer({ ...MAIL_ENV, SHOP_NOTIFY_EMAIL: '' }, { mailTransport: mail });
  try {
    const evil = { ...CLIENT_CI, name: 'Awa <b>Koné</b>', address: '"><img src=x onerror=alert(1)>' };
    const { orderId } = await payOrder(t, { customer: evil });
    await settleMail(t.ctx);
    const [message] = mail.sent;
    assert.ok(!message.html.includes('<img src=x'), 'aucune balise injectée');
    assert.ok(message.html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(!message.html.includes('<b>Koné</b>'));

    const [row] = emailsOf(t, orderId);
    assert.equal((await t.api('GET', `/admin/api/emails/${row.id}/preview`)).status, 401);
    const cookie = await login(t);
    const preview = await t.api('GET', `/admin/api/emails/${row.id}/preview`, undefined, { cookie });
    assert.equal(preview.status, 200);
    assert.match(preview.headers.get('content-security-policy'), /default-src 'none'/);
    assert.ok(!/script-src/.test(preview.headers.get('content-security-policy')), 'aucun script autorisé');
  } finally { await t.close(); }
});

test('e-mail de test depuis l’administration', async () => {
  const mail = fakeMailTransport();
  const t = await startServer(MAIL_ENV, { mailTransport: mail });
  try {
    const cookie = await login(t);
    assert.equal((await t.api('POST', '/admin/api/emails/test', { to: 'pas-une-adresse' }, { cookie })).status, 400);
    const ok = await t.api('POST', '/admin/api/emails/test', { to: 'gerant@example.com' }, { cookie });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.match(mail.sent[0].subject, /E-mail de test/);
    mail.failNext = 1;
    const ko = await t.api('POST', '/admin/api/emails/test', { to: 'gerant@example.com' }, { cookie });
    assert.equal(ko.status, 502);
    assert.match(ko.data.error, /ETIMEDOUT/, 'l’erreur réelle est montrée à l’administrateur');
  } finally { await t.close(); }
});

test('sans service d’envoi configuré : e-mails marqués « non envoyés », la commande aboutit', async () => {
  const t = await startServer({ SHOP_CURRENCY: 'XOF', SHOP_NOTIFY_EMAIL: 'gerant@example.com' });
  try {
    const { orderId } = await payOrder(t);
    await settleMail(t.ctx);
    assert.equal(t.ctx.orders.get(orderId).status, 'paid');
    const rows = emailsOf(t, orderId);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.status === 'skipped' && /Non envoyé/.test(r.last_error)));
  } finally { await t.close(); }
});

test('développement : les e-mails sont écrits dans un dossier local', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boutique-mails-'));
  const t = await startServer({ ...MAIL_ENV, MAIL_TRANSPORT: 'outbox', MAIL_OUTBOX_DIR: dir, SHOP_NOTIFY_EMAIL: '' });
  try {
    const { orderId } = await payOrder(t);
    await settleMail(t.ctx);
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1);
    const html = fs.readFileSync(path.join(dir, files[0]), 'utf8');
    assert.match(html, new RegExp(t.ctx.orders.get(orderId).reference));
  } finally {
    await t.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Brevo : appel API conforme, refus définitif sur erreur 400', async () => {
  const calls = [];
  let reply = { status: 201, body: { messageId: '<brevo-1@smtp-relay>' } };
  const fakeFetch = async (url, init) => {
    if (!String(url).startsWith('https://api.brevo.com')) return fetch(url, init);
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json' } });
  };
  const t = await startServer({ ...MAIL_ENV, BREVO_API_KEY: 'xkeysib-test' }, { fetchImpl: fakeFetch });
  try {
    assert.equal(t.config.mail.transport, 'brevo');
    const first = await payOrder(t);
    await settleMail(t.ctx);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://api.brevo.com/v3/smtp/email');
    assert.equal(calls[0].headers['api-key'], 'xkeysib-test');
    assert.deepEqual(calls[0].body.sender, { name: 'Boutique Test', email: 'boutique@example.com' });
    assert.deepEqual(calls[0].body.to, [{ email: 'awa@example.com' }]);
    assert.deepEqual(calls[0].body.replyTo, { email: 'gerant@example.com' });
    assert.ok(calls[0].body.htmlContent && calls[0].body.textContent);
    assert.equal(emailsOf(t, first.orderId)[0].provider_message_id, '<brevo-1@smtp-relay>');

    reply = { status: 400, body: { code: 'invalid_parameter', message: 'sender is not valid' } };
    const second = await payOrder(t, { slug: 'carnet-a5' });
    await settleMail(t.ctx);
    const rows = emailsOf(t, second.orderId);
    assert.ok(rows.every((r) => r.status === 'failed'));
    assert.match(rows[0].last_error, /sender is not valid/);
  } finally { await t.close(); }
});

test('un modèle d’e-mail défaillant ne bloque jamais la validation du paiement', async () => {
  const mail = fakeMailTransport();
  const t = await startServer(MAIL_ENV, { mailTransport: mail });
  const original = templates.render;
  templates.render = () => { throw new Error('modèle cassé'); };
  try {
    const { orderId } = await payOrder(t);
    await settleMail(t.ctx);
    const order = t.ctx.orders.get(orderId);
    assert.equal(order.status, 'paid', 'la commande est payée malgré l’erreur');
    assert.match(order.note, /non préparé : modèle cassé/);
    assert.equal(emailsOf(t, orderId).length, 0);
    assert.equal(mail.sent.length, 0);
  } finally {
    templates.render = original;
    await t.close();
  }
});
