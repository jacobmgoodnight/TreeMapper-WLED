// Map: the reconstructed tree in 3D. Review outliers, drag-correct, locate pixels, verify by sweeps.
import { h, get, post, toast, act, confirmBox } from './ui.js';
import { S, loadPixels, on, saveConfig, setLabel, go, stepDone } from './app.js';
import { STATUS_LABELS } from './view3d.js';

let root;
let selBox; let listBox; let statBox;
let editMode = false;
let colorMode = 'status';

function stats() {
  const m = S.pixels.meta;
  if (m.assumed) {
    return h('div', { class: 'note warn' }, 'No scan yet: this is an ASSUMED shape (string wound evenly up a cone) so layouts and effects can be tried. Scan the tree to get the real map.',
      h('div', { class: 'btns' }, h('button', { class: 'btn primary', onclick: () => go('scan') }, 'Go to scan')));
  }
  const c = m.counts;
  const needsFollowup = !m.rescanRequired && c.single + c.interp + c.fixed > 0;
  const target = h('div', {});
  const cell = (n, label, cls) => h('div', { class: 'stat' }, h('b', { style: cls ? `color:${cls}` : '' }, n), h('span', {}, label));
  return h('div', {},
    h('div', { class: 'stats' },
      cell(c.tri, 'placed in 3D', '#3ddc84'), cell(c.single, 'estimated depth', '#ffd933'), cell(c.interp, 'interpolated', '#ff801a'),
      cell(c.fixed, 'outliers fixed', '#ff33e6'), cell(c.manual || 0, 'placed by hand', '#4dccff')),
    needsFollowup ? h('div', { class: 'btns' }, h('button', { class: 'btn small', onclick: act(async () => {
      const { suggestion } = await get('/api/scan/recommendation');
      if (!suggestion) {
        target.replaceChildren(h('p', { class: 'small dim' }, 'No saved view has a clear set of LEDs to retry. For more coverage, add a view from a different angle.'));
        return;
      }
      target.replaceChildren(h('p', {}, `Try view ${suggestion.view + 1} at ${Math.abs(Math.round(suggestion.angle))}° again. There are ${suggestion.indices.length} LEDs worth retrying${suggestion.region ? `, mostly near the ${suggestion.region}` : ''}.`),
        suggestion.conflicts?.length ? h('p', { class: 'small' }, 'Conflicting heights for LED indices ' + suggestion.conflicts.join(', ') + '. New readings must agree with the other views before you can save them.') : null,
        h('button', { class: 'btn small primary', onclick: act(async () => {
          if (S.config.scan.capture === 'video') await saveConfig({ scan: { capture: 'live' } });
          S.scanRecommendation = suggestion;
          go('scan');
        }) }, 'Open targeted scan'));
    }) }, 'Find the best view to scan again')) : null,
    target,
    h('p', { class: 'small dim adv' }, `${m.n} pixels · ${m.views?.length ?? '?'} views · reprojection error ${m.rmsPx} px · string spacing ≈ ${(m.medianSpacingM * 100).toFixed(1)} cm · radius ${(m.radiusBaseM * 100).toFixed(0)} cm at the bottom, ${(m.radiusTopM * 100).toFixed(0)} cm at the top`),
    m.angles ? h('p', { class: 'small dim adv' }, `View angles used: ${m.angles.used.map((a) => `${Math.round(a)}°`).join(', ')} (planned ${m.angles.planned.map((a) => `${Math.round(a)}°`).join(', ')}${m.angles.metered?.some((a) => a !== null) ? `; turn meter ${m.angles.metered.map((a, k) => (k === 0 ? '0°' : a === null ? '–' : `${Math.abs(Math.round(a))}°`)).join(', ')}` : ''}). ${m.angles.solved ? 'Fine-tuned from the data.' : ''}`) : null,
    m.angles?.ignored?.length ? h('div', { class: 'note warn' }, `Turn meter ignored for ${m.angles.ignored.map((g) => `view ${g.view + 1} (read ${Math.abs(Math.round(g.readingDeg))}°, planned ${Math.abs(Math.round(g.plannedDeg))}°)`).join(', ')}: too far from the plan to be a real turn, usually because the phone stayed on the tripod instead of turning with the tree. The planned angle was used.`) : null,
    m.heightCheck?.dropped ? h('p', { class: 'small dim adv' }, `${m.heightCheck.dropped} detection${m.heightCheck.dropped > 1 ? 's' : ''} ignored because their height did not match the other views (±${m.heightCheck.tolPx} px): usually a hidden LED lighting up a branch or a neighbouring bulb. Per view: ${m.heightCheck.perView.join(', ')}.`) : null,
    m.mirrored ? h('div', { class: 'note' }, 'The views showed the tree was turned the other way than set on the Setup tab, so the map was mirrored automatically.') : null,
    m.handednessCertain === false ? h('div', { class: 'note warn' }, 'The scan could not tell which way the tree was turned (every pixel was visible from everywhere). Check it once: run the Facing test below. It lights the half of the tree that faced the phone in view 1. Walk a quarter of the way round and look from the side: if the lit half faces away from where the phone stood for view 1, tap Mirror map, then upload the layouts again.') : null,
    c.single > m.n * 0.45 ? h('div', { class: 'note warn' }, 'Many pixels were seen from only one direction, so their depth is estimated from the tree\'s shape. Adding views (4 at 90° is ideal) sharpens the map.') : null);
}

function outliers() {
  const flagged = S.pixels.pixels.filter((p) => p.flag === 'outlier');
  const done = S.pixels.pixels.filter((p) => p.flag === 'accepted' || p.flag === 'kept').length;
  if (!flagged.length) return h('p', { class: 'small dim' }, done ? `All ${done} flagged pixels reviewed.` : 'No outliers flagged.');
  const decide = (p, d) => act(async () => { await post('/api/pixels/edit', { decisions: { [p.i]: d } }); await loadPixels(); });
  return h('div', {},
    h('p', { class: 'small' }, `${flagged.length} pixel${flagged.length > 1 ? 's were' : ' was'} detected far from both string neighbours and moved between them. Approve the fix, keep the measured position, or tap Show and drag it.`),
    h('div', { class: 'btns' }, h('button', { class: 'btn small', onclick: act(async () => { await post('/api/pixels/edit', { decisions: Object.fromEntries(flagged.map((p) => [p.i, 'accept'])) }); await loadPixels(); }) }, 'Approve all fixes')),
    h('div', { class: 'list' }, flagged.slice(0, 40).map((p) => {
      const moved = Math.hypot(p.x - p.orig.x, p.y - p.orig.y, p.z - p.orig.z);
      return h('div', { class: 'item' },
        h('div', { class: 'head' }, h('b', {}, `Pixel ${p.i}`), h('span', { class: 'tag warn' }, `moved ${(moved * 100).toFixed(0)} cm`)),
        h('div', { class: 'btns' },
          h('button', { class: 'btn small', onclick: () => select(p.i) }, 'Show'),
          h('button', { class: 'btn small primary', onclick: decide(p, 'accept') }, 'Approve fix'),
          h('button', { class: 'btn small', onclick: decide(p, 'keep') }, 'Keep measured')));
    })));
}

function select(i) {
  const n = S.pixels.pixels.length;
  i = ((i % n) + n) % n;
  S.view.select(i);
  renderSel(i);
}

function renderSel(i) {
  const p = S.pixels.pixels[i];
  const jump = h('input', { type: 'number', min: 0, max: S.pixels.pixels.length - 1, value: p ? i : 0, inputmode: 'numeric', style: 'max-width:110px' });
  const jumpRow = h('div', { class: 'row' }, h('label', {}, 'Pixel number'), h('div', { class: 'ctl' }, jump, h('button', { class: 'btn small', onclick: () => select(parseInt(jump.value, 10) || 0) }, 'Select')));
  if (!p) { selBox.replaceChildren(h('p', { class: 'small dim' }, 'Tap a pixel in the 3D view, or pick one by its position on the string.'), jumpRow); return; }
  const light = act(async () => { const r = await post('/api/locate', { i }); toast(`Pixel ${i} is lit on the tree for a few seconds${r.via === 'engine' ? ' (over the running stream)' : ''}.`, 'ok', 2500); });
  selBox.replaceChildren(
    h('div', { class: 'item sel' },
      h('div', { class: 'head' }, h('b', {}, `Pixel ${i}`), h('span', { class: 'tag' }, STATUS_LABELS[p.status] || p.status)),
      h('p', { class: 'small dim' }, `height ${(p.height * 100).toFixed(0)}% · angle ${p.angle.toFixed(0)}° · radius ${(p.radius * 100).toFixed(0)} cm · x ${p.x.toFixed(2)} y ${p.y.toFixed(2)} z ${p.z.toFixed(2)} m · confidence ${p.conf ?? 0}`),
      h('div', { class: 'btns' },
        h('button', { class: 'btn small', onclick: () => { select(i - 1); if (stepLight) post('/api/locate', { i: S.view.selected }).catch(() => {}); } }, '◀ Prev'),
        h('button', { class: 'btn small primary', onclick: light }, 'Light on tree'),
        h('button', { class: 'btn small', onclick: () => { select(i + 1); if (stepLight) post('/api/locate', { i: S.view.selected }).catch(() => {}); } }, 'Next ▶')),
      p.status === 'manual' ? h('button', { class: 'btn small', onclick: act(async () => { await post('/api/pixels/edit', { overrides: { [i]: null } }); await loadPixels(); select(i); }) }, 'Undo manual position') : null),
    jumpRow);
}
let stepLight = false;

function render() {
  const m = S.pixels.meta;
  root.replaceChildren(
    h('div', { class: 'card' },
      h('h2', {}, 'Your tree\'s map'),
      statBox = h('div', {}, stats()),
      h('div', { class: 'chips' },
        h('button', { class: `chip ${colorMode === 'status' ? 'on' : ''}`, onclick: () => { colorMode = 'status'; apply(); render(); } }, 'Colour by quality'),
        h('button', { class: `chip ${colorMode === 'height' ? 'on' : ''}`, onclick: () => { colorMode = 'height'; apply(); render(); } }, 'Colour by height'),
        h('button', { class: `chip ${colorMode === 'angle' ? 'on' : ''}`, onclick: () => { colorMode = 'angle'; apply(); render(); } }, 'Colour by angle'),
        h('button', { class: `chip adv ${colorMode === 'index' ? 'on' : ''}`, onclick: () => { colorMode = 'index'; apply(); render(); } }, 'Colour by string order')),
      h('div', { class: 'btns' },
        !m.assumed ? h('button', { class: 'btn adv', onclick: act(async () => { await post('/api/reconstruct', {}); await loadPixels(); toast('Reconstruction re-run from the saved scans.', 'ok'); }) }, 'Re-run reconstruction') : null,
        !m.assumed ? h('button', { class: 'btn', onclick: act(async () => { await post('/api/pixels/edit', { mirror: !m.userMirrored }); await loadPixels(); toast('Map mirrored. Upload the maps again on the WLED tab so WLED uses it too.', 'ok', 6000); }) }, m.userMirrored ? 'Un-mirror map' : 'Mirror map') : null,
        h('a', { class: 'btn adv', href: '/api/pixels', download: 'pixels.json', style: 'text-decoration:none;text-align:center' }, 'pixels.json'),
        h('a', { class: 'btn adv', href: '/api/pixels.csv', download: 'pixels.csv', style: 'text-decoration:none;text-align:center' }, 'CSV'))),

    h('div', { class: 'card adv' },
      h('h2', {}, 'Pixel locator'),
      selBox = h('div', {}),
      h('div', { class: 'btns' },
        !m.assumed ? h('button', { class: `btn ${editMode ? 'primary' : ''}`, onclick: () => { editMode = !editMode; S.view.editMode = editMode; render(); toast(editMode ? 'Drag mode: select a pixel, then drag its white ring. One finger elsewhere still rotates.' : 'Drag mode off.', '', 3500); } }, editMode ? 'Dragging on' : 'Drag to correct') : null,
        h('button', { class: `btn ${stepLight ? 'primary' : ''}`, onclick: () => { stepLight = !stepLight; render(); } }, stepLight ? 'Prev/Next lights the tree' : 'Light while stepping')),
      !m.assumed ? h('button', { class: 'btn small', onclick: act(async () => { if (await confirmBox('Reset edits', 'Forget every approved fix, kept outlier, dragged pixel and the mirror setting?', 'Reset', 'danger')) { await post('/api/pixels/edit', { reset: true }); await loadPixels(); } }) }, 'Reset all manual edits') : null),

    !m.assumed ? h('div', { class: S.pixels.pixels.some((p) => p.flag === 'outlier') ? 'card' : 'card adv' }, h('h2', {}, 'Outliers'), listBox = h('div', {}, outliers())) : null,

    h('div', { class: 'card' },
      h('h2', {}, 'Check it on the real tree'),
      h('p', { class: 'small' }, 'Facing test lights only the half of the tree that faced the phone in the first view. Walk a quarter of the way round and look from the side: if the lit half faces away from where the phone stood, tap Mirror map above. Vertical sweep runs a white band from bottom to top: it should rise smoothly.'),
      h('div', { class: 'btns' },
        ...[['facing', 'Facing test'], ['vertical', 'Vertical sweep'], ['angle', 'Angle sweep'], ['spiral', 'Spiral sweep'], ['string', 'String order']].map(([kind, label]) => h('button', { class: kind === 'facing' || kind === 'vertical' ? 'btn' : 'btn adv', onclick: act(async () => { await post('/api/verify', { kind }); if (kind === 'facing') stepDone('checked'); toast(`${label} running on the tree. Stop it here or on the Live tab.`, 'ok'); }) }, label)),
        h('button', { class: 'btn danger', onclick: act(async () => { await post('/api/engine/stop'); toast('Stopped; the tree is back with WLED.', 'ok'); }) }, 'Stop')),
      h('p', { class: 'small dim adv' }, 'Angle sweep goes once round the tree, Spiral sweep climbs the spiral, String order follows the wire. A band that jumps points at pixels to fix with the locator. (The Angle sweep is a poor check for mirroring on a see-through tree: the band on the far side moves the opposite way.)')),
  );
  renderSel(S.view.selected);
}

function apply() {
  if (S.tab !== 'map' || S.peek) return;
  const v = S.view;
  if (colorMode === 'status') { v.setMode('status'); v.frameSource = null; setLabel('Map quality: green = 2+ views, yellow = 1 view, orange = interpolated, magenta = outlier fixed, blue = by hand'); return; }
  v.setMode('colors');
  const px = S.pixels.pixels; const n = px.length;
  const buf = new Float32Array(n * 3);
  let t = 0;
  v.frameSource = (dt) => {
    t += dt;
    for (let k = 0; k < n; k++) {
      const p = px[k];
      const u = colorMode === 'height' ? p.height : colorMode === 'angle' ? p.angle / 360 : k / (n - 1);
      const hue = u * 0.85; const i6 = hue * 6; const f = i6 - Math.floor(i6);
      const seg = Math.floor(i6) % 6;
      const rgb = [[1, f, 0], [1 - f, 1, 0], [0, 1, f], [0, 1 - f, 1], [f, 0, 1], [1, 0, 1 - f]][seg];
      const pulse = 0.55 + 0.45 * Math.max(0, 1 - Math.abs(((u - t * 0.25) % 1 + 1) % 1 - 0.5) * 8);
      buf[k * 3] = rgb[0] * pulse; buf[k * 3 + 1] = rgb[1] * pulse; buf[k * 3 + 2] = rgb[2] * pulse;
    }
    return buf;
  };
  setLabel(`Coloured by ${colorMode === 'index' ? 'string order' : colorMode}: red → violet, the bright band shows the direction`);
}

export function init(el) {
  root = el;
  on('pixels', () => { if (S.tab === 'map') { render(); apply(); } });
}

export function show() {
  render();
  apply();
  S.view.editMode = editMode;
  S.view.onPick = (i) => { renderSel(i); if (stepLight) post('/api/locate', { i }).catch(() => {}); };
  S.view.onDragEnd = async (i, p) => {
    try { await post('/api/pixels/edit', { overrides: { [i]: { x: +p.x.toFixed(4), y: +p.y.toFixed(4), z: +p.z.toFixed(4) } } }); await loadPixels(); select(i); toast(`Pixel ${i} moved.`, 'ok', 1800); } catch (e) { toast(e.message, 'bad'); }
  };
}

export function hide() {
  S.view.editMode = false;
  S.view.onDragEnd = null;
}
