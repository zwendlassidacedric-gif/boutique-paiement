'use strict';
const http = require('node:http');
const { buildConfig } = require('../src/config');
const { createApp } = require('../src/app');
const { openDatabase } = require('../src/db');
const { createLogger } = require('../src/util');

/**
 * Démarre une instance isolée (base SQLite en mémoire, port aléatoire).
 * Par défaut en euros (tests historiques) ; les tests FCFA passent SHOP_CURRENCY=XOF.
 */
async function startServer(env = {}, { fetchImpl, mailTransport } = {}) {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const config = buildConfig({
    NODE_ENV: 'test', ADMIN_PASSWORD: 'mot-de-passe-test', BASE_URL: base, SHOP_CURRENCY: 'EUR', SHOP_COUNTRY: 'FR', ...env,
  });
  const db = openDatabase(':memory:');
  const { app, ctx } = createApp({ config, db, log: createLogger({ silent: true }), fetchImpl, mailTransport });
  server.on('request', app);

  async function api(method, path, body, { cookie, headers = {}, raw } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      redirect: 'manual',
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  }

  return {
    base,
    config,
    ctx,
    db,
    api,
    product: (slug) => ({ ...db.prepare('SELECT * FROM products WHERE slug = ?').get(slug) }),
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => { db.close(); resolve(); }); }),
  };
}

const CUSTOMER = {
  name: 'Awa Koné',
  email: 'awa@example.com',
  phone: '+33 6 12 34 56 78',
  address: '12 rue des Lilas',
  city: 'Lyon',
  postalCode: '69003',
  country: 'FR',
};

const sessionIdFrom = (checkoutUrl) => new URL(checkoutUrl).pathname.split('/').pop();

/** Faux moyen d'envoi : garde les messages en mémoire, peut simuler des pannes. */
function fakeMailTransport() {
  const transport = {
    name: 'fake',
    label: 'faux transport de test',
    sent: [],
    failNext: 0,
    failPermanently: false,
    async send(message) {
      if (transport.failNext > 0) {
        transport.failNext -= 1;
        const err = new Error('Serveur SMTP injoignable (ETIMEDOUT).');
        err.permanent = transport.failPermanently;
        throw err;
      }
      transport.sent.push(message);
      return { messageId: `<fake-${transport.sent.length}@test>` };
    },
  };
  return transport;
}

/** Laisse passer les envois programmés par setImmediate puis attend la fin de l'envoi en cours. */
async function settleMail(ctx) {
  await new Promise((resolve) => setImmediate(resolve));
  await ctx.mailer.flush();
}

module.exports = { startServer, CUSTOMER, sessionIdFrom, fakeMailTransport, settleMail };
