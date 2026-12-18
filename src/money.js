'use strict';
/**
 * Tous les montants sont stockés en « unités mineures » entières (centimes pour l'euro,
 * francs pour le FCFA qui n'a pas de décimales). Jamais de nombres flottants en base.
 */

// Devises sans décimales (liste alignée sur celle de Stripe).
const ZERO_DECIMAL = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

// Francs CFA : les opérateurs Mobile Money exigent des montants multiples de 5.
const MULTIPLE_OF_5 = new Set(['XOF', 'XAF']);
const requiresMultipleOf5 = (currency) => MULTIPLE_OF_5.has(String(currency).toUpperCase());

const currencyDecimals = (currency) => (ZERO_DECIMAL.has(String(currency).toUpperCase()) ? 0 : 2);

/** Convertit un montant saisi (« 12,50 », « 19500 », 4.9) en unités mineures entières. */
function toMinor(value, currency) {
  const decimals = currencyDecimals(currency);
  const raw = typeof value === 'number' ? String(value) : String(value ?? '').trim().replace(/\s/g, '').replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error(`Montant invalide : « ${value} »`);
  const [whole, fraction = ''] = raw.split('.');
  const kept = (fraction + '0'.repeat(decimals)).slice(0, decimals);
  let minor = Number(whole) * 10 ** decimals + (decimals ? Number(kept) : 0);
  const firstDropped = fraction.charAt(decimals);
  if (firstDropped && Number(firstDropped) >= 5) minor += 1; // arrondi commercial
  if (!Number.isSafeInteger(minor)) throw new Error(`Montant trop élevé : « ${value} »`);
  return minor;
}

const fromMinor = (minor, currency) => minor / 10 ** currencyDecimals(currency);

function formatMoney(minor, currency, locale = 'fr-FR') {
  const decimals = currencyDecimals(currency);
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(fromMinor(minor, currency));
}

module.exports = { ZERO_DECIMAL, currencyDecimals, requiresMultipleOf5, toMinor, fromMinor, formatMoney };
