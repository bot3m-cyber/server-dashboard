'use strict';
/* "Force Global Resources" (Schalter unter Server-Einstellungen, eigene Verwaltungsseite) und
   "Java Health Regeneration" (Karte im Reiter Bedrock). */

const SWITCH_HINT = 'Auf einer echten Nintendo Switch noch nicht getestet. Bitte einmal mit der Switch über BedrockConnect beitreten und prüfen.';
const switchHint = () => el('p', { class: 'muted small switch-hint' }, el('span', { class: 'tag warn-tag' }, 'Switch: noch zu testen'), ' ', SWITCH_HINT);

function switchLine(checked, title, text, onChange) {
  const cb = el('input', { type: 'checkbox' });
  cb.checked = !!checked;
  cb.addEventListener('change', () => guarded(cb, async () => {
    try { await onChange(cb.checked); } catch (e) { cb.checked = !cb.checked; throw e; }
  }));
  return el('label', { class: 'checkline switch-line' }, cb, el('span', {}, el('b', {}, title), el('br'), el('span', { class: 'muted small' }, text)));
}

function reportResult(r, ok) {
  if (r?.deferred) toast('Gespeichert. Gilt nach einem Neustart des Servers.', 'ok');
  else if (ok) toast(ok, 'ok');
  for (const m of [...(r?.messages || []), ...(r?.notes || [])]) toast(m, 'info', 12000);
}

// ---------------------------------------------------------------- Menüpunkt
// Er erscheint, sobald „Force Global Resources“ an ist oder der Server schon Packs hat
function updatePacksNav(s) {
  const b = document.querySelector('#tabs [data-tab=packs]');
  if (b) b.hidden = !(s.force || s.packs.length);
}

// ---------------------------------------------------------------- Schalter unter Server-Einstellungen

async function loadForceCard() {
  const box = $('#forceCard');
  const s = await api('GET', '/api/packs');
  updatePacksNav(s);
  const active = s.packs.filter((p) => p.enabled).length;
  box.replaceChildren(...[
    el('h2', {}, 'Resource Packs'),
    switchLine(s.force, 'Force Global Resources', 'Alle aktiven Resource Packs werden beim Beitritt automatisch geladen und sind Pflicht. Ausgeschaltet dürfen Spieler sie ablehnen.', async (on) => {
      reportResult(await api('POST', '/api/packs/force', { enabled: on }), on ? 'Resource Packs sind jetzt Pflicht.' : 'Resource Packs sind jetzt freiwillig.');
      await loadForceCard();
    }),
    s.force ? null : el('p', { class: 'muted small' }, 'Einschalten, um Packs zu suchen, herunterzuladen und zu verwalten.'),
    s.force ? el('div', { class: 'row' }, el('button', { class: 'btn primary', type: 'button', onclick: () => showTab('packs') }, 'Resource-Pack-Verwaltung öffnen →'), el('span', { class: 'muted small' }, `${active} Pack(s) aktiv`)) : null,
    s.restartNeeded ? el('div', { class: 'banner warn' }, 'Der Server läuft. Änderungen gelten nach einem Neustart des Servers.') : null,
  ].filter(Boolean));
}

// ---------------------------------------------------------------- Verwaltungsseite

function packRow(p, group, i, s) {
  const converted = s.packs.some((x) => x.fromId === p.id);
  const behavior = p.kind === 'behavior';
  const cb = el('input', { type: 'checkbox', 'aria-label': 'Pack aktivieren', title: behavior ? s.support.behaviorReason : 'Pack aktivieren' });
  cb.checked = p.enabled;
  cb.addEventListener('change', () => guarded(cb, async () => {
    try { reportResult(await api('POST', '/api/packs/toggle', { id: p.id, enabled: cb.checked })); } finally { await loadPacks(); }
  }));
  const act = (label, title, fn, cls = '') => el('button', { class: `btn small ghost ${cls}`, type: 'button', title, 'aria-label': title, onclick: (e) => guarded(e.currentTarget, async () => { await fn(); await loadPacks(); }) }, label);
  const compatClass = { ok: 'good-tag', warn: 'warn-tag', unsupported: 'red', unknown: '' }[p.compat.level];
  return el('li', { class: `pack-item${p.enabled ? ' on' : ''}` },
    p.hasIcon ? el('img', { class: 'pack-icon', src: `/api/packs/icon/${p.id}?v=${p.addedAt}`, alt: '', loading: 'lazy' }) : el('span', { class: 'pack-icon empty', 'aria-hidden': 'true' }, '🧩'),
    el('div', { class: 'pack-text' },
      el('b', { 'data-no-i18n': '' }, p.name),
      p.description ? el('div', { class: 'muted small', 'data-no-i18n': '' }, p.description) : null,
      el('div', { class: 'pack-tags' },
        el('span', { class: `tag ${compatClass}` }, p.compat.text),
        p.version ? el('span', { class: 'tag' }, `Version ${p.version}`) : null,
        el('span', { class: 'tag' }, formatBytes(p.size)),
        p.source === 'converted' ? el('span', { class: 'tag' }, 'aus Java konvertiert') : null),
      p.warnings.length ? el('details', { class: 'small muted' }, el('summary', {}, 'Hinweise'), el('ul', {}, p.warnings.map((w) => el('li', {}, w)))) : null),
    el('div', { class: 'pack-actions' },
      el('label', { class: 'checkline switch-line mini' }, cb),
      behavior ? null : act('↑', 'Höher (gewinnt bei Überschneidungen)', () => api('POST', '/api/packs/move', { id: p.id, direction: 'up' })),
      behavior ? null : act('↓', 'Niedriger', () => api('POST', '/api/packs/move', { id: p.id, direction: 'down' })),
      p.edition === 'java' && s.support.bedrock && !converted ? act('→ Bedrock', 'In ein Bedrock-Pack konvertieren', async () => { const r = await api('POST', '/api/packs/convert', { id: p.id }); reportResult(r, 'Konvertiert.'); }) : null,
      act('🗑', 'Pack löschen', async () => {
        if (!await confirmDialog('Pack löschen?', el('p', { 'data-no-i18n': '' }, p.name), 'Löschen')) return;
        reportResult(await api('POST', '/api/packs/delete', { id: p.id }), 'Gelöscht.');
      }, 'danger')));
}

function packList(title, lead, packs, s, empty) {
  return el('div', { class: 'card' },
    el('h2', {}, title),
    el('p', { class: 'muted small' }, lead),
    packs.length ? el('ol', { class: 'pack-list' }, packs.map((p, i) => packRow(p, packs, i, s))) : el('p', { class: 'muted' }, empty));
}

async function uploadPacks(files, convert) {
  const status = $('#packUploadStatus');
  for (const f of files) {
    status.textContent = `Lade ${f.name} hoch …`;
    try {
      const res = await fetch('/api/packs/upload', {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(f.name), 'X-Convert': convert ? '1' : '0' }, body: f,
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `Fehler ${res.status}`);
      reportResult(data, `${data.added.length} Pack(s) hinzugefügt. Zum Verwenden aktivieren.`);
    } catch (e) {
      toast(`${f.name}: ${e.message}`, 'error', 12000);
    }
  }
  await loadPacks();
}

function uploadCard(s) {
  const input = el('input', { type: 'file', accept: '.zip,.mcpack,.mcaddon', multiple: true, hidden: true });
  const convert = el('input', { type: 'checkbox' });
  convert.checked = s.support.bedrock;
  convert.disabled = !s.support.bedrock;
  input.addEventListener('change', () => { if (input.files.length) uploadPacks([...input.files], convert.checked); });
  const zone = el('div', { class: 'pack-drop', tabindex: '0', role: 'button', onclick: () => input.click(), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } } },
    el('b', {}, 'Packs hierher ziehen oder auswählen'), el('span', { class: 'muted small' }, '.zip, .mcpack, .mcaddon (bis 500 MB)'));
  for (const ev of ['dragenter', 'dragover']) zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); if (e.dataTransfer.files.length) uploadPacks([...e.dataTransfer.files], convert.checked); });
  return el('div', { class: 'card' },
    el('h2', {}, 'Hochladen'),
    zone, input,
    el('label', { class: 'checkline small' }, convert, el('span', {}, 'Java-Packs zusätzlich automatisch in Bedrock-Packs konvertieren (Texturen; Modelle, Schriften, Shader und Sounds sind nicht übertragbar)')),
    el('div', { id: 'packUploadStatus', class: 'muted small', 'aria-live': 'polite' }));
}

function javaOptionsCard(s) {
  const url = el('input', { type: 'text', value: s.java.urlBase, placeholder: s.java.autoBase });
  const prompt = el('input', { type: 'text', value: s.java.prompt, maxlength: '200', placeholder: 'Hinweistext für Java-Spieler (optional)' });
  return el('div', { class: 'card' },
    el('h2', {}, 'Download für Java-Spieler'),
    el('p', { class: 'muted small' }, 'Java-Spieler laden das Pack direkt vom Dashboard. Die Adresse muss für sie erreichbar sein und das Dashboard muss laufen.'),
    el('div', { class: 'row' }, el('label', { class: 'pack-field' }, 'Adresse des Dashboards (leer = automatisch)', url)),
    el('div', { class: 'row' }, el('label', { class: 'pack-field' }, 'Hinweistext', prompt)),
    el('div', { class: 'row' }, el('button', {
      class: 'btn', type: 'button',
      onclick: (e) => guarded(e.currentTarget, async () => { reportResult(await api('POST', '/api/packs/options', { urlBase: url.value, prompt: prompt.value }), 'Gespeichert.'); await loadPacks(); }),
    }, 'Speichern')),
    s.java.url ? el('p', { class: 'small' }, 'Aktuelles Pack: ', el('code', { 'data-no-i18n': '' }, s.java.url), ` (${formatBytes(s.java.size)})`) : el('p', { class: 'muted small' }, 'Noch kein Java-Pack aktiv.'),
    s.java.warning ? el('div', { class: 'banner warn' }, s.java.warning) : null);
}

// ---------------------------------------------------------------- Suchen und Herunterladen (Modrinth)
// Die Karte bleibt beim Neuzeichnen der Seite erhalten, damit Suchbegriff und Treffer nicht verschwinden
const PACKSEARCH = { card: null, run: null, server: null, offset: 0, token: 0, loaded: false };

function searchCard(s) {
  if (PACKSEARCH.card) return PACKSEARCH.card;
  const input = el('input', { type: 'search', placeholder: 'Resource Packs suchen (leer lassen zum Durchstöbern) …', maxlength: '100', 'aria-label': 'Resource Packs suchen' });
  const sort = el('select', { 'aria-label': 'Sortierung' }, [['downloads', 'Beliebteste'], ['relevance', 'Relevanz'], ['updated', 'Zuletzt aktualisiert'], ['newest', 'Neueste']].map(([v, t]) => el('option', { value: v }, t)));
  const all = el('input', { type: 'checkbox' });
  const convert = el('input', { type: 'checkbox' });
  convert.checked = s.support.bedrock;
  convert.disabled = !s.support.bedrock;
  const list = el('ul', { class: 'pack-hits' });
  const count = el('p', { class: 'muted small' });
  const more = el('button', { class: 'btn small', type: 'button', hidden: true, onclick: () => run(false) }, 'Mehr anzeigen');

  const hit = (h) => el('li', { class: 'pack-hit' },
    h.icon ? el('img', { src: h.icon, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : el('span', { class: 'noicon', 'aria-hidden': 'true' }),
    el('div', { class: 'pack-text' },
      el('b', { 'data-no-i18n': '' }, el('a', { href: `https://modrinth.com/resourcepack/${encodeURIComponent(h.slug)}`, target: '_blank', rel: 'noopener' }, h.title)),
      el('div', { class: 'muted small', 'data-no-i18n': '' }, h.description),
      el('div', { class: 'pack-tags' },
        el('span', { class: 'tag' }, `⬇ ${Intl.NumberFormat('de-DE', { notation: 'compact', maximumFractionDigits: 1 }).format(h.downloads || 0)}`),
        h.supportsVersion === false ? el('span', { class: 'tag warn-tag' }, 'nicht für deine Version') : null)),
    el('button', {
      class: 'btn small primary', type: 'button',
      onclick: (e) => guarded(e.currentTarget, async () => { jobDismissed = null; await api('POST', '/api/packs/install', { id: h.id, convert: convert.checked }); }),
    }, 'Herunterladen'));

  async function run(reset) {
    const token = ++PACKSEARCH.token;
    if (reset) { PACKSEARCH.offset = 0; list.replaceChildren(el('li', { class: 'muted' }, 'Suche …')); count.textContent = ''; }
    more.disabled = true;
    try {
      const r = await api('GET', `/api/packs/search?q=${encodeURIComponent(input.value.trim())}&sort=${sort.value}&offset=${PACKSEARCH.offset}&all=${all.checked ? 1 : 0}`);
      if (token !== PACKSEARCH.token) return;
      if (reset) list.replaceChildren(...(r.hits.length ? r.hits.map(hit) : [el('li', { class: 'muted' }, 'Nichts gefunden.')]));
      else list.append(...r.hits.map(hit));
      PACKSEARCH.offset += r.hits.length;
      PACKSEARCH.loaded = true;
      more.hidden = PACKSEARCH.offset >= r.total || !r.hits.length;
      count.textContent = r.total ? `${Intl.NumberFormat('de-DE').format(r.total)} Treffer (Modrinth)` : '';
    } catch (e) {
      if (token === PACKSEARCH.token) list.replaceChildren(el('li', { style: 'color:var(--error)' }, e.message));
    } finally {
      more.disabled = false;
    }
  }

  const form = el('form', { class: 'pack-search', onsubmit: (e) => { e.preventDefault(); run(true); } },
    input, sort, el('button', { class: 'btn', type: 'submit' }, 'Suchen'),
    el('label', { class: 'checkline small' }, all, el('span', {}, 'Auch Packs zeigen, die nicht für meine Minecraft-Version gemeldet sind')),
    el('label', { class: 'checkline small' }, convert, el('span', {}, 'Nach dem Herunterladen für Bedrock-Spieler konvertieren (nur Texturen)')));
  sort.addEventListener('change', () => run(true));
  all.addEventListener('change', () => run(true));
  PACKSEARCH.card = el('div', { class: 'card' },
    el('h2', {}, 'Packs suchen und herunterladen'),
    el('p', { class: 'muted small' }, 'Quelle ist Modrinth. Dort gibt es Java-Packs. Für Bedrock-Spieler wandelt das Dashboard die Texturen um; fertige Bedrock-Packs lädst du unten als Datei hoch.'),
    form, list, count, more);
  PACKSEARCH.run = run;
  return PACKSEARCH.card;
}

// ---------------------------------------------------------------- Bedrock-Packs von CurseForge
// Ohne Schlüssel: Link zur Suche auf der CurseForge-Seite. Mit eigenem Schlüssel: zusätzlich Suche hier.
// Heruntergeladen wird immer auf CurseForge selbst, die Datei kommt dann unten ins Upload-Feld.
const cfWebUrl = (q, kind) => `https://www.curseforge.com/minecraft-bedrock/search?class=${kind}&page=1&pageSize=20&sortBy=relevancy&search=${encodeURIComponent(q.trim())}`;
const CFUI = { card: null };

function curseforgeCard() {
  if (CFUI.card) return CFUI.card;
  let hasKey = false;
  let offset = 0;
  let token = 0;
  const input = el('input', { type: 'search', placeholder: 'Bedrock-Packs suchen …', maxlength: '100', 'aria-label': 'Bedrock-Packs suchen' });
  const kind = el('select', { 'aria-label': 'Art' }, el('option', { value: 'texture-packs' }, 'Texture-Packs'), el('option', { value: 'addons' }, 'Add-ons'));
  const web = el('a', { class: 'btn', target: '_blank', rel: 'noopener' }, 'Auf CurseForge öffnen ↗');
  const find = el('button', { class: 'btn primary', type: 'submit', hidden: true }, 'Hier suchen');
  const list = el('ul', { class: 'pack-hits' });
  const count = el('p', { class: 'muted small' });
  const more = el('button', { class: 'btn small', type: 'button', hidden: true, onclick: () => run(false) }, 'Mehr anzeigen');
  const keyBox = el('div', {});
  const sync = () => { web.href = cfWebUrl(input.value, kind.value); };
  input.addEventListener('input', sync);
  kind.addEventListener('change', () => { sync(); if (hasKey && list.children.length) run(true); });
  sync();

  const hit = (h) => el('li', { class: 'pack-hit' },
    h.icon ? el('img', { src: h.icon, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : el('span', { class: 'noicon', 'aria-hidden': 'true' }),
    el('div', { class: 'pack-text', 'data-no-i18n': '' }, el('b', {}, h.title), el('div', { class: 'muted small' }, h.description), el('div', { class: 'muted small' }, h.author)),
    h.url ? el('a', { class: 'btn small', href: h.url, target: '_blank', rel: 'noopener' }, 'Auf CurseForge laden ↗') : null);

  async function run(reset) {
    const mine = ++token;
    if (reset) { offset = 0; list.replaceChildren(el('li', { class: 'muted' }, 'Suche …')); count.textContent = ''; }
    more.disabled = true;
    try {
      const r = await api('GET', `/api/packs/curseforge?q=${encodeURIComponent(input.value.trim())}&kind=${kind.value}&offset=${offset}`);
      if (mine !== token) return;
      if (reset) list.replaceChildren(...(r.results.length ? r.results.map(hit) : [el('li', { class: 'muted' }, 'Nichts gefunden.')]));
      else list.append(...r.results.map(hit));
      offset += r.results.length;
      more.hidden = offset >= r.total || !r.results.length;
      count.textContent = r.total ? `${Intl.NumberFormat('de-DE').format(r.total)} Treffer (CurseForge)` : '';
    } catch (e) {
      if (mine === token) { list.replaceChildren(el('li', { style: 'color:var(--error)' }, e.message)); more.hidden = true; }
    } finally {
      more.disabled = false;
    }
  }

  const saveKey = (value) => api('POST', '/api/curseforge/key', { key: value }).then(refreshKey);

  function renderKey() {
    find.hidden = !hasKey;
    if (hasKey) {
      keyBox.replaceChildren(el('p', { class: 'muted small' }, 'Dein CurseForge-Schlüssel ist gespeichert (nur auf diesem Rechner). ',
        el('button', { class: 'btn small ghost', type: 'button', onclick: (e) => guarded(e.currentTarget, async () => { list.replaceChildren(); count.textContent = ''; more.hidden = true; await saveKey(''); }) }, 'Schlüssel entfernen')));
      return;
    }
    const field = el('input', { type: 'password', placeholder: 'CurseForge-API-Schlüssel', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'CurseForge-API-Schlüssel' });
    keyBox.replaceChildren(
      el('p', { class: 'muted small' }, 'Mit deinem eigenen, kostenlosen API-Schlüssel kannst du auch direkt hier suchen, sofern CurseForge ihn für Bedrock freigibt. Den Schlüssel gibt es bei ',
        el('a', { href: 'https://console.curseforge.com/', target: '_blank', rel: 'noopener' }, 'console.curseforge.com'),
        '. Er wird nur auf diesem Rechner gespeichert (Ordner data) und nie zu GitHub oder in die Cloud übertragen.'),
      el('div', { class: 'row' }, field, el('button', { class: 'btn', type: 'button', onclick: (e) => guarded(e.currentTarget, async () => { await saveKey(field.value); toast('Schlüssel gespeichert.', 'ok'); }) }, 'Schlüssel speichern')));
  }

  async function refreshKey() {
    hasKey = !!(await api('GET', '/api/curseforge')).hasKey;
    renderKey();
  }

  const form = el('form', { class: 'pack-search cf', onsubmit: (e) => { e.preventDefault(); if (hasKey) run(true); else window.open(web.href, '_blank', 'noopener'); } }, input, kind, find);
  CFUI.card = el('div', { class: 'card' },
    el('h2', {}, 'Bedrock-Packs von CurseForge'),
    el('ol', { class: 'muted small' },
      el('li', {}, 'Pack suchen und auf der CurseForge-Seite öffnen.'),
      el('li', {}, 'Dort die .mcpack- oder .mcaddon-Datei herunterladen.'),
      el('li', {}, 'Die Datei unten bei „Hochladen“ hineinziehen und danach aktivieren.')),
    el('p', { class: 'muted small' }, 'Bei Add-ons funktioniert auf diesem Server nur das Aussehen, keine neuen Items, Mobs oder Spielregeln.'),
    form, el('div', { class: 'row' }, web), keyBox, list, count, more);
  refreshKey().catch((e) => keyBox.replaceChildren(el('p', { class: 'muted small' }, e.message)));
  return CFUI.card;
}

function renderPacks(s) {
  const g = s.geyser;
  const group = (edition, kind) => s.packs.filter((p) => p.kind === kind && (!edition || p.edition === edition));
  const info = [
    `${s.server.typeLabel}${s.server.mcVersion ? ` · Minecraft ${s.server.mcVersion}` : ''}`,
    g.installed ? `Geyser ${g.version || '(Version unbekannt)'}` : 'Geyser nicht installiert',
    s.force ? 'Pflicht: eingeschaltet' : 'Pflicht: ausgeschaltet',
  ];
  $('#packsBody').replaceChildren(...[
    el('div', { class: 'pack-status' }, info.map((t) => el('span', { class: 'tag' }, t))),
    s.restartNeeded ? el('div', { class: 'banner warn' }, 'Der Server läuft. Änderungen gelten nach einem Neustart des Servers.') : null,
    !s.support.bedrock ? el('div', { class: 'banner info' }, s.support.bedrockReason) : null,
    s.support.bedrock && !g.installed ? el('div', { class: 'banner info' }, 'Für Bedrock-Spieler muss Geyser installiert sein (Reiter „Bedrock“).') : null,
    ...s.notes.map((n) => el('div', { class: 'banner info' }, n)),
    searchCard(s),
    s.support.bedrock ? curseforgeCard() : null,
    uploadCard(s),
    packList('Java-Packs', 'Oben hat Vorrang. Mehrere aktive Packs werden zu einem Download zusammengeführt.', group('java', 'resources'), s, 'Noch keine Java-Packs.'),
    packList('Bedrock-Packs', 'Für Handy, Konsole, Switch und Windows-App über Geyser. Oben hat Vorrang. Mehrere aktive Packs werden zu einem zusammengeführt.', group('bedrock', 'resources'), s, 'Noch keine Bedrock-Packs.'),
    group(null, 'behavior').length ? packList('Behavior Packs', s.support.behaviorReason, group(null, 'behavior'), s, '') : el('div', { class: 'card' }, el('h2', {}, 'Behavior Packs'), el('p', { class: 'muted small' }, s.support.behaviorReason)),
    s.foreign.length ? el('div', { class: 'card' }, el('h2', {}, 'Von Hand abgelegte Packs'),
      el('p', { class: 'muted small' }, 'Diese Dateien liegen im Geyser-Ordner „packs“ und werden nicht vom Dashboard verwaltet. Sie werden zusätzlich gesendet.'),
      el('ul', { class: 'plain-list' }, s.foreign.map((name) => el('li', {}, el('span', { 'data-no-i18n': '' }, name), el('button', {
        class: 'btn small', type: 'button', disabled: s.running,
        onclick: (e) => guarded(e.currentTarget, async () => { reportResult(await api('POST', '/api/packs/adopt', { name }), 'Übernommen.'); await loadPacks(); }),
      }, 'In Verwaltung übernehmen'))))) : null,
    javaOptionsCard(s),
    el('div', { class: 'card' }, el('h2', {}, 'Nintendo Switch'), el('p', { class: 'muted small' }, 'Die Switch tritt über BedrockConnect und Geyser bei. Die Packs und die Pflicht-Einstellung kommen dabei von Geyser, wie bei anderen Bedrock-Geräten. Große Packs laden auf der Switch spürbar länger.'),
      g.transport === 'nethernet' ? el('div', { class: 'banner warn' }, 'Geyser nutzt nur die neue Verbindungsart (transport: nethernet). Ob BedrockConnect damit auf der Switch verbinden kann, ist nicht geprüft. Klappt es nicht, setze in Geysers config.yml transport auf both und trage bei webrtc-port einen zweiten UDP-Port ein.') : null,
      switchHint()),
  ].filter(Boolean));
}

async function loadPacks() {
  const s = await api('GET', '/api/packs');
  updatePacksNav(s);
  // Anderer Server gewählt: Treffer passen nicht mehr zu seiner Version
  const server = `${s.server.type}|${s.server.mcVersion}`;
  if (PACKSEARCH.server !== server) { PACKSEARCH.server = server; PACKSEARCH.card = null; PACKSEARCH.loaded = false; }
  renderPacks(s);
  if (!PACKSEARCH.loaded) PACKSEARCH.run(true);
}

// ---------------------------------------------------------------- Java Health Regeneration

async function loadRegenCard() {
  const box = $('#regenCard');
  const r = await api('GET', '/api/healthregen');
  const state = !r.supported ? null
    : r.enabled && r.applied?.ok && r.applied.value === true ? el('div', { class: 'banner ok' }, 'Zuletzt geprüft: Die natürliche Regeneration ist auf dem Server eingeschaltet.')
      : r.pending ? el('div', { class: 'banner info' }, 'Wird beim nächsten Serverstart geprüft und gesetzt.')
        : r.enabled ? el('div', { class: 'banner warn' }, 'Die Spielregel konnte nicht gesetzt werden. Details stehen in der Konsole.') : null;
  box.replaceChildren(...[
    el('h2', {}, 'Java Health Regeneration'),
    r.supported ? switchLine(r.enabled, 'Java Health Regeneration', 'Bedrock-Spieler heilen genau wie Java-Spieler: schnelle Sättigungsheilung, gleiches Tempo, gleicher Hunger.', async (on) => {
      await api('POST', '/api/healthregen', { enabled: on });
      toast(on ? 'Java Health Regeneration eingeschaltet.' : 'Java Health Regeneration ausgeschaltet.', 'ok');
      await loadRegenCard();
    }) : el('div', { class: 'banner info' }, 'Dieser Servertyp unterstützt Geyser nicht.'),
    state,
    el('details', { class: 'small' }, el('summary', {}, 'Was macht dieser Schalter?'),
      el('p', { class: 'muted' }, 'Leben, Hunger und Sättigung berechnet allein der Java-Server. Geyser schaltet die eigene Regeneration des Bedrock-Spiels ab und zeigt nur die Werte des Servers. Bedrock-Spieler haben deshalb schon die Java-Mechanik, ein zusätzliches Plugin würde doppelt heilen und wird nicht installiert.'),
      el('p', { class: 'muted' }, 'Eingeschaltet stellt das Dashboard sicher, dass die Spielregel für natürliche Regeneration an ist. Sie gilt für alle Spieler dieses Servers. Ausgeschaltet kommt der vorherige Wert zurück.')),
    r.addons.length ? el('div', { class: 'banner warn' }, 'Diese Erweiterungen könnten Heilung oder Hunger verändern: ', el('span', { 'data-no-i18n': '' }, r.addons.join(', '))) : null,
    r.supported ? switchHint() : null,
  ].filter(Boolean));
}

// Kann eine Karte nicht geladen werden, bleibt sie nicht leer, sondern sagt warum
async function filled(boxId, title, load) {
  try {
    await load();
  } catch (e) {
    $(boxId).replaceChildren(el('h2', {}, title),
      el('div', { class: 'banner warn' }, el('div', {}, e.message), el('div', { class: 'small' }, 'Wurde das Dashboard gerade aktualisiert? Dann bitte einmal neu starten.')),
      el('button', { class: 'btn small', type: 'button', onclick: () => filled(boxId, title, load) }, 'Erneut versuchen'));
  }
}
const showForceCard = () => filled('#forceCard', 'Resource Packs', loadForceCard);
const showRegenCard = () => filled('#regenCard', 'Java Health Regeneration', loadRegenCard);

// ---------------------------------------------------------------- Einbauen

(function installPacks() {
  $('#ramCard').before(el('div', { class: 'card', id: 'forceCard' }, el('h2', {}, 'Resource Packs')));
  $('.auth-card').after(el('div', { class: 'card bedrock-card', id: 'regenCard' }, el('h2', {}, 'Java Health Regeneration')));
  $('main').append(el('section', { id: 'tab-packs', class: 'tab', hidden: true },
    el('h1', {}, 'Resource-Pack-Verwaltung'),
    el('p', { class: 'lead' }, 'Resource Packs, Behavior Packs und Add-ons für den ausgewählten Server.'),
    el('div', { id: 'packsBody' })));
  loaders.packs = loadPacks;

  const btn = el('button', { 'data-tab': 'packs', hidden: true });
  btn.innerHTML = '<svg class="ni" aria-hidden="true"><use href="assets/icons.svg#image"/></svg> Resource Packs';
  btn.addEventListener('click', () => showTab('packs'));
  $('#tabs [data-tab=mods]').after(btn);
  // Beim Start (und nach einem Serverwechsel, der die Seite neu lädt) prüfen, ob der Punkt gezeigt wird
  api('GET', '/api/packs').then(updatePacksNav).catch(() => {});
  const settings = loaders.settings;
  loaders.settings = () => Promise.all([settings(), showForceCard()]);
  const bedrockLoader = loaders.bedrock;
  loaders.bedrock = () => Promise.all([bedrockLoader(), showRegenCard()]);
}());
