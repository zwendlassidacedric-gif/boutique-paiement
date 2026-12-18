'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { toMinor, currencyDecimals, requiresMultipleOf5 } = require('./money');

const ROOT = path.resolve(__dirname, '..');

/** Charge le fichier .env s'il existe (fonction native de Node ≥ 21.7). */
function loadDotEnv(file = path.join(ROOT, '.env')) {
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

const bool = (value, fallback) => {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on', 'oui'].includes(String(value).toLowerCase());
};
const int = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
};

const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]{2,}$/;
const isEmail = (value) => EMAIL_RE.test(value) && value.length <= 254;
const emailList = (value) => String(value || '').split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);

/**
 * URL publique de la boutique. Sur les hébergeurs courants, elle est déduite automatiquement
 * des variables qu'ils fournissent (Render, Railway, Fly.io) ; BASE_URL reste prioritaire.
 */
function publicUrl(env, port) {
  if (env.BASE_URL) return env.BASE_URL;
  if (env.RENDER_EXTERNAL_URL) return env.RENDER_EXTERNAL_URL;
  if (env.RAILWAY_PUBLIC_DOMAIN) return `https://${env.RAILWAY_PUBLIC_DOMAIN}`;
  if (env.FLY_APP_NAME) return `https://${env.FLY_APP_NAME}.fly.dev`;
  return `http://localhost:${port}`;
}
const behindHostingProxy = (env) => Boolean(env.RENDER || env.RAILWAY_ENVIRONMENT || env.FLY_APP_NAME);

/** Choisit le moyen d'envoi des e-mails et vérifie qu'il est complet (sans jamais bloquer le démarrage). */
function buildMailConfig(env, { isProd, nodeEnv, shopName, warnings }) {
  const smtpHost = (env.SMTP_HOST || '').trim();
  const isGmail = /(^|\.)gmail\.com$|googlemail\.com$/i.test(smtpHost);
  const smtpPort = int(env.SMTP_PORT, 465);
  const smtpUser = (env.SMTP_USER || '').trim();
  // Les mots de passe d'application Google s'affichent par groupes de 4 lettres : on retire les espaces.
  const smtpPass = isGmail ? String(env.SMTP_PASS || '').replace(/\s+/g, '') : String(env.SMTP_PASS || '');
  const brevoKey = (env.BREVO_API_KEY || '').trim();

  let transport = (env.MAIL_TRANSPORT || '').trim().toLowerCase();
  if (!transport) {
    if (smtpHost) transport = 'smtp';
    else if (brevoKey) transport = 'brevo';
    else if (nodeEnv === 'test') transport = 'none';
    else transport = isProd ? 'none' : 'outbox';
  }
  if (!['smtp', 'brevo', 'outbox', 'none'].includes(transport)) {
    throw new Error(`MAIL_TRANSPORT invalide : « ${transport} » (smtp, brevo, outbox ou none).`);
  }

  const from = (env.MAIL_FROM || smtpUser || '').trim().toLowerCase();
  const notify = emailList(env.SHOP_NOTIFY_EMAIL);
  const mail = {
    transport,
    from,
    fromName: (env.MAIL_FROM_NAME || shopName).replace(/[\r\n"<>]/g, '').trim(),
    replyTo: (env.MAIL_REPLY_TO || notify[0] || from || '').trim().toLowerCase(),
    notify,
    smtp: {
      host: smtpHost,
      port: smtpPort,
      secure: bool(env.SMTP_SECURE, smtpPort === 465),
      user: smtpUser,
      pass: smtpPass,
      isGmail,
    },
    brevo: { apiKey: brevoKey, apiBase: (env.BREVO_API_BASE || 'https://api.brevo.com/v3').replace(/\/+$/, '') },
    outboxDir: env.MAIL_OUTBOX_DIR || path.join(ROOT, 'data', 'emails'),
    disabledReason: '',
  };

  const disable = (reason) => {
    mail.disabledReason = reason;
    mail.transport = 'none';
    warnings.push(`E-mails désactivés : ${reason}`);
  };
  for (const address of notify) {
    if (!isEmail(address)) throw new Error(`SHOP_NOTIFY_EMAIL contient une adresse invalide : « ${address} ».`);
  }
  if (mail.replyTo && !isEmail(mail.replyTo)) throw new Error(`MAIL_REPLY_TO invalide : « ${mail.replyTo} ».`);

  if (transport === 'smtp') {
    if (!smtpHost) disable('SMTP_HOST manquant.');
    else if (!smtpUser || !smtpPass) disable('SMTP_USER et SMTP_PASS sont nécessaires pour l’envoi SMTP.');
    else if (isGmail && smtpPass.length !== 16) {
      warnings.push('SMTP_PASS ne ressemble pas à un mot de passe d’application Google (16 lettres). '
        + 'Gmail refuse le mot de passe habituel du compte : créez-en un sur https://myaccount.google.com/apppasswords.');
    }
    if (isGmail && from && smtpUser && from !== smtpUser.toLowerCase()) {
      warnings.push('Avec Gmail, MAIL_FROM devrait être l’adresse du compte (SMTP_USER) ou un alias validé dans Gmail ; sinon Gmail la remplace.');
    }
  }
  if (transport === 'brevo' && !brevoKey) disable('BREVO_API_KEY manquant.');
  if (mail.transport === 'outbox' && !from) mail.from = 'boutique@example.com'; // aperçu local uniquement
  else if (['smtp', 'brevo'].includes(mail.transport) && !isEmail(from)) disable('MAIL_FROM (adresse d’expédition) manquant ou invalide.');
  if (transport === 'none' && isProd && !env.MAIL_TRANSPORT) {
    mail.disabledReason = 'aucun service d’envoi configuré';
    warnings.push('Aucun envoi d’e-mail configuré (SMTP_HOST ou BREVO_API_KEY) : les clients ne recevront pas de confirmation de commande.');
  }
  if (transport === 'none' && !mail.disabledReason) mail.disabledReason = 'envoi désactivé (MAIL_TRANSPORT=none)';
  if (mail.transport !== 'none' && !notify.length) {
    warnings.push('SHOP_NOTIFY_EMAIL non défini : vous ne serez pas prévenu par e-mail des nouvelles commandes.');
  }
  return mail;
}

function buildConfig(env = process.env) {
  const nodeEnv = env.NODE_ENV || 'development';
  const isProd = nodeEnv === 'production';
  const port = int(env.PORT, 3000);
  const currency = (env.SHOP_CURRENCY || 'XOF').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`SHOP_CURRENCY invalide : « ${currency} » (code ISO 4217 attendu, ex. EUR, XOF).`);
  const zeroDecimal = currencyDecimals(currency) === 0;
  const warnings = [];

  const config = {
    env: nodeEnv,
    isProd,
    port,
    baseUrl: publicUrl(env, port).trim().replace(/\/+$/, ''),
    // Derrière le proxy d'un hébergeur, l'IP du client est dans X-Forwarded-For (limites de débit par IP).
    trustProxy: bool(env.TRUST_PROXY, behindHostingProxy(env)),
    shopName: env.SHOP_NAME || 'Ma Boutique',
    currency,
    locale: env.SHOP_LOCALE || 'fr-FR',
    // Fuseau utilisé pour les dates des e-mails (Abidjan = GMT, sans heure d'été).
    timeZone: env.SHOP_TIMEZONE || 'Africa/Abidjan',
    defaultCountry: (env.SHOP_COUNTRY || 'CI').trim().toUpperCase(),
    shippingFee: toMinor(env.SHIPPING_FEE || (zeroDecimal ? '2000' : '4.90'), currency),
    freeShippingFrom: toMinor(env.FREE_SHIPPING_FROM || (zeroDecimal ? '40000' : '60'), currency),
    orderTtlMinutes: Math.max(5, int(env.ORDER_TTL_MINUTES, 30)),
    dbPath: env.DATABASE_PATH || path.join(ROOT, 'data', 'boutique.db'),
    seedDemo: bool(env.SEED_DEMO, true),
    admin: {
      password: env.ADMIN_PASSWORD || '',
      sessionSecret: env.SESSION_SECRET || '',
      sessionHours: Math.max(1, int(env.ADMIN_SESSION_HOURS, 8)),
    },
    sandbox: {
      enabled: bool(env.SANDBOX_ENABLED, !isProd),
      webhookSecret: env.SANDBOX_WEBHOOK_SECRET || '',
    },
    stripe: {
      secretKey: env.STRIPE_SECRET_KEY || '',
      webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
    },
    cinetpay: {
      apiKey: env.CINETPAY_API_KEY || '',
      siteId: env.CINETPAY_SITE_ID || '',
      apiBase: (env.CINETPAY_API_BASE || 'https://api-checkout.cinetpay.com/v2').replace(/\/+$/, ''),
    },
    warnings,
  };
  config.mail = buildMailConfig(env, { isProd, nodeEnv, shopName: config.shopName, warnings });

  try { new Intl.DateTimeFormat('fr-FR', { timeZone: config.timeZone }); } catch {
    throw new Error(`SHOP_TIMEZONE invalide : « ${config.timeZone} » (ex. Africa/Abidjan, Africa/Douala).`);
  }
  if (!/^[A-Z]{2}$/.test(config.defaultCountry)) throw new Error(`SHOP_COUNTRY invalide : « ${config.defaultCountry} » (code pays à 2 lettres, ex. CI, SN).`);
  if (requiresMultipleOf5(currency)) {
    // Les opérateurs Mobile Money (via CinetPay) n'acceptent que des montants multiples de 5 F CFA.
    for (const [name, value] of [['SHIPPING_FEE', config.shippingFee], ['FREE_SHIPPING_FROM', config.freeShippingFrom]]) {
      if (value % 5 !== 0) throw new Error(`${name} doit être un multiple de 5 en ${currency} (reçu : ${value}).`);
    }
  }

  // --- Garde-fous : la production refuse de démarrer avec une configuration dangereuse.
  if (!config.admin.password) {
    if (isProd) throw new Error('ADMIN_PASSWORD est obligatoire en production.');
    config.admin.password = 'admin';
    warnings.push('ADMIN_PASSWORD non défini : mot de passe d’administration de développement « admin ».');
  } else if (isProd && config.admin.password.length < 12) {
    throw new Error('ADMIN_PASSWORD doit contenir au moins 12 caractères en production.');
  }
  if (!config.admin.sessionSecret) {
    if (isProd) throw new Error('SESSION_SECRET est obligatoire en production.');
    config.admin.sessionSecret = crypto.randomBytes(32).toString('hex');
  }
  if (!config.sandbox.webhookSecret) {
    if (isProd && config.sandbox.enabled) throw new Error('SANDBOX_WEBHOOK_SECRET est obligatoire si le mode test est actif en production.');
    config.sandbox.webhookSecret = crypto.randomBytes(32).toString('hex');
  }
  if (isProd && !config.baseUrl.startsWith('https://')) {
    throw new Error('BASE_URL doit commencer par https:// en production.');
  }
  if (isProd && config.sandbox.enabled) {
    warnings.push('Le mode test (SANDBOX_ENABLED) est actif en production : des commandes peuvent être « payées » sans argent réel.');
  }
  if (config.stripe.secretKey && !config.stripe.webhookSecret) {
    warnings.push('STRIPE_WEBHOOK_SECRET manquant : les webhooks Stripe seront refusés ; le statut sera vérifié auprès de Stripe à la consultation des commandes.');
  }
  return config;
}

module.exports = { ROOT, loadDotEnv, buildConfig, isEmail };
