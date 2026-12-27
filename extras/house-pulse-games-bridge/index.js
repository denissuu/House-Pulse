'use strict';

// House Pulse Games bridge for PhoneBox.
//
// PhoneBox's Games widget draws a live game, FPS (with 1% / 0.1% lows), session time and play-time
// history from the pushed values "game" and "gamestats". This sidecar supplies them with the parts the
// House Dashboard agent already had:
//   - PresentMon on Windows (FPS and 1% / 0.1% lows, no extra collector) or MangoHud logs on Linux;
//   - manual game rules in games.json (process aliases, custom icon) next to Steam detection;
//   - icon extracted from the game's executable or read from the rule's image file.
//
// It only pushes values into the local PhoneBox agent; it never serves a UI and captures nothing.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const platformModule = process.platform === 'win32'
  ? require('./windows')
  : process.platform === 'linux'
    ? require('./linux')
    : null;
const readPlatformSnapshot = process.platform === 'win32'
  ? platformModule?.readWindowsSnapshot
  : process.platform === 'linux'
    ? platformModule?.readLinuxSnapshot
    : null;
const extractIcon = platformModule?.extractIcon || (async () => null);
const { detectGame } = require('./games');
const { readImageIcon } = require('./icons');
const { createFpsMonitor, collectGameProcessNames } = require('./fps');
const { GameHistory } = require('./history');

const VERSION = '0.1.0';

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') console.warn(`Ignored ${path.basename(file)}: ${error.message}`);
    return fallback;
  }
}

function loadConfig() {
  const file = loadJson(path.join(__dirname, 'config.json'), {});
  const config = {
    phoneboxUrl: process.env.PHONEBOX_URL || file.phoneboxUrl || 'http://127.0.0.1:8765',
    webhookKey: process.env.PHONEBOX_WEBHOOK_KEY ?? file.webhookKey ?? '',
    pollIntervalMs: Number(process.env.POLL_INTERVAL_MS || file.pollIntervalMs || 2000),
    presentMonPath: process.env.PRESENTMON_PATH || file.presentMonPath || '',
    mangoHudDir: process.env.MANGOHUD_LOG_DIR || file.mangoHudDir || '',
    gamesFile: process.env.GAMES_FILE || file.gamesFile || 'games.json',
    statsFile: process.env.STATS_FILE || file.statsFile || 'stats.json'
  };
  const url = new URL(config.phoneboxUrl);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('phoneboxUrl must use http or https.');
  if (!Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs < 1000) throw new Error('pollIntervalMs must be at least 1000 ms.');
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    throw new Error('The games bridge supports Windows and Linux. PhoneBox itself still runs on macOS.');
  }
  return config;
}

function resolveFromHere(file) {
  return path.isAbsolute(file) ? file : path.resolve(__dirname, file);
}

function loadGameRules(config) {
  const data = loadJson(resolveFromHere(config.gamesFile), []);
  const rules = Array.isArray(data) ? data : (Array.isArray(data?.games) ? data.games : []);
  return rules
    .filter(rule => rule && typeof rule === 'object')
    .map(rule => typeof rule.icon === 'string' && rule.icon.trim() ? { ...rule, icon: path.resolve(__dirname, rule.icon.trim()) } : rule);
}

const round1 = value => Number.isFinite(value) ? Math.round(value * 10) / 10 : null;

function toPhoneBoxGame(game, icon) {
  if (!game) return null;
  const processPath = String(game.process || '');
  const exe = path.basename(processPath.replace(/\\/g, '/'));
  const steam = /^steam:(\d+)$/i.exec(String(game.id || ''));
  const appId = steam ? Number(steam[1]) : null;
  return {
    id: steam ? Number(steam[1]) : (game.id || game.name),
    n: String(game.name || exe || 'Game').slice(0, 100),
    exe,
    store: steam ? 'Steam' : 'Other',
    appid: Number.isFinite(appId) ? appId : null,
    img: '',
    icon: icon || '',
    start: Number.isFinite(game.startedAt) ? game.startedAt : Date.now(),
    steamMin: null
  };
}

/** Builds the pushed "game" value from the detected game, the running session and the live FPS bucket. */
function buildGamePayload({ game, icon, session, live, history, now = Date.now() }) {
  const g = toPhoneBoxGame(game, icon);
  if (!g || !session) return { on: false, t: now };
  const current = round1(live?.fps);
  const hist = Array.isArray(live?.hist) ? live.hist.slice(-120) : [];
  const sec = Math.max(0, (now - session.start) / 1000);
  const avg = hist.length ? round1(hist.reduce((sum, value) => sum + value, 0) / hist.length) : round1(session.fpsSum > 0 && session.fpsCount > 0 ? session.fpsSum / session.fpsCount : null);
  const max = hist.length ? Math.max(...hist) : null;
  const min = hist.length ? Math.min(...hist) : null;
  return {
    on: true,
    t: now,
    g,
    front: true,
    fps: current,
    ft: current ? round1(1000 / current) : null,
    low1: round1(live?.low1),
    low01: round1(live?.low01),
    avg,
    max,
    min,
    api: live?.api || '',
    hist,
    cpu: null,
    ram: null,
    gpu: null,
    sec: Math.round(sec),
    today: Math.round(history.todaySeconds(g.n, now) + sec),
    week: history.weekBoard(now),
    recent: history.recent(g.n),
    background: []
  };
}

function createBridge(config, options = {}) {
  const history = new GameHistory({ file: resolveFromHere(config.statsFile) }).load();
  const gameRules = options.gameRules || loadGameRules(config);
  const fetchImpl = options.fetchImpl || fetch;
  const readSnapshot = options.readSnapshot || readPlatformSnapshot;
  const iconReader = options.iconReader || extractIcon;
  const log = options.log || console;

  let stopped = false;
  let timer = null;
  let fpsMonitor = null;
  let fpsHost = { name: os.hostname(), platform: process.platform };
  let lastError = null;
  let sentOnce = false;

  let current = null; // { key, game, session: { start, avgSum, avgCount, fpsSum, fpsCount }, icon }
  let live = { fps: null, low1: null, low01: null, hist: [], api: '' };
  let lastGamePushAt = 0;
  let lastStatsPushAt = 0;
  let lastStatsKey = '';
  let pushing = Promise.resolve();

  const iconCache = new Map();
  const iconPending = new Map();

  function cacheIcon(key, icon) {
    if (iconCache.size > 20) iconCache.clear();
    iconCache.set(key, icon);
  }

  async function gameIcon(game) {
    if (game?.iconFile) {
      const key = `image:${game.iconFile}`;
      if (iconCache.has(key)) return iconCache.get(key);
      const icon = await readImageIcon(game.iconFile);
      cacheIcon(key, icon);
      if (icon || !game.iconPath) return icon;
    }
    if (!game?.iconPath) return null;
    const key = `exe:${game.iconPath}`;
    if (iconCache.has(key)) return iconCache.get(key);
    if (!iconPending.has(key)) {
      iconPending.set(key, iconReader(game.iconPath)
        .then(icon => { cacheIcon(key, icon); return icon; })
        .catch(() => null)
        .finally(() => iconPending.delete(key)));
    }
    return null; // extracted in the background, never delays the first snapshot
  }

  async function push(key, value) {
    const response = await fetchImpl(`${config.phoneboxUrl.replace(/\/+$/, '')}/api/push/${key}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(config.webhookKey ? { Authorization: `Bearer ${config.webhookKey}` } : {})
      },
      body: JSON.stringify(value),
      signal: AbortSignal.timeout(4000)
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`PhoneBox ${response.status}: ${text.slice(0, 120)}`);
    }
  }

  // One push at a time, so an older FPS sample never lands after a newer one.
  function queuePush(key, value) {
    pushing = pushing.then(() => push(key, value)).catch(error => {
      if (lastError !== error.message) log.error(`x ${error.message}`);
      lastError = error.message;
    });
    return pushing;
  }

  function beginSession(game, icon, now) {
    current = {
      key: `${game.id || game.name}|${game.startedAt || ''}|${game.process || ''}`,
      game,
      icon: icon || null,
      session: { start: Number.isFinite(game.startedAt) ? game.startedAt : now, fpsSum: 0, fpsCount: 0 }
    };
    live = { fps: null, low1: null, low01: null, hist: [], api: '' };
    log.log(`> ${game.name}`);
  }

  function finishSession(now = Date.now()) {
    if (!current) return;
    const { game, session, icon } = current;
    const sec = Math.max(0, (now - session.start) / 1000);
    if (sec >= 5) {
      history.addSession(game.name, {
        start: session.start,
        sec: Math.round(sec),
        avg: session.fpsCount ? session.fpsSum / session.fpsCount : null,
        icon: icon || undefined
      });
      history.save();
    }
    log.log(`< ${game.name} (${Math.round(sec)}s)`);
    current = null;
    live = { fps: null, low1: null, low01: null, hist: [], api: '' };
    lastStatsKey = '';
  }

  function onFpsSample(sample, game) {
    if (stopped || !current || !sample) return;
    const now = Date.now();
    const fps = Number(sample.current);
    if (Number.isFinite(fps) && fps > 0) {
      live.fps = fps;
      live.low1 = sample.low1 ?? null;
      live.low01 = sample.low01 ?? null;
      live.hist.push(round1(fps));
      if (live.hist.length > 120) live.hist.splice(0, live.hist.length - 120);
      current.session.fpsSum += fps;
      current.session.fpsCount += 1;
    }
    live.api = process.platform === 'win32' ? 'PresentMon' : 'MangoHud';
    pushState(now);
  }

  function pushState(now = Date.now(), force = false, allowStopped = false) {
    if (stopped && !allowStopped) return;
    const payload = buildGamePayload({
      game: current?.game, icon: current?.icon, session: current?.session,
      live, history, now
    });
    if (force || now - lastGamePushAt >= 900) {
      lastGamePushAt = now;
      queuePush('game', payload);
    }
    const liveSession = current ? {
      name: current.game.name,
      start: current.session.start,
      sec: Math.max(0, (now - current.session.start) / 1000),
      avg: current.session.fpsCount ? current.session.fpsSum / current.session.fpsCount : null,
      icon: current.icon || ''
    } : null;
    const stats = history.statsPayload(liveSession, now);
    const statsKey = JSON.stringify([current?.game?.name || '', Math.round(liveSession?.sec || 0), stats.week.games.length, stats.total.games.length]);
    if (force || now - lastStatsPushAt >= 5000 || statsKey !== lastStatsKey) {
      lastStatsPushAt = now;
      lastStatsKey = statsKey;
      queuePush('gamestats', stats);
    }
  }

  async function tick() {
    if (stopped) return;
    const startedAt = Date.now();
    try {
      const snapshot = await readSnapshot();
      const game = await detectGame(snapshot, gameRules);
      const now = Date.now();
      const key = game ? `${game.id || game.name}|${game.startedAt || ''}|${game.process || ''}` : null;
      if (!game) {
        if (current) {
          finishSession(now);
          lastStatsPushAt = 0;
          pushState(now, true);
        }
      } else if (!current || current.key !== key) {
        if (current) {
          finishSession(now);
          await queuePush('game', { on: false, t: now });
        }
        const icon = await gameIcon(game);
        // Re-check after the icon await: the game may have closed meanwhile.
        if (!stopped) {
          beginSession(game, icon, now);
          fpsHost = { name: os.hostname(), platform: process.platform };
          fpsMonitor?.update(game, collectGameProcessNames(game, snapshot.processes || []));
          pushState(now, true);
        }
      } else {
        // same game still running; the FPS monitor pushes at 1 s, this keeps the timer going without FPS.
        pushState(now);
      }
      if (!sentOnce || lastError) {
        log.log(`Sending to PhoneBox at ${config.phoneboxUrl}`);
        sentOnce = true;
        lastError = null;
      }
    } catch (error) {
      if (lastError !== error.message) log.error(`x ${error.message}`);
      lastError = error.message;
    }
    if (!stopped && !options.once) {
      const delay = Math.max(250, config.pollIntervalMs - (Date.now() - startedAt));
      timer = setTimeout(tick, delay);
    }
  }

  return {
    history,
    start() {
      if (!options.once) {
        fpsMonitor = createFpsMonitor({
          platform: process.platform,
          presentMonPath: config.presentMonPath,
          mangoHudDir: config.mangoHudDir,
          onSample: onFpsSample
        });
      }
      return tick();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      fpsMonitor?.stop();
      if (current) {
        finishSession();
        await queuePush('game', { on: false, t: Date.now() });
        lastStatsPushAt = 0;
        pushState(Date.now(), true, true);
      }
      await pushing;
    },
    pushState,
    get current() { return current; }
  };
}

async function main() {
  const config = loadConfig();
  const once = process.argv.includes('--once') || process.argv.includes('--print');
  const bridge = createBridge(config, { once });
  console.log(`House Pulse games bridge ${VERSION} -> ${config.phoneboxUrl}`);
  console.log(`FPS source: ${process.platform === 'win32' ? 'PresentMon' : 'MangoHud logs'}`);
  if (!once) {
    process.on('SIGINT', () => { bridge.stop().finally(() => process.exit(0)); });
    process.on('SIGTERM', () => { bridge.stop().finally(() => process.exit(0)); });
  }
  await bridge.start();
  if (once) {
    const payload = bridge.current ? 'game running' : 'no game detected';
    console.log(payload);
    process.exitCode = 0;
  }
}

if (require.main === module) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { createBridge, buildGamePayload, toPhoneBoxGame, loadConfig };
