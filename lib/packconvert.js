'use strict';
// Java-Resource-Pack → Bedrock-Resource-Pack, soweit technisch möglich.
// Übertragen werden Texturen (Blöcke, Items, Mobs, Umgebung …) mit der Namens-Zuordnung aus GeyserMC PackConverter (MIT).
// Nicht übertragbar sind u. a. 3D-Modelle, Blockstates, Schriften, Shader, Sounds und eigene Items.
const { PNG } = require('pngjs');
const { uuidFrom, looseJson, plainText } = require('./packfiles');
const { UserError } = require('./util');

const RAW = require('./mappings/java2bedrock-textures.json');
const TGA = require('./mappings/java2bedrock-tga.json');
const DIRS = { block: 'blocks', item: 'items', gui: 'ui' };

/** "block/stone" -> Liste der Zielnamen (wie in PackConverter: Werte ohne Ordner gehören in den Ordner des Eintrags). */
function flatten(node, key, parent, out) {
  const prefix = parent ? `${parent}/` : '';
  if (typeof node === 'string') out.set(key, [prefix + node]);
  else if (Array.isArray(node)) out.set(key, node.map((v) => prefix + v));
  else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) flatten(v, `${key}/${k}`, key, out);
}
const MAP = new Map();
for (const [k, v] of Object.entries(RAW)) flatten(v, k, null, MAP);

/** Bedrock-Pfade (ohne .png) für eine Java-Textur (relativ zu textures/, ohne .png). */
function targets(rel) {
  const root = rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : '';
  return (MAP.get(rel) || [rel]).map((item) => {
    const p = item.includes('/') ? item : `${root}/${item}`;
    const i = p.indexOf('/');
    const dir = p.slice(0, i);
    return `${DIRS[dir] || dir}${p.slice(i)}`.replace(/^\//, '');
  });
}

function toTga(png) {
  const { width, height, data } = png;
  const out = Buffer.alloc(18 + width * height * 4);
  out[2] = 2; // unkomprimiert, Echtfarben
  out.writeUInt16LE(width, 12);
  out.writeUInt16LE(height, 14);
  out[16] = 32;
  out[17] = 0x28; // 8 Bit Alpha, Ursprung oben links
  for (let i = 0, o = 18; i < width * height * 4; i += 4, o += 4) {
    out[o] = data[i + 2]; out[o + 1] = data[i + 1]; out[o + 2] = data[i]; out[o + 3] = data[i + 3];
  }
  return out;
}

/** Animierte Texturen sind in Java ein hoher Streifen. Bedrock bräuchte eigene Angaben, deshalb nur das erste Bild. */
function firstFrame(png) {
  if (png.height <= png.width || png.height % png.width !== 0) return null;
  const out = new PNG({ width: png.width, height: png.width });
  png.data.copy(out.data, 0, 0, png.width * png.width * 4);
  return out;
}

/** files: Map des Java-Packs. Ergebnis: { files, report }. */
function convert(files, name, description) {
  const out = new Map();
  const report = { converted: 0, animated: 0, skipped: {} };
  const skip = (why) => { report.skipped[why] = (report.skipped[why] || 0) + 1; };

  for (const [file, buf] of files) {
    if (file === 'pack.png') { out.set('pack_icon.png', buf); continue; }
    if (file === 'pack.mcmeta' || file.endsWith('.mcmeta')) continue;
    const m = file.match(/^assets\/([^/]+)\/(.+)$/);
    if (!m) { skip(/^[^/]+\.(txt|md|json)$/.test(file) ? 'sonstige Dateien' : 'Overlays und sonstige Ordner'); continue; }
    const [, ns, rest] = m;
    if (/^models\/|^blockstates\/|^items\//.test(rest)) { skip('3D-Modelle, Blockstates und eigene Items'); continue; }
    if (/^sounds/.test(rest)) { skip('Sounds'); continue; }
    if (/^font\//.test(rest) || /^textures\/font\//.test(rest)) { skip('Schriftarten'); continue; }
    if (/^shaders\/|^post_effect\//.test(rest)) { skip('Shader'); continue; }
    if (/^lang\/|^texts\//.test(rest)) { skip('Sprachtexte'); continue; }
    if (!rest.startsWith('textures/') || !rest.endsWith('.png')) { skip('sonstige Dateien'); continue; }
    if (ns !== 'minecraft') { skip('Texturen fremder Namensräume (Mods, eigene Items)'); continue; }
    const rel = rest.slice('textures/'.length, -4);
    if (rel.startsWith('gui/')) { if (!MAP.has(rel)) { skip('Oberfläche (GUI, in Bedrock anders aufgebaut)'); continue; } }

    let png = null;
    const outputs = targets(rel);
    const needsDecode = files.has(`${file}.mcmeta`) || outputs.some((t) => TGA[`textures/${t}.png`]);
    let data = buf;
    if (needsDecode) {
      try { png = PNG.sync.read(buf); } catch { skip('beschädigte Bilder'); continue; }
      const meta = looseJson(files.get(`${file}.mcmeta`));
      const frame = meta?.animation ? firstFrame(png) : null;
      if (frame) { png = frame; data = PNG.sync.write(frame); report.animated++; }
    }
    for (const t of outputs) {
      const dest = `textures/${t}.png`;
      const tga = TGA[dest];
      if (tga) {
        out.set(tga.tga, toTga(png));
        if (tga.keep) out.set(dest, data);
      } else {
        out.set(dest, data);
      }
    }
    report.converted++;
  }
  if (!report.converted) throw new UserError('Dieses Java-Pack enthält keine Texturen, die sich nach Bedrock übertragen lassen (nur Modelle, Schriften, Sounds oder Ähnliches).');

  const title = plainText(name).slice(0, 80) || 'Konvertiertes Pack';
  const seed = [...out.keys()].sort().join('|') + [...out.values()].reduce((n, b) => n + b.length, 0);
  out.set('manifest.json', Buffer.from(JSON.stringify({
    format_version: 2,
    header: { name: title, description: (plainText(description) || 'Aus Java konvertiert').slice(0, 200), uuid: uuidFrom(`conv-header:${title}:${seed}`), version: [1, 0, 0], min_engine_version: [1, 21, 0] },
    modules: [{ type: 'resources', uuid: uuidFrom(`conv-module:${title}:${seed}`), version: [1, 0, 0] }],
  }, null, 2)));
  return { files: out, report };
}

module.exports = { convert, targets };
