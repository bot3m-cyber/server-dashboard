'use strict';
// Resource-, Behavior-Packs und Add-ons: Archive lesen, erkennen, zerlegen und zusammenführen.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yauzl = require('yauzl');
const archiver = require('archiver');
const { UserError } = require('./util');

const MAX_ENTRIES = 40000;
const MAX_TOTAL = 700 * 1024 * 1024; // entpackt, Schutz vor "Zip-Bomben"

/** Liest ein ganzes Archiv in den Speicher: Map(Pfad -> Buffer). Unsichere Pfade werden abgelehnt. */
function readZip(source) {
  return new Promise((resolve, reject) => {
    const open = Buffer.isBuffer(source) ? yauzl.fromBuffer : yauzl.open;
    const bad = () => new UserError('Die Datei ist kein gültiges ZIP-Archiv oder sie ist beschädigt.');
    open(source, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(bad());
      const out = new Map();
      let total = 0;
      let count = 0;
      let failed = false;
      const fail = (e) => { if (failed) return; failed = true; try { zip.close(); } catch { /* egal */ } reject(e); };
      zip.on('error', () => fail(bad()));
      zip.on('end', () => { if (!failed) resolve(out); });
      zip.on('entry', (entry) => {
        const name = entry.fileName.replace(/\\/g, '/');
        if (name.endsWith('/') || name.startsWith('__MACOSX/') || /(^|\/)(\.DS_Store|Thumbs\.db)$/.test(name)) return zip.readEntry();
        if (name.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(name) || /^[a-zA-Z]:/.test(name)) return fail(new UserError('Das Archiv enthält unsichere Pfade.'));
        if (++count > MAX_ENTRIES) return fail(new UserError('Das Archiv enthält zu viele Dateien.'));
        zip.openReadStream(entry, (err2, rs) => {
          if (err2) return fail(bad());
          const chunks = [];
          rs.on('data', (c) => {
            total += c.length;
            if (total > MAX_TOTAL) { rs.destroy(); return fail(new UserError('Das entpackte Pack wäre zu groß (mehr als 700 MB).')); }
            chunks.push(c);
          });
          rs.on('error', () => fail(bad()));
          rs.on('end', () => { out.set(name, Buffer.concat(chunks)); zip.readEntry(); });
        });
      });
      zip.readEntry();
    });
  });
}

/** Schreibt ein Archiv mit fester Reihenfolge und festem Datum: gleiche Inhalte ergeben dieselbe Prüfsumme. */
function writeZip(files, outFile) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const tmp = `${outFile}.tmp`;
    const out = fs.createWriteStream(tmp);
    const zip = archiver('zip', { zlib: { level: 6 } });
    out.on('close', () => { try { fs.renameSync(tmp, outFile); resolve(); } catch (e) { reject(e); } });
    out.on('error', reject);
    zip.on('error', reject);
    zip.pipe(out);
    // statConcurrency 1 hält die Reihenfolge ein
    zip.options.statConcurrency = 1;
    for (const name of [...files.keys()].sort()) zip.append(files.get(name), { name, date: new Date(Date.UTC(2000, 0, 1)) });
    zip.finalize();
  });
}

const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
const sha1File = (file) => sha1(fs.readFileSync(file));

/** UUID, die sich aus einem Text ergibt (gleicher Inhalt = gleiche UUID). */
function uuidFrom(text) {
  const h = crypto.createHash('sha1').update(text).digest('hex').split('');
  h[12] = '5';
  h[16] = ((parseInt(h[16], 16) & 3) | 8).toString(16);
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/** JSON mit BOM, Kommentaren oder Komma vor der Klammer (in Packs üblich). Gibt null zurück, wenn unlesbar. */
function looseJson(buf) {
  if (!buf) return null;
  const text = buf.toString('utf8').replace(/^﻿/, '');
  try { return JSON.parse(text); } catch { /* mit Bereinigung versuchen */ }
  const clean = text
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n\r]*|\/\*[\s\S]*?\*\//g, (m, str) => str || '')
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (m, str) => str || '');
  try { return JSON.parse(clean); } catch { return null; }
}

/** Entfernt Farbcodes und macht aus Text-Komponenten einfachen Text. */
function plainText(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(plainText).join('');
  if (typeof v === 'object') return plainText(v.text || v.translate || '') + plainText(v.extra || '');
  return String(v).replace(/§./g, '').trim();
}

const version = (v) => (Array.isArray(v) ? v.join('.') : v == null ? '' : String(v));

/** Bedrock-Texte stehen oft nur als Schlüssel im Manifest (pack.name) und in texts/en_US.lang. */
function langValue(files, key) {
  if (!/^pack\./.test(key)) return key;
  for (const lang of ['de_DE', 'en_US']) {
    const buf = files.get(`texts/${lang}.lang`);
    const m = buf && buf.toString('utf8').match(new RegExp(`^\\s*${key.replace('.', '\\.')}\\s*=([^\\r\\n#]*)`, 'm'));
    if (m) return m[1].trim();
  }
  return key;
}

function describeBedrock(files, manifest) {
  const types = (manifest.modules || []).map((m) => String(m.type));
  const behavior = types.some((t) => ['data', 'script', 'client_data', 'javascript'].includes(t));
  const h = manifest.header || {};
  return {
    edition: 'bedrock',
    kind: behavior ? 'behavior' : 'resources',
    name: plainText(langValue(files, String(h.name || ''))),
    description: plainText(langValue(files, String(h.description || ''))),
    uuid: String(h.uuid || ''),
    version: version(h.version),
    minEngine: version(h.min_engine_version),
    hasSubpacks: Array.isArray(manifest.subpacks) && manifest.subpacks.length > 0,
    encrypted: files.has('contents.json') && !looseJson(files.get('contents.json')),
  };
}

function describeJava(meta) {
  const p = meta.pack || {};
  const num = (v) => (Array.isArray(v) ? v[0] : v);
  let min = num(p.min_format) ?? num(p.pack_format);
  let max = num(p.max_format) ?? num(p.pack_format);
  const sf = p.supported_formats;
  if (p.min_format == null && sf != null) {
    min = Array.isArray(sf) ? sf[0] : typeof sf === 'object' ? sf.min_inclusive : sf;
    max = Array.isArray(sf) ? sf[1] : typeof sf === 'object' ? sf.max_inclusive : sf;
  }
  return { edition: 'java', kind: 'resources', name: '', description: plainText(p.description), version: '', formatMin: min ?? null, formatMax: max ?? null };
}

/** Wurzel-Ordner innerhalb des Archivs, in denen `file` liegt (kürzester Pfad zuerst). */
function rootsOf(files, file) {
  const roots = [];
  for (const name of files.keys()) {
    if (name === file) roots.push('');
    else if (name.endsWith(`/${file}`)) roots.push(name.slice(0, -file.length));
  }
  return roots.sort((a, b) => a.length - b.length);
}

function subtree(files, root) {
  const out = new Map();
  for (const [name, buf] of files) if (name.startsWith(root)) out.set(name.slice(root.length), buf);
  return out;
}

/**
 * Zerlegt eine hochgeladene Datei in einzelne Packs.
 * Rückgabe: [{ info, files }] – ein .mcaddon kann mehrere enthalten.
 */
async function analyze(files, fileName, depth = 0) {
  const base = path.basename(fileName).replace(/\.(zip|mcpack|mcaddon)$/i, '');
  const found = [];
  // Java-Pack: pack.mcmeta im Wurzelordner (oder genau eine Ebene tiefer)
  const javaRoot = rootsOf(files, 'pack.mcmeta').find((r) => r.split('/').length <= 2);
  const manifestRoots = rootsOf(files, 'manifest.json').filter((r) => r.split('/').length <= 3);
  const hasDatapackOnly = (f) => [...f.keys()].some((n) => n.startsWith('data/')) && ![...f.keys()].some((n) => n.startsWith('assets/'));

  if (javaRoot !== undefined && !manifestRoots.includes(javaRoot)) {
    const sub = subtree(files, javaRoot);
    const meta = looseJson(sub.get('pack.mcmeta'));
    if (!meta?.pack) throw new UserError('Die pack.mcmeta in diesem Java-Pack ist beschädigt.');
    if (hasDatapackOnly(sub)) throw new UserError('Das ist ein Java-Datapack, kein Resource Pack. Datapacks gehören in den Ordner world/datapacks.');
    const info = { ...describeJava(meta), name: base };
    found.push({ info, files: sub, icon: sub.get('pack.png') || null });
    return found;
  }

  const used = [];
  for (const root of manifestRoots) {
    if (used.some((u) => root.startsWith(u))) continue; // Unterpacks gehören zum übergeordneten
    const sub = subtree(files, root);
    const manifest = looseJson(sub.get('manifest.json'));
    if (!manifest?.header?.uuid || !Array.isArray(manifest.modules)) continue;
    used.push(root);
    const info = describeBedrock(sub, manifest);
    if (!info.name) info.name = base;
    found.push({ info, files: sub, icon: sub.get('pack_icon.png') || sub.get('pack_icon.jpg') || null });
  }
  // Verschachtelte .mcpack-Dateien (üblich bei .mcaddon)
  if (depth === 0) {
    for (const [name, buf] of files) {
      if (!/\.(mcpack|zip)$/i.test(name) || used.some((u) => name.startsWith(u))) continue;
      const inner = await readZip(buf);
      if (!rootsOf(inner, 'manifest.json').length && !rootsOf(inner, 'pack.mcmeta').length) continue;
      found.push(...(await analyze(inner, name, 1)));
    }
  }
  if (!found.length && depth === 0) throw new UserError('Kein Pack erkannt. Erwartet wird ein Java-Pack (pack.mcmeta) oder ein Bedrock-Pack (manifest.json).');
  return found;
}

// ---------------------------------------------------------------- Zusammenführen

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** Tiefes Zusammenführen: Werte aus `top` gewinnen. */
function deepMerge(low, top) {
  if (!isObj(low) || !isObj(top)) return top === undefined ? low : top;
  const out = { ...low };
  for (const [k, v] of Object.entries(top)) out[k] = k in low ? deepMerge(low[k], v) : v;
  return out;
}

const unique = (arr) => [...new Map(arr.map((v) => [JSON.stringify(v), v])).values()];
const toJson = (v) => Buffer.from(JSON.stringify(v, null, 1), 'utf8');

/** Fügt die Dateien zusammen. `packs` ist nach Priorität sortiert (erstes gewinnt). `merger` regelt Sammeldateien. */
function mergeFiles(packs, merger) {
  const out = new Map();
  for (const files of [...packs].reverse()) {
    for (const [name, buf] of files) {
      if (!out.has(name)) { out.set(name, buf); continue; }
      const merged = merger(name, out.get(name), buf);
      out.set(name, merged || buf);
    }
  }
  return out;
}

function mergeJson(low, top, fn) {
  const a = looseJson(low);
  const b = looseJson(top);
  return a === null || b === null ? null : toJson(fn(a, b));
}

/** Sammeldateien eines Java-Packs. */
function javaMerger(name, low, top) {
  if (/^assets\/[^/]+\/lang\/.+\.json$/.test(name) || /^assets\/[^/]+\/sounds\.json$/.test(name)) return mergeJson(low, top, deepMerge);
  if (/^assets\/[^/]+\/font\/.+\.json$/.test(name)) return mergeJson(low, top, (a, b) => ({ ...a, ...b, providers: unique([...(b.providers || []), ...(a.providers || [])]) }));
  if (/^assets\/[^/]+\/atlases\/.+\.json$/.test(name)) return mergeJson(low, top, (a, b) => ({ ...a, ...b, sources: unique([...(a.sources || []), ...(b.sources || [])]) }));
  if (name === 'pack.mcmeta') {
    return mergeJson(low, top, (a, b) => {
      const out = { ...a, ...b };
      const entries = [...(a.overlays?.entries || []), ...(b.overlays?.entries || [])];
      if (entries.length) out.overlays = { entries: unique(entries) };
      return out;
    });
  }
  return null;
}

/** Sammeldateien eines Bedrock-Packs. */
function bedrockMerger(name, low, top) {
  if (/^textures\/(item_texture|terrain_texture)\.json$/.test(name) || name === 'sounds.json' || name === 'sounds/sound_definitions.json' || name === 'blocks.json' || name === 'biomes_client.json') {
    return mergeJson(low, top, deepMerge);
  }
  if (name === 'textures/flipbook_textures.json' || name === 'textures/textures_list.json') return mergeJson(low, top, (a, b) => unique([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]));
  if (name === 'ui/_ui_defs.json') return mergeJson(low, top, (a, b) => ({ ...a, ...b, ui_defs: unique([...(a.ui_defs || []), ...(b.ui_defs || [])]) }));
  if (name.endsWith('.lang')) return Buffer.concat([low, Buffer.from('\n'), top]);
  if (name === 'texts/languages.json') return mergeJson(low, top, (a, b) => unique([...a, ...b]));
  return null;
}

function mergeJava(packs) {
  return mergeFiles(packs, javaMerger);
}

/** Mehrere Bedrock-Packs zu einem. Die UUID hängt vom Inhalt ab, damit Clients Änderungen neu laden. */
function mergeBedrock(packs, names) {
  const manifests = packs.map((f) => looseJson(f.get('manifest.json')) || {});
  const files = mergeFiles(packs.map((f) => new Map([...f].filter(([n]) => n !== 'manifest.json' && n !== 'contents.json' && n !== 'signatures.json'))), bedrockMerger);
  const hash = crypto.createHash('sha1');
  for (const name of [...files.keys()].sort()) hash.update(name).update('\0').update(files.get(name));
  const digest = hash.digest('hex');
  const newer = (a, b) => { for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0) ? a : b; } return a; };
  const minEngine = manifests.map((m) => m.header?.min_engine_version).filter(Array.isArray).reduce(newer, [1, 16, 0]);
  const capabilities = unique(manifests.flatMap((m) => m.capabilities || []));
  const manifest = {
    format_version: 2,
    header: { name: 'Server Packs', description: names.join(', ').slice(0, 250), uuid: uuidFrom(`header:${digest}`), version: [1, 0, 0], min_engine_version: minEngine },
    modules: [{ type: 'resources', uuid: uuidFrom(`module:${digest}`), version: [1, 0, 0] }],
  };
  if (capabilities.length) manifest.capabilities = capabilities;
  files.set('manifest.json', toJson(manifest));
  return files;
}

module.exports = { readZip, writeZip, analyze, mergeJava, mergeBedrock, sha1, sha1File, uuidFrom, looseJson, plainText };
