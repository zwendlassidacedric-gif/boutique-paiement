'use strict';
/* Utilitaires partagés par la vitrine, la page de paiement et le suivi de commande. */
window.Shop = (() => {
  const CART_KEY = 'boutique.panier.v1';
  let configPromise = null;
  let config = null;

  async function api(path, { method = 'GET', body } = {}) {
    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try { data = await res.json(); } catch { /* réponse vide */ }
    if (!res.ok) {
      const err = new Error(data?.error || `Erreur ${res.status}`);
      err.status = res.status;
      err.details = data?.details;
      throw err;
    }
    return data;
  }

  async function init() {
    configPromise ??= api('/api/config');
    config = await configPromise;
    document.querySelectorAll('[data-shop-name]').forEach((n) => { n.textContent = config.shopName; });
    document.querySelectorAll('[data-year]').forEach((n) => { n.textContent = new Date().getFullYear(); });
    updateCartBadge();
    return config;
  }

  function money(minor, currency = config?.currency ?? 'EUR') {
    const decimals = config?.currencyDecimals ?? 2;
    return new Intl.NumberFormat(config?.locale ?? 'fr-FR', {
      style: 'currency', currency, minimumFractionDigits: decimals, maximumFractionDigits: decimals,
    }).format(minor / 10 ** decimals);
  }

  const shippingFor = (subtotal) =>
    (config.freeShippingFrom > 0 && subtotal >= config.freeShippingFrom ? 0 : config.shippingFee);

  // --- Panier : seuls des identifiants et des quantités sont stockés, jamais de prix.
  const cart = {
    items() {
      try {
        const raw = JSON.parse(localStorage.getItem(CART_KEY));
        return Array.isArray(raw)
          ? raw.filter((i) => Number.isInteger(i?.productId) && Number.isInteger(i?.quantity) && i.quantity > 0)
          : [];
      } catch { return []; }
    },
    save(items) {
      localStorage.setItem(CART_KEY, JSON.stringify(items));
      updateCartBadge();
      window.dispatchEvent(new CustomEvent('cart:change'));
    },
    add(productId, quantity = 1, max = 99) {
      const items = cart.items();
      const line = items.find((i) => i.productId === productId);
      const current = line?.quantity ?? 0;
      const next = Math.min(current + quantity, max, 99);
      if (line) line.quantity = next; else items.push({ productId, quantity: next });
      cart.save(items);
      return next - current;
    },
    set(productId, quantity) {
      const items = cart.items()
        .map((i) => (i.productId === productId ? { ...i, quantity } : i))
        .filter((i) => i.quantity > 0);
      cart.save(items);
    },
    remove(productId) { cart.save(cart.items().filter((i) => i.productId !== productId)); },
    clear() { cart.save([]); },
    count() { return cart.items().reduce((n, i) => n + i.quantity, 0); },
    /** Associe le panier au catalogue : retire les produits disparus, plafonne au stock disponible. */
    resolve(products) {
      const byId = new Map(products.map((p) => [p.id, p]));
      let adjusted = false;
      const lines = [];
      for (const item of cart.items()) {
        const product = byId.get(item.productId);
        const quantity = product ? Math.min(item.quantity, product.stock) : 0;
        if (quantity !== item.quantity) adjusted = true;
        if (quantity > 0) lines.push({ product, quantity, total: product.price * quantity });
      }
      if (adjusted) cart.save(lines.map((l) => ({ productId: l.product.id, quantity: l.quantity })));
      const subtotal = lines.reduce((s, l) => s + l.total, 0);
      const shipping = lines.length ? shippingFor(subtotal) : 0;
      return { lines, subtotal, shipping, total: subtotal + shipping, adjusted };
    },
  };

  function updateCartBadge() {
    const n = cart.count();
    document.querySelectorAll('[data-cart-count]').forEach((b) => { b.textContent = n; b.hidden = n === 0; });
  }
  window.addEventListener('storage', (e) => { if (e.key === CART_KEY) { updateCartBadge(); window.dispatchEvent(new CustomEvent('cart:change')); } });

  /** Crée un élément DOM ; le texte est toujours inséré via textContent (aucune injection HTML possible). */
  function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : String(child));
    }
    return node;
  }

  const ICONS = {
    cart: '<path d="M3 4h2l2.4 11.2a2 2 0 0 0 2 1.6h7.7a2 2 0 0 0 2-1.5L21 8H6.2"/><circle cx="10" cy="20" r="1.3"/><circle cx="17" cy="20" r="1.3"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M11 18.5h2"/>',
    card: '<rect x="2.5" y="5" width="19" height="14" rx="2.2"/><path d="M2.5 10h19M6 15h4"/>',
    truck: '<path d="M2.5 6h11v10h-11zM13.5 9.5h4l3 3.2V16h-7"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/>',
    check: '<path d="M4.5 12.5l5 5 10-11"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    clock: '<path d="M12 3a9 9 0 1 0 9 9"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    flask: '<path d="M9 3h6M10 3v6l-5.5 9.5A1.6 1.6 0 0 0 5.9 21h12.2a1.6 1.6 0 0 0 1.4-2.5L14 9V3"/><path d="M7.5 15h9"/>',
    bag: '<path d="M5 8h14l-1 12.5H6z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>',
  };
  /** Icône SVG à partir d'un jeu de tracés constants (jamais de données utilisateur). */
  function icon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.innerHTML = ICONS[name] || '';
    return svg;
  }
  document.querySelectorAll('[data-icon]').forEach((n) => n.replaceWith(icon(n.dataset.icon)));

  function toast(message, type = 'info') {
    let host = document.querySelector('.toasts');
    if (!host) { host = el('div', { class: 'toasts', 'aria-live': 'polite' }); document.body.append(host); }
    const node = el('div', { class: `toast ${type}`, role: type === 'error' ? 'alert' : 'status' }, message);
    host.append(node);
    setTimeout(() => node.remove(), 3800);
  }

  return { api, init, money, shippingFor, cart, el, icon, toast, get config() { return config; } };
})();
