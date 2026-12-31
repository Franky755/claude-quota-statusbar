// Usage dashboard webview: project totals built up from per-session costs.
const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizePath } = require('./autoResume');
const ledgerLib = require('./ledger');

const LABELS = [
  'dashTitle', 'dash7', 'dash30', 'dashAll', 'dashAllProjects', 'dashExport', 'menuRefresh', 'dashCost', 'dashTokens',
  'dashSessions', 'dashProjects', 'dashModels', 'dashDaily', 'dashPeak', 'dashEmpty', 'dashNote', 'dashUnpriced', 'dashArchived',
  'dashSession', 'dashProject', 'dashModel', 'dashRequests', 'dashLast', 'dashShare', 'tokIn', 'tokOut', 'tokCacheWrite',
  'tokCacheRead', 'costTotal', 'rowSession', 'rowWeekly'
];

let panel = null;
let state = null;

const safeJson = (value) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

function sinceDayFor(range, nowMs = Date.now()) {
  if (range === 'all') return '';
  const d = new Date(nowMs);
  d.setDate(d.getDate() - (Number(range) - 1));
  return ledgerLib.dayKey(d.getTime());
}

function buildView({ ledger, daily }, filter, nowMs = Date.now()) {
  const sinceDay = sinceDayFor(filter.range, nowMs);
  const all = ledgerLib.summarize(ledger, {});
  return {
    filter,
    today: ledgerLib.dayKey(nowMs),
    sinceDay,
    projectOptions: all.projects.map((p) => ({ dir: p.projectDir, name: p.project, path: p.path })),
    summary: ledgerLib.summarize(ledger, { sinceDay, projectDir: filter.project }),
    daily: (daily || []).filter((d) => !sinceDay || d.d >= sinceDay)
  };
}

function buildHtml(view, t, { nonce, cspSource }) {
  const labels = Object.fromEntries(LABELS.map((k) => [k, t(k)]));
  const css = fs.readFileSync(path.join(__dirname, 'media', 'dashboard.css'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'media', 'dashboard.js'), 'utf8');
  return `<!DOCTYPE html>
<html lang="${t.lang}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Claude Quota</title>
<style nonce="${nonce}">${css}</style>
</head>
<body>
<main id="app"></main>
<script type="application/json" id="data" nonce="${nonce}">${safeJson({ labels, locale: t.locale, view })}</script>
<script nonce="${nonce}">${js}</script>
</body>
</html>`;
}

async function exportCsv(view, t) {
  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(os.homedir(), `claude-usage-${view.today}.csv`)),
    filters: { CSV: ['csv'] }
  });
  if (!target) return;
  // The BOM makes Excel read Vietnamese, Japanese… titles as UTF-8
  await vscode.workspace.fs.writeFile(target, Buffer.from('\ufeff' + ledgerLib.toCsv(view.summary), 'utf8'));
  vscode.window.showInformationMessage(t('dashExported', path.basename(target.fsPath)));
}

// VS Code and Claude Code can disagree on the drive letter case on Windows
function findProject(projects, folders, platform = process.platform) {
  const open = new Set((folders || []).map((f) => normalizePath(f, platform)));
  return projects.find((p) => p.path && open.has(normalizePath(p.path, platform))) || null;
}

function open({ ledger, daily, t, folders, refresh }) {
  // Start on the project of this window when it has any history
  const here = findProject(ledgerLib.summarize(ledger, {}).projects, folders);
  state = { ledger, daily, t, refresh, filter: { range: '30', project: here ? here.projectDir : '' } };
  if (panel) {
    panel.reveal();
    panel.webview.html = render();
    return;
  }
  panel = vscode.window.createWebviewPanel('claudeQuotaDashboard', t('dashTitle'), vscode.ViewColumn.Active, {
    enableScripts: true,
    localResourceRoots: []
  });
  panel.onDidDispose(() => {
    panel = null;
    state = null;
  });
  panel.webview.onDidReceiveMessage(async (msg) => {
    if (!state || !msg) return;
    if (msg.type === 'filter') {
      if (['7', '30', 'all'].includes(msg.range)) state.filter.range = msg.range;
      if (typeof msg.project === 'string') state.filter.project = msg.project;
    } else if (msg.type === 'refresh') {
      let fresh;
      try {
        fresh = await state.refresh();
      } catch {
        // The caller has logged the cause; keep showing the previous numbers
        if (state) vscode.window.showErrorMessage(state.t('dashFailed'));
        return;
      }
      if (!state) return;
      Object.assign(state, fresh);
    } else if (msg.type === 'export') {
      try {
        await exportCsv(buildView(state, state.filter), state.t);
      } catch {
        vscode.window.showErrorMessage(state.t('dashFailed'));
      }
      return;
    } else {
      return;
    }
    if (panel) panel.webview.postMessage(buildView(state, state.filter));
  });
  panel.webview.html = render();
}

function render() {
  return buildHtml(buildView(state, state.filter), state.t, {
    nonce: crypto.randomBytes(16).toString('hex'),
    cspSource: panel.webview.cspSource
  });
}

module.exports = { open, buildView, buildHtml, findProject };
