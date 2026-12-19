'use strict';
/*
 * Démo : navigation entre les pages de la boutique dans une seule page HTML (adresse en #nom),
 * page de la passerelle de test, boîte des e-mails envoyés, dialogues de confirmation et d'aperçu.
 */
(() => {
  const { el, toast } = Shop;
  const Demo = window.Demo;
  const { escapeHtml: e } = window.DemoModules.require('util');
  const { formatMoney } = window.DemoModules.require('money');
  const $ = (selector, root = document) => root.querySelector(selector);

  // #nom dans l'adresse → page affichée
  const ROUTES = {
    boutique: 'boutique', panier: 'boutique', paiement: 'paiement', passerelle: 'passerelle', commande: 'commande',
    tableau: 'admin', commandes: 'admin', produits: 'admin', 'boite-mail': 'courrier',
  };
  // page → entrée surlignée dans la barre de la démo
  const SECTION = { boutique: 'boutique', paiement: 'boutique', passerelle: 'boutique', commande: 'boutique', admin: 'admin', courrier: 'courrier' };
  const sheets = { base: $('#css-base'), admin: $('#css-admin'), passerelle: $('#css-passerelle') };
  const emit = (name) => window.dispatchEvent(new CustomEvent(name));
  const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' }) : '');
  let current = null;
  let afterRoute = null;

  // ------------------------------------------------------------------ navigation

  function show(next) {
    if (current === 'boutique' && next !== 'boutique') emit('demo:leave-boutique');
    document.querySelectorAll('[data-page] dialog[open]').forEach((d) => d.close());
    current = next;
    Demo.setPage(next);
    for (const node of document.querySelectorAll('[data-page]')) node.hidden = node.dataset.page !== next;
    // La page de paiement hébergée a sa propre feuille de style, comme chez un vrai prestataire.
    sheets.base.media = next === 'passerelle' ? 'not all' : 'all';
    sheets.admin.media = next === 'admin' ? 'all' : 'not all';
    sheets.passerelle.media = next === 'passerelle' ? 'all' : 'not all';
    document.body.classList.toggle('admin', next === 'admin');
    for (const a of document.querySelectorAll('[data-demo-nav]')) {
      if (a.dataset.demoNav === SECTION[next]) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
  }

  function go(name) {
    if (location.hash === `#${name}`) route();
    else location.hash = name;
  }

  async function route() {
    const key = location.hash.slice(1);
    const target = key ? ROUTES[key] : 'boutique';
    if (!target) return; // ancre interne de la page (#catalogue…)
    await Demo.ready;
    if (target === 'passerelle' && !renderGateway()) { go('boutique'); return; }
    if (target === 'commande' && !Demo.current()?.orderId) { go('boutique'); return; }
    show(target);
    if (key !== 'panier') window.scrollTo(0, 0);
    if (target === 'boutique') {
      emit('demo:catalog');
      if (key === 'panier') emit('demo:open-cart');
    }
    if (target === 'paiement') emit('demo:enter-paiement');
    if (target === 'commande') window.DemoCommande.mount();
    if (target === 'admin') window.DemoAdmin?.route();
    if (target === 'courrier') renderMailbox();
    const next = afterRoute;
    afterRoute = null;
    next?.();
    flushMailToast();
  }

  window.addEventListener('hashchange', route);
  // Un lien vers la page déjà ouverte (ex. « Modifier le panier » deux fois) la réaffiche.
  document.addEventListener('click', (event) => {
    const a = event.target.closest?.('a[href^="#"]');
    if (!a || event.defaultPrevented) return;
    const name = a.getAttribute('href').slice(1);
    if (ROUTES[name] && location.hash === `#${name}`) {
      event.preventDefault();
      route();
    }
  });

  // ------------------------------------------------------------------ passerelle de test (page hébergée)
  // Même contenu que src/routes/sandbox.js côté serveur.

  const amount = (s) => formatMoney(s.amount, s.currency, Demo.config.locale);
  const summary = (s) => `
    <header class="pay-head">
      <div class="merchant">${e(s.merchant_name)}</div>
      <div class="amount">${e(amount(s))}</div>
      <div class="desc">${e(s.description)}${s.customer_email ? ` · ${e(s.customer_email)}` : ''}</div>
    </header>`;

  function finalState(s) {
    const messages = {
      succeeded: ['Paiement déjà effectué', 'Cette session a été réglée avec succès.', 'Voir ma commande'],
      cancelled: ['Paiement annulé', 'Cette session de paiement a été annulée.', 'Retour à la commande'],
      expired: ['Session expirée', 'Le délai pour payer est écoulé.', 'Retour à la commande'],
      refunded: ['Paiement remboursé', 'Ce paiement a été remboursé.', 'Voir ma commande'],
    };
    const [title, text, cta] = messages[s.status] || messages.cancelled;
    return `<section class="pay-card">${summary(s)}<div class="pay-final"><h1>${title}</h1><p>${text}</p>
      <a class="btn" href="#commande">${cta}</a></div></section>`;
  }

  function openState(s) {
    const operators = Object.entries(s.operators).map(([value, label]) => `<option value="${e(value)}">${e(label)}</option>`).join('');
    return `
    <section class="pay-card" data-session="${e(s.id)}">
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
        <button class="btn btn-pay" type="submit">Payer ${e(amount(s))}</button>
      </form>

      <form class="pay-form" data-method="mobile_money" novalidate autocomplete="off" hidden>
        <label>Opérateur<select name="operator" required><option value="">Choisir…</option>${operators}</select></label>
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
  }

  function renderGateway() {
    const cur = Demo.current();
    const session = cur?.sessionId && Demo.session(cur.sessionId);
    if (!session) return false;
    $('[data-gateway]').innerHTML = session.status === 'open' ? openState(session) : finalState(session);
    window.DemoPasserelle.bind();
    return true;
  }

  // ------------------------------------------------------------------ e-mails

  /** Affiche un e-mail tel qu'il arrive dans la messagerie, isolé du style de la page. */
  function emailView(id) {
    const m = Demo.emailContent(id);
    if (!m) return el('p', { class: 'muted' }, 'E-mail introuvable.');
    const row = (label, value) => [el('dt', {}, label), el('dd', {}, value)];
    const meta = el('dl', { class: 'demo-mail-meta' },
      ...row('De', m.from), ...row('À', m.recipient),
      ...(m.reply_to ? row('Répondre à', m.reply_to) : []),
      ...row('Objet', m.subject), ...row('Date', fmtDate(m.sent_at)));
    const host = el('div', { class: 'demo-mail-body' });
    const shadow = host.attachShadow({ mode: 'open' });
    const doc = new DOMParser().parseFromString(m.html, 'text/html');
    const wrap = document.createElement('div');
    wrap.setAttribute('style', doc.body.getAttribute('style') || '');
    wrap.append(...doc.body.childNodes);
    shadow.append(wrap);
    shadow.addEventListener('click', (event) => {
      const a = event.target.closest?.('a');
      if (!a) return;
      event.preventDefault();
      followLink(a.getAttribute('href') || '');
    });
    return el('article', { class: 'demo-mail-card' }, meta, host);
  }

  function followLink(href) {
    const track = href.match(/\/commande\?id=([0-9a-f-]{36})/i);
    if (track) {
      Demo.followOrder(track[1]);
      closePreview();
      go('commande');
      return;
    }
    const admin = href.match(/\/admin\/#commande=([0-9a-f-]{36})/i);
    if (admin) {
      closePreview();
      afterRoute = () => window.DemoAdmin?.openOrder(admin[1]);
      go('commandes');
      return;
    }
    toast('Dans la démo, ce lien ne mène nulle part. En ligne, il ouvre la boutique.');
  }

  let selectedMail = null;
  let mailFilter = 'tous';
  const FILTERS = [['tous', 'Tous'], ['client', 'Clients'], ['gerant', 'Gérant']];
  const forMerchant = (m) => m.kind === 'merchant_new_order';

  function renderMailbox() {
    const list = Demo.emails().filter((m) => mailFilter === 'tous' || (mailFilter === 'gerant') === forMerchant(m));
    if (!list.some((m) => m.id === selectedMail)) selectedMail = list[0]?.id ?? null;
    $('[data-mail-filters]').replaceChildren(...FILTERS.map(([value, label]) => el('button', {
      type: 'button', class: 'filter', 'aria-pressed': String(mailFilter === value),
      onclick: () => { mailFilter = value; renderMailbox(); },
    }, label)));
    $('[data-mail-list]').replaceChildren(...(list.length ? list.map((m) => el('button', {
      type: 'button', class: 'demo-mail-item', 'aria-pressed': String(m.id === selectedMail),
      onclick: () => {
        selectedMail = m.id;
        renderMailbox();
        if (window.matchMedia('(max-width: 820px)').matches) $('[data-mail-view]').scrollIntoView({ block: 'start' });
      },
    },
    el('span', {}, `${forMerchant(m) ? 'Gérant' : 'Client'} · ${m.recipient}`),
    el('strong', {}, m.subject),
    el('span', {}, fmtDate(m.sent_at)))) : [el('p', { class: 'muted demo-empty' }, 'Aucun e-mail pour le moment.')]));
    $('[data-mail-view]').replaceChildren(selectedMail ? emailView(selectedMail) : el('p', { class: 'muted' }, 'Passez une commande : les e-mails apparaîtront ici.'));
  }

  const preview = $('[data-demo-preview]');
  const closePreview = () => { if (preview.open) preview.close(); };
  $('[data-demo-preview-close]').addEventListener('click', closePreview);
  preview.addEventListener('click', (event) => { if (event.target === preview) closePreview(); });
  Demo.previewEmail = (id) => {
    $('[data-demo-preview-body]').replaceChildren(emailView(id));
    preview.showModal();
  };

  let pendingMail = [];
  const mailCount = $('[data-mail-count]');
  const updateMailCount = () => { mailCount.textContent = String(Demo.emails().length || ''); };
  function flushMailToast() {
    if (!pendingMail.length || current === 'passerelle') return;
    const n = pendingMail.length;
    toast(n === 1
      ? `E-mail envoyé à ${pendingMail[0].recipient} : « ${pendingMail[0].subject} ».`
      : `${n} e-mails envoyés (client et gérant). Ouvrez « E-mails » en haut de la page pour les lire.`, 'ok');
    pendingMail = [];
  }
  window.addEventListener('demo:mail', (event) => {
    pendingMail.push(event.detail);
    updateMailCount();
    if (current === 'courrier') renderMailbox();
    setTimeout(flushMailToast, 400);
  });

  // ------------------------------------------------------------------ confirmation (remplace window.confirm, bloqué ici)

  const confirmBox = $('[data-demo-confirm]');
  Demo.confirm = (message) => new Promise((resolve) => {
    let answered = false;
    const done = (ok) => {
      if (answered) return;
      answered = true;
      if (confirmBox.open) confirmBox.close();
      resolve(ok);
    };
    $('[data-demo-confirm-text]').textContent = message;
    $('[data-demo-confirm-ok]').onclick = () => done(true);
    $('[data-demo-confirm-cancel]').onclick = () => done(false);
    confirmBox.onclose = () => done(false);
    confirmBox.showModal();
    $('[data-demo-confirm-cancel]').focus();
  });

  // ------------------------------------------------------------------ formulaire de commande

  const form = $('[data-checkout-form]');
  const FIELDS = ['name', 'email', 'phone', 'address', 'city', 'postalCode', 'country'];
  const DEMO_BUYER = {
    name: 'Awa Konaté', email: 'awa.konate@example.com', phone: '+225 07 01 02 03 04',
    address: 'Cocody Angré, 7e tranche, villa 21', city: 'Abidjan', postalCode: '', country: 'CI',
  };
  function fill(values) {
    for (const key of FIELDS) {
      const field = form.elements[key];
      if (!field || values[key] === undefined || values[key] === null) continue;
      field.value = values[key];
      field.removeAttribute('aria-invalid');
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  $('[data-demo-fill]').addEventListener('click', () => {
    fill(DEMO_BUYER);
    form.querySelector('[data-form-error]').hidden = true;
    form.querySelector('[data-submit]').focus();
  });
  // Ce que le visiteur a tapé est remis en place si la page est mise à jour pendant qu'il l'utilise.
  Demo.readForm = () => Object.fromEntries(FIELDS.map((k) => [k, form.elements[k]?.value ?? '']));
  function restoreForm(values, tries = 0) {
    if (!values) return;
    if (!form.elements.country.options.length && tries < 40) { setTimeout(() => restoreForm(values, tries + 1), 100); return; }
    fill(values);
  }

  // ------------------------------------------------------------------ barre de la démo

  const helpButton = $('[data-demo-help]');
  const helpPanel = $('[data-demo-help-panel]');
  helpButton.addEventListener('click', () => {
    helpPanel.hidden = !helpPanel.hidden;
    helpButton.setAttribute('aria-expanded', String(!helpPanel.hidden));
  });
  $('[data-demo-reset]').addEventListener('click', async () => {
    if (!await Demo.confirm('Effacer les commandes passées pendant la démo et repartir des données de départ ?')) return;
    Demo.reset();
    Shop.cart.clear();
    form.reset();
    pendingMail = [];
    updateMailCount();
    helpPanel.hidden = true;
    helpButton.setAttribute('aria-expanded', 'false');
    go('boutique');
    toast('Démo réinitialisée.', 'ok');
  });

  Demo.ready.then(() => {
    updateMailCount();
    restoreForm(Demo.hotData.form);
    route();
  });
})();
