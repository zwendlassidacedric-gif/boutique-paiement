'use strict';
const { createSandboxProvider } = require('./sandbox');
const { createStripeProvider } = require('./stripe');
const { createCinetPayProvider } = require('./cinetpay');

/** Active les prestataires selon la configuration (clés présentes) et la devise de la boutique. */
function createProviderRegistry(ctx) {
  const { config } = ctx;
  const list = [];
  if (config.sandbox.enabled) list.push(createSandboxProvider(ctx));
  if (config.stripe.secretKey) list.push(createStripeProvider(ctx));
  if (config.cinetpay.apiKey && config.cinetpay.siteId) list.push(createCinetPayProvider(ctx));
  const byName = new Map(list.map((p) => [p.name, p]));

  return {
    get: (name) => byName.get(name),
    has: (name) => byName.has(name),
    all: () => [...list],
    /** Prestataires proposés au client (ceux qui acceptent la devise de la boutique). */
    available: () => list.filter((p) => p.supportsCurrency(config.currency)),
    isAvailable: (name) => typeof name === 'string' && byName.has(name) && byName.get(name).supportsCurrency(config.currency),
  };
}

module.exports = { createProviderRegistry };
