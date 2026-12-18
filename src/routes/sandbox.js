'use strict';
const express = require('express');
const { AppError, escapeHtml } = require('../util');
const { formatMoney } = require('../money');
const { rateLimit, sameOriginJson } = require('../security');

/** Page de paiement hébergée par la passerelle de test (équivalent d'une page Stripe/CinetPay). */
function sandboxRoutes(ctx) {
  const { config } = ctx;
  const gateway = ctx.providers.get('sandbox').gateway;
  const router = express.Router();

  const layout = (title, body) => `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/sandbox/sandbox.css"></head>
<body><div class="test-banner">MODE TEST — aucun paiement réel · n’entrez jamais une vraie carte</div>
<main class="pay-shell">${body}</main>
<script src="/sandbox/checkout.js" defer></script></body></html>`;

  const summary = (s) => `
    <header class="pay-head">
      <div class="merchant">${escapeHtml(s.merchant_name)}</div>
      <div class="amount">${escapeHtml(formatMoney(s.amount, s.currency, config.locale))}</div>
      <div class="desc">${escapeHtml(s.description)}${s.customer_email ? ` · ${escapeHtml(s.customer_email)}` : ''}</div>
    </header>`;

  const finalState = (s) => {
    const messages = {
      succeeded: ['Paiement déjà effectué', 'Cette session a été réglée avec succès.', s.success_url, 'Voir ma commande'],
      cancelled: ['Paiement annulé', 'Cette session de paiement a été annulée.', s.cancel_url, 'Retour à la boutique'],
      expired: ['Session expirée', 'Le délai pour payer est écoulé.', s.cancel_url, 'Retour à la boutique'],
      refunded: ['Paiement remboursé', 'Ce paiement a été remboursé.', s.success_url, 'Voir ma commande'],
    };
    const [title, text, href, cta] = messages[s.status] || messages.cancelled;
    return `<section class="pay-card">${summary(s)}<div class="pay-final"><h1>${title}</h1><p>${text}</p>
      <a class="btn" href="${escapeHtml(href)}">${cta}</a></div></section>`;
  };

  const operatorOptions = Object.entries(gateway.operators)
    .map(([value, label]) => `<option value="${value}">${escapeHtml(label)}</option>`).join('');

  const openState = (s) => `
  <section class="pay-card" data-session="${escapeHtml(s.id)}">
    ${summary(s)}
    <div class="tabs" role="tablist">
      <button type="button" role="tab" class="tab is-active" aria-selected="true" data-tab="card">Carte bancaire</button>
      <button type="button" role="tab" class="tab" aria-selected="false" data-tab="mobile_money">Mobile Money</button>
    </div>

    <form class="pay-form" data-method="card" novalidate autocomplete="off">
      <label>Numéro de carte<input name="number" inputmode="numeric" placeholder="4242 4242 4242 4242" maxlength="23" required></label>
      <div class="row">
        <label>Expiration<input name="expiry" inputmode="numeric" placeholder="MM/AA" maxlength="5" required></label>
        <label>CVC<input name="cvc" inputmode="numeric" placeholder="123" maxlength="4" required></label>
      </div>
      <label>Titulaire<input name="holder" placeholder="Nom sur la carte"></label>
      <p class="hint">Cartes de test :
        <button type="button" class="chip" data-card="4242424242424242">4242… accepté</button>
        <button type="button" class="chip" data-card="4000000000000002">0002 refusé</button>
        <button type="button" class="chip" data-card="4000000000009995">9995 fonds insuffisants</button>
      </p>
      <p class="error" role="alert" hidden></p>
      <button class="btn btn-pay" type="submit">Payer ${escapeHtml(formatMoney(s.amount, s.currency, config.locale))}</button>
    </form>

    <form class="pay-form" data-method="mobile_money" novalidate autocomplete="off" hidden>
      <label>Opérateur<select name="operator" required><option value="">Choisir…</option>${operatorOptions}</select></label>
      <label>Numéro Mobile Money<input name="phone" inputmode="tel" placeholder="+225 07 00 00 00 01" required></label>
      <label class="otp" hidden>Code de validation reçu par SMS<input name="otp" inputmode="numeric" maxlength="6" placeholder="123456"></label>
      <p class="hint">Test : code <strong>123456</strong>. Un numéro finissant par 0000 simule un solde insuffisant.</p>
      <p class="info" role="status" hidden></p>
      <p class="error" role="alert" hidden></p>
      <button class="btn btn-pay" type="submit">Recevoir le code</button>
    </form>

    <button type="button" class="link cancel">Annuler et revenir à la boutique</button>
    <footer class="pay-foot">Passerelle de test intégrée · webhooks signés HMAC-SHA256</footer>
  </section>`;

  router.get('/checkout/:id', (req, res) => {
    const session = gateway.getSession(req.params.id);
    if (!session) throw new AppError(404, 'Session de paiement introuvable.');
    const expired = session.status === 'open' && Date.parse(session.expires_at) <= Date.now();
    const view = expired ? { ...session, status: 'expired' } : session;
    res.set('Cache-Control', 'no-store')
      .type('html')
      .send(layout(`Paiement — ${session.merchant_name}`, view.status === 'open' ? openState(view) : finalState(view)));
  });

  const limiter = rateLimit({ windowMs: 10 * 60_000, max: 40 });
  router.post('/checkout/:id/pay', limiter, sameOriginJson(config), async (req, res) => {
    res.set('Cache-Control', 'no-store').json(await gateway.pay(req.params.id, req.body ?? {}));
  });
  router.post('/checkout/:id/cancel', limiter, sameOriginJson(config), async (req, res) => {
    res.json(await gateway.cancel(req.params.id));
  });

  return router;
}

module.exports = { sandboxRoutes };
