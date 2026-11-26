'use strict';
// "Force Global Resources": Packs je Server verwalten und auf Java-Server und Geyser anwenden.
//  - Java-Spieler: server.properties erlaubt genau ein Pack. Aktive Java-Packs werden deshalb in der gewählten
//    Reihenfolge zu einem Pack zusammengeführt und vom Dashboard unter /rp/<Server>/<sha1>.zip ausgeliefert.
//  - Bedrock-Spieler (Handy, Konsole, Switch über BedrockConnect): Geyser schickt die Packs aus seinem Ordner "packs".
//    Geyser sortiert gleichrangige Dateien zufällig, deshalb entsteht auch hier ein zusammengeführtes Pack.
//  - Behavior Packs laufen nur auf dem Bedrock Dedicated Server, nicht auf Java-Servern.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const config = require('./config');
const hosted = require('./hosted');
const netconf = require('./netconf');
const properties = require('./properties');
const serverTypes = require('./servertypes');
const mcRegistry = require('./mc');
const pf = require('./packfiles');
const packconvert = require('./packconvert');
const modrinth = require('./modrinth');
const { downloadVerified } = require('./download');
const { readZipEntryText } = require('./zip');
const { DATA_DIR } = require('./paths');
const { UserError, readJson, writeJsonAtomic, writeTextAtomic } = require('./util');

const ROOT = path.join(DATA_DIR, 'resourcepacks');
const BACKUPS = path.join(DATA_DIR, 'config-backup', 'resourcepacks');
const MAX_UPLOAD = 500 * 1024 * 1024;
const JAVA_LIMIT = 250 * 1024 * 1024; // mehr lädt der Java-Client nicht
const PROP_KEYS = ['resource-pack', 'resource-pack-sha1', 'resource-pack-id', 'resource-pack-prompt', 'require-resource-pack'];
const OWN_FILE = /^dashboard-[a-z0-9-]+\.mcpack$/;
const ID_RE = /^[a-f0-9]{12}$/;

const sid = () => config.get().id;
const dirOf = (id = sid()) => path.join(ROOT, id);
const fileOf = (p, id = sid()) => path.join(dirOf(id), 'files', `${p.id}.zip`);
const iconOf = (pid, id = sid()) => path.join(dirOf(id), 'icons', `${pid}.png`);

function load(id = sid()) {
  const s = readJson(path.join(dirOf(id), 'index.json'), {});
  return { force: false, managed: false, packs: [], urlBase: '', prompt: '', originals: {}, javaBuild: null, changedAt: 0, lastApply: null, ...s };
}
const save = (s, id = sid()) => writeJsonAtomic(path.join(dirOf(id), 'index.json'), s);

// Änderungen eines Servers laufen nacheinander (Hochladen, Umschalten, Serverstart)
const queues = new Map();
function locked(fn) {
  const id = sid();
  const next = (queues.get(id) || Promise.resolve()).catch(() => {}).then(fn);
  queues.set(id, next);
  return next;
}

function backup(file) {
  if (!fs.existsSync(file)) return;
  const base = path.join(BACKUPS, sid());
  const dir = path.join(base, new Date().toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(file, path.join(dir, path.basename(file)));
  const old = fs.readdirSync(base).sort();
  for (const name of old.slice(0, Math.max(0, old.length - 30))) fs.rmSync(path.join(base, name), { recursive: true, force: true });
}

// ---------------------------------------------------------------- Servertyp und Geyser erkennen

const typeInfo = () => serverTypes.TYPES[config.get().type] || serverTypes.TYPES.modpack;

function addonDir() {
  const sub = typeInfo().kind === 'plugins' ? 'plugins' : typeInfo().kind === 'mods' ? 'mods' : null;
  if (!sub) return null;
  try { return config.serverPath(sub); } catch { return null; }
}

function geyserJar() {
  const dir = addonDir();
  if (!dir) return null;
  try {
    const name = fs.readdirSync(dir).find((f) => /^geyser.*\.jar$/i.test(f));
    return name ? path.join(dir, name) : null;
  } catch { return null; }
}

const versionCache = new Map();
async function geyserVersion(jar) {
  const key = `${jar}|${fs.statSync(jar).mtimeMs}`;
  if (versionCache.has(key)) return versionCache.get(key);
  let v = null;
  const text = await readZipEntryText(jar, ['plugin.yml', 'fabric.mod.json', 'META-INF/neoforge.mods.toml']).catch(() => null);
  if (text) v = (text.match(/^version:\s*["']?([^\s"']+)/m) || text.match(/"version"\s*:\s*"([^"$]+)"/) || text.match(/^version\s*=\s*"([^"$]+)"/m) || [])[1] || null;
  if (!v) v = (path.basename(jar).match(/(\d+\.\d+\.\d+)/) || [])[1] || null;
  versionCache.set(key, v);
  return v;
}

/** Ordner, in dem Geyser seine Einstellungen und den Ordner "packs" hat. */
function geyserDir() {
  const sub = typeInfo().kind === 'plugins' ? 'plugins' : 'config';
  let base;
  try { base = config.serverPath(sub); } catch { return null; }
  try {
    const hit = fs.readdirSync(base, { withFileTypes: true }).find((d) => d.isDirectory() && /^geyser/i.test(d.name));
    if (hit) return path.join(base, hit.name);
  } catch { /* noch nicht vorhanden */ }
  if (!geyserJar()) return null;
  const type = config.get().type;
  const name = typeInfo().kind === 'plugins' ? 'Geyser-Spigot' : type === 'fabric' ? 'Geyser-Fabric' : 'Geyser-NeoForge';
  return path.join(base, name);
}

const yamlValue = (text, key) => (text.match(new RegExp(`^[ \\t]*${key}:[ \\t]*([^\\s#]+)`, 'm')) || [])[1];

/** Setzt `key` in der Geyser-Config. Fehlt er, kommt er unter "gameplay:" (neues Format) bzw. ans Ende (altes Format). */
function setYaml(text, key, value) {
  const re = new RegExp(`^([ \\t]*${key}:[ \\t]*)[^\\s#]+`, 'm');
  if (re.test(text)) return text.replace(re, `$1${value}`);
  const g = text.match(/^gameplay:[^\n]*\n([ \t]+)/m);
  if (g) return text.replace(/^(gameplay:[^\n]*\n)/m, `$1${g[1]}${key}: ${value}\n`);
  return `${text.replace(/\n*$/, '\n')}${key}: ${value}\n`;
}

let formatCache = new Map();
/** Das Resource-Pack-Format des installierten Servers (aus version.json in der Server-JAR). */
async function serverPackFormat() {
  const cfg = config.get();
  if (!cfg.serverDir) return null;
  const candidates = [];
  const walk = (dir, depth) => {
    let list = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      if (d.isDirectory()) { if (depth > 0) walk(path.join(dir, d.name), depth - 1); } else if (d.name.endsWith('.jar')) candidates.push(path.join(dir, d.name));
    }
  };
  walk(path.join(cfg.serverDir, 'versions'), 1);
  walk(path.join(cfg.serverDir, 'libraries', 'net', 'minecraft', 'server'), 1);
  if (cfg.jar) candidates.push(path.join(cfg.serverDir, cfg.jar));
  // Zur eingestellten Version passende zuerst
  candidates.sort((a, b) => Number(b.includes(cfg.mcVersion || '\0')) - Number(a.includes(cfg.mcVersion || '\0')));
  for (const jar of candidates.slice(0, 6)) {
    let key;
    try { key = `${jar}|${fs.statSync(jar).mtimeMs}`; } catch { continue; }
    if (!formatCache.has(key)) {
      const text = await readZipEntryText(jar, ['version.json']).catch(() => null);
      let fmt = null;
      try {
        const v = JSON.parse(text).pack_version;
        fmt = v.resource_major ?? v.resource ?? null;
      } catch { /* keine version.json */ }
      if (formatCache.size > 50) formatCache = new Map();
      formatCache.set(key, fmt);
    }
    if (formatCache.get(key) != null) return formatCache.get(key);
  }
  return null;
}

function support() {
  const t = typeInfo();
  const bedrock = t.kind !== 'none';
  return {
    java: true,
    bedrock,
    bedrockReason: bedrock ? '' : 'Bedrock-Spieler brauchen Geyser. Geyser läuft nicht auf einem Vanilla-Server. Nutze Paper, Purpur, Fabric oder NeoForge.',
    behaviorReason: `Behavior Packs funktionieren nur auf dem offiziellen Bedrock Dedicated Server. Dein Server ist ein Java-Server (${t.label}), und Geyser kann Behavior Packs nicht ausführen. Das Pack bleibt gespeichert, lässt sich aber nicht aktivieren.`,
  };
}

// ---------------------------------------------------------------- Adresse für Java-Spieler

function autoBase() {
  if (hosted.enabled()) return hosted.get().publicUrl.replace(/\/+$/, '');
  const c = netconf.get();
  const listeners = require('./listeners');
  if (listeners.state().httpsActive) return `https://${c.https.domain}${c.https.httpsPort === 443 ? '' : `:${c.https.httpsPort}`}`;
  if (c.bind === 'local') return `http://localhost:${c.port}`;
  if (c.publicDomain) return `http://${c.publicDomain}:${c.port}`;
  if (c.bind === 'custom' && c.customBind.length) return `http://${c.customBind[0]}:${c.port}`;
  const own = netconf.ownAddresses();
  const best = own.find((a) => /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address) && !/virtual|vethernet|vmware|virtualbox|wsl|docker|tailscale/i.test(a.adapter)) || own[0];
  return `http://${best ? best.address : 'localhost'}:${c.port}`;
}

function urlWarning(base) {
  if (!hosted.enabled() && netconf.get().bind === 'local') return 'Das Dashboard ist nur auf diesem PC erreichbar. Java-Spieler an anderen Geräten können das Pack nicht herunterladen. Stelle unter „Netzwerk & Betrieb“ die Erreichbarkeit auf das Netzwerk.';
  if (/\/\/(localhost|127\.)/.test(base)) return 'Mit „localhost“ können nur Spieler an diesem PC das Pack laden.';
  if (/\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(base)) return 'Die Adresse gilt nur im Heimnetz. Für Java-Spieler aus dem Internet trage deine Domain oder öffentliche Adresse ein und gib den Port im Router frei.';
  return '';
}

const baseUrl = (s) => (s.urlBase || autoBase()).replace(/\/+$/, '');
const javaUrl = (s, sha) => `${baseUrl(s)}/rp/${sid()}/${sha}.zip`;

// ---------------------------------------------------------------- Anwenden

const activeOf = (s, edition) => s.packs.filter((p) => p.enabled && p.edition === edition && p.kind === 'resources');

async function buildJava(s) {
  const active = activeOf(s, 'java');
  const outDir = path.join(dirOf(), 'build');
  if (!active.length) {
    fs.rmSync(outDir, { recursive: true, force: true });
    return null;
  }
  const sig = active.map((p) => `${p.id}:${p.size}`).join(',');
  if (s.javaBuild?.sig === sig && fs.existsSync(path.join(outDir, `${s.javaBuild.sha}.zip`))) return s.javaBuild;
  await fsp.mkdir(outDir, { recursive: true });
  const tmp = path.join(outDir, 'neu.zip');
  if (active.length === 1) {
    await fsp.copyFile(fileOf(active[0]), tmp);
  } else {
    const parts = [];
    for (const p of active) parts.push(await pf.readZip(fileOf(p)));
    await pf.writeZip(pf.mergeJava(parts), tmp);
  }
  const size = fs.statSync(tmp).size;
  if (size > JAVA_LIMIT) {
    fs.rmSync(tmp, { force: true });
    throw new UserError(`Die aktiven Java-Packs sind zusammen ${Math.round(size / 1048576)} MB groß. Der Java-Client lädt höchstens 250 MB. Bitte weniger Packs aktivieren.`);
  }
  const sha = pf.sha1File(tmp);
  for (const f of fs.readdirSync(outDir)) if (f !== 'neu.zip') fs.rmSync(path.join(outDir, f), { force: true });
  fs.renameSync(tmp, path.join(outDir, `${sha}.zip`));
  return { sig, sha, size };
}

function applyJavaProps(s, notes) {
  const cfg = config.get();
  if (!cfg.serverDir || !fs.existsSync(cfg.serverDir)) { if (s.javaBuild) notes.push('Der Server-Ordner existiert noch nicht. Die Einstellungen werden beim ersten Start geschrieben.'); return; }
  const file = config.serverPath('server.properties');
  const current = properties.parse(properties.readRaw());
  let wanted;
  if (s.javaBuild) {
    if (!s.originals.props) s.originals.props = Object.fromEntries(PROP_KEYS.map((k) => [k, current[k] ?? '']));
    wanted = {
      'resource-pack': javaUrl(s, s.javaBuild.sha),
      'resource-pack-sha1': s.javaBuild.sha,
      'resource-pack-id': pf.uuidFrom(s.javaBuild.sha),
      'resource-pack-prompt': s.prompt ? JSON.stringify({ text: s.prompt }) : '',
      'require-resource-pack': String(!!s.force),
    };
  } else if (s.originals.props) {
    wanted = { ...s.originals.props, 'require-resource-pack': s.originals.props['require-resource-pack'] || 'false' };
    delete s.originals.props;
  } else {
    return;
  }
  if (Object.entries(wanted).every(([k, v]) => (current[k] ?? '') === v)) return;
  backup(file);
  properties.set(wanted);
}

async function applyGeyser(s, notes) {
  if (!support().bedrock) return;
  const active = activeOf(s, 'bedrock');
  const dir = geyserDir();
  if (!dir) {
    if (active.length) notes.push('Geyser ist nicht installiert. Die Bedrock-Packs werden angewendet, sobald Geyser da ist (Reiter „Bedrock“).');
    return;
  }
  const packsDir = path.join(dir, 'packs');
  fs.mkdirSync(packsDir, { recursive: true });
  const own = new Map(); // Dateiname -> Quelle (Pfad oder zusammengeführte Dateien)
  const mergeable = active.filter((p) => !p.encrypted && !p.hasSubpacks);
  const single = active.filter((p) => p.encrypted || p.hasSubpacks);
  if (mergeable.length === 1) single.unshift(mergeable[0]);
  for (const p of single) own.set(`dashboard-${p.id}.mcpack`, fileOf(p));
  if (mergeable.length > 1) {
    const parts = [];
    for (const p of mergeable) parts.push(await pf.readZip(fileOf(p)));
    own.set('dashboard-global.mcpack', pf.mergeBedrock(parts, mergeable.map((p) => p.name)));
  }
  if (own.size > 1) notes.push('Packs mit Unterpacks oder Verschlüsselung lassen sich nicht zusammenführen. Zwischen den einzelnen Dateien legt Geyser die Reihenfolge selbst fest.');
  for (const f of fs.readdirSync(packsDir)) if (OWN_FILE.test(f) && !own.has(f)) fs.rmSync(path.join(packsDir, f), { force: true });
  for (const [name, src] of own) {
    const dest = path.join(packsDir, name);
    if (typeof src === 'string') await fsp.copyFile(src, dest);
    else await pf.writeZip(src, dest);
  }

  const cfgFile = path.join(dir, 'config.yml');
  if (!fs.existsSync(cfgFile)) {
    notes.push('Geyser hat noch keine config.yml angelegt. Starte den Server einmal und danach neu, dann gilt die Pflicht-Einstellung.');
    return;
  }
  const text = fs.readFileSync(cfgFile, 'utf8');
  if (!s.originals.geyser) {
    s.originals.geyser = { forceResourcePacks: yamlValue(text, 'force-resource-packs') ?? 'true', enableIntegratedPack: yamlValue(text, 'enable-integrated-pack') ?? null };
  }
  let out = setYaml(text, 'force-resource-packs', String(!!s.force));
  // Geysers eigenes Pack erzwingt sonst die Annahme aller Packs. Bei ausgeschalteter Pflicht muss es deshalb aus.
  const original = s.originals.geyser.enableIntegratedPack;
  if (original !== null || yamlValue(text, 'config-version') >= 5) out = setYaml(out, 'enable-integrated-pack', s.force ? (original ?? 'true') : 'false');
  if (out !== text) { backup(cfgFile); writeTextAtomic(cfgFile, out); }
}

/** Schreibt alles auf den Server. Läuft er, geschieht das erst beim nächsten Start. */
async function applyNow({ starting = false } = {}) {
  const s = load();
  if (!s.managed) return { notes: [] };
  const inst = mcRegistry.current();
  if (!starting && inst.isRunning()) return { notes: [], deferred: true };
  const notes = [];
  s.javaBuild = await buildJava(s);
  applyJavaProps(s, notes);
  await applyGeyser(s, notes);
  s.lastApply = { at: Date.now(), notes };
  save(s);
  return { notes };
}

/** Vor jedem Serverstart aufgerufen. */
const apply = (opts) => locked(() => applyNow(opts));

/** Nach dem Speichern: anwenden und einen Fehler nicht die Änderung verwerfen lassen. */
async function applyAfterChange() {
  const r = await applyNow();
  return { notes: r.notes, deferred: !!r.deferred };
}

function changed(s) {
  s.changedAt = Date.now();
  save(s);
}

// ---------------------------------------------------------------- Verwaltung

const pathWarning = (files) => ([...files.keys()].some((n) => n.length >= 80) ? 'Enthält Pfade ab 80 Zeichen. Das macht auf manchen Bedrock-Geräten (auch Switch) Probleme.' : null);

async function addPack(s, found, source) {
  const { info, files, icon } = found;
  const same = s.packs.find((p) => p.edition === info.edition && p.kind === info.kind && (info.edition === 'bedrock' ? p.uuid === info.uuid : p.name === info.name) && !!p.fromId === !!source.fromId);
  const id = same ? same.id : crypto.randomBytes(6).toString('hex');
  const entry = {
    id, ...info, enabled: same ? same.enabled : false, addedAt: Date.now(), source: source.fromId ? 'converted' : 'upload', fromId: source.fromId || null,
    warnings: [info.edition === 'bedrock' ? pathWarning(files) : null, ...(source.warnings || [])].filter(Boolean), hasIcon: !!icon,
  };
  const file = fileOf(entry);
  await pf.writeZip(files, file);
  entry.size = fs.statSync(file).size;
  fs.rmSync(iconOf(id), { force: true });
  if (icon) { fs.mkdirSync(path.dirname(iconOf(id)), { recursive: true }); fs.writeFileSync(iconOf(id), icon); }
  if (same) s.packs[s.packs.indexOf(same)] = entry;
  else s.packs.push(entry);
  return entry;
}

async function convertPack(s, p) {
  const files = await pf.readZip(fileOf(p));
  const { files: out, report } = packconvert.convert(files, p.name, p.description);
  const skipped = Object.entries(report.skipped).map(([why, n]) => `${why}: ${n}`);
  const warnings = [`Automatisch konvertiert: ${report.converted} Texturen übertragen.`];
  if (report.animated) warnings.push(`Animationen entfallen (erstes Bild): ${report.animated}.`);
  if (skipped.length) warnings.push(`Nicht übertragbar: ${skipped.join(', ')}.`);
  const found = (await pf.analyze(out, `${p.name}.mcpack`))[0];
  found.info.name = p.name;
  return addPack(s, found, { fromId: p.id, warnings });
}

/** Nimmt eine Datei in die Verwaltung auf (hochgeladen oder heruntergeladen). */
async function addFile(file, fileName, { convert = false } = {}) {
    const found = await pf.analyze(await pf.readZip(file), fileName);
    return locked(async () => {
      const s = load();
      const added = [];
      const messages = [];
      for (const f of found) {
        const p = await addPack(s, f, {});
        added.push(p);
        if (p.kind === 'behavior') messages.push(`„${p.name}“: ${support().behaviorReason}`);
        if (p.edition === 'java' && convert) {
          if (!support().bedrock) messages.push(support().bedrockReason);
          else {
            try { added.push(await convertPack(s, p)); } catch (e) { messages.push(`„${p.name}“ wurde nicht konvertiert: ${e.message}`); }
          }
        }
      }
      changed(s);
      const r = added.some((p) => p.enabled) ? await applyAfterChange() : { notes: [] };
      return { added: added.map((p) => p.name), messages: [...messages, ...r.notes] };
    });
}

/** Nimmt eine hochgeladene Datei entgegen (Request-Stream). */
async function upload(stream, fileName, { convert = false } = {}) {
  if (!/\.(zip|mcpack|mcaddon)$/i.test(fileName)) throw new UserError('Bitte eine Datei mit der Endung .zip, .mcpack oder .mcaddon wählen.');
  const tmpDir = path.join(dirOf(), 'tmp');
  await fsp.mkdir(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, `${crypto.randomBytes(6).toString('hex')}.upload`);
  try {
    let size = 0;
    const limit = new Transform({
      transform(chunk, _e, cb) { size += chunk.length; cb(size > MAX_UPLOAD ? new UserError('Die Datei ist zu groß (mehr als 500 MB).') : null, chunk); },
    });
    await pipeline(stream, limit, fs.createWriteStream(tmp));
    return await addFile(tmp, fileName, { convert });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// ---------------------------------------------------------------- Suchen und Herunterladen (Modrinth)

const SORTS = ['relevance', 'downloads', 'follows', 'newest', 'updated'];
const mcVersionOf = () => config.get().mcVersion || config.get().pack?.minecraft || null;

/** Resource Packs bei Modrinth (dort gibt es Java-Packs). */
async function search(query, { offset = 0, sort = '', allVersions = false } = {}) {
  const mc = mcVersionOf();
  const facets = [['project_type:resourcepack']];
  if (mc && !allVersions) facets.push([`versions:${mc}`]);
  const q = String(query || '').trim().slice(0, 100);
  const off = Math.max(0, Math.min(10000, Number(offset) || 0));
  const url = `${modrinth.API}/search?query=${encodeURIComponent(q)}&facets=${encodeURIComponent(JSON.stringify(facets))}`
    + `&limit=20&offset=${off}&index=${SORTS.includes(sort) ? sort : (q ? 'relevance' : 'downloads')}`;
  const r = await modrinth.getJson(url);
  return {
    mc,
    total: r.total_hits || 0,
    hits: r.hits.map((h) => ({
      id: h.project_id, slug: h.slug, title: h.title, description: h.description, author: h.author, downloads: h.downloads, icon: h.icon_url,
      supportsVersion: mc && Array.isArray(h.versions) ? h.versions.includes(mc) : null,
    })),
  };
}

/** Die neueste passende Version eines Resource Packs; gibt es keine für diese Minecraft-Version, die neueste überhaupt. */
async function pickVersion(projectId, mc) {
  const base = `${modrinth.API}/project/${encodeURIComponent(projectId)}/version`;
  let list = mc ? await modrinth.getJson(`${base}?game_versions=${encodeURIComponent(JSON.stringify([mc]))}`) : [];
  const fits = list.length > 0;
  if (!fits) list = await modrinth.getJson(base);
  const version = list.find((v) => v.version_type === 'release') || list[0];
  const file = version?.files?.find((f) => f.primary && /.zip$/i.test(f.filename)) || version?.files?.find((f) => /.zip$/i.test(f.filename));
  if (!file) throw new UserError('Modrinth bietet für dieses Pack keine passende ZIP-Datei an.', 404);
  return { version, file, fits };
}

/** Lädt ein Pack von Modrinth und nimmt es in die Verwaltung auf (noch nicht aktiviert). */
async function install(projectId, { convert = false } = {}, job) {
  const mc = mcVersionOf();
  const project = await modrinth.getJson(`${modrinth.API}/project/${encodeURIComponent(projectId)}`);
  if (project.project_type !== 'resourcepack') throw new UserError('Das ist kein Resource Pack.');
  const { version, file, fits } = await pickVersion(projectId, mc);
  if (file.size > MAX_UPLOAD) throw new UserError('Die Datei ist zu groß (mehr als 500 MB).');
  const tmpDir = path.join(dirOf(), 'tmp');
  await fsp.mkdir(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, `${crypto.randomBytes(6).toString('hex')}.download`);
  const name = `${String(project.title).replace(/[\/:*?"<>| -]+/g, ' ').trim().slice(0, 60) || 'Pack'}.zip`;
  try {
    job.log(`Lade ${project.title} ${version.version_number} …`);
    let done = 0;
    await downloadVerified([file.url], tmp, {
      sha1: file.hashes?.sha1, allowedHosts: new Set(['cdn.modrinth.com']), label: file.filename,
      onBytes: (n) => { done += n; job.progress(done, file.size, `${(done / 1048576).toFixed(1)} MB`); },
    });
    if (!fits && mc) job.log(`Hinweis: Für Minecraft ${mc} gibt es keine eigene Version. Die neueste wurde geladen.`);
    const r = await addFile(tmp, name, { convert });
    for (const m of r.messages) job.log(m);
    job.log('Fertig. Jetzt in der Liste aktivieren.');
    return r;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function find(s, id) {
  const p = ID_RE.test(id) && s.packs.find((x) => x.id === id);
  if (!p) throw new UserError('Dieses Pack gibt es nicht.', 404);
  return p;
}

function setEnabled(id, enabled) {
  return locked(async () => {
    const s = load();
    const p = find(s, id);
    const linked = [p, ...s.packs.filter((x) => x.fromId === p.id)];
    if (enabled) {
      if (p.kind === 'behavior') throw new UserError(support().behaviorReason, 409);
      if (p.edition === 'bedrock' && !support().bedrock) throw new UserError(support().bedrockReason, 409);
      s.managed = true;
    }
    for (const x of linked) if (x.kind === 'resources' && (x.edition === 'java' || support().bedrock)) x.enabled = !!enabled;
    changed(s);
    try {
      return await applyAfterChange();
    } catch (e) {
      for (const x of linked) x.enabled = !enabled;
      save(s);
      throw e;
    }
  });
}

/** Verschiebt ein Pack innerhalb seiner Gruppe (Java bzw. Bedrock). Oben gewinnt. */
function move(id, direction) {
  return locked(async () => {
    const s = load();
    const p = find(s, id);
    const group = s.packs.filter((x) => x.edition === p.edition && x.kind === p.kind);
    const other = group[group.indexOf(p) + (direction === 'up' ? -1 : 1)];
    if (!other) return { notes: [] };
    const a = s.packs.indexOf(p);
    const b = s.packs.indexOf(other);
    [s.packs[a], s.packs[b]] = [other, p];
    changed(s);
    return applyAfterChange();
  });
}

function remove(id) {
  return locked(async () => {
    const s = load();
    const p = find(s, id);
    s.packs = s.packs.filter((x) => x !== p);
    for (const x of s.packs) if (x.fromId === p.id) x.fromId = null;
    changed(s);
    const r = await applyAfterChange();
    // Läuft der Server, bleibt die Datei im Geyser-Ordner bis zum nächsten Start
    fs.rmSync(fileOf(p), { force: true });
    fs.rmSync(iconOf(p.id), { force: true });
    return r;
  });
}

function convert(id) {
  return locked(async () => {
    const s = load();
    const p = find(s, id);
    if (p.edition !== 'java') throw new UserError('Nur Java-Packs lassen sich konvertieren.');
    if (!support().bedrock) throw new UserError(support().bedrockReason, 409);
    const c = await convertPack(s, p);
    c.enabled = p.enabled;
    changed(s);
    const r = await applyAfterChange();
    return { ...r, warnings: c.warnings };
  });
}

function setForce(enabled) {
  return locked(async () => {
    const s = load();
    s.force = !!enabled;
    s.managed = true;
    changed(s);
    return applyAfterChange();
  });
}

function setOptions({ urlBase, prompt }) {
  return locked(async () => {
    const s = load();
    if (urlBase !== undefined) {
      const u = String(urlBase).trim().replace(/\/+$/, '');
      if (u && !/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(u)) throw new UserError('Bitte eine Adresse wie http://meine-domain.de:3000 angeben (ohne Pfad).');
      s.urlBase = u;
    }
    if (prompt !== undefined) s.prompt = String(prompt).replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
    changed(s);
    return applyAfterChange();
  });
}

/** Packs, die jemand von Hand in den Geyser-Ordner gelegt hat. */
function foreignPacks() {
  const dir = support().bedrock && geyserDir();
  if (!dir) return [];
  try {
    return fs.readdirSync(path.join(dir, 'packs')).filter((f) => /\.(zip|mcpack)$/i.test(f) && !OWN_FILE.test(f));
  } catch { return []; }
}

/** Übernimmt ein von Hand abgelegtes Pack in die Verwaltung (vorher wird gesichert). */
function adopt(name) {
  if (!foreignPacks().includes(name)) throw new UserError('Diese Datei gibt es nicht.', 404);
  if (mcRegistry.current().isRunning()) throw new UserError('Bitte zuerst den Server stoppen.', 409);
  const src = path.join(geyserDir(), 'packs', name);
  return locked(async () => {
    const s = load();
    const found = await pf.analyze(await pf.readZip(src), name);
    for (const f of found) (await addPack(s, f, {})).enabled = f.info.kind === 'resources';
    backup(src);
    fs.rmSync(src, { force: true });
    s.managed = true;
    changed(s);
    return applyAfterChange();
  });
}

async function state() {
  const s = load();
  const cfg = config.get();
  const sup = support();
  const inst = mcRegistry.current();
  const jar = geyserJar();
  const dir = sup.bedrock ? geyserDir() : null;
  let yml = null;
  try { yml = fs.readFileSync(path.join(dir, 'config.yml'), 'utf8'); } catch { /* noch keine */ }
  const format = await serverPackFormat();
  const running = inst.isRunning();
  const base = baseUrl(s);
  const compat = (p) => {
    if (p.kind === 'behavior') return { level: 'unsupported', text: 'Auf diesem Servertyp nicht lauffähig' };
    if (p.edition === 'bedrock') return sup.bedrock ? { level: 'ok', text: p.minEngine ? `Bedrock ab ${p.minEngine}` : 'Bedrock' } : { level: 'unsupported', text: 'Ohne Geyser nicht möglich' };
    const range = p.formatMin == null ? '' : p.formatMin === p.formatMax ? `Pack-Format ${p.formatMin}` : `Pack-Format ${p.formatMin}–${p.formatMax}`;
    if (format == null || p.formatMin == null) return { level: 'unknown', text: range || 'Java, Format unbekannt' };
    return format >= p.formatMin && format <= p.formatMax ? { level: 'ok', text: `${range}, passt zum Server` } : { level: 'warn', text: `${range}, Server erwartet ${format}` };
  };
  return {
    force: s.force,
    managed: s.managed,
    running,
    restartNeeded: running && s.changedAt > inst.startedAt,
    server: { type: cfg.type, typeLabel: typeInfo().label, mcVersion: cfg.mcVersion || cfg.pack?.minecraft || null, packFormat: format },
    support: sup,
    geyser: {
      installed: !!jar,
      version: jar ? await geyserVersion(jar).catch(() => null) : null,
      configFound: !!yml,
      forceResourcePacks: yml ? yamlValue(yml, 'force-resource-packs') ?? null : null,
      transport: yml ? yamlValue(yml, 'transport') ?? null : null,
      packsDir: dir && !hosted.enabled() ? path.join(dir, 'packs') : null,
    },
    java: { urlBase: s.urlBase, autoBase: autoBase(), url: s.javaBuild ? javaUrl(s, s.javaBuild.sha) : null, warning: urlWarning(base), prompt: s.prompt, size: s.javaBuild?.size || null },
    packs: s.packs.map((p) => ({ ...p, compat: compat(p) })),
    foreign: foreignPacks(),
    notes: s.lastApply?.notes || [],
  };
}

function icon(id) {
  if (!ID_RE.test(id)) return null;
  const f = iconOf(id);
  return fs.existsSync(f) ? f : null;
}

/** Datei für den öffentlichen Download durch Java-Clients (nur das aktuell gebaute Pack). */
function publicFile(serverId, sha) {
  if (!/^[a-f0-9]{8}$/.test(serverId) || !/^[a-f0-9]{40}$/.test(sha)) return null;
  const f = path.join(ROOT, serverId, 'build', `${sha}.zip`);
  return fs.existsSync(f) ? f : null;
}

/** Beim Entfernen eines Servers. */
function forget(id) {
  if (/^[a-f0-9]{8}$/.test(id)) fs.rmSync(path.join(ROOT, id), { recursive: true, force: true });
}

module.exports = { state, search, install, upload, setEnabled, move, remove, convert, setForce, setOptions, adopt, apply, icon, publicFile, forget, support, geyserJar, geyserVersion, geyserDir, addonDir };