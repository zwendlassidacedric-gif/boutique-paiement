'use strict';
/**
 * Construit la démo autonome de la boutique dans demo/dist : une page HTML et ses fichiers,
 * sans serveur. On y retrouve la vraie interface (public/) et des modules de src/ (montants,
 * validation, modèles d'e-mails, règles de la passerelle de test), branchés sur un serveur
 * simulé dans le navigateur (demo/serveur-demo.js).
 *
 *   npm run demo        →  demo/dist/index.html
 *
 * Pour l'ouvrir en local : npx serve demo/dist (ou tout autre petit serveur de fichiers).
 * Les copies de public/ sont adaptées par remplacements exacts : si un fichier source change
 * et qu'un motif n'est plus trouvé, la construction s'arrête avec un message clair.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, buildConfig } = require('../src/config');
const { openDatabase, seedDemoProducts } = require('../src/db');

const OUT = path.join(ROOT, 'demo', 'dist');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const write = (rel, content) => {
  const file = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};

/** Remplacements exacts : chaque motif doit apparaître le nombre de fois attendu. */
function patch(name, source, replacements) {
  let out = source;
  for (const [from, to, expected = 1] of replacements) {
    const count = out.split(from).length - 1;
    if (count !== expected) {
      throw new Error(`${name} : « ${from.slice(0, 70)} » trouvé ${count} fois (attendu : ${expected}).`);
    }
    out = out.split(from).join(to);
  }
  return out;
}

// Les images de la démo sont servies à côté de la page : chemins relatifs.
const relativeImages = (source) => source.split("'/img/placeholder.svg'").join("'img/placeholder.svg'");
const header = (original) => `/* Copie adaptée à la démo par scripts/demo.js — original : ${original}. Ne pas modifier ici. */\n`;

function script(rel, replacements) {
  return header(rel) + patch(rel, relativeImages(read(rel)), replacements);
}

function bodyOf(rel, replacements) {
  const match = read(rel).match(/<body[^>]*>([\s\S]*)<\/body>/);
  if (!match) throw new Error(`${rel} : <body> introuvable.`);
  return patch(rel, match[1].trim(), replacements);
}

// ---------------------------------------------------------------- données de départ (mêmes que le serveur)

function initialData() {
  const config = buildConfig({ NODE_ENV: 'development' });
  const db = openDatabase(':memory:');
  seedDemoProducts(db, config.currency);
  const products = db.prepare('SELECT id, slug, name, description, category, price, stock, image_url FROM products ORDER BY id').all()
    .map((p) => ({ ...p, image_url: String(p.image_url).replace(/^\//, '') }));
  db.close();
  return {
    config: {
      shopName: config.shopName,
      currency: config.currency,
      locale: config.locale,
      timeZone: config.timeZone,
      defaultCountry: config.defaultCountry,
      shippingFee: config.shippingFee,
      freeShippingFrom: config.freeShippingFrom,
      orderTtlMinutes: config.orderTtlMinutes,
      baseUrl: 'https://ma-boutique.example', // adresse fictive, utilisée dans les liens des e-mails
    },
    products,
  };
}

// ---------------------------------------------------------------- modules de src/ réutilisés dans le navigateur

const MODULES = [
  ['crypto-vide', null, {}, 'module.exports = {};'],
  ['util', 'demo/util-navigateur.js', {}],
  ['money', 'src/money.js', {}],
  ['validation', 'src/validation.js', { './util': 'util' }],
  ['templates', 'src/mail/templates.js', { '../util': 'util', '../money': 'money' }],
  // Seules les fonctions de simulation sont utilisées ; la signature HMAC reste côté serveur.
  ['sandbox', 'src/providers/sandbox.js', { 'node:crypto': 'crypto-vide', '../util': 'util' }, 'module.exports.OPERATORS = OPERATORS;'],
];

function modulesFile() {
  const loader = `'use strict';
/* Généré par scripts/demo.js : mini-chargeur CommonJS pour réutiliser dans le navigateur des modules de src/. */
window.DemoModules = (() => {
  const factories = {};
  const cache = {};
  function define(name, aliases, factory) { factories[name] = { aliases, factory }; }
  function load(name) {
    if (cache[name]) return cache[name].exports;
    const def = factories[name];
    if (!def) throw new Error(\`Module inconnu : \${name}\`);
    const module = { exports: {} };
    cache[name] = module;
    def.factory(module, module.exports, (spec) => load(def.aliases[spec] ?? spec));
    return module.exports;
  }
  return { define, require: load };
})();
`;
  const defs = MODULES.map(([name, file, aliases, extra = '']) => {
    const source = file ? read(file) : '';
    return `\n/* ---- ${file || name} ---- */\nDemoModules.define(${JSON.stringify(name)}, ${JSON.stringify(aliases)}, function (module, exports, require) {\n${source}\n${extra}\n});\n`;
  }).join('');
  return `${loader}${defs}\n/* ---- données de départ (src/db.js, src/config.js) ---- */\nwindow.DemoInitial = ${JSON.stringify(initialData(), null, 2)};\n`;
}

// ---------------------------------------------------------------- pages

function indexHtml() {
  const brand = ['<a class="brand" href="/">', '<a class="brand" href="#boutique">'];
  const pages = {
    BOUTIQUE: bodyOf('public/index.html', [brand]),
    PAIEMENT: bodyOf('public/paiement.html', [
      brand,
      ['<a class="back-link" href="/?panier">', '<a class="back-link" href="#panier">'],
      ['<p class="muted">Tous les champs sont obligatoires, sauf mention contraire.</p>',
        '<p class="muted">Tous les champs sont obligatoires, sauf mention contraire.</p>\n      <button type="button" class="btn btn-ghost demo-fill" data-demo-fill>Remplir avec un client de test</button>'],
    ]),
    COMMANDE: bodyOf('public/commande.html', [
      brand,
      ['<a class="cart-button" href="/?panier">', '<a class="cart-button" href="#panier">'],
      ['</main>', '</main>\n  <p class="demo-hint">Démo : les e-mails envoyés au client et au gérant sont dans l’onglet « E-mails », en haut de la page.</p>'],
    ]),
    ADMIN: bodyOf('public/admin/index.html', [
      ['<a class="btn btn-ghost btn-sm" href="/" target="_blank" rel="noopener">Voir la boutique</a>',
        '<a class="btn btn-ghost btn-sm" href="#boutique">Voir la boutique</a>'],
      [' autofocus>', '>'],
      ['<p class="muted" data-shop-name>Boutique</p>',
        '<p class="muted" data-shop-name>Boutique</p>\n      <p class="demo-login-hint">Démo : le mot de passe est <strong>demo</strong>.</p>'],
    ]),
  };
  let html = read('demo/shell.html');
  for (const [key, content] of Object.entries(pages)) html = patch('demo/shell.html', html, [[`<!--${key}-->`, content]]);
  return html;
}

// ---------------------------------------------------------------- scripts de public/, adaptés

const scripts = {
  'js/common.js': script('public/js/common.js', [
    ['localStorage.', 'window.Demo.storage.', 2],
  ]),

  'js/shop.js': script('public/js/shop.js', [
    ['  document.title = `${config.shopName} — Boutique en ligne`;\n', ''],
    ["href: '/paiement'", "href: '#paiement'"],
    ["  if (new URLSearchParams(location.search).has('panier')) openCart();",
      `  if (location.hash === '#panier') openCart();
  // Démo : une seule page HTML. Le panier se ferme quand on change de page, le catalogue se rafraîchit au retour.
  window.addEventListener('demo:open-cart', openCart);
  window.addEventListener('demo:leave-boutique', () => {
    if (dialog.open) dialog.close();
    if (drawer.classList.contains('open')) closeCart();
  });
  window.addEventListener('demo:catalog', async () => {
    try { products = await Shop.api('/api/products'); } catch { return; }
    renderFilters();
    renderGrid();
    if (drawer.classList.contains('open')) renderCart();
  });`],
  ]),

  'js/checkout.js': script('public/js/checkout.js', [
    ['  document.title = `Paiement — ${config.shopName}`;\n', ''],
    ["href: '/' }, 'Retour au catalogue'", "href: '#boutique' }, 'Retour au catalogue'"],
    ["  window.addEventListener('cart:change', renderSummary);",
      `  window.addEventListener('cart:change', renderSummary);
  // Démo : à chaque arrivée sur la page, stock et panier sont relus.
  window.addEventListener('demo:enter-paiement', async () => {
    showError('');
    try { products = await api('/api/products'); } catch { /* on garde la liste connue */ }
    if (renderSummary().adjusted) showError('Votre panier a été mis à jour selon les stocks disponibles.');
  });`],
  ]),

  'js/order.js': script('public/js/order.js', [
    ['(async () => {', 'window.DemoCommande = { run: 0, async mount() {\n  const run = ++window.DemoCommande.run;'],
    ['})();', '} };'],
    ["  const params = new URLSearchParams(location.search);\n  const orderId = params.get('id');\n  const cancelledReturn = params.get('retour') === 'annule';",
      '  const { orderId, cancelled: cancelledReturn } = window.Demo.current() || {};'],
    ['  async function load() {\n', "  async function load() {\n    if (run !== window.DemoCommande.run || window.Demo.page() !== 'commande') return undefined;\n"],
    // Une autre commande peut avoir été affichée juste avant : on repart d'un état « chargement ».
    ["  const root = document.querySelector('[data-order]');",
      "  const root = document.querySelector('[data-order]');\n  root.replaceChildren(el('div', { class: 'skeleton' }));"],
    ['sessionStorage.', 'window.Demo.storage.', 2],
    ["    document.title = `${title} — ${Shop.config?.shopName ?? 'Boutique'}`;\n", ''],
    ["href: '/paiement' }, 'Réessayer le paiement'", "href: '#paiement' }, 'Réessayer le paiement'"],
    ["href: '/' }, 'Continuer mes achats'", "href: '#boutique' }, 'Continuer mes achats'"],
    ["el('a', { class: 'btn', href: '/' }, 'Retour à la boutique')", "el('a', { class: 'btn', href: '#boutique' }, 'Retour à la boutique')"],
  ]),

  'js/passerelle.js': script('public/sandbox/checkout.js', [
    ['(() => {', 'window.DemoPasserelle = { bind() {'],
    ['})();', '} };'],
  ]),

  'js/admin.js': script('public/admin/admin.js', [
    ["  window.addEventListener('hashchange', () => { if (!app.hidden) route(); });",
      '  // Démo : la navigation entre les pages appelle route() quand l’espace gérant est affiché.\n'
      + '  window.DemoAdmin = { route: () => { if (!app.hidden) route(); }, openOrder: (id) => openOrder(id) };'],
    ["    location.hash = '';\n", ''],
    ['if (!confirm(`Rembourser', 'if (!await window.Demo.confirm(`Rembourser'],
    ['if (err.status === 400 && confirm(', 'if (err.status === 400 && await window.Demo.confirm('],
    ['if (!confirm(`Supprimer', 'if (!await window.Demo.confirm(`Supprimer'],
    ["el('a', { class: 'btn btn-ghost btn-xs', href: `/admin/api/emails/${m.id}/preview`, target: '_blank', rel: 'noopener' }, 'Aperçu')",
      "el('button', { type: 'button', class: 'btn btn-ghost btn-xs', onclick: () => window.Demo.previewEmail(m.id) }, 'Aperçu')"],
  ]),
};

// ---------------------------------------------------------------- écriture

fs.rmSync(OUT, { recursive: true, force: true });
write('index.html', indexHtml());
write('css/style.css', read('public/css/style.css'));
write('css/admin.css', read('public/admin/admin.css'));
write('css/sandbox.css', read('public/sandbox/sandbox.css'));
write('css/demo.css', read('demo/demo.css'));
write('js/modules-serveur.js', modulesFile());
write('js/serveur-demo.js', read('demo/serveur-demo.js'));
write('js/interface-demo.js', read('demo/interface-demo.js'));
for (const [rel, content] of Object.entries(scripts)) write(rel, content);
fs.cpSync(path.join(ROOT, 'public', 'img'), path.join(OUT, 'img'), { recursive: true });

const files = fs.readdirSync(OUT, { recursive: true }).filter((f) => fs.statSync(path.join(OUT, f)).isFile());
console.log(`Démo construite : ${path.relative(process.cwd(), OUT) || OUT} (${files.length} fichiers)`);
