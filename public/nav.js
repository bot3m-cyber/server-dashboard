'use strict';
/* Navigation: am PC eine feste Seitenleiste, bei schmalen Fenstern ein Menü-Knopf statt seitlichem Scrollen. */

const nav = $('#tabs');
const navToggle = $('#navToggle');

function navCurrentLabel() {
  const b = nav.querySelector('button.active');
  return b ? b.textContent.trim() : 'Menü';
}

function setNav(open) {
  nav.classList.toggle('open', open);
  navToggle.setAttribute('aria-expanded', String(open));
}

navToggle.addEventListener('click', () => setNav(!nav.classList.contains('open')));
nav.addEventListener('click', (e) => { if (e.target.closest('button')) { setNav(false); setTimeout(() => { $('#navCurrent').textContent = navCurrentLabel(); }, 0); } });
document.addEventListener('click', (e) => { if (nav.classList.contains('open') && !e.target.closest('#tabs, #navToggle')) setNav(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && nav.classList.contains('open')) setNav(false); });
window.addEventListener('hashchange', () => { $('#navCurrent').textContent = navCurrentLabel(); });

// Höhe der Kopfzeile für die mitlaufende Seitenleiste
const topbar = $('.topbar');
const setTopbarHeight = () => document.documentElement.style.setProperty('--topbar-h', `${topbar.offsetHeight}px`);
new ResizeObserver(setTopbarHeight).observe(topbar);
setTopbarHeight();
setTimeout(() => { $('#navCurrent').textContent = navCurrentLabel(); }, 600);

// Server-Auswahl oben im Menü
(function serverSwitch() {
  const box = $('#serverSwitchBox');
  const sel = $('#serverSwitch');
  let current = null;
  let hosted = false;

  // Lokal läuft nur ein Server: gewechselt wird erst, wenn er aus ist. Mit mehreren Benutzern geht es immer.
  const lock = () => {
    const busy = !hosted && !!state.server && state.server.state !== 'aus';
    sel.disabled = busy;
    $('#serverSwitchHint').hidden = !busy;
  };

  async function load() {
    const [d, info] = await Promise.all([api('GET', '/api/servers'), api('GET', '/api/app-info')]);
    hosted = !!info.hosted;
    sel.replaceChildren(...d.servers.map((s) => el('option', { value: s.id }, s.name)));
    current = d.servers.find((s) => s.active)?.id ?? null;
    if (current) sel.value = current;
    box.hidden = !d.servers.length;
    lock();
  }

  sel.addEventListener('change', () => guarded(null, async () => {
    try {
      await api('POST', '/api/servers/activate', { id: sel.value });
      location.reload();
    } catch (e) {
      sel.value = current;
      throw e;
    }
  }));
  sel.addEventListener('focus', () => { if (!sel.disabled) load().catch(() => {}); }); // neue oder umbenannte Server
  setInterval(lock, 2000);
  load().catch(() => { box.hidden = true; });
}());
