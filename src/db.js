const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const TRANSCRIPTS_DIR = path.join(DATA_DIR, 'transcripts');
for (const dir of [DATA_DIR, TRANSCRIPTS_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

const db = new DatabaseSync(path.join(DATA_DIR, 'bot.db'));

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS kv (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tickets (
    channelId TEXT PRIMARY KEY,
    data      TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS history (
    number INTEGER PRIMARY KEY,
    data   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bans (
    userId TEXT PRIMARY KEY,
    data   TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    channelId TEXT NOT NULL,
    messageId TEXT NOT NULL,
    data      TEXT NOT NULL,
    PRIMARY KEY (channelId, messageId)
  );

  CREATE TABLE IF NOT EXISTS events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    kind         TEXT NOT NULL,
    staffId      TEXT,
    ticketNumber INTEGER,
    seconds      INTEGER,
    stars        INTEGER,
    feedback     TEXT,
    byUserId     TEXT,
    at           TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_events_kind_at ON events (kind, at);
`);

// ---------- one-time migration from the old JSON files ----------

function migrateJson() {
  const done = db.prepare('SELECT value FROM kv WHERE key = ?').get('json_migrated');
  if (done) return;

  const readJson = (file) => {
    const p = path.join(DATA_DIR, file);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  };

  const old = readJson('tickets.json');
  if (old) {
    if (old.counter) {
      db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run('counter', String(old.counter));
    }
    for (const [channelId, ticket] of Object.entries(old.tickets || {})) {
      db.prepare('INSERT OR REPLACE INTO tickets (channelId, data) VALUES (?, ?)').run(channelId, JSON.stringify(ticket));
    }
  }

  const oldHistory = readJson('history.json');
  if (oldHistory) {
    for (const [number, entry] of Object.entries(oldHistory)) {
      db.prepare('INSERT OR REPLACE INTO history (number, data) VALUES (?, ?)').run(Number(number), JSON.stringify(entry));
    }
  }

  const oldBans = readJson('bans.json');
  if (oldBans) {
    for (const [userId, entry] of Object.entries(oldBans)) {
      db.prepare('INSERT OR REPLACE INTO bans (userId, data) VALUES (?, ?)').run(userId, JSON.stringify(entry));
    }
  }

  const oldStats = readJson('stats.json');
  if (oldStats && Array.isArray(oldStats.events)) {
    const insert = db.prepare(
      'INSERT INTO events (kind, staffId, ticketNumber, seconds, stars, feedback, byUserId, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    for (const e of oldStats.events) {
      insert.run(
        e.kind,
        e.staffId ?? null,
        e.ticketNumber ?? null,
        e.seconds ?? null,
        e.stars ?? null,
        e.feedback ?? null,
        e.byUserId ?? null,
        e.at ?? new Date().toISOString()
      );
    }
  }

  const messagesDir = path.join(DATA_DIR, 'messages');
  if (fs.existsSync(messagesDir)) {
    for (const file of fs.readdirSync(messagesDir)) {
      if (!file.endsWith('.json')) continue;
      const channelId = file.replace(/\.json$/, '');
      const msgs = readJson(path.join('messages', file));
      if (Array.isArray(msgs)) {
        for (const m of msgs) {
          db.prepare('INSERT OR REPLACE INTO messages (channelId, messageId, data) VALUES (?, ?, ?)').run(
            channelId,
            m.id,
            JSON.stringify(m)
          );
        }
      }
    }
  }

  db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run('json_migrated', new Date().toISOString());

  // keep the old files around as .bak so nothing is lost
  for (const file of ['tickets.json', 'history.json', 'bans.json', 'stats.json']) {
    const p = path.join(DATA_DIR, file);
    if (fs.existsSync(p)) fs.renameSync(p, `${p}.bak`);
  }
  console.log('Migrated existing JSON data into data/bot.db');
}

migrateJson();

module.exports = { db, DATA_DIR, TRANSCRIPTS_DIR };
