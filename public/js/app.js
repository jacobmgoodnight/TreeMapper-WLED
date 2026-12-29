// App shell: tabs, shared state, the persistent 3D view, connection pill, night mode.
import { $, get, post, toast, act } from './ui.js';
import { TreeView } from './view3d.js';
import { inverseMap } from '/shared/layouts.js';
import * as setup from './tab-setup.js';
import * as scan from './tab-scan.js';
import * as map from './tab-map.js';
import * as layouts from './tab-layouts.js';
import * as show from './tab-show.js';
import * as live from './tab-live.js';

export const S = {
  config: null, simActive: false, forceSim: false,
  pixels: null, // { pixels, meta }
  scanRecommendation: null,
  layouts: null, // result of buildLayouts (with maps)
  palettes: null,
  view: null,
  tab: 'setup',
  peek: false,
};

const listeners = {};
export const on = (evt, fn) => { (listeners[evt] ||= []).push(fn); };
export const emit = (evt, data) => { for (const fn of listeners[evt] || []) { try { fn(data); } catch (e) { console.error(e); } } };

export async function loadConfig() {
  const r = await get('/api/config');
  S.config = r.config; S.simActive = r.simActive; S.forceSim = r.forceSim;
  return S.config;
}

export async function saveConfig(patch) {
  const r = await post('/api/config', patch);
  S.config = r.config; S.simActive = r.simActive;
  emit('config', S.config);
  return S.config;
}

export async function loadPixels() {
  S.pixels = await get('/api/pixels');
  S.view?.setPixels(S.pixels.pixels, S.pixels.meta.heightM);
  emit('pixels', S.pixels);
  renderGuide();
  return S.pixels;
}

export async function loadLayouts() {
  const r = await get('/api/layouts');
  S.layouts = r.layouts ? r : null;
  emit('layouts', S.layouts);
  return S.layouts;
}

export async function loadPalettes() {
  if (!S.palettes) S.palettes = (await get('/api/palettes')).palettes;
  return S.palettes;
}

export function setLabel(text) { $('#view-label').textContent = text || ''; }

const TABS = { setup, scan, map, layouts, show, live };
// What each tab button shows. The WLED tab holds the maps (layouts) and the WLED presets (show);
// S.tab is the first module of the page, which is the one that drives the 3D preview.
const PAGES = { setup: ['setup'], scan: ['scan'], map: ['map'], live: ['live'], wled: ['layouts', 'show'] };
const ALIAS = { layouts: 'wled', show: 'wled' };
const WITH_VIEW = new Set(['map', 'live', 'wled']);
let page = 'setup';

function setOrbit(enabled) {
  S.view.controls.autoRotate = enabled;
  $('#v-orbit').setAttribute('aria-pressed', String(enabled));
  $('#v-orbit').classList.toggle('on', enabled);
}

export function go(tab) {
  tab = ALIAS[tab] || tab;
  if (!PAGES[tab]) return;
  for (const m of PAGES[page] || []) TABS[m]?.hide?.();
  if (tab !== page) $('#main').scrollTop = 0;
  page = tab;
  document.body.dataset.page = tab;
  $('#v-orbit').hidden = tab !== 'live';
  S.view.viewer.visible = tab === 'map';
  if (tab !== 'live') setOrbit(false);
  S.tab = PAGES[tab][0];
  for (const b of document.querySelectorAll('#tabs button')) {
    b.classList.toggle('active', b.dataset.tab === tab);
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  for (const id of Object.keys(PAGES)) $(`#tab-${id}`).classList.toggle('hidden', id !== tab);
  $('#view-wrap').classList.toggle('hidden', !WITH_VIEW.has(tab));
  if (WITH_VIEW.has(tab)) S.view.resize();
  if (S.peek && !WITH_VIEW.has(tab)) setPeek(false);
  for (const m of PAGES[tab]) TABS[m].show?.();
  history.replaceState(null, '', `#${tab}`);
  renderGuide();
  window.scrollTo(0, 0);
}

// ----- Simple / all options -----
export function isAdvanced() { return !!S.config?.ui?.advanced; }
function applyMode() {
  document.body.classList.toggle('simple', !isAdvanced());
  $('#modebar').replaceChildren(
    document.createTextNode(isAdvanced() ? 'Showing every option.' : 'Showing the essentials.'),
    Object.assign(document.createElement('button'), {
      className: 'btn small',
      textContent: isAdvanced() ? 'Simpler view' : 'Show all options',
      onclick: () => saveConfig({ ui: { advanced: !isAdvanced() } }).then(() => { applyMode(); for (const m of PAGES[page]) TABS[m].show?.(); }),
    }));
}

// ----- the four first-time steps -----
function guideStep() {
  const ui = S.config?.ui || {};
  if (!S.wled && !S.everConnected) return { n: 1, page: 'setup', text: 'Connect to your WLED: type its address (or tap Find on network), then Test connection.' };
  if (!S.pixels || S.pixels.meta?.assumed) return { n: 2, page: 'scan', text: 'Keep the phone steady for each view. Move it between scans or turn the tree.' };
  if (!ui.checked) return { n: 3, page: 'map', text: 'Check the map: tap Facing test. The lit half should face where the phone stood for the first view.' };
  if (!ui.played) return { n: 4, page: 'live', text: 'Play: pick a scene and tap Stream to tree. To run effects with this computer off, see the WLED tab.' };
  return null;
}
export function renderGuide() {
  const el = $('#guide');
  if (S.pixels?.meta?.rescanRequired) {
    const heading = Object.assign(document.createElement('span'), { className: 'step', textContent: 'New season' });
    const text = Object.assign(document.createElement('span'), {
      className: 'txt',
      textContent: 'Set up and fluff the tree first, then scan it again. The last map is based on last season’s LED positions.',
    });
    el.replaceChildren(heading, text);
    if (page !== 'scan') el.append(Object.assign(document.createElement('button'), {
      className: 'btn small primary', textContent: 'Scan this season', onclick: () => go('scan'),
    }));
    el.classList.remove('hidden');
    return;
  }
  const s = S.config?.ui?.guideHidden ? null : guideStep();
  el.classList.toggle('hidden', !s);
  if (!s) { el.replaceChildren(); return; }
  const b = (cls, text, onclick, title) => Object.assign(document.createElement('button'), { className: cls, textContent: text, onclick, title: title || '' });
  const step = Object.assign(document.createElement('span'), { className: 'step', textContent: `Step ${s.n} of 4` });
  const txt = Object.assign(document.createElement('span'), { className: 'txt', textContent: s.text });
  el.replaceChildren(step, txt,
    page !== s.page ? b('btn small primary', 'Go', () => go(s.page)) : document.createTextNode(''),
    b('x', '×', () => saveConfig({ ui: { guideHidden: true } }).then(renderGuide), 'Hide these steps'));
}
/** A step was completed somewhere in the app (Facing test run, first stream). */
export function stepDone(key) {
  if (S.config?.ui?.[key]) return;
  saveConfig({ ui: { [key]: true } }).then(renderGuide).catch(() => {});
}

async function refreshConn() {
  const pill = $('#conn');
  try {
    const t = await post('/api/wled/test');
    pill.textContent = `${t.simulated ? 'SIM · ' : ''}${t.name} · ${t.leds} px${t.ledmap ? ` · map ${t.ledmap}` : ''}`;
    pill.className = `pill ${t.simulated ? 'sim' : 'ok'}`;
    S.wled = t;
    S.everConnected = true;
  } catch (e) {
    pill.textContent = e.kind === 'config' ? 'WLED not set' : 'WLED offline';
    pill.className = 'pill bad';
    pill.title = e.message;
    S.wled = null;
  }
  emit('conn', S.wled);
  renderGuide();
}
export { refreshConn };

// ----- "Peek": show what WLED itself is rendering (its own effects) on the mapped tree -----
let peekTimer = null;
let peekColors = null;
let peekSaved = null;
export function setPeek(onoff) {
  S.peek = onoff;
  $('#v-peek').classList.toggle('on', onoff);
  clearInterval(peekTimer);
  if (!onoff) { if (peekSaved) { S.view.frameSource = peekSaved.src; setLabel(peekSaved.label); peekSaved = null; } return; }
  peekSaved = { src: S.view.frameSource, label: $('#view-label').textContent };
  const n = S.pixels.pixels.length;
  peekColors = new Float32Array(n * 3);
  S.view.setMode('colors');
  S.view.frameSource = () => peekColors;
  const tick = async () => {
    try {
      const r = await get('/api/peek');
      if (!r.frame) { setLabel('Peek: waiting for WLED\'s live view…'); return; }
      const bin = atob(r.frame.rgb);
      const count = r.frame.count;
      let inv = null;
      let total = n;
      if (r.ledmap) {
        const l = S.layouts?.layouts?.find((x) => x.slot === r.ledmap);
        if (l?.map) { inv = inverseMap(l.map, n); total = l.count; }
      }
      const step = Math.max(1, Math.ceil(total / count));
      for (let p = 0; p < n; p++) {
        const logical = inv ? inv[p] : p;
        if (logical < 0) { peekColors[p * 3] = peekColors[p * 3 + 1] = peekColors[p * 3 + 2] = 0; continue; }
        const q = Math.min(count - 1, Math.floor(logical / step)) * 3;
        // un-gamma a little so dim WLED output is visible on a screen
        peekColors[p * 3] = Math.sqrt(bin.charCodeAt(q) / 255);
        peekColors[p * 3 + 1] = Math.sqrt(bin.charCodeAt(q + 1) / 255);
        peekColors[p * 3 + 2] = Math.sqrt(bin.charCodeAt(q + 2) / 255);
      }
      setLabel(`Peek: WLED's own output${r.ledmap ? ` through ledmap ${r.ledmap}` : ' (native order)'}${r.live ? ' — realtime stream' : ''}`);
    } catch (e) { setLabel(`Peek failed: ${e.message}`); }
  };
  tick();
  peekTimer = setInterval(tick, 160);
}

async function boot() {
  await loadConfig();
  document.body.classList.toggle('night', !!S.config.ui.night);
  applyMode();
  S.view = new TreeView($('#view3d'));
  await loadPixels();
  await loadLayouts().catch(() => {});
  S.view.setViewerAngle(S.config.engine.viewerAngle || 0);
  for (const [id, mod] of Object.entries(TABS)) mod.init($(`#tab-${id}`));

  $('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) go(b.dataset.tab); });
  $('#conn').addEventListener('click', () => go('setup'));
  $('#btn-night').addEventListener('click', () => {
    const night = !document.body.classList.contains('night');
    document.body.classList.toggle('night', night);
    saveConfig({ ui: { night } }).catch(() => {});
  });
  $('#btn-native').addEventListener('click', act(async () => {
    await post('/api/native');
    emit('engine-stopped');
    toast('The tree is back to WLED\'s normal behaviour: no stream from this app, no map.', 'ok');
    refreshConn();
  }));
  $('#v-orbit').addEventListener('click', () => setOrbit(!S.view.controls.autoRotate));
  S.view.controls.addEventListener('start', () => setOrbit(false));
  $('#v-viewer').addEventListener('click', () => { setOrbit(false); S.view.viewFromViewer(); });
  $('#v-top').addEventListener('click', () => { setOrbit(false); S.view.viewFromTop(); });
  $('#v-chain').addEventListener('click', (e) => { S.view.chain.visible = !S.view.chain.visible; e.currentTarget.classList.toggle('on', S.view.chain.visible); });
  $('#v-uncertain').addEventListener('click', (e) => { S.view.showUncertain = !S.view.showUncertain; e.currentTarget.classList.toggle('on', S.view.showUncertain); });
  $('#v-uncertain').classList.toggle('on', S.view.showUncertain);
  $('#v-peek').addEventListener('click', () => setPeek(!S.peek));

  refreshConn();
  setInterval(() => { if (!document.hidden) refreshConn(); }, 8000);
  const known = (t) => !!(PAGES[t] || ALIAS[t]);
  window.addEventListener('hashchange', () => { const t = location.hash.slice(1); if (known(t) && (ALIAS[t] || t) !== page) go(t); });
  const start = location.hash.slice(1);
  if (start.startsWith('studio=')) {
    history.replaceState(null, '', '#live');
    try {
      const { reviewDesign } = await import('./studio-import.js');
      const design = await reviewDesign(start.slice(7));
      if (design) live.previewImported(design);
    } catch (e) { toast(e.message, 'bad', 7000); }
    go('live');
    return;
  }
  // First visit: Connect. New season: Scan. Current map: Play.
  const needsScan = S.pixels?.meta?.assumed || S.pixels?.meta?.rescanRequired;
  go(known(start) ? start : !S.config.wled.host && !S.simActive ? 'setup' : needsScan ? 'scan' : 'live');
}

boot().catch((e) => {
  console.error(e);
  $('#main').prepend(Object.assign(document.createElement('div'), { className: 'note bad', textContent: `TreeMapper could not start: ${e.message}` }));
});
