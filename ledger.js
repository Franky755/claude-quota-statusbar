// Per-session cost ledger. One entry per Claude Code session, split by day and model, so every
// project, day and model total is a plain sum of the same session rows.
// Claude Code deletes old transcripts, so entries are kept after their transcript is gone.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { readJsonFile, writeJsonAtomic, acquireLock } = require('./util');
const usage = require('./usage');

const LEDGER_VERSION = 1;
const LOCK_STALE_MS = 10 * 60 * 1000;
const TITLE_MAX = 80;
const FIELDS = ['input', 'output', 'cacheWrite', 'cacheWrite1h', 'cacheRead'];

const emptyCell = () => ({ input: 0, output: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0, requests: 0, costUsd: 0, unpriced: 0 });

function addCell(target, cell) {
  for (const k of FIELDS) target[k] += cell[k] || 0;
  target.requests += cell.requests || 0;
  target.costUsd += cell.costUsd || 0;
  target.unpriced += cell.unpriced || 0;
  return target;
}

function dayKey(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function cleanTitle(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > TITLE_MAX ? s.slice(0, TITLE_MAX - 1) + '…' : s;
}

// Returns { rank, title }; a name given by the user beats a generated one, which beats the first prompt
function titleFromRecord(o) {
  if (!o) return null;
  if (o.type === 'custom-title' && o.customTitle) return { rank: 3, title: cleanTitle(o.customTitle) };
  if (o.type === 'ai-title' && o.aiTitle) return { rank: 2, title: cleanTitle(o.aiTitle) };
  if (o.type === 'summary' && o.summary) return { rank: 2, title: cleanTitle(o.summary) };
  if (o.type === 'user' && !o.isMeta && !o.isSidechain && o.message) {
    const c = o.message.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? (c.find((x) => x && x.type === 'text') || {}).text : '';
    // Skip command wrappers and injected context such as <command-name>…
    if (text && !text.trim().startsWith('<')) return { rank: 1, title: cleanTitle(text) };
  }
  return null;
}

async function scanFile(filePath, onRecord, onTitle) {
  const input = fs.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let needPrompt = true;
  try {
    for await (const line of rl) {
      const r = usage.parseUsageLine(line);
      if (r) {
        onRecord(r);
        continue;
      }
      if (!onTitle) continue;
      const maybeTitle = line.includes('-title"') || line.includes('"summary"');
      if (!maybeTitle && !(needPrompt && line.includes('"user"'))) continue;
      try {
        const t = titleFromRecord(JSON.parse(line));
        if (t && t.title) {
          onTitle(t);
          needPrompt = false;
        }
      } catch {
        // Half-written line
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }
}

async function scanSessions(projectsRoot, previous = {}) {
  const files = await usage.listJsonl(projectsRoot, 0, []);
  // A forked session starts with a copy of the original's messages; the oldest file owns them. The time
  // of the last copied message is remembered, so they stay uncounted here once the original is deleted.
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.path < b.path ? -1 : 1));

  const unique = new Map();
  const sessions = new Map();
  let anonymous = 0;
  for (const f of files) {
    const { projectDir, sessionId } = usage.locateTranscript(projectsRoot, f.path);
    const id = `${projectDir}/${sessionId}`;
    if (!sessions.has(id)) sessions.set(id, { projectDir, sessionId, cwds: new Set(), titleRank: 0, title: '', copiedUntil: 0 });
    const knownCopies = (previous[id] && previous[id].copiedUntil) || 0;
    const s = sessions.get(id);
    const isMain = path.basename(f.path) === `${sessionId}.jsonl`;
    try {
      await scanFile(
        f.path,
        (r) => {
          if (r.cwd) s.cwds.add(r.cwd);
          const key = r.key === ':' ? `#${anonymous++}` : r.key;
          const kept = unique.get(key);
          if (r.ts <= knownCopies || (kept && kept.id !== id)) s.copiedUntil = Math.max(s.copiedUntil, r.ts, knownCopies);
          if (r.ts <= knownCopies) return;
          if (kept) usage.mergeDuplicate(kept, r);
          else unique.set(key, { ...r, cwd: '', id });
        },
        isMain
          ? (t) => {
              // Later titles of the same kind replace earlier ones, but the first prompt stays first
              if (t.rank > s.titleRank || (t.rank === s.titleRank && t.rank > 1)) Object.assign(s, { titleRank: t.rank, title: t.title });
            }
          : null
      );
    } catch {
      // Unreadable or deleted while scanning
    }
  }

  const cwdsByProject = new Map();
  for (const s of sessions.values()) {
    if (!cwdsByProject.has(s.projectDir)) cwdsByProject.set(s.projectDir, new Set());
    for (const c of s.cwds) cwdsByProject.get(s.projectDir).add(c);
  }

  const out = {};
  const entryFor = (id, ts) => {
    const s = sessions.get(id);
    out[id] = out[id] || {
      projectDir: s.projectDir,
      projectPath: usage.pickProjectPath(s.projectDir, cwdsByProject.get(s.projectDir)),
      sessionId: s.sessionId,
      title: s.title,
      firstTs: ts,
      lastTs: ts,
      ...(s.copiedUntil ? { copiedUntil: s.copiedUntil } : {}),
      days: {}
    };
    return out[id];
  };
  // A session holding nothing but copies still needs an entry to remember that
  for (const [id, s] of sessions) if (s.copiedUntil) entryFor(id, Infinity).lastTs = 0;
  for (const r of unique.values()) {
    if (!r.model) continue;
    const e = entryFor(r.id, r.ts);
    e.firstTs = Math.min(e.firstTs, r.ts);
    e.lastTs = Math.max(e.lastTs, r.ts);
    const day = (e.days[dayKey(r.ts)] = e.days[dayKey(r.ts)] || {});
    const cost = usage.requestCostUsd(r);
    day[r.model] = addCell(day[r.model] || emptyCell(), {
      ...r,
      requests: 1,
      costUsd: cost || 0,
      unpriced: cost === null ? 1 : 0
    });
  }
  return out;
}

function readLedger(ledgerPath) {
  const raw = readJsonFile(ledgerPath);
  return raw && raw.version === LEDGER_VERSION && raw.sessions && typeof raw.sessions === 'object'
    ? raw
    : { version: LEDGER_VERSION, syncedAt: 0, sessions: {} };
}

// Rebuilds every session still on disk and keeps the ones whose transcript was cleaned up
async function syncLedger(ledgerPath, projectsRoot, nowMs = Date.now()) {
  const release = acquireLock(`${ledgerPath}.lock`, LOCK_STALE_MS);
  if (!release) return readLedger(ledgerPath);
  try {
    const previous = readLedger(ledgerPath);
    const scanned = await scanSessions(projectsRoot, previous.sessions);
    const sessions = {};
    for (const [id, s] of Object.entries(previous.sessions)) {
      if (!scanned[id]) sessions[id] = { ...s, archived: true };
    }
    Object.assign(sessions, scanned);
    const ledger = { version: LEDGER_VERSION, syncedAt: nowMs, sessions };
    writeJsonAtomic(ledgerPath, ledger);
    return ledger;
  } finally {
    release();
  }
}

// Sums the ledger for an optional day range and project. Project and grand totals are added up from
// the session rows, so the three levels always agree.
function summarize(ledger, { sinceDay = '', projectDir = '' } = {}) {
  const sessions = [];
  const projects = new Map();
  const models = new Map();
  const days = new Map();
  const total = emptyCell();

  for (const s of Object.values((ledger && ledger.sessions) || {})) {
    if (projectDir && s.projectDir !== projectDir) continue;
    const sum = emptyCell();
    const own = new Map();
    for (const [day, byModel] of Object.entries(s.days || {})) {
      if (sinceDay && day < sinceDay) continue;
      for (const [model, cell] of Object.entries(byModel)) {
        addCell(sum, cell);
        for (const [map, key] of [[own, model], [models, model], [days, day]]) {
          if (!map.has(key)) map.set(key, emptyCell());
          addCell(map.get(key), cell);
        }
      }
    }
    if (!sum.requests) continue;
    const name = usage.projectName(s.projectPath, s.projectDir);
    sessions.push({
      sessionId: s.sessionId,
      title: s.title || s.sessionId.slice(0, 8),
      projectDir: s.projectDir,
      project: name,
      firstTs: s.firstTs,
      lastTs: s.lastTs,
      archived: Boolean(s.archived),
      models: [...own.entries()].map(([model, c]) => ({ model, ...c })).sort((a, b) => b.costUsd - a.costUsd),
      ...sum
    });
    if (!projects.has(s.projectDir)) {
      projects.set(s.projectDir, { projectDir: s.projectDir, project: name, path: s.projectPath, sessions: 0, ...emptyCell() });
    }
    const p = projects.get(s.projectDir);
    p.sessions += 1;
    addCell(p, sum);
  }
  for (const p of projects.values()) addCell(total, p);

  const byCost = (a, b) => b.costUsd - a.costUsd || usage.freshTokens(b) - usage.freshTokens(a);
  return {
    total,
    sessions: sessions.sort(byCost),
    projects: [...projects.values()].sort(byCost),
    models: [...models.entries()].map(([model, c]) => ({ model, ...c })).sort(byCost),
    days: [...days.entries()].map(([day, c]) => ({ day, ...c })).sort((a, b) => (a.day < b.day ? -1 : 1))
  };
}

function csvCell(value) {
  let s = String(value === null || value === undefined ? '' : value);
  // Titles are free text; stop spreadsheets from running them as formulas
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// One row per session and model, so a pivot by project reproduces the project total
function toCsv(summary) {
  const rows = [[
    'project', 'project_path', 'session_id', 'session_title', 'first_activity', 'last_activity', 'model', 'requests',
    'input_tokens', 'output_tokens', 'cache_write_tokens', 'cache_read_tokens', 'estimated_cost_usd'
  ]];
  const paths = new Map(summary.projects.map((p) => [p.projectDir, p.path]));
  for (const s of summary.sessions) {
    for (const m of s.models) {
      rows.push([
        s.project, paths.get(s.projectDir) || '', s.sessionId, s.title,
        new Date(s.firstTs).toISOString(), new Date(s.lastTs).toISOString(), m.model, m.requests,
        m.input, m.output, m.cacheWrite, m.cacheRead,
        m.unpriced === m.requests ? '' : Number(m.costUsd.toFixed(6))
      ]);
    }
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

module.exports = { scanSessions, readLedger, syncLedger, summarize, toCsv, dayKey, titleFromRecord };
