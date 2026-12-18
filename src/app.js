'use strict';
const path = require('node:path');
const express = require('express');
const { ROOT } = require('./config');
const { openDatabase, seedDemoProducts, lockShopCurrency } = require('./db');
const { AppError, escapeHtml, createLogger } = require('./util');
const { securityHeaders, createAdminAuth } = require('./security');
const { createCatalog } = require('./services/catalog');
const { createOrders } = require('./services/orders');
const { createPayments } = require('./services/payments');
const { createMailer } = require('./mail/mailer');
const { createProviderRegistry } = require('./providers');
const { shopRoutes } = require('./routes/shop');
const { webhookRoutes } = require('./routes/webhooks');
const { adminRoutes } = require('./routes/admin');
const { sandboxRoutes } = require('./routes/sandbox');

const API_PREFIXES = ['/api/', '/admin/api/', '/webhooks/', '/sandbox/checkout/'];

function errorHandler(log) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    const status = Number(err.status || err.statusCode) || 500;
    let message;
    if (err instanceof AppError) message = err.message;
    else if (status === 413) message = 'Requête trop volumineuse.';
    else if (status === 400) message = 'Requête invalide.';
    else if (status === 404) message = 'Page introuvable.';
    else message = 'Une erreur interne est survenue.';
    if (status >= 500) log.error(`${req.method} ${req.originalUrl} :`, err);
    if (res.headersSent) return undefined;

    const wantsJson = API_PREFIXES.some((p) => req.originalUrl.startsWith(p)) && !(req.method === 'GET' && req.originalUrl.startsWith('/sandbox/'));
    if (wantsJson) {
      return res.status(status).json({ error: message, ...(err instanceof AppError && err.details ? { details: err.details } : {}) });
    }
    return res.status(status).type('html').send(`<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${status}</title>
<link rel="stylesheet" href="/css/style.css"></head><body class="error-page"><main>
<p class="eyebrow">Erreur ${status}</p><h1>${escapeHtml(message)}</h1><p><a class="btn" href="/">Retour à la boutique</a></p>
</main></body></html>`);
  };
}

/**
 * Construit l'application. Les dépendances (base, logger, fetch) sont injectables pour les tests.
 */
function createApp({ config, db, log = createLogger(), fetchImpl = globalThis.fetch, mailTransport } = {}) {
  const database = db || openDatabase(config.dbPath);
  lockShopCurrency(database, config.currency);
  if (config.seedDemo) seedDemoProducts(database, config.currency);

  const ctx = { config, db: database, log, fetchImpl };
  ctx.auth = createAdminAuth(config);
  ctx.mailer = createMailer(ctx, { transport: mailTransport });
  ctx.catalog = createCatalog(ctx);
  ctx.orders = createOrders(ctx);
  ctx.providers = createProviderRegistry(ctx);
  ctx.payments = createPayments(ctx);

  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);
  app.use(securityHeaders(config));

  app.get('/health', (req, res) => {
    database.prepare('SELECT 1').get(); // vérifie que la base répond
    res.json({ status: 'ok' });
  });
  app.use('/webhooks', webhookRoutes(ctx)); // avant express.json : corps brut nécessaire
  app.use(express.json({ limit: '100kb' }));
  app.use('/api', shopRoutes(ctx));
  app.use('/admin/api', adminRoutes(ctx));
  if (ctx.providers.has('sandbox')) app.use('/sandbox', sandboxRoutes(ctx));
  app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'], maxAge: config.isProd ? '1h' : 0 }));

  app.use((req, res, next) => next(new AppError(404, 'Page introuvable.')));
  app.use(errorHandler(log));

  return { app, ctx };
}

module.exports = { createApp };
