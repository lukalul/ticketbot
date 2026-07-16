const { db } = require('./db');

/**
 * Record an event. Kinds:
 *  - { kind: 'claim',         staffId, ticketNumber }
 *  - { kind: 'close',         staffId, ticketNumber }
 *  - { kind: 'firstResponse', staffId, ticketNumber, seconds }
 *  - { kind: 'rating',        staffId|null, ticketNumber, stars, feedback, byUserId }
 */
function record(event) {
  db.prepare(
    'INSERT INTO events (kind, staffId, ticketNumber, seconds, stars, feedback, byUserId, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    event.kind,
    event.staffId ?? null,
    event.ticketNumber ?? null,
    event.seconds ?? null,
    event.stars ?? null,
    event.feedback ?? null,
    event.byUserId ?? null,
    new Date().toISOString()
  );
}

const PERIODS = {
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  month: 30 * 24 * 60 * 60 * 1000,
  all: Infinity,
};

function eventsIn(period, kind = null) {
  const windowMs = PERIODS[period] ?? Infinity;
  const cutoff = windowMs === Infinity ? '' : new Date(Date.now() - windowMs).toISOString();
  if (kind) {
    return db.prepare('SELECT * FROM events WHERE kind = ? AND at >= ? ORDER BY at').all(kind, cutoff);
  }
  return db.prepare('SELECT * FROM events WHERE at >= ? ORDER BY at').all(cutoff);
}

function hasRating(ticketNumber) {
  return Boolean(
    db.prepare("SELECT 1 FROM events WHERE kind = 'rating' AND ticketNumber = ? LIMIT 1").get(ticketNumber)
  );
}

/** Aggregate per-staff stats for a period. Returns Map<staffId, {claims, closes, responses, avgResponseSeconds, ratings, avgStars}> */
function perStaff(period) {
  const map = new Map();
  const get = (id) => {
    if (!map.has(id)) {
      map.set(id, { claims: 0, closes: 0, responseTotal: 0, responses: 0, starsTotal: 0, ratings: 0 });
    }
    return map.get(id);
  };

  for (const e of eventsIn(period)) {
    if (!e.staffId) continue;
    const s = get(e.staffId);
    if (e.kind === 'claim') s.claims += 1;
    else if (e.kind === 'close') s.closes += 1;
    else if (e.kind === 'firstResponse') {
      s.responses += 1;
      s.responseTotal += e.seconds;
    } else if (e.kind === 'rating') {
      s.ratings += 1;
      s.starsTotal += e.stars;
    }
  }

  for (const s of map.values()) {
    s.avgResponseSeconds = s.responses ? Math.round(s.responseTotal / s.responses) : null;
    s.avgStars = s.ratings ? s.starsTotal / s.ratings : null;
  }
  return map;
}

function ratingsForStaff(staffId, maxStars = 5) {
  return db
    .prepare("SELECT * FROM events WHERE kind = 'rating' AND staffId = ? AND stars <= ? ORDER BY at")
    .all(staffId, maxStars);
}

module.exports = { record, eventsIn, hasRating, perStaff, ratingsForStaff, PERIODS };
