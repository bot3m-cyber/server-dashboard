'use strict';
// Verlauf der Server-Leistung: alle 30 Sekunden je laufendem Server TPS, Prozessor, Arbeitsspeicher und Spieler.
// Gespeichert je Server in data/metrics/<id>.jsonl (eine Zeile pro Messung), aufgehoben werden 7 Tage.
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const mcRegistry = require('./mc');
const { DATA_DIR } = require('./paths');

const DIR = path.join(DATA_DIR, 'metrics');
const EVERY = 30 * 1000;
const KEEP = 7 * 24 * 3600e3;
const RANGES = { '1h': { span: 3600e3, step: EVERY }, '24h': { span: 24 * 3600e3, step: 10 * 60e3 }, '7d': { span: KEEP, step: 3600e3 } };
const FIELDS = ['tps', 'cpu', 'mem', 'players'];
const ID_RE = /^[a-f0-9]{8}$/;

const cache = new Map(); // id -> Messungen (nach Zeit)
const previous = new Map(); // id -> { t, cpuSeconds, pid }
const fileOf = (id) => path.join(DIR, `${id}.jsonl`);

function load(id) {
  if (cache.has(id)) return cache.get(id);
  const from = Date.now() - KEEP;
  let list = [];
  let lines = 0;
  try {
    for (const line of fs.readFileSync(fileOf(id), 'utf8').split('\n')) {
      if (!line) continue;
      lines++;
      try { const s = JSON.parse(line); if (s.t >= from) list.push(s); } catch { /* halbe Zeile nach einem Absturz */ }
    }
  } catch { /* noch keine Datei */ }
  cache.set(id, list);
  if (lines > list.length + 500) rewrite(id, list); // alte Zeilen gelegentlich wegräumen
  return list;
}

function rewrite(id, list) {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(fileOf(id), list.map((s) => JSON.stringify(s)).join('\n') + (list.length ? '\n' : ''));
  } catch { /* Verlauf ist entbehrlich */ }
}

function add(id, sample) {
  const list = load(id);
  list.push(sample);
  const from = sample.t - KEEP;
  let drop = 0;
  while (drop < list.length && list[drop].t < from) drop++;
  if (drop > 2000) { list.splice(0, drop); rewrite(id, list); return; }
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(fileOf(id), `${JSON.stringify(sample)}\n`);
  } catch { /* Verlauf ist entbehrlich */ }
}

async function measure(inst) {
  const usage = await inst.usage();
  if (!usage || inst.state !== 'läuft') return;
  const t = Date.now();
  const pid = inst.proc?.pid;
  const before = previous.get(inst.id);
  previous.set(inst.id, { t, cpuSeconds: usage.cpuSeconds, pid });
  // Prozessor: verbrauchte Rechenzeit seit der letzten Messung, bezogen auf alle Kerne (0 bis 100 %)
  let cpu = null;
  if (before && before.pid === pid && usage.cpuSeconds != null && t > before.t) {
    cpu = Math.max(0, Math.min(100, ((usage.cpuSeconds - before.cpuSeconds) / ((t - before.t) / 1000) / os.cpus().length) * 100));
    cpu = Math.round(cpu * 10) / 10;
  }
  const tps = inst.tps && t - inst.tps.at < 90e3 ? Math.round(inst.tps.tps * 10) / 10 : null;
  add(inst.id, { t, tps, cpu, mem: usage.memMb, players: inst.players.size });
}

let timer = null;
let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    await Promise.all(mcRegistry.all().filter((i) => i.state === 'läuft').map((i) => measure(i).catch(() => {})));
  } finally {
    busy = false;
  }
}

function start() {
  if (timer) return;
  timer = setInterval(tick, EVERY);
  timer.unref();
}

const round = (v) => Math.round(v * 10) / 10;

/** Verlauf eines Servers: gleichmäßige Zeitschritte (null = Server lief nicht) und Kennzahlen je Messwert. */
function query(id, rangeKey) {
  const range = RANGES[rangeKey] || RANGES['24h'];
  const now = Date.now();
  const from = now - range.span;
  const list = load(id).filter((s) => s.t >= from);
  const count = Math.round(range.span / range.step);
  const buckets = Array.from({ length: count }, () => []);
  for (const s of list) buckets[Math.min(count - 1, Math.floor((s.t - from) / range.step))].push(s);
  const average = (items, key) => {
    const v = items.map((x) => x[key]).filter((x) => x != null);
    return v.length ? round(v.reduce((a, b) => a + b, 0) / v.length) : null;
  };
  const points = buckets.map((items) => (items.length ? Object.fromEntries(FIELDS.map((k) => [k, average(items, k)])) : null));
  const last = list[list.length - 1];
  const stats = Object.fromEntries(FIELDS.map((k) => {
    const v = list.map((x) => x[k]).filter((x) => x != null);
    return [k, v.length ? { now: last && now - last.t < 2 * EVERY + 5000 ? last[k] : null, avg: average(list, k), min: Math.min(...v), max: Math.max(...v) } : null];
  }));
  return { from, step: range.step, points, stats, samples: list.length };
}

const limitGb = (id) => config.list().find((p) => p.id === id)?.xmxGb || null;

function forget(id) {
  if (!ID_RE.test(id)) return;
  cache.delete(id);
  previous.delete(id);
  fs.rmSync(fileOf(id), { force: true });
}

module.exports = { start, tick, query, add, forget, limitGb, RANGES };
