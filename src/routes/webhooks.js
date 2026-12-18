'use strict';
const express = require('express');

/** Réception des notifications des prestataires. Le corps BRUT est requis pour vérifier les signatures. */
function webhookRoutes(ctx) {
  const router = express.Router();

  // Certains prestataires (CinetPay) testent l'URL de notification par un simple GET.
  router.get('/:provider', (req, res) => res.type('text/plain').send('OK'));

  router.post('/:provider', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const results = await ctx.payments.handleWebhook(req.params.provider, { rawBody, headers: req.headers });
    res.json({ received: true, results });
  });

  return router;
}

module.exports = { webhookRoutes };
