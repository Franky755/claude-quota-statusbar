// Reads token usage from local Claude Code transcripts and prices it.
const fs = require('fs');
const path = require('path');
const PRICING = require('./pricing.json').models;

const WINDOW_5H_MS = 5 * 60 * 60 * 1000;

// Per-file read offset cache: each 15s tick only reads bytes appended since the last scan
const jsonlFileCache = new Map();

async function listJsonl(dir, sinceMs, out) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      await listJsonl(p, sinceMs, out);
    } else if (e.name.endsWith('.jsonl')) {
      try {
        const st = await fs.promises.stat(p);
        if (st.mtimeMs >= sinceMs) out.push({ path: p, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // Ignore transient file deletions
      }
    }
  }
  return out;
}

function parseUsageLine(line) {
  if (!line.includes('"usage"')) return null;
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  const u = o.message && o.message.usage;
  if (!u || !o.timestamp) return null;
  const ts = Date.parse(o.timestamp);
  if (!Number.isFinite(ts)) return null;
  const model = typeof o.message.model === 'string' ? o.message.model : '';
  return {
    key: (o.message.id || '') + ':' + (o.requestId || ''),
    ts,
    cwd: typeof o.cwd === 'string' ? o.cwd : '',
    model: model && !model.startsWith('<') ? model : '',
    input: u.input_tokens || 0,
    output: u.output_tokens || 0,
    cacheWrite: u.cache_creation_input_tokens || 0,
    cacheWrite1h: (u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens) || 0,
    cacheRead: u.cache_read_input_tokens || 0
  };
}

async function readRange(filePath, start, length) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const { bytesRead } = await fh.read(buf, read, length - read, start + read);
      if (!bytesRead) break;
      read += bytesRead;
    }
    return buf.subarray(0, read);
  } finally {
    await fh.close();
  }
}

async function readJsonlRecords(fileInfo) {
  const cached = jsonlFileCache.get(fileInfo.path);
  if (cached && cached.mtimeMs === fileInfo.mtimeMs && cached.size === fileInfo.size) {
    return cached.records;
  }
  // Logs are append-only; a shrunk file means it was rewritten, so parse from scratch
  const canAppend = cached && fileInfo.size >= cached.offset;
  const records = canAppend ? cached.records : [];
  let offset = canAppend ? cached.offset : 0;

  const length = fileInfo.size - offset;
  if (length > 0) {
    let buf;
    try {
      buf = await readRange(fileInfo.path, offset, length);
    } catch {
      return cached ? cached.records : [];
    }
    // Only consume complete lines so a half-written record (or split UTF-8 char) is re-read next tick
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl >= 0) {
      for (const line of buf.subarray(0, lastNl + 1).toString('utf8').split('\n')) {
        const r = parseUsageLine(line);
        if (r) records.push(r);
      }
      offset += lastNl + 1;
    }
  }

  jsonlFileCache.set(fileInfo.path, { mtimeMs: fileInfo.mtimeMs, size: fileInfo.size, offset, records });
  return records;
}

const zeroBucket = () => ({ input: 0, output: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0 });

function addToBucket(b, r) {
  b.input += r.input;
  b.output += r.output;
  b.cacheWrite += r.cacheWrite;
  b.cacheWrite1h += r.cacheWrite1h;
  b.cacheRead += r.cacheRead;
}

const freshTokens = (b) => b.input + b.output + b.cacheWrite;

function findModelPricing(model) {
  const id = String(model || '').toLowerCase();
  if (!id) return null;
  const hit = PRICING.find((p) => id.includes(p.match));
  if (!hit) return null;
  const { match, ...price } = hit;
  return price;
}

function priceWith(p, b) {
  const write1h = Math.min(b.cacheWrite1h || 0, b.cacheWrite || 0);
  const write5m = (b.cacheWrite || 0) - write1h;
  return (
    (b.input || 0) * p.input +
    (b.output || 0) * p.output +
    write5m * p.input * 1.25 +
    write1h * p.input * 2 +
    (b.cacheRead || 0) * p.cacheRead
  ) / 1e6;
}

// Prices an already summed bucket at standard rates
function estimateCostUsd(bucket, model) {
  const p = findModelPricing(model);
  return p ? priceWith(p, bucket) : null;
}

// Prices a single request, the only level at which long-prompt rates can be decided
function requestCostUsd(record) {
  const p = findModelPricing(record.model);
  if (!p) return null;
  const prompt = record.input + record.cacheWrite + record.cacheRead;
  return priceWith(p.long && prompt > p.long.over ? p.long : p, record);
}

// Claude Code writes one line per content block, all with the same message id. Early lines can
// carry a partial output count, so the line with the largest output is the final one.
function mergeDuplicate(kept, r) {
  if (r.output > kept.output) {
    for (const k of ['input', 'output', 'cacheWrite', 'cacheWrite1h', 'cacheRead']) kept[k] = r[k];
  }
}

// projects/<encoded cwd>/<sessionId>.jsonl, with subagents in <encoded cwd>/<sessionId>/...
function locateTranscript(projectsRoot, filePath) {
  const parts = path.relative(projectsRoot, filePath).split(path.sep);
  return { projectDir: parts[0], sessionId: (parts[1] || parts[0]).replace(/\.jsonl$/, '') };
}

// The encoded folder name is lossy, so take the real path from the records. A session may cd into
// subfolders: prefer the cwd that encodes to the folder name, else the shortest one.
function pickProjectPath(projectDir, cwds) {
  const list = [...cwds].filter(Boolean);
  const exact = list.find((c) => c.replace(/[^a-zA-Z0-9]/g, '-') === projectDir);
  return exact || list.sort((a, b) => a.length - b.length)[0] || '';
}

function projectName(projectPath, projectDir) {
  return String(projectPath || '').split(/[\\/]/).filter(Boolean).pop() || projectDir;
}

async function collectLocalTokens(nowMs = Date.now(), projectsRoot) {
  const startOfDay = new Date(nowMs);
  startOfDay.setHours(0, 0, 0, 0);
  const startOfDayMs = startOfDay.getTime();
  const winStartMs = nowMs - WINDOW_5H_MS;

  const files = await listJsonl(projectsRoot, Math.min(startOfDayMs, winStartMs), []);
  const activePaths = new Set();
  const unique = new Map();
  const cwds = new Map();
  let anonymous = 0;

  for (const fileInfo of files) {
    activePaths.add(fileInfo.path);
    const { projectDir } = locateTranscript(projectsRoot, fileInfo.path);
    if (!cwds.has(projectDir)) cwds.set(projectDir, new Set());
    for (const r of await readJsonlRecords(fileInfo)) {
      if (r.cwd) cwds.get(projectDir).add(r.cwd);
      if (r.ts < startOfDayMs && r.ts < winStartMs) continue;
      const key = r.key === ':' ? `#${anonymous++}` : r.key;
      const kept = unique.get(key);
      if (kept) mergeDuplicate(kept, r);
      else unique.set(key, { ...r, projectDir });
    }
  }

  const today = zeroBucket();
  const win = zeroBucket();
  const byModel = new Map();
  const byProject = new Map();
  const addPriced = (map, id, r) => {
    if (!map.has(id)) map.set(id, { ...zeroBucket(), costUsd: null });
    const b = map.get(id);
    addToBucket(b, r);
    const cost = requestCostUsd(r);
    if (cost !== null) b.costUsd = (b.costUsd || 0) + cost;
  };
  for (const r of unique.values()) {
    if (r.ts >= winStartMs) addToBucket(win, r);
    if (r.ts < startOfDayMs) continue;
    addToBucket(today, r);
    if (r.model) {
      addPriced(byModel, r.model, r);
      addPriced(byProject, r.projectDir, r);
    }
  }

  if (jsonlFileCache.size > activePaths.size + 50) {
    for (const k of jsonlFileCache.keys()) {
      if (!activePaths.has(k)) jsonlFileCache.delete(k);
    }
  }

  return {
    today,
    win,
    byModel: [...byModel.entries()].map(([model, b]) => ({ model, ...b })),
    byProject: [...byProject.entries()].map(([dir, b]) => ({
      dir,
      name: projectName(pickProjectPath(dir, cwds.get(dir) || []), dir),
      ...b
    }))
  };
}

module.exports = {
  listJsonl,
  parseUsageLine,
  zeroBucket,
  freshTokens,
  findModelPricing,
  estimateCostUsd,
  requestCostUsd,
  mergeDuplicate,
  locateTranscript,
  pickProjectPath,
  projectName,
  collectLocalTokens
};
