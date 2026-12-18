'use strict';
const express = require('express');
const { AppError } = require('../util');
const { isUuid, integer, email: validEmail } = require('../validation');
const { rateLimit, sameOriginJson } = require('../security');

const PAID = "status IN ('paid','shipped')";

function adminRoutes(ctx) {
  const { config, db, catalog, orders, payments, auth, mailer } = ctx;
  const router = express.Router();
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.use(sameOriginJson(config));

  router.post('/login', rateLimit({ windowMs: 15 * 60_000, max: 10 }), (req, res) => {
    if (!auth.checkPassword(req.body?.password)) throw new AppError(401, 'Mot de passe incorrect.');
    auth.login(res);
    res.json({ ok: true });
  });
  router.post('/logout', (req, res) => { auth.logout(res); res.json({ ok: true }); });
  router.get('/me', (req, res) => res.json({ authenticated: auth.isAuthenticated(req), shopName: config.shopName }));

  router.use(auth.requireAdmin);

  // --- Tableau de bord
  router.get('/stats', (req, res) => {
    const totals = db.prepare(`SELECT COUNT(*) AS orders, COALESCE(SUM(total), 0) AS revenue FROM orders WHERE ${PAID}`).get();
    const byStatus = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all().map((r) => [r.status, r.n]));
    const start = new Date(Date.now() - 13 * 86_400_000);
    start.setUTCHours(0, 0, 0, 0);
    const rows = db.prepare(
      `SELECT substr(paid_at, 1, 10) AS day, COUNT(*) AS orders, SUM(total) AS revenue
       FROM orders WHERE ${PAID} AND paid_at >= ? GROUP BY day`
    ).all(start.toISOString());
    const byDay = new Map(rows.map((r) => [r.day, r]));
    const daily = Array.from({ length: 14 }, (_, i) => {
      const day = new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10);
      return { day, orders: byDay.get(day)?.orders ?? 0, revenue: byDay.get(day)?.revenue ?? 0 };
    });
    res.json({
      currency: config.currency,
      revenue: totals.revenue,
      paidOrders: totals.orders,
      averageOrder: totals.orders ? Math.round(totals.revenue / totals.orders) : 0,
      byStatus,
      daily,
      lowStock: db.prepare('SELECT id, name, stock FROM products WHERE active = 1 AND stock <= 5 ORDER BY stock, name').all().map((r) => ({ ...r })),
      recent: db.prepare('SELECT id, reference, status, total, customer_name, created_at FROM orders ORDER BY created_at DESC LIMIT 8').all()
        .map((r) => ({ ...r, statusLabel: orders.STATUS_LABELS[r.status] })),
      mail: mailer.status(),
    });
  });

  // --- Produits
  const productId = (req) => integer(req.params.id, 'identifiant', { min: 1 });
  router.get('/products', (req, res) => res.json(catalog.listAll()));
  router.post('/products', (req, res) => res.status(201).json(catalog.create(req.body)));
  router.put('/products/:id', (req, res) => res.json(catalog.update(productId(req), req.body)));
  router.delete('/products/:id', (req, res) => res.json(catalog.remove(productId(req))));

  // --- Commandes
  const loadOrder = (req) => {
    const order = isUuid(req.params.id) && orders.get(req.params.id);
    if (!order) throw new AppError(404, 'Commande introuvable.');
    return order;
  };
  const orderDetail = (order) => ({
    order: { ...order, statusLabel: orders.STATUS_LABELS[order.status] },
    items: orders.getItems(order.id),
    payments: payments.listForOrder(order.id).map(({ checkout_url, ...p }) => p),
    events: payments.listEventsForOrder(order.id),
    emails: mailer.listForOrder(order.id),
  });

  router.get('/orders', (req, res) => {
    const where = [];
    const args = [];
    if (req.query.status && orders.STATUS_LABELS[req.query.status]) { where.push('status = ?'); args.push(req.query.status); }
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    if (q) {
      where.push('(reference LIKE ? OR customer_email LIKE ? OR customer_name LIKE ?)');
      args.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    const list = db.prepare(
      `SELECT id, reference, status, total, currency, customer_name, customer_email, payment_provider, created_at, paid_at
       FROM orders ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 200`
    ).all(...args).map((r) => ({ ...r, statusLabel: orders.STATUS_LABELS[r.status] }));
    res.json(list);
  });
  router.get('/orders/:id', (req, res) => res.json(orderDetail(loadOrder(req))));
  router.post('/orders/:id/ship', (req, res) => res.json(orderDetail(orders.markShipped(loadOrder(req).id))));
  router.post('/orders/:id/refund', async (req, res) => {
    const order = await payments.refundOrder(loadOrder(req).id, { manual: req.body?.manual === true });
    res.json(orderDetail(order));
  });
  router.post('/orders/:id/sync', async (req, res) => {
    const order = await payments.syncOrder(loadOrder(req).id, { force: true });
    res.json(orderDetail(order));
  });

  // --- E-mails
  const loadEmail = (req) => {
    const email = mailer.get(integer(req.params.id, 'identifiant', { min: 1 }));
    if (!email) throw new AppError(404, 'E-mail introuvable.');
    return email;
  };
  // Aperçu du message tel qu'envoyé. Politique de sécurité dédiée : styles en ligne autorisés, aucun script.
  router.get('/emails/:id/preview', (req, res) => {
    const email = loadEmail(req);
    res.set({
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; frame-ancestors 'self'; base-uri 'self'; form-action 'none'",
      'X-Frame-Options': 'SAMEORIGIN',
    });
    // Les liens de l'aperçu s'ouvrent dans un nouvel onglet plutôt que dans le cadre.
    res.type('html').send(email.html.replace('<head>', '<head>\n<base target="_blank">'));
  });
  router.post('/emails/:id/resend', async (req, res) => {
    res.json(await mailer.resend(loadEmail(req).id));
  });
  router.post('/emails/test', rateLimit({ windowMs: 10 * 60_000, max: 10 }), async (req, res) => {
    const to = validEmail(req.body?.to);
    try {
      const result = await mailer.sendTest(to);
      res.json({ ok: true, to, messageId: result?.messageId || null, transport: mailer.status().label });
    } catch (err) {
      throw new AppError(502, err.message || 'Échec de l’envoi.');
    }
  });

  return router;
}

module.exports = { adminRoutes };
