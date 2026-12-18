'use strict';
const { loadDotEnv, buildConfig } = require('./config');
const { createApp } = require('./app');
const { createLogger } = require('./util');
const { formatMoney } = require('./money');

loadDotEnv();
const log = createLogger();

let config;
try {
  config = buildConfig();
} catch (err) {
  log.error(`Configuration invalide : ${err.message}`);
  process.exit(1);
}

let app;
let ctx;
try {
  ({ app, ctx } = createApp({ config, log }));
} catch (err) {
  log.error(`Démarrage impossible : ${err.message}`);
  process.exit(1);
}

const server = app.listen(config.port, () => {
  log.info(`${config.shopName} démarrée sur ${config.baseUrl} (${config.env})`);
  log.info(`Devise : ${config.currency} · livraison ${formatMoney(config.shippingFee, config.currency, config.locale)}`
    + (config.freeShippingFrom ? `, offerte dès ${formatMoney(config.freeShippingFrom, config.currency, config.locale)}` : ''));
  log.info(`Moyens de paiement : ${ctx.providers.available().map((p) => p.name).join(', ') || 'AUCUN — configurez un prestataire'}`);
  log.info(`Administration : ${config.baseUrl}/admin/`);
  const mail = ctx.mailer.status();
  log.info(mail.enabled
    ? `E-mails : ${mail.label}, expéditeur ${mail.from}${mail.notify.length ? `, nouvelles commandes signalées à ${mail.notify.join(', ')}` : ''}`
    : `E-mails : désactivés (${mail.reason})`);
  for (const warning of config.warnings) log.warn(warning);

  const recovered = ctx.mailer.recover();
  if (recovered) log.warn(`${recovered} e-mail(s) interrompu(s) remis dans la file d’envoi.`);
  ctx.mailer.scheduleFlush();
});

// Relance périodique des e-mails en attente (échecs temporaires, redémarrages).
const mailTimer = setInterval(() => {
  ctx.mailer.flush().catch((err) => log.error('Envoi des e-mails :', err));
}, 30_000);

// Expiration périodique des commandes non payées (libère le stock réservé).
const expiryTimer = setInterval(() => {
  ctx.payments.expireOverdueOrders()
    .then((n) => n && log.info(`${n} commande(s) expirée(s), stock libéré.`))
    .catch((err) => log.error('Tâche d’expiration :', err));
}, 60_000);

function shutdown(signal) {
  log.info(`${signal} reçu, arrêt en cours…`);
  clearInterval(expiryTimer);
  clearInterval(mailTimer);
  server.close(() => {
    ctx.db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
