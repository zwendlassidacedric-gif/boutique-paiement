'use strict';
const crypto = require('node:crypto');

/** Erreur « métier » : son message peut être montré au client. */
class AppError extends Error {
  constructor(status, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.details = details;
    this.expose = true;
  }
}

/** Webhook rejeté (signature invalide, charge utile illisible…). */
class WebhookError extends AppError {
  constructor(message) {
    super(400, message);
    this.name = 'WebhookError';
  }
}

const randomToken = (bytes = 16) => crypto.randomBytes(bytes).toString('base64url');
const nowIso = () => new Date().toISOString();

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/** Comparaison en temps constant de deux chaînes (évite les attaques temporelles). */
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function createLogger({ silent = false } = {}) {
  const write = (level, args) => {
    if (silent) return;
    const line = [`[${new Date().toISOString()}] ${level}`, ...args];
    (level === 'ERROR' ? console.error : console.log)(...line);
  };
  return {
    info: (...args) => write('INFO', args),
    warn: (...args) => write('WARN', args),
    error: (...args) => write('ERROR', args),
  };
}

module.exports = { AppError, WebhookError, randomToken, nowIso, escapeHtml, safeEqual, createLogger };
