'use strict';
const { AppError } = require('./util');

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Texte nettoyé (trim), longueur bornée, sans caractères de contrôle. */
function text(value, label, { min = 0, max = 200, required = true, multiline = false } = {}) {
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new AppError(400, `Le champ « ${label} » est invalide.`);
  }
  const v = (value ?? '').trim();
  if (!v) {
    if (required) throw new AppError(400, `Le champ « ${label} » est obligatoire.`);
    return '';
  }
  if (CONTROL_CHARS.test(v) || (!multiline && /[\r\n]/.test(v))) {
    throw new AppError(400, `Le champ « ${label} » contient des caractères non autorisés.`);
  }
  if (v.length < min) throw new AppError(400, `Le champ « ${label} » doit contenir au moins ${min} caractères.`);
  if (v.length > max) throw new AppError(400, `Le champ « ${label} » ne doit pas dépasser ${max} caractères.`);
  return v;
}

function integer(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new AppError(400, `« ${label} » doit être un nombre entier entre ${min} et ${max}.`);
  }
  return n;
}

function email(value) {
  const v = text(value, 'e-mail', { max: 254 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) throw new AppError(400, 'Adresse e-mail invalide.');
  return v;
}

function phone(value) {
  const v = text(value, 'téléphone', { max: 25 });
  const digits = v.replace(/\D/g, '');
  if (!/^\+?[0-9 ().-]+$/.test(v) || digits.length < 8 || digits.length > 15) {
    throw new AppError(400, 'Numéro de téléphone invalide.');
  }
  return v;
}

function countryCode(value) {
  const v = text(value, 'pays', { max: 2 }).toUpperCase();
  if (!/^[A-Z]{2}$/.test(v)) throw new AppError(400, 'Code pays invalide.');
  return v;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === 'string' && UUID_RE.test(value);

function slugify(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
}

module.exports = { text, integer, email, phone, countryCode, isUuid, slugify };
