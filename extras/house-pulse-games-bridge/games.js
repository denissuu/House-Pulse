'use strict';

const fs = require('node:fs');
const path = require('node:path');

function vdfValues(content, key) {
  const expression = new RegExp(`"${key}"\\s+"((?:\\\\.|[^"])*)"`, 'gi');
  return [...content.matchAll(expression)].map(match => match[1].replace(/\\\\/g, '\\'));
}

async function readIfExists(file) {
  try { return await fs.promises.readFile(file, 'utf8'); }
  catch { return null; }
}

function processStart(process) {
  const timestamp = Date.parse(process?.createdAt || '');
  return Number.isFinite(timestamp) && timestamp <= Date.now() ? timestamp : Date.now();
}

function normalizedExecutable(value) {
  // Accept both separators: a rule written on Windows (or a snapshot copied from one) still matches on Linux.
  const name = String(value || '').split(/[\\/]/).pop();
  return name.toLowerCase().replace(/\.exe$/, '');
}

function executableName(process) {
  return normalizedExecutable(process.path || process.name || '');
}

function configuredGame(processes, rules) {
  for (const rule of rules) {
    if (!rule?.process || !rule?.name) continue;
    const aliases = [rule.process, ...(Array.isArray(rule.aliases) ? rule.aliases : [])].map(normalizedExecutable);
    const process = processes.find(item => aliases.includes(executableName(item)));
    if (process) return {
      id: `custom:${rule.process}:${process.processId}`, name: String(rule.name).slice(0, 100),
      process: process.path || process.name,
      iconFile: typeof rule.icon === 'string' && rule.icon.trim() ? rule.icon.trim() : null,
      iconPath: process.path, startedAt: processStart(process)
    };
  }
  return null;
}

function processInside(process, directory) {
  if (!process.path || !directory) return false;
  const normalize = value => path.resolve(value).replace(/[\\/]+$/, '').toLowerCase();
  return normalize(process.path).startsWith(`${normalize(directory)}${path.sep}`);
}

async function steamGame(snapshot) {
  const appId = String(snapshot.steamAppId || '');
  if (!/^\d+$/.test(appId) || appId === '0' || !snapshot.steamPath) return null;
  const libraries = [snapshot.steamPath];
  const libraryFile = await readIfExists(path.join(snapshot.steamPath, 'steamapps', 'libraryfolders.vdf'));
  if (libraryFile) libraries.push(...vdfValues(libraryFile, 'path'));
  for (const library of [...new Set(libraries)]) {
    const manifest = await readIfExists(path.join(library, 'steamapps', `appmanifest_${appId}.acf`));
    if (!manifest) continue;
    const name = vdfValues(manifest, 'name')[0];
    const installDir = vdfValues(manifest, 'installdir')[0];
    if (!name) continue;
    const gameDirectory = installDir ? path.join(library, 'steamapps', 'common', installDir) : null;
    const candidates = snapshot.processes.filter(process => processInside(process, gameDirectory));
    candidates.sort((a, b) => Date.parse(a.createdAt || '') - Date.parse(b.createdAt || ''));
    const process = candidates[0];
    return {
      id: `steam:${appId}`, name, process: process?.path || gameDirectory || `Steam App ${appId}`,
      iconPath: process?.path || null, startedAt: processStart(process)
    };
  }
  return { id: `steam:${appId}`, name: `Steam App ${appId}`, process: null, iconPath: null, startedAt: Date.now() };
}

async function detectGame(snapshot, rules = []) {
  return configuredGame(snapshot.processes || [], rules) || steamGame(snapshot);
}

module.exports = { detectGame, configuredGame, steamGame, vdfValues, processInside };
