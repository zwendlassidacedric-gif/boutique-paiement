'use strict';
/* Vitrine : catalogue, fiche produit, panier coulissant. */
(async () => {
  const { el, icon, money, cart, toast } = Shop;
  const grid = document.querySelector('[data-grid]');
  const filters = document.querySelector('[data-filters]');
  const dialog = document.querySelector('[data-product-dialog]');
  const drawer = document.getElementById('cart');
  const scrim = document.querySelector('[data-scrim]');
  const openButton = document.querySelector('[data-open-cart]');
  let products = [];
  let category = '';

  let config;
  try {
    [config, products] = await Promise.all([Shop.init(), Shop.api('/api/products')]);
  } catch (err) {
    grid.replaceChildren(el('p', { class: 'muted' }, 'Le catalogue est momentanément indisponible. Merci de réessayer.'));
    return;
  }
  document.title = `${config.shopName} — Boutique en ligne`;
  if (config.freeShippingFrom > 0) {
    document.querySelector('[data-free-shipping]').textContent = `Livraison offerte dès ${money(config.freeShippingFrom)}.`;
  }

  const stockNote = (p) => {
    if (p.stock === 0) return el('span', { class: 'stock-note out' }, 'Rupture de stock');
    if (p.stock <= 5) return el('span', { class: 'stock-note low' }, `Plus que ${p.stock} en stock`);
    return el('span', { class: 'stock-note muted' }, 'En stock');
  };

  function addToCart(product, quantity = 1) {
    const inCart = cart.items().find((i) => i.productId === product.id)?.quantity ?? 0;
    if (inCart + quantity > product.stock) {
      toast(product.stock - inCart > 0 ? `Seulement ${product.stock} en stock.` : 'Vous avez déjà tout le stock disponible dans votre panier.', 'error');
      if (product.stock - inCart <= 0) return false;
    }
    const added = cart.add(product.id, quantity, product.stock);
    if (added > 0) toast(`${product.name} ajouté au panier.`, 'ok');
    return added > 0;
  }

  // --- Catalogue
  function renderFilters() {
    const categories = [...new Set(products.map((p) => p.category).filter(Boolean))];
    if (categories.length < 2) return;
    const button = (value, label) => el('button', {
      type: 'button', class: 'filter', 'aria-pressed': String(category === value),
      onclick: () => { category = value; renderFilters(); renderGrid(); },
    }, label);
    filters.replaceChildren(button('', 'Tout'), ...categories.map((c) => button(c, c)));
  }

  function renderGrid() {
    const visible = products.filter((p) => !category || p.category === category);
    if (!visible.length) {
      grid.replaceChildren(el('p', { class: 'muted' }, 'Aucun produit pour le moment.'));
      return;
    }
    grid.replaceChildren(...visible.map((p) => el('article', { class: 'product-card' },
      el('button', { type: 'button', class: 'product-media', 'aria-label': `Voir ${p.name}`, onclick: () => openProduct(p) },
        el('img', { src: p.image_url || '/img/placeholder.svg', alt: '', loading: 'lazy', width: 400, height: 400 })),
      el('div', { class: 'product-body' },
        el('span', { class: 'product-cat' }, p.category),
        el('h3', { class: 'product-name' }, p.name),
        stockNote(p),
        el('div', { class: 'product-foot' },
          el('span', { class: 'price' }, money(p.price)),
          el('button', {
            type: 'button', class: 'btn btn-add', disabled: p.stock === 0,
            onclick: () => addToCart(p) && openCart(),
          }, p.stock === 0 ? 'Indisponible' : 'Ajouter'))))));
  }

  // --- Fiche produit
  function openProduct(p) {
    let quantity = 1;
    const output = el('output', { 'aria-live': 'polite' }, '1');
    const minus = el('button', { type: 'button', 'aria-label': 'Diminuer la quantité', disabled: true }, icon('minus'));
    const plus = el('button', { type: 'button', 'aria-label': 'Augmenter la quantité', disabled: p.stock <= 1 }, icon('plus'));
    const sync = () => { output.textContent = quantity; minus.disabled = quantity <= 1; plus.disabled = quantity >= Math.min(p.stock, 99); };
    minus.addEventListener('click', () => { quantity = Math.max(1, quantity - 1); sync(); });
    plus.addEventListener('click', () => { quantity = Math.min(p.stock, quantity + 1); sync(); });

    dialog.replaceChildren(el('div', { class: 'product-detail' },
      el('div', { class: 'media' }, el('img', { src: p.image_url || '/img/placeholder.svg', alt: p.name })),
      el('div', { class: 'info' },
        el('button', { type: 'button', class: 'icon-btn close', 'aria-label': 'Fermer', onclick: () => dialog.close() }, icon('close')),
        el('span', { class: 'product-cat' }, p.category),
        el('h2', {}, p.name),
        el('span', { class: 'price' }, money(p.price)),
        el('p', { class: 'muted' }, p.description),
        stockNote(p),
        el('div', { class: 'qty-row' },
          el('div', { class: 'stepper', role: 'group', 'aria-label': 'Quantité' }, minus, output, plus),
          el('button', {
            type: 'button', class: 'btn btn-accent', disabled: p.stock === 0,
            onclick: () => { if (addToCart(p, quantity)) { dialog.close(); openCart(); } },
          }, p.stock === 0 ? 'Indisponible' : 'Ajouter au panier')))));
    dialog.showModal();
  }
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });

  // --- Panier
  function openCart() {
    renderCart();
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
    openButton.setAttribute('aria-expanded', 'true');
    scrim.hidden = false;
    document.body.style.overflow = 'hidden';
    drawer.querySelector('[data-close-cart]').focus();
  }
  function closeCart() {
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
    openButton.setAttribute('aria-expanded', 'false');
    scrim.hidden = true;
    document.body.style.overflow = '';
    openButton.focus();
  }

  function renderCart() {
    const { lines, subtotal, shipping, total } = cart.resolve(products);
    const body = drawer.querySelector('[data-cart-lines]');
    const foot = drawer.querySelector('[data-cart-foot]');
    if (!lines.length) {
      body.replaceChildren(el('div', { class: 'empty' }, icon('bag'), el('p', {}, 'Votre panier est vide.'),
        el('button', { type: 'button', class: 'btn btn-ghost', onclick: closeCart }, 'Découvrir le catalogue')));
      foot.hidden = true;
      return;
    }
    foot.hidden = false;
    body.replaceChildren(...lines.map(({ product: p, quantity, total: lineTotal }) => {
      const stepper = el('div', { class: 'stepper sm', role: 'group', 'aria-label': `Quantité de ${p.name}` },
        el('button', { type: 'button', 'aria-label': 'Diminuer', onclick: () => cart.set(p.id, quantity - 1) }, icon('minus')),
        el('output', {}, quantity),
        el('button', { type: 'button', 'aria-label': 'Augmenter', disabled: quantity >= p.stock, onclick: () => cart.set(p.id, quantity + 1) }, icon('plus')));
      return el('div', { class: 'cart-line' },
        el('img', { src: p.image_url || '/img/placeholder.svg', alt: '' }),
        el('div', {},
          el('div', { class: 'name' }, p.name),
          el('div', { class: 'unit' }, money(p.price)),
          el('div', { class: 'controls' }, stepper,
            el('button', { type: 'button', class: 'link-btn', onclick: () => cart.remove(p.id) }, 'Retirer'))),
        el('div', { class: 'line-total' }, money(lineTotal)));
    }));

    const progress = [];
    if (config.freeShippingFrom > 0 && shipping > 0) {
      const pct = Math.min(100, Math.round((subtotal / config.freeShippingFrom) * 100));
      const bar = el('div', { class: 'bar' }, el('span'));
      bar.firstChild.style.width = `${pct}%`;
      progress.push(el('div', { class: 'ship-progress' },
        `Plus que ${money(config.freeShippingFrom - subtotal)} pour profiter de la livraison offerte.`, bar));
    }
    foot.replaceChildren(...progress,
      el('dl', { class: 'totals' },
        el('div', {}, el('dt', {}, 'Sous-total'), el('dd', {}, money(subtotal))),
        el('div', {}, el('dt', {}, 'Livraison'), el('dd', { class: shipping === 0 ? 'free' : '' }, shipping === 0 ? 'Offerte' : money(shipping))),
        el('div', { class: 'grand' }, el('dt', {}, 'Total'), el('dd', {}, money(total)))),
      el('a', { class: 'btn btn-accent btn-block btn-lg', href: '/paiement' }, icon('lock'), 'Passer au paiement'));
  }

  openButton.addEventListener('click', openCart);
  drawer.querySelector('[data-close-cart]').addEventListener('click', closeCart);
  scrim.addEventListener('click', closeCart);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drawer.classList.contains('open')) closeCart(); });
  window.addEventListener('cart:change', () => { if (drawer.classList.contains('open')) renderCart(); });

  renderFilters();
  renderGrid();
  if (new URLSearchParams(location.search).has('panier')) openCart();
})();
