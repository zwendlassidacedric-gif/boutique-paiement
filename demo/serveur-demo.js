'use strict';
/*
 * Démo autonome de la boutique : « serveur » simulé dans le navigateur.
 *
 * La vraie application (Node.js + SQLite) ne tourne pas ici. Ce fichier rejoue ses routes
 * /api, /admin/api et /sandbox avec les mêmes règles : prix et stock lus côté « serveur »,
 * stock réservé à la commande puis rendu si le paiement échoue ou expire, statuts de commande
 * et de paiement, e-mails transactionnels. Les modules money, validation, templates (e-mails)
 * et les règles de la passerelle de test sont ceux de src/, repris tels quels par scripts/demo.js.
 *
 * Rien ne quitte le navigateur : aucun paiement réel, aucun e-mail réel.
 */
window.Demo = (() => {
  const need = window.DemoModules.require;
  const { currencyDecimals, requiresMultipleOf5, formatMoney } = need('money');
  const v = need('validation');
  const templates = need('templates');
  const gateway = need('sandbox');
  const { AppError, nowIso, randomToken } = need('util');
  const { config: CONFIG, products: PRODUCTS } = window.DemoInitial;

  const DB_VERSION = 1;
  const ADMIN_PASSWORD = 'demo';
  const SHOP_ADDRESS = 'contact@ma-boutique.example';
  const MAIL = { label: 'Gmail (SMTP) — envoi simulé dans la démo', from: SHOP_ADDRESS, notify: [SHOP_ADDRESS] };
  const PROVIDER = {
    name: 'sandbox', label: 'Paiement de test',
    description: 'Carte bancaire ou Mobile Money simulés — aucun débit réel.',
  };
  const STATUS_LABELS = {
    pending: 'En attente de paiement', paid: 'Payée', failed: 'Paiement refusé', cancelled: 'Annulée',
    expired: 'Expirée', shipped: 'Expédiée', refunded: 'Remboursée',
  };
  const CLOSED_UNPAID = new Set(['failed', 'cancelled', 'expired']);
  const OPEN = new Set(['created', 'pending']);
  const SESSION_TO_STATUS = { open: 'pending', succeeded: 'succeeded', cancelled: 'cancelled', expired: 'expired', refunded: 'refunded' };
  const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  let db = null;      // toutes les données de la démo (JSON simple, conservé lors d'une mise à jour de la page)
  let store = {};     // remplace localStorage / sessionStorage (panier…)
  let seeding = false;
  let page = null;

  const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : ((r & 3) | 8)).toString(16);
    }));
  const randomIndex = (n) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
  const touch = (row, fields) => Object.assign(row, fields, { updated_at: nowIso() });
  const copy = (row) => (row ? JSON.parse(JSON.stringify(row)) : null);

  const getOrder = (id) => db.orders.find((o) => o.id === id) || null;
  const itemsOf = (orderId) => db.items.filter((i) => i.order_id === orderId);
  const paymentsOf = (orderId) => db.payments.filter((p) => p.order_id === orderId);
  const latestPayment = (orderId) => paymentsOf(orderId).at(-1) || null;
  const sessionOf = (payment) => db.sessions.find((s) => s.id === payment?.provider_ref) || null;
  const getProduct = (id) => db.products.find((p) => p.id === id) || null;

  function newReference() {
    for (;;) {
      let ref = 'CMD-';
      for (let j = 0; j < 6; j += 1) ref += REF_ALPHABET[randomIndex(REF_ALPHABET.length)];
      if (!db.orders.some((o) => o.reference === ref)) return ref;
    }
  }

  function addNote(id, message) {
    const order = getOrder(id);
    const stamp = new Date().toLocaleString('fr-FR', { timeZone: 'UTC' });
    touch(order, { note: [order.note, `[${stamp} UTC] ${message}`].filter(Boolean).join('\n') });
  }

  // ------------------------------------------------------------------ e-mails

  function orderData(orderId) {
    const order = getOrder(orderId);
    if (!order) return null;
    const pay = paymentsOf(orderId).filter((p) => ['succeeded', 'refunded'].includes(p.status)).at(-1);
    return {
      config: CONFIG,
      order: copy(order),
      items: itemsOf(orderId).map(copy),
      payment: pay ? { provider: pay.provider, method_details: pay.method_details } : null,
    };
  }

  /** Le contenu est recalculé à l'affichage à partir des données de la commande (rien de lourd n'est stocké). */
  function renderEmail(email) {
    if (email.kind === 'test') return templates.testEmail({ config: CONFIG, transportLabel: MAIL.label });
    return templates.render(email.kind, orderData(email.order_id));
  }

  /** Équivalent de mailer.enqueue + envoi immédiat. Idempotent : (commande, type, destinataire) unique. */
  function enqueue(kind, orderId, recipient, { replyTo = '', at = nowIso() } = {}) {
    const to = String(recipient).toLowerCase();
    if (db.emails.some((m) => m.order_id === orderId && m.kind === kind && m.recipient === to)) return null;
    let subject;
    try {
      subject = renderEmail({ kind, order_id: orderId }).subject;
    } catch (err) {
      // Comme en production : un modèle défaillant ne bloque jamais la commande.
      addNote(orderId, `E-mail « ${templates.KIND_LABELS[kind] || kind} » non préparé : ${String(err.message).slice(0, 200)}`);
      return null;
    }
    db.seq.email += 1;
    const email = {
      id: db.seq.email, order_id: orderId, kind, recipient: to, reply_to: replyTo, subject,
      status: 'sent', attempts: 1, last_error: '', created_at: at, next_attempt_at: at, sent_at: at,
    };
    db.emails.push(email);
    if (!seeding) emit('demo:mail', { id: email.id, kind, recipient: to, subject });
    return email;
  }

  const mailEvents = {
    orderPaid(id, at) {
      const order = getOrder(id);
      enqueue('order_confirmation', id, order.customer_email, { at });
      // Les réponses à l'alerte « nouvelle commande » partent directement chez le client.
      for (const address of MAIL.notify) enqueue('merchant_new_order', id, address, { replyTo: order.customer_email, at });
    },
    orderShipped(id, at) { enqueue('order_shipped', id, getOrder(id).customer_email, { at }); },
    orderRefunded(id, at) { enqueue('order_refunded', id, getOrder(id).customer_email, { at }); },
  };

  const withLabel = (m) => ({
    id: m.id, order_id: m.order_id, kind: m.kind, recipient: m.recipient, subject: m.subject, status: m.status,
    attempts: m.attempts, last_error: m.last_error, created_at: m.created_at, next_attempt_at: m.next_attempt_at,
    sent_at: m.sent_at, kindLabel: m.kind === 'test' ? 'E-mail de test' : (templates.KIND_LABELS[m.kind] || m.kind),
  });

  function mailStatus() {
    const counts = { pending: 0, sending: 0, sent: 0, failed: 0, skipped: 0 };
    for (const m of db.emails) if (m.kind !== 'test') counts[m.status] += 1;
    return { transport: 'smtp', label: MAIL.label, enabled: true, reason: '', from: MAIL.from, notify: MAIL.notify, counts };
  }

  // ------------------------------------------------------------------ commandes

  function normalizeItems(items) {
    if (!Array.isArray(items) || items.length === 0) throw new AppError(400, 'Votre panier est vide.');
    if (items.length > 50) throw new AppError(400, 'Trop d’articles différents dans le panier (50 maximum).');
    const merged = new Map();
    for (const item of items) {
      const productId = v.integer(item?.productId, 'produit', { min: 1 });
      const quantity = v.integer(item?.quantity, 'quantité', { min: 1, max: 99 });
      merged.set(productId, Math.min(99, (merged.get(productId) || 0) + quantity));
    }
    return [...merged].map(([productId, quantity]) => ({ productId, quantity }));
  }

  function normalizeCustomer(c = {}) {
    return {
      name: v.text(c.name, 'nom complet', { min: 2, max: 100 }),
      email: v.email(c.email),
      phone: v.phone(c.phone),
      address: v.text(c.address, 'adresse', { min: 3, max: 200 }),
      city: v.text(c.city, 'ville', { min: 1, max: 100 }),
      postalCode: v.text(c.postalCode, 'code postal', { required: false, max: 20 }),
      country: v.countryCode(c.country || CONFIG.defaultCountry),
    };
  }

  const shippingFor = (subtotal) => (CONFIG.freeShippingFrom > 0 && subtotal >= CONFIG.freeShippingFrom ? 0 : CONFIG.shippingFee);

  /** Crée une commande « en attente », réserve le stock et ouvre une session de paiement de test. */
  function createOrder({ items, customer, provider }, at = new Date()) {
    if (provider !== PROVIDER.name) throw new AppError(400, 'Choisissez un moyen de paiement disponible.');
    const lines = normalizeItems(items);
    const buyer = normalizeCustomer(customer);
    // Tout est vérifié avant la moindre écriture (équivalent de la transaction SQL).
    const priced = lines.map(({ productId, quantity }) => {
      const p = db.products.find((x) => x.id === productId && x.active);
      if (!p) throw new AppError(409, 'Un article de votre panier n’est plus disponible.', { productId });
      if (!seeding && p.stock < quantity) {
        throw new AppError(409, p.stock === 0
          ? `« ${p.name} » est en rupture de stock.`
          : `Stock insuffisant pour « ${p.name} » : ${p.stock} disponible(s).`, { productId, available: p.stock });
      }
      return { p, quantity };
    });
    if (!seeding) for (const { p, quantity } of priced) touch(p, { stock: p.stock - quantity });

    const subtotal = priced.reduce((sum, { p, quantity }) => sum + p.price * quantity, 0);
    const shipping = shippingFor(subtotal);
    const created = at.toISOString();
    const expires = new Date(at.getTime() + CONFIG.orderTtlMinutes * 60_000).toISOString();
    const order = {
      id: uuid(), reference: newReference(), status: 'pending', currency: CONFIG.currency,
      subtotal, shipping, total: subtotal + shipping,
      customer_name: buyer.name, customer_email: buyer.email, customer_phone: buyer.phone,
      address_line: buyer.address, city: buyer.city, postal_code: buyer.postalCode, country: buyer.country,
      payment_provider: provider, note: '', stock_released: 0,
      created_at: created, updated_at: created, expires_at: expires, paid_at: null,
    };
    db.orders.push(order);
    for (const { p, quantity } of priced) {
      db.seq.item += 1;
      db.items.push({
        id: db.seq.item, order_id: order.id, product_id: p.id, name: p.name,
        unit_price: p.price, quantity, line_total: p.price * quantity,
      });
    }

    const session = {
      id: `sbx_${randomToken(16)}`, merchant_name: CONFIG.shopName, description: `Commande ${order.reference}`,
      amount: order.total, currency: order.currency, customer_email: order.customer_email,
      status: 'open', method_details: '', attempts: 0, expires_at: expires, created_at: created, updated_at: created,
    };
    db.sessions.push(session);
    db.payments.push({
      id: `pay_${randomToken(12)}`, order_id: order.id, provider: provider, provider_ref: session.id,
      provider_payment_id: '', status: 'pending', amount: order.total, currency: order.currency,
      method_details: '', failure_reason: '', checkout_url: '#passerelle', created_at: created, updated_at: created,
    });
    return order;
  }

  function releaseStock(order) {
    if (order.stock_released) return;
    for (const item of itemsOf(order.id)) {
      const p = getProduct(item.product_id);
      if (p) touch(p, { stock: p.stock + item.quantity });
    }
    order.stock_released = 1;
  }

  function reclaimStock(order) {
    if (!order.stock_released) return [];
    const shortages = [];
    for (const item of itemsOf(order.id)) {
      const p = getProduct(item.product_id);
      const taken = Math.min(p?.stock ?? 0, item.quantity);
      if (p) touch(p, { stock: p.stock - taken });
      if (taken < item.quantity) shortages.push(`${item.name} (manque ${item.quantity - taken})`);
    }
    order.stock_released = 0;
    return shortages;
  }

  function markPaid(id, at = nowIso()) {
    const order = getOrder(id);
    if (!order || ['paid', 'shipped', 'refunded'].includes(order.status)) return order;
    if (CLOSED_UNPAID.has(order.status)) {
      const shortages = reclaimStock(order);
      addNote(id, `Paiement reçu alors que la commande était « ${STATUS_LABELS[order.status]} ».`
        + (shortages.length ? ` Stock insuffisant à vérifier : ${shortages.join(', ')}.` : ' Stock à nouveau réservé.'));
    }
    touch(order, { status: 'paid', paid_at: at });
    mailEvents.orderPaid(id, at);
    return order;
  }

  function closeOrder(id, status) {
    const order = getOrder(id);
    if (!order || order.status !== 'pending') return order;
    releaseStock(order);
    return touch(order, { status });
  }

  function markShipped(id, at = nowIso()) {
    const order = getOrder(id);
    if (!order) throw new AppError(404, 'Commande introuvable.');
    if (order.status !== 'paid') throw new AppError(409, 'Seule une commande payée peut être expédiée.');
    touch(order, { status: 'shipped' });
    mailEvents.orderShipped(id, at);
    return order;
  }

  function markRefunded(id, at = nowIso()) {
    const order = getOrder(id);
    if (!order || order.status === 'refunded') return order;
    const wasPaid = ['paid', 'shipped'].includes(order.status);
    touch(order, { status: 'refunded' });
    if (wasPaid) mailEvents.orderRefunded(id, at);
    return order;
  }

  // ------------------------------------------------------------------ paiements

  /** Applique une notification du prestataire (mêmes transitions que services/payments.js). */
  function applyUpdate(payment, type, methodDetails = '', at = nowIso()) {
    const order = getOrder(payment.order_id);
    if (type === 'succeeded') {
      if (['succeeded', 'refunded'].includes(payment.status)) return false;
      touch(payment, { status: 'succeeded', method_details: methodDetails || payment.method_details, failure_reason: '' });
      markPaid(order.id, at);
      return true;
    }
    if (CLOSED_UNPAID.has(type)) {
      if (!OPEN.has(payment.status)) return false;
      touch(payment, { status: type });
      if (order.status === 'pending' && latestPayment(order.id)?.id === payment.id) closeOrder(order.id, type);
      return true;
    }
    if (type === 'refunded') {
      if (payment.status === 'refunded') return false;
      touch(payment, { status: 'refunded' });
      markRefunded(order.id, at);
      return true;
    }
    return false;
  }

  /** Webhook « reçu » de la passerelle de test : journalisé une seule fois, puis appliqué. */
  function webhook(session, type, at = nowIso()) {
    const payment = db.payments.find((p) => p.provider_ref === session.id);
    db.seq.event += 1;
    const event = {
      id: db.seq.event, provider: 'sandbox', event_id: `evt_${randomToken(12)}`, type, outcome: 'ignored',
      received_at: at, payment_id: payment?.id ?? null, order_id: payment?.order_id ?? null,
    };
    db.events.push(event);
    if (payment) event.outcome = applyUpdate(payment, type, session.method_details, at) ? 'applied' : 'no-change';
  }

  function syncOrder(id) {
    const payment = latestPayment(id);
    const session = sessionOf(payment);
    if (payment && session) {
      payment.last_synced_at = nowIso();
      const type = SESSION_TO_STATUS[session.status];
      if (type && type !== 'pending') applyUpdate(payment, type, session.method_details);
    }
    return getOrder(id);
  }

  function refundOrder(id, { manual = false } = {}) {
    const order = getOrder(id);
    if (!order) throw new AppError(404, 'Commande introuvable.');
    if (!['paid', 'shipped'].includes(order.status)) throw new AppError(409, 'Seule une commande payée ou expédiée peut être remboursée.');
    const payment = paymentsOf(id).filter((p) => p.status === 'succeeded').at(-1);
    if (!payment) throw new AppError(409, 'Aucun paiement réussi trouvé pour cette commande.');
    if (!manual) {
      const session = sessionOf(payment);
      if (session?.status !== 'succeeded') throw new AppError(409, 'La session de test n’est pas dans un état remboursable.');
      touch(session, { status: 'refunded' });
    }
    applyUpdate(payment, 'refunded');
    addNote(id, manual ? 'Commande marquée remboursée manuellement.' : `Remboursement effectué via ${payment.provider}.`);
    return order;
  }

  /** Expire les commandes non payées dans le délai et rend leur stock (tâche périodique du serveur). */
  function expireOverdue() {
    if (!db) return;
    const now = Date.now();
    for (const order of db.orders) {
      if (order.status !== 'pending' || Date.parse(order.expires_at) > now) continue;
      const payment = latestPayment(order.id);
      const session = sessionOf(payment);
      if (session?.status === 'open') touch(session, { status: 'expired' });
      if (payment && OPEN.has(payment.status)) touch(payment, { status: 'expired' });
      closeOrder(order.id, 'expired');
    }
  }

  // ------------------------------------------------------------------ passerelle de test

  function openSession(id) {
    const s = db.sessions.find((x) => x.id === id);
    if (!s) throw new AppError(404, 'Session de paiement introuvable.');
    if (s.status === 'open' && Date.parse(s.expires_at) <= Date.now()) {
      touch(s, { status: 'expired' });
      webhook(s, 'expired');
      throw new AppError(410, 'Cette session de paiement a expiré.');
    }
    if (s.status !== 'open') throw new AppError(409, 'Cette session de paiement est déjà finalisée.', { redirect: '#commande' });
    return s;
  }

  function sandboxPay(id, input = {}) {
    const session = openSession(id);
    let outcome;
    if (input.method === 'card') outcome = gateway.simulateCard(input);
    else if (input.method === 'mobile_money') outcome = gateway.simulateMobileMoney(input);
    else throw new AppError(400, 'Méthode de paiement inconnue.');
    if (outcome.otpRequired) {
      return { status: 'otp_required', message: `Un code de validation a été envoyé au ${input.phone}. (Mode test : saisissez ${gateway.TEST_OTP}.)` };
    }
    session.attempts += 1;
    if (!outcome.ok) return { status: 'declined', message: outcome.reason };
    touch(session, { status: 'succeeded', method_details: outcome.details });
    webhook(session, 'succeeded');
    return { status: 'succeeded', redirect: '#commande' };
  }

  function sandboxCancel(id) {
    const session = openSession(id);
    touch(session, { status: 'cancelled' });
    webhook(session, 'cancelled');
    if (db.current?.sessionId === id) db.current.cancelled = true;
    return { status: 'cancelled', redirect: '#commande' };
  }

  // ------------------------------------------------------------------ produits (back-office)

  function validateProduct(input, existing) {
    const src = { ...(existing || {}), ...(input || {}) };
    const name = v.text(src.name, 'nom', { min: 2, max: 120 });
    const slug = v.slugify(src.slug || name);
    if (!slug) throw new AppError(400, 'Identifiant (slug) invalide.');
    let imageUrl = v.text(src.image_url, 'image', { required: false, max: 500 });
    if (imageUrl.startsWith('/img/')) imageUrl = imageUrl.slice(1); // fichiers de la démo : chemins relatifs
    if (imageUrl && !/^(img\/|https:\/\/)/.test(imageUrl)) {
      throw new AppError(400, 'L’image doit être un chemin local (/img/…) ou une URL https://.');
    }
    const price = v.integer(src.price, 'prix', { min: 0, max: 1_000_000_000 });
    if (requiresMultipleOf5(CONFIG.currency) && price % 5 !== 0) {
      throw new AppError(400, `En francs CFA, le prix doit être un multiple de 5 (ex. ${formatMoney(Math.round(price / 5) * 5, CONFIG.currency, CONFIG.locale)}).`);
    }
    return {
      slug, name,
      description: v.text(src.description, 'description', { required: false, max: 2000, multiline: true }),
      category: v.text(src.category, 'catégorie', { required: false, max: 60 }),
      price,
      stock: v.integer(src.stock, 'stock', { min: 0, max: 1_000_000 }),
      image_url: imageUrl,
      active: src.active === undefined ? 1 : (src.active === true || src.active === 1 || src.active === '1' ? 1 : 0),
    };
  }

  function assertSlugFree(slug, id) {
    if (db.products.some((p) => p.slug === slug && p.id !== id)) {
      throw new AppError(409, 'Un autre produit utilise déjà cet identifiant (slug).');
    }
  }

  const PUBLIC_FIELDS = ['id', 'slug', 'name', 'description', 'category', 'price', 'image_url', 'stock'];
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const listActive = () => db.products.filter((p) => p.active)
    .sort((a, b) => cmp(a.category, b.category) || cmp(a.name, b.name))
    .map((p) => Object.fromEntries(PUBLIC_FIELDS.map((k) => [k, p[k]])));
  const listAll = () => [...db.products]
    .sort((a, b) => b.active - a.active || cmp(a.category, b.category) || cmp(a.name, b.name)).map(copy);

  // ------------------------------------------------------------------ vues renvoyées par l'API

  function publicConfig() {
    return {
      shopName: CONFIG.shopName, currency: CONFIG.currency, currencyDecimals: currencyDecimals(CONFIG.currency),
      locale: CONFIG.locale, defaultCountry: CONFIG.defaultCountry, shippingFee: CONFIG.shippingFee,
      freeShippingFrom: CONFIG.freeShippingFrom, orderTtlMinutes: CONFIG.orderTtlMinutes,
      providers: [{ ...PROVIDER, test: true }],
    };
  }

  function publicOrder(order) {
    const payment = latestPayment(order.id);
    return {
      id: order.id, reference: order.reference, status: order.status, statusLabel: STATUS_LABELS[order.status],
      currency: order.currency, subtotal: order.subtotal, shipping: order.shipping, total: order.total,
      createdAt: order.created_at, paidAt: order.paid_at, expiresAt: order.expires_at,
      customer: { name: order.customer_name, email: order.customer_email, city: order.city, country: order.country },
      items: itemsOf(order.id).map((i) => ({ name: i.name, quantity: i.quantity, unitPrice: i.unit_price, lineTotal: i.line_total })),
      payment: payment && {
        provider: payment.provider, providerLabel: PROVIDER.label, status: payment.status, methodDetails: payment.method_details,
        resumeUrl: order.status === 'pending' && payment.status === 'pending' ? payment.checkout_url : null,
      },
    };
  }

  function orderDetail(order) {
    return {
      order: { ...copy(order), statusLabel: STATUS_LABELS[order.status] },
      items: itemsOf(order.id).map(copy),
      payments: paymentsOf(order.id).map(({ checkout_url: _url, ...p }) => copy(p)),
      events: db.events.filter((e) => e.order_id === order.id)
        .map(({ provider, event_id: eventId, type, outcome, received_at: receivedAt }) => ({ provider, event_id: eventId, type, outcome, received_at: receivedAt })),
      emails: db.emails.filter((m) => m.order_id === order.id).map(withLabel),
    };
  }

  function stats() {
    const paid = db.orders.filter((o) => ['paid', 'shipped'].includes(o.status));
    const revenue = paid.reduce((s, o) => s + o.total, 0);
    const byStatus = {};
    for (const o of db.orders) byStatus[o.status] = (byStatus[o.status] || 0) + 1;
    const start = new Date(Date.now() - 13 * 86_400_000);
    start.setUTCHours(0, 0, 0, 0);
    const daily = Array.from({ length: 14 }, (_, i) => {
      const day = new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10);
      const rows = paid.filter((o) => o.paid_at && o.paid_at.slice(0, 10) === day);
      return { day, orders: rows.length, revenue: rows.reduce((s, o) => s + o.total, 0) };
    });
    return {
      currency: CONFIG.currency, revenue, paidOrders: paid.length,
      averageOrder: paid.length ? Math.round(revenue / paid.length) : 0,
      byStatus, daily,
      lowStock: db.products.filter((p) => p.active && p.stock <= 5)
        .sort((a, b) => a.stock - b.stock || cmp(a.name, b.name)).map(({ id, name, stock }) => ({ id, name, stock })),
      recent: [...db.orders].sort((a, b) => cmp(b.created_at, a.created_at)).slice(0, 8)
        .map((o) => ({ id: o.id, reference: o.reference, status: o.status, total: o.total, customer_name: o.customer_name, created_at: o.created_at, statusLabel: STATUS_LABELS[o.status] })),
      mail: mailStatus(),
    };
  }

  function listOrders(query) {
    const status = STATUS_LABELS[query.get('status')] ? query.get('status') : '';
    const q = (query.get('q') || '').trim().slice(0, 100).toLowerCase();
    return [...db.orders]
      .filter((o) => !status || o.status === status)
      .filter((o) => !q || [o.reference, o.customer_email, o.customer_name].some((f) => f.toLowerCase().includes(q)))
      .sort((a, b) => cmp(b.created_at, a.created_at)).slice(0, 200)
      .map((o) => ({
        id: o.id, reference: o.reference, status: o.status, total: o.total, currency: o.currency,
        customer_name: o.customer_name, customer_email: o.customer_email, payment_provider: o.payment_provider,
        created_at: o.created_at, paid_at: o.paid_at, statusLabel: STATUS_LABELS[o.status],
      }));
  }

  // ------------------------------------------------------------------ routes

  const loadOrder = (id) => {
    const order = v.isUuid(id) && getOrder(id);
    if (!order) throw new AppError(404, 'Commande introuvable.');
    return order;
  };
  const loadEmail = (id) => {
    const email = db.emails.find((m) => m.id === Number(id));
    if (!email) throw new AppError(404, 'E-mail introuvable.');
    return email;
  };
  const productId = (id) => v.integer(id, 'identifiant', { min: 1 });
  /** Réponse « 201 Created » (les autres routes répondent 200). */
  class Created { constructor(data) { this.data = data; } }
  const created = (data) => new Created(data);
  const requireAdmin = () => { if (!db.admin) throw new AppError(401, 'Veuillez vous connecter.'); };

  const ROUTES = [
    ['GET', /^\/api\/config$/, () => publicConfig()],
    ['GET', /^\/api\/products$/, () => listActive()],
    ['POST', /^\/api\/checkout$/, (m, q, body) => {
      const order = createOrder(body ?? {});
      const payment = latestPayment(order.id);
      db.current = { orderId: order.id, sessionId: payment.provider_ref, cancelled: false };
      return created({ orderId: order.id, reference: order.reference, checkoutUrl: payment.checkout_url });
    }],
    ['GET', /^\/api\/orders\/([^/]+)$/, ([, id]) => {
      let order = loadOrder(decodeURIComponent(id));
      if (order.status === 'pending') order = syncOrder(order.id);
      return publicOrder(order);
    }],
    ['POST', /^\/sandbox\/checkout\/([^/]+)\/pay$/, ([, id], q, body) => sandboxPay(decodeURIComponent(id), body ?? {})],
    ['POST', /^\/sandbox\/checkout\/([^/]+)\/cancel$/, ([, id]) => sandboxCancel(decodeURIComponent(id))],

    ['POST', /^\/admin\/api\/login$/, (m, q, body) => {
      if (body?.password !== ADMIN_PASSWORD) throw new AppError(401, 'Mot de passe incorrect.');
      db.admin = true;
      return { ok: true };
    }],
    ['POST', /^\/admin\/api\/logout$/, () => { db.admin = false; return { ok: true }; }],
    ['GET', /^\/admin\/api\/me$/, () => ({ authenticated: db.admin, shopName: CONFIG.shopName })],
    ['GET', /^\/admin\/api\/stats$/, () => { requireAdmin(); return stats(); }],
    ['GET', /^\/admin\/api\/products$/, () => { requireAdmin(); return listAll(); }],
    ['POST', /^\/admin\/api\/products$/, (m, q, body) => {
      requireAdmin();
      const p = validateProduct(body);
      assertSlugFree(p.slug, null);
      db.seq.product += 1;
      const now = nowIso();
      const product = { id: db.seq.product, ...p, created_at: now, updated_at: now };
      db.products.push(product);
      return created(copy(product));
    }],
    ['PUT', /^\/admin\/api\/products\/([^/]+)$/, ([, id], q, body) => {
      requireAdmin();
      const existing = getProduct(productId(id));
      if (!existing) throw new AppError(404, 'Produit introuvable.');
      const p = validateProduct(body, existing);
      assertSlugFree(p.slug, existing.id);
      return copy(touch(existing, p));
    }],
    ['DELETE', /^\/admin\/api\/products\/([^/]+)$/, ([, id]) => {
      requireAdmin();
      const product = getProduct(productId(id));
      if (!product) throw new AppError(404, 'Produit introuvable.');
      if (db.items.some((i) => i.product_id === product.id)) {
        touch(product, { active: 0 });
        return { archived: true };
      }
      db.products = db.products.filter((p) => p !== product);
      return { deleted: true };
    }],
    ['GET', /^\/admin\/api\/orders$/, (m, q) => { requireAdmin(); return listOrders(q); }],
    ['GET', /^\/admin\/api\/orders\/([^/]+)$/, ([, id]) => { requireAdmin(); return orderDetail(loadOrder(id)); }],
    ['POST', /^\/admin\/api\/orders\/([^/]+)\/ship$/, ([, id]) => { requireAdmin(); return orderDetail(markShipped(loadOrder(id).id)); }],
    ['POST', /^\/admin\/api\/orders\/([^/]+)\/refund$/, ([, id], q, body) => {
      requireAdmin();
      return orderDetail(refundOrder(loadOrder(id).id, { manual: body?.manual === true }));
    }],
    ['POST', /^\/admin\/api\/orders\/([^/]+)\/sync$/, ([, id]) => { requireAdmin(); return orderDetail(syncOrder(loadOrder(id).id)); }],
    ['POST', /^\/admin\/api\/emails\/([^/]+)\/resend$/, ([, id]) => {
      requireAdmin();
      const email = loadEmail(id);
      const now = nowIso();
      Object.assign(email, { status: 'sent', attempts: 1, last_error: '', next_attempt_at: now, sent_at: now });
      emit('demo:mail', { id: email.id, kind: email.kind, recipient: email.recipient, subject: email.subject });
      return withLabel(email);
    }],
    ['POST', /^\/admin\/api\/emails\/test$/, (m, q, body) => {
      requireAdmin();
      const to = v.email(body?.to);
      const { subject } = renderEmail({ kind: 'test' });
      db.seq.email += 1;
      const now = nowIso();
      db.emails.push({
        id: db.seq.email, order_id: null, kind: 'test', recipient: to.toLowerCase(), reply_to: '', subject,
        status: 'sent', attempts: 1, last_error: '', created_at: now, next_attempt_at: now, sent_at: now,
      });
      emit('demo:mail', { id: db.seq.email, kind: 'test', recipient: to, subject });
      return { ok: true, to, messageId: `demo:${db.seq.email}`, transport: MAIL.label };
    }],
  ];

  async function handle(method, url, body) {
    const { pathname, searchParams } = new URL(url, 'https://demo.invalid');
    for (const [verb, pattern, fn] of ROUTES) {
      const match = verb === method && pathname.match(pattern);
      if (match) {
        const out = fn(match, searchParams, body);
        return out instanceof Created ? [201, out.data] : [200, out];
      }
    }
    throw new AppError(404, 'Route inconnue.');
  }

  const SIMULATED = /^\/(api|admin\/api|sandbox)\//;
  const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
  const nativeFetch = window.fetch.bind(window);

  /** Les pages appellent fetch('/api/…') comme en production : la réponse vient d'ici. */
  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!SIMULATED.test(url)) return nativeFetch(input, init);
    await ready;
    const method = String(init.method || 'GET').toUpperCase();
    let body;
    try { body = init.body ? JSON.parse(init.body) : undefined; } catch { body = undefined; }
    let status;
    let data;
    try {
      [status, data] = await handle(method, url, body);
    } catch (err) {
      if (err instanceof AppError) {
        status = err.status;
        data = { error: err.message, details: err.details };
      } else {
        console.error(err);
        status = 500;
        data = { error: 'Erreur inattendue dans la démo.' };
      }
    }
    // Petit délai réaliste (un vrai serveur répond en quelques centaines de millisecondes).
    await wait(/\/pay$/.test(url) ? 650 : 140);
    return new Response(JSON.stringify(data ?? null), { status, headers: { 'Content-Type': 'application/json' } });
  };

  // ------------------------------------------------------------------ historique de démonstration

  // Clients fictifs : de quoi remplir le tableau de bord (14 derniers jours).
  const CUSTOMERS = [
    ['Aminata Coulibaly', 'Cocody, rue des Jardins, villa 12', 'Abidjan', 'CI', '+225 07 48 12 33 90'],
    ['Kouadio N’Guessan', 'Quartier Commerce, rue 14', 'Bouaké', 'CI', '+225 05 66 21 08 47'],
    ['Fatou Ndiaye', 'Sacré-Cœur 3, villa 8812', 'Dakar', 'SN', '+221 77 512 44 10'],
    ['Mariam Sanogo', 'Marcory Zone 4, rue du Canal', 'Abidjan', 'CI', '+225 01 23 98 76 54'],
    ['Serge Aké', 'Quartier Habitat, lot 245', 'Yamoussoukro', 'CI', '+225 07 77 01 45 62'],
    ['Koffi Mensah', 'Bè Kpota, rue 127', 'Lomé', 'TG', '+228 90 45 12 78'],
    ['Adjoua Bamba', 'Yopougon Selmer, îlot 9', 'Abidjan', 'CI', '+225 05 44 87 20 11'],
    ['Moussa Diallo', 'Hamdallaye ACI 2000, rue 340', 'Bamako', 'ML', '+223 76 33 41 08'],
    ['Estelle Gnahoré', 'Quartier Bardot, rue 3', 'San-Pédro', 'CI', '+225 07 09 55 31 24'],
    ['Rokia Kanté', 'Ouaga 2000, secteur 15', 'Ouagadougou', 'BF', '+226 70 18 26 93'],
    ['Jean-Marc Kipré', 'Plateau, avenue Chardy, immeuble Alpha', 'Abidjan', 'CI', '+225 01 70 64 38 20'],
    ['Salimata Koné', 'Quartier Résidentiel, villa 31', 'Korhogo', 'CI', '+225 07 85 47 12 03'],
  ];
  const METHODS = {
    orange: (phone) => `Orange Money •••• ${phone.replace(/\D/g, '').slice(-2)}`,
    wave: (phone) => `Wave •••• ${phone.replace(/\D/g, '').slice(-2)}`,
    mtn: (phone) => `MTN MoMo •••• ${phone.replace(/\D/g, '').slice(-2)}`,
    moov: (phone) => `Moov Money •••• ${phone.replace(/\D/g, '').slice(-2)}`,
    visa: () => 'Visa •••• 4242',
    mastercard: () => 'Mastercard •••• 4444',
  };
  // [jours avant aujourd'hui, heure, client, articles (slug × quantité), statut final, moyen de paiement]
  const HISTORY = [
    [13, 10, 0, { 'mug-aube': 2, 'bougie-figue-cedre': 1 }, 'shipped', 'orange'],
    [12, 15, 1, { 'casque-audio': 1 }, 'shipped', 'visa'],
    [11, 19, 2, { 'carnet-a5': 3 }, 'shipped', 'wave'],
    [10, 11, 3, { 'montre-minimaliste': 1 }, 'refunded', 'mtn'],
    [9, 9, 4, { 'sac-cabas-toile': 1, 'carnet-a5': 1 }, 'shipped', 'moov'],
    [9, 17, 5, { 'stylo-plume-laiton': 1 }, 'shipped', 'mastercard'],
    [7, 13, 6, { 'bougie-figue-cedre': 2 }, 'expired', null],
    [6, 20, 7, { 'enceinte-portable': 1 }, 'shipped', 'orange'],
    [5, 12, 8, { 'mug-aube': 1, 'carnet-a5': 1 }, 'shipped', 'wave'],
    [4, 16, 9, { 'casque-audio': 1, 'bougie-figue-cedre': 1 }, 'shipped', 'visa'],
    [3, 10, 10, { 'stylo-plume-laiton': 1, 'carnet-a5': 2 }, 'shipped', 'mtn'],
    [2, 18, 11, { 'sac-cabas-toile': 2 }, 'paid', 'orange'],
    [1, 9, 0, { 'bougie-figue-cedre': 1, 'mug-aube': 1 }, 'paid', 'wave'],
    [1, 14, 1, { 'montre-minimaliste': 1, 'sac-cabas-toile': 1 }, 'paid', 'visa'],
    [0, null, 2, { 'carnet-a5': 1 }, 'paid', 'wave'],
  ];

  const emailOf = (name) => `${name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z]+/g, '.').replace(/^\.|\.$/g, '')}@example.com`;

  function seedHistory() {
    const now = Date.now();
    const bySlug = Object.fromEntries(db.products.map((p) => [p.slug, p]));
    for (const [daysAgo, hour, who, basket, finalStatus, method] of HISTORY) {
      const [name, address, city, country, phone] = CUSTOMERS[who];
      let created = new Date(now - daysAgo * 86_400_000);
      if (hour === null) created = new Date(now - 2 * 3_600_000);
      else created.setHours(hour, 7 + ((daysAgo * 13) % 47), 0, 0);
      if (created.getTime() > now - 3_600_000) created = new Date(now - 3_600_000);
      const order = createOrder({
        provider: PROVIDER.name,
        items: Object.entries(basket).map(([slug, quantity]) => ({ productId: bySlug[slug].id, quantity })),
        customer: { name, email: emailOf(name), phone, address, city, country },
      }, created);
      const payment = latestPayment(order.id);
      const session = sessionOf(payment);
      const at = (minutes) => new Date(created.getTime() + minutes * 60_000).toISOString();
      if (finalStatus === 'expired') {
        touch(session, { status: 'expired' });
        Object.assign(payment, { status: 'expired', updated_at: at(30) });
        Object.assign(order, { status: 'expired', stock_released: 1, updated_at: at(30) });
        continue;
      }
      Object.assign(session, { status: 'succeeded', method_details: METHODS[method](phone), attempts: 1 });
      webhook(session, 'succeeded', at(3));
      if (finalStatus === 'shipped') markShipped(order.id, at(26 * 60));
      if (finalStatus === 'refunded') {
        touch(session, { status: 'refunded' });
        applyUpdate(payment, 'refunded', '', at(28 * 60));
        order.note = 'Remboursement effectué via sandbox. (Client : article offert en double, commande annulée à sa demande.)';
      }
    }
    // Une commande en cours de paiement, pour montrer le statut « en attente ».
    const [name, address, city, country, phone] = CUSTOMERS[7];
    createOrder({
      provider: PROVIDER.name,
      items: [{ productId: bySlug['mug-aube'].id, quantity: 1 }],
      customer: { name, email: emailOf(name), phone, address, city, country },
    }, new Date(now - 4 * 60_000));
  }

  function seed() {
    const now = nowIso();
    db = {
      version: DB_VERSION,
      seq: { product: Math.max(...PRODUCTS.map((p) => p.id)), item: 0, email: 0, event: 0 },
      products: PRODUCTS.map((p) => ({ ...p, active: 1, created_at: now, updated_at: now })),
      orders: [], items: [], payments: [], sessions: [], events: [], emails: [],
      admin: true,
      current: null,
    };
    seeding = true;
    try { seedHistory(); } finally { seeding = false; }
  }

  // ------------------------------------------------------------------ démarrage

  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });
  let started = false;
  let hotData = {};

  function start(data = {}) {
    if (started) return;
    started = true;
    hotData = data || {};
    if (hotData.db?.version === DB_VERSION) {
      db = hotData.db;
      store = hotData.store || {};
    } else {
      seed();
    }
    window.claude?.hot?.snapshot?.(() => ({ db, store, form: api.readForm?.() ?? null }));
    setInterval(expireOverdue, 30_000);
    resolveReady();
  }

  const hot = window.claude?.hot;
  if (hot?.ready) {
    hot.ready(start);
    setTimeout(() => start({}), 2500); // filet de sécurité si l'hôte ne rappelle pas
  } else {
    start(hot?.data ?? {});
  }

  const api = {
    ready,
    config: CONFIG,
    get hotData() { return hotData; },
    storage: {
      getItem: (key) => (Object.hasOwn(store, key) ? store[key] : null),
      setItem: (key, value) => { store[key] = String(value); },
      removeItem: (key) => { delete store[key]; },
    },
    page: () => page,
    setPage: (name) => { page = name; },
    current: () => (db?.current ? { ...db.current } : null),
    /** Ouvre le suivi d'une commande existante (lien « Suivre ma commande » d'un e-mail). */
    followOrder(id) {
      const payment = latestPayment(id);
      db.current = { orderId: id, sessionId: payment?.provider_ref ?? null, cancelled: false };
    },
    session(id) {
      const s = db.sessions.find((x) => x.id === id);
      if (!s) return null;
      const expired = s.status === 'open' && Date.parse(s.expires_at) <= Date.now();
      return { ...copy(s), status: expired ? 'expired' : s.status, operators: gateway.OPERATORS };
    },
    emails: () => [...db.emails].sort((a, b) => b.id - a.id).map((m) => {
      const order = m.order_id && getOrder(m.order_id);
      return { ...withLabel(m), reply_to: m.reply_to, reference: order?.reference ?? '' };
    }),
    emailContent(id) {
      const m = db.emails.find((x) => x.id === id);
      if (!m) return null;
      const { subject, html } = renderEmail(m);
      return {
        ...withLabel(m), subject, html, reply_to: m.reply_to,
        from: `${CONFIG.shopName} <${MAIL.from}>`,
      };
    },
    reset() {
      seed();
      store = {};
    },
  };
  return api;
})();
