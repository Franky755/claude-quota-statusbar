const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');
const { promisify } = require('util');
const autoResume = require('./autoResume');
const dashboard = require('./dashboard');
const ledger = require('./ledger');
const statusline = require('./statusline');
const usage = require('./usage');
const { readJsonFile, writeJsonAtomic, acquireLock } = require('./util');

const { zeroBucket, freshTokens, estimateCostUsd, findModelPricing } = usage;

const USAGE_API_URL = 'https://api.anthropic.com/api/oauth/usage';
const USAGE_PAGE_URL = 'https://claude.ai/settings/usage';
const SPONSOR_URL = require('./package.json').sponsor.url;
const ANTHROPIC_BETA = 'oauth-2025-04-20';
const MACOS_KEYCHAIN_SERVICE = 'Claude Code-credentials';
const EXTENSION_ID = 'Franky755.claude-quota-statusbar';

const UI_TICK_MS = 15 * 1000;
const DEFAULT_API_TTL_MS = 60 * 1000;
const MANUAL_MIN_GAP_MS = 10 * 1000;
const FETCH_LOCK_MS = 10 * 1000;
const REQUEST_TIMEOUT_MS = 8 * 1000;
const MAX_STALE_QUOTA_MS = 30 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// With a live status line feed the API is only needed for model-scoped quotas
const STATUSLINE_LIVE_MS = 10 * 60 * 1000;
const STATUSLINE_API_TTL_MS = 5 * 60 * 1000;
const KEYCHAIN_RETRY_MS = 60 * 1000;
const DAILY_PEAK_MAX = 90;
const RESET_NOTICE_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const LEDGER_FIRST_SYNC_MS = 60 * 1000;
const LEDGER_SYNC_MS = 24 * 60 * 60 * 1000;
const TERMINAL_RETRY_MS = 60 * 1000;

// Usage history kept in the shared cache to project burn rate
const HISTORY_SAMPLE_GAP_MS = 5 * 60 * 1000;
const HISTORY_KEEP_MS = 26 * 60 * 60 * 1000;
const HISTORY_MAX = 400;
// Weekly percentages move in whole-percent steps, so they need a longer baseline to avoid noisy projections
const FORECAST_MIN_SPAN_MS = { session: 10 * 60 * 1000, weekly: 3 * 60 * 60 * 1000 };
const FORECAST_LOOKBACK_MS = { session: 2 * 60 * 60 * 1000, weekly: 24 * 60 * 60 * 1000 };
const RESET_MATCH_TOLERANCE_MS = 5 * 60 * 1000;

const NOTIFIED_KEEP_MS = 8 * 24 * 60 * 60 * 1000;
const LEVEL_RANK = { warning: 1, error: 2 };
const SIGNED_OUT_NOTICES = new Set(['noCredFile', 'noOauthToken']);

const SUPPORTED_LANGS = ['en', 'vi', 'zh-cn', 'ja', 'ko', 'es', 'pt-br', 'fr', 'de', 'ru'];
const DEFAULT_LANG = 'en';
const I18N_DIR = path.join(__dirname, 'i18n');

let logChannel = null;

function log(level, message) {
  if (!logChannel) return;
  try {
    if (typeof logChannel[level] === 'function') logChannel[level](message);
    else logChannel.appendLine(`[${level}] ${message}`);
  } catch {
    // Ignore logging failures
  }
}

const localeCache = new Map();
const translatorCache = new Map();

function loadLocale(lang) {
  if (localeCache.has(lang)) return localeCache.get(lang);
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(path.join(I18N_DIR, `${lang}.json`), 'utf8'));
  } catch {
    // Missing or broken locale file falls back to English per key
  }
  localeCache.set(lang, data);
  return data;
}

function getTranslator(lang) {
  const key = SUPPORTED_LANGS.includes(lang) ? lang : DEFAULT_LANG;
  if (translatorCache.has(key)) return translatorCache.get(key);
  const strings = loadLocale(key);
  const base = loadLocale(DEFAULT_LANG);
  const t = (id, ...args) => {
    const raw = typeof strings[id] === 'string' ? strings[id] : typeof base[id] === 'string' ? base[id] : id;
    if (!args.length) return raw;
    return raw.replace(/\{(\d+)\}/g, (m, i) => (args[i] !== undefined ? String(args[i]) : m));
  };
  t.lang = key;
  t.locale = strings._locale || base._locale || 'en-US';
  t.has = (id) => typeof strings[id] === 'string' || typeof base[id] === 'string';
  translatorCache.set(key, t);
  return t;
}

function getClaudeDir() {
  const custom = process.env.CLAUDE_CONFIG_DIR && process.env.CLAUDE_CONFIG_DIR.trim();
  return custom || path.join(os.homedir(), '.claude');
}

function matchSupportedLang(tag) {
  const lower = String(tag || '').toLowerCase().replace(/_/g, '-');
  if (!lower) return null;
  if (SUPPORTED_LANGS.includes(lower)) return lower;
  const primary = lower.split('-')[0];
  if (primary === 'zh') return 'zh-cn';
  if (primary === 'pt') return 'pt-br';
  return SUPPORTED_LANGS.includes(primary) ? primary : null;
}

function resolveLanguage(langSetting, vscodeLang = (vscode.env && vscode.env.language) || '', sysLocale) {
  if (langSetting && langSetting !== 'auto' && SUPPORTED_LANGS.includes(langSetting)) return langSetting;
  const fromVscode = matchSupportedLang(vscodeLang);
  if (fromVscode && fromVscode !== DEFAULT_LANG) return fromVscode;
  // VS Code ships in English by default, so a non-English OS locale is a stronger signal
  let sys = sysLocale;
  if (sys === undefined) {
    try {
      sys = Intl.DateTimeFormat().resolvedOptions().locale;
    } catch {
      sys = '';
    }
  }
  return matchSupportedLang(sys) || fromVscode || DEFAULT_LANG;
}

function getExtensionSettings() {
  const cfg = vscode.workspace && vscode.workspace.getConfiguration
    ? vscode.workspace.getConfiguration('claudeQuota')
    : null;
  const get = (k, def) => (cfg ? cfg.get(k, def) : def);

  const warn = Math.max(50, Math.min(99, Number(get('warningThreshold', 80)) || 80));
  const err = Math.max(warn, Math.min(100, Number(get('errorThreshold', 95)) || 95));
  const ttlSec = Math.max(30, Math.min(600, Number(get('refreshIntervalSeconds', 60)) || 60));

  return {
    lang: resolveLanguage(get('language', 'auto')),
    showScopedOnStatusBar: Boolean(get('showScopedOnStatusBar', false)),
    warningThreshold: warn,
    errorThreshold: err,
    apiTtlMs: ttlSec * 1000,
    alignment: get('alignment', 'right') === 'left' ? 'left' : 'right',
    notifications: Boolean(get('notifications', true)),
    clickAction: get('clickAction', 'menu') === 'refresh' ? 'refresh' : 'menu',
    format: String(get('statusBarFormat', '') || ''),
    showCostEstimate: Boolean(get('showCostEstimate', true)),
    hideWhenSignedOut: Boolean(get('hideWhenSignedOut', false)),
    autoResume: ['off', 'selected', 'all'].includes(get('autoResume', 'selected')) ? get('autoResume', 'selected') : 'selected',
    autoResumeMessage: String(get('autoResumeMessage', 'continue') || '').trim() || 'continue',
    autoResumeDelayMs: Math.max(0, Math.min(1800, Number(get('autoResumeDelaySeconds', 60)) || 0)) * 1000,
    autoResumeMaxAgeMs: Math.max(10, Math.min(1440, Number(get('autoResumeMaxAgeMinutes', 120)) || 120)) * 60 * 1000,
    autoResumeWeeklyCap: Math.max(10, Math.min(100, Number(get('autoResumeWeeklyCap', 95)) || 95)),
    autoResumeMaxPerDay: Math.max(1, Math.min(10, Number(get('autoResumeMaxPerDay', 3)) || 3)),
    notifyOnReset: Boolean(get('notifyOnReset', true)),
    forecastAlertMs: Math.max(0, Math.min(180, Number(get('forecastAlertMinutes', 30)) || 0)) * 60 * 1000
  };
}

const getProjectsRoot = () => path.join(getClaudeDir(), 'projects');
const collectLocalTokens = (nowMs = Date.now(), projectsRoot = getProjectsRoot()) =>
  usage.collectLocalTokens(nowMs, projectsRoot);

function fmtTokens(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(n);
}

function fmtUsd(n) {
  if (n > 0 && n < 0.01) return '<$0.01';
  return '$' + n.toFixed(2);
}

function clampPercent(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  return Math.max(0, Math.min(100, Math.round(val)));
}

function parseQuotaPayload(data, fallbackScopedLabel = 'Model') {
  if (!data || typeof data !== 'object') return null;

  const limits = Array.isArray(data.limits) ? data.limits : [];
  const sessionItem = limits.find((x) => x && (x.kind === 'session' || x.group === 'session'));
  const weeklyItem = limits.find((x) => x && x.kind === 'weekly_all');
  const scopedItems = limits.filter((x) => x && x.kind === 'weekly_scoped');

  const sessionPct = clampPercent(
    sessionItem ? sessionItem.percent : data.five_hour && data.five_hour.utilization
  );
  const weeklyPct = clampPercent(
    weeklyItem ? weeklyItem.percent : data.seven_day && data.seven_day.utilization
  );

  if (sessionPct === null && weeklyPct === null) return null;

  const session = sessionPct !== null ? {
    percent: sessionPct,
    resetsAt: (sessionItem && sessionItem.resets_at) || (data.five_hour && data.five_hour.resets_at) || null,
    severity: (sessionItem && sessionItem.severity) || 'normal'
  } : null;

  const weekly = weeklyPct !== null ? {
    percent: weeklyPct,
    resetsAt: (weeklyItem && weeklyItem.resets_at) || (data.seven_day && data.seven_day.resets_at) || null,
    severity: (weeklyItem && weeklyItem.severity) || 'normal'
  } : null;

  const scoped = [];
  if (scopedItems.length > 0) {
    for (const item of scopedItems) {
      const pct = clampPercent(item.percent);
      if (pct === null) continue;
      const rawName =
        (item.scope && item.scope.model && item.scope.model.display_name) ||
        (item.scope && item.scope.surface) ||
        fallbackScopedLabel;
      scoped.push({
        name: String(rawName),
        percent: pct,
        resetsAt: item.resets_at || null,
        severity: item.severity || 'normal'
      });
    }
  } else {
    // Legacy model sub-buckets fallback
    for (const [key, label] of [
      ['seven_day_fable', 'Fable'],
      ['seven_day_opus', 'Opus'],
      ['seven_day_sonnet', 'Sonnet']
    ]) {
      if (data[key] && typeof data[key].utilization === 'number') {
        const pct = clampPercent(data[key].utilization);
        if (pct !== null) {
          scoped.push({
            name: label,
            percent: pct,
            resetsAt: data[key].resets_at || null,
            severity: 'normal'
          });
        }
      }
    }
  }

  return { session, weekly, scoped };
}

function formatResetShort(resetsAtIso, nowMs = Date.now(), lang = DEFAULT_LANG) {
  const t = getTranslator(lang);
  if (!resetsAtIso) return '';
  const targetMs = Date.parse(resetsAtIso);
  if (!Number.isFinite(targetMs)) return '';
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return '';

  const unitMin = t('unitMin');
  const unitHour = t('unitHour');
  const unitDay = t('unitDay');
  const totalMins = Math.max(1, Math.ceil(diffMs / 60000));
  if (totalMins >= 1440) {
    return `${Math.floor(totalMins / 1440)}${unitDay}`;
  }
  if (totalMins >= 360) {
    const roundedHours = Math.round(totalMins / 60);
    return roundedHours >= 24 ? `1${unitDay}` : `${roundedHours}${unitHour}`;
  }
  if (totalMins >= 60) {
    const h = Math.floor(totalMins / 60);
    const m = totalMins % 60;
    return m === 0 ? `${h}${unitHour}` : `${h}${unitHour}${m}${unitMin}`;
  }
  return `${totalMins}${unitMin}`;
}

function formatTime(date, locale, withSeconds = false) {
  const opts = { hour: 'numeric', minute: '2-digit' };
  if (withSeconds) opts.second = '2-digit';
  try {
    return new Intl.DateTimeFormat(locale, opts).format(date);
  } catch {
    const pad = (n) => String(n).padStart(2, '0');
    const base = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    return withSeconds ? `${base}:${pad(date.getSeconds())}` : base;
  }
}

function formatClock(targetMs, nowMs = Date.now(), lang = DEFAULT_LANG) {
  const t = getTranslator(lang);
  const target = new Date(targetMs);
  const now = new Date(nowMs);
  const time = formatTime(target, t.locale);
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  if (sameDay) return `${time} ${t('todayWord')}`;
  let date;
  try {
    date = new Intl.DateTimeFormat(t.locale, { day: '2-digit', month: '2-digit' }).format(target);
  } catch {
    date = `${String(target.getDate()).padStart(2, '0')}/${String(target.getMonth() + 1).padStart(2, '0')}`;
  }
  return `${time} ${date}`;
}

// Returns { rel, clock } where clock is null when there is no concrete reset time
function formatResetParts(resetsAtIso, nowMs = Date.now(), lang = DEFAULT_LANG) {
  const t = getTranslator(lang);
  if (!resetsAtIso) return { rel: t('unknownReset'), clock: null };
  const targetMs = Date.parse(resetsAtIso);
  if (!Number.isFinite(targetMs)) return { rel: t('unknownReset'), clock: null };
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return { rel: t('resetting'), clock: null };

  const totalMins = Math.max(1, Math.ceil(diffMs / 60000));
  let rel;
  if (totalMins >= 1440) {
    const days = Math.floor(totalMins / 1440);
    const hours = Math.floor((totalMins % 1440) / 60);
    rel = hours > 0 ? t('afterDaysHours', days, hours) : t('afterDays', days);
  } else if (totalMins >= 60) {
    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    rel = mins > 0 ? t('afterHoursMins', hours, mins) : t('afterHours', hours);
  } else {
    rel = t('afterMins', totalMins);
  }
  return { rel, clock: formatClock(targetMs, nowMs, lang) };
}

function formatResetLong(resetsAtIso, nowMs = Date.now(), lang = DEFAULT_LANG) {
  const { rel, clock } = formatResetParts(resetsAtIso, nowMs, lang);
  return clock ? `${rel} *(${clock})*` : rel;
}

function renderBar(percent) {
  const filled = Math.max(0, Math.min(10, Math.round(percent / 10)));
  return '█'.repeat(filled) + '░'.repeat(10 - filled);
}

function quotaBuckets(quota) {
  if (!quota) return [];
  return [quota.session, quota.weekly, ...(quota.scoped || [])].filter(Boolean);
}

function maxPercent(quota) {
  let max = 0;
  for (const b of quotaBuckets(quota)) {
    if (typeof b.percent === 'number' && b.percent > max) max = b.percent;
  }
  return max;
}

function pickSeverityLevel(quota, warnPct = 80, errPct = 95) {
  if (!quota) return 'normal';
  const buckets = quotaBuckets(quota);
  if (buckets.some((b) => b.severity === 'critical' || b.severity === 'error')) return 'error';
  const maxPct = maxPercent(quota);
  if (maxPct >= errPct) return 'error';
  if (maxPct >= warnPct || buckets.some((b) => b.severity === 'warning')) return 'warning';
  return 'normal';
}

// Percentage points ahead (+) or behind (-) of spending the weekly quota evenly over 7 days
function computeWeeklyPace(weekly, nowMs = Date.now()) {
  if (!weekly || !weekly.resetsAt) return null;
  const left = Date.parse(weekly.resetsAt) - nowMs;
  if (!Number.isFinite(left) || left <= 0 || left > WEEK_MS) return null;
  return Math.round(weekly.percent - (1 - left / WEEK_MS) * 100);
}

function formatPace(pace, lang) {
  if (pace === null) return null;
  const t = getTranslator(lang);
  if (Math.abs(pace) < 2) return t('paceEven');
  return t(pace > 0 ? 'paceAhead' : 'paceBehind', Math.abs(pace));
}

function applyFormatTemplate(template, values) {
  return String(template)
    .replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(values, k) ? String(values[k]) : m))
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function formatStatusBarText(quota, localTokens, nowMs = Date.now(), opts = {}) {
  const lang = opts.lang || DEFAULT_LANG;
  const t = getTranslator(lang);

  if (!quota || (!quota.session && !quota.weekly)) {
    const { today, win } = localTokens;
    return `$(pulse) ${t('barSession')}: ${fmtTokens(freshTokens(win))} · ${t('barTodayFallback')}: ${fmtTokens(freshTokens(today))}`;
  }

  const level = pickSeverityLevel(quota, opts.warningThreshold, opts.errorThreshold);
  const icon = level === 'normal' ? '$(pulse)' : '$(warning)';
  const sessionReset = quota.session ? formatResetShort(quota.session.resetsAt, nowMs, lang) : '';
  const weeklyReset = quota.weekly ? formatResetShort(quota.weekly.resetsAt, nowMs, lang) : '';

  if (opts.format && opts.format.trim()) {
    return applyFormatTemplate(opts.format, {
      icon,
      session: quota.session ? quota.session.percent : '–',
      sessionReset,
      weekly: quota.weekly ? quota.weekly.percent : '–',
      weeklyReset,
      weeklyPace: ((p) => (p === null ? '' : `${p > 0 ? '+' : ''}${p}%`))(computeWeeklyPace(quota.weekly, nowMs)),
      scoped: (quota.scoped || []).map((s) => `${s.name} ${s.percent}%`).join(' · '),
      max: maxPercent(quota)
    });
  }

  const parts = [];
  if (quota.session) {
    parts.push(`${t('barSession')} ${quota.session.percent}%${sessionReset ? ' ↻' + sessionReset : ''}`);
  }
  if (quota.weekly) {
    parts.push(`${t('barWeekly')} ${quota.weekly.percent}%${weeklyReset ? ' ↻' + weeklyReset : ''}`);
  }
  if (opts.showScopedOnStatusBar && Array.isArray(quota.scoped)) {
    for (const s of quota.scoped) {
      parts.push(`${s.name} ${s.percent}%`);
    }
  }

  return `${icon} ${parts.join(' · ')}`;
}

function resolveNoticeText(noticeKey, noticeArg, lang = DEFAULT_LANG) {
  if (!noticeKey) return null;
  const t = getTranslator(lang);
  const id = `note.${noticeKey}`;
  if (!t.has(id)) return null;
  return t(id, noticeArg === null || noticeArg === undefined ? '' : noticeArg);
}

function appendHistory(history, quota, nowMs) {
  const list = Array.isArray(history)
    ? history.filter((h) => h && Number.isFinite(h.t) && h.t <= nowMs && nowMs - h.t <= HISTORY_KEEP_MS)
    : [];
  if (!quota) return list;
  const sample = {
    t: nowMs,
    s: quota.session ? quota.session.percent : null,
    sr: quota.session ? quota.session.resetsAt : null,
    w: quota.weekly ? quota.weekly.percent : null,
    wr: quota.weekly ? quota.weekly.resetsAt : null
  };
  if (quota.scoped && quota.scoped.length) {
    sample.m = Object.fromEntries(quota.scoped.map((b) => [b.name, [b.percent, b.resetsAt]]));
  }
  const scopedKey = (h) => JSON.stringify(Object.entries(h.m || {}).map(([name, v]) => [name, v[0]]));
  const last = list[list.length - 1];
  if (last && nowMs - last.t < HISTORY_SAMPLE_GAP_MS && last.s === sample.s && last.w === sample.w && scopedKey(last) === scopedKey(sample)) {
    return list;
  }
  list.push(sample);
  return list.slice(-HISTORY_MAX);
}

// Highest percentages seen per day, for the dashboard
function updateDailyPeaks(daily, quota, nowMs) {
  const list = Array.isArray(daily) ? daily.filter((d) => d && typeof d.d === 'string') : [];
  if (!quota) return list;
  const d = ledger.dayKey(nowMs);
  const prev = list.find((x) => x.d === d) || { d, s: null, w: null };
  const peak = (a, b) => (b && typeof b.percent === 'number' ? Math.max(a === null ? 0 : a, b.percent) : a);
  const next = { d, s: peak(prev.s, quota.session), w: peak(prev.w, quota.weekly) };
  return [...list.filter((x) => x.d !== d), next].sort((a, b) => (a.d < b.d ? -1 : 1)).slice(-DAILY_PEAK_MAX);
}

// Linear projection from the oldest sample in the same reset window
function computeForecast(history, kind, bucket, nowMs = Date.now()) {
  // kind is 'session', 'weekly' or 'scoped:<model>'
  if (!bucket || !bucket.resetsAt || !Array.isArray(history)) return null;
  if (bucket.percent >= 100) return null;
  const resetMs = Date.parse(bucket.resetsAt);
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null;

  const scopedName = kind.startsWith('scoped:') ? kind.slice(7) : null;
  const read = (h) => {
    if (scopedName !== null) return (h.m && h.m[scopedName]) || [];
    return kind === 'session' ? [h.s, h.sr] : [h.w, h.wr];
  };
  const base = kind === 'session' ? 'session' : 'weekly';
  const points = history.filter((h) => {
    if (!h || h.t > nowMs || h.t < nowMs - FORECAST_LOOKBACK_MS[base]) return false;
    const [pct, resetsAt] = read(h);
    if (typeof pct !== 'number') return false;
    const r = Date.parse(resetsAt);
    return Number.isFinite(r) && Math.abs(r - resetMs) <= RESET_MATCH_TOLERANCE_MS;
  });
  if (!points.length) return null;

  const oldest = points.reduce((a, b) => (b.t < a.t ? b : a));
  const span = nowMs - oldest.t;
  const delta = bucket.percent - read(oldest)[0];
  if (span < FORECAST_MIN_SPAN_MS[base] || delta <= 0) return null;

  const rate = delta / span;
  const hitMs = nowMs + (100 - bucket.percent) / rate;
  if (hitMs < resetMs) return { type: 'hit', atMs: hitMs };
  return { type: 'ok', percent: Math.min(100, Math.round(bucket.percent + rate * (resetMs - nowMs))) };
}

function formatForecast(forecast, nowMs, lang) {
  if (!forecast) return null;
  const t = getTranslator(lang);
  if (forecast.type === 'hit') return t('forecastHit', formatClock(forecast.atMs, nowMs, lang));
  return t('forecastOk', forecast.percent);
}

function buildTooltipMarkdown(quotaState, localTokens, nowMs = Date.now(), lang = DEFAULT_LANG, opts = {}) {
  const t = getTranslator(lang);
  const lines = [`**${t('tooltipTitle')}**`, ''];
  const quota = quotaState && quotaState.quota;
  const history = (quotaState && quotaState.history) || [];
  const notice = resolveNoticeText(
    quotaState && quotaState.noticeKey,
    quotaState && quotaState.noticeArg,
    lang
  );

  const row = (label, bucket, kind) => {
    const { rel, clock } = formatResetParts(bucket.resetsAt, nowMs, lang);
    const reset = clock ? `${t('resetsIn', rel)} *(${clock})*` : rel;
    lines.push(`- **${label}**: \`${renderBar(bucket.percent)}\` **${bucket.percent}%** — ${reset}`);
    const forecast = formatForecast(computeForecast(history, kind, bucket, nowMs), nowMs, lang);
    if (forecast) lines.push(`  - *${forecast}*`);
    const pace = kind === 'weekly' ? formatPace(computeWeeklyPace(bucket, nowMs), lang) : null;
    if (pace) lines.push(`  - *${pace}*`);
  };

  if (quota && (quota.session || quota.weekly)) {
    if (quota.session) row(t('rowSession'), quota.session, 'session');
    if (quota.weekly) row(t('rowWeekly'), quota.weekly, 'weekly');
    for (const s of quota.scoped || []) row(t('rowScoped', s.name), s, `scoped:${s.name}`);
    if (notice) {
      lines.push('', `*(${notice})*`);
    }
  } else {
    const reason = notice || t('offlineDefault');
    lines.push(`*(${reason} — ${t('fallbackSuffix')})*`);
  }

  const { today, win } = localTokens;
  const fmtBreakdown = (b) =>
    `${t('tokIn')} ${fmtTokens(b.input)} · ${t('tokOut')} ${fmtTokens(b.output)} · ${t('tokCacheWrite')} ${fmtTokens(b.cacheWrite)} · ${t('tokCacheRead')} ${fmtTokens(b.cacheRead)}`;

  lines.push(
    '',
    '---',
    `**${t('localHeader')}** *(${t('localHeaderHint')})*`,
    `- **${t('local5h')}**: **${fmtTokens(freshTokens(win))}** *(${fmtBreakdown(win)})*`,
    `- **${t('localToday')}**: **${fmtTokens(freshTokens(today))}** *(${fmtBreakdown(today)})*`
  );

  const models = Array.isArray(localTokens.byModel) ? localTokens.byModel : [];
  if (opts.showCost !== false && models.length > 0) {
    lines.push('', `**${t('modelHeader')}** *(${t('costHint')})*`);
    let total = 0;
    let priced = false;
    const sorted = [...models].sort((a, b) => freshTokens(b) - freshTokens(a));
    for (const m of sorted) {
      const cost = m.costUsd !== undefined ? m.costUsd : estimateCostUsd(m, m.model);
      if (cost !== null) {
        total += cost;
        priced = true;
      }
      const name = m.model.replace(/^claude-/, '');
      lines.push(`- \`${name}\`: **${fmtTokens(freshTokens(m))}**${cost !== null ? ` · ≈ ${fmtUsd(cost)}` : ''}`);
    }
    if (priced && sorted.length > 1) {
      lines.push(`- **${t('costTotal')}**: ≈ **${fmtUsd(total)}**`);
    }
  }

  const projects = Array.isArray(localTokens.byProject) ? localTokens.byProject : [];
  if (opts.showCost !== false && projects.length > 1) {
    lines.push('', `**${t('projectHeader')}**`);
    for (const p of [...projects].sort((a, b) => (b.costUsd || 0) - (a.costUsd || 0)).slice(0, 3)) {
      const cost = p.costUsd === null ? '' : ` · ≈ ${fmtUsd(p.costUsd)}`;
      lines.push(`- \`${truncate(p.name, 40).replace(/`/g, "'")}\`: **${fmtTokens(freshTokens(p))}**${cost}`);
    }
  }

  // Always say whether auto-resume is armed, so it can be checked before walking away
  const arMode = opts.autoResumeMode || 'off';
  const arSessions = opts.autoResumeSessions || [];
  const limited = arSessions.filter((s) => s.limit && s.limit.limited);
  if (arMode !== 'off' || limited.length > 0) {
    const status =
      arMode === 'all'
        ? t('autoResumeStatusAll')
        : arMode === 'selected'
          ? t('autoResumeStatusSelected', arSessions.filter((s) => s.willResume).length)
          : t('autoResumeStatusOff');
    lines.push('', `**${t('autoResumeHeader')}**: ${status}`);
    for (const s of limited) {
      const at = s.limit.resetsAtMs
        ? formatClock(s.limit.resetsAtMs + (s.willResume ? opts.autoResumeDelayMs || 0 : 0), nowMs, lang)
        : t('unknownReset');
      // Only custom messages are worth showing; the default "continue" is implied
      const msg = s.willResume && s.customMessage ? ` → \`${truncate(s.message, 60).replace(/`/g, "'")}\`` : '';
      lines.push(`- ${t(s.willResume ? 'autoResumeWaiting' : 'autoResumeNotSelected', s.name, at)}${msg}`);
    }
  }

  const stampTime = quotaState && quotaState.fetchedAt ? new Date(quotaState.fetchedAt) : new Date(nowMs);
  const stamp = formatTime(stampTime, t.locale, true);
  lines.push('', `*${t(opts.clickAction === 'refresh' ? 'footerRefresh' : 'footer', stamp)}*`);

  return lines.join('\n');
}

function truncate(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function markdownToPlain(md) {
  return md
    .split('\n')
    .filter((line) => line.trim() !== '---')
    .join('\n')
    .replace(/\*\*|\*|`/g, '')
    .trim();
}

function shouldHideItem(quotaState, settings) {
  if (!settings.hideWhenSignedOut) return false;
  const quota = quotaState && quotaState.quota;
  if (quota && (quota.session || quota.weekly)) return false;
  return SIGNED_OUT_NOTICES.has(quotaState && quotaState.noticeKey);
}

// Decides which buckets crossed a threshold, are about to run out, or have just reset, and have not
// been announced yet in this reset window.
function planNotifications(quota, notified, warnPct, errPct, nowMs = Date.now(), opts = {}) {
  const candidates = [];
  if (quota && quota.session) candidates.push({ id: 'session', bucket: quota.session });
  if (quota && quota.weekly) candidates.push({ id: 'weekly', bucket: quota.weekly });
  for (const s of (quota && quota.scoped) || []) {
    candidates.push({ id: `scoped:${s.name}`, name: s.name, bucket: s });
  }
  const isStale = (b) => Date.parse(b.resetsAt) <= nowMs;

  const next = {};
  const resets = [];
  for (const [key, entry] of Object.entries(notified || {})) {
    if (!entry || !LEVEL_RANK[entry.level]) continue;
    if (!Number.isFinite(entry.at) || nowMs - entry.at > NOTIFIED_KEEP_MS) continue;
    const resetMs = Date.parse(key.slice(key.lastIndexOf('|') + 1));
    if (Number.isFinite(resetMs) && resetMs <= nowMs) {
      const id = key.slice(0, key.lastIndexOf('|'));
      const c = candidates.find((x) => x.id === id);
      // Wait for numbers from the new window before announcing the reset
      if (c && isStale(c.bucket)) {
        next[key] = entry;
      } else if (!id.startsWith('forecast:') && nowMs - resetMs <= RESET_NOTICE_MAX_AGE_MS && (!c || c.bucket.percent < warnPct)) {
        resets.push({ id, name: c ? c.name : id.replace(/^scoped:/, '') });
      }
      continue;
    }
    next[key] = entry;
  }
  const pruned = Object.keys(next).length !== Object.keys(notified || {}).length;

  // The API reports the same reset with slightly different fractions of a second on each call
  const findKey = (id, resetsAt) => {
    const resetMs = Date.parse(resetsAt);
    const same = Object.keys(next).find((k) => {
      const cut = k.lastIndexOf('|');
      return k.slice(0, cut) === id && Math.abs(Date.parse(k.slice(cut + 1)) - resetMs) <= RESET_MATCH_TOLERANCE_MS;
    });
    return same || `${id}|${resetsAt || 'none'}`;
  };

  const due = [];
  for (const c of candidates) {
    if (isStale(c.bucket)) continue;
    const pct = c.bucket.percent;
    const level = pct >= errPct ? 'error' : pct >= warnPct ? 'warning' : null;
    const info = { id: c.id, name: c.name, percent: pct, resetsAt: c.bucket.resetsAt };
    if (level) {
      const key = findKey(c.id, c.bucket.resetsAt);
      if (!next[key] || LEVEL_RANK[next[key].level] < LEVEL_RANK[level]) {
        next[key] = { level, at: nowMs };
        due.push({ ...info, level });
      }
    }
    if (level !== 'error' && opts.forecastAlertMs) {
      const forecast = computeForecast(opts.history, c.id, c.bucket, nowMs);
      const key = findKey(`forecast:${c.id}`, c.bucket.resetsAt);
      if (forecast && forecast.type === 'hit' && forecast.atMs - nowMs <= opts.forecastAlertMs && !next[key]) {
        next[key] = { level: 'warning', at: nowMs };
        due.push({ ...info, level: 'warning', hitAtMs: forecast.atMs });
      }
    }
  }

  due.sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level] || b.percent - a.percent);
  return { due, resets, notified: next, changed: pruned || due.length > 0 };
}

function readSharedCache(cachePath) {
  return readJsonFile(cachePath);
}

function writeSharedCache(payload, cachePath) {
  writeJsonAtomic(cachePath, {
    fetchedAt: payload.fetchedAt || 0,
    backoffUntil: payload.backoffUntil || 0,
    noticeKey: payload.noticeKey || null,
    noticeArg: payload.noticeArg || null,
    quota: payload.quota || null,
    history: Array.isArray(payload.history) ? payload.history : [],
    daily: Array.isArray(payload.daily) ? payload.daily : [],
    observedAt: payload.observedAt || 0
  });
}

function parseCredentialJsonString(rawJson, nowMs) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const oauth = parsed && parsed.claudeAiOauth;
  const token = oauth && typeof oauth.accessToken === 'string' ? oauth.accessToken.trim() : '';
  if (!token) {
    return { token: null, noticeKey: 'noOauthToken' };
  }
  if (typeof oauth.expiresAt === 'number' && oauth.expiresAt > 0 && oauth.expiresAt <= nowMs) {
    return { token: null, noticeKey: 'tokenExpired' };
  }
  return { token, noticeKey: null };
}

const keychainMiss = { until: 0, result: null };

async function readOauthAccessToken(options = {}) {
  const {
    credPath = path.join(getClaudeDir(), '.credentials.json'),
    nowMs = Date.now(),
    platform = process.platform,
    execKeychain = async (...args) => (await promisify(execFile)(...args)).stdout,
    keychainState = keychainMiss,
    force = false
  } = options;

  // 1. Check standard dotfile (~/.claude/.credentials.json on Windows/Linux, or headless macOS fallback)
  let fileResult = null;
  try {
    fileResult = parseCredentialJsonString(await fs.promises.readFile(credPath, 'utf8'), nowMs);
  } catch {
    // Missing or unreadable; the macOS Keychain may still have it
  }
  if (fileResult && fileResult.token) return fileResult;

  // 2. Check macOS Keychain ('Claude Code-credentials'). An expired dotfile can be a leftover there.
  if (platform === 'darwin') {
    if (!force && keychainState.until > nowMs) return keychainState.result;
    let keychainResult = null;
    try {
      const secretOut = await execKeychain(
        '/usr/bin/security',
        ['find-generic-password', '-s', MACOS_KEYCHAIN_SERVICE, '-w'],
        { encoding: 'utf8', timeout: 3000 }
      );
      keychainResult = parseCredentialJsonString(String(secretOut || '').trim(), nowMs);
    } catch {
      // No such item, or access denied
    }
    if (keychainResult && keychainResult.token) return keychainResult;
    const miss = keychainResult || (fileResult && fileResult.noticeKey === 'tokenExpired' ? fileResult : null) ||
      { token: null, noticeKey: 'noCredFile' };
    // Do not spawn a process on every 15s tick while signed out
    keychainState.until = nowMs + KEYCHAIN_RETRY_MS;
    keychainState.result = miss;
    return miss;
  }

  if (fileResult && fileResult.noticeKey === 'tokenExpired') return fileResult;
  return { token: null, noticeKey: 'noCredFile' };
}

function requestUsageApi(token, requestImpl = https.request) {
  return new Promise((resolve) => {
    const url = new URL(USAGE_API_URL);
    if (url.protocol !== 'https:' || url.hostname !== 'api.anthropic.com') {
      resolve({ ok: false, status: 0, retryAfterSec: 60, noticeKey: 'badEndpoint' });
      return;
    }

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = requestImpl(
      USAGE_API_URL,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'anthropic-beta': ANTHROPIC_BETA,
          Accept: 'application/json'
        },
        timeout: REQUEST_TIMEOUT_MS
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 256 * 1024) body += chunk;
        });
        res.on('end', () => {
          const code = res.statusCode || 0;
          const retryHeader = Number.parseInt(String((res.headers && res.headers['retry-after']) || ''), 10);

          if (code === 200) {
            try {
              const quota = parseQuotaPayload(JSON.parse(body));
              if (quota) {
                finish({ ok: true, status: code, quota });
              } else {
                finish({ ok: false, status: code, retryAfterSec: 60, noticeKey: 'schemaChanged' });
              }
            } catch {
              finish({ ok: false, status: code, retryAfterSec: 60, noticeKey: 'unreadableBody' });
            }
            return;
          }

          if (code === 401 || code === 403) {
            finish({ ok: false, status: code, retryAfterSec: 60, noticeKey: 'unauthorized' });
            return;
          }

          if (code === 429) {
            const waitSec = Number.isFinite(retryHeader)
              ? Math.max(60, Math.min(900, retryHeader))
              : 180;
            finish({ ok: false, status: code, retryAfterSec: waitSec, noticeKey: 'rateLimited' });
            return;
          }

          finish({ ok: false, status: code, retryAfterSec: 45, noticeKey: 'serverBusy', noticeArg: code });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, status: 0, retryAfterSec: 30, noticeKey: 'timeout' });
    });

    req.on('error', () => {
      finish({ ok: false, status: 0, retryAfterSec: 30, noticeKey: 'networkError' });
    });

    req.end();
  });
}

// True only while a bucket's reset time has passed and we have not fetched since then,
// so a stale resets_at from the API cannot cause a fast-retry loop.
function hasPassedReset(quota, nowMs, fetchedAt = 0) {
  if (!quota) return false;
  const check = (b) => {
    if (!b || !b.resetsAt) return false;
    const t = Date.parse(b.resetsAt);
    return Number.isFinite(t) && t <= nowMs && (fetchedAt || 0) < t;
  };
  return check(quota.session) || check(quota.weekly);
}

let lastCredentialNotice = null;

async function fetchOrLoadQuota(options = {}) {
  const claudeDir = getClaudeDir();
  const {
    force = false,
    nowMs = Date.now(),
    apiTtlMs = DEFAULT_API_TTL_MS,
    credPath = path.join(claudeDir, '.credentials.json'),
    cachePath = path.join(claudeDir, 'usage-statusbar-cache.json'),
    statuslinePath = path.join(path.dirname(cachePath), statusline.DATA_FILE),
    platform = process.platform,
    execKeychain,
    requestImpl = https.request
  } = options;
  const lockPath = `${cachePath}.lock`;

  let cached = readSharedCache(cachePath) || {};
  let changed = false;

  // Numbers piped by Claude Code itself are newer than ours whenever a session is active
  const sample = statusline.readSample(statuslinePath);
  const sampleIsNew = sample && sample.at > Math.max(cached.fetchedAt || 0, cached.observedAt || 0) &&
    nowMs - sample.at <= MAX_STALE_QUOTA_MS;
  if (sampleIsNew) {
    const release = acquireLock(lockPath, FETCH_LOCK_MS);
    if (release) {
      cached = readSharedCache(cachePath) || {};
      const known = usableQuota(cached, nowMs);
      const merged = statusline.mergeSample(known, sample, nowMs);
      const quota = merged.quota || known;
      cached = {
        ...cached,
        quota: quota || cached.quota,
        observedAt: quota ? sample.at : cached.observedAt,
        history: merged.changed ? appendHistory(cached.history, quota, nowMs) : cached.history,
        daily: merged.changed ? updateDailyPeaks(cached.daily, quota, nowMs) : cached.daily
      };
      writeSharedCache(cached, cachePath);
      release();
      changed = merged.changed;
    }
  }

  const fetchedAt = cached.fetchedAt || 0;
  const quota = usableQuota(cached, nowMs);
  const history = Array.isArray(cached.history) ? cached.history : [];

  const fromCache = (extra = {}) => ({
    quota,
    lastKnownQuota: cached.quota || null,
    fetchedAt: Math.max(fetchedAt, cached.observedAt || 0) || null,
    noticeKey: cached.noticeKey || null,
    noticeArg: cached.noticeArg || null,
    history,
    daily: cached.daily || [],
    fresh: changed,
    ...extra
  });

  // A manual refresh may retry after a network error, but never against a rate limit
  if (cached.backoffUntil > nowMs && (!force || cached.noticeKey === 'rateLimited')) return fromCache();

  const resetDue = hasPassedReset(quota, nowMs, fetchedAt);
  const statuslineLive = sample && nowMs - sample.at <= STATUSLINE_LIVE_MS;
  const ttl = force || resetDue
    ? MANUAL_MIN_GAP_MS
    : statuslineLive ? Math.max(apiTtlMs, STATUSLINE_API_TTL_MS) : apiTtlMs;
  if (quota && nowMs - fetchedAt < ttl) return fromCache();

  const { token, noticeKey: credErr } = await readOauthAccessToken({ credPath, nowMs, platform, execKeychain, force });
  if (!token) {
    if (credErr !== lastCredentialNotice) log('warn', `No usable OAuth token (${credErr})`);
    lastCredentialNotice = credErr;
    return fromCache({ noticeKey: credErr, noticeArg: null });
  }
  lastCredentialNotice = null;

  const release = acquireLock(lockPath, FETCH_LOCK_MS);
  if (!release) return fromCache();
  try {
    // Another window may have finished a fetch between our cache read and taking the lock
    const latest = readSharedCache(cachePath);
    if (latest && (latest.fetchedAt || 0) > fetchedAt && latest.quota) {
      cached = latest;
      return fromCache({
        quota: latest.quota, fetchedAt: latest.fetchedAt, noticeKey: null, noticeArg: null, history: latest.history || []
      });
    }

    const res = await requestUsageApi(token, requestImpl);
    const doneMs = Date.now();

    if (res.ok) {
      const next = {
        fetchedAt: doneMs,
        observedAt: doneMs,
        quota: res.quota,
        history: appendHistory(history, res.quota, doneMs),
        daily: updateDailyPeaks(cached.daily, res.quota, doneMs)
      };
      writeSharedCache(next, cachePath);
      log('info', `Usage API HTTP 200: session ${res.quota.session ? res.quota.session.percent : '-'}%, weekly ${res.quota.weekly ? res.quota.weekly.percent : '-'}%`);
      return { ...next, lastKnownQuota: res.quota, noticeKey: null, noticeArg: null, fresh: true };
    }

    log('warn', `Usage API HTTP ${res.status || 'n/a'} (${res.noticeKey}); backing off ${res.retryAfterSec || 60}s`);
    const notice = { noticeKey: res.noticeKey, noticeArg: res.noticeArg || null };
    writeSharedCache({ ...cached, ...notice, backoffUntil: doneMs + (res.retryAfterSec || 60) * 1000 }, cachePath);
    return fromCache(notice);
  } finally {
    release();
  }
}

// The cached quota while it is recent enough to show. Model-scoped numbers only come from the API,
// so they expire on their own when just the status line feed is alive.
function usableQuota(cached, nowMs) {
  if (!cached || !cached.quota) return null;
  const apiFresh = nowMs - (cached.fetchedAt || 0) <= MAX_STALE_QUOTA_MS;
  if (apiFresh) return cached.quota;
  if (nowMs - (cached.observedAt || 0) > MAX_STALE_QUOTA_MS) return null;
  return { ...cached.quota, scoped: [] };
}

function applyStatusBarStyle(item, quota, settings) {
  const level = pickSeverityLevel(quota, settings.warningThreshold, settings.errorThreshold);
  if (level === 'error') {
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
  } else if (level === 'warning') {
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  } else {
    item.backgroundColor = undefined;
  }
}

function createBarItem(alignment) {
  const side =
    alignment === 'left'
      ? vscode.StatusBarAlignment.Left
      : vscode.StatusBarAlignment.Right;
  const priority = alignment === 'left' ? 100 : 1000;
  return vscode.window.createStatusBarItem(side, priority);
}

function activate(context) {
  logChannel = vscode.window.createOutputChannel
    ? vscode.window.createOutputChannel('Claude Quota', { log: true })
    : null;

  let settings = getExtensionSettings();
  let currentAlignment = settings.alignment;
  let item = createBarItem(currentAlignment);

  const claudeDir = getClaudeDir();
  const cachePath = path.join(claudeDir, 'usage-statusbar-cache.json');
  const notifiedPath = path.join(claudeDir, 'usage-statusbar-notified.json');
  const resumedPath = path.join(claudeDir, 'usage-statusbar-resumed.json');
  const ledgerPath = path.join(claudeDir, 'usage-statusbar-ledger.json');
  const SELECTED_KEY = 'autoResume.selectedSessions';
  const MESSAGES_KEY = 'autoResume.sessionMessages';

  let lastState = { quota: null, fetchedAt: null, noticeKey: null, noticeArg: null, history: [] };
  let lastTokens = { today: zeroBucket(), win: zeroBucket(), byModel: [] };
  let lastSessions = [];

  const getSelected = () => {
    const raw = context.globalState && context.globalState.get(SELECTED_KEY);
    return Array.isArray(raw) ? raw : [];
  };
  const getMessages = () => {
    const raw = context.globalState && context.globalState.get(MESSAGES_KEY);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  };
  const messageFor = (sessionId) =>
    autoResume.resolveResumeMessage(sessionId, getMessages(), settings.autoResumeMessage);

  const tooltipOpts = () => ({
    showCost: settings.showCostEstimate,
    clickAction: settings.clickAction,
    autoResumeSessions: lastSessions,
    autoResumeMode: settings.autoResume,
    autoResumeDelayMs: settings.autoResumeDelayMs
  });

  // Running Claude Code sessions whose working directory belongs to this window
  const scanSessions = async () => {
    const folders = ((vscode.workspace && vscode.workspace.workspaceFolders) || []).map((f) => f.uri.fsPath);
    if (!folders.length) return [];
    const running = await autoResume.listRunningSessions(claudeDir);
    const selected = new Set(getSelected());
    const out = [];
    for (const s of running) {
      if (!autoResume.isInsideFolders(s.cwd, folders)) continue;
      let limit = { limited: false };
      const transcript = await autoResume.findTranscript(claudeDir, s.sessionId);
      if (transcript) {
        try {
          limit = autoResume.parseLimitState(await autoResume.readTail(transcript));
        } catch {
          // Transcript rotated or unreadable; treat as not limited
        }
      }
      const willResume =
        settings.autoResume === 'all' || (settings.autoResume === 'selected' && selected.has(s.sessionId));
      const own = getMessages()[s.sessionId];
      const cliContinues = autoResume.cliContinuesItself(
        { ...s, limit },
        limit.limited && autoResume.readAutoContinueSetting(claudeDir, s.cwd)
      );
      out.push({ ...s, limit, cliContinues, willResume, message: messageFor(s.sessionId), customMessage: Boolean(own && own.trim()) });
    }
    return out;
  };

  const terminalRetryAt = new Map();
  const loggedHolds = new Map();

  const resumeSession = async (s, term) => {
    const t = getTranslator(settings.lang);
    const message = messageFor(s.sessionId);
    if (term) {
      // Esc closes the usage-limit menu if the CLI has it open, so the message cannot pick a menu row.
      // The pauses keep the TUI from reading Esc + text as Alt+key, and text + Enter as one paste.
      const pause = () => new Promise((resolve) => setTimeout(resolve, 300));
      term.sendText('\u001b', false);
      await pause();
      term.sendText(autoResume.toSingleLine(message), false);
      await pause();
      term.sendText('\r', false);
      log('info', `Auto-resume: sent resume message (${message.length} chars) to terminal session ${s.sessionId}`);
      vscode.window.showInformationMessage(t('resumedTerminal', s.name));
      return;
    }
    // The Claude Code panel has no public "send prompt" API; open the session with the prompt pre-filled
    await vscode.commands.executeCommand('claude-vscode.primaryEditor.open', s.sessionId, message);
    log('info', `Auto-resume: opened panel session ${s.sessionId} with prompt pre-filled`);
    vscode.window.showInformationMessage(t('resumedPanel', s.name, message));
  };

  // Records a resume before acting on it. The lock and re-read mean only one window can win.
  const claimResume = (s, nowMs) => {
    const release = acquireLock(`${resumedPath}.lock`, FETCH_LOCK_MS);
    if (!release) return false;
    try {
      const resumed = readJsonFile(resumedPath) || {};
      const key = autoResume.resumeKey(s);
      if (resumed[key]) return false;
      for (const [k, at] of Object.entries(resumed)) {
        if (!Number.isFinite(at) || nowMs - at > NOTIFIED_KEEP_MS) delete resumed[k];
      }
      resumed[key] = nowMs;
      writeJsonAtomic(resumedPath, resumed);
      return true;
    } finally {
      release();
    }
  };

  const runAutoResume = async (sessions, quota) => {
    const nowMs = Date.now();
    const { due, held } = autoResume.reviewAutoResume({
      sessions,
      mode: settings.autoResume,
      selected: getSelected(),
      resumed: readJsonFile(resumedPath) || {},
      quota,
      nowMs,
      delayMs: settings.autoResumeDelayMs,
      maxAgeMs: settings.autoResumeMaxAgeMs,
      weeklyCap: settings.autoResumeWeeklyCap,
      maxPerDay: settings.autoResumeMaxPerDay
    });
    for (const { session, reason } of held) {
      const key = autoResume.resumeKey(session);
      if (loggedHolds.get(key) === reason) continue;
      loggedHolds.set(key, reason);
      log('info', `Auto-resume: holding session ${session.sessionId} (${reason})`);
    }
    for (const s of due) {
      const key = autoResume.resumeKey(s);
      try {
        let term = null;
        if (s.entrypoint === 'cli') {
          if ((terminalRetryAt.get(key) || 0) > nowMs) continue;
          term = await autoResume.findTerminalForPid(s.pid, vscode.window.terminals || []);
          if (!term) {
            // Not claimed: the terminal may live in another window, or appear later
            if (!terminalRetryAt.has(key)) {
              log('warn', `Auto-resume: no terminal found for session ${s.sessionId} (pid ${s.pid})`);
              vscode.window.showWarningMessage(getTranslator(settings.lang)('resumeNoTerminal', s.name));
            }
            terminalRetryAt.set(key, nowMs + TERMINAL_RETRY_MS);
            continue;
          }
        }
        if (claimResume(s, nowMs)) await resumeSession(s, term);
      } catch (err) {
        log('error', `Auto-resume failed for ${s.sessionId}: ${err && err.message ? err.message : err}`);
      }
    }
  };

  const setAutoResumeMode = async (mode) => {
    if (settings.autoResume === mode) return;
    await vscode.workspace.getConfiguration('claudeQuota').update('autoResume', mode, vscode.ConfigurationTarget.Global);
    settings = getExtensionSettings();
  };

  // Step 1: one global choice. Only "pick sessions" leads to a second step.
  const manageAutoResume = async () => {
    const t = getTranslator(settings.lang);
    const current = (mode) => (settings.autoResume === mode ? ` ${t('autoResumeCurrent')}` : '');
    const modes = [
      { mode: 'all', label: `$(check-all) ${t('autoResumeModeAll')}${current('all')}`, detail: t('autoResumeModeAllDetail') },
      { mode: 'selected', label: `$(checklist) ${t('autoResumeModeSelected')}${current('selected')}`, detail: t('autoResumeModeSelectedDetail') },
      { mode: 'off', label: `$(circle-slash) ${t('autoResumeModeOffLabel')}${current('off')}` }
    ];
    const choice = await vscode.window.showQuickPick(modes, {
      title: t('autoResumeModeTitle'),
      placeHolder: t('autoResumePanelNote')
    });
    if (!choice) return;
    await setAutoResumeMode(choice.mode);
    if (choice.mode !== 'selected') {
      update(false);
      return;
    }
    await pickAutoResumeSessions();
  };

  const pickAutoResumeSessions = async () => {
    const t = getTranslator(settings.lang);
    lastSessions = await scanSessions();
    if (!lastSessions.length) {
      vscode.window.showInformationMessage(t('autoResumeNoSessions'));
      return;
    }
    const running = new Set((await autoResume.listRunningSessions(claudeDir)).map((s) => s.sessionId));
    const messages = {};
    for (const [id, msg] of Object.entries(getMessages())) {
      if (running.has(id)) messages[id] = msg;
    }

    // Tick + OK is the whole flow; the pencil button is an optional custom message per session
    const pickSessions = (picked) =>
      new Promise((resolve) => {
        const qp = vscode.window.createQuickPick();
        qp.canSelectMany = true;
        qp.placeholder = t('autoResumePickTitle');
        qp.items = lastSessions.map((s) => ({
          label: s.name,
          description: `${path.basename(s.cwd)} · ${s.entrypoint === 'cli' ? 'terminal' : 'panel'} · ${s.status}`,
          detail: [
            s.limit.limited && s.limit.resetsAtMs
              ? t('autoResumeLimited', formatClock(s.limit.resetsAtMs, Date.now(), settings.lang))
              : null,
            messages[s.sessionId] ? t('autoResumeMessageDetail', truncate(messages[s.sessionId], 80)) : null
          ].filter(Boolean).join(' · ') || undefined,
          buttons: [{ iconPath: new vscode.ThemeIcon('edit'), tooltip: t('autoResumeEditMessage') }],
          sessionId: s.sessionId
        }));
        qp.selectedItems = qp.items.filter((i) => picked.has(i.sessionId));
        let result = null;
        qp.onDidTriggerItemButton((e) => {
          result = { edit: e.item, picked: new Set(qp.selectedItems.map((i) => i.sessionId)) };
          qp.hide();
        });
        qp.onDidAccept(() => {
          result = { done: qp.selectedItems };
          qp.hide();
        });
        qp.onDidHide(() => {
          qp.dispose();
          resolve(result);
        });
        qp.show();
      });

    let picked = new Set(getSelected());
    let picks;
    for (;;) {
      const r = await pickSessions(picked);
      if (!r) return;
      if (r.done) {
        picks = r.done;
        break;
      }
      // Giving a session a message implies it should be resumed
      picked = r.picked;
      picked.add(r.edit.sessionId);
      const value = await vscode.window.showInputBox({
        title: t('autoResumeMessageTitle', r.edit.label),
        prompt: t('autoResumeMessagePrompt'),
        placeHolder: settings.autoResumeMessage,
        value: messages[r.edit.sessionId] || '',
        ignoreFocusOut: true
      });
      if (value === undefined) continue;
      if (!value.trim() || value.trim() === settings.autoResumeMessage) delete messages[r.edit.sessionId];
      else messages[r.edit.sessionId] = value.trim();
    }

    // Keep choices for sessions that are not open in this window
    const visible = new Set(lastSessions.map((s) => s.sessionId));
    const next = getSelected().filter((id) => !visible.has(id) && running.has(id));
    for (const p of picks) next.push(p.sessionId);
    await context.globalState.update(SELECTED_KEY, next);
    await context.globalState.update(MESSAGES_KEY, messages);

    update(false);
  };

  const render = (quotaState, localTokens, nowMs) => {
    const t = getTranslator(settings.lang);
    item.name = t('itemName');
    item.command = settings.clickAction === 'refresh' ? 'claudeQuota.refresh' : 'claudeQuota.showMenu';
    item.text = formatStatusBarText(quotaState.quota, localTokens, nowMs, settings);
    applyStatusBarStyle(item, quotaState.quota, settings);
    item.tooltip = new vscode.MarkdownString(
      buildTooltipMarkdown(quotaState, localTokens, nowMs, settings.lang, tooltipOpts())
    );
    if (shouldHideItem(quotaState, settings)) item.hide();
    else item.show();
  };

  try {
    const initialCache = readSharedCache(cachePath);
    const initialQuota =
      initialCache && initialCache.quota && Date.now() - (initialCache.fetchedAt || 0) <= MAX_STALE_QUOTA_MS
        ? initialCache.quota
        : null;
    lastState = {
      quota: initialQuota,
      fetchedAt: initialCache && initialCache.fetchedAt,
      noticeKey: initialCache && initialCache.noticeKey,
      noticeArg: initialCache && initialCache.noticeArg,
      history: (initialCache && initialCache.history) || []
    };
    render(lastState, lastTokens, Date.now());
  } catch {
    item.text = `$(pulse) ${getTranslator(settings.lang)('itemName')}`;
    item.show();
  }

  const showSpinner = () => {
    item.text = `$(sync~spin) ${getTranslator(settings.lang)('refreshing')}`;
  };

  const notifyThresholds = (quotaState) => {
    const t = getTranslator(settings.lang);
    const nowMs = Date.now();
    const { due, resets, notified, changed } = planNotifications(
      quotaState.quota,
      readJsonFile(notifiedPath) || {},
      settings.warningThreshold,
      settings.errorThreshold,
      nowMs,
      { history: quotaState.history, forecastAlertMs: settings.forecastAlertMs }
    );
    if (changed) writeJsonAtomic(notifiedPath, notified);

    const label = (d) =>
      d.id === 'session' ? t('rowSession') : d.id === 'weekly' ? t('rowWeekly') : t('rowScoped', d.name);
    if (settings.notifyOnReset && resets.length) {
      vscode.window.showInformationMessage(t('notifyReset', resets.map(label).join(', ')));
    }
    if (!due.length) return;

    const message = due
      .map((d) => {
        if (d.hitAtMs) return t('notifyForecast', label(d), d.percent, formatClock(d.hitAtMs, nowMs, settings.lang));
        const { rel, clock } = formatResetParts(d.resetsAt, nowMs, settings.lang);
        return t(d.level === 'error' ? 'notifyError' : 'notifyWarning', label(d), d.percent, clock ? `${rel} (${clock})` : rel);
      })
      .join(' ');
    const show = due[0].level === 'error' ? vscode.window.showErrorMessage : vscode.window.showWarningMessage;
    log('info', `Threshold alert: ${due.map((d) => `${d.id} ${d.percent}% (${d.hitAtMs ? 'forecast' : d.level})`).join(', ')}`);

    Promise.resolve(show(message, t('notifyOpenUsage'), t('notifyDisable'))).then((choice) => {
      if (choice === t('notifyOpenUsage')) {
        vscode.env.openExternal(vscode.Uri.parse(USAGE_PAGE_URL));
      } else if (choice === t('notifyDisable')) {
        vscode.workspace
          .getConfiguration('claudeQuota')
          .update('notifications', false, vscode.ConfigurationTarget.Global);
      }
    }, () => {});
  };

  let busy = false;
  let pending = null;
  const update = async (force = false) => {
    if (busy) {
      // Queue instead of dropping, so a click during a background tick still refreshes
      pending = pending === true || force;
      if (force) showSpinner();
      return;
    }
    busy = true;
    try {
      settings = getExtensionSettings();
      if (settings.alignment !== currentAlignment) {
        currentAlignment = settings.alignment;
        item.dispose();
        item = createBarItem(currentAlignment);
      }
      if (force) showSpinner();

      const localTokens = await collectLocalTokens();
      const quotaState = await fetchOrLoadQuota({
        force,
        apiTtlMs: settings.apiTtlMs
      });
      lastState = quotaState;
      lastTokens = localTokens;
      lastSessions = settings.autoResume === 'off' ? [] : await scanSessions();
      render(quotaState, localTokens, Date.now());

      if (quotaState.fresh && settings.notifications && quotaState.quota) {
        notifyThresholds(quotaState);
      }
      if (lastSessions.length) await runAutoResume(lastSessions, quotaState.lastKnownQuota);
    } catch (err) {
      log('error', `Update failed: ${err && err.message ? err.message : err}`);
      const t = getTranslator(settings.lang);
      item.text = `$(warning) ${t('itemName')}`;
      item.backgroundColor = undefined;
      item.tooltip = new vscode.MarkdownString(t('errReadFallback'));
      item.show();
    } finally {
      busy = false;
      if (pending !== null) {
        const nextForce = pending;
        pending = null;
        update(nextForce);
      }
    }
  };

  let syncing = null;
  const syncLedger = () => {
    if (!syncing) {
      syncing = ledger.syncLedger(ledgerPath, getProjectsRoot()).finally(() => {
        syncing = null;
      });
    }
    return syncing;
  };

  const openDashboard = async () => {
    const t = getTranslator(settings.lang);
    try {
      const data = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: t('dashLoading') },
        syncLedger
      );
      dashboard.open({
        ledger: data,
        daily: lastState.daily || [],
        t,
        folders: ((vscode.workspace && vscode.workspace.workspaceFolders) || []).map((f) => f.uri.fsPath),
        refresh: async () => {
          try {
            return { ledger: await syncLedger(), daily: lastState.daily || [] };
          } catch (err) {
            log('error', `Dashboard refresh failed: ${err && err.message ? err.message : err}`);
            throw err;
          }
        }
      });
    } catch (err) {
      log('error', `Dashboard failed: ${err && err.message ? err.message : err}`);
      vscode.window.showErrorMessage(t('dashFailed'));
    }
  };

  // Changes the user's Claude Code settings, so it always asks first
  const setupStatusline = async () => {
    const t = getTranslator(settings.lang);
    if (process.platform === 'win32') {
      vscode.window.showInformationMessage(t('slUnsupported'));
      return;
    }
    const installed = statusline.isInstalled(claudeDir);
    const action = t(installed ? 'slDisconnect' : 'slConnect');
    const choice = await vscode.window.showInformationMessage(
      t(installed ? 'slRemoveAsk' : 'slInstallAsk'),
      { modal: true },
      action
    );
    if (choice !== action) return;
    try {
      if (installed) statusline.uninstall(claudeDir);
      else statusline.install(claudeDir);
      log('info', `Status line bridge ${installed ? 'removed' : 'installed'}`);
      vscode.window.showInformationMessage(t(installed ? 'slRemoved' : 'slInstalled'));
    } catch (err) {
      log('error', `Status line setup failed: ${err && err.message ? err.message : err}`);
      vscode.window.showErrorMessage(t('slFailed'));
    }
  };

  const showMenu = async () => {
    const t = getTranslator(settings.lang);
    const items = [
      { id: 'refresh', label: `$(refresh) ${t('menuRefresh')}` },
      { id: 'dashboard', label: `$(graph) ${t('menuDashboard')}` },
      { id: 'usage', label: `$(link-external) ${t('menuUsagePage')}` },
      { id: 'autoResume', label: `$(debug-restart) ${t('menuAutoResume')}` },
      { id: 'statusline', label: `$(plug) ${t('menuStatusline')}` },
      { id: 'copy', label: `$(copy) ${t('menuCopy')}` },
      { id: 'settings', label: `$(gear) ${t('menuSettings')}` },
      { id: 'log', label: `$(output) ${t('menuLog')}` },
      { id: 'sponsor', label: `$(heart) ${t('menuSponsor')}` }
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: t('menuPlaceholder') });
    if (!pick) return;
    if (pick.id === 'refresh') {
      update(true);
    } else if (pick.id === 'usage') {
      vscode.env.openExternal(vscode.Uri.parse(USAGE_PAGE_URL));
    } else if (pick.id === 'sponsor') {
      vscode.env.openExternal(vscode.Uri.parse(SPONSOR_URL));
    } else if (pick.id === 'dashboard') {
      await openDashboard();
    } else if (pick.id === 'statusline') {
      await setupStatusline();
    } else if (pick.id === 'autoResume') {
      await manageAutoResume();
    } else if (pick.id === 'copy') {
      const md = buildTooltipMarkdown(lastState, lastTokens, Date.now(), settings.lang, tooltipOpts());
      const lines = markdownToPlain(md).split('\n');
      await vscode.env.clipboard.writeText(lines.slice(0, -1).join('\n').trim());
      vscode.window.showInformationMessage(t('copied'));
    } else if (pick.id === 'settings') {
      vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${EXTENSION_ID}`);
    } else if (pick.id === 'log' && logChannel) {
      logChannel.show(true);
    }
  };

  update(false);
  const timer = setInterval(() => update(false), UI_TICK_MS);

  // Keep the ledger ahead of Claude Code's transcript cleanup even if the dashboard is never opened
  const backgroundSync = () => {
    if (Date.now() - ledger.readLedger(ledgerPath).syncedAt < LEDGER_SYNC_MS) return;
    syncLedger().catch((err) => log('warn', `Ledger sync failed: ${err && err.message ? err.message : err}`));
  };
  const firstSync = setTimeout(backgroundSync, LEDGER_FIRST_SYNC_MS);
  const syncTimer = setInterval(backgroundSync, 60 * 60 * 1000);

  const configSub =
    vscode.workspace && vscode.workspace.onDidChangeConfiguration
      ? vscode.workspace.onDidChangeConfiguration((ev) => {
          if (!ev || !ev.affectsConfiguration || ev.affectsConfiguration('claudeQuota')) {
            update(false);
          }
        })
      : { dispose() {} };

  context.subscriptions.push(
    { dispose: () => item.dispose() },
    { dispose: () => clearInterval(timer) },
    { dispose: () => clearTimeout(firstSync) },
    { dispose: () => clearInterval(syncTimer) },
    configSub,
    vscode.commands.registerCommand('claudeQuota.refresh', () => update(true)),
    vscode.commands.registerCommand('claudeQuota.showMenu', showMenu),
    vscode.commands.registerCommand('claudeQuota.showLog', () => logChannel && logChannel.show(true)),
    vscode.commands.registerCommand('claudeQuota.manageAutoResume', manageAutoResume),
    vscode.commands.registerCommand('claudeQuota.openDashboard', openDashboard),
    vscode.commands.registerCommand('claudeQuota.setupStatusline', setupStatusline)
  );
  if (logChannel) context.subscriptions.push(logChannel);
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
  _internal: {
    SUPPORTED_LANGS,
    getTranslator,
    resolveLanguage,
    parseQuotaPayload,
    formatResetShort,
    formatResetLong,
    formatResetParts,
    formatClock,
    formatStatusBarText,
    buildTooltipMarkdown,
    pickSeverityLevel,
    readOauthAccessToken,
    fetchOrLoadQuota,
    collectLocalTokens,
    estimateCostUsd,
    findModelPricing,
    appendHistory,
    computeForecast,
    computeWeeklyPace,
    updateDailyPeaks,
    planNotifications,
    shouldHideItem,
    hasPassedReset,
    markdownToPlain
  }
};
