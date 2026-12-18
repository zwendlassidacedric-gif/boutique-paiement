'use strict';
const { AppError, nowIso } = require('../util');
const v = require('../validation');
const { requiresMultipleOf5, formatMoney } = require('../money');

const PUBLIC_FIELDS = 'id, slug, name, description, category, price, image_url, stock';

function createCatalog({ db, config }) {
  const plain = (row) => (row ? { ...row } : null);

  function validate(input, existing) {
    const src = { ...(existing || {}), ...(input || {}) };
    const name = v.text(src.name, 'nom', { min: 2, max: 120 });
    const slug = v.slugify(src.slug || name);
    if (!slug) throw new AppError(400, 'Identifiant (slug) invalide.');
    const imageUrl = v.text(src.image_url, 'image', { required: false, max: 500 });
    if (imageUrl && !/^(\/(?!\/)|https:\/\/)/.test(imageUrl)) {
      throw new AppError(400, 'L’image doit être un chemin local (/img/…) ou une URL https://.');
    }
    const price = v.integer(src.price, 'prix', { min: 0, max: 1_000_000_000 });
    if (requiresMultipleOf5(config.currency) && price % 5 !== 0) {
      // Mobile Money (Orange, MTN, Moov, Wave via CinetPay) : montants multiples de 5 F CFA uniquement.
      throw new AppError(400, `En francs CFA, le prix doit être un multiple de 5 (ex. ${formatMoney(Math.round(price / 5) * 5, config.currency, config.locale)}).`);
    }
    return {
      slug,
      name,
      description: v.text(src.description, 'description', { required: false, max: 2000, multiline: true }),
      category: v.text(src.category, 'catégorie', { required: false, max: 60 }),
      price,
      stock: v.integer(src.stock, 'stock', { min: 0, max: 1_000_000 }),
      image_url: imageUrl,
      active: src.active === undefined ? 1 : (src.active === true || src.active === 1 || src.active === '1' ? 1 : 0),
    };
  }

  function rethrowUnique(err) {
    if (/UNIQUE constraint failed: products\.slug/.test(err.message)) {
      throw new AppError(409, 'Un autre produit utilise déjà cet identifiant (slug).');
    }
    throw err;
  }

  return {
    listActive() {
      return db.prepare(`SELECT ${PUBLIC_FIELDS} FROM products WHERE active = 1 ORDER BY category, name`).all().map(plain);
    },
    getActiveBySlug(slug) {
      return plain(db.prepare(`SELECT ${PUBLIC_FIELDS} FROM products WHERE slug = ? AND active = 1`).get(String(slug)));
    },
    listAll() {
      return db.prepare('SELECT * FROM products ORDER BY active DESC, category, name').all().map(plain);
    },
    get(id) {
      return plain(db.prepare('SELECT * FROM products WHERE id = ?').get(id));
    },
    create(input) {
      const p = validate(input);
      try {
        const r = db.prepare(
          `INSERT INTO products (slug, name, description, category, price, stock, image_url, active)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(p.slug, p.name, p.description, p.category, p.price, p.stock, p.image_url, p.active);
        return this.get(Number(r.lastInsertRowid));
      } catch (err) { return rethrowUnique(err); }
    },
    update(id, input) {
      const existing = this.get(id);
      if (!existing) throw new AppError(404, 'Produit introuvable.');
      const p = validate(input, existing);
      try {
        db.prepare(
          `UPDATE products SET slug = ?, name = ?, description = ?, category = ?, price = ?, stock = ?,
             image_url = ?, active = ?, updated_at = ? WHERE id = ?`
        ).run(p.slug, p.name, p.description, p.category, p.price, p.stock, p.image_url, p.active, nowIso(), id);
      } catch (err) { rethrowUnique(err); }
      return this.get(id);
    },
    /** Supprime le produit, ou l'archive s'il figure déjà dans des commandes (historique conservé). */
    remove(id) {
      if (!this.get(id)) throw new AppError(404, 'Produit introuvable.');
      const { n } = db.prepare('SELECT COUNT(*) AS n FROM order_items WHERE product_id = ?').get(id);
      if (n > 0) {
        db.prepare('UPDATE products SET active = 0, updated_at = ? WHERE id = ?').run(nowIso(), id);
        return { archived: true };
      }
      db.prepare('DELETE FROM products WHERE id = ?').run(id);
      return { deleted: true };
    },
  };
}

module.exports = { createCatalog };
