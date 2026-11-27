'use strict';
/* Seite „Leistung“: Verläufe für TPS, Prozessor, Arbeitsspeicher und Spieler, dazu der Vergleich aller Server.
   Je Grafik eine Messgröße; Lücken bedeuten, dass der Server nicht lief. */
const PERF = { range: '24h', compare: 'tps', data: null, timer: null };

const PERF_RANGES = [['1h', '1 Stunde'], ['24h', '24 Stunden'], ['7d', '7 Tage']];
const PERF_METRICS = [
  { key: 'tps', name: 'Server-Tempo (TPS)', note: '20 ist perfekt', dec: 1, show: (v) => v, unit: '', max: () => 20 },
  { key: 'cpu', name: 'Prozessor', note: 'Anteil des Servers an allen Kernen', dec: 1, show: (v) => v, unit: ' %', max: () => 100 },
  { key: 'mem', name: 'Arbeitsspeicher', note: 'Gesamter Java-Prozess', dec: 1, show: (v) => v / 1024, unit: ' GB', max: (s, peak) => Math.ceil(Math.max(peak, s.limitGb || 0, 1)) },
  { key: 'players', name: 'Spieler', note: 'Gleichzeitig online', dec: 0, show: (v) => v, unit: '', max: (s, peak) => Math.max(4, Math.ceil(peak)) },
];

const perfNum = (v, m, dec = m.dec) => (v == null ? '–' : `${m.show(v).toFixed(dec).replace('.', I18N.dec)}${m.unit}`);
const perfTime = (t) => new Date(t).toLocaleString('de-DE', PERF.range === '1h' ? { hour: '2-digit', minute: '2-digit' } : { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

function svgEl(tag, attrs) {
  const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

function perfChart(server, m) {
  const W = 360; const H = 130; const L = 30; const R = 8; const T = 8; const B = 20;
  const values = server.points.map((p) => (p && p[m.key] != null ? m.show(p[m.key]) : null));
  const peak = Math.max(0, ...values.filter((v) => v != null));
  const max = m.max(server, peak);
  const last = values.length - 1;
  const x = (i) => L + (i / Math.max(1, last)) * (W - L - R);
  const y = (v) => T + (1 - Math.min(v, max) / max) * (H - T - B);
  const root = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img' });
  root.setAttribute('aria-label', `${m.name}, ${server.name}`);
  for (const v of [0, max / 2, max]) {
    root.append(svgEl('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), class: 'grid' }));
    const t = svgEl('text', { x: L - 5, y: y(v) + 3, 'text-anchor': 'end', class: 'axis' });
    t.textContent = String(Math.round(v * 10) / 10);
    root.append(t);
  }
  // zusammenhängende Abschnitte zeichnen
  let run = [];
  const flush = () => {
    if (run.length === 1) root.append(svgEl('circle', { cx: x(run[0]), cy: y(values[run[0]]), r: 2, class: 'single' }));
    else if (run.length > 1) {
      const line = run.map((i) => `${x(i).toFixed(1)},${y(values[i]).toFixed(1)}`).join(' L');
      root.append(svgEl('path', { d: `M${line} L${x(run[run.length - 1])},${y(0)} L${x(run[0])},${y(0)}Z`, class: 'area' }));
      root.append(svgEl('path', { d: `M${line}`, class: 'line' }));
    }
    run = [];
  };
  values.forEach((v, i) => { if (v == null) flush(); else run.push(i); });
  flush();
  for (const [i, anchor] of [[0, 'start'], [last, 'end']]) {
    const t = svgEl('text', { x: x(i), y: H - 5, 'text-anchor': anchor, class: 'axis' });
    t.textContent = i === last ? I18N.t('jetzt') : perfTime(server.from);
    root.append(t);
  }
  const cross = svgEl('line', { y1: T, y2: H - B, class: 'cross', visibility: 'hidden' });
  const dot = svgEl('circle', { r: 4, class: 'dot', visibility: 'hidden' });
  root.append(cross, dot);
  const tip = el('div', { class: 'perf-tip', 'data-no-i18n': '', hidden: true });
  const hide = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); };
  root.addEventListener('pointermove', (ev) => {
    const r = root.getBoundingClientRect();
    const i = Math.max(0, Math.min(last, Math.round((((ev.clientX - r.left) / r.width) * W - L) / (W - L - R) * last)));
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    const v = values[i];
    if (v != null) { dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(v)); }
    dot.setAttribute('visibility', v != null ? 'visible' : 'hidden');
    tip.textContent = `${v == null ? I18N.t('Server lief nicht') : `${v.toFixed(m.dec).replace('.', I18N.dec)}${m.unit}`} · ${perfTime(server.from + i * server.step)}`;
    tip.hidden = false;
    tip.style.left = `${Math.max(0, Math.min(r.width - tip.offsetWidth, (x(i) / W) * r.width - tip.offsetWidth / 2))}px`;
  });
  root.addEventListener('pointerleave', hide);
  return el('div', { class: 'perf-chart' }, root, tip);
}

const perfToggle = (text, pressed, onclick) => el('button', { class: 'btn small', type: 'button', 'aria-pressed': String(pressed), onclick }, text);

function renderPerformance() {
  const d = PERF.data;
  const me = d.servers.find((s) => s.id === d.selected) || d.servers[0];
  const body = $('#perfBody');
  const filters = el('div', { class: 'perf-filters' }, PERF_RANGES.map(([k, t]) => perfToggle(t, PERF.range === k, () => { PERF.range = k; loadPerformance(); })));
  if (!me) { body.replaceChildren(el('p', { class: 'muted' }, 'Es ist noch kein Server angelegt.')); return; }
  const any = d.servers.some((s) => s.samples);
  const parts = [filters];
  if (!me.samples) {
    parts.push(el('div', { class: 'banner info' }, 'Für diesen Server gibt es in diesem Zeitraum noch keine Messwerte. Aufgezeichnet wird alle 30 Sekunden, solange er läuft.'));
  } else {
    parts.push(el('div', { class: 'perf-grid' }, PERF_METRICS.map((m) => el('div', { class: 'card' }, el('h3', {}, m.name), el('p', { class: 'muted small' }, m.note), perfChart(me, m)))));
    parts.push(el('div', { class: 'card table-wrap' }, el('table', { class: 'table' },
      el('thead', {}, el('tr', {}, ['Messwert', 'Jetzt', 'Mittel', 'Tiefstwert', 'Höchstwert'].map((h) => el('th', {}, h)))),
      el('tbody', {}, PERF_METRICS.map((m) => {
        const s = me.stats[m.key];
        const dec = m.key === 'players' ? 1 : m.dec;
        return el('tr', {}, el('td', {}, m.name), el('td', {}, perfNum(s?.now, m)), el('td', {}, perfNum(s?.avg, m, dec)), el('td', {}, perfNum(s?.min, m)), el('td', {}, perfNum(s?.max, m)));
      })))));
  }
  if (d.servers.length > 1 && any) {
    const m = PERF_METRICS.find((x) => x.key === PERF.compare);
    parts.push(el('h2', { class: 'perf-sub' }, 'Server vergleichen'),
      el('div', { class: 'perf-filters' }, PERF_METRICS.map((x) => perfToggle(x.name, PERF.compare === x.key, () => { PERF.compare = x.key; renderPerformance(); }))),
      el('div', { class: 'perf-grid' }, d.servers.map((s) => el('div', { class: 'card' },
        el('h3', { 'data-no-i18n': '' }, s.name),
        s.samples && s.stats[m.key]
          ? [el('p', { class: 'muted small', 'data-no-i18n': '' }, `Ø ${perfNum(s.stats[m.key].avg, m, m.key === 'players' ? 1 : m.dec)} · min ${perfNum(s.stats[m.key].min, m)} · max ${perfNum(s.stats[m.key].max, m)}`), perfChart(s, m)]
          : el('p', { class: 'muted small' }, 'Keine Messwerte in diesem Zeitraum.')))));
  }
  body.replaceChildren(...parts);
}

async function loadPerformance() {
  PERF.data = await api('GET', `/api/metrics?range=${PERF.range}`);
  renderPerformance();
}

(function installPerformance() {
  $('main').append(el('section', { id: 'tab-performance', class: 'tab', hidden: true },
    el('h1', {}, 'Leistung'),
    el('p', { class: 'lead' }, 'Wie gut läuft der Server, jetzt und über die Zeit? Der Verlauf reicht 7 Tage zurück.'),
    el('div', { id: 'perfBody' })));
  loaders.performance = loadPerformance;
  // Neue Messwerte nachziehen, solange die Seite offen ist (nicht, während die Maus auf einer Grafik steht)
  setInterval(() => {
    if (state.tab === 'performance' && !document.hidden && !document.querySelector('.perf-chart:hover')) loadPerformance().catch(() => {});
  }, 30000);
}());
