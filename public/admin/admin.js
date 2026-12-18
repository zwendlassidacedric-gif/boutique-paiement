'use strict';
/* Administration : tableau de bord, commandes, produits. */
(async () => {
  const { el, icon, money, api, toast } = Shop;
  const loginView = document.querySelector('[data-login]');
  const app = document.querySelector('[data-app]');
  const view = document.querySelector('[data-view]');
  const dialog = document.querySelector('[data-dialog]');

  const STATUS = {
    pending: 'En attente de paiement', paid: 'Payée', shipped: 'Expédiée', refunded: 'Remboursée',
    failed: 'Paiement refusé', cancelled: 'Annulée', expired: 'Expirée',
  };
  const PAYMENT_STATUS = {
    created: 'Créé', pending: 'En attente', succeeded: 'Réussi', failed: 'Échoué',
    cancelled: 'Annulé', expired: 'Expiré', refunded: 'Remboursé',
  };
  const PROVIDERS = { sandbox: 'Test', stripe: 'Stripe', cinetpay: 'CinetPay' };
  const EVENT_TYPES = {
    succeeded: 'Paiement réussi', failed: 'Paiement échoué', cancelled: 'Paiement annulé',
    expired: 'Session expirée', refunded: 'Remboursement', pending: 'En attente',
  };
  const EMAIL_STATUS = {
    pending: ['En file d’envoi', 'pending'], sending: ['Envoi en cours', 'pending'], sent: ['Envoyé', 'paid'],
    failed: ['Échec', 'failed'], skipped: ['Non envoyé', 'neutral'],
  };
  const EVENT_OUTCOMES = {
    applied: 'appliqué', duplicate: 'doublon ignoré', 'no-change': 'sans effet', ignored: 'paiement inconnu', anomaly: 'ANOMALIE',
  };

  const config = await Shop.init();
  const decimals = config.currencyDecimals;
  const toMinor = (value) => {
    const s = String(value ?? '').trim().replace(/\s/g, '').replace(',', '.');
    return /^\d+(\.\d+)?$/.test(s) ? Math.round(Number(s) * 10 ** decimals) : NaN;
  };
  const decimalComma = /^(fr|de|es|it|pt|nl|pl|ru|tr)/.test(config.locale);
  const toMajor = (minor) => {
    const s = (minor / 10 ** decimals).toFixed(decimals);
    return decimalComma ? s.replace('.', ',') : s;
  };
  const currencyLabel = new Intl.NumberFormat(config.locale, { style: 'currency', currency: config.currency })
    .formatToParts(0).find((part) => part.type === 'currency')?.value || config.currency;
  const regionNames = new Intl.DisplayNames(['fr'], { type: 'region' });
  const countryName = (code) => { try { return regionNames.of(code) || code; } catch { return code; } };
  const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '—');
  const pill = (status, label = STATUS[status]) => el('span', { class: `pill ${status}` }, label);

  async function adminApi(path, options) {
    try {
      return await api(`/admin/api${path}`, options);
    } catch (err) {
      if (err.status === 401) showLogin();
      throw err;
    }
  }
  const post = (path, body = {}) => adminApi(path, { method: 'POST', body });

  // --- Connexion -------------------------------------------------------------
  function showLogin() {
    if (dialog.open) dialog.close();
    app.hidden = true;
    loginView.hidden = false;
    loginView.querySelector('input[name="password"]').focus();
  }
  function showApp() {
    loginView.hidden = true;
    app.hidden = false;
    route();
  }

  loginView.querySelector('[data-login-form]').addEventListener('submit', async (event) => {
    event.preventDefault();
    const box = loginView.querySelector('[data-login-error]');
    const input = event.target.elements.password;
    box.hidden = true;
    try {
      await api('/admin/api/login', { method: 'POST', body: { password: input.value } });
      input.value = '';
      showApp();
    } catch (err) {
      box.textContent = err.message;
      box.hidden = false;
      input.select();
    }
  });
  document.querySelector('[data-logout]').addEventListener('click', async () => {
    await api('/admin/api/logout', { method: 'POST', body: {} }).catch(() => null);
    location.hash = '';
    showLogin();
  });

  // --- Navigation -------------------------------------------------------------
  const ROUTES = { tableau: renderDashboard, commandes: renderOrders, produits: renderProducts };
  function route() {
    // Lien direct vers une commande (utilisé dans l'e-mail « nouvelle commande ») : #commande=<id>
    const deepLink = location.hash.match(/^#commande=([0-9a-f-]{36})$/i);
    if (deepLink) {
      history.replaceState(null, '', '#commandes');
      route();
      openOrder(deepLink[1]);
      return;
    }
    const key = ROUTES[location.hash.slice(1)] ? location.hash.slice(1) : 'tableau';
    document.querySelectorAll('[data-nav]').forEach((a) => {
      if (a.dataset.nav === key) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    ROUTES[key]().catch((err) => {
      if (err.status !== 401) view.replaceChildren(el('div', { class: 'form-error' }, err.message));
    });
  }
  window.addEventListener('hashchange', () => { if (!app.hidden) route(); });

  function openDialog(...children) {
    dialog.replaceChildren(el('div', { class: 'dialog-inner' }, ...children));
    if (!dialog.open) dialog.showModal();
  }
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  const closeButton = () => el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Fermer', onclick: () => dialog.close() }, icon('close'));

  // --- Tableau de bord -----------------------------------------------------------
  const kpi = (label, value, sub) => el('div', { class: 'kpi' },
    el('div', { class: 'label' }, label), el('div', { class: 'value' }, value), sub ? el('div', { class: 'sub' }, sub) : null);

  function niceStep(raw) {
    if (raw <= 0) return 0;
    const p = 10 ** Math.floor(Math.log10(raw));
    const f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
  }

  /** Colonnes « chiffre d'affaires par jour » : une série, survol + focus clavier, valeur max étiquetée. */
  function revenueChart(daily) {
    const maxMajor = Math.max(...daily.map((d) => d.revenue)) / 10 ** decimals;
    const step = niceStep(maxMajor / 4) || (decimals ? 25 : 10000);
    const top = step * 4;
    const topMinor = top * 10 ** decimals;
    const axisFormat = new Intl.NumberFormat(config.locale, {
      style: 'currency', currency: config.currency, maximumFractionDigits: 0, notation: top >= 10_000 ? 'compact' : 'standard',
    });
    const dayLabel = (day, opts) => new Date(`${day}T00:00:00Z`).toLocaleDateString('fr-FR', { timeZone: 'UTC', ...opts });
    const maxIndex = daily.reduce((best, d, i) => (d.revenue > daily[best].revenue ? i : best), 0);

    const tip = el('div', { class: 'chart-tip', role: 'status' });
    tip.hidden = true;
    const plot = el('div', { class: 'chart-plot' },
      el('div', { class: 'chart-grid', 'aria-hidden': 'true' }, ...[0, 1, 2, 3, 4].map(() => el('span'))));

    const columns = daily.map((d, i) => {
      const pct = (d.revenue / topMinor) * 100;
      const bar = el('span', { class: `chart-bar${d.revenue ? '' : ' zero'}` });
      bar.style.height = `${pct}%`;
      const label = `${dayLabel(d.day, { weekday: 'long', day: 'numeric', month: 'long' })} : ${money(d.revenue)}, ${d.orders} commande${d.orders > 1 ? 's' : ''}`;
      const col = el('button', { type: 'button', class: 'chart-col', 'aria-label': label }, bar);
      if (i === maxIndex && d.revenue > 0) {
        const cap = el('span', { class: 'chart-cap', 'aria-hidden': 'true' }, money(d.revenue));
        cap.style.bottom = `${pct}%`;
        col.append(cap);
      }
      const show = () => {
        tip.replaceChildren(el('strong', {}, money(d.revenue)),
          el('span', {}, `${dayLabel(d.day, { weekday: 'short', day: 'numeric', month: 'short' })} · ${d.orders} commande${d.orders > 1 ? 's' : ''}`));
        tip.hidden = false;
        const plotBox = plot.getBoundingClientRect();
        const colBox = col.getBoundingClientRect();
        tip.style.left = `${colBox.left - plotBox.left + colBox.width / 2}px`;
        tip.style.top = `${plotBox.height * (1 - pct / 100)}px`;
      };
      const hide = () => { tip.hidden = true; };
      col.addEventListener('pointerenter', show);
      col.addEventListener('focus', show);
      col.addEventListener('pointerleave', hide);
      col.addEventListener('blur', hide);
      return col;
    });
    plot.append(el('div', { class: 'chart-cols' }, ...columns), tip);

    const table = el('details', { class: 'table-view' }, el('summary', {}, 'Afficher les données en tableau'),
      el('div', { class: 'table-wrap' }, el('table', { class: 'data' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Jour'), el('th', { class: 'num' }, 'Commandes'), el('th', { class: 'num' }, 'Chiffre d’affaires'))),
        el('tbody', {}, ...daily.map((d) => el('tr', {},
          el('td', {}, dayLabel(d.day, { weekday: 'short', day: 'numeric', month: 'short' })),
          el('td', { class: 'num' }, d.orders),
          el('td', { class: 'num' }, money(d.revenue))))))));

    return [
      el('div', { class: 'chart' },
        el('div', { class: 'chart-y', 'aria-hidden': 'true' }, ...[0, 1, 2, 3, 4].map((k) => {
          const tick = el('span', {}, axisFormat.format(step * k));
          tick.style.bottom = `${k * 25}%`;
          return tick;
        })),
        plot,
        el('div', { class: 'chart-x', 'aria-hidden': 'true' }, ...daily.map((d) => el('span', {}, dayLabel(d.day, { day: '2-digit', month: '2-digit' }))))),
      table,
    ];
  }

  /** État de l'envoi des e-mails + envoi d'un message de test. */
  function mailPanel(mail) {
    const c = mail.counts;
    const input = el('input', {
      type: 'email', name: 'to', required: true, autocomplete: 'email', value: mail.notify[0] || '',
      placeholder: 'votre@adresse.com', 'aria-label': 'Adresse qui recevra l’e-mail de test',
    });
    const button = el('button', { type: 'submit', class: 'btn btn-ghost btn-sm' }, 'Envoyer un test');
    const result = el('p', { class: 'mail-result', role: 'status' });
    result.hidden = true;
    const form = el('form', { class: 'mail-test', novalidate: true }, input, button);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      button.disabled = true;
      result.hidden = false;
      result.className = 'mail-result';
      result.textContent = 'Envoi en cours…';
      try {
        const r = await post('/emails/test', { to: input.value.trim() });
        result.classList.add('ok');
        result.textContent = `E-mail de test envoyé à ${r.to}. Vérifiez aussi les indésirables.`;
      } catch (err) {
        result.classList.add('error');
        result.textContent = err.message;
      } finally {
        button.disabled = false;
      }
    });

    const stat = (n, label, tone) => el('li', {}, el('span', {}, label), el('span', { class: `num${tone && n ? ` ${tone}` : ''}` }, String(n)));
    return el('section', { class: 'panel' },
      el('h2', {}, 'E-mails'),
      mail.enabled
        ? el('p', { class: 'panel-sub' }, `Envoi via ${mail.label}`, el('br'), `Expéditeur : ${mail.from}`)
        : el('div', { class: 'note' }, `Envoi désactivé — ${mail.reason}. Les clients ne reçoivent pas de confirmation. Voir DEPLOIEMENT.md, section « E-mails ».`),
      el('ul', { class: 'list' },
        stat(c.sent, 'Envoyés'),
        stat(c.pending + c.sending, 'En file d’envoi', 'warn-text'),
        stat(c.failed, 'En échec', 'danger-text'),
        c.skipped ? stat(c.skipped, 'Non envoyés (désactivé)') : null),
      mail.enabled ? form : null,
      result);
  }

  async function renderDashboard() {
    const s = await adminApi('/stats');
    const pending = s.byStatus.pending || 0;
    const statusList = Object.keys(STATUS).filter((k) => s.byStatus[k]);
    view.replaceChildren(
      el('div', { class: 'view-head' }, el('h1', {}, 'Tableau de bord')),
      el('div', { class: 'kpis' },
        kpi('Chiffre d’affaires', money(s.revenue), 'Commandes payées et expédiées'),
        kpi('Commandes payées', String(s.paidOrders), 'Hors remboursements'),
        kpi('Panier moyen', money(s.averageOrder)),
        kpi('En attente de paiement', String(pending), `Expirent après ${config.orderTtlMinutes} min sans paiement`)),
      el('div', { class: 'dash-grid' },
        el('section', { class: 'panel' },
          el('h2', {}, 'Chiffre d’affaires par jour'),
          el('p', { class: 'panel-sub' }, '14 derniers jours · commandes payées et expédiées'),
          ...revenueChart(s.daily)),
        el('div', { class: 'dash-side' },
          el('section', { class: 'panel' }, el('h2', {}, 'Dernières commandes'),
            s.recent.length
              ? el('ul', { class: 'list' }, ...s.recent.map((o) => el('li', {},
                el('span', {}, el('button', { type: 'button', class: 'row-link', onclick: () => openOrder(o.id) }, o.reference),
                  el('br'), el('span', { class: 'muted' }, o.customer_name)),
                el('span', {}, el('span', { class: 'num' }, money(o.total)), ' ', pill(o.status)))))
              : el('p', { class: 'muted' }, 'Aucune commande pour le moment.')),
          el('section', { class: 'panel' }, el('h2', {}, 'Commandes par statut'),
            statusList.length
              ? el('ul', { class: 'list' }, ...statusList.map((k) => el('li', {}, pill(k), el('span', { class: 'num' }, s.byStatus[k]))))
              : el('p', { class: 'muted' }, '—')),
          mailPanel(s.mail),
          el('section', { class: 'panel' }, el('h2', {}, 'Stock faible'),
            s.lowStock.length
              ? el('ul', { class: 'list' }, ...s.lowStock.map((p) => el('li', {}, el('span', {}, p.name),
                el('span', { class: `num stock-note ${p.stock === 0 ? 'out' : 'low'}` }, p.stock === 0 ? 'Rupture' : `${p.stock} restant${p.stock > 1 ? 's' : ''}`))))
              : el('p', { class: 'muted' }, 'Tous les produits sont bien approvisionnés.')))));
  }

  // --- Commandes -----------------------------------------------------------------
  const orderFilters = { q: '', status: '' };
  async function renderOrders() {
    const search = el('input', { type: 'search', placeholder: 'Référence, nom ou e-mail…', value: orderFilters.q, 'aria-label': 'Rechercher une commande' });
    const select = el('select', { 'aria-label': 'Filtrer par statut' },
      el('option', { value: '' }, 'Tous les statuts'),
      ...Object.entries(STATUS).map(([k, label]) => el('option', { value: k, selected: orderFilters.status === k }, label)));
    const tableHost = el('div', { class: 'table-wrap' });
    view.replaceChildren(el('div', { class: 'view-head' }, el('h1', {}, 'Commandes')), el('div', { class: 'toolbar' }, search, select), tableHost);

    async function load() {
      const params = new URLSearchParams(Object.entries(orderFilters).filter(([, v]) => v));
      const list = await adminApi(`/orders?${params}`);
      tableHost.replaceChildren(el('table', { class: 'data' },
        el('thead', {}, el('tr', {}, ...['Référence', 'Client', 'Date', 'Paiement', 'Total', 'Statut'].map((h, i) => el('th', { class: i === 4 ? 'num' : null }, h)))),
        el('tbody', {}, ...(list.length ? list.map((o) => el('tr', { class: 'clickable', onclick: () => openOrder(o.id) },
          el('td', {}, el('button', { type: 'button', class: 'row-link', onclick: (e) => { e.stopPropagation(); openOrder(o.id); } }, o.reference)),
          el('td', {}, o.customer_name, el('br'), el('span', { class: 'muted' }, o.customer_email)),
          el('td', {}, fmtDate(o.created_at)),
          el('td', {}, PROVIDERS[o.payment_provider] ?? o.payment_provider),
          el('td', { class: 'num' }, money(o.total, o.currency)),
          el('td', {}, pill(o.status))))
          : [el('tr', {}, el('td', { class: 'empty-row', colspan: 6 }, 'Aucune commande ne correspond.'))]))));
    }
    let timer;
    search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { orderFilters.q = search.value.trim(); load(); }, 250); });
    select.addEventListener('change', () => { orderFilters.status = select.value; load(); });
    await load();
  }

  async function openOrder(id) {
    try { renderOrderDialog(await adminApi(`/orders/${id}`)); } catch (err) { toast(err.message, 'error'); }
  }

  function renderOrderDialog({ order: o, items, payments, events, emails = [] }) {
    const act = (label, cls, handler) => el('button', {
      type: 'button', class: `btn btn-sm ${cls}`,
      onclick: async (e) => {
        e.currentTarget.disabled = true;
        try {
          const detail = await handler();
          if (detail) { renderOrderDialog(detail); route(); }
        } catch (err) {
          toast(err.message, 'error');
          e.currentTarget.disabled = false;
        }
      },
    }, label);

    const refund = async () => {
      if (!confirm(`Rembourser ${money(o.total, o.currency)} au client pour la commande ${o.reference} ?`)) return null;
      try {
        const detail = await post(`/orders/${o.id}/refund`);
        toast('Remboursement effectué.', 'ok');
        return detail;
      } catch (err) {
        if (err.status === 400 && confirm(`${err.message}\n\nMarquer la commande comme remboursée maintenant ?`)) {
          return post(`/orders/${o.id}/refund`, { manual: true });
        }
        throw err;
      }
    };

    const actions = [];
    if (o.status === 'pending') {
      actions.push(act('Vérifier le paiement auprès du prestataire', 'btn-ghost', async () => {
        const d = await post(`/orders/${o.id}/sync`);
        toast(d.order.status === 'pending' ? 'Toujours en attente de paiement.' : `Statut mis à jour : ${STATUS[d.order.status]}.`);
        return d;
      }));
    }
    if (['paid', 'shipped'].includes(o.status)) actions.push(act('Rembourser', 'btn-danger', refund));
    if (o.status === 'paid') {
      actions.push(act('Marquer comme expédiée', 'btn-accent', async () => { const d = await post(`/orders/${o.id}/ship`); toast('Commande expédiée.', 'ok'); return d; }));
    }

    openDialog(
      el('div', { class: 'dialog-head' },
        el('div', {}, el('p', { class: 'eyebrow' }, 'Commande'), el('h2', {}, o.reference, ' ', pill(o.status, o.statusLabel))),
        closeButton()),
      el('p', { class: 'muted' }, `Créée le ${fmtDate(o.created_at)}`,
        o.paid_at ? ` · payée le ${fmtDate(o.paid_at)}` : '',
        o.status === 'pending' ? ` · expire le ${fmtDate(o.expires_at)}` : ''),
      o.note ? el('div', { class: 'note' }, o.note) : null,
      el('div', { class: 'detail-grid' },
        el('div', { class: 'detail-block' }, el('h3', {}, 'Client'),
          el('p', {}, el('strong', {}, o.customer_name)),
          el('p', {}, el('a', { href: `mailto:${o.customer_email}` }, o.customer_email)),
          el('p', {}, o.customer_phone)),
        el('div', { class: 'detail-block' }, el('h3', {}, 'Livraison'),
          el('p', {}, o.address_line), el('p', {}, [o.postal_code, o.city].filter(Boolean).join(' ')), el('p', {}, countryName(o.country)))),
      el('div', { class: 'table-wrap' }, el('table', { class: 'data' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Article'), el('th', { class: 'num' }, 'Qté'), el('th', { class: 'num' }, 'Prix unitaire'), el('th', { class: 'num' }, 'Total'))),
        el('tbody', {},
          ...items.map((i) => el('tr', {}, el('td', {}, i.name), el('td', { class: 'num' }, i.quantity),
            el('td', { class: 'num' }, money(i.unit_price, o.currency)), el('td', { class: 'num' }, money(i.line_total, o.currency)))),
          el('tr', {}, el('td', { colspan: 3 }, 'Livraison'), el('td', { class: 'num' }, o.shipping ? money(o.shipping, o.currency) : 'Offerte')),
          el('tr', {}, el('td', { colspan: 3 }, el('strong', {}, 'Total')), el('td', { class: 'num' }, el('strong', {}, money(o.total, o.currency))))))),
      el('div', {}, el('h3', {}, 'Paiements'),
        el('ul', { class: 'timeline' }, ...payments.map((p) => el('li', {},
          el('time', {}, fmtDate(p.created_at)),
          el('span', {}, `${PROVIDERS[p.provider] ?? p.provider} · ${money(p.amount, p.currency)}`,
            p.method_details ? ` · ${p.method_details}` : '',
            p.failure_reason ? el('span', { class: 'muted' }, ` — ${p.failure_reason}`) : ''),
          el('strong', {}, PAYMENT_STATUS[p.status] ?? p.status))))),
      emails.length ? el('div', {}, el('h3', {}, 'E-mails'),
        el('ul', { class: 'timeline emails' }, ...emails.map((m) => {
          const [label, tone] = EMAIL_STATUS[m.status] ?? [m.status, 'pending'];
          const resend = el('button', {
            type: 'button', class: 'btn btn-ghost btn-xs',
            onclick: async (e) => {
              e.currentTarget.disabled = true;
              try {
                const r = await post(`/emails/${m.id}/resend`);
                toast(r.status === 'sent' ? 'E-mail renvoyé.' : `E-mail : ${EMAIL_STATUS[r.status]?.[0] ?? r.status}. ${r.last_error || ''}`, r.status === 'sent' ? 'ok' : 'error');
                openOrder(o.id);
              } catch (err) { toast(err.message, 'error'); e.currentTarget.disabled = false; }
            },
          }, m.status === 'sent' ? 'Renvoyer' : 'Réessayer');
          return el('li', {},
            el('time', {}, fmtDate(m.sent_at || m.created_at)),
            el('span', {}, `${m.kindLabel} → ${m.recipient}`,
              m.last_error ? el('span', { class: 'muted' }, ` — ${m.last_error}`) : '',
              m.status === 'pending' && m.attempts ? el('span', { class: 'muted' }, ` (nouvel essai à ${fmtDate(m.next_attempt_at).split(' ').pop()})`) : ''),
            el('span', { class: 'email-actions' }, pill(tone, label),
              el('a', { class: 'btn btn-ghost btn-xs', href: `/admin/api/emails/${m.id}/preview`, target: '_blank', rel: 'noopener' }, 'Aperçu'),
              m.status === 'sending' ? null : resend));
        }))) : null,
      events.length ? el('div', {}, el('h3', {}, 'Notifications reçues (webhooks)'),
        el('ul', { class: 'timeline' }, ...events.map((ev) => el('li', {},
          el('time', {}, fmtDate(ev.received_at)), el('span', {}, `${EVENT_TYPES[ev.type] ?? ev.type} · ${ev.event_id}`), el('span', { class: 'muted' }, EVENT_OUTCOMES[ev.outcome] ?? ev.outcome))))) : null,
      actions.length ? el('div', { class: 'dialog-actions' }, ...actions) : null);
  }

  // --- Produits -----------------------------------------------------------------
  async function renderProducts() {
    const products = await adminApi('/products');
    view.replaceChildren(
      el('div', { class: 'view-head' }, el('h1', {}, 'Produits'),
        el('button', { type: 'button', class: 'btn btn-accent', onclick: () => openProductForm() }, icon('plus'), 'Nouveau produit')),
      el('div', { class: 'table-wrap' }, el('table', { class: 'data' },
        el('thead', {}, el('tr', {}, ...['', 'Produit', 'Catégorie', 'Prix', 'Stock', 'Statut', ''].map((h, i) => el('th', { class: [3, 4].includes(i) ? 'num' : null }, h)))),
        el('tbody', {}, ...(products.length ? products.map((p) => el('tr', {},
          el('td', {}, el('img', { class: 'thumb', src: p.image_url || '/img/placeholder.svg', alt: '' })),
          el('td', {}, el('strong', {}, p.name), el('br'), el('span', { class: 'muted' }, p.slug)),
          el('td', {}, p.category || '—'),
          el('td', { class: 'num' }, money(p.price)),
          el('td', { class: 'num' }, el('span', { class: p.stock === 0 ? 'stock-note out' : p.stock <= 5 ? 'stock-note low' : '' }, p.stock)),
          el('td', {}, p.active ? pill('paid', 'En ligne') : pill('expired', 'Masqué')),
          el('td', { class: 'num' }, el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => openProductForm(p) }, 'Modifier'))))
          : [el('tr', {}, el('td', { class: 'empty-row', colspan: 7 }, 'Aucun produit. Créez le premier !'))])))));
  }

  function openProductForm(product) {
    const isNew = !product;
    const p = product ?? { name: '', slug: '', category: '', price: 0, stock: 0, image_url: '', description: '', active: 1 };
    const field = (label, input, cls = '', hint = '') =>
      el('label', { class: `field ${cls}` }, label, input, hint ? el('span', { class: 'help' }, hint) : null);
    const error = el('div', { class: 'form-error', role: 'alert' });
    error.hidden = true;

    const form = el('form', { class: 'fields', novalidate: true },
      field('Nom', el('input', { name: 'name', required: true, maxlength: 120, value: p.name }), 'full'),
      field('Identifiant d’URL (slug)', el('input', { name: 'slug', maxlength: 80, value: p.slug, placeholder: 'généré depuis le nom' })),
      field('Catégorie', el('input', { name: 'category', maxlength: 60, value: p.category })),
      field(`Prix (${currencyLabel})`, el('input', {
        name: 'price', inputmode: decimals ? 'decimal' : 'numeric', required: true, value: isNew ? '' : toMajor(p.price),
        placeholder: decimals ? '0,00' : 'ex. 9800',
      }), '', ['XOF', 'XAF'].includes(config.currency) ? 'Multiple de 5 F CFA (exigence Mobile Money).' : ''),
      field('Stock', el('input', { name: 'stock', type: 'number', min: 0, step: 1, required: true, value: p.stock })),
      field('Image (chemin /img/… ou URL https://)', el('input', { name: 'image_url', maxlength: 500, value: p.image_url }), 'full'),
      field('Description', el('textarea', { name: 'description', rows: 4, maxlength: 2000 }, p.description), 'full'),
      el('label', { class: 'check full' }, el('input', { type: 'checkbox', name: 'active', checked: Boolean(p.active) }), 'Visible dans la boutique'));

    const save = el('button', { type: 'submit', class: 'btn btn-accent' }, isNew ? 'Créer le produit' : 'Enregistrer');
    save.setAttribute('form', 'product-form');
    form.id = 'product-form';

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      error.hidden = true;
      const data = new FormData(form);
      const price = toMinor(data.get('price'));
      if (Number.isNaN(price)) { error.textContent = 'Prix invalide.'; error.hidden = false; return; }
      const body = {
        name: data.get('name'), slug: data.get('slug'), category: data.get('category'), price,
        stock: Number(data.get('stock')), image_url: data.get('image_url'), description: data.get('description'),
        active: data.get('active') === 'on',
      };
      save.disabled = true;
      try {
        await adminApi(isNew ? '/products' : `/products/${p.id}`, { method: isNew ? 'POST' : 'PUT', body });
        dialog.close();
        toast(isNew ? 'Produit créé.' : 'Produit enregistré.', 'ok');
        renderProducts();
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
        save.disabled = false;
      }
    });

    const remove = isNew ? null : el('button', {
      type: 'button', class: 'btn btn-ghost',
      onclick: async () => {
        if (!confirm(`Supprimer « ${p.name} » ? S’il figure dans des commandes, il sera simplement masqué.`)) return;
        try {
          const r = await adminApi(`/products/${p.id}`, { method: 'DELETE', body: {} });
          dialog.close();
          toast(r.archived ? 'Produit masqué (présent dans des commandes).' : 'Produit supprimé.', 'ok');
          renderProducts();
        } catch (err) { toast(err.message, 'error'); }
      },
    }, 'Supprimer');

    openDialog(
      el('div', { class: 'dialog-head' }, el('h2', {}, isNew ? 'Nouveau produit' : 'Modifier le produit'), closeButton()),
      error,
      form,
      el('div', { class: 'dialog-actions' }, remove,
        el('button', { type: 'button', class: 'btn btn-ghost', onclick: () => dialog.close() }, 'Annuler'), save));
  }

  // --- Démarrage ------------------------------------------------------------------
  const me = await api('/admin/api/me').catch(() => ({ authenticated: false }));
  if (me.authenticated) showApp(); else showLogin();
})();
