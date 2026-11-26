'use strict';
// "Java Health Regeneration".
// Befund (Geyser-Quellcode): Leben, Hunger und Sättigung berechnet ausschließlich der Java-Server. Geyser schaltet die
// eigene Regeneration des Bedrock-Clients ab (GeyserSession: naturalregeneration=false) und zeigt nur die Werte des
// Servers an (JavaSetHealthTranslator). Bedrock-Spieler haben also schon die Java-Mechanik. Ein Zusatz-Plugin würde
// doppelt heilen und wird deshalb bewusst nicht installiert.
// Der Schalter stellt sicher, dass die Voraussetzung dafür gilt: die Spielregel für natürliche Regeneration ist an.
// Beim Ausschalten kommt der vorherige Wert zurück.
const fs = require('fs');
const config = require('./config');
const mcRegistry = require('./mc');
const resourcepacks = require('./resourcepacks');
const { UserError } = require('./util');

const RULES = ['natural_health_regeneration', 'naturalRegeneration']; // neuer Name ab 1.21.11, davor der alte
const SUSPICIOUS = /regen|heal(th)?|saturation|hunger|oldcombat|bedrockcombat/i;

const get = () => ({ enabled: false, original: null, applied: null, ...(config.get().javaRegen || {}) });
const put = (patch) => { const next = { ...get(), ...patch }; config.update({ javaRegen: next }); return next; };

/** Schickt "gamerule …" und liest die Antwort aus der Konsole. */
async function ask(inst, rule, value) {
  // Je nach Version: "Gamerule x is currently set to: true" oder "Game rule x is currently set to true"
  const re = new RegExp(`Game ?rule (?:minecraft:)?${rule} is ${value === undefined ? 'currently' : 'now'} set to:? (true|false)`, 'i');
  const wait = inst.waitForLine(re, 4000);
  inst.command(`gamerule ${rule}${value === undefined ? '' : ` ${value}`}`, true);
  try { return (await wait).match(re)[1].toLowerCase() === 'true'; } catch { return null; }
}

async function findRule(inst) {
  for (const rule of RULES) {
    const value = await ask(inst, rule);
    if (value !== null) return { rule, value };
  }
  return null;
}

const busy = new Set();
/** Setzt die Spielregel passend zum Schalter. Geht nur bei laufendem Server, sonst beim nächsten Start. */
async function sync() {
  const inst = mcRegistry.current();
  const state = get();
  if (inst.state !== 'läuft' || busy.has(inst.id)) return state;
  if (!state.enabled && state.original === null) return state;
  busy.add(inst.id);
  try {
    const found = await findRule(inst);
    if (!found) {
      inst.sys('Java Health Regeneration: Die Spielregel konnte nicht gelesen werden.');
      return put({ applied: { at: Date.now(), ok: false } });
    }
    if (state.enabled) {
      const original = state.original === null ? found.value : state.original;
      let ok = found.value;
      if (!ok) ok = (await ask(inst, found.rule, true)) === true;
      if (ok && !found.value) inst.sys('Java Health Regeneration: natürliche Regeneration eingeschaltet.');
      return put({ original, applied: { at: Date.now(), ok, rule: found.rule, value: ok } });
    }
    let value = found.value;
    if (value !== state.original) value = await ask(inst, found.rule, state.original);
    const ok = value === state.original;
    if (ok) inst.sys(`Java Health Regeneration aus: ursprünglicher Wert (${state.original}) wiederhergestellt.`);
    return put({ original: ok ? null : state.original, applied: { at: Date.now(), ok, rule: found.rule, value } });
  } finally {
    busy.delete(inst.id);
  }
}

async function setEnabled(enabled) {
  if (!resourcepacks.support().bedrock) throw new UserError(resourcepacks.support().bedrockReason, 409);
  put({ enabled: !!enabled, applied: null }); // ein früheres Prüfergebnis gilt nach dem Umschalten nicht mehr
  await sync();
  return status();
}

function suspiciousAddons() {
  const dir = resourcepacks.addonDir();
  if (!dir) return [];
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.jar') && SUSPICIOUS.test(f)); } catch { return []; }
}

async function status() {
  const state = get();
  const jar = resourcepacks.geyserJar();
  const inst = mcRegistry.current();
  return {
    ...state,
    supported: resourcepacks.support().bedrock,
    geyser: jar ? { version: await resourcepacks.geyserVersion(jar).catch(() => null) } : null,
    running: inst.state === 'läuft',
    pending: inst.state !== 'läuft' && (state.enabled ? !(state.applied?.ok && state.applied.value === true) : state.original !== null),
    addons: suspiciousAddons(),
  };
}

module.exports = { status, setEnabled, sync };
