// Bridge to Claude Code's documented status line feed. Claude Code pipes session JSON, including
// rate_limits, to the user's statusLine command; the bridge script saves a copy for this extension
// and then runs whatever status line the user already had.
const fs = require('fs');
const path = require('path');
const { readJsonFile, writeJsonAtomic } = require('./util');

const DATA_FILE = 'usage-statusbar-statusline.json';
const SCRIPT_FILE = 'usage-statusbar-statusline.sh';
const ORIGINAL_FILE = 'usage-statusbar-statusline-original.json';
const RESET_TOLERANCE_MS = 5 * 60 * 1000;

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function buildScript(dataPath, originalCommand) {
  const lines = [
    '#!/bin/sh',
    '# Written by the Claude Quota Status Bar extension. Remove it from the extension menu.',
    `f=${shellQuote(dataPath)}`,
    'input=$(cat)',
    '(umask 077; printf \'%s\' "$input" > "$f.$$" && mv -f "$f.$$" "$f") 2>/dev/null'
  ];
  if (originalCommand) lines.push('printf \'%s\' "$input" | {', originalCommand, '}');
  return lines.join('\n') + '\n';
}

// Throws when settings.json exists but cannot be parsed, so a hand-edited file is never overwritten
function loadSettings(settingsPath) {
  if (!fs.existsSync(settingsPath)) return {};
  const data = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('settings.json is not an object');
  return data;
}

function saveSettings(settingsPath, data) {
  // Follow a symlinked dotfile instead of replacing it
  const target = fs.existsSync(settingsPath) ? fs.realpathSync(settingsPath) : settingsPath;
  const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : 0o600;
  const tmp = `${target}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.renameSync(tmp, target);
}

const usesBridge = (settings) =>
  Boolean(settings.statusLine && String(settings.statusLine.command || '').includes(SCRIPT_FILE));

function isInstalled(claudeDir) {
  try {
    return usesBridge(loadSettings(path.join(claudeDir, 'settings.json')));
  } catch {
    return false;
  }
}

function install(claudeDir) {
  const settingsPath = path.join(claudeDir, 'settings.json');
  const settings = loadSettings(settingsPath);
  if (usesBridge(settings)) return;
  const original = settings.statusLine || null;
  const scriptPath = path.join(claudeDir, SCRIPT_FILE);
  fs.mkdirSync(claudeDir, { recursive: true });
  if (fs.existsSync(settingsPath)) fs.copyFileSync(settingsPath, `${settingsPath}.claude-quota.bak`);
  writeJsonAtomic(path.join(claudeDir, ORIGINAL_FILE), { statusLine: original });
  const originalCommand = original && typeof original.command === 'string' ? original.command : '';
  fs.writeFileSync(scriptPath, buildScript(path.join(claudeDir, DATA_FILE), originalCommand), { mode: 0o700 });
  settings.statusLine = { ...(original || {}), type: 'command', command: `sh ${shellQuote(scriptPath)}` };
  saveSettings(settingsPath, settings);
}

function uninstall(claudeDir) {
  const settingsPath = path.join(claudeDir, 'settings.json');
  const settings = loadSettings(settingsPath);
  if (usesBridge(settings)) {
    const saved = readJsonFile(path.join(claudeDir, ORIGINAL_FILE));
    if (saved && saved.statusLine) settings.statusLine = saved.statusLine;
    else delete settings.statusLine;
    saveSettings(settingsPath, settings);
  }
  for (const f of [SCRIPT_FILE, DATA_FILE, ORIGINAL_FILE]) fs.rmSync(path.join(claudeDir, f), { force: true });
}

// Returns { at, session, weekly } or null
function readSample(dataPath) {
  let at;
  try {
    at = fs.statSync(dataPath).mtimeMs;
  } catch {
    return null;
  }
  const data = readJsonFile(dataPath);
  const limits = data && data.rate_limits;
  if (!limits) return null;
  const bucket = (w) => {
    if (!w || !Number.isFinite(w.used_percentage) || !Number.isFinite(w.resets_at) || w.resets_at <= 0) return null;
    return {
      percent: Math.max(0, Math.min(100, Math.round(w.used_percentage))),
      resetsAt: new Date(w.resets_at * 1000).toISOString(),
      severity: 'normal'
    };
  };
  const session = bucket(limits.five_hour);
  const weekly = bucket(limits.seven_day);
  return session || weekly ? { at, session, weekly } : null;
}

// Every open session writes the feed, and an idle one repeats old numbers. Usage only grows within a
// window, so a lower percentage in the same window is stale and must not win.
function mergeSample(quota, sample, nowMs) {
  const next = { session: null, weekly: null, scoped: [], ...(quota || {}) };
  let changed = false;
  for (const kind of ['session', 'weekly']) {
    const b = sample && sample[kind];
    if (!b) continue;
    const reset = Date.parse(b.resetsAt);
    if (reset <= nowMs) continue;
    const cur = next[kind];
    const curReset = cur ? Date.parse(cur.resetsAt) : NaN;
    const sameWindow = Math.abs(reset - curReset) <= RESET_TOLERANCE_MS;
    const newer = !cur || !Number.isFinite(curReset) || curReset <= nowMs || reset > curReset + RESET_TOLERANCE_MS;
    if (sameWindow ? b.percent > cur.percent : newer) {
      next[kind] = sameWindow ? { ...cur, percent: b.percent } : b;
      changed = true;
    }
  }
  return { quota: changed ? next : quota, changed };
}

module.exports = { DATA_FILE, SCRIPT_FILE, buildScript, isInstalled, install, uninstall, readSample, mergeSample };
