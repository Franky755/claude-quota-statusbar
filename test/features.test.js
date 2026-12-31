const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const vscodeMock = { env: { language: 'en' } };
const origLoad = Module._load;
Module._load = function (request) {
  return request === 'vscode' ? vscodeMock : origLoad.apply(this, arguments);
};

const x = require('../extension.js')._internal;
const ar = require('../autoResume.js');
const dashboard = require('../dashboard.js');
const ledger = require('../ledger.js');
const statusline = require('../statusline.js');
const usage = require('../usage.js');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const nowMs = Date.parse('2026-11-24T14:50:08.000Z');
const iso = (ms) => new Date(ms).toISOString();
const near = (a, b) => Math.abs(a - b) < 1e-9;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-quota-features-'));

function line({ id, ts, model = 'claude-opus-5-5', input = 0, output = 0, cwd }) {
  return JSON.stringify({
    timestamp: iso(ts), requestId: `req_${id}`, cwd,
    message: { id: `msg_${id}`, model, usage: { input_tokens: input, output_tokens: output } }
  }) + '\n';
}

const tests = {
  async 'credentials: Keychain fallback and cooldown'() {
    const credPath = path.join(tmpDir, 'expired.json');
    fs.writeFileSync(credPath, JSON.stringify({ claudeAiOauth: { accessToken: 'old', expiresAt: nowMs - 1 } }));
    const good = await x.readOauthAccessToken({
      credPath, nowMs, platform: 'darwin', keychainState: { until: 0 },
      execKeychain: () => JSON.stringify({ claudeAiOauth: { accessToken: 'fresh', expiresAt: nowMs + HOUR } })
    });
    assert.strictEqual(good.token, 'fresh', 'an expired dotfile must not hide a valid Keychain token');

    let calls = 0;
    const args = { credPath, platform: 'darwin', keychainState: { until: 0 }, execKeychain: () => { calls++; throw new Error('none'); } };
    assert.strictEqual((await x.readOauthAccessToken({ ...args, nowMs })).noticeKey, 'tokenExpired');
    await x.readOauthAccessToken({ ...args, nowMs: nowMs + 15000 });
    assert.strictEqual(calls, 1, 'a missing Keychain item is not looked up on every tick');
    await x.readOauthAccessToken({ ...args, nowMs: nowMs + 15000, force: true });
    assert.strictEqual(calls, 2, 'a manual refresh looks again');
  },

  async 'fetch: manual refresh respects 429, one window fetches'() {
    const credPath = path.join(tmpDir, 'cred.json');
    const cachePath = path.join(tmpDir, 'cache.json');
    const now = Date.now();
    fs.writeFileSync(credPath, JSON.stringify({ claudeAiOauth: { accessToken: 't', expiresAt: now + HOUR } }));
    const quota = { session: { percent: 36, resetsAt: iso(now + HOUR) }, weekly: null, scoped: [] };
    let calls = 0;
    const requestImpl = () => {
      calls++;
      const req = new (require('events').EventEmitter)();
      req.destroy = () => {};
      req.end = () => setImmediate(() => req.emit('error', new Error('offline')));
      return req;
    };
    const run = (o) => x.fetchOrLoadQuota({ credPath, cachePath, platform: 'linux', requestImpl, ...o });
    const cache = { fetchedAt: now - 5 * MIN, backoffUntil: now + 5 * MIN, noticeKey: 'rateLimited', quota };
    fs.writeFileSync(cachePath, JSON.stringify(cache));
    await run({ force: true });
    assert.strictEqual(calls, 0, 'a manual refresh must not break a 429 backoff');
    fs.writeFileSync(cachePath, JSON.stringify({ ...cache, noticeKey: 'networkError' }));
    await run({ force: true });
    assert.strictEqual(calls, 1, 'it may retry after a network error');
    fs.writeFileSync(cachePath, JSON.stringify({ ...cache, backoffUntil: 0 }));
    fs.writeFileSync(`${cachePath}.lock`, 'other window');
    assert.strictEqual((await run({})).quota.session.percent, 36);
    assert.strictEqual(calls, 1, 'only the window holding the lock fetches');
    fs.utimesSync(`${cachePath}.lock`, 1, 1);
    await run({});
    assert.strictEqual(calls, 2, 'a lock left by a crashed window expires');
    assert.ok(!fs.existsSync(`${cachePath}.lock`));
  },

  async 'pricing: current models, long prompts, streamed duplicates'() {
    assert.deepStrictEqual(usage.findModelPricing('claude-opus-5-6'), { input: 4, output: 20, cacheRead: 0.2 });
    assert.deepStrictEqual(usage.findModelPricing('claude-fable-5-2'), { input: 8, output: 40, cacheRead: 0.2 });
    assert.deepStrictEqual(usage.findModelPricing('claude-sonnet-5-6'), { input: 2, output: 10, cacheRead: 0.1 });
    assert.strictEqual(usage.findModelPricing('claude-mythos-5-1').cacheRead, 0.25);
    const haiku = (input) => usage.requestCostUsd({ model: 'claude-haiku-5-5', input, output: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0 });
    assert.ok(near(haiku(100000), 0.01) && near(haiku(200000), 0.1), 'long Haiku 5.5 prompts use the higher tier');

    const root = path.join(tmpDir, 'stream');
    const ts = Date.now();
    fs.mkdirSync(path.join(root, 'p'), { recursive: true });
    fs.writeFileSync(path.join(root, 'p', 's.jsonl'), line({ id: 1, ts, input: 5, output: 2 }) + line({ id: 1, ts, input: 5, output: 900 }));
    const { win } = await x.collectLocalTokens(ts, root);
    assert.deepStrictEqual([win.input, win.output], [5, 900], 'the final streamed line wins over partial ones');
  },

  'alerts: jitter, reset notice, forecast'() {
    const resetsAt = iso(nowMs + 2 * HOUR);
    const q = (percent, at = resetsAt) => ({ session: { percent, resetsAt: at }, weekly: null, scoped: [] });
    const plan = (quota, notified, now = nowMs, opts) => x.planNotifications(quota, notified, 80, 95, now, opts);
    const first = plan(q(97), {});
    assert.strictEqual(first.due.length, 1);
    assert.strictEqual(plan(q(97, iso(nowMs + 2 * HOUR + 400)), first.notified).due.length, 0, 'sub-second reset jitter does not repeat alerts');

    const later = nowMs + 3 * HOUR;
    const stale = plan(q(97), first.notified, later);
    assert.deepStrictEqual([stale.due.length, stale.resets.length], [0, 0], 'numbers from the old window are neither alerted nor announced');
    const renewed = q(1, iso(nowMs + 7 * HOUR));
    const after = plan(renewed, stale.notified, later);
    assert.deepStrictEqual(after.resets.map((r) => r.id), ['session']);
    assert.strictEqual(after.changed, true);
    assert.strictEqual(plan(renewed, after.notified, later).resets.length, 0, 'a reset is announced once');

    const history = x.appendHistory([], q(20), nowMs - HOUR);
    const opts = { history, forecastAlertMs: 30 * MIN };
    const soon = plan(q(78), {}, nowMs, opts);
    assert.ok(soon.due.length === 1 && soon.due[0].hitAtMs > nowMs, 'warns below the threshold when the pace is too fast');
    assert.strictEqual(plan(q(78), soon.notified, nowMs + MIN, opts).due.length, 0);
    assert.strictEqual(plan(q(78), {}, nowMs, { history, forecastAlertMs: 0 }).due.length, 0);
  },

  'weekly pace, model forecast, daily peaks'() {
    const resetsAt = iso(nowMs + 3.5 * 24 * HOUR);
    assert.strictEqual(x.computeWeeklyPace({ percent: 62, resetsAt }, nowMs), 12);
    assert.strictEqual(x.computeWeeklyPace({ percent: 62, resetsAt: null }, nowMs), null);
    assert.strictEqual(
      x.formatStatusBarText({ weekly: { percent: 62, resetsAt } }, null, nowMs, { lang: 'en', format: '{weekly}% {weeklyPace}' }), '62% +12%'
    );
    const fable = (percent) => ({ session: null, weekly: null, scoped: [{ name: 'Fable', percent, resetsAt }] });
    const history = x.appendHistory([], fable(10), nowMs - 10 * HOUR);
    assert.strictEqual(x.computeForecast(history, 'scoped:Fable', fable(30).scoped[0], nowMs).type, 'hit');
    assert.strictEqual(x.computeForecast(history, 'scoped:Opus', fable(30).scoped[0], nowMs), null);
    let daily = x.updateDailyPeaks([], { session: { percent: 97 }, weekly: { percent: 50 } }, nowMs);
    daily = x.updateDailyPeaks(daily, { session: { percent: 1 }, weekly: { percent: 51 } }, nowMs);
    assert.deepStrictEqual([daily.length, daily[0].s, daily[0].w], [1, 97, 51]);
  },

  'auto-resume: safety holds'() {
    const session = { sessionId: 'a', status: 'idle', limit: { limited: true, resetsAtMs: nowMs - 5 * MIN, limitType: 'five_hour' } };
    const review = (over, sess = {}) => {
      const res = ar.reviewAutoResume({
        sessions: [{ ...session, ...sess }], mode: 'all', selected: ['a'], resumed: {}, nowMs, delayMs: MIN,
        quota: { session: { percent: 3 }, weekly: { percent: 40 } }, ...over
      });
      return res.due.length ? 'due' : (res.held[0] || {}).reason;
    };
    const future = iso(nowMs + 48 * HOUR);
    const past = iso(nowMs - MIN);
    assert.strictEqual(review({}), 'due');
    assert.strictEqual(review({ nowMs: nowMs + 72 * HOUR }), 'tooOld', 'abandoned sessions stay asleep');
    assert.strictEqual(review({ quota: null }), 'quotaUnknown');
    assert.strictEqual(review({ quota: { session: { percent: 0 }, weekly: { percent: 100, resetsAt: future } } }), 'weeklyExhausted');
    assert.strictEqual(review({ weeklyCap: 90, quota: { session: { percent: 0 }, weekly: { percent: 92, resetsAt: future } } }), 'weeklyCap');
    assert.strictEqual(
      review({ quota: { session: { percent: 100, resetsAt: past }, weekly: { percent: 40, resetsAt: future } } }), 'due',
      'last known numbers from before the reset still allow a resume'
    );
    const resumed = Object.fromEntries([1, 2, 3].map((n) => [`a|${n}`, nowMs - n * 5 * HOUR]));
    assert.strictEqual(review({ maxPerDay: 3, resumed }), 'maxPerDay');
    assert.strictEqual(review({ maxPerDay: 4, resumed }), 'due');

    const cli = (version, extra = {}) => ({ entrypoint: 'cli', limit: { limited: true, version, resetsAtMs: nowMs, limitedAt: nowMs - HOUR, ...extra } });
    assert.strictEqual(ar.cliContinuesItself(cli('2.1.234')), true);
    assert.strictEqual(ar.cliContinuesItself(cli('2.1.233')), false);
    assert.strictEqual(ar.cliContinuesItself(cli(null)), false);
    assert.strictEqual(ar.cliContinuesItself(cli('2.1.300'), false), false, 'switched off in Claude Code settings');
    assert.strictEqual(ar.cliContinuesItself(cli('2.1.300', { limitedAt: nowMs - 48 * HOUR })), false, 'the CLI does not wait for far resets');
    assert.strictEqual(review({}, { cliContinues: true }), 'cliContinues');
    assert.strictEqual(review({ nowMs: nowMs + 30 * MIN }, { cliContinues: true }), 'cliContinues');
    assert.strictEqual(review({ mode: 'selected', nowMs: nowMs + 30 * MIN }, { cliContinues: true }), 'due', 'an explicit pick takes over after the grace period');
  },

  async 'ledger: sessions add up to projects'() {
    const root = path.join(tmpDir, 'projects');
    const file = path.join(tmpDir, 'ledger.json');
    const put = (rel, text) => {
      const f = path.join(root, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, text);
      return f;
    };
    const prompt = (content) => JSON.stringify({ type: 'user', message: { content } }) + '\n';
    const day0 = new Date(2026, 11, 28, 12).getTime();
    const day1 = day0 + 24 * HOUR;
    const s1 = put('-w-shop/s1.jsonl',
      prompt('<command-name>/clear</command-name>') + prompt('Fix  checkout\nbug') +
      line({ id: 'a', ts: day0, input: 1e6, cwd: '/w/shop/api' }) +
      line({ id: 'b', ts: day1, model: 'claude-sonnet-5-6', input: 1e6, cwd: '/w/shop' }));
    put('-w-shop/s1/subagents/agent-1.jsonl', line({ id: 'c', ts: day1, input: 5e5 }));
    const s2 = put('-w-shop/s2.jsonl', prompt('=SUM(A1), "x"') + line({ id: 'a', ts: day0, input: 1e6 }) + line({ id: 'd', ts: day1, input: 25e4 }));
    put('-w-blog/s3.jsonl', line({ id: 'e', ts: day1, model: 'mystery-1', input: 10 }));
    fs.utimesSync(s1, 1000, 1000);
    fs.utimesSync(s2, 2000, 2000);

    let led = await ledger.syncLedger(file, root);
    const sum = ledger.summarize(led);
    const session = (id) => sum.sessions.find((s) => s.sessionId === id);
    const shop = sum.projects.find((p) => p.projectDir === '-w-shop');
    const add = (list) => list.reduce((n, c) => n + c.costUsd, 0);
    assert.strictEqual(session('s1').title, 'Fix checkout bug');
    assert.ok(near(session('s1').costUsd, 8), 'a session includes its subagents: 4 + 2 + 2');
    assert.ok(near(session('s2').costUsd, 1), 'messages copied into a forked session count once');
    assert.deepStrictEqual([shop.project, shop.path, shop.sessions], ['shop', '/w/shop', 2]);
    assert.ok(near(add(sum.sessions.filter((s) => s.projectDir === '-w-shop')), shop.costUsd), 'project total equals its sessions');
    for (const part of [sum.sessions, sum.projects, sum.models, sum.days]) assert.ok(near(add(part), sum.total.costUsd), 'every breakdown adds up');
    assert.ok(near(add(session('s1').models), session('s1').costUsd));
    assert.strictEqual(sum.total.unpriced, 1, 'unknown models are flagged, not silently free');
    assert.ok(near(ledger.summarize(led, { sinceDay: ledger.dayKey(day1) }).total.costUsd, 5), 'the range filter cuts inside a session');

    led = await ledger.syncLedger(file, root);
    assert.ok(near(ledger.summarize(led).total.costUsd, sum.total.costUsd), 'syncing twice does not double count');
    fs.rmSync(path.join(root, '-w-blog'), { recursive: true });
    led = await ledger.syncLedger(file, root);
    assert.strictEqual(ledger.summarize(led).sessions.find((s) => s.sessionId === 's3').archived, true, 'cost survives transcript cleanup');
    fs.rmSync(s1);
    fs.rmSync(path.join(root, '-w-shop', 's1'), { recursive: true });
    led = await ledger.syncLedger(file, root);
    assert.ok(near(ledger.summarize(led).total.costUsd, sum.total.costUsd), 'deleting the original of a fork does not double count the copy');

    const csv = ledger.toCsv(ledger.summarize(led, { projectDir: '-w-shop' })).trim().split('\r\n');
    assert.strictEqual(csv.length, 4, 'header + one row per session and model');
    assert.ok(csv.some((l) => l.includes(`"'=SUM(A1), ""x"""`)), 'formula-like titles are neutralised');

    const view = dashboard.buildView({ ledger: led, daily: [] }, { range: 'all', project: '' }, day1);
    view.summary.sessions[0].title = '</script><img src=x>';
    const html = dashboard.buildHtml(view, x.getTranslator('en'), { nonce: 'n0', cspSource: 'x:' });
    assert.ok(!html.includes('</script><img'), 'titles cannot break out of the data block');
    const page = fs.readFileSync(path.join(__dirname, '..', 'media', 'dashboard.js'), 'utf8');
    for (const m of page.matchAll(/\bL\.(\w+)/g)) assert.ok(html.includes(`"${m[1]}":`), `label ${m[1]} is passed to the page`);
  },

  async 'status line feed: install, read, restore'() {
    const resetsAt = iso(nowMs + 2 * HOUR);
    const cur = { session: { percent: 50, resetsAt }, weekly: null, scoped: [{ name: 'Fable', percent: 9 }] };
    const merge = (percent, at = resetsAt) => statusline.mergeSample(cur, { at: nowMs, session: { percent, resetsAt: at }, weekly: null }, nowMs);
    assert.strictEqual(merge(40).changed, false, 'an idle session cannot lower the number');
    assert.deepStrictEqual([merge(55).quota.session.percent, merge(55).quota.scoped.length], [55, 1]);
    assert.strictEqual(merge(2, iso(nowMs + 6 * HOUR)).quota.session.percent, 2, 'a new window replaces the old one');
    assert.strictEqual(merge(99, iso(nowMs - MIN)).changed, false);
    if (process.platform === 'win32') return;

    const home = path.join(tmpDir, "it's claude");
    const settingsFile = path.join(home, 'settings.json');
    fs.mkdirSync(home);
    const own = { model: 'opus', statusLine: { type: 'command', command: 'wc -c | tr -d " "', padding: 1 } };
    fs.writeFileSync(settingsFile, JSON.stringify(own));
    statusline.install(home);
    statusline.install(home);
    const installed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.strictEqual(installed.statusLine.padding, 1);
    const feed = JSON.stringify({ note: "a'b\\n%s", rate_limits: { five_hour: { used_percentage: 41.6, resets_at: Math.floor(Date.now() / 1000) + 3600 } } });
    const out = execFileSync('sh', ['-c', installed.statusLine.command], { input: feed, encoding: 'utf8' });
    assert.strictEqual(out.trim(), String(feed.length), 'the previous status line still gets the same input');
    const quota = await x.fetchOrLoadQuota({ credPath: path.join(tmpDir, 'none'), cachePath: path.join(home, 'cache.json'), platform: 'linux' });
    assert.deepStrictEqual([quota.quota.session.percent, quota.fresh], [42, true], 'the feed works without a token');

    statusline.uninstall(home);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), own, 'uninstall restores the original settings');
    assert.ok(!fs.existsSync(path.join(home, statusline.SCRIPT_FILE)));
    fs.writeFileSync(settingsFile, '{ broken');
    assert.throws(() => statusline.install(home));
    assert.strictEqual(fs.readFileSync(settingsFile, 'utf8'), '{ broken', 'an unreadable settings file is left alone');
  },

  async 'dashboard: opens on the current project, reports a failed refresh'() {
    const projects = [{ projectDir: 'a', path: '' }, { projectDir: 'b', path: 'D:\\Code\\shop' }];
    assert.strictEqual(dashboard.findProject(projects, ['d:\\Code\\shop'], 'win32').projectDir, 'b', 'drive letter case is ignored on Windows');
    assert.strictEqual(dashboard.findProject(projects, ['d:\\Code\\shop-2'], 'win32'), null);
    assert.strictEqual(dashboard.findProject([{ path: '/w/Shop' }], ['/w/shop'], 'linux'), null, 'case matters on Linux');
    assert.strictEqual(dashboard.findProject(projects, undefined), null);

    const errors = [];
    const posted = [];
    let send;
    vscodeMock.ViewColumn = { Active: 1 };
    vscodeMock.window = {
      showErrorMessage: (m) => errors.push(m),
      createWebviewPanel: () => ({
        onDidDispose() {},
        webview: { cspSource: 'x:', html: '', onDidReceiveMessage: (f) => { send = f; }, postMessage: (v) => posted.push(v) }
      })
    };
    let fail = true;
    const refresh = async () => {
      if (fail) throw new Error('disk');
      return { ledger: { sessions: {} }, daily: [] };
    };
    const t = x.getTranslator('en');
    dashboard.open({ ledger: { sessions: {} }, daily: [], t, folders: [], refresh });
    await send({ type: 'refresh' });
    assert.deepStrictEqual([errors, posted.length], [[t('dashFailed')], 0]);
    fail = false;
    await send({ type: 'refresh' });
    assert.deepStrictEqual([errors.length, posted.length], [1, 1], 'a later refresh works again');
  },

  'manifest: scope and translations'() {
    const read = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'));
    const manifest = read('package.json');
    for (const [key, def] of Object.entries(manifest.contributes.configuration.properties)) {
      if (key.startsWith('claudeQuota.autoResume')) assert.strictEqual(def.scope, 'application', `${key} must not be settable by a workspace`);
    }
    const keys = [...JSON.stringify(manifest).matchAll(/%([\w.]+)%/g)].map((m) => m[1]);
    for (const lang of x.SUPPORTED_LANGS) {
      const file = lang === 'en' ? 'package.nls.json' : `package.nls.${lang}.json`;
      const nls = read(file);
      for (const key of keys) assert.ok(nls[key], `${file} missing "${key}"`);
    }
  }
};

(async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL ${name}\n${err.stack}`);
    }
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
