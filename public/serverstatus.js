'use strict';
/* Status aller Server: Auswahl mit Statuspunkt oben im Menü und Karte „Alle Server“ in der Info-Leiste.
   Lokal läuft höchstens ein Server, im Mehrbenutzer-Betrieb können es mehrere sein. */
const SRVSTAT = { list: [], hosted: false, sig: '', open: false };

const SRV_LABEL = { aus: 'aus', startet: 'startet', läuft: 'läuft', stoppt: 'stoppt' };
const srvClass = (s) => (s.state === 'läuft' ? 'on' : s.state !== 'aus' ? 'busy' : s.crashed ? 'crashed' : 'off');
const srvText = (s) => (s.state === 'aus' && s.crashed ? 'abgestürzt' : SRV_LABEL[s.state] || s.state);
const srvDot = (s) => el('span', { class: `sdot ${srvClass(s)}`, title: srvText(s), 'aria-hidden': 'true' });
// Lokal wird erst gewechselt, wenn der ausgewählte Server aus ist
const srvLocked = () => !SRVSTAT.hosted && SRVSTAT.list.some((s) => s.active && s.state !== 'aus');

async function switchServer(id) {
  await api('POST', '/api/servers/activate', { id });
  location.reload();
}

function srvMeta(s) {
  if (s.state !== 'läuft') return srvText(s);
  // Jeder Teil wird für sich übersetzt, die zusammengesetzte Zeile passt zu keinem Eintrag der Sprachdatei
  const parts = [I18N.t(`${s.players}${s.maxPlayers ? ` / ${s.maxPlayers}` : ''} Spieler`)];
  if (s.tps != null) parts.push(`TPS ${s.tps.toFixed(1).replace('.', I18N.dec)}`);
  if (s.memMb) parts.push(`${(s.memMb / 1024).toFixed(1).replace('.', I18N.dec)} GB`);
  return parts.join(' · ');
}

/** Karte für die Info-Leiste rechts (nur bei mehr als einem Server). */
function allServersCard() {
  if (SRVSTAT.list.length < 2) return null;
  const locked = srvLocked();
  return el('section', { class: 'card rail-card' }, el('h3', {}, 'Alle Server'),
    el('ul', { class: 'srv-list' }, SRVSTAT.list.map((s) => el('li', {},
      el('button', {
        type: 'button', class: `srv-row${s.active ? ' current' : ''}`, disabled: !s.active && locked,
        title: s.active ? 'Ausgewählter Server' : locked ? 'Zum Wechseln erst den Server stoppen.' : 'Zu diesem Server wechseln',
        onclick: (e) => { if (!s.active) guarded(e.currentTarget, () => switchServer(s.id)); },
      }, srvDot(s), el('span', { class: 'srv-text' }, el('b', { 'data-no-i18n': '' }, s.name), el('span', { class: 'muted small' }, srvMeta(s))))))));
}

function renderServerSwitch() {
  const box = $('#serverSwitchBox');
  box.hidden = !SRVSTAT.list.length;
  const current = SRVSTAT.list.find((s) => s.active);
  const locked = srvLocked();
  const head = $('#serverSwitch');
  head.replaceChildren(...(current ? [srvDot(current), el('span', { class: 'srv-name', 'data-no-i18n': '' }, current.name)] : []), el('span', { class: 'srv-caret', 'aria-hidden': 'true' }, '▾'));
  head.title = current ? srvText(current) : '';
  head.setAttribute('aria-expanded', String(SRVSTAT.open));
  const list = $('#serverSwitchList');
  list.hidden = !SRVSTAT.open;
  list.replaceChildren(...SRVSTAT.list.map((s) => el('li', {}, el('button', {
    type: 'button', class: s.active ? 'current' : '', disabled: !s.active && locked, 'aria-current': s.active ? 'true' : null,
    onclick: (e) => {
      if (s.active) { SRVSTAT.open = false; renderServerSwitch(); return; }
      guarded(e.currentTarget, () => switchServer(s.id));
    },
  }, srvDot(s), el('span', { class: 'srv-name', 'data-no-i18n': '' }, s.name), el('span', { class: 'muted small' }, srvText(s))))));
  $('#serverSwitchHint').hidden = !(locked && SRVSTAT.open);
}

async function loadServerStatus() {
  const d = await api('GET', '/api/servers/status');
  SRVSTAT.hosted = d.hosted;
  SRVSTAT.list = d.servers;
  const sig = JSON.stringify(d.servers);
  if (sig === SRVSTAT.sig) return;
  SRVSTAT.sig = sig;
  renderServerSwitch();
}

(function installServerStatus() {
  const head = $('#serverSwitch');
  head.addEventListener('click', () => {
    SRVSTAT.open = !SRVSTAT.open;
    renderServerSwitch();
    if (SRVSTAT.open) loadServerStatus().catch(() => {});
  });
  const close = () => { if (SRVSTAT.open) { SRVSTAT.open = false; renderServerSwitch(); } };
  // composedPath bleibt auch gültig, wenn die Liste beim Klick neu gezeichnet wurde
  document.addEventListener('click', (e) => { if (!e.composedPath().includes($('#serverSwitchBox'))) close(); });
  $('#serverSwitchBox').addEventListener('keydown', (e) => { if (e.key === 'Escape' && SRVSTAT.open) { e.stopPropagation(); close(); head.focus(); } });
  const tick = () => { if (!document.hidden) loadServerStatus().catch(() => {}); };
  setInterval(tick, 4000);
  tick();
}());
