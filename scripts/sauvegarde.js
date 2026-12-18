'use strict';
/**
 * Sauvegarde cohérente de la base SQLite (même pendant que la boutique tourne).
 *
 *   npm run sauvegarde                 → copie datée dans le dossier « sauvegardes » à côté de la base
 *   npm run sauvegarde -- /chemin/x.db → copie vers le fichier indiqué
 *
 * Les 14 dernières sauvegardes automatiques sont conservées.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { loadDotEnv, buildConfig } = require('../src/config');

loadDotEnv();
const { dbPath } = buildConfig();
if (!fs.existsSync(dbPath)) {
  console.error(`Base introuvable : ${dbPath}`);
  process.exit(1);
}

const KEEP = 14;
const dir = path.join(path.dirname(dbPath), 'sauvegardes');
const target = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(dir, `boutique-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.db`);
if (fs.existsSync(target)) {
  console.error(`Le fichier existe déjà : ${target}`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(target), { recursive: true });

const db = new DatabaseSync(dbPath, { readOnly: true });
try {
  db.prepare('VACUUM INTO ?').run(target); // copie cohérente, sans bloquer la boutique
} finally {
  db.close();
}
console.log(`Sauvegarde créée : ${target} (${(fs.statSync(target).size / 1024).toFixed(0)} Ko)`);

if (!process.argv[2]) {
  const old = fs.readdirSync(dir).filter((f) => /^boutique-.*\.db$/.test(f)).sort().slice(0, -KEEP);
  for (const f of old) fs.rmSync(path.join(dir, f));
  if (old.length) console.log(`${old.length} ancienne(s) sauvegarde(s) supprimée(s).`);
}
