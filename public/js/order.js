'use strict';
/* Suivi de commande : affiche le statut et attend la confirmation du paiement. */
(async () => {
  const { el, icon, money, cart, api } = Shop;
  const root = document.querySelector('[data-order]');
  const params = new URLSearchParams(location.search);
  const orderId = params.get('id');
  const cancelledReturn = params.get('retour') === 'annule';
  const POLL_MS = 2500;
  const POLL_MAX = 48; // ~2 minutes
  let polls = 0;

  await Shop.init().catch(() => null);
  if (!orderId) return renderMissing();

  const VIEWS = {
    pending: (o) => (cancelledReturn
      ? ['ko', 'x', 'Paiement non finalisé', 'Vous avez quitté la page de paiement. Votre commande est conservée quelques minutes : vous pouvez reprendre le paiement.']
      : ['wait', 'clock', 'Confirmation du paiement…', 'Nous attendons la confirmation de votre banque ou de votre opérateur. Cette page se met à jour automatiquement.']),
    paid: (o) => ['ok', 'check', 'Merci, votre commande est confirmée !', `Le paiement est validé. Un récapitulatif sera envoyé à ${o.customer.email}.`],
    shipped: () => ['ok', 'truck', 'Votre commande est en route', 'Elle a été remise au transporteur.'],
    failed: () => ['ko', 'x', 'Paiement refusé', 'Aucun montant n’a été débité. Vous pouvez réessayer avec un autre moyen de paiement.'],
    cancelled: () => ['ko', 'x', 'Paiement annulé', 'Aucun montant n’a été débité. Votre panier vous attend.'],
    expired: () => ['ko', 'clock', 'Délai de paiement dépassé', 'La réservation des articles a expiré. Votre panier vous attend si vous souhaitez recommencer.'],
    refunded: () => ['ok', 'check', 'Commande remboursée', 'Le remboursement a été émis sur votre moyen de paiement.'],
  };

  async function load() {
    let order;
    try {
      order = await api(`/api/orders/${encodeURIComponent(orderId)}`);
    } catch (err) {
      return err.status === 404 ? renderMissing() : setTimeout(load, POLL_MS);
    }
    render(order);
    if (order.status === 'pending' && !cancelledReturn && polls < POLL_MAX) {
      polls += 1;
      setTimeout(load, POLL_MS);
    }
  }

  function render(order) {
    const [tone, glyph, title, text] = VIEWS[order.status](order);
    if (['paid', 'shipped'].includes(order.status) && sessionStorage.getItem(`cleared:${order.id}`) !== '1') {
      cart.clear();
      sessionStorage.setItem(`cleared:${order.id}`, '1');
    }
    document.title = `${title} — ${Shop.config?.shopName ?? 'Boutique'}`;

    const actions = [];
    if (order.payment?.resumeUrl) actions.push(el('a', { class: 'btn btn-accent', href: order.payment.resumeUrl }, icon('lock'), 'Reprendre le paiement'));
    if (['failed', 'cancelled', 'expired'].includes(order.status) || cancelledReturn) {
      actions.push(el('a', { class: 'btn btn-accent', href: '/paiement' }, 'Réessayer le paiement'));
    }
    actions.push(el('a', { class: 'btn btn-ghost', href: '/' }, 'Continuer mes achats'));
    if (order.status === 'pending' && !cancelledReturn && polls >= POLL_MAX) {
      actions.unshift(el('button', { type: 'button', class: 'btn', onclick: () => { polls = 0; load(); } }, 'Actualiser'));
    }

    root.replaceChildren(
      el('section', { class: 'status-hero' },
        el('div', { class: `status-icon ${tone}` }, icon(glyph)),
        el('h1', {}, title),
        el('p', {}, text)),
      el('section', { class: 'panel' },
        el('div', { class: 'order-meta' },
          el('div', {}, el('span', { class: 'muted' }, 'Commande'), el('strong', {}, order.reference)),
          el('div', {}, el('span', { class: 'muted' }, 'Date'), el('strong', {}, new Date(order.createdAt).toLocaleDateString('fr-FR', { dateStyle: 'long' }))),
          el('div', {}, el('span', { class: 'muted' }, 'Statut'), el('strong', {}, el('span', { class: `pill ${order.status}` }, order.statusLabel)))),
        ...order.items.map((i) => el('div', { class: 'summary-line no-img' },
          el('span', { class: 'q' }, `${i.quantity} ×`), el('span', {}, i.name), el('strong', {}, money(i.lineTotal, order.currency)))),
        el('dl', { class: 'totals' },
          el('div', {}, el('dt', {}, 'Sous-total'), el('dd', {}, money(order.subtotal, order.currency))),
          el('div', {}, el('dt', {}, 'Livraison'), el('dd', {}, order.shipping === 0 ? 'Offerte' : money(order.shipping, order.currency))),
          el('div', { class: 'grand' }, el('dt', {}, 'Total'), el('dd', {}, money(order.total, order.currency)))),
        order.payment && el('p', { class: 'secure-note' }, icon('lock'),
          `${order.payment.providerLabel}${order.payment.methodDetails ? ` · ${order.payment.methodDetails}` : ''}`)),
      el('div', { class: 'order-actions' }, actions));
  }

  function renderMissing() {
    root.replaceChildren(el('section', { class: 'status-hero' },
      el('div', { class: 'status-icon ko' }, icon('x')),
      el('h1', {}, 'Commande introuvable'),
      el('p', {}, 'Le lien semble incomplet ou expiré.'),
      el('div', { class: 'order-actions' }, el('a', { class: 'btn', href: '/' }, 'Retour à la boutique'))));
  }

  load();
})();
