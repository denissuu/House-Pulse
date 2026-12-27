'use strict';

// Play-time history for the PhoneBox Games widget. The widget reads the pushed "gamestats" value
// (week / total / cur) and the "week" and "recent" fields of the pushed "game" value. This file keeps
// the sessions across restarts in a small JSON file next to the bridge.

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_GAME = 200;
const MAX_GAMES = 100;

const round1 = value => Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
const round2 = value => Number.isFinite(value) ? Math.round(value * 100) / 100 : null;

function startOfDay(now = Date.now()) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function cleanSession(session) {
  if (!session || typeof session !== 'object') return null;
  const start = Number(session.start);
  const sec = Number(session.sec);
  if (!Number.isFinite(start) || !Number.isFinite(sec) || sec <= 0) return null;
  return {
    start,
    sec: Math.round(sec),
    avg: round1(Number(session.avg)),
    ...(typeof session.img === 'string' && session.img ? { img: session.img } : {}),
    ...(typeof session.icon === 'string' && session.icon ? { icon: session.icon } : {})
  };
}

class GameHistory {
  constructor({ file = null, now = () => Date.now() } = {}) {
    this.file = file;
    this.now = now;
    this.games = new Map();
  }

  load() {
    if (!this.file) return this;
    try {
      const fs = require('node:fs');
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const games = parsed && typeof parsed === 'object' && parsed.games && typeof parsed.games === 'object' ? parsed.games : {};
      for (const [name, entry] of Object.entries(games)) {
        const sessions = Array.isArray(entry?.sessions) ? entry.sessions.map(cleanSession).filter(Boolean) : [];
        if (name && sessions.length) this.games.set(name, { sessions });
      }
    } catch { /* missing or damaged file: start empty */ }
    return this;
  }

  save() {
    if (!this.file) return;
    try {
      const fs = require('node:fs');
      const path = require('node:path');
      const games = {};
      for (const [name, entry] of this.games) games[name] = { sessions: entry.sessions };
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ version: 1, games }), 'utf8');
      fs.renameSync(temp, this.file);
    } catch { /* a read-only folder must not stop the FPS widget */ }
  }

  addSession(name, session) {
    if (!name) return;
    const clean = cleanSession(session);
    if (!clean) return;
    const entry = this.games.get(name) || { sessions: [] };
    entry.sessions.push(clean);
    entry.sessions.sort((a, b) => a.start - b.start);
    if (entry.sessions.length > MAX_SESSIONS_PER_GAME) entry.sessions = entry.sessions.slice(-MAX_SESSIONS_PER_GAME);
    this.games.set(name, entry);
    if (this.games.size > MAX_GAMES) {
      const oldest = [...this.games.entries()].sort((a, b) => (a[1].sessions.at(-1)?.start || 0) - (b[1].sessions.at(-1)?.start || 0))[0];
      if (oldest) this.games.delete(oldest[0]);
    }
  }

  sessionsSince(name, since = -Infinity) {
    const entry = this.games.get(name);
    return entry ? entry.sessions.filter(session => session.start >= since) : [];
  }

  totalSeconds(name) {
    return this.sessionsSince(name).reduce((sum, session) => sum + session.sec, 0);
  }

  weekSeconds(name, now = this.now()) {
    return this.sessionsSince(name, now - WEEK_MS).reduce((sum, session) => sum + session.sec, 0);
  }

  todaySeconds(name, now = this.now()) {
    return this.sessionsSince(name, startOfDay(now)).reduce((sum, session) => sum + session.sec, 0);
  }

  /** The "week" list of the pushed game value: the top games of the last seven days. */
  weekBoard(now = this.now(), limit = 5) {
    const since = now - WEEK_MS;
    const rows = [];
    for (const [name, entry] of this.games) {
      const sec = entry.sessions.filter(session => session.start >= since).reduce((sum, session) => sum + session.sec, 0);
      if (sec > 0) rows.push({ n: name, sec: Math.round(sec) });
    }
    return rows.sort((a, b) => b.sec - a.sec).slice(0, limit);
  }

  /** Recent sessions of one game, newest first, as the Games widget's cleanSession expects them. */
  recent(name, limit = 10) {
    return this.sessionsSince(name).slice(-limit).reverse().map(session => ({
      n: name, start: session.start, sec: session.sec, avg: session.avg,
      img: session.img || '', icon: session.icon || ''
    }));
  }

  /**
   * The pushed "gamestats" value: { week, total, cur }. `live` is the running session
   * ({ name, start, sec, avg }) or null; it is added to the period totals without being stored twice.
   */
  statsPayload(live = null, now = this.now()) {
    const period = (since, includeLive) => {
      const rows = new Map();
      for (const [name, entry] of this.games) {
        const sessions = entry.sessions.filter(session => since == null || session.start >= since);
        if (!sessions.length) continue;
        const sec = sessions.reduce((sum, session) => sum + session.sec, 0);
        const avgValues = sessions.map(session => session.avg).filter(value => value != null);
        rows.set(name, {
          n: name,
          sec: Math.round(sec),
          avg: avgValues.length ? round1(avgValues.reduce((sum, value) => sum + value, 0) / avgValues.length) : null,
          last: Math.max(...sessions.map(session => session.start + session.sec * 1000)),
          img: sessions.at(-1).img || '',
          icon: sessions.at(-1).icon || '',
          ss: sessions.slice(-30).reverse().map(session => [session.start, session.sec, session.avg]),
          ssMore: Math.max(0, sessions.length - 30)
        });
      }
      if (includeLive && live && live.sec > 0) {
        const row = rows.get(live.name) || {
          n: live.name, sec: 0, avg: null, last: live.start, img: live.img || '', icon: live.icon || '', ss: [], ssMore: 0
        };
        row.sec = Math.round(row.sec + live.sec);
        row.last = Math.max(row.last || 0, live.start + live.sec * 1000);
        if (live.avg != null) row.avg = row.avg == null ? round1(live.avg) : round1((row.avg + live.avg) / 2);
        rows.set(live.name, row);
      }
      const sorted = [...rows.values()].sort((a, b) => b.sec - a.sec);
      const top = sorted.slice(0, 5).map(row => ({ ...row, ss: row.ss.map(s => [s[0], s[1], round2(s[2])]) }));
      const rest = sorted.slice(5);
      return {
        since,
        games: top,
        others: { count: rest.length, sec: rest.reduce((sum, row) => sum + row.sec, 0) }
      };
    };
    return {
      week: period(now - WEEK_MS, true),
      total: period(null, true),
      cur: live && live.sec > 0 ? { n: live.name, sec: Math.round(live.sec) } : null
    };
  }
}

module.exports = { GameHistory, WEEK_MS, startOfDay, cleanSession };
