const { db, TRANSCRIPTS_DIR } = require('./db');

// ---------- ticket counter ----------

function nextTicketNumber() {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get('counter');
  const next = (row ? Number(row.value) : 0) + 1;
  db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run('counter', String(next));
  return next;
}

// ---------- active tickets ----------

function getTicket(channelId) {
  const row = db.prepare('SELECT data FROM tickets WHERE channelId = ?').get(channelId);
  return row ? JSON.parse(row.data) : null;
}

function setTicket(channelId, ticket) {
  db.prepare('INSERT OR REPLACE INTO tickets (channelId, data) VALUES (?, ?)').run(channelId, JSON.stringify(ticket));
}

function deleteTicket(channelId) {
  db.prepare('DELETE FROM tickets WHERE channelId = ?').run(channelId);
}

function allTickets() {
  return db.prepare('SELECT data FROM tickets').all().map((r) => JSON.parse(r.data));
}

/** A user may only have ONE open ticket at a time, regardless of type. */
function findOpenTicketByUser(userId) {
  return allTickets().find((t) => t.openerId === userId && !t.closed) || null;
}

/** Resolve a staff-thread channel id back to its ticket. */
function findTicketByThread(threadId) {
  return allTickets().find((t) => t.threadId === threadId) || null;
}

// ---------- ticket bans ----------

function getBan(userId) {
  const row = db.prepare('SELECT data FROM bans WHERE userId = ?').get(userId);
  return row ? JSON.parse(row.data) : null;
}

function setBan(userId, entry) {
  db.prepare('INSERT OR REPLACE INTO bans (userId, data) VALUES (?, ?)').run(userId, JSON.stringify(entry));
}

function removeBan(userId) {
  const result = db.prepare('DELETE FROM bans WHERE userId = ?').run(userId);
  return result.changes > 0;
}

// ---------- permanent ticket history (survives channel deletion) ----------

function historyUpsert(number, patch) {
  const row = db.prepare('SELECT data FROM history WHERE number = ?').get(number);
  const merged = { ...(row ? JSON.parse(row.data) : {}), ...patch };
  db.prepare('INSERT OR REPLACE INTO history (number, data) VALUES (?, ?)').run(number, JSON.stringify(merged));
}

function historyByUser(userId) {
  return db
    .prepare('SELECT data FROM history')
    .all()
    .map((r) => JSON.parse(r.data))
    .filter((t) => t.openerId === userId)
    .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
}

// ---------- per-ticket message log (used to build transcripts) ----------

function readMessages(channelId) {
  return db
    .prepare('SELECT data FROM messages WHERE channelId = ? ORDER BY rowid')
    .all(channelId)
    .map((r) => JSON.parse(r.data));
}

function appendMessage(channelId, entry) {
  db.prepare('INSERT OR REPLACE INTO messages (channelId, messageId, data) VALUES (?, ?, ?)').run(
    channelId,
    entry.id,
    JSON.stringify(entry)
  );
}

function updateMessage(channelId, messageId, patch) {
  const row = db.prepare('SELECT data FROM messages WHERE channelId = ? AND messageId = ?').get(channelId, messageId);
  if (!row) return;
  const merged = { ...JSON.parse(row.data), ...patch };
  db.prepare('UPDATE messages SET data = ? WHERE channelId = ? AND messageId = ?').run(
    JSON.stringify(merged),
    channelId,
    messageId
  );
}

function deleteMessagesLog(channelId) {
  db.prepare('DELETE FROM messages WHERE channelId = ?').run(channelId);
}

// ---------- runtime settings (written by /setup, override config.js) ----------

function getAllSettings() {
  const out = {};
  for (const row of db.prepare('SELECT key, value FROM settings').all()) {
    try {
      out[row.key] = JSON.parse(row.value);
    } catch {
      /* skip corrupt row */
    }
  }
  return out;
}

function setSetting(key, value) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
}

module.exports = {
  TRANSCRIPTS_DIR,
  nextTicketNumber,
  getTicket,
  setTicket,
  deleteTicket,
  allTickets,
  findOpenTicketByUser,
  findTicketByThread,
  getBan,
  setBan,
  removeBan,
  historyUpsert,
  historyByUser,
  readMessages,
  appendMessage,
  updateMessage,
  deleteMessagesLog,
  getAllSettings,
  setSetting,
};
