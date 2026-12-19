'use strict';
/* Équivalent navigateur de src/util.js pour la démo (src/util.js dépend de node:crypto). */

/** Erreur « métier » : son message peut être montré à l'utilisateur. */
class AppError extends Error {
  constructor(status, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.details = details;
    this.expose = true;
  }
}

class WebhookError extends AppError {
  constructor(message) {
    super(400, message);
    this.name = 'WebhookError';
  }
}

function randomToken(bytes = 16) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return btoa(String.fromCharCode(...buf)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const nowIso = () => new Date().toISOString();

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

module.exports = { AppError, WebhookError, randomToken, nowIso, escapeHtml };
