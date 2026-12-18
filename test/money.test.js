'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toMinor, formatMoney, currencyDecimals } = require('../src/money');

test('conversion en unités mineures sans erreur d’arrondi flottant', () => {
  assert.equal(toMinor('12,50', 'EUR'), 1250);
  assert.equal(toMinor('0.1', 'EUR'), 10);
  assert.equal(toMinor(4.9, 'EUR'), 490);
  assert.equal(toMinor('19.999', 'EUR'), 2000);
  assert.equal(toMinor('1 500', 'XOF'), 1500);
  assert.equal(toMinor('1500.6', 'XOF'), 1501);
  assert.throws(() => toMinor('-3', 'EUR'));
  assert.throws(() => toMinor('abc', 'EUR'));
});

test('devises sans décimales et formatage', () => {
  assert.equal(currencyDecimals('XOF'), 0);
  assert.equal(currencyDecimals('eur'), 2);
  assert.match(formatMoney(1490, 'EUR'), /14,90\s€/);
  assert.match(formatMoney(19500, 'XOF'), /19\s500/);
});
