'use strict';
const crypto = require('node:crypto');
const { AppError, randomToken, safeEqual } = require('./util');

/** En-têtes de sécurité HTTP (CSP stricte : aucun script ni style inline). */
function securityHeaders(config) {
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: https:",
    "connect-src 'self'",
    "font-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "object-src 'none'",
  ].join('; ');
  return (req, res, next) => {
    res.set({
      'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Cross-Origin-Opener-Policy': 'same-origin',
    });
    if (config.isProd) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  };
}

/** Limiteur de débit en mémoire, par adresse IP (suffisant pour une instance unique). */
function rateLimit({ windowMs, max, message = 'Trop de tentatives. Réessayez dans quelques minutes.' }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.reset <= now) hits.delete(key);
  }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    let entry = hits.get(req.ip);
    if (!entry || entry.reset <= now) {
      entry = { count: 0, reset: now + windowMs };
      hits.set(req.ip, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.ceil((entry.reset - now) / 1000)));
      return next(new AppError(429, message));
    }
    return next();
  };
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* cookie illisible ignoré */ }
    }
  }
  return out;
}

/**
 * Session d'administration sans état : cookie « expiration.aléa.signatureHMAC »,
 * HttpOnly + SameSite=Strict (+ Secure en production).
 */
function createAdminAuth(config) {
  const COOKIE = 'admin_session';
  const maxAge = config.admin.sessionHours * 3_600_000;
  const sign = (payload) => crypto.createHmac('sha256', config.admin.sessionSecret).update(payload).digest('base64url');
  const cookieOptions = { httpOnly: true, sameSite: 'strict', secure: config.isProd, path: '/admin' };

  function isAuthenticated(req) {
    const raw = parseCookies(req.headers.cookie)[COOKIE];
    if (!raw) return false;
    const cut = raw.lastIndexOf('.');
    if (cut <= 0) return false;
    const payload = raw.slice(0, cut);
    if (!safeEqual(raw.slice(cut + 1), sign(payload))) return false;
    return Number(payload.split('.')[0]) > Date.now();
  }

  return {
    checkPassword: (candidate) => typeof candidate === 'string' && safeEqual(candidate, config.admin.password),
    login(res) {
      const payload = `${Date.now() + maxAge}.${randomToken(9)}`;
      res.cookie(COOKIE, `${payload}.${sign(payload)}`, { ...cookieOptions, maxAge });
    },
    logout(res) { res.clearCookie(COOKIE, cookieOptions); },
    isAuthenticated,
    requireAdmin: (req, res, next) => (isAuthenticated(req) ? next() : next(new AppError(401, 'Authentification requise.'))),
  };
}

/**
 * Protection CSRF pour les requêtes qui modifient des données : JSON obligatoire
 * (un formulaire d'un autre site ne peut pas en envoyer sans pré-vol CORS) et Origin vérifiée.
 */
function sameOriginJson(config) {
  const allowed = new URL(config.baseUrl).origin;
  return (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.get('origin');
    if (origin && origin !== allowed && origin !== `${req.protocol}://${req.get('host')}`) {
      return next(new AppError(403, 'Origine de la requête non autorisée.'));
    }
    if (!req.is('application/json')) return next(new AppError(415, 'Le format application/json est requis.'));
    return next();
  };
}

module.exports = { securityHeaders, rateLimit, createAdminAuth, sameOriginJson, parseCookies };
