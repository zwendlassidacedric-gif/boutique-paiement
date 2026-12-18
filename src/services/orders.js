'use strict';
const crypto = require('node:crypto');
const { transaction } = require('../db');
const { AppError, nowIso } = require('../util');
const v = require('../validation');

const STATUS_LABELS = {
  pending: 'En attente de paiement',
  paid: 'Payée',
  failed: 'Paiement refusé',
  cancelled: 'Annulée',
  expired: 'Expirée',
  shipped: 'Expédiée',
  refunded: 'Remboursée',
};
const CLOSED_UNPAID = new Set(['failed', 'cancelled', 'expired']);
const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function createOrders(ctx) {
  const { db, config } = ctx;
  // Les e-mails sont mis en file dans la même transaction que le changement d'état (voir mail/mailer.js).
  const notify = (event, id) => ctx.mailer?.events[event](id);
  const plain = (row) => (row ? { ...row } : null);
  const get = (id) => plain(db.prepare('SELECT * FROM orders WHERE id = ?').get(String(id)));
  const getItems = (id) => db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(id).map(plain);

  function newReference() {
    for (let i = 0; i < 10; i += 1) {
      let ref = 'CMD-';
      for (let j = 0; j < 6; j += 1) ref += REF_ALPHABET[crypto.randomInt(REF_ALPHABET.length)];
      if (!db.prepare('SELECT 1 FROM orders WHERE reference = ?').get(ref)) return ref;
    }
    throw new Error('Impossible de générer une référence de commande unique.');
  }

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
      country: v.countryCode(c.country || config.defaultCountry),
    };
  }

  const shippingFor = (subtotal) =>
    config.freeShippingFrom > 0 && subtotal >= config.freeShippingFrom ? 0 : config.shippingFee;

  /**
   * Crée une commande « en attente » et RÉSERVE le stock, de façon atomique.
   * Les prix viennent exclusivement de la base : le client n'envoie que des identifiants et des quantités.
   */
  function createOrder({ items, customer, provider }) {
    const lines = normalizeItems(items);
    const buyer = normalizeCustomer(customer);
    return transaction(db, () => {
      const priced = lines.map(({ productId, quantity }) => {
        const p = db.prepare('SELECT id, name, price, stock FROM products WHERE id = ? AND active = 1').get(productId);
        if (!p) throw new AppError(409, 'Un article de votre panier n’est plus disponible.', { productId });
        if (p.stock < quantity) {
          throw new AppError(409, p.stock === 0
            ? `« ${p.name} » est en rupture de stock.`
            : `Stock insuffisant pour « ${p.name} » : ${p.stock} disponible(s).`, { productId, available: p.stock });
        }
        db.prepare('UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ?').run(quantity, nowIso(), p.id);
        return { productId: p.id, name: p.name, unitPrice: p.price, quantity, lineTotal: p.price * quantity };
      });
      const subtotal = priced.reduce((sum, l) => sum + l.lineTotal, 0);
      const shipping = shippingFor(subtotal);
      const id = crypto.randomUUID();
      const now = new Date();
      db.prepare(
        `INSERT INTO orders (id, reference, status, currency, subtotal, shipping, total, customer_name, customer_email,
           customer_phone, address_line, city, postal_code, country, payment_provider, created_at, updated_at, expires_at)
         VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id, newReference(), config.currency, subtotal, shipping, subtotal + shipping,
        buyer.name, buyer.email, buyer.phone, buyer.address, buyer.city, buyer.postalCode, buyer.country,
        provider, now.toISOString(), now.toISOString(),
        new Date(now.getTime() + config.orderTtlMinutes * 60_000).toISOString()
      );
      const insertItem = db.prepare(
        'INSERT INTO order_items (order_id, product_id, name, unit_price, quantity, line_total) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (const l of priced) insertItem.run(id, l.productId, l.name, l.unitPrice, l.quantity, l.lineTotal);
      return get(id);
    });
  }

  function releaseStock(order) {
    if (order.stock_released) return;
    for (const item of getItems(order.id)) {
      if (item.product_id) db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(item.quantity, item.product_id);
    }
    db.prepare('UPDATE orders SET stock_released = 1 WHERE id = ?').run(order.id);
  }

  /** Reprend le stock après un paiement arrivé en retard. Renvoie les manques éventuels. */
  function reclaimStock(order) {
    if (!order.stock_released) return [];
    const shortages = [];
    for (const item of getItems(order.id)) {
      if (!item.product_id) continue;
      const product = db.prepare('SELECT stock FROM products WHERE id = ?').get(item.product_id);
      const taken = Math.min(product?.stock ?? 0, item.quantity);
      db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?').run(taken, item.product_id);
      if (taken < item.quantity) shortages.push(`${item.name} (manque ${item.quantity - taken})`);
    }
    db.prepare('UPDATE orders SET stock_released = 0 WHERE id = ?').run(order.id);
    return shortages;
  }

  function addNote(id, message) {
    const stamp = new Date().toLocaleString('fr-FR', { timeZone: 'UTC' });
    db.prepare("UPDATE orders SET note = trim(note || char(10) || ?, char(10)), updated_at = ? WHERE id = ?")
      .run(`[${stamp} UTC] ${message}`, nowIso(), id);
  }

  function setStatus(id, status, extra = '') {
    db.prepare(`UPDATE orders SET status = ?, updated_at = ?${extra} WHERE id = ?`).run(status, nowIso(), id);
  }

  return {
    STATUS_LABELS,
    get,
    getItems,
    addNote,

    markPaid(id) {
      return transaction(db, () => {
        const order = get(id);
        if (!order || ['paid', 'shipped', 'refunded'].includes(order.status)) return order;
        if (CLOSED_UNPAID.has(order.status)) {
          const shortages = reclaimStock(order);
          addNote(id, `Paiement reçu alors que la commande était « ${STATUS_LABELS[order.status]} ».`
            + (shortages.length ? ` Stock insuffisant à vérifier : ${shortages.join(', ')}.` : ' Stock à nouveau réservé.'));
        }
        db.prepare('UPDATE orders SET status = ?, paid_at = ?, updated_at = ? WHERE id = ?').run('paid', nowIso(), nowIso(), id);
        notify('orderPaid', id);
        return get(id);
      });
    },

    /** Clôture une commande non payée (failed | cancelled | expired) et restitue le stock. */
    close(id, status) {
      if (!CLOSED_UNPAID.has(status)) throw new Error(`Statut de clôture invalide : ${status}`);
      return transaction(db, () => {
        const order = get(id);
        if (!order || order.status !== 'pending') return order;
        releaseStock(order);
        setStatus(id, status);
        return get(id);
      });
    },

    markShipped(id) {
      return transaction(db, () => {
        const order = get(id);
        if (!order) throw new AppError(404, 'Commande introuvable.');
        if (order.status !== 'paid') throw new AppError(409, 'Seule une commande payée peut être expédiée.');
        setStatus(id, 'shipped');
        notify('orderShipped', id);
        return get(id);
      });
    },

    markRefunded(id) {
      return transaction(db, () => {
        const order = get(id);
        if (!order || order.status === 'refunded') return order;
        const wasPaid = ['paid', 'shipped'].includes(order.status);
        setStatus(id, 'refunded');
        if (wasPaid) notify('orderRefunded', id);
        return get(id);
      });
    },

    listOverdue(now = nowIso()) {
      return db.prepare("SELECT id FROM orders WHERE status = 'pending' AND expires_at <= ? ORDER BY expires_at").all(now).map((r) => r.id);
    },

    createOrder,
  };
}

module.exports = { createOrders, STATUS_LABELS };
