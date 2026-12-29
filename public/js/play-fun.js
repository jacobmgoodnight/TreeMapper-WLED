// Full-screen "play" modes on the phone: the Magic wand (aim the phone, or drag on the pad) and Paint the
// tree (draw on a picture of your own tree). Both stream to the real tree while open; the pad shows the
// same thing, rendered here by the same engine code.
import { h, get, post, put, toast, act, select, slider } from './ui.js';
import { S } from './app.js';
import { Compositor, defaultLayer, wandScene } from '/shared/compositor.js';
import { prepareGeometry, viewerFrame } from '/shared/effects.js';
import { PAINT_BRUSHES, paintStroke, encodeBrushes, decodeBrushes, encodePaint, decodePaint, renderPaint, aimToPoint } from '/shared/interactive.js';
import { isGif, decodeGifFrames, pictureSize, shrinkFrame, buildPicture, unpackPicture, picturePeriod } from '/shared/picture.js';

const COLORS = [['Rainbow', null], ['Red', [255, 0, 0]], ['Green', [0, 200, 40]], ['Gold', [255, 170, 20]], ['White', [255, 255, 255]], ['Blue', [0, 70, 255]], ['Purple', [160, 0, 220]]];
const wrap180 = (d) => ((((d + 180) % 360) + 360) % 360) - 180;

function overlay(title, onClose) {
  const el = h('div', { class: 'play-overlay' });
  const close = async () => {
    el.dispatchEvent(new Event('closing'));
    el.remove();
    document.body.classList.remove('playing');
    try { await post('/api/play/stop'); } catch { /* the stream ends by itself */ }
    onClose?.();
  };
  el.append(h('div', { class: 'play-head' }, h('b', {}, title), h('button', { class: 'btn small primary', onclick: close }, 'Done')));
  document.body.append(el);
  document.body.classList.add('playing');
  return { el, close };
}

/** A canvas showing the tree from one side, with a colour per bulb; returns helpers for pointer mapping. */
function treePad(G) {
  const W = Math.min(window.innerWidth - 24, 440);
  const H = Math.round(Math.min(window.innerHeight * 0.55, W * 1.45));
  const cv = h('canvas', { class: 'play-pad', width: W * 2, height: H * 2, style: `width:${W}px;height:${H}px` });
  const g = cv.getContext('2d');
  const top = H * 0.04; const spanY = H * 0.92;
  const sx = Math.min((W / 2) * 0.9, spanY * G.maxR); // true proportions: one tree height = spanY pixels both ways
  const toPad = (x, y) => [W / 2 + x * sx, top + (1 - y) * spanY];
  const fromPad = (px, py) => ({ x: (px - W / 2) / sx, y: 1 - (py - top) / spanY });
  const draw = (V, rgb, cursor) => {
    g.setTransform(2, 0, 0, 2, 0, 0);
    g.fillStyle = '#07090c'; g.fillRect(0, 0, W, H);
    const order = Array.from({ length: G.n }, (_, i) => i).sort((a, b) => V.vz[a] - V.vz[b]);
    for (const i of order) {
      const [px, py] = toPad(V.vx[i], G.h[i]);
      const back = V.vz[i] < -0.2;
      const r = rgb[i * 3]; const gg = rgb[i * 3 + 1]; const b = rgb[i * 3 + 2];
      const lit = Math.max(r, gg, b);
      const base = back ? 0.08 : 0.16;
      const k = back ? 0.45 : 1;
      g.fillStyle = `rgb(${Math.round(255 * Math.max(base, r * k))},${Math.round(255 * Math.max(base, gg * k))},${Math.round(255 * Math.max(base, b * k))})`;
      g.beginPath(); g.arc(px, py, back ? 2.4 : lit > 0.05 ? 4.2 : 3, 0, Math.PI * 2); g.fill();
    }
    if (cursor) { const [cx, cy] = toPad(cursor.x, cursor.y); g.strokeStyle = 'rgba(255,255,255,.7)'; g.lineWidth = 1.5; g.beginPath(); g.arc(cx, cy, cursor.r || 14, 0, Math.PI * 2); g.stroke(); }
  };
  const pointer = (ev) => { const r = cv.getBoundingClientRect(); return fromPad(ev.clientX - r.left, ev.clientY - r.top); };
  return { cv, draw, pointer, W, H, sx, pxPerHeight: spanY };
}

function chips(all, onPick, start = 0) {
  const box = h('div', { class: 'chips' });
  let cur = start;
  const render = () => box.replaceChildren(...all.map(([name, c], k) => h('button', {
    class: `chip ${k === cur ? 'on' : ''}`,
    style: c ? `border-color:rgb(${c.join(',')});${k === cur ? `background:rgba(${c.join(',')},.25)` : ''}` : '',
    onclick: () => { cur = k; render(); onPick(all[k]); },
  }, name)));
  render();
  return box;
}

// ---------------- Magic wand ----------------
export async function openWand() {
  const G = prepareGeometry(S.pixels.pixels, S.pixels.meta.heightM);
  const angle = S.config.engine.viewerAngle || 0;
  const input = { wand: null };
  const comp = new Compositor(G, S.palettes, { viewerAngle: angle, input });
  let globe = false;
  comp.setScene(wandScene(globe));
  const wandLayer = () => comp.layers.find((l) => l.def.effect === 'wand');
  const buf = new Float32Array(G.n * 3);
  let color = null; let aim = { x: 0, y: 0.5 }; let on = false; let burst = 0;
  let tilt = null; // { alpha0, beta0, alpha, beta }
  let sent = 0; let dirty = true;
  const pad = treePad(G);
  const status = h('p', { class: 'small dim' }, 'Drag a finger on the tree, or tap "Aim with the phone" and point it at the real tree.');
  const tiltBtn = h('button', { class: 'btn' }, 'Aim with the phone');
  const calBtn = h('button', { class: 'btn', style: 'display:none' }, 'Calibrate: pointing at the middle');
  const { el, close } = overlay('✨ Magic wand');
  try { await post('/api/play/start', { mode: 'wand' }); } catch (e) { toast(`The tree is not reachable: ${e.message}. You can still try it here.`, 'warn', 6000); }

  const send = () => { dirty = true; };
  const doBurst = () => { burst = Date.now(); send(); if (navigator.vibrate) navigator.vibrate(30); };
  pad.cv.addEventListener('pointerdown', (e) => { pad.cv.setPointerCapture(e.pointerId); on = true; aim = pad.pointer(e); send(); });
  pad.cv.addEventListener('pointermove', (e) => { if (!on || tilt) return; aim = pad.pointer(e); send(); });
  pad.cv.addEventListener('pointerup', () => { if (!tilt) { on = false; send(); } });

  const onOrient = (e) => {
    if (!tilt || e.alpha == null) return;
    tilt.alpha = e.alpha; tilt.beta = e.beta;
    if (tilt.alpha0 == null) { tilt.alpha0 = e.alpha; tilt.beta0 = e.beta; }
    aim = aimToPoint(wrap180(tilt.alpha - tilt.alpha0), tilt.beta - tilt.beta0);
    on = true; send();
  };
  let lastMag = 0; let lastShake = 0;
  const onMotion = (e) => {
    const a = e.accelerationIncludingGravity; if (!a) return;
    const m = Math.hypot(a.x || 0, a.y || 0, a.z || 0);
    if (Math.abs(m - lastMag) > 14 && Date.now() - lastShake > 700) { lastShake = Date.now(); doBurst(); }
    lastMag = m;
  };
  tiltBtn.onclick = act(async () => {
    if (tilt) { tilt = null; on = false; send(); window.removeEventListener('deviceorientation', onOrient); tiltBtn.textContent = 'Aim with the phone'; calBtn.style.display = 'none'; status.textContent = 'Drag a finger on the tree.'; return; }
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const r = await DeviceOrientationEvent.requestPermission();
      if (r !== 'granted') { toast('Motion access was not allowed. On iPhone: Settings > Safari > Motion & Orientation Access.', 'warn', 7000); return; }
      try { await DeviceMotionEvent.requestPermission?.(); } catch { /* shake is optional */ }
    }
    tilt = { alpha0: null, beta0: null };
    window.addEventListener('deviceorientation', onOrient);
    window.addEventListener('devicemotion', onMotion);
    tiltBtn.textContent = 'Stop aiming with the phone'; calBtn.style.display = '';
    status.textContent = 'Point the phone at the middle of the real tree and tap Calibrate. Then move it around; shake it for sparks.';
  });
  calBtn.onclick = () => { if (tilt && tilt.alpha != null) { tilt.alpha0 = tilt.alpha; tilt.beta0 = tilt.beta; toast('Calibrated.', 'ok', 1200); } };

  const globeBtn = h('button', { class: 'btn' }, '❄ Snow globe: off');
  globeBtn.onclick = act(async () => {
    globe = !globe;
    comp.setScene(wandScene(globe));
    globeBtn.textContent = `❄ Snow globe: ${globe ? 'on' : 'off'}`;
    if (globe) toast('Shake the phone (or tap Burst) to shake the snow globe.', 'ok', 3000);
    await post('/api/play/start', { mode: 'wand', globe });
  });
  el.append(pad.cv, status,
    chips(COLORS, ([, c]) => { color = c; send(); }),
    h('div', { class: 'btns' }, tiltBtn, calBtn, h('button', { class: 'btn primary', onclick: doBurst }, '✨ Burst'), globeBtn));

  let last = performance.now(); let raf = 0; let alive = true;
  const loop = (now) => {
    if (!alive) return;
    const dt = (now - last) / 1000; last = now;
    input.wand = { ...aim, on, burst, color };
    comp.render(dt, buf);
    pad.draw(comp.V, buf, on ? { ...aim, r: (wandLayer()?.p.size || 0.1) * pad.pxPerHeight * 0.6 } : null);
    if (dirty && now - sent > 50) { dirty = false; sent = now; post('/api/play/wand', { ...aim, on, burst, color }).catch(() => {}); }
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  el.addEventListener('closing', () => { alive = false; cancelAnimationFrame(raf); window.removeEventListener('deviceorientation', onOrient); window.removeEventListener('devicemotion', onMotion); });
  return close;
}

// ---------------- Your picture ----------------
/** A photo or GIF file -> the small stored picture (see shared/picture.js). */
export async function pictureFromFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (isGif(bytes)) {
    const small = []; const delays = []; let size = null;
    decodeGifFrames(bytes, (rgba, W, H, d) => { size ??= pictureSize(W, H); small.push(shrinkFrame(rgba, W, H, size.w, size.h)); delays.push(d); });
    return buildPicture(small, delays, size.w, size.h);
  }
  // photos (JPEG, PNG, WebP, HEIC on iPhone): the browser decodes them
  let src = await createImageBitmap(file).catch(() => null);
  if (!src) {
    src = await new Promise((ok, bad) => { const im = new Image(); im.onload = () => ok(im); im.onerror = () => bad(new Error('This file is not a picture this browser can open.')); im.src = URL.createObjectURL(file); });
  }
  const sw = src.width || src.naturalWidth; const sh = src.height || src.naturalHeight;
  const k = Math.min(1, 384 / Math.max(sw, sh));
  const W = Math.max(1, Math.round(sw * k)); const H = Math.max(1, Math.round(sh * k));
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const g = cv.getContext('2d'); g.drawImage(src, 0, 0, W, H);
  const size = pictureSize(W, H);
  return buildPicture([shrinkFrame(g.getImageData(0, 0, W, H).data, W, H, size.w, size.h)], [1000], size.w, size.h);
}

export async function openPicture({ onSaved } = {}) {
  const G = prepareGeometry(S.pixels.pixels, S.pixels.meta.heightM);
  const angle = S.config.engine.viewerAngle || 0;
  const comp = new Compositor(G, S.palettes, { viewerAngle: angle });
  const buf = new Float32Array(G.n * 3);
  const d = defaultLayer('picture');
  const params = { ...d.params };
  let pic = null; let speed = 1; let live = false; let autoName = '';
  const pad = treePad(G);
  const { el, close } = overlay('🖼 Your picture');
  const thumb = h('canvas', { width: 1, height: 1, style: 'image-rendering:pixelated;border-radius:4px;flex:none' });
  const status = h('p', { class: 'small dim' }, 'Choose a photo or an animated GIF. With about 190 bulbs facing you, bold shapes and simple animations work best; photos come out as patches of colour.');
  const file = h('input', { type: 'file', accept: 'image/*,.gif', style: 'display:none' });
  const scene = () => ({ id: 'play-picture', name: 'Your picture', speed, layers: [{ ...d, id: 'play-picture-0', params: { ...params, pic } }] });
  let sendTimer = 0;
  const update = () => {
    if (!pic) return;
    comp.setScene(scene());
    clearTimeout(sendTimer);
    sendTimer = setTimeout(() => {
      post('/api/play/start', { mode: 'picture', layer: { params: { ...params, pic } }, speed })
        .then(() => { if (!live) { live = true; toast('Showing on the tree.', 'ok', 1500); } })
        .catch((e) => toast(`The tree is not reachable: ${e.message}. You can still try it here.`, 'warn', 6000));
    }, live ? 250 : 0);
  };
  let unpacked = null;
  const showThumb = () => {
    unpacked = pic ? unpackPicture(pic, { dropBg: params.nobg }) : null;
    if (!unpacked) return;
    const s = Math.max(1, Math.floor(96 / Math.max(unpacked.w, unpacked.h)));
    thumb.width = unpacked.w * s; thumb.height = unpacked.h * s;
  };
  const drawThumb = (ms) => {
    if (!unpacked) return;
    const fr = unpacked.frameAt(ms * speed);
    const g = thumb.getContext('2d'); const s = thumb.width / unpacked.w;
    for (let y = 0; y < unpacked.h; y++) for (let x = 0; x < unpacked.w; x++) {
      const q = (y * unpacked.w + x) * 3;
      g.fillStyle = `rgb(${Math.round(fr[q] * 255)},${Math.round(fr[q + 1] * 255)},${Math.round(fr[q + 2] * 255)})`;
      g.fillRect(x * s, y * s, s, s);
    }
  };
  file.onchange = act(async () => {
    const f = file.files?.[0]; if (!f) return;
    status.textContent = `Reading ${f.name}…`;
    await new Promise((r) => setTimeout(r, 30)); // let the message show before the work
    try { pic = await pictureFromFile(f); } catch (e) { status.textContent = e.message; throw e; } finally { file.value = ''; }
    const n = pic.delays.length; const sec = picturePeriod(pic);
    status.textContent = `${n > 1 ? `${n} frames, ${sec.toFixed(1)} s` : 'A still picture'}, shrunk to ${pic.w} × ${pic.h}.`;
    const guess = f.name.replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').slice(0, 28);
    if (!nameIn.value || nameIn.value === autoName) { nameIn.value = guess; autoName = guess; } // never overwrite a name you typed
    showThumb(); update(); controls.style.display = '';
  });
  const toggle = (key, label) => {
    const b = h('button', { class: 'btn' });
    const show = () => { b.textContent = `${label}: ${params[key] ? 'on' : 'off'}`; };
    b.onclick = () => { params[key] = !params[key]; show(); if (key === 'nobg') showThumb(); update(); };
    show();
    return b;
  };
  const nameIn = h('input', { type: 'text', placeholder: 'Name for this picture', maxlength: 32 });
  const fits = ['Fill the tree', 'Keep its shape', 'Wrap all round'];
  const controls = h('div', { style: 'display:none' },
    chips(fits.map((n) => [n, null]), ([n]) => { params.fit = n; update(); }),
    slider('Size', { min: 0.2, max: 1, step: 0.02, value: params.size, fmt: (v) => `${Math.round(v * 100)}% of the height`, onInput: (v) => { params.size = v; update(); } }),
    slider('Height', { min: 0, max: 1, step: 0.02, value: params.y, fmt: (v) => (v < 0.35 ? 'low' : v > 0.65 ? 'high' : 'middle'), onInput: (v) => { params.y = v; update(); } }),
    slider('Brightness', { min: 0.1, max: 1, step: 0.05, value: params.bright, fmt: (v) => `${Math.round(v * 100)}%`, onInput: (v) => { params.bright = v; update(); } }),
    slider('Speed', { min: 0.25, max: 3, step: 0.05, value: 1, fmt: (v) => `${v.toFixed(2)}×`, onInput: (v) => { speed = v; update(); } }),
    h('div', { class: 'btns' }, toggle('nobg', 'Leave out the background'), toggle('back', 'Bulbs at the back too')),
    h('div', { class: 'row' }, h('div', { class: 'ctl' }, nameIn), h('button', { class: 'btn primary', onclick: act(async () => {
      const name = nameIn.value.trim() || `Picture ${new Date().toLocaleDateString()}`;
      const id = `pic-${Date.now().toString(36)}`;
      const s = { id, name, speed, layers: [{ ...defaultLayer('picture'), id: `${id}-0`, params: { ...params, pic } }] };
      const data = await put('/api/scenes', { scene: s });
      toast(`Saved "${name}" as a scene. Star it to add it to your playlist, or send it to WLED.`, 'ok', 5000);
      onSaved?.(data, s);
    }) }, 'Save as a scene')));
  el.append(pad.cv, h('div', { class: 'row', style: 'align-items:center;gap:12px' }, thumb, status),
    h('div', { class: 'btns' }, h('button', { class: 'btn primary', onclick: () => file.click() }, '🖼 Choose a picture or GIF'), file),
    controls);

  let last = performance.now(); let raf = 0; let alive = true; let t = 0;
  const loop = (now) => {
    if (!alive) return;
    const dt = (now - last) / 1000; last = now; t += dt * 1000;
    comp.render(dt, buf);
    pad.draw(comp.V, buf);
    drawThumb(t);
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  el.addEventListener('closing', () => { alive = false; clearTimeout(sendTimer); cancelAnimationFrame(raf); });
  return close;
}

// ---------------- Paint the tree ----------------
export async function openPaint({ onSaved } = {}) {
  const G = prepareGeometry(S.pixels.pixels, S.pixels.meta.heightM);
  let angle = S.config.engine.viewerAngle || 0;
  let paint = new Float32Array(G.n * 3);
  let brushes = new Uint8Array(G.n);
  const front = angle;
  let strokes = [];
  const rendered = new Float32Array(G.n * 3);
  try {
    const r = await get('/api/play/paint');
    if (r.n === G.n) { paint = decodePaint(r.data, G.n); brushes = decodeBrushes(r.brushes, G.n); strokes = r.strokes || []; }
  } catch { /* start blank */ }
  let color = [255, 0, 0]; let erase = false; let size = 0.08; let brush = 0;
  let pending = []; let down = false; let cursor = null;
  const pad = treePad(G);
  const { el, close } = overlay('🎨 Paint the tree');
  try { await post('/api/play/start', { mode: 'paint' }); } catch (e) { toast(`The tree is not reachable: ${e.message}. You can still paint here.`, 'warn', 6000); }
  const sideNames = ['the front', 'the right side', 'the back', 'the left side'];
  const side = h('p', { class: 'small dim' });
  const showSide = () => { const k = (((Math.round((angle - (S.config.engine.viewerAngle || 0)) / 90) % 4) + 4) % 4); side.textContent = `Painting ${sideNames[k]} of the tree. Bulbs on the far side are not painted; turn the tree to reach them.`; };
  showSide();
  const add = (pt) => {
    pending.push(pt);
    paintStroke(G, paint, { points: [pt], color, size, angle, erase, brushes, brush });
  };
  pad.cv.addEventListener('pointerdown', (e) => { pad.cv.setPointerCapture(e.pointerId); down = true; add(pad.pointer(e)); });
  pad.cv.addEventListener('pointermove', (e) => { cursor = pad.pointer(e); if (down) add(cursor); });
  pad.cv.addEventListener('pointerup', () => { down = false; });
  let sending = Promise.resolve();
  const send = (body) => {
    const request = sending.then(() => post('/api/play/paint', body));
    sending = request.catch(() => {});
    return request;
  };
  const flush = () => {
    if (!pending.length) return;
    const points = pending;
    pending = [];
    const stroke = { points, color, size, angle: angle - front, erase, brush };
    strokes.push(stroke);
    send({ ...stroke, front, angle }).catch(() => {});
  };
  const flushTimer = setInterval(flush, 60);

  const nameIn = h('input', { type: 'text', placeholder: 'Name for this painting', maxlength: 32 });
  el.append(pad.cv, side,
    h('p', { class: 'small dim' }, 'Saved designs follow the shape and front of the tree after a new scan.'),
    chips([...COLORS.slice(1), ['Eraser', null]], ([name, c]) => { flush(); erase = name === 'Eraser'; if (c) color = c; }),
    h('label', { class: 'field' }, 'Brush animation', select(PAINT_BRUSHES.map((name, i) => [i, name]), brush, (value) => { flush(); brush = Number(value); })),
    slider('Brush size', { min: 0.03, max: 0.25, step: 0.01, value: size, fmt: (v) => (v < 0.06 ? 'fine' : v < 0.12 ? 'medium' : 'big'), onInput: (v) => { flush(); size = v; } }),
    h('div', { class: 'btns' },
      h('button', { class: 'btn', onclick: () => { flush(); angle -= 90; showSide(); } }, '⟲ Turn'),
      h('button', { class: 'btn', onclick: () => { flush(); angle += 90; showSide(); } }, 'Turn ⟳'),
      h('button', { class: 'btn danger', onclick: act(async () => { paint.fill(0); brushes.fill(0); pending = []; strokes = []; await send({ clear: true }); }) }, 'Clear')),
    h('div', { class: 'row' }, h('div', { class: 'ctl' }, nameIn), h('button', { class: 'btn primary', onclick: act(async () => {
      flush();
      const name = nameIn.value.trim() || `Painting ${new Date().toLocaleDateString()}`;
      const scene = { id: `paint-${Date.now().toString(36)}`, name, layers: [{ ...defaultLayer('paint'), id: `paint-${Date.now().toString(36)}-0`, params: { live: false, twinkle: 0, data: encodePaint(paint), brushes: encodeBrushes(brushes), strokes: structuredClone(strokes) } }] };
      const data = await put('/api/scenes', { scene });
      toast(`Saved "${name}" as a scene. Star it to add it to your playlist.`, 'ok', 5000);
      onSaved?.(data, scene);
    }) }, 'Save as a scene')));

  let raf = 0; let alive = true; let V = null; let Vangle = null;
  const start = performance.now();
  const loop = (now) => {
    if (!alive) return;
    if (Vangle !== angle) { V = viewerFrame(G, angle); Vangle = angle; }
    renderPaint(paint, brushes, (now - start) / 1000, rendered);
    pad.draw(V, rendered, cursor ? { ...cursor, r: size * pad.pxPerHeight } : null);
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  el.addEventListener('closing', () => { alive = false; flush(); clearInterval(flushTimer); cancelAnimationFrame(raf); });
  return close;
}
