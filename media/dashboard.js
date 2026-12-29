(() => {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : { postMessage() {} };
  const { labels: L, locale, view: first } = JSON.parse(document.getElementById('data').textContent);
  const app = document.getElementById('app');
  const expanded = new Set();
  let view = first;

  const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
  const integer = new Intl.NumberFormat(locale);
  const usd = (n) => (n > 0 && n < 0.01 ? '<$0.01' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  // A row whose requests all lack a known price must not look free
  const cost = (c) => (c.requests && c.unpriced === c.requests ? '–' : usd(c.costUsd) + (c.unpriced ? '*' : ''));
  const tokens = (c) => c.input + c.output + c.cacheWrite + c.cacheRead;
  const dayLabel = (d, opts = { day: '2-digit', month: '2-digit' }) => new Date(d + 'T00:00:00').toLocaleDateString(locale, opts);

  // textContent only: titles and paths are untrusted text
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined && v !== false) node.setAttribute(k, v);
    }
    node.append(...children.filter((c) => c !== null && c !== undefined));
    return node;
  }
  function svg(tag, attrs, text) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function daysInView(points) {
    const start = view.sinceDay || (points.length ? points[0] : view.today);
    const out = [];
    const d = new Date(start + 'T12:00:00');
    const pad = (n) => String(n).padStart(2, '0');
    for (let i = 0; i < 4000; i++) {
      const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      if (key > view.today) break;
      out.push(key);
      d.setDate(d.getDate() + 1);
    }
    return out;
  }

  function niceMax(max) {
    if (max <= 0) return 1;
    const step = 10 ** Math.floor(Math.log10(max));
    return [1, 2, 5, 10].map((m) => m * step).find((v) => v >= max);
  }

  function columnChart(title, days, valueOf, { max, axis, tip }) {
    const width = 560;
    const height = 180;
    const box = { left: 44, right: 4, top: 12, bottom: 22 };
    const plotW = width - box.left - box.right;
    const plotH = height - box.top - box.bottom;
    const band = plotW / days.length;
    const bar = Math.max(1, Math.min(24, band - 2));
    const root = svg('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': title });
    for (const f of [0, 0.5, 1]) {
      const y = box.top + plotH * (1 - f);
      root.append(svg('line', { class: 'grid', x1: box.left, x2: width - box.right, y1: y, y2: y }));
      root.append(svg('text', { x: box.left - 6, y: y + 4, 'text-anchor': 'end' }, axis(max * f)));
    }
    const wrap = el('div', { class: 'chart' });
    const tipBox = el('div', { class: 'tip', hidden: '' });
    const every = Math.ceil(days.length / 7);
    days.forEach((day, i) => {
      const x = box.left + band * i;
      const v = valueOf(day);
      if (v > 0) {
        const h = Math.max(1, plotH * Math.min(1, v / max));
        const r = Math.min(4, bar / 2, h);
        const bx = x + (band - bar) / 2;
        const base = box.top + plotH;
        root.append(svg('path', {
          class: 'bar',
          d: `M${bx},${base}V${base - h + r}Q${bx},${base - h} ${bx + r},${base - h}H${bx + bar - r}Q${bx + bar},${base - h} ${bx + bar},${base - h + r}V${base}Z`
        }));
      }
      if (i % every === 0) root.append(svg('text', { x: x + band / 2, y: height - 6, 'text-anchor': 'middle' }, dayLabel(day)));
      const hit = svg('rect', { class: 'hit', x, y: box.top, width: band, height: plotH });
      hit.addEventListener('mouseenter', () => {
        tipBox.textContent = `${dayLabel(day)}: ${tip(day)}`;
        tipBox.hidden = false;
        const half = tipBox.offsetWidth / 2;
        const center = ((x + band / 2) / width) * wrap.clientWidth;
        tipBox.style.left = Math.min(Math.max(center, half), wrap.clientWidth - half) + 'px';
      });
      hit.addEventListener('mouseleave', () => { tipBox.hidden = true; });
      root.append(hit);
    });
    wrap.append(root, tipBox);
    return el('section', null, el('h2', null, title), wrap);
  }

  const numberCells = (c) => [
    el('td', null, integer.format(c.requests)),
    el('td', null, compact.format(c.input)),
    el('td', null, compact.format(c.output)),
    el('td', null, compact.format(c.cacheWrite)),
    el('td', null, compact.format(c.cacheRead)),
    el('td', null, cost(c))
  ];
  const numberHeads = () => [L.dashRequests, L.tokIn, L.tokOut, L.tokCacheWrite, L.tokCacheRead, L.dashCost].map((h) => el('th', { scope: 'col' }, h));

  function table(title, heads, rows, foot) {
    return el('section', null,
      el('h2', null, title),
      el('div', { class: 'scroll' },
        el('table', null,
          el('thead', null, el('tr', null, ...heads)),
          el('tbody', null, ...rows),
          foot ? el('tfoot', null, foot) : null)));
  }

  function projectTable(s) {
    const share = (c) => (s.total.costUsd > 0 ? Math.round((c.costUsd / s.total.costUsd) * 100) + '%' : '–');
    const rows = s.projects.map((p) => el('tr', null,
      el('td', { title: p.path }, el('button', { class: 'link', onclick: () => setFilter({ project: p.projectDir }) }, p.project)),
      el('td', null, integer.format(p.sessions)),
      el('td', null, share(p)),
      ...numberCells(p)));
    return table(L.dashProjects,
      [L.dashProject, L.dashSessions, L.dashShare].map((h) => el('th', { scope: 'col' }, h)).concat(numberHeads()),
      rows,
      el('tr', null, el('td', null, L.costTotal), el('td', null, integer.format(s.sessions.length)), el('td', null, ''), ...numberCells(s.total)));
  }

  function sessionTable(s) {
    const showProject = !view.filter.project;
    const rows = [];
    for (const x of s.sessions) {
      const id = `${x.projectDir}/${x.sessionId}`;
      const isOpen = expanded.has(id);
      rows.push(el('tr', null,
        el('td', { title: `${x.title}\n${x.sessionId}` },
          el('button', { class: 'toggle', 'aria-expanded': String(isOpen), onclick: () => {
            if (isOpen) expanded.delete(id);
            else expanded.add(id);
            render();
          } }, x.title),
          x.archived ? el('span', { class: 'tag' }, ` ${L.dashArchived}`) : null),
        showProject ? el('td', null, x.project) : null,
        el('td', null, new Date(x.lastTs).toLocaleString(locale, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })),
        ...numberCells(x)));
      if (isOpen) {
        for (const m of x.models) {
          rows.push(el('tr', { class: 'sub' },
            el('td', null, m.model.replace(/^claude-/, '')),
            showProject ? el('td', null, '') : null,
            el('td', null, ''),
            ...numberCells(m)));
        }
      }
    }
    const heads = [L.dashSession, showProject ? L.dashProject : null, L.dashLast].filter(Boolean).map((h) => el('th', { scope: 'col' }, h));
    return table(L.dashSessions, heads.concat(numberHeads()), rows,
      el('tr', null, el('td', null, L.costTotal), showProject ? el('td', null, '') : null, el('td', null, ''), ...numberCells(s.total)));
  }

  function modelTable(s) {
    return table(L.dashModels, [el('th', { scope: 'col' }, L.dashModel), ...numberHeads()],
      s.models.map((m) => el('tr', null, el('td', null, m.model.replace(/^claude-/, '')), ...numberCells(m))));
  }

  function setFilter(change) {
    vscode.postMessage({ type: 'filter', ...view.filter, ...change });
  }

  function filters() {
    const select = el('select', { 'aria-label': L.dashProject, onchange: (e) => setFilter({ project: e.target.value }) },
      el('option', { value: '' }, L.dashAllProjects),
      ...view.projectOptions.map((p) => el('option', { value: p.dir, title: p.path }, p.name)));
    select.value = view.filter.project;
    return el('div', { class: 'filters' },
      select,
      ...[['7', L.dash7], ['30', L.dash30], ['all', L.dashAll]].map(([range, label]) =>
        el('button', { 'aria-pressed': String(view.filter.range === range), onclick: () => setFilter({ range }) }, label)),
      el('span', { class: 'gap' }),
      el('button', { onclick: () => vscode.postMessage({ type: 'refresh' }) }, L.menuRefresh),
      el('button', { onclick: () => vscode.postMessage({ type: 'export' }) }, L.dashExport));
  }

  function render() {
    const s = view.summary;
    const tile = (label, value) => el('div', null, el('dt', null, label), el('dd', null, value));
    const nodes = [el('h1', null, L.dashTitle), filters()];
    if (!s.sessions.length) {
      nodes.push(el('p', { class: 'note' }, L.dashEmpty));
    } else {
      nodes.push(
        el('dl', { class: 'tiles' },
          tile(L.dashCost, cost(s.total)),
          tile(L.dashSessions, integer.format(s.sessions.length)),
          tile(L.dashTokens, compact.format(tokens(s.total)))),
        el('p', { class: 'note' }, L.dashNote + (s.total.unpriced ? ` ${L.dashUnpriced}` : '')));
      const byDay = new Map(s.days.map((d) => [d.day, d]));
      const costOf = (d) => (byDay.has(d) ? byDay.get(d).costUsd : 0);
      const max = niceMax(Math.max(0, ...s.days.map((d) => d.costUsd)));
      const charts = [columnChart(L.dashDaily, daysInView(s.days.map((d) => d.day)), costOf, {
        max, axis: (v) => '$' + (max < 5 ? v.toFixed(2) : integer.format(v)), tip: (d) => usd(costOf(d))
      })];
      if (view.daily.length) {
        const peaks = new Map(view.daily.map((d) => [d.d, d]));
        const peak = (d, k) => (peaks.has(d) && peaks.get(d)[k] !== null ? peaks.get(d)[k] : null);
        const pct = (v) => (v === null ? '–' : v + '%');
        charts.push(columnChart(L.dashPeak, daysInView(view.daily.map((d) => d.d)), (d) => peak(d, 'w') || 0, {
          max: 100, axis: (v) => v + '%', tip: (d) => `${L.rowWeekly} ${pct(peak(d, 'w'))} · ${L.rowSession} ${pct(peak(d, 's'))}`
        }));
      }
      nodes.push(el('div', { class: 'charts' }, ...charts));
      if (!view.filter.project) nodes.push(projectTable(s));
      nodes.push(sessionTable(s), modelTable(s));
    }
    app.replaceChildren(...nodes);
  }

  window.addEventListener('message', (e) => {
    if (!e.data || !e.data.summary) return;
    view = e.data;
    render();
  });
  render();
})();
