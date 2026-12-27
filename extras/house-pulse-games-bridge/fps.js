'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const FRAME_WINDOW_MS = 60_000;
const CURRENT_WINDOW_MS = 1_000;
const STALE_MS = 2_500;
const EMIT_INTERVAL_MS = 1_000;
const MANGO_POLL_MS = 500;

function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}

// Fereastră glisantă de frame time-uri (ms). Folosim suma frame time-urilor, nu timpul de sosire,
// ca FPS-ul să fie stabil chiar dacă stdout-ul sursei vine în pachete (bufferizare pipe).
class FrameStats {
  constructor({ windowMs = FRAME_WINDOW_MS, currentMs = CURRENT_WINDOW_MS } = {}) {
    this.windowMs = windowMs;
    this.currentMs = currentMs;
    this.samples = [];
    this.total = 0;
  }

  reset() {
    this.samples = [];
    this.total = 0;
  }

  add(frameMs) {
    if (!Number.isFinite(frameMs) || frameMs <= 0 || frameMs > 5_000) return;
    this.samples.push(frameMs);
    this.total += frameMs;
    while (this.samples.length > 1 && this.total - this.samples[0] >= this.windowMs) {
      this.total -= this.samples.shift();
    }
  }

  currentFps() {
    if (!this.samples.length) return null;
    let sum = 0;
    let count = 0;
    for (let index = this.samples.length - 1; index >= 0; index -= 1) {
      sum += this.samples[index];
      count += 1;
      if (sum >= this.currentMs) break;
    }
    return sum > 0 ? count * 1000 / sum : null;
  }

  lowFps(fraction) {
    if (!this.samples.length) return null;
    const sorted = [...this.samples].sort((a, b) => b - a);
    const count = Math.max(1, Math.ceil(sorted.length * fraction));
    let sum = 0;
    for (let index = 0; index < count; index += 1) sum += sorted[index];
    return sum > 0 ? 1000 / (sum / count) : null;
  }

  snapshot() {
    if (!this.samples.length) return null;
    return {
      current: round1(this.currentFps()),
      low1: round1(this.lowFps(0.01)),
      low01: round1(this.lowFps(0.001))
    };
  }
}

function parseCsvLine(line) {
  const cells = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  cells.push(current);
  return cells.map(cell => cell.trim());
}

// PresentMon 2.x scrie CSV-ul în UTF-16LE când stdout este pipe, iar 1.x în UTF-8.
// Detectăm codificarea din primele bytes și decodificăm stateful (chunk-urile pot tăia caractere).
class TextChunkDecoder {
  constructor(onText) {
    this.onText = onText;
    this.decoder = null;
    this.pending = null;
  }

  push(chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (!this.decoder) {
      this.pending = this.pending ? Buffer.concat([this.pending, buffer]) : buffer;
      if (this.pending.length < 4) return;
      const sample = this.pending;
      let utf16 = sample[0] === 0xFF && sample[1] === 0xFE;
      if (!utf16) {
        let zeros = 0;
        const limit = Math.min(sample.length, 64);
        for (let index = 1; index < limit; index += 2) if (sample[index] === 0) zeros += 1;
        utf16 = zeros > limit / 8;
      }
      this.decoder = new StringDecoder(utf16 ? 'utf16le' : 'utf8');
      const data = this.pending;
      this.pending = null;
      const text = this.decoder.write(data).replace(/^\uFEFF/, '');
      if (text) this.onText(text);
      return;
    }
    const text = this.decoder.write(buffer);
    if (text) this.onText(text);
  }
}

class CsvLineParser {
  constructor(onLine) {
    this.onLine = onLine;
    this.buffer = '';
  }

  push(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim()) this.onLine(line);
    }
  }
}

const PRESENTMON_MS_COLUMNS = [
  'msbetweenpresents',
  'msbetweendisplaychange',
  'msuntildisplayed',
  'frametime',
  'frametimes'
];

// Acceptă atât formatul PresentMon 1.x, cât și 2.x: coloana de frame time e detectată din header.
class PresentMonParser {
  constructor({ processName = null, processNames = null, onFrame } = {}) {
    const names = processNames || (processName ? [processName] : []);
    this.processNames = new Set(names
      .filter(Boolean)
      .map(name => path.basename(String(name)).toLowerCase()));
    this.onFrame = onFrame;
    this.columns = null;
    this.lines = new CsvLineParser(line => this.handleLine(line));
  }

  push(chunk) {
    this.lines.push(chunk);
  }

  handleLine(line) {
    const cells = parseCsvLine(line);
    if (!this.columns) {
      const lower = cells.map(cell => cell.toLowerCase());
      const msIndex = PRESENTMON_MS_COLUMNS.map(name => lower.indexOf(name)).find(index => index >= 0);
      if (msIndex === undefined) return;
      this.columns = { msIndex, appIndex: lower.indexOf('application') };
      return;
    }
    if (this.columns.appIndex >= 0 && this.processNames.size) {
      const application = cells[this.columns.appIndex] || '';
      if (!this.processNames.has(path.basename(application).toLowerCase())) return;
    }
    const frameMs = Number(cells[this.columns.msIndex]);
    if (Number.isFinite(frameMs) && frameMs > 0 && frameMs < 5_000) this.onFrame?.(frameMs);
  }
}

// MangoHud scrie CSV cu header (fps, frametime, ...). Acceptă și header-uri între ghilimele.
class MangoHudParser {
  constructor({ onFrame } = {}) {
    this.onFrame = onFrame;
    this.columns = null;
    this.lines = new CsvLineParser(line => this.handleLine(line));
  }

  push(chunk) {
    this.lines.push(chunk);
  }

  handleLine(line) {
    const cells = parseCsvLine(line);
    if (!this.columns) {
      const lower = cells.map(cell => cell.toLowerCase());
      const fpsIndex = lower.indexOf('fps');
      const frameIndex = lower.indexOf('frametime');
      if (fpsIndex < 0 && frameIndex < 0) return;
      this.columns = { fpsIndex, frameIndex };
      return;
    }
    const frameMs = this.columns.frameIndex >= 0 ? Number(cells[this.columns.frameIndex]) : NaN;
    if (Number.isFinite(frameMs) && frameMs > 0 && frameMs < 5_000) {
      this.onFrame?.(frameMs);
      return;
    }
    const fps = this.columns.fpsIndex >= 0 ? Number(cells[this.columns.fpsIndex]) : NaN;
    if (Number.isFinite(fps) && fps > 0 && fps < 1_000) this.onFrame?.(1000 / fps);
  }
}

function presentMonCandidates(configuredPath) {
  const candidates = [];
  if (configuredPath) candidates.push(configuredPath);
  if (process.env.PRESENTMON_PATH) candidates.push(process.env.PRESENTMON_PATH);
  const bin = path.join(__dirname, 'bin');
  candidates.push(path.join(bin, 'PresentMon.exe'), path.join(bin, 'presentmon.exe'));
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(programFiles, 'PresentMon', 'PresentMon.exe'),
      path.join(programFiles, 'Intel', 'PresentMon', 'PresentMon.exe'),
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'PresentMon.exe'),
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'presentmon.exe')
    );
  }
  return candidates;
}

function resolvePresentMon(configuredPath) {
  for (const candidate of presentMonCandidates(configuredPath)) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch { /* ignoră */ }
  }
  return 'PresentMon.exe';
}

// Numele executabilelor care pot randa jocul: procesul detectat + toți descendenții lui
// (multe jocuri Steam au un launcher care pornește procesul real de randare).
function collectGameProcessNames(game, processes = []) {
  const names = new Set();
  if (!game) return [];
  const executable = path.basename(String(game.process || '')).toLowerCase();
  if (executable) names.add(executable);
  if (!executable || !Array.isArray(processes) || !processes.length) return [...names];
  const childrenByParent = new Map();
  for (const process of processes) {
    const parentId = Number(process?.parentId);
    if (!Number.isFinite(parentId)) continue;
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, []);
    childrenByParent.get(parentId).push(process);
  }
  const queue = processes.filter(process =>
    path.basename(String(process?.path || process?.name || '')).toLowerCase() === executable
  );
  const seen = new Set();
  while (queue.length) {
    const process = queue.shift();
    const processId = Number(process?.processId);
    if (!Number.isFinite(processId) || seen.has(processId)) continue;
    seen.add(processId);
    for (const child of childrenByParent.get(processId) || []) {
      const childName = path.basename(String(child?.path || child?.name || '')).toLowerCase();
      if (childName) names.add(childName);
      queue.push(child);
    }
  }
  return [...names].slice(0, 8);
}

function defaultMangoHudDir(configuredDir) {
  if (configuredDir) return configuredDir;
  if (process.env.MANGOHUD_LOG_DIR) return process.env.MANGOHUD_LOG_DIR;
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(dataHome, 'MangoHud');
}

class FpsMonitor {
  constructor({
    platform = process.platform,
    presentMonPath = '',
    mangoHudDir = '',
    onSample = () => {},
    emitIntervalMs = EMIT_INTERVAL_MS,
    spawnImpl = spawn
  } = {}) {
    this.platform = platform;
    this.presentMonPath = presentMonPath;
    this.mangoHudDir = mangoHudDir;
    this.onSample = onSample;
    this.emitIntervalMs = emitIntervalMs;
    this.spawnImpl = spawnImpl;
    this.stats = new FrameStats();
    this.game = null;
    this.gameKey = null;
    this.processNames = [];
    this.child = null;
    this.retryTimer = null;
    this.emitTimer = null;
    this.mango = null;
    this.lastFrameAt = 0;
    this.stopped = false;
    this.warned = new Set();
  }

  warnOnce(key, message) {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(message);
  }

  frame(frameMs) {
    if (this.stopped || !this.gameKey) return;
    this.stats.add(frameMs);
    this.lastFrameAt = Date.now();
  }

  update(game, processNames = null) {
    if (this.stopped) return;
    const key = game ? (game.id || game.process || game.name || null) : null;
    const names = [...new Set((processNames || []).filter(Boolean).map(name => String(name).toLowerCase()))].sort();
    if (key === this.gameKey && names.join('|') === this.processNames.join('|')) return;
    const sameGame = key === this.gameKey;
    this.stopSource();
    this.game = game;
    this.gameKey = key;
    this.processNames = names;
    if (!sameGame) {
      this.stats.reset();
      this.lastFrameAt = 0;
    }
    if (!game) return;
    this.startSource(game);
    this.emitTimer = setInterval(() => this.emit(), this.emitIntervalMs);
    this.emitTimer.unref?.();
  }

  emit() {
    if (this.stopped || !this.game) return;
    const fresh = this.lastFrameAt && Date.now() - this.lastFrameAt <= STALE_MS;
    this.onSample(fresh ? this.stats.snapshot() : null, this.game);
  }

  startSource(game) {
    if (this.platform === 'win32') this.startPresentMon(game);
    else if (this.platform === 'linux') this.startMangoHud();
  }

  stopSource() {
    if (this.emitTimer) {
      clearInterval(this.emitTimer);
      this.emitTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.child) {
      const child = this.child;
      this.child = null;
      try { child.kill(); } catch { /* ignoră */ }
    }
    if (this.mango?.timer) {
      clearInterval(this.mango.timer);
      this.mango = null;
    }
    this.variantIndex = 0;
  }

  startPresentMon(game) {
    const names = this.processNames.length
      ? this.processNames
      : collectGameProcessNames(game);
    if (!names.length) return;
    const parser = new PresentMonParser({ processNames: names, onFrame: frameMs => this.frame(frameMs) });
    this.variantIndex = 0;
    this.spawnPresentMon(names, parser);
  }

  spawnPresentMon(names, parser) {
    if (this.stopped || !this.gameKey) return;
    const v2Target = names.flatMap(name => ['--process_name', name]);
    const v1Target = names.flatMap(name => ['-process_name', name]);
    const variants = [
      [...v2Target, '--output_stdout', '--no_console_stats', '--stop_existing_session'],
      [...v1Target, '-output_stdout', '-stop_existing_session', '-no_top']
    ];
    const args = variants[this.variantIndex];
    if (!args) return;
    const binary = resolvePresentMon(this.presentMonPath);
    let child;
    try {
      child = this.spawnImpl(binary, args, { windowsHide: true });
    } catch (error) {
      this.warnOnce('presentmon-missing', `FPS indisponibil: nu pot porni PresentMon (${error.message}).`);
      return;
    }
    this.child = child;
    let receivedData = false;
    let spawnFailed = false;
    let stderr = '';
    const decoder = new TextChunkDecoder(text => parser.push(text));
    child.stdout?.on('data', chunk => {
      receivedData = true;
      decoder.push(chunk);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => {
      stderr = `${stderr}${chunk}`.slice(-400);
    });
    child.on('error', error => {
      spawnFailed = true;
      if (this.child === child) this.child = null;
      if (error.code === 'ENOENT') {
        this.warnOnce('presentmon-missing', 'FPS indisponibil: PresentMon nu este instalat (vezi README).');
      } else {
        this.warnOnce('presentmon-error', `FPS indisponibil: PresentMon a eșuat (${error.message}).`);
      }
    });
    child.on('close', code => {
      if (this.child === child) this.child = null;
      if (spawnFailed || this.stopped || !this.gameKey) return;
      if (!receivedData && this.variantIndex < variants.length - 1) {
        this.variantIndex += 1;
        this.spawnPresentMon(names, parser);
        return;
      }
      if (!receivedData) {
        const detail = stderr.trim().split(/\r?\n/).filter(Boolean).pop();
        this.warnOnce('presentmon-closed', `FPS indisponibil: PresentMon s-a oprit${code !== null ? ` (cod ${code})` : ''}${detail ? `: ${detail}` : ''}.`);
      }
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (!this.stopped && this.gameKey) this.spawnPresentMon(names, parser);
      }, 10_000);
      this.retryTimer.unref?.();
    });
  }

  startMangoHud() {
    const directory = defaultMangoHudDir(this.mangoHudDir);
    const parser = new MangoHudParser({ onFrame: frameMs => this.frame(frameMs) });
    this.mango = { directory, file: null, offset: 0, parser, timer: null };
    this.mango.timer = setInterval(() => this.pollMangoHud(), MANGO_POLL_MS);
    this.mango.timer.unref?.();
    this.pollMangoHud();
  }

  pollMangoHud() {
    const state = this.mango;
    if (!state || this.stopped || !this.gameKey) return;
    let entries = [];
    try { entries = fs.readdirSync(state.directory).filter(name => /\.csv$/i.test(name)); }
    catch { return; }
    let newest = null;
    for (const name of entries) {
      const file = path.join(state.directory, name);
      try {
        const stat = fs.statSync(file);
        if (!stat.isFile()) continue;
        if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { file, mtimeMs: stat.mtimeMs, size: stat.size };
      } catch { /* fișier dispărut */ }
    }
    if (!newest) return;
    if (!state.file || state.file !== newest.file) {
      state.file = newest.file;
      state.offset = newest.size > 64_000 ? newest.size : 0;
    }
    const size = newest.size;
    if (size <= state.offset) return;
    let buffer;
    try {
      const length = Math.min(size - state.offset, 256_000);
      buffer = Buffer.alloc(length);
      const fd = fs.openSync(state.file, 'r');
      try { fs.readSync(fd, buffer, 0, length, state.offset); }
      finally { fs.closeSync(fd); }
    } catch { return; }
    state.offset += buffer.length;
    state.parser.push(buffer.toString('utf8'));
  }

  stop() {
    this.stopped = true;
    this.stopSource();
    this.game = null;
    this.gameKey = null;
  }
}

function createFpsMonitor(options = {}) {
  return new FpsMonitor(options);
}

module.exports = {
  FrameStats,
  PresentMonParser,
  MangoHudParser,
  FpsMonitor,
  createFpsMonitor,
  parseCsvLine,
  TextChunkDecoder,
  resolvePresentMon,
  collectGameProcessNames,
  defaultMangoHudDir,
  FRAME_WINDOW_MS
};
