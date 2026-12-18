'use strict';
/* Page de paiement : formulaire client, choix du prestataire, création de la commande. */
(async () => {
  const { el, icon, money, cart, api } = Shop;
  const form = document.querySelector('[data-checkout-form]');
  const errorBox = document.querySelector('[data-form-error]');
  const submit = document.querySelector('[data-submit]');
  const submitLabel = document.querySelector('[data-submit-label]');

  // Zone franc CFA : UEMOA (XOF) puis CEMAC (XAF).
  const CFA_ZONE = {
    CI: 'Côte d’Ivoire', SN: 'Sénégal', BF: 'Burkina Faso', ML: 'Mali', BJ: 'Bénin', TG: 'Togo', NE: 'Niger',
    GW: 'Guinée-Bissau', CM: 'Cameroun', GA: 'Gabon', CG: 'Congo', TD: 'Tchad', CF: 'Centrafrique', GQ: 'Guinée équatoriale',
  };
  const OTHER_COUNTRIES = {
    FR: 'France', BE: 'Belgique', CH: 'Suisse', LU: 'Luxembourg', MC: 'Monaco', CA: 'Canada',
    GN: 'Guinée', CD: 'RD Congo', GH: 'Ghana', NG: 'Nigeria', MA: 'Maroc', TN: 'Tunisie', DZ: 'Algérie',
    MG: 'Madagascar', RE: 'La Réunion', GP: 'Guadeloupe', MQ: 'Martinique', DE: 'Allemagne', ES: 'Espagne',
    IT: 'Italie', GB: 'Royaume-Uni', US: 'États-Unis',
  };
  const COUNTRIES = { ...CFA_ZONE, ...OTHER_COUNTRIES };
  // Indicatif + exemple de format (le serveur accepte tout numéro de 8 à 15 chiffres).
  const PHONE_HINTS = {
    CI: '+225 07 00 00 00 00', SN: '+221 77 000 00 00', BF: '+226 70 00 00 00', ML: '+223 70 00 00 00',
    BJ: '+229 01 00 00 00 00', TG: '+228 90 00 00 00', NE: '+227 90 00 00 00', GW: '+245 …', CM: '+237 6 00 00 00 00',
    GA: '+241 …', CG: '+242 06 000 0000', TD: '+235 …', CF: '+236 …', GQ: '+240 …', GN: '+224 …', CD: '+243 …',
    GH: '+233 …', NG: '+234 …', MA: '+212 6 00 00 00 00', TN: '+216 …', DZ: '+213 …', MG: '+261 …',
    FR: '+33 6 00 00 00 00', BE: '+32 4 00 00 00 00', CH: '+41 7 00 00 00 00', CA: '+1 …', US: '+1 …',
  };
  const PROVIDER_ICONS = { stripe: 'card', cinetpay: 'phone', sandbox: 'flask' };

  let config;
  let products;
  try {
    [config, products] = await Promise.all([Shop.init(), api('/api/products')]);
  } catch {
    showError('La boutique est momentanément indisponible. Merci de réessayer.');
    submit.disabled = true;
    return;
  }
  document.title = `Paiement — ${config.shopName}`;

  // Pays
  const countrySelect = form.elements.country;
  const byName = (list) => Object.keys(list).sort((a, b) => list[a].localeCompare(list[b], 'fr'));
  const option = (c) => el('option', { value: c, selected: c === config.defaultCountry }, COUNTRIES[c] || c);
  countrySelect.replaceChildren(
    ...(COUNTRIES[config.defaultCountry] ? [] : [option(config.defaultCountry)]),
    el('optgroup', { label: 'Zone franc CFA' }, ...byName(CFA_ZONE).map(option)),
    el('optgroup', { label: 'Autres pays' }, ...byName(OTHER_COUNTRIES).map(option)));
  const phoneInput = form.elements.phone;
  const updatePhoneHint = () => { phoneInput.placeholder = PHONE_HINTS[countrySelect.value] || ''; };
  countrySelect.addEventListener('change', updatePhoneHint);
  updatePhoneHint();

  // Moyens de paiement
  const providerBox = document.querySelector('[data-providers]');
  if (!config.providers.length) {
    providerBox.replaceChildren(el('p', { class: 'form-error' }, 'Aucun moyen de paiement n’est configuré pour le moment.'));
    submit.disabled = true;
  } else {
    providerBox.replaceChildren(...config.providers.map((p, i) => el('label', { class: 'pay-option' },
      el('input', { type: 'radio', name: 'provider', value: p.name, checked: i === 0, required: true }),
      el('span', {},
        el('span', { class: 'title' }, p.label, p.test ? el('span', { class: 'tag' }, 'Test') : null),
        el('span', { class: 'desc' }, p.description)),
      el('span', { class: 'glyph' }, icon(PROVIDER_ICONS[p.name] || 'card')))));
  }

  function renderSummary() {
    const summary = cart.resolve(products);
    const lines = document.querySelector('[data-summary-lines]');
    const totals = document.querySelector('[data-summary-totals]');
    if (!summary.lines.length) {
      lines.replaceChildren(el('div', { class: 'empty' }, icon('bag'), el('p', {}, 'Votre panier est vide.'),
        el('a', { class: 'btn btn-ghost', href: '/' }, 'Retour au catalogue')));
      totals.replaceChildren();
      form.hidden = true;
      submit.disabled = true;
      submitLabel.textContent = 'Payer';
      return summary;
    }
    lines.replaceChildren(...summary.lines.map(({ product: p, quantity, total }) => el('div', { class: 'summary-line' },
      el('img', { src: p.image_url || '/img/placeholder.svg', alt: '' }),
      el('div', {}, el('div', {}, p.name), el('div', { class: 'q' }, `Quantité : ${quantity}`)),
      el('strong', {}, money(total)))));
    totals.replaceChildren(
      el('div', {}, el('dt', {}, 'Sous-total'), el('dd', {}, money(summary.subtotal))),
      el('div', {}, el('dt', {}, 'Livraison'), el('dd', { class: summary.shipping === 0 ? 'free' : '' }, summary.shipping === 0 ? 'Offerte' : money(summary.shipping))),
      el('div', { class: 'grand' }, el('dt', {}, 'Total à payer'), el('dd', {}, money(summary.total))));
    form.hidden = false;
    submit.disabled = !config.providers.length;
    submitLabel.textContent = `Payer ${money(summary.total)}`;
    return summary;
  }
  const initial = renderSummary();
  if (initial.adjusted) showError('Votre panier a été mis à jour selon les stocks disponibles.');
  window.addEventListener('cart:change', renderSummary);

  function showError(message) {
    errorBox.textContent = message;
    errorBox.hidden = !message;
    if (message) errorBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    showError('');
    form.querySelectorAll('[aria-invalid]').forEach((n) => n.removeAttribute('aria-invalid'));
    const invalid = [...form.querySelectorAll('input, select')].filter((n) => !n.checkValidity());
    if (invalid.length) {
      invalid.forEach((n) => n.setAttribute('aria-invalid', 'true'));
      showError('Merci de vérifier les champs signalés.');
      invalid[0].focus();
      return;
    }
    const data = new FormData(form);
    const items = cart.items();
    submit.disabled = true;
    submitLabel.textContent = 'Redirection vers le paiement…';
    try {
      const result = await api('/api/checkout', {
        method: 'POST',
        body: {
          items,
          provider: data.get('provider'),
          customer: Object.fromEntries(['name', 'email', 'phone', 'address', 'city', 'postalCode', 'country'].map((k) => [k, data.get(k)])),
        },
      });
      location.assign(result.checkoutUrl);
    } catch (err) {
      if (err.status === 409) products = await api('/api/products').catch(() => products);
      showError(err.message);
      renderSummary();
    }
  });
})();
