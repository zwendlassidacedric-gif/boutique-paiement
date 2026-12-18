'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { currencyDecimals } = require('./money');

const NOW = "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))";

const MIGRATIONS = [
  // v1 — schéma initial
  `
  CREATE TABLE products (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    slug         TEXT NOT NULL UNIQUE,
    name         TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    category     TEXT NOT NULL DEFAULT '',
    price        INTEGER NOT NULL CHECK (price >= 0),
    image_url    TEXT NOT NULL DEFAULT '',
    stock        INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
    active       INTEGER NOT NULL DEFAULT 1,
    created_at   TEXT NOT NULL DEFAULT ${NOW},
    updated_at   TEXT NOT NULL DEFAULT ${NOW}
  );

  CREATE TABLE orders (
    id               TEXT PRIMARY KEY,            -- UUID public, non devinable
    reference        TEXT NOT NULL UNIQUE,        -- référence lisible : CMD-XXXXXX
    status           TEXT NOT NULL CHECK (status IN ('pending','paid','failed','cancelled','expired','shipped','refunded')),
    currency         TEXT NOT NULL,
    subtotal         INTEGER NOT NULL,
    shipping         INTEGER NOT NULL,
    total            INTEGER NOT NULL,
    customer_name    TEXT NOT NULL,
    customer_email   TEXT NOT NULL,
    customer_phone   TEXT NOT NULL,
    address_line     TEXT NOT NULL,
    city             TEXT NOT NULL,
    postal_code      TEXT NOT NULL DEFAULT '',
    country          TEXT NOT NULL,
    payment_provider TEXT NOT NULL,
    stock_released   INTEGER NOT NULL DEFAULT 0,  -- 1 = le stock réservé a été restitué
    note             TEXT NOT NULL DEFAULT '',
    created_at       TEXT NOT NULL DEFAULT ${NOW},
    updated_at       TEXT NOT NULL DEFAULT ${NOW},
    expires_at       TEXT NOT NULL,
    paid_at          TEXT
  );
  CREATE INDEX idx_orders_status ON orders(status, expires_at);

  CREATE TABLE order_items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id    TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_id  INTEGER REFERENCES products(id) ON DELETE SET NULL,
    name        TEXT NOT NULL,
    unit_price  INTEGER NOT NULL,
    quantity    INTEGER NOT NULL CHECK (quantity > 0),
    line_total  INTEGER NOT NULL
  );
  CREATE INDEX idx_order_items_order ON order_items(order_id);

  CREATE TABLE payments (
    id                  TEXT PRIMARY KEY,
    order_id            TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    provider            TEXT NOT NULL,
    provider_ref        TEXT,                -- identifiant de session chez le prestataire
    provider_payment_id TEXT,                -- ex. PaymentIntent Stripe (utile aux remboursements)
    status              TEXT NOT NULL CHECK (status IN ('created','pending','succeeded','failed','cancelled','expired','refunded')),
    amount              INTEGER NOT NULL,
    currency            TEXT NOT NULL,
    checkout_url        TEXT,
    method_details      TEXT NOT NULL DEFAULT '',
    failure_reason      TEXT NOT NULL DEFAULT '',
    created_at          TEXT NOT NULL DEFAULT ${NOW},
    updated_at          TEXT NOT NULL DEFAULT ${NOW},
    last_synced_at      TEXT,
    UNIQUE (provider, provider_ref)
  );
  CREATE INDEX idx_payments_order ON payments(order_id);

  -- Journal des webhooks reçus : la contrainte UNIQUE garantit l'idempotence.
  CREATE TABLE payment_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    provider     TEXT NOT NULL,
    event_id     TEXT NOT NULL,
    type         TEXT NOT NULL,
    provider_ref TEXT,
    payment_id   TEXT,
    outcome      TEXT NOT NULL DEFAULT '',
    payload      TEXT NOT NULL DEFAULT '',
    received_at  TEXT NOT NULL DEFAULT ${NOW},
    UNIQUE (provider, event_id)
  );
  CREATE INDEX idx_payment_events_payment ON payment_events(payment_id);

  -- Sessions de la passerelle de test intégrée (simule un prestataire externe).
  CREATE TABLE sandbox_sessions (
    id             TEXT PRIMARY KEY,
    merchant_ref   TEXT NOT NULL,
    merchant_name  TEXT NOT NULL,
    description    TEXT NOT NULL,
    amount         INTEGER NOT NULL,
    currency       TEXT NOT NULL,
    customer_email TEXT NOT NULL DEFAULT '',
    success_url    TEXT NOT NULL,
    cancel_url     TEXT NOT NULL,
    notify_url     TEXT NOT NULL,
    status         TEXT NOT NULL CHECK (status IN ('open','succeeded','cancelled','expired','refunded')),
    attempts       INTEGER NOT NULL DEFAULT 0,
    method_details TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL DEFAULT ${NOW},
    updated_at     TEXT NOT NULL DEFAULT ${NOW},
    expires_at     TEXT NOT NULL
  );
  `,
  // v2 — réglages de la boutique + file d'envoi des e-mails (« outbox » transactionnelle)
  `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE emails (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id            TEXT REFERENCES orders(id) ON DELETE CASCADE,
    kind                TEXT NOT NULL,          -- order_confirmation, order_shipped, order_refunded, merchant_new_order
    recipient           TEXT NOT NULL,
    reply_to            TEXT NOT NULL DEFAULT '',
    subject             TEXT NOT NULL,
    html                TEXT NOT NULL,
    text                TEXT NOT NULL,
    status              TEXT NOT NULL CHECK (status IN ('pending','sending','sent','failed','skipped')),
    attempts            INTEGER NOT NULL DEFAULT 0,
    last_error          TEXT NOT NULL DEFAULT '',
    provider_message_id TEXT,
    created_at          TEXT NOT NULL DEFAULT ${NOW},
    next_attempt_at     TEXT NOT NULL DEFAULT ${NOW},
    sent_at             TEXT,
    UNIQUE (order_id, kind, recipient)        -- un même e-mail n'est jamais mis en file deux fois
  );
  CREATE INDEX idx_emails_queue ON emails(status, next_attempt_at);
  `,
];

function migrate(db) {
  const { user_version: current } = db.prepare('PRAGMA user_version').get();
  for (let v = current; v < MIGRATIONS.length; v += 1) {
    transaction(db, () => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

const depth = new WeakMap();

/**
 * Exécute fn dans une transaction SQLite (BEGIN IMMEDIATE). Les appels imbriqués
 * rejoignent la transaction englobante. fn doit être synchrone : aucun « await »
 * à l'intérieur, sinon l'atomicité ne serait plus garantie.
 */
function transaction(db, fn) {
  const level = depth.get(db) || 0;
  if (level > 0) {
    depth.set(db, level + 1);
    try { return fn(); } finally { depth.set(db, level); }
  }
  db.exec('BEGIN IMMEDIATE');
  depth.set(db, 1);
  try {
    const result = fn();
    if (result && typeof result.then === 'function') throw new Error('transaction() : la fonction doit être synchrone.');
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    depth.set(db, 0);
  }
}

function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

// Prix de démonstration en euros ; convertis (et arrondis) pour les devises sans décimales.
const DEMO_PRODUCTS = [
  ['mug-aube', 'Mug en céramique « Aube »', 'Maison', 14.9, 24,
    'Grès émaillé à la main, 35 cl. Chaque pièce est unique : légères variations de teinte. Passe au lave-vaisselle.'],
  ['bougie-figue-cedre', 'Bougie parfumée Figue & Cèdre', 'Maison', 24, 18,
    'Cire végétale de colza, mèche en coton, 45 heures de combustion. Notes de figue verte et de bois de cèdre.'],
  ['carnet-a5', 'Carnet ligné A5', 'Papeterie', 12.5, 40,
    '192 pages de papier 90 g/m² ivoire, reliure cousue qui s’ouvre à plat, élastique et marque-page.'],
  ['stylo-plume-laiton', 'Stylo plume en laiton', 'Papeterie', 39, 9,
    'Corps en laiton massif qui se patine avec le temps, plume acier taille M, livré avec 6 cartouches.'],
  ['sac-cabas-toile', 'Sac cabas en toile', 'Accessoires', 29.9, 15,
    'Toile de coton bio épaisse, anses renforcées, poche intérieure zippée. 42 × 38 × 12 cm.'],
  ['montre-minimaliste', 'Montre minimaliste', 'Accessoires', 89, 4,
    'Boîtier acier 38 mm, verre saphir, bracelet cuir tanné végétal interchangeable. Étanche 5 ATM.'],
  ['casque-audio', 'Casque audio sans fil', 'Audio', 129, 7,
    'Réduction de bruit active, 40 h d’autonomie, charge rapide USB-C, coussinets à mémoire de forme.'],
  ['enceinte-portable', 'Enceinte portable', 'Audio', 59, 0,
    'Son 360°, étanche IP67, 15 h d’autonomie. Se couple à une seconde enceinte pour la stéréo.'],
];

const getSetting = (db, key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
const setSetting = (db, key, value) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, String(value));

/**
 * Les prix sont stockés en unités mineures de la devise : changer SHOP_CURRENCY sur une base
 * existante fausserait tous les montants (1 490 centimes deviendraient 1 490 F CFA).
 * On mémorise donc la devise de la base et on refuse de démarrer en cas de changement.
 */
function lockShopCurrency(db, currency) {
  let stored = getSetting(db, 'currency');
  if (!stored) {
    // Base créée avant ce réglage : on se fie aux commandes existantes, sinon on adopte la devise configurée.
    stored = db.prepare('SELECT currency FROM orders ORDER BY created_at DESC LIMIT 1').get()?.currency ?? currency;
    setSetting(db, 'currency', stored);
  }
  if (stored !== currency) {
    throw new Error(`La base de données est en ${stored} mais SHOP_CURRENCY vaut ${currency}. `
      + 'Les prix enregistrés seraient faux : repartez d’une base vide (supprimez le fichier de DATABASE_PATH) '
      + `ou remettez SHOP_CURRENCY=${stored}.`);
  }
}

function seedDemoProducts(db, currency) {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM products').get();
  if (n > 0) return 0;
  const insert = db.prepare(
    'INSERT INTO products (slug, name, category, price, stock, description, image_url) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const zeroDecimal = currencyDecimals(currency) === 0;
  transaction(db, () => {
    for (const [slug, name, category, eur, stock, description] of DEMO_PRODUCTS) {
      // 1 € = 655,957 FCFA (parité fixe) ; arrondi à la centaine pour des prix « ronds ».
      const price = zeroDecimal ? Math.round((eur * 655.957) / 100) * 100 : Math.round(eur * 100);
      insert.run(slug, name, category, price, stock, description, `/img/products/${slug}.svg`);
    }
  });
  return DEMO_PRODUCTS.length;
}

module.exports = { openDatabase, transaction, seedDemoProducts, lockShopCurrency, getSetting, setSetting };
