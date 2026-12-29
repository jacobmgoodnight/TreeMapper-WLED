// Live tab (Mode C): the realtime engine. Build a stack of layers, see it on the 3D tree exactly as
// the server will render it (same code), then stream it to WLED. Scenes, playlist, safety limits.
import { h, get, post, put, del, toast, act, confirmBox, slider, select, check, field, hex2rgb, rgb2hex, debounce } from './ui.js';
import { S, saveConfig, loadPalettes, on, setLabel, refreshConn, stepDone } from './app.js';
import { Compositor, defaultLayer, starterScenes } from '/shared/compositor.js';
import { prepareGeometry, defaultParams, viewerFrame } from '/shared/effects.js';
import { openWand, openPaint, openPicture } from './play-fun.js';
import { decodeGif } from '/shared/gif.js';

let root;
let meta = null; let data = null; let status = null; let presets = [];
let scene = null; let dirty = false;
let comp = null; let buf = null;
let open = 0; // index of the expanded layer
let editing = false; // Simple view: the layer editor only shows after "Edit this scene"
let cardLayers = null;
const adv = (el) => { el.classList.add('adv'); return el; };
let boxTransport; let boxScenes; let boxLayers; let boxPlaylist;
let poll = null;

const fxDef = (id) => meta.effects.find((e) => e.id === id);

function buildComp() {
  const px = S.pixels;
  const G = prepareGeometry(px.pixels, px.meta.heightM);
  thumbG = G;
  thumbV = null;
  thumbs.clear();
  comp = new Compositor(G, S.palettes, { viewerAngle: S.config.engine.viewerAngle || 0 });
  buf = new Float32Array(G.n * 3);
  if (scene) comp.setScene(scene);
}

function setPreview() {
  if (S.tab !== 'live' || S.peek || !comp) return;
  S.view.setMode('colors');
  S.view.frameSource = (dt) => {
    comp.setViewer(S.config.engine.viewerAngle || 0);
    comp.render(dt, buf);
    return buf;
  };
  setLabel(`${scene?.name || 'Scene preview'} · ${S.pixels.pixels.length} LEDs · ${S.pixels.meta.assumed ? 'Sample shape' : 'Mapped tree'}`);
}

const pushLive = debounce(() => {
  if (status?.running && scene) post('/api/engine/scene', { scene, fade: 0 }).catch((e) => toast(e.message, 'bad'));
}, 120);

function changed(rerender = false) {
  dirty = true;
  comp.setScene(scene);
  pushLive();
  if (rerender) renderLayers();
}

// ---------------- transport ----------------
function renderTransport() {
  const e = status || {};
  const run = !!e.running;
  const hl = e.health || {};
  const hint = document.querySelector('#scene-hint');
  if (hint) hint.textContent = run ? 'Selecting a scene changes the lights. ' : 'Star a scene to add it to your playlist. ';
  boxTransport.closest('.card').classList.toggle('streaming', run);
  boxTransport.replaceChildren(
    S.pixels.meta.assumed && !S.simActive ? h('div', { class: 'note warn' }, 'Using a sample shape. Scan your tree to align the effects with your lights.') : null,
    e.error ? h('div', { class: 'note bad' }, e.error) : null,
    run && hl.message ? h('div', { class: 'note warn' }, hl.message) : null,
    run && e.notice ? h('div', { class: 'note' }, e.notice) : null,
    h('div', { class: 'btns' },
      !run ? h('button', { class: 'btn primary', onclick: act(async () => { status = await post('/api/engine/start', { scene }); stepDone('played'); toast('Playing on the tree.', 'ok', 2000); renderTransport(); refreshConn(); }) }, '▶ Stream to tree')
        : h('button', { class: 'btn danger', onclick: act(async () => { status = await post('/api/engine/stop'); toast('Stopped. WLED has the tree back.', 'ok', 2500); renderTransport(); refreshConn(); }) }, '■ Stop (hand back to WLED)')),
    run ? h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('b', {}, e.stats.fps), h('span', {}, `fps sent (${String(e.protocol).toUpperCase()})`)),
      h('div', { class: 'stat' }, h('b', {}, hl.wledFps ?? '—'), h('span', {}, 'fps shown by WLED')),
      h('div', { class: 'stat' }, h('b', { style: e.stats.limited ? 'color:var(--warn)' : '' }, `${(e.stats.mA / 1000).toFixed(2)} A`), h('span', {}, e.stats.limited ? `limited to ${Math.round(e.stats.scale * 100)}%` : 'estimated current')),
      h('div', { class: 'stat' }, h('b', { style: hl.reachable === false ? 'color:var(--bad)' : '' }, hl.reachable === false ? 'lost' : hl.live ? 'live' : '…'), h('span', {}, 'WLED'))) : h('p', { class: 'small dim' }, 'Preview a scene below. Stream sends it to your lights.'),
    run && e.playlist ? h('p', { class: 'small' }, `Playlist running · now: ${e.sceneName}`) : null,
    h('div', { class: 'play-buttons' },
      h('button', { class: 'btn', onclick: act(() => openWand()) }, 'Magic wand'),
      h('button', { class: 'btn', onclick: act(() => openPaint({ onSaved: (d) => { data = d; renderScenes(); renderPlaylist(); } })) }, 'Paint the tree'),
      h('button', { class: 'btn', onclick: act(() => openPicture({ onSaved: (d) => { data = d; renderScenes(); renderPlaylist(); } })) }, 'Your picture')));
}

// ---------------- animated scene picker ----------------
const thumbs = new Map(); // scene id -> { cv, comp, buf, key }
let thumbG = null; let thumbV = null; let thumbRaf = 0; let thumbLast = 0;
const inPlaylist = (id) => (data?.playlist?.items || []).some((i) => i.sceneId === id);

function thumbFor(s) {
  if (!thumbG || thumbG.n !== S.pixels.pixels.length) { thumbG = prepareGeometry(S.pixels.pixels, S.pixels.meta.heightM); thumbV = null; thumbs.clear(); }
  const key = JSON.stringify(s);
  let t = thumbs.get(s.id);
  if (!t || t.key !== key) {
    // Wait until a tile enters the visible area before allocating its engine and buffers.
    t = { cv: t?.cv || h('canvas', { width: 144, height: 208 }), scene: s, key };
    thumbs.set(s.id, t);
  }
  return t.cv;
}

function drawThumbs(now) {
  thumbRaf = requestAnimationFrame(drawThumbs);
  if (S.tab !== 'live' || document.hidden || now - thumbLast < 90) return;
  const dt = Math.min(0.25, (now - (thumbLast || now)) / 1000); thumbLast = now;
  const G = thumbG; if (!G) return;
  if (!thumbV || thumbV.angle !== (S.config.engine.viewerAngle || 0)) thumbV = viewerFrame(G, S.config.engine.viewerAngle || 0);
  const order = thumbV.order || (thumbV.order = Array.from({ length: G.n }, (_, i) => i).sort((a, b) => thumbV.vz[a] - thumbV.vz[b]));
  const W = 144; const H = 208; const top = 8; const spanY = H - 16; const sx = Math.min(W * 0.46, spanY * G.maxR);
  const bounds = gallery?.list.getBoundingClientRect() || { top: 0, bottom: window.innerHeight };
  for (const t of thumbs.values()) {
    if (!t.cv.isConnected || (gallery && !gallery.list.contains(t.cv))) continue;
    const r = t.cv.getBoundingClientRect();
    if (r.bottom < bounds.top || r.top > bounds.bottom || !r.width) continue;
    if (!t.comp) {
      t.comp = new Compositor(G, S.palettes, { viewerAngle: thumbV.angle });
      t.comp.setScene(t.scene);
      t.buf = new Float32Array(G.n * 3);
    }
    t.comp.setViewer(thumbV.angle);
    t.comp.render(dt, t.buf);
    const g = t.cv.getContext('2d');
    g.clearRect(0, 0, W, H);
    for (const i of order) {
      const back = thumbV.vz[i] < -0.2; const k = back ? 0.5 : 1;
      const c = (q) => Math.round(255 * Math.max(0.07, Math.min(1, t.buf[i * 3 + q] * k)) ** 0.7);
      g.fillStyle = `rgb(${c(0)},${c(1)},${c(2)})`;
      const x = W / 2 + thumbV.vx[i] * sx;
      const y = top + (1 - G.h[i]) * spanY;
      g.beginPath(); g.arc(x, y, back ? 1.6 : 2.3, 0, Math.PI * 2); g.fill();
      if (!back && Math.max(t.buf[3 * i], t.buf[3 * i + 1], t.buf[3 * i + 2]) > 0.4) {
        g.globalAlpha = 0.14;
        g.beginPath(); g.arc(x, y, 4.6, 0, Math.PI * 2); g.fill();
        g.globalAlpha = 1;
      }
    }
  }
}

async function toggleStar(s) {
  const pl = data.playlist;
  pl.items = inPlaylist(s.id) ? pl.items.filter((i) => i.sceneId !== s.id) : [...(pl.items || []), { sceneId: s.id, seconds: 40 }];
  await savePlaylist(pl);
  renderScenes(); renderPlaylist();
  toast(inPlaylist(s.id) ? `"${s.name}" is a favourite: it plays in your playlist.` : `"${s.name}" is no longer in your playlist.`, 'ok', 2000);
}

/** Colours, speed and size for the whole scene, without opening the layer editor. */
function quickControls() {
  if (!scene) return null;
  const palLayers = scene.layers.filter((L) => !String(L.palette || '').startsWith('*'));
  const pals = [...S.palettes].sort((a, b) => (b.id >= 900) - (a.id >= 900)).filter((p) => !p.name.startsWith('*'));
  return h('div', { class: 'quick' },
    h('div', { class: 'small dim' }, `Adjust "${scene.name}"`),
    palLayers.length ? h('div', { class: 'row' }, h('label', {}, 'Colours'), h('div', { class: 'ctl' }, select(pals.map((p) => [p.name, p.name]), palLayers[0].palette, (v) => { for (const L of palLayers) L.palette = v; changed(); renderScenes(); }))) : null,
    slider('Speed', { min: 0.25, max: 3, step: 0.05, value: scene.speed ?? 1, fmt: (v) => `${v.toFixed(2)}×`, onInput: (v) => { scene.speed = v; changed(); }, onChange: () => renderScenes() }),
    slider('Size', { min: 0.5, max: 2, step: 0.05, value: scene.size ?? 1, fmt: (v) => (v < 0.85 ? 'smaller' : v > 1.15 ? 'bigger' : 'as designed'), onInput: (v) => { scene.size = v; changed(); }, onChange: () => renderScenes() }));
}

// ---------------- scenes ----------------
function selectScene(s, fade = 1.2) {
  scene = structuredClone(s);
  dirty = false; open = 0;
  comp.setScene(scene);
  if (status?.running) post('/api/engine/scene', { sceneId: s.id, fade, playlist: false }).catch((e) => toast(e.message, 'bad'));
  renderScenes(); renderLayers(); renderRec(); setPreview();
}

// The gallery and the compact picker share one animated canvas per scene.
const builtIns = new Set(starterScenes().map((s) => s.id));
const collections = {
  Christmas: 'classic-star barber lava vortex xmas-pictures countdown xmas-helix xmas-comets snow-drift snow-globe snowfall icicles frost baubles advent trimmed-tree tinsel yule-log',
  Elegant: 'ribbon gold-rings classic-star tinsel stained-glass star-ripples aurora double-helix',
  Relaxing: 'snowfall aurora ribbon lava fireplace snow-drift icicles frost advent yule-log heartbeat',
  Party: 'plasma-sparkle spiral-chase matrix spheres cones-planes fireworks rising-rings color-wheel orbits rainbow-tumble vortex mirror-ball',
  Kids: 'fireworks xmas-pictures snow-globe baubles rainbow-tumble xmas-comets countdown wrap-text',
};
let gallery = null;
let collection = 'All';

function sceneTile(s, choose) {
  const fav = inPlaylist(s.id);
  return h('div', { class: 'btn scene vis' + (scene?.id === s.id ? ' on' : '') },
    h('button', { class: 'tile-pick', onclick: choose, 'aria-pressed': String(scene?.id === s.id) },
      thumbFor(s), h('span', {}, s.name)),
    h('button', { class: 'star' + (fav ? ' on' : ''), 'aria-pressed': String(fav),
      'aria-label': (fav ? 'Remove from favourites ' : 'Add to favourites ') + s.name,
      onclick: act(() => toggleStar(s)) }, fav ? '★' : '☆'));
}

function openGallery() {
  if (gallery) return;
  const search = h('input', { type: 'search', placeholder: 'Search scenes or effects', 'aria-label': 'Search scenes or effects' });
  const filters = h('div', { class: 'chips' });
  const grid = h('div', { class: 'scenes visual' });
  const caption = h('div', { class: 'small dim', 'aria-live': 'polite' });
  const list = h('div', { class: 'gallery-list' }, grid);
  const dialog = h('dialog', { class: 'gallery', 'aria-label': 'Scene gallery' });
  function close() {
    dialog.close();
    dialog.remove();
    gallery = null;
    thumbs.clear();
    renderScenes();
  }
  function refresh() {
    const q = search.value.trim().toLowerCase();
    const matches = data.scenes.filter((s) => {
      if (collection === 'Favourites' && !inPlaylist(s.id)) return false;
      if (collection === 'My creations' && builtIns.has(s.id)) return false;
      if (collections[collection] && !collections[collection].split(' ').includes(s.id)) return false;
      return [s.name, ...s.layers.map((l) => fxDef(l.effect)?.name || l.effect)].join(' ').toLowerCase().includes(q);
    });
    caption.textContent = matches.length + (matches.length === 1 ? ' scene' : ' scenes') +
      (status?.running ? ' · Selecting a scene changes the lights' : ' · Select to preview on your map');
    grid.replaceChildren(matches.length ? matches.map((s) => sceneTile(s, () => {
      if (dirty && !window.confirm('Discard unsaved scene edits?')) return;
      close();
      selectScene(s);
    })) : h('p', { class: 'dim', style: 'grid-column:1/-1' }, q ? 'No matches. Try another search.' :
      collection === 'Favourites' ? 'Tap a star in All to add a favourite.' : 'Save a painting, picture or scene to see it here.'));
  }
  function filter() {
    filters.replaceChildren(['All', 'Favourites', 'My creations', ...Object.keys(collections)].map((name) =>
      h('button', { class: 'chip' + (name === collection ? ' on' : ''), 'aria-pressed': String(name === collection),
        onclick: () => { collection = name; filter(); } }, name)));
    list.scrollTop = 0;
    refresh();
  }
  search.oninput = () => { list.scrollTop = 0; refresh(); };
  dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  dialog.append(h('div', { class: 'gallery-head' },
    h('div', { class: 'play-head' }, h('b', {}, 'Scene gallery'), h('button', { class: 'btn small', onclick: close }, 'Done')),
    search, filters, caption), list);
  gallery = { refresh, close, list };
  document.body.append(dialog);
  filter();
  dialog.showModal();
}

function renderScenes() {
  if (gallery) { gallery.refresh(); return; }
  const picked = data.scenes.find((s) => s.id === scene?.id);
  const recent = [...new Set([picked, ...data.scenes.filter((s) => inPlaylist(s.id)), ...data.scenes])].filter(Boolean).slice(0, 6);
  boxScenes.replaceChildren(
    h('button', { class: 'btn browse', onclick: openGallery }, 'Browse all ' + data.scenes.length + ' scenes'),
    h('p', { class: 'small dim' }, h('span', { id: 'scene-hint' }, status?.running ? 'Selecting a scene changes the lights. ' : 'Star a scene to add it to your playlist. '),
      h('a', { href: '/studio/', target: '_blank', rel: 'noopener', style: 'color:var(--info)' }, 'Open Studio demo')),
    h('div', { class: 'scenes visual' }, recent.map((s) => sceneTile(s, () => selectScene(s)))),
    quickControls(),
    h('div', { class: 'btns' },
      h('button', { class: 'btn small simple-only', onclick: () => { editing = !editing; cardLayers?.classList.toggle('adv', !editing); renderScenes(); if (editing) cardLayers?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } }, editing ? 'Done editing' : 'Edit this scene'),
      h('button', { class: 'btn small adv', onclick: () => { scene = { id: `s${Date.now().toString(36)}`, name: 'New scene', layers: [defaultLayer('rainbow')] }; dirty = true; comp.setScene(scene); pushLive(); renderScenes(); renderLayers(); } }, '+ New scene'),
      h('button', { class: `btn small primary ${dirty ? '' : 'adv'}`, disabled: !dirty, onclick: act(async () => { data = await put('/api/scenes', { scene }); dirty = false; renderScenes(); renderPlaylist(); toast(`Saved "${scene.name}".`, 'ok', 1500); }) }, dirty ? 'Save scene' : 'Saved'),
      h('button', { class: 'btn small', onclick: act(async () => { scene = { ...structuredClone(scene), id: `s${Date.now().toString(36)}`, name: `${scene.name} copy` }; data = await put('/api/scenes', { scene }); dirty = false; renderScenes(); renderLayers(); renderPlaylist(); }) }, 'Save as copy'),
      h('button', { class: 'btn small danger adv', disabled: !data.scenes.some((s) => s.id === scene?.id), onclick: act(async () => { if (!(await confirmBox('Delete scene', `Delete "${scene.name}"?`, 'Delete', 'danger'))) return; data = await del(`/api/scenes/${scene.id}`); selectScene(data.scenes[0] || { id: 'empty', name: 'Empty', layers: [defaultLayer('rainbow')] }, 0); renderPlaylist(); }) }, 'Delete')));
}

// ---------------- layer editor ----------------
function fileToImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const hgt = Math.min(24, img.height); const w = Math.max(1, Math.min(96, Math.round((img.width / img.height) * hgt)));
      const c = Object.assign(document.createElement('canvas'), { width: w, height: hgt });
      const g = c.getContext('2d'); g.drawImage(img, 0, 0, w, hgt);
      const px = g.getImageData(0, 0, w, hgt).data;
      let bin = '';
      for (let i = 0; i < w * hgt; i++) { const a = px[i * 4 + 3] / 255; bin += String.fromCharCode(Math.round(px[i * 4] * a), Math.round(px[i * 4 + 1] * a), Math.round(px[i * 4 + 2] * a)); }
      URL.revokeObjectURL(img.src);
      resolve({ w, h: hgt, data: btoa(bin) });
    };
    img.onerror = () => reject(new Error('That file is not a picture the browser can read.'));
    img.src = URL.createObjectURL(file);
  });
}

function paramControl(L, p) {
  const v = L.params[p.k] ?? p.def;
  const set = (val, rerender) => { L.params[p.k] = val; changed(rerender); };
  if (p.type === 'range') return slider(p.label, { min: p.min, max: p.max, step: p.step, value: v, fmt: (x) => (p.step < 1 ? x.toFixed(2) : x), onInput: (x) => set(x) });
  if (p.type === 'select') return h('div', { class: 'row' }, h('label', {}, p.label), h('div', { class: 'ctl' }, select(p.options, v, (x) => set(x))));
  if (p.type === 'check') return check(p.label, v, (x) => set(x));
  if (p.type === 'text') return field(p.label, h('input', { type: 'text', value: v, maxlength: 80, oninput: (e) => set(e.target.value) }));
  if (p.type === 'image') {
    const file = h('input', { type: 'file', accept: 'image/*', style: 'display:none', onchange: act(async (e) => { if (e.target.files[0]) { set(await fileToImage(e.target.files[0]), true); toast('Picture loaded (scaled to at most 24 pixels tall).', 'ok'); } }) });
    return h('div', { class: 'row' }, h('label', {}, p.label), h('div', { class: 'ctl' },
      select([...p.options, ...(typeof v === 'object' ? [['__custom', `uploaded ${v.w}×${v.h}`]] : [])], typeof v === 'object' ? '__custom' : v, (x) => { if (x !== '__custom') set(x, true); }),
      file, h('button', { class: 'btn small', onclick: () => file.click() }, 'Upload')));
  }
  return null;
}

function maskControls(L) {
  const m = L.mask || (L.mask = { type: 'none', a: 0, b: 1, feather: 0.1, invert: false });
  const set = (patch, rerender) => { Object.assign(m, patch); changed(rerender); };
  const out = [h('div', { class: 'row' }, h('label', {}, 'Where'), h('div', { class: 'ctl' }, select([['none', 'Whole tree'], ['front', 'Side facing the viewer'], ['back', 'Side away from the viewer'], ['above', 'Above a height'], ['below', 'Below a height'], ['band', 'Height band'], ['sector', 'Angle sector']], m.type, (v) => {
    const defaults = { front: { a: 0 }, back: { a: 0 }, above: { a: 0.5 }, below: { a: 0.5 }, band: { a: 0.3, b: 0.7 }, sector: { a: 0, b: 120 } }[v] || {};
    set({ type: v, ...defaults }, true);
  })))];
  if (m.type === 'front' || m.type === 'back') out.push(slider('Edge (0 = silhouette)', { min: -0.9, max: 0.9, step: 0.05, value: m.a, fmt: (x) => x.toFixed(2), onInput: (x) => set({ a: x }) }));
  if (m.type === 'above' || m.type === 'below') out.push(slider('Height', { min: 0, max: 1, step: 0.01, value: m.a, fmt: (x) => `${Math.round(x * 100)}%`, onInput: (x) => set({ a: x }) }));
  if (m.type === 'band') out.push(slider('From height', { min: 0, max: 1, step: 0.01, value: m.a, fmt: (x) => `${Math.round(x * 100)}%`, onInput: (x) => set({ a: x }) }), slider('To height', { min: 0, max: 1, step: 0.01, value: m.b, fmt: (x) => `${Math.round(x * 100)}%`, onInput: (x) => set({ b: x }) }));
  if (m.type === 'sector') out.push(slider('Centre (relative to viewer)', { min: -180, max: 180, step: 5, value: m.a, fmt: (x) => `${x}°`, onInput: (x) => set({ a: x }) }), slider('Width', { min: 10, max: 360, step: 5, value: m.b, fmt: (x) => `${x}°`, onInput: (x) => set({ b: x }) }));
  if (m.type !== 'none') out.push(slider('Soft edge', { min: 0.01, max: 0.5, step: 0.01, value: m.feather ?? 0.1, fmt: (x) => x.toFixed(2), onInput: (x) => set({ feather: x }) }), check('Invert', m.invert, (x) => set({ invert: x })));
  return out;
}

function layerCard(L, k) {
  const fx = fxDef(L.effect);
  const isOpen = open === k;
  const groups = [...new Set(meta.effects.map((e) => e.group))];
  const fxSelect = h('select', { onchange: (e) => {
    const id = e.target.value; const d = fxDef(id);
    L.effect = id; L.params = defaultParams(id);
    if (d.pal) L.palette = d.pal;
    if (d.colors) L.colors = d.colors.map((c) => [...c]);
    L.id = `l${Date.now().toString(36)}${k}`; // new effect, fresh animation state
    changed(true);
  } }, groups.map((g) => h('optgroup', { label: g }, meta.effects.filter((e) => e.group === g).map((e) => h('option', { value: e.id, selected: e.id === L.effect }, e.name)))));
  const move = (d) => (ev) => { ev.stopPropagation(); const j = k + d; if (j < 0 || j >= scene.layers.length) return; [scene.layers[k], scene.layers[j]] = [scene.layers[j], scene.layers[k]]; open = j; changed(true); };
  return h('div', { class: `item ${isOpen ? 'sel' : ''}` },
    h('div', { class: 'head', onclick: () => { open = isOpen ? -1 : k; renderLayers(); } },
      h('input', { type: 'checkbox', checked: L.enabled !== false, onclick: (e) => e.stopPropagation(), onchange: (e) => { L.enabled = e.target.checked; changed(); } }),
      h('b', {}, `${scene.layers.length - k}. ${fx?.name || L.effect}`),
      h('span', { class: 'tag' }, `${L.blend || 'normal'} · ${Math.round((L.opacity ?? 1) * 100)}%${L.mask?.type && L.mask.type !== 'none' ? ` · ${L.mask.type}` : ''}`),
      h('button', { class: 'btn small icon', title: 'Up (draw later)', onclick: move(1) }, '▲'),
      h('button', { class: 'btn small icon', title: 'Down (draw earlier)', onclick: move(-1) }, '▼'),
      h('button', { class: 'btn small icon', title: 'Remove', onclick: (e) => { e.stopPropagation(); scene.layers.splice(k, 1); open = Math.max(0, k - 1); changed(true); } }, '✕')),
    isOpen ? h('div', {},
      field('Effect', fxSelect),
      (fx?.params || []).map((p) => paramControl(L, p)),
      h('div', { class: 'row' }, h('label', {}, 'Palette (from WLED)'), h('div', { class: 'ctl' }, select(S.palettes.map((p) => [p.name, p.name]), L.palette, (v) => { L.palette = v; changed(); }))),
      h('div', { class: 'row' }, h('label', {}, 'Colours 1 · 2 · 3'), h('div', { class: 'ctl' }, [0, 1, 2].map((c) => h('input', { type: 'color', value: rgb2hex(L.colors?.[c] || [0, 0, 0]), oninput: (e) => { L.colors = L.colors || [[255, 160, 0], [0, 0, 0], [0, 0, 0]]; L.colors[c] = hex2rgb(e.target.value); changed(); } })))),
      slider('Speed', { min: -3, max: 4, step: 0.05, value: L.speed ?? 1, fmt: (x) => `${x.toFixed(2)}×`, onInput: (x) => { L.speed = x; changed(); } }),
      slider('Opacity', { min: 0, max: 1, step: 0.01, value: L.opacity ?? 1, fmt: (x) => `${Math.round(x * 100)}%`, onInput: (x) => { L.opacity = x; changed(); } }),
      h('div', { class: 'row' }, h('label', {}, 'Blend with layers below'), h('div', { class: 'ctl' }, select(meta.blendModes, L.blend || 'normal', (v) => { L.blend = v; changed(); }))),
      check('Dark parts are see-through', L.key, (v) => { L.key = v; changed(); }),
      maskControls(L)) : null);
}

function renderLayers() {
  if (!scene) return;
  const stack = scene.layers.map((L, k) => layerCard(L, k)).reverse(); // top layer first, like a paint program
  boxLayers.replaceChildren(
    field('Scene name', h('input', { type: 'text', value: scene.name, maxlength: 40, oninput: (e) => { scene.name = e.target.value; dirty = true; } })),
    h('p', { class: 'small dim' }, 'Top of the list is drawn last. Use a mask to give one side of the tree to one effect and the other side to another.'),
    h('div', { class: 'list' }, stack),
    h('div', { class: 'btns' },
      h('button', { class: 'btn', onclick: () => { scene.layers.push(defaultLayer('sparkle')); const L = scene.layers[scene.layers.length - 1]; L.blend = 'add'; open = scene.layers.length - 1; changed(true); } }, '+ Add layer on top'),
      h('button', { class: 'btn', onclick: () => { scene.layers.push({ ...defaultLayer('text'), key: true, mask: { type: 'front', a: 0.1, b: 1, feather: 0.15, invert: false } }); open = scene.layers.length - 1; changed(true); } }, '+ Front text'),
      h('button', { class: 'btn', onclick: () => { const b = defaultLayer('comet'); b.mask = { type: 'back', a: 0, b: 1, feather: 0.2, invert: false }; const f = defaultLayer('plasma'); f.mask = { type: 'front', a: 0, b: 1, feather: 0.2, invert: false }; scene.layers = [b, f]; open = 1; changed(true); } }, 'Wrap behind + 2D in front')));
}

// ---------------- favourites -> WLED ----------------
let favBox = null; let favPoll = null;
const STATE_ICON = { waiting: '·', recording: '● recording', uploading: '↑ uploading', done: '✓', skipped: '✓', failed: '✕' };
function renderFavJob(job) {
  if (!favBox) return;
  if (!job || (!job.running && !job.done)) { favBox.replaceChildren(); return; }
  favBox.replaceChildren(
    job.error ? h('div', { class: 'note bad' }, job.error) : null,
    h('div', { class: 'list' }, (job.items || []).map((it) => h('div', { class: 'item' }, h('div', { class: 'head' }, h('b', {}, it.name), h('span', { class: `tag ${it.state === 'failed' ? 'bad' : it.state === 'done' || it.state === 'skipped' ? 'ok' : ''}` }, STATE_ICON[it.state] || it.state)), it.note ? h('div', { class: 'small dim' }, it.note) : null))));
}
async function sendFavs() {
  await loadRecs();
  const sup = recs.support || {};
  if (!sup.ok) { toast(sup.reason || 'WLED is not reachable.', 'warn', 6000); return; }
  if (!recs.playlists.length) { toast('There is no playlist on WLED to add them to. Make one in WLED first.', 'warn', 6000); return; }
  const pick = select(recs.playlists.map((p) => [p.id, `${p.n} (${p.items})`]), recs.bootPlaylist ?? recs.playlists[0].id, () => {});
  const n = (data.playlist.items || []).length;
  const ok = await confirmBox('Send my favourites to WLED', h('div', {},
    h('p', {}, `Your ${n} favourites will play on WLED by themselves, in this playlist:`), pick,
    h('p', { class: 'small dim' }, 'Each one is recorded as a loop of up to 15 seconds (only if it changed since last time; a scene that repeats exactly gets a shorter, seamless loop), uploaded, and added to the playlist. Your presets are backed up before every change. Streaming from this app stops while it runs; it takes a few seconds per favourite.')), 'Send');
  if (!ok) return;
  const job = await post('/api/favourites/wled', { playlistId: +pick.value, seconds: 35, confirm: 'SEND' });
  renderFavJob(job);
  clearInterval(favPoll);
  favPoll = setInterval(async () => {
    const j = await get('/api/favourites/wled').catch(() => null);
    renderFavJob(j);
    if (j && !j.running) {
      clearInterval(favPoll); await loadRecs(); renderRec();
      const failed = (j.items || []).filter((i) => i.state === 'failed').length;
      toast(j.error ? `Not sent: ${j.error}` : failed ? `${failed} could not be sent; see the list.` : 'Your favourites are on WLED.', j.error || failed ? 'warn' : 'ok', 7000);
    }
  }, 1500);
}

// ---------------- record for WLED ----------------
let recs = null; let boxRec = null; let recSeconds = 15; let recPlaylist = ''; let lastPut = null;
async function loadRecs() { try { recs = await get('/api/recordings'); } catch (e) { recs = { list: [], support: { ok: false, reason: e.message }, playlists: [] }; } }

/** Play a recording on the 3D tree exactly as WLED will (image pixel k -> LED floor(k*n/total)). */
async function previewRecording(r) {
  const buf = new Uint8Array(await (await fetch(`/api/recordings/file/${r.file}`)).arrayBuffer());
  const g = decodeGif(buf);
  const n = S.pixels.pixels.length; const total = g.width * g.height;
  const pix = new Int32Array(n).fill(-1);
  for (let k = 0; k < total; k++) pix[Math.floor((k * n) / total)] = k;
  const out = new Float32Array(n * 3);
  const step = (g.delays[0] || 5) / 100;
  let t = 0;
  S.view.setMode('colors');
  S.view.frameSource = (dt) => {
    t += dt;
    const fr = g.frames[Math.floor(t / step) % g.frames.length];
    for (let i = 0; i < n; i++) { const k = pix[i]; for (let c = 0; c < 3; c++) out[i * 3 + c] = k < 0 ? 0 : fr[k * 3 + c] / 255; }
    return out;
  };
  setLabel(`Recording "${r.name}": ${r.seconds} s loop, exactly as WLED will play it. Pick a scene to go back.`);
}

function renderRec() {
  if (!boxRec) return;
  if (!recs) { boxRec.replaceChildren(h('p', { class: 'dim small' }, 'Loading…')); loadRecs().then(renderRec); return; }
  const sup = recs.support || {};
  const kb = (b) => `${Math.round(b / 1024)} KB`;
  boxRec.replaceChildren(
    h('p', { class: 'small dim' }, 'Records the scene picked above as a seamless loop that WLED plays by itself, with this computer off. Check it on the 3D tree, then put it on WLED and into one of your playlists.'),
    sup.ok ? h('div', { class: 'note ok' }, `Your WLED (${sup.ver}) can play recordings${sup.freeKB != null ? `; ${sup.freeKB} KB free` : ''}.`) : h('div', { class: 'note warn' }, sup.reason || 'WLED is not reachable.', ' You can still record and preview here. See "Updating to WLED 16" in the README.'),
    slider('Longest loop', { min: 5, max: 30, step: 1, value: recSeconds, fmt: (v) => `${v} s`, onChange: (v) => { recSeconds = v; } }),
    h('div', { class: 'btns' }, h('button', { class: 'btn primary', disabled: !scene, onclick: act(async () => {
      toast(`Recording "${scene.name}"…`, '', 1500);
      const r = await post('/api/recordings', { scene, seconds: recSeconds });
      await loadRecs(); renderRec();
      const rec = recs.list.find((x) => x.file === r.file); if (rec) await previewRecording(rec);
      toast(`Recorded: ${r.loop === 'perfect' ? 'a perfect' : 'a blended'} ${r.seconds} s loop, ${kb(r.bytes)}. It is playing on the 3D tree now.`, 'ok', 4000);
    }) }, `Record "${scene?.name || ''}"`)),
    recs.list.length ? h('div', {},
      recs.playlists.length ? h('div', { class: 'row' }, h('label', {}, 'When putting on WLED, also add to'), h('div', { class: 'ctl' }, select([['', 'no playlist'], ...recs.playlists.map((p) => [p.id, p.n])], recPlaylist, (v) => { recPlaylist = v; }))) : null,
      h('div', { class: 'list' }, recs.list.map((r) => h('div', { class: 'item' },
        h('div', { class: 'head' }, h('b', {}, r.name), h('span', { class: 'tag' }, `${r.seconds} s · ${kb(r.bytes)}`), r.loop === 'perfect' ? h('span', { class: 'tag', title: 'Repeats exactly: no seam' }, 'perfect loop') : null, r.onWled ? h('span', { class: 'tag ok' }, 'on WLED') : null),
        h('div', { class: 'btns' },
          h('button', { class: 'btn small', onclick: act(() => previewRecording(r)) }, 'Preview'),
          h('button', { class: 'btn small primary', disabled: !sup.ok, title: sup.ok ? '' : (sup.reason || ''), onclick: act(async () => {
            const pl = recs.playlists.find((p) => String(p.id) === String(recPlaylist));
            if (!(await confirmBox('Put on WLED', `Upload ${r.file} (${kb(r.bytes)}) to WLED and save a preset "TM ▶ ${r.name}" that plays it${pl ? `, added to the end of "${pl.n}"` : ''}? Your presets are backed up first; nothing else changes.`, 'Put on WLED'))) return;
            const x = await post('/api/recordings/wled', { file: r.file, playlistId: recPlaylist || null, seconds: 30, confirm: 'PUT' });
            lastPut = x; await loadRecs(); renderRec();
            toast(x.ok ? `On WLED as preset ${x.presetId}${x.addedToPlaylist ? ` and in "${x.playlistName}"` : ''}.` : 'Uploaded, but the presets read-back did not match. Check Connect > Presets safety net.', x.ok ? 'ok' : 'bad', 7000);
          }) }, r.onWled ? 'Update on WLED' : 'Put on WLED'),
          r.onWled ? h('button', { class: 'btn small danger', onclick: act(async () => {
            if (!(await confirmBox('Remove from WLED', `Remove "${r.name}" from WLED: its "TM ▶" preset, its place in any playlist, and the file ${r.file} (${kb(r.bytes)})? Your presets are backed up first; your own presets stay as they are. The recording stays on this computer, so you can put it back later.`, 'Remove', 'danger'))) return;
            const x = await post('/api/recordings/remove', { file: r.file, confirm: 'REMOVE' });
            if (lastPut?.file === r.file) lastPut = null;
            await loadRecs(); renderRec();
            toast(x.ok ? `Removed from WLED${x.fromPlaylists.length ? ` and from "${x.fromPlaylists.map((p) => p.n).join('", "')}"` : ''}.${x.fileDeleted ? ' Space freed.' : ''}` : 'Removed the preset, but the file could not be deleted. Delete it in the file editor of WLED (/edit).', x.ok ? 'ok' : 'warn', 7000);
          }) }, 'Remove from WLED') : null,
          lastPut?.file === r.file ? h('button', { class: 'btn small', onclick: act(async () => { await post('/api/recordings/play', { presetId: lastPut.presetId }); status = await get('/api/engine/status'); renderTransport(); toast('Playing on the tree from WLED itself.', 'ok'); }) }, 'Play it on the tree') : null,
          h('button', { class: 'btn small danger adv', onclick: act(async () => { if (!(await confirmBox('Delete recording', `Delete ${r.file} from this computer? Anything already on WLED stays there.`, 'Delete', 'danger'))) return; recs.list = (await del(`/api/recordings/${r.file}`)).list; renderRec(); }) }, 'Delete')))))) : null);
}

// ---------------- global settings + playlist ----------------
const saveEngine = debounce((patch) => post('/api/engine/settings', patch).then((r) => { S.config.engine = r.settings; }).catch((e) => toast(e.message, 'bad')), 150);
function setEngine(patch) { Object.assign(S.config.engine, patch); saveEngine(patch); }

function frontCard() {
  let sl = null;
  const setFront = (v) => {
    v = ((Math.round(v) % 360) + 360) % 360;
    setEngine({ viewerAngle: v }); // the server keeps the layouts' front in step
    if (S.config.layouts) S.config.layouts.viewerAngle = v;
    S.view.setViewerAngle(v);
    sl?.set(v);
  };
  sl = slider('Front', { min: 0, max: 359, step: 1, value: S.config.engine.viewerAngle || 0, fmt: (v) => `${v}°${v === 0 ? ' (view 1)' : v === 180 ? ' (behind view 1)' : ''}`, onInput: (v) => setFront(v) });
  const nudge = (d) => () => setFront((S.config.engine.viewerAngle || 0) + d);
  return h('div', { class: 'card' },
    h('h2', {}, 'Front of the tree'),
    h('p', { class: 'small' }, 'Where people usually look at the tree from. Front fire, matrix, text, pictures and "side facing the viewer" masks face this way, and so does WLED\'s Front 2D map. 0° is where the phone stood for view 1.'),
    sl,
    h('div', { class: 'btns' },
      h('button', { class: 'btn small', onclick: nudge(-15) }, '◀ 15°'),
      h('button', { class: 'btn small', onclick: nudge(15) }, '15° ▶'),
      h('button', { class: 'btn small', onclick: nudge(180) }, 'Turn round 180°'),
      h('button', { class: 'btn small', onclick: () => setFront(0) }, 'Back to view 1')),
    h('div', { class: 'btns' },
      h('button', { class: 'btn primary', onclick: act(async () => { await post('/api/verify', { kind: 'front' }); toast('The front half is lit on the tree. It follows the slider; pick a scene to go back to effects.', 'ok', 5000); }) }, 'Show the front on the tree')),
    h('p', { class: 'small dim' }, 'Set it while watching the tree: Show the front lights the front half and turns with the slider. ◀ moves the front to the left as seen by someone standing in front of the tree. After changing it, upload the layouts again (Layouts tab) so WLED\'s own maps face the same way.'));
}

function settingsCard() {
  const e = S.config.engine;
  return h('div', { class: 'card' },
    h('h2', {}, 'Brightness and timer'),
    slider('Brightness', { min: 0.02, max: 1, step: 0.01, value: e.brightness, fmt: (v) => `${Math.round(v * 100)}%`, onInput: (v) => setEngine({ brightness: v }) }),
    adv(slider('Brightness cap', { min: 0.1, max: 1, step: 0.01, value: e.brightnessCap, fmt: (v) => `${Math.round(v * 100)}%`, onInput: (v) => setEngine({ brightnessCap: v }) })),
    adv(slider('Current limit', { min: 0, max: 20000, step: 250, value: e.maxCurrentmA, fmt: (v) => (v ? `${(v / 1000).toFixed(2)} A` : 'off'), onInput: (v) => setEngine({ maxCurrentmA: v }) })),
    adv(slider('Per pixel at full white', { min: 10, max: 80, step: 1, value: e.mAPerPixel, fmt: (v) => `${v} mA`, onInput: (v) => setEngine({ mAPerPixel: v }) })),
    adv(slider('Frame rate', { min: 10, max: 60, step: 1, value: e.fps, fmt: (v) => `${v} fps`, onInput: (v) => setEngine({ fps: v }) })),
    adv(slider('Gamma', { min: 1, max: 3, step: 0.1, value: e.gamma, fmt: (v) => v.toFixed(1), onInput: (v) => setEngine({ gamma: v }) })),
    h('div', { class: 'row adv' }, h('label', {}, 'Protocol'), h('div', { class: 'ctl' }, select([['auto', 'Automatic (from the capability test)'], ['ddp', 'DDP'], ['udp', 'WLED UDP realtime']], e.protocol, (v) => setEngine({ protocol: v })))),
    h('div', { class: 'row adv' }, h('label', {}, 'When streaming stops'), h('div', { class: 'ctl' }, select([[0, 'WLED resumes what it was doing'], ...presets.map((p) => [p.id, `Load preset ${p.id} · ${p.name}`])], e.returnPreset, (v) => setEngine({ returnPreset: +v })))),
    h('div', { class: 'row' }, h('label', {}, 'Sleep timer'), h('div', { class: 'ctl' }, select([[0, 'Off'], [30, 'Stop after 30 min'], [60, '1 hour'], [120, '2 hours'], [240, '4 hours']], e.sleepMinutes, (v) => setEngine({ sleepMinutes: +v })))),
    h('p', { class: 'small dim adv' }, 'The brightness cap and current limit are applied to every frame before it is sent; WLED\'s own brightness and power limiter still apply on top. If this app or the Wi-Fi dies, WLED notices the missing stream and returns to normal by itself after its realtime timeout.'));
}

// Serialize edits so a late duration change cannot overwrite a newly loaded playlist.
let writing = Promise.resolve();
function savePlaylist(pl, extra = {}) {
  const snapshot = structuredClone(pl);
  const job = writing.then(() => put('/api/scenes', { playlist: snapshot, ...extra }));
  writing = job.catch(() => {});
  return job;
}

function playlistLibrary(pl) {
  const saved = data.savedPlaylists || [];
  const name = h('input', { type: 'text', placeholder: 'Playlist name', 'aria-label': 'Playlist name', maxlength: 48 });
  const refresh = (result) => { data = result; renderPlaylist(); renderScenes(); };
  return h('div', {},
    h('div', { class: 'row' }, h('div', { class: 'ctl' }, name),
      h('button', { class: 'btn small', disabled: !pl.items.length, onclick: act(async () => {
        const title = name.value.trim();
        if (!title) { name.focus(); toast('Enter a playlist name.', 'warn'); return; }
        if (saved.some((p) => p.name === title) && !await confirmBox('Replace saved playlist?', title, 'Replace')) return;
        refresh(await savePlaylist(pl, { saveAs: title }));
      }) }, 'Save playlist')),
    saved.map((p) => h('div', { class: 'row' },
      h('b', { class: 'grow', style: 'overflow-wrap:anywhere' }, p.name + ' · ' + p.items.length),
      h('button', { class: 'btn small', disabled: !p.items.length, onclick: act(async () => {
        if (!await confirmBox('Load ' + p.name + '?', 'This replaces your current favourites and playback order. Saved playlists stay available.', 'Load')) return;
        refresh(await savePlaylist({ items: p.items, crossfade: p.crossfade, shuffle: p.shuffle }));
      }) }, 'Load'),
      h('button', { class: 'btn small', onclick: act(async () => {
        if (await confirmBox('Delete saved playlist?', p.name + ' will be removed. Your scenes stay available.', 'Delete', 'danger')) refresh(await savePlaylist(pl, { removeList: p.name }));
      }) }, 'Delete'))));
}

function renderPlaylist() {
  const pl = data.playlist;
  const save = () => savePlaylist(pl).catch((e) => toast(e.message, 'bad'));
  let dragging = null;
  const move = (from, to) => {
    if (from == null || from === to || to < 0 || to >= pl.items.length) return;
    pl.items.splice(to, 0, pl.items.splice(from, 1)[0]);
    save(); renderPlaylist();
  };
  const count = (pl.items || []).length;
  boxPlaylist.replaceChildren(
    playlistLibrary(pl),
    h('p', { class: 'small' }, count ? `${count} scene${count > 1 ? 's' : ''}, played in this order. ▶ Run playlist below starts it (the remote's ▶ Playlist button does the same).` : 'Empty: add scenes below.'),
    h('div', { class: 'list' }, (pl.items || []).map((it, k) => h('div', { class: 'item', draggable: 'true',
      ondragstart: (e) => { dragging = k; e.dataTransfer.setData('text/plain', String(k)); },
      ondragend: () => { dragging = null; },
      ondragover: (e) => { if (dragging != null) e.preventDefault(); },
      ondrop: (e) => { e.preventDefault(); move(dragging, k); },
    }, h('div', { class: 'row' },
      h('b', { style: 'min-width:1.6em' }, `${k + 1}.`),
      h('div', { class: 'ctl simple-only', style: 'flex:3 1 150px' }, data.scenes.find((s) => s.id === it.sceneId)?.name || '(deleted scene)'),
      h('div', { class: 'ctl adv', style: 'flex:3 1 150px' }, select(data.scenes.map((s) => [s.id, s.name]), it.sceneId, (v) => { it.sceneId = v; save(); })),
      h('div', { class: 'ctl', style: 'flex:1 1 90px' }, h('input', { type: 'number', min: 2, max: 3600, value: it.seconds, inputmode: 'numeric', onchange: (e) => { it.seconds = Math.max(2, parseInt(e.target.value, 10) || 60); save(); } }), h('span', { class: 'small dim' }, 's')),
      h('button', { class: 'btn small icon', disabled: !k, 'aria-label': 'Move scene ' + (k + 1) + ' up', onclick: () => move(k, k - 1) }, '↑'),
      h('button', { class: 'btn small icon', disabled: k === count - 1, 'aria-label': 'Move scene ' + (k + 1) + ' down', onclick: () => move(k, k + 1) }, '↓'),
      h('button', { class: 'btn small icon', 'aria-label': 'Remove scene ' + (k + 1), onclick: () => { pl.items.splice(k, 1); save(); renderPlaylist(); renderScenes(); } }, '✕'))))),
    h('div', { class: 'btns' },
      h('button', { class: 'btn small', onclick: () => { pl.items = pl.items || []; pl.items.push({ sceneId: scene?.id && data.scenes.some((s) => s.id === scene.id) ? scene.id : data.scenes[0]?.id, seconds: 60 }); save(); renderPlaylist(); renderScenes(); toast(`Added "${data.scenes.find((s) => s.id === pl.items[pl.items.length - 1].sceneId)?.name}" to the playlist.`, 'ok', 1500); } }, '+ Add the scene picked above'),
      h('button', { class: 'btn small adv', onclick: () => { pl.items = data.scenes.map((s) => ({ sceneId: s.id, seconds: 60 })); save(); renderPlaylist(); renderScenes(); } }, 'All scenes, 60 s each')),
    slider('Crossfade', { min: 0, max: 10, step: 0.5, value: pl.crossfade ?? 2, fmt: (v) => `${v} s`, onChange: (v) => { pl.crossfade = v; save(); } }),
    check('Shuffle', pl.shuffle, (v) => { pl.shuffle = v; save(); }),
    h('div', { class: 'btns' },
      h('button', { class: 'btn primary', disabled: !(pl.items || []).length, onclick: act(async () => { await savePlaylist(pl); status = await post('/api/engine/start', { playlist: true, sceneId: pl.items[0].sceneId }); toast('Playlist is running on the tree.', 'ok'); renderTransport(); }) }, '▶ Run playlist'),
      h('button', { class: 'btn', onclick: act(async () => { await post('/api/engine/playlist', { on: false }); toast('Playlist stopped; the current scene keeps running.', 'ok'); }) }, 'Stop playlist')),
    h('div', { class: 'quick' },
      h('div', { class: 'small dim' }, 'Want them with this computer off? Each favourite is recorded (only if it changed) and put into one of your WLED playlists.'),
      h('div', { class: 'btns' }, h('button', { class: 'btn primary', disabled: !count, onclick: act(sendFavs) }, `Send my ${count} favourite${count === 1 ? '' : 's'} to WLED`)),
      favBox = h('div', {})));
}

function render() {
  root.replaceChildren(
    h('div', { class: 'card transport-card' }, h('h2', {}, 'Play on the tree'), boxTransport = h('div', {})),
    h('div', { class: 'card scene-card' }, h('h2', {}, 'Scene library'), boxScenes = h('div', {})),
    h('div', { class: 'card' }, h('h2', {}, 'Scene playlist'), boxPlaylist = h('div', {})),
    h('div', { class: 'card' }, h('h2', {}, 'Record for WLED'), boxRec = h('div', {})),
    cardLayers = h('div', { class: `card ${editing ? '' : 'adv'}` }, h('h2', {}, 'Edit this scene'), boxLayers = h('div', {})),
    frontCard(),
    settingsCard(),
    h('div', { class: 'card' }, h('p', { class: 'small' }, 'For the evening: ', h('a', { href: '/remote.html', style: 'color:var(--info)' }, 'open the remote control'), ' on your phone (big buttons, scenes, brightness).')),
  );
  renderTransport(); renderScenes(); renderLayers(); renderPlaylist(); renderRec();
}

export function init(el) {
  root = el;
  on('pixels', () => { if (S.tab === 'live' && meta) { buildComp(); renderScenes(); setPreview(); } });
  on('engine-stopped', () => { if (status) { status.running = false; if (S.tab === 'live') renderTransport(); } });
}

let incoming = null;
export function previewImported(design) { incoming = design; }

export async function show() {
  root.replaceChildren(h('p', { class: 'dim' }, 'Loading…'));
  try {
    [meta, data, status] = await Promise.all([get('/api/engine/meta'), get('/api/scenes'), get('/api/engine/status')]);
    await loadPalettes();
    presets = (await get('/api/shows').catch(() => ({ devicePresets: [] }))).devicePresets.filter((p) => !p.playlist);
  } catch (e) { root.replaceChildren(h('div', { class: 'note bad' }, e.message)); return; }
  if (S.tab !== 'live') return;
  if (incoming && !status.running) scene = incoming;
  incoming = null;
  if (!scene) scene = structuredClone(data.scenes.find((s) => s.id === status.sceneId) || data.scenes[0]);
  buildComp();
  S.view.setViewerAngle(S.config.engine.viewerAngle || 0);
  render();
  setPreview();
  if (!thumbRaf) thumbRaf = requestAnimationFrame(drawThumbs);
  clearInterval(poll);
  poll = setInterval(async () => {
    if (S.tab !== 'live' || document.hidden) return;
    try {
      const was = status?.running; const wasScene = status?.sceneId;
      status = await get('/api/engine/status');
      if (status.running || was) renderTransport();
      if (status.running && status.playlist && status.sceneId !== wasScene) { const s = data.scenes.find((x) => x.id === status.sceneId); if (s && !dirty) { scene = structuredClone(s); comp.setScene(scene); renderScenes(); renderLayers(); } }
      if (was && !status.running && status.stoppedReason && status.stoppedReason !== 'stopped by user') toast(`Stream ended: ${status.stoppedReason}.`, 'warn', 6000);
    } catch { /* server unreachable: the api helper already explains on the next action */ }
  }, 1500);
}

export function hide() {
  gallery?.close();
  clearInterval(poll);
  cancelAnimationFrame(thumbRaf);
  thumbRaf = 0;
  thumbs.clear();
}
