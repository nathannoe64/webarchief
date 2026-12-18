// Opslaglaag: SQLite (ingebouwd in Node) met full-text zoeken via FTS5.
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const SNAP_DIR = path.join(DATA_DIR, 'snapshots');
fs.mkdirSync(SNAP_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'archief.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS snapshots (
    id          TEXT PRIMARY KEY,
    url         TEXT NOT NULL,
    final_url   TEXT,
    title       TEXT,
    status      TEXT NOT NULL DEFAULT 'pending',   -- pending | done | failed
    error       TEXT,
    http_status INTEGER,
    bytes       INTEGER DEFAULT 0,
    assets      INTEGER DEFAULT 0,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_snap_url ON snapshots(url, created_at);
  CREATE INDEX IF NOT EXISTS idx_snap_created ON snapshots(created_at);
  CREATE VIRTUAL TABLE IF NOT EXISTS snap_fts USING fts5(
    id UNINDEXED, url, title, body, tokenize = 'unicode61 remove_diacritics 2'
  );
`);
// Snapshots die bij een herstart nog bezig waren, kunnen nooit meer afwerken.
db.prepare(`UPDATE snapshots SET status='failed', error='Onderbroken door herstart' WHERE status='pending'`).run();

const ALPHABET = '23456789abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';
function newId() {
  for (;;) {
    const bytes = crypto.randomBytes(6);
    let id = '';
    for (const b of bytes) id += ALPHABET[b % ALPHABET.length];
    if (!db.prepare('SELECT 1 FROM snapshots WHERE id=?').get(id)) return id;
  }
}

const snapDir = (id) => path.join(SNAP_DIR, id);

// Adressen waarvan het archiveren met deze foutmelding mislukte.
const failedUrls = (error) => db.prepare("SELECT url FROM snapshots WHERE status = 'failed' AND error = ?").all(error).map((r) => r.url);

module.exports = { failedUrls,
  DATA_DIR,
  snapDir,

  create(url) {
    const id = newId();
    db.prepare('INSERT INTO snapshots (id, url, created_at) VALUES (?, ?, ?)')
      .run(id, url, new Date().toISOString());
    return id;
  },

  finish(id, r) {
    db.prepare(`UPDATE snapshots SET status='done', final_url=?, title=?, http_status=?, bytes=?, assets=? WHERE id=?`)
      .run(r.finalUrl, r.title, r.httpStatus, r.bytes, r.assets, id);
    db.prepare('INSERT INTO snap_fts (id, url, title, body) VALUES (?, ?, ?, ?)')
      .run(id, r.finalUrl, r.title, r.text);
  },

  fail(id, message) {
    db.prepare(`UPDATE snapshots SET status='failed', error=? WHERE id=?`).run(String(message).slice(0, 500), id);
  },

  get: (id) => db.prepare('SELECT * FROM snapshots WHERE id=?').get(id),

  recent: (limit = 30) =>
    db.prepare('SELECT * FROM snapshots ORDER BY created_at DESC LIMIT ?').all(limit),

  versions: (url) =>
    db.prepare('SELECT * FROM snapshots WHERE url=? ORDER BY created_at DESC').all(url),

  versionCount: (url) =>
    db.prepare(`SELECT COUNT(*) AS n FROM snapshots WHERE url=? AND status='done'`).get(url).n,

  latestDone: (url) =>
    db.prepare(`SELECT * FROM snapshots WHERE url=? AND status='done' ORDER BY created_at DESC LIMIT 1`).get(url),

  search(q, limit = 50) {
    // Elk woord als prefix-term, tussen aanhalingstekens zodat leestekens de FTS-syntax niet breken.
    const terms = q.split(/\s+/).filter(Boolean).slice(0, 8)
      .map((t) => '"' + t.replace(/"/g, '""') + '"*');
    if (!terms.length) return [];
    return db.prepare(`
      SELECT s.*, snippet(snap_fts, 3, '[[', ']]', ' … ', 18) AS snippet
      FROM snap_fts JOIN snapshots s ON s.id = snap_fts.id
      WHERE snap_fts MATCH ? ORDER BY rank LIMIT ?`).all(terms.join(' '), limit);
  },

  // Consistente kopie van de database, ook terwijl de server draait (voor de back-up).
  copyDatabase: (file) => { db.prepare('VACUUM INTO ?').run(file); },

  stats: () =>
    db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM snapshots WHERE status='done'`).get(),

  remove(id) {
    db.prepare('DELETE FROM snap_fts WHERE id=?').run(id);
    db.prepare('DELETE FROM snapshots WHERE id=?').run(id);
    fs.rmSync(snapDir(id), { recursive: true, force: true });
  },
};
