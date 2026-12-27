'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GameHistory, cleanSession } = require('../history');
const { createBridge, buildGamePayload, toPhoneBoxGame } = require('../index');

const NOW = Date.UTC(2026, 0, 10, 12, 0, 0);

test('GameHistory keeps sessions, week/total boards and the running session', () => {
  const history = new GameHistory({ now: () => NOW });
  history.addSession('Counter-Strike 2', { start: NOW - 2 * 86400_000, sec: 3600, avg: 140 });
  history.addSession('Counter-Strike 2', { start: NOW - 86400_000, sec: 600, avg: 120 });
  history.addSession('Old Game', { start: NOW - 30 * 86400_000, sec: 7200, avg: 60 });
  const stats = history.statsPayload({ name: 'Counter-Strike 2', start: NOW - 90000, sec: 90, avg: 130 }, NOW);

  assert.equal(stats.cur.n, 'Counter-Strike 2');
  assert.equal(stats.cur.sec, 90);
  // the last week: both CS2 sessions, with the running one added for the period total
  const cs = stats.week.games.find(g => g.n === 'Counter-Strike 2');
  assert.ok(cs, 'CS2 is in the week board');
  assert.equal(cs.sec, 3600 + 600 + 90);
  assert.equal(stats.week.games.length, 1);
  // total: includes the old game too
  assert.ok(stats.total.games.some(g => g.n === 'Old Game' && g.sec === 7200));
  assert.deepEqual(history.weekBoard(NOW)[0], { n: 'Counter-Strike 2', sec: 4200 });
  assert.equal(history.todaySeconds('Counter-Strike 2', NOW), 0);
  assert.equal(history.totalSeconds('Counter-Strike 2'), 4200);
});

test('cleanSession drops broken rows', () => {
  assert.equal(cleanSession(null), null);
  assert.equal(cleanSession({ start: 'x', sec: 10 }), null);
  assert.equal(cleanSession({ start: 1, sec: 0 }), null);
  assert.deepEqual(cleanSession({ start: 1000, sec: 65.4, avg: 120.06 }), { start: 1000, sec: 65, avg: 120.1 });
});

test('toPhoneBoxGame maps Steam and manual games to the Games widget schema', () => {
  const steam = toPhoneBoxGame({ id: 'steam:730', name: 'Counter-Strike 2', process: 'C:\\Games\\cs2.exe', startedAt: 1000 }, 'data:image/png;base64,AA');
  assert.deepEqual(steam, {
    id: 730, n: 'Counter-Strike 2', exe: 'cs2.exe', store: 'Steam', appid: 730,
    img: '', icon: 'data:image/png;base64,AA', start: 1000, steamMin: null
  });
  const manual = toPhoneBoxGame({ id: 'custom:game.exe:42', name: 'My Game', process: '/home/u/game.exe', startedAt: 2000 }, '');
  assert.equal(manual.store, 'Other');
  assert.equal(manual.appid, null);
  assert.equal(manual.exe, 'game.exe');
  assert.equal(manual.start, 2000);
});

test('buildGamePayload carries live FPS, lows, session timer and history', () => {
  const history = new GameHistory({ now: () => NOW });
  history.addSession('Test Game', { start: NOW - 2 * 86400_000, sec: 1200, avg: 120 });
  const payload = buildGamePayload({
    game: { id: 'steam:10', name: 'Test Game', process: 'C:\\g\\test.exe', startedAt: NOW - 95000 },
    icon: 'data:image/png;base64,AA',
    session: { start: NOW - 95000, fpsSum: 0, fpsCount: 0 },
    live: { fps: 144, low1: 120, low01: 100, hist: [140, 144, 140], api: 'PresentMon' },
    history,
    now: NOW
  });
  assert.equal(payload.on, true);
  assert.equal(payload.g.n, 'Test Game');
  assert.equal(payload.g.appid, 10);
  assert.equal(payload.fps, 144);
  assert.equal(payload.ft, 6.9);
  assert.equal(payload.low1, 120);
  assert.equal(payload.low01, 100);
  assert.equal(payload.avg, 141.3);
  assert.equal(payload.max, 144);
  assert.equal(payload.min, 140);
  assert.equal(payload.sec, 95);
  assert.equal(payload.today, 95);
  assert.deepEqual(payload.hist, [140, 144, 140]);
  assert.deepEqual(payload.week, [{ n: 'Test Game', sec: 1200 }]);
  assert.equal(payload.recent[0].n, 'Test Game');
  assert.equal(payload.recent[0].sec, 1200);
});

test('buildGamePayload returns on:false when no session runs', () => {
  const history = new GameHistory();
  assert.deepEqual(buildGamePayload({ game: null, icon: null, session: null, live: null, history, now: NOW }), { on: false, t: NOW });
});

test('the bridge detects a rule, pushes game and gamestats, and clears them when it stops', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-bridge-'));
  const calls = [];
  const fakeSnapshot = {
    processes: [{ processId: 42, parentId: 1, name: 'game.exe', path: 'C:\\Games\\game.exe', createdAt: new Date(Date.now() - 60000).toISOString() }],
    steamAppId: null,
    steamPath: null
  };
  const bridge = createBridge({
    phoneboxUrl: 'http://127.0.0.1:8765',
    webhookKey: '',
    pollIntervalMs: 2000,
    presentMonPath: '',
    mangoHudDir: '',
    gamesFile: 'games.json',
    statsFile: path.join(dir, 'stats.json')
  }, {
    once: true,
    gameRules: [{ name: 'Test Game', process: 'game.exe' }],
    readSnapshot: async () => fakeSnapshot,
    iconReader: async () => null,
    log: { log() {}, error() {} },
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, text: async () => '' };
    }
  });

  await bridge.start();
  await new Promise(resolve => setTimeout(resolve, 20));
  const game = calls.find(call => call.url.endsWith('/api/push/game'));
  const stats = calls.find(call => call.url.endsWith('/api/push/gamestats'));
  assert.ok(game, 'pushed game');
  assert.equal(game.body.on, true);
  assert.equal(game.body.g.n, 'Test Game');
  assert.equal(game.body.g.exe, 'game.exe');
  assert.ok(game.body.sec >= 55, `session uses the process start time (got ${game.body.sec})`);
  assert.ok(stats, 'pushed gamestats');
  assert.equal(stats.body.cur.n, 'Test Game');

  // stopping a bridge with a running game clears the widget
  calls.length = 0;
  const running = createBridge({
    phoneboxUrl: 'http://127.0.0.1:8765', webhookKey: '', pollIntervalMs: 2000,
    presentMonPath: '', mangoHudDir: '', gamesFile: 'games.json', statsFile: path.join(dir, 'stats.json')
  }, {
    once: true,
    gameRules: [{ name: 'Test Game', process: 'game.exe' }],
    readSnapshot: async () => fakeSnapshot,
    iconReader: async () => null,
    log: { log() {}, error() {} },
    fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, text: async () => '' }; }
  });
  await running.start();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(running.current.game.name, 'Test Game');
  calls.length = 0;
  await running.stop();
  const off = calls.find(call => call.url.endsWith('/api/push/game') && call.body.on === false);
  assert.ok(off, 'pushed on:false at stop');
  fs.rmSync(dir, { recursive: true, force: true });
});
