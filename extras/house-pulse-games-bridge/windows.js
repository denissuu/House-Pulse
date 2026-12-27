'use strict';

const { execFile } = require('node:child_process');
const os = require('node:os');

// Informații statice (se schimbă rar): model CPU, RAM, placă video, calea Steam.
const STATIC_SCRIPT = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$cpuInfo = Get-CimInstance Win32_Processor | Select-Object -First 1
$dimm = @(Get-CimInstance Win32_PhysicalMemory)
$ddrMap = @{ 20 = 'DDR'; 21 = 'DDR2'; 22 = 'DDR2'; 24 = 'DDR3'; 26 = 'DDR4'; 27 = 'LPDDR'; 28 = 'LPDDR2'; 29 = 'LPDDR3'; 30 = 'LPDDR4'; 34 = 'DDR5'; 35 = 'LPDDR5' }
$memoryTypeCode = ($dimm | Where-Object { $_.SMBIOSMemoryType } | Select-Object -First 1).SMBIOSMemoryType
$memorySpeed = ($dimm | ForEach-Object { if ($_.ConfiguredClockSpeed -and $_.ConfiguredClockSpeed -gt 0) { [double]$_.ConfiguredClockSpeed } elseif ($_.Speed -and $_.Speed -gt 0) { [double]$_.Speed } else { $null } } | Where-Object { $null -ne $_ } | Measure-Object -Maximum).Maximum
$video = @(Get-CimInstance Win32_VideoController | Select-Object Name, AdapterRAM)
$steam = Get-ItemProperty -Path 'HKCU:\Software\Valve\Steam'
[pscustomobject]@{
  cpuInfo = if ($null -ne $cpuInfo) { [pscustomobject]@{
    name = ([string]$cpuInfo.Name).Trim()
    cores = [int]$cpuInfo.NumberOfCores
    threads = [int]$cpuInfo.NumberOfLogicalProcessors
    maxClock = [double]$cpuInfo.MaxClockSpeed
    currentClock = [double]$cpuInfo.CurrentClockSpeed
  } } else { $null }
  memoryInfo = [pscustomobject]@{
    type = if ($memoryTypeCode -and $ddrMap.ContainsKey([int]$memoryTypeCode)) { $ddrMap[[int]$memoryTypeCode] } else { $null }
    speed = if ($null -ne $memorySpeed) { [double]$memorySpeed } else { $null }
  }
  video = $video
  steamPath = if ($steam.SteamPath) { [string]$steam.SteamPath } else { $null }
} | ConvertTo-Json -Depth 4 -Compress
`;

// Snapshot rapid la fiecare tick: lista de procese (proiecție CIM, ~160ms),
// timpii CPU doar pentru procesele candidate Claude/Pi și RunningAppID din Steam.
const SNAPSHOT_SCRIPT = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$processes = @(Get-CimInstance -Query "SELECT ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,CreationDate FROM Win32_Process")
$assistantProcs = @(Get-Process -Name node,claude,claude-code,pi -ErrorAction SilentlyContinue | ForEach-Object {
  $cpuSeconds = $null
  try { $cpuSeconds = [double]$_.TotalProcessorTime.TotalSeconds } catch { }
  [pscustomobject]@{ processId = [int]$_.Id; cpuSeconds = $cpuSeconds }
})
$steam = Get-ItemProperty -Path 'HKCU:\Software\Valve\Steam'
[pscustomobject]@{
  steamAppId = if ($steam.RunningAppID) { [string]$steam.RunningAppID } else { $null }
  assistantProcs = $assistantProcs
  processes = @($processes | ForEach-Object {
    [pscustomobject]@{
      processId = [int]$_.ProcessId
      parentId = [int]$_.ParentProcessId
      name = [string]$_.Name
      path = [string]$_.ExecutablePath
      commandLine = [string]$_.CommandLine
      createdAt = if ($_.CreationDate) { ([DateTime]$_.CreationDate).ToUniversalTime().ToString('o') } else { $null }
    }
  })
} | ConvertTo-Json -Depth 5 -Compress
`;

const ICON_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$icon = [System.Drawing.Icon]::ExtractAssociatedIcon($env:HOUSE_ICON_PATH)
$source = $icon.ToBitmap()
$bitmap = New-Object System.Drawing.Bitmap 64, 64
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$graphics.DrawImage($source, 0, 0, 64, 64)
$stream = New-Object System.IO.MemoryStream
$bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
[Convert]::ToBase64String($stream.ToArray())
$stream.Dispose(); $graphics.Dispose(); $bitmap.Dispose(); $source.Dispose(); $icon.Dispose()
`;

function powershell(script, { timeout = 20_000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024, env
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(`PowerShell: ${stderr.trim() || error.message}`));
      else resolve(stdout.trim().replace(/^\uFEFF/, ''));
    });
  });
}

const STATIC_MAX_AGE = 10 * 60_000;
let staticInfo = null;
let staticInfoAt = 0;
let staticRefreshing = null;

async function loadStaticInfo() {
  try {
    const output = await powershell(STATIC_SCRIPT);
    return JSON.parse(output);
  } catch {
    return {};
  }
}

function ensureStaticInfo() {
  const stale = !staticInfo || Date.now() - staticInfoAt >= STATIC_MAX_AGE;
  if (stale && !staticRefreshing) {
    staticRefreshing = loadStaticInfo()
      .then(info => {
        staticInfo = { ...(staticInfo || {}), ...info };
        staticInfoAt = Date.now();
        return staticInfo;
      })
      .catch(() => staticInfo || {})
      .finally(() => { staticRefreshing = null; });
  }
  // Prima dată așteptăm datele statice; ulterior le reîmprospătăm în fundal.
  return staticInfo ? Promise.resolve(staticInfo) : staticRefreshing;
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

const previousAssistantCpu = new Map();

function attachAssistantCpu(processes, assistantProcs) {
  const now = Date.now();
  const logicalCpus = Math.max(1, os.cpus().length);
  const cpuByPid = new Map();
  for (const item of Array.isArray(assistantProcs) ? assistantProcs : []) {
    const pid = Number(item?.processId);
    const cpuSeconds = Number(item?.cpuSeconds);
    if (!Number.isFinite(pid) || !Number.isFinite(cpuSeconds)) continue;
    const previous = previousAssistantCpu.get(pid);
    if (previous && cpuSeconds >= previous.cpuSeconds && now > previous.at) {
      const percent = ((cpuSeconds - previous.cpuSeconds) * 1000 / (now - previous.at)) * 100 / logicalCpus;
      cpuByPid.set(pid, Math.max(0, percent));
    }
    previousAssistantCpu.set(pid, { cpuSeconds, at: now });
  }
  const alive = new Set();
  for (const process of Array.isArray(processes) ? processes : []) {
    const pid = Number(process.processId);
    alive.add(pid);
    process.cpu = cpuByPid.get(pid) || 0;
  }
  for (const pid of previousAssistantCpu.keys()) {
    if (!alive.has(pid)) previousAssistantCpu.delete(pid);
  }
}

const round3 = value => Number(value.toFixed(3));

async function readWindowsSnapshot() {
  if (process.platform !== 'win32') throw new Error('Agentul Windows poate rula doar pe Windows.');
  const staticsPromise = ensureStaticInfo();
  const cpuPromise = readCpuUsage();
  const output = await powershell(SNAPSHOT_SCRIPT);
  const statics = await staticsPromise;
  const dynamic = JSON.parse(output); // aruncă eroare dacă WMI a răspuns invalid
  const processes = Array.isArray(dynamic.processes) ? dynamic.processes : [];
  attachAssistantCpu(processes, dynamic.assistantProcs);
  const memoryTotal = os.totalmem() / 1024 ** 3;
  const memoryAvailable = os.freemem() / 1024 ** 3;
  return {
    cpuUsage: await cpuPromise,
    memoryTotal: round3(memoryTotal),
    memoryUsed: round3(Math.max(0, memoryTotal - memoryAvailable)),
    cpuInfo: statics.cpuInfo || null,
    memoryInfo: statics.memoryInfo || null,
    video: statics.video || [],
    steamAppId: dynamic.steamAppId || null,
    steamPath: statics.steamPath || null,
    processes
  };
}

async function extractIcon(executablePath) {
  if (!executablePath || process.platform !== 'win32') return null;
  try {
    const base64 = await powershell(ICON_SCRIPT, { timeout: 5000, env: { ...process.env, HOUSE_ICON_PATH: executablePath } });
    return /^[a-z0-9+/=]+$/i.test(base64) ? `data:image/png;base64,${base64}` : null;
  } catch {
    return null;
  }
}

module.exports = { readWindowsSnapshot, extractIcon, powershell };
