'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { vdfValues } = require('./games');

const CLK_TCK = 100;
const round3 = value => Number(Number(value).toFixed(3));
const round2 = value => Number(Number(value).toFixed(2));

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function readFileSafe(file) {
  try { return fs.readFileSync(file, 'utf8').trim(); }
  catch { return null; }
}

function parseCpuInfo(text) {
  const entries = [];
  for (const block of String(text || '').trim().split(/\n\s*\n/)) {
    const info = {};
    for (const line of block.split('\n')) {
      const separator = line.indexOf(':');
      if (separator === -1) continue;
      const key = line.slice(0, separator).trim();
      const value = line.slice(separator + 1).trim();
      if (key === 'processor') info.processor = value;
      else if ((key === 'model name' || key === 'Processor' || key === 'Hardware') && !info.model) info.model = value;
      else if (key === 'physical id') info.physicalId = value;
      else if (key === 'core id') info.coreId = value;
      else if (key === 'cpu cores') info.coresPerSocket = Number(value);
      else if (key === 'cpu MHz') info.mhz = Number(value);
    }
    if (info.processor !== undefined) entries.push(info);
  }
  const threads = entries.length || os.cpus().length || 1;
  const coreIds = new Set(entries.filter(entry => entry.physicalId !== undefined && entry.coreId !== undefined).map(entry => `${entry.physicalId}:${entry.coreId}`));
  let cores;
  if (coreIds.size) cores = coreIds.size;
  else {
    const sockets = new Set(entries.map(entry => entry.physicalId ?? '0')).size || 1;
    const perSocket = entries.find(entry => Number.isFinite(entry.coresPerSocket) && entry.coresPerSocket > 0)?.coresPerSocket;
    cores = perSocket ? perSocket * sockets : threads;
  }
  const mhzValues = entries.map(entry => entry.mhz).filter(Number.isFinite);
  return {
    model: entries.find(entry => entry.model)?.model || os.cpus()[0]?.model || 'CPU',
    cores,
    threads,
    mhzAverage: mhzValues.length ? mhzValues.reduce((sum, value) => sum + value, 0) / mhzValues.length : null
  };
}

function parseMeminfo(text) {
  const values = {};
  for (const line of String(text || '').split('\n')) {
    const match = /^(\w+):\s+(\d+)\s+kB/i.exec(line);
    if (match) values[match[1]] = Number(match[2]);
  }
  const toGb = value => (Number.isFinite(value) ? value / 1024 / 1024 : null);
  return {
    totalGb: toGb(values.MemTotal),
    availableGb: values.MemAvailable !== undefined ? toGb(values.MemAvailable) : toGb(values.MemFree)
  };
}

function parseClockTable(text) {
  const match = /(\d+(?:\.\d+)?)\s*Mhz[^\n]*\*/i.exec(String(text || ''));
  return match ? Number(match[1]) : null;
}

function parseNvidiaSmi(text) {
  const line = String(text || '').split('\n').map(item => item.trim()).find(Boolean);
  if (!line) return null;
  const fields = line.split(',').map(item => item.trim());
  if (fields.length < 7) return null;
  const [name, usage, used, total, temperature, clockCore, clockMemory] = fields;
  const usedMb = numberOrNull(used);
  const totalMb = numberOrNull(total);
  const temp = numberOrNull(temperature);
  return {
    name: name || 'NVIDIA GPU',
    usage: numberOrNull(usage),
    vramUsed: usedMb === null ? null : round2(usedMb / 1024),
    vramTotal: totalMb === null ? null : round2(totalMb / 1024),
    tempAverage: temp,
    tempHotspot: null,
    clockCore: numberOrNull(clockCore),
    clockMemory: numberOrNull(clockMemory)
  };
}

function parseDmidecodeMemory(text) {
  const typeMatch = /^\s*Type:\s*(DDR\d|LPDDR\d)\s*$/mi.exec(String(text || ''));
  const speeds = [...String(text || '').matchAll(/^\s*(?:Configured Memory Speed|Speed):\s*(\d+)\s*(?:MT\/s|MHz)?/gmi)]
    .map(match => Number(match[1]))
    .filter(value => Number.isFinite(value) && value > 0);
  return {
    type: typeMatch ? typeMatch[1].toUpperCase() : null,
    speed: speeds.length ? Math.max(...speeds) : null
  };
}

let memoryInfo = { type: null, speed: null };
let memoryInfoStarted = false;

function ensureMemoryInfo() {
  if (memoryInfoStarted) return;
  memoryInfoStarted = true;
  execFile('dmidecode', ['-t', 'memory'], { timeout: 2500, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
    if (!error && stdout) memoryInfo = parseDmidecodeMemory(stdout);
  });
}

function readCpuClock() {
  const base = '/sys/devices/system/cpu';
  let entries = [];
  try { entries = fs.readdirSync(base).filter(name => /^cpu\d+$/.test(name)); }
  catch { return { current: null, max: null }; }
  const currentValues = [];
  const maxValues = [];
  for (const entry of entries) {
    const current = numberOrNull(readFileSafe(path.join(base, entry, 'cpufreq', 'scaling_cur_freq')))
      ?? numberOrNull(readFileSafe(path.join(base, entry, 'cpufreq', 'cpuinfo_cur_freq')));
    if (current !== null && current > 0) currentValues.push(current / 1000);
    const max = numberOrNull(readFileSafe(path.join(base, entry, 'cpufreq', 'cpuinfo_max_freq')));
    if (max !== null && max > 0) maxValues.push(max / 1000);
  }
  return {
    current: currentValues.length ? currentValues.reduce((sum, value) => sum + value, 0) / currentValues.length : null,
    max: maxValues.length ? Math.max(...maxValues) : null
  };
}

let previousCpuSample = null;

function sampleCpuTimes() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    for (const value of Object.values(cpu.times)) total += value;
    idle += cpu.times.idle;
  }
  return { idle, total };
}

async function readCpuUsage() {
  if (!previousCpuSample) {
    previousCpuSample = sampleCpuTimes();
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  const current = sampleCpuTimes();
  const totalDelta = current.total - previousCpuSample.total;
  const idleDelta = current.idle - previousCpuSample.idle;
  previousCpuSample = current;
  if (totalDelta <= 0) return null;
  return Number((Math.max(0, Math.min(100, 100 * (1 - idleDelta / totalDelta)))).toFixed(1));
}

const previousProcessCpu = new Map();

async function readProcesses() {
  let entries = [];
  try { entries = await fs.promises.readdir('/proc'); }
  catch { return []; }
  const pids = entries.filter(entry => /^\d+$/.test(entry));
  const collected = await Promise.all(pids.map(async pidText => {
    const pid = Number(pidText);
    const directory = `/proc/${pidText}`;
    const [stat, cmdline, comm, exe] = await Promise.all([
      fs.promises.readFile(`${directory}/stat`, 'utf8').catch(() => null),
      fs.promises.readFile(`${directory}/cmdline`, 'utf8').catch(() => null),
      fs.promises.readFile(`${directory}/comm`, 'utf8').catch(() => null),
      fs.promises.readlink(`${directory}/exe`).catch(() => null)
    ]);
    if (!stat) return null;
    const closing = stat.lastIndexOf(')');
    if (closing < 0) return null;
    const rest = stat.slice(closing + 1).trim().split(/\s+/);
    const ppid = Number(rest[1]);
    const utime = Number(rest[11]);
    const stime = Number(rest[12]);
    const startTicks = Number(rest[19]);
    const parts = cmdline ? cmdline.split('\0').filter(Boolean) : [];
    const commandLine = parts.join(' ');
    const name = (comm || '').trim() || (parts[0] ? path.basename(parts[0]) : path.basename(exe || ''));
    const executable = exe || (parts[0] && parts[0].startsWith('/') ? parts[0] : '');
    const createdAt = Number.isFinite(startTicks)
      ? new Date(Date.now() - Math.max(0, os.uptime() - startTicks / CLK_TCK) * 1000).toISOString()
      : null;
    return {
      processId: pid,
      parentId: Number.isFinite(ppid) ? ppid : 0,
      name,
      path: executable,
      commandLine,
      createdAt,
      cpuTicks: (Number.isFinite(utime) ? utime : 0) + (Number.isFinite(stime) ? stime : 0)
    };
  }));
  const now = Date.now();
  const logicalCpus = Math.max(1, os.cpus().length || 1);
  const alive = new Set();
  const processes = [];
  for (const item of collected) {
    if (!item) continue;
    alive.add(item.processId);
    const previous = previousProcessCpu.get(item.processId);
    let cpu = 0;
    if (previous && item.cpuTicks >= previous.ticks && now > previous.at) {
      cpu = ((item.cpuTicks - previous.ticks) / CLK_TCK) / ((now - previous.at) / 1000) * 100 / logicalCpus;
    }
    previousProcessCpu.set(item.processId, { ticks: item.cpuTicks, at: now });
    const { cpuTicks, ...process } = item;
    process.cpu = Math.max(0, cpu);
    processes.push(process);
  }
  for (const pid of previousProcessCpu.keys()) {
    if (!alive.has(pid)) previousProcessCpu.delete(pid);
  }
  return processes;
}

let nvidiaMissing = false;

function readNvidiaGpu() {
  if (nvidiaMissing) return Promise.resolve(null);
  return new Promise(resolve => {
    execFile('nvidia-smi', [
      '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,clocks.current.graphics,clocks.current.memory',
      '--format=csv,noheader,nounits'
    ], { timeout: 1500 }, (error, stdout) => {
      if (error) {
        if (error.code === 'ENOENT') nvidiaMissing = true;
        resolve(null);
        return;
      }
      resolve(parseNvidiaSmi(stdout));
    });
  });
}

function readAmdGpu() {
  let cards = [];
  try { cards = fs.readdirSync('/sys/class/drm').filter(name => /^card\d+$/.test(name)); }
  catch { return null; }
  let best = null;
  for (const card of cards) {
    const device = path.join('/sys/class/drm', card, 'device');
    const vendor = readFileSafe(path.join(device, 'vendor'));
    if (!vendor || !/0x1002/i.test(vendor)) continue;
    const busy = numberOrNull(readFileSafe(path.join(device, 'gpu_busy_percent')));
    const vramUsedBytes = numberOrNull(readFileSafe(path.join(device, 'mem_info_vram_used')));
    const vramTotalBytes = numberOrNull(readFileSafe(path.join(device, 'mem_info_vram_total')));
    if (busy === null && vramTotalBytes === null) continue;
    let temperature = null;
    try {
      const hwmons = fs.readdirSync(path.join(device, 'hwmon')).filter(name => name.startsWith('hwmon'));
      for (const hwmon of hwmons) {
        const raw = numberOrNull(readFileSafe(path.join(device, 'hwmon', hwmon, 'temp1_input')));
        if (raw !== null) { temperature = Number((raw / 1000).toFixed(1)); break; }
      }
    } catch { /* fără hwmon */ }
    let name = readFileSafe(path.join(device, 'product_name')) || readFileSafe(path.join(device, 'label'));
    if (!name) {
      const pci = /PCI_ID=([0-9A-Fa-f:]+)/.exec(readFileSafe(path.join(device, 'uevent')) || '');
      name = pci ? `AMD GPU (${pci[1]})` : 'AMD GPU';
    }
    const gpu = {
      name,
      usage: busy !== null ? Math.max(0, Math.min(100, busy)) : null,
      vramUsed: vramUsedBytes === null ? null : round2(vramUsedBytes / 1024 ** 3),
      vramTotal: vramTotalBytes === null ? null : round2(vramTotalBytes / 1024 ** 3),
      tempAverage: temperature,
      tempHotspot: null,
      clockCore: parseClockTable(readFileSafe(path.join(device, 'pp_dpm_sclk'))),
      clockMemory: parseClockTable(readFileSafe(path.join(device, 'pp_dpm_mclk')))
    };
    if (!best || (gpu.vramTotal || 0) > (best.vramTotal || 0)) best = gpu;
  }
  return best;
}

async function readGpu() {
  return (await readNvidiaGpu()) || readAmdGpu();
}

const steamCache = { at: 0, manifests: new Map() };

function steamLibraries() {
  const home = os.homedir();
  const roots = [
    process.env.STEAM_ROOT,
    path.join(home, '.steam', 'steam'),
    path.join(home, '.local', 'share', 'Steam'),
    path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam')
  ].filter(Boolean).filter(root => { try { return fs.existsSync(root); } catch { return false; } });
  const libraries = new Set();
  for (const root of roots) {
    libraries.add(root);
    const vdf = readFileSafe(path.join(root, 'steamapps', 'libraryfolders.vdf'));
    if (vdf) for (const library of vdfValues(vdf, 'path')) libraries.add(library);
  }
  return [...libraries];
}

function loadSteamManifests() {
  const now = Date.now();
  if (now - steamCache.at < 60_000 && steamCache.manifests.size) return steamCache.manifests;
  const manifests = new Map();
  for (const library of steamLibraries()) {
    const steamapps = path.join(library, 'steamapps');
    let files = [];
    try { files = fs.readdirSync(steamapps).filter(name => /^appmanifest_\d+\.acf$/i.test(name)); }
    catch { continue; }
    for (const file of files) {
      const content = readFileSafe(path.join(steamapps, file));
      if (!content) continue;
      const appId = vdfValues(content, 'appid')[0] || /\d+/.exec(file)?.[0];
      const installDir = vdfValues(content, 'installdir')[0];
      if (appId && installDir) manifests.set(installDir.toLowerCase(), { appId, library });
    }
  }
  steamCache.at = now;
  steamCache.manifests = manifests;
  return manifests;
}

function detectSteamInfo(processes) {
  const manifests = loadSteamManifests();
  if (!manifests.size) return null;
  const entries = [...manifests.entries()];
  for (const process of processes) {
    const haystack = `${process.path || ''} ${process.commandLine || ''}`.replace(/\\/g, '/').toLowerCase();
    if (!haystack.includes('/steamapps/common/')) continue;
    for (const [installDir, info] of entries) {
      if (haystack.includes(`/steamapps/common/${installDir}/`)) return info;
    }
  }
  return null;
}

async function readLinuxSnapshot() {
  if (process.platform !== 'linux') throw new Error('Agentul Linux poate rula doar pe Linux.');
  ensureMemoryInfo();
  const cpuPromise = readCpuUsage();
  const [processes, gpu] = await Promise.all([readProcesses(), readGpu()]);
  const cpuUsage = await cpuPromise;
  const rawCpu = parseCpuInfo(readFileSafe('/proc/cpuinfo') || '');
  const clock = readCpuClock();
  const memory = parseMeminfo(readFileSafe('/proc/meminfo') || '');
  const totalGb = memory.totalGb ?? os.totalmem() / 1024 ** 3;
  const availableGb = memory.availableGb ?? os.freemem() / 1024 ** 3;
  const steam = detectSteamInfo(processes) || {};
  return {
    cpuUsage,
    memoryTotal: round3(totalGb),
    memoryUsed: round3(Math.max(0, totalGb - availableGb)),
    cpuInfo: {
      name: rawCpu.model,
      cores: rawCpu.cores,
      threads: rawCpu.threads,
      maxClock: clock.max ?? rawCpu.mhzAverage ?? null,
      currentClock: clock.current ?? rawCpu.mhzAverage ?? null
    },
    memoryInfo: { ...memoryInfo },
    video: gpu?.name ? [{ Name: gpu.name }] : [],
    gpu: gpu || null,
    steamAppId: steam.appId || null,
    steamPath: steam.library || null,
    processes
  };
}

async function extractIcon() {
  // Iconițele din executabile .exe nu se aplică pe Linux; regulile pot folosi câmpul "icon" (PNG/JPEG/WebP).
  return null;
}

module.exports = {
  readLinuxSnapshot,
  extractIcon,
  parseCpuInfo,
  parseMeminfo,
  parseClockTable,
  parseNvidiaSmi,
  parseDmidecodeMemory
};
