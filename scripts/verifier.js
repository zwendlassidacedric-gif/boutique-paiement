'use strict';
/**
 * Vérifie la configuration avant une mise en ligne, sans jamais afficher de secret.
 *
 *   npm run verifier                         → résumé de la configuration
 *   npm run verifier -- --email vous@exemple.com   → envoie en plus un e-mail de test
 */
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { loadDotEnv, buildConfig } = require('../src/config');
const { formatMoney } = require('../src/money');
const { createTransport } = require('../src/mail/transports');
const { testEmail } = require('../src/mail/templates');

const args = process.argv.slice(2);
const emailIndex = args.indexOf('--email');
const testTo = emailIndex >= 0 ? args[emailIndex + 1] : null;

const ok = (s) => console.log(`  ✓ ${s}`);
const warn = (s) => console.log(`  ! ${s}`);
const info = (s) => console.log(`    ${s}`);
const secret = (value) => (value ? `défini (${value.length} caractères)` : 'non défini');

loadDotEnv();
let config;
try {
  config = buildConfig();
} catch (err) {
  console.error(`\n✗ Configuration invalide : ${err.message}\n`);
  process.exit(1);
}

(async () => {
  const m = (minor) => formatMoney(minor, config.currency, config.locale);
  console.log(`\n${config.shopName} — environnement « ${config.env} »\n`);

  console.log('Boutique');
  ok(`Adresse publique : ${config.baseUrl}`);
  ok(`Devise : ${config.currency} · pays par défaut : ${config.defaultCountry} · fuseau : ${config.timeZone}`);
  ok(`Livraison : ${m(config.shippingFee)}${config.freeShippingFrom ? `, offerte dès ${m(config.freeShippingFrom)}` : ''}`);
  if (config.trustProxy) ok('Derrière le proxy de l’hébergeur (TRUST_PROXY) : limites de débit par adresse IP réelle');

  console.log('\nBase de données');
  if (fs.existsSync(config.dbPath)) {
    const db = new DatabaseSync(config.dbPath, { readOnly: true });
    try {
      const hasSettings = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get();
      const stored = hasSettings ? db.prepare("SELECT value FROM settings WHERE key = 'currency'").get()?.value : null;
      const { n } = db.prepare('SELECT COUNT(*) AS n FROM orders').get();
      ok(`${config.dbPath} (${n} commande(s))`);
      if (stored && stored !== config.currency) warn(`La base est en ${stored} : la boutique refusera de démarrer en ${config.currency}.`);
    } finally { db.close(); }
  } else {
    ok(`${config.dbPath} (sera créée au premier démarrage)`);
  }

  console.log('\nPaiement');
  if (config.sandbox.enabled) (config.isProd ? warn : ok)(`Mode test (paiements simulés) ACTIVÉ${config.isProd ? ' en production : à désactiver avant d’accepter de vrais clients' : ''}`);
  if (config.cinetpay.apiKey && config.cinetpay.siteId) ok(`CinetPay (Mobile Money) : site ${config.cinetpay.siteId}, clé ${secret(config.cinetpay.apiKey)}`);
  else info('CinetPay (Mobile Money) : non configuré');
  if (config.stripe.secretKey) {
    ok(`Stripe : clé ${config.stripe.secretKey.startsWith('sk_live_') ? 'LIVE' : 'de test'}, secret de webhook ${secret(config.stripe.webhookSecret)}`);
  } else info('Stripe (carte bancaire) : non configuré');
  if (!config.sandbox.enabled && !config.stripe.secretKey && !(config.cinetpay.apiKey && config.cinetpay.siteId)) {
    warn('Aucun moyen de paiement actif : les clients ne pourront pas commander.');
  }

  console.log('\nE-mails');
  const mail = config.mail;
  const transport = createTransport(mail, { log: { info() {}, warn() {}, error() {} } });
  if (transport.disabled) warn(`Désactivés : ${transport.reason}`);
  else {
    ok(`Envoi via ${transport.label}`);
    ok(`Expéditeur : "${mail.fromName}" <${mail.from}> · réponses à : ${mail.replyTo || mail.from}`);
    if (mail.transport === 'smtp') info(`Serveur ${mail.smtp.host}:${mail.smtp.port} (${mail.smtp.secure ? 'TLS' : 'STARTTLS'}), mot de passe ${secret(mail.smtp.pass)}`);
    if (mail.transport === 'brevo') info(`Clé API Brevo ${secret(mail.brevo.apiKey)}`);
  }
  if (mail.notify.length) ok(`Nouvelles commandes signalées à : ${mail.notify.join(', ')}`);

  if (config.warnings.length) {
    console.log('\nPoints d’attention');
    for (const w of config.warnings) warn(w);
  }

  if (testTo) {
    console.log(`\nE-mail de test vers ${testTo}…`);
    try {
      const { subject, html, text } = testEmail({ config, transportLabel: transport.label });
      await transport.send({ from: { name: mail.fromName, email: mail.from }, to: testTo, replyTo: mail.replyTo, subject, html, text });
      ok('Envoyé. Vérifiez la boîte de réception (et les indésirables).');
    } catch (err) {
      console.log(`  ✗ Échec : ${err.message}`);
      process.exitCode = 1;
    } finally {
      transport.close?.();
    }
  } else if (!transport.disabled) {
    info('\nPour tester l’envoi : npm run verifier -- --email votre@adresse.com');
  }
  console.log('');
})();
