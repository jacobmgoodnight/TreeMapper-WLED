// Layouts: generate every ordering of the pixels, preview each one in 3D, upload as ledmapN.json
// (with backup + confirmation), and the explicit opt-in for WLED's 2D matrix setting.
import { h, get, post, toast, act, confirmBox, modal, slider, select, check } from './ui.js';
import { S, saveConfig, loadLayouts, on, setLabel, refreshConn } from './app.js';
import { layoutCoords, paintLayer } from './preview.js';
import { suggestGridSize } from '/shared/layouts.js';

let root;
let current = 'L0';
let device = null;
let previewId = null;
let listBox; let devBox; let matrixBox;

function setPreview() {
  if (S.tab !== 'layouts' || S.peek) return;
  const n = S.pixels.pixels.length;
  const layout = S.layouts?.layouts?.find((l) => l.id === current) || { id: 'L0', name: 'Native', map: null };
  if (layout.params?.sourceView != null) {
    S.view.frameSource = null;
    S.view.setMode('status');
    setLabel('Use the grid below to review the camera-based layout.');
    return;
  }
  const C = layoutCoords(layout, n);
  const buf = new Float32Array(n * 3);
  let t = 0;
  S.view.setMode('colors');
  S.view.frameSource = (dt) => {
    t += dt;
    buf.fill(0);
    if (layout.id === 'L6' && layout.params?.split) {
      const s = layout.params.split / n;
      paintLayer(C, n, t, buf, { style: 'order', from: 0, to: s - 1e-6 });
      paintLayer(C, n, t, buf, { style: 'fire', from: s, to: 1 });
    } else paintLayer(C, n, t, buf, { style: 'order' });
    return buf;
  };
  const hidden = layout.kind === '2d' ? n - layout.stats.placed : 0;
  setLabel(`Ordering preview — ${layout.name}${layout.kind === '2d' ? `: hue = column, bright bars sweep across and down${hidden ? `, ${hidden} pixels not in this layout stay dark` : ''}` : ': rainbow + white chase follow logical pixel 0 → last'}`);
}

function grid(layout) {
  const c = h('canvas', { class: 'grid2d', width: layout.w, height: layout.h });
  const g = c.getContext('2d');
  const img = g.createImageData(layout.w, layout.h);
  layout.map.forEach((v, k) => { const on = v >= 0; img.data[k * 4] = on ? 61 : 12; img.data[k * 4 + 1] = on ? 220 : 16; img.data[k * 4 + 2] = on ? 132 : 22; img.data[k * 4 + 3] = 255; });
  g.putImageData(img, 0, 0);
  return c;
}

async function previewOnTree(id) {
  if (previewId) return;
  previewId = id;
  renderList();
  try {
    const result = await post('/api/layouts/preview', { id });
    if (!result.cancelled && S.tab === 'layouts') toast('Preview finished. WLED has its previous settings back.', 'ok');
  } finally {
    previewId = null;
    if (S.tab === 'layouts') renderList();
  }
}

function renderList() {
  const data = S.layouts;
  if (!data) { listBox.replaceChildren(h('p', { class: 'dim' }, 'Not generated yet.')); return; }
  const matrix = device?.matrix;
  listBox.replaceChildren(
    data.assumedMap ? h('div', { class: 'note warn' }, 'Generated from the ASSUMED shape, not from a scan. Fine for trying things out; regenerate after scanning.') : null,
    h('div', { class: 'list' }, data.layouts.map((l) => {
      const dev = device?.items.find((i) => i.id === l.id);
      const tags = [];
      if (l.id === 'L0') tags.push(h('span', { class: 'tag ok' }, 'no ledmap'));
      else tags.push(h('span', { class: 'tag' }, l.file));
      if (dev) tags.push(h('span', { class: `tag ${dev.status === 'same' ? 'ok' : dev.status === 'exists' ? 'warn' : ''}` }, dev.status === 'same' ? 'on controller' : dev.status === 'exists' ? 'slot in use' : 'not uploaded'));
      if (l.kind === '2d') tags.push(h('span', { class: `tag ${matrix && matrix.w === l.w && matrix.h === l.h ? 'ok' : 'warn'}` }, matrix && matrix.w === l.w && matrix.h === l.h ? '2D ready' : 'needs 2D matrix'));
      const dropped = l.stats.dropped?.length || 0;
      return h('div', { class: `item ${current === l.id ? 'sel' : ''} ${(l.kind === '2d' && l.params?.sourceView == null) || l.id === 'L6' ? 'adv' : ''}`, onclick: () => { current = l.id; renderList(); setPreview(); } },
        h('div', { class: 'head' }, h('b', {}, `${l.id} · ${l.name}`), tags),
        h('p', { class: 'small dim' }, l.desc),
        l.kind === '2d' ? h('div', { class: 'row' }, grid(l), h('div', { class: 'small', style: 'flex:1' },
          `${l.w} × ${l.h} = ${l.count} cells, ${l.stats.placed} pixels placed (${Math.round(l.stats.fill * 100)}% filled)`, h('br'),
          `${l.stats.moved.length} nudged to the nearest free cell${l.stats.moved.length && l.stats.maxShift ? ` (at most ${l.stats.maxShift} cells)` : ''}`, h('br'),
          l.stats.omitted ? `${l.stats.omitted} LEDs outside this view or below the confidence threshold` : l.stats.hidden?.length ? `${l.stats.hidden.length} back pixels hidden` : null,
          l.stats.omitted || l.stats.hidden?.length ? h('br') : null,
          dropped ? h('span', { style: 'color:var(--warn)' }, `${dropped} did not fit (grid full) and stay dark: use a larger grid`) : 'none dropped')) : null,
        previewId === l.id ? h('p', { class: 'small' }, 'Watch for a green band moving across, then an amber band moving down.') : null,
        !l.valid && l.id !== 'L0' ? h('div', { class: 'note bad' }, `Invalid map: ${l.errors.join('; ')}`) : null,
        (current === l.id || previewId === l.id) ? h('div', { class: 'btns' },
          l.kind === '2d' && l.valid ? h('button', {
            class: 'btn small', disabled: !!previewId && previewId !== l.id,
            onclick: act(async (e) => {
              e.stopPropagation();
              if (previewId === l.id) await post('/api/layouts/preview/stop');
              else await previewOnTree(l.id);
            }),
          }, previewId === l.id ? 'Stop preview' : 'Preview 2D on tree') : null,
          h('button', { class: 'btn small primary', disabled: !!previewId, onclick: act(async (e) => { e.stopPropagation(); await post('/api/layouts/activate', { id: l.id, effect: l.kind === '2d' ? null : 'Rainbow' }); toast(`${l.name} is live on the tree with a rainbow${l.id === 'L0' ? '' : ` (ledmap ${l.slot})`}.`, 'ok'); refreshConn(); }) }, 'Show on tree'),
          l.map ? h('a', { class: 'btn small', href: `data:application/json,${encodeURIComponent(JSON.stringify({ n: l.fileName, map: l.map }))}`, download: l.file, style: 'text-decoration:none', onclick: (e) => e.stopPropagation() }, `Download ${l.file}`) : null) : null);
    })));
}

async function refreshDevice() {
  if (!S.layouts) { devBox.replaceChildren(); return; }
  try {
    device = await get('/api/layouts/device');
  } catch (e) { device = null; devBox.replaceChildren(h('div', { class: 'note bad' }, e.message)); renderList(); return; }
  const inUse = device.items.filter((i) => i.status === 'exists');
  const todo = device.items.filter((i) => i.status !== 'same');
  devBox.replaceChildren(
    device.defaultMapPresent ? h('div', { class: 'note warn' }, 'The controller has a default ledmap.json. TreeMapper never touches it, but it means "Native" on this controller already is a mapped order.') : null,
    inUse.length ? h('div', { class: 'note warn' }, `Slots already used on the controller: ${inUse.map((i) => `${i.file}${i.existingName ? ` ("${i.existingName}")` : ''}`).join(', ')}. They are only replaced if you confirm, after a backup into data/backups. Or pick another first slot above.`) : null,
    h('div', { class: 'btns' },
      h('button', { class: 'btn primary', disabled: !todo.length, onclick: act(upload) }, todo.length ? `Upload ${todo.length} ledmap file${todo.length > 1 ? 's' : ''} to WLED` : 'All layouts are on the controller'),
      h('button', { class: 'btn adv', onclick: act(refreshDevice) }, 'Check controller')),
    h('p', { class: 'small dim adv' }, `Flash storage: ${device.fs?.u ?? '?'} of ${device.fs?.t ?? '?'} kB used. New maps appear in WLED's own ledmap dropdown after a reboot; switching by number works right away.`));
  renderList();
  renderMatrix();
}

async function upload() {
  const inUse = device.items.filter((i) => i.status === 'exists');
  let overwrite = [];
  if (inUse.length) {
    const choice = await modal('Replace existing ledmap files?', h('div', {},
      h('p', {}, 'These files already exist on the controller with different content:'),
      h('ul', {}, inUse.map((i) => h('li', {}, `${i.file}${i.existingName ? ` — named "${i.existingName}"` : ''} (${i.existingBytes} bytes)${i.mineBefore ? ' — an older TreeMapper layout' : ''}`))),
      h('p', {}, 'Each one is first saved to data/backups on this computer.')),
    [['Cancel', null, ''], ['Skip those, upload the rest', 'skip', ''], ['Back up and replace', 'replace', 'danger']]);
    if (!choice) return;
    if (choice === 'replace') overwrite = inUse.map((i) => i.file);
  }
  const r = await post('/api/layouts/upload', { overwrite });
  const up = r.results.filter((x) => x.result === 'uploaded').length;
  const bad = r.results.filter((x) => x.result === 'verify-failed' || x.result === 'invalid');
  const skipped = r.results.filter((x) => x.result === 'needs-confirmation').length;
  toast(`${up} uploaded and read back identical${skipped ? `, ${skipped} skipped (slot in use)` : ''}${bad.length ? `, ${bad.length} FAILED verification` : ''}.`, bad.length ? 'bad' : 'ok', 6000);
  await refreshDevice();
}

async function renderMatrix() {
  if (!matrixBox) return;
  let plan;
  try { plan = await get('/api/matrix/plan'); } catch (e) { matrixBox.replaceChildren(h('p', { class: 'dim small' }, e.message)); return; }
  const cur = plan.current;
  const ok = cur && cur.w === plan.wanted.w && cur.h === plan.wanted.h;
  const backTo1d = cur ? h('div', { class: 'btns' }, h('button', { class: 'btn', onclick: act(async () => {
    const yes = await confirmBox('Back to a 1D strip', h('div', {},
      h('p', {}, 'Switch WLED back to a plain 1D strip (its Config > 2D page, "1D Strip") and reboot it? cfg.json is backed up to data/backups first.'),
      h('p', { class: 'small dim' }, 'Front 2D and Cylinder 2D stop working with WLED\'s own effects until the matrix is set again; everything else, the Live tab included, keeps working.')), 'Switch and reboot', 'danger');
    if (!yes) return;
    toast('Switching to a 1D strip and rebooting the controller…', '', 6000);
    const r = await post('/api/matrix/disable', { confirm: 'DISABLE-2D' });
    toast(r.note, r.ok ? 'ok' : 'warn', 8000);
    await refreshConn(); await refreshDevice();
  }) }, 'Back to 1D strip')) : null;
  matrixBox.replaceChildren(
    h('p', {}, 'WLED\'s own 2D effects (Front 2D and Cylinder 2D as ledmaps) only work when the controller is configured as a 2D matrix. Currently: ', h('b', {}, cur ? `2D matrix ${cur.w} × ${cur.h}` : '1D strip'), '.'),
    ok ? h('div', {}, h('div', { class: 'note ok' }, 'The matrix matches the layout size. You can use the uploaded 2D layouts in shows and layers.'), backTo1d)
      : h('div', {},
        h('div', { class: 'note warn' }, h('b', {}, 'This is the one setting that changes default behaviour, so it is opt-in:'), h('ul', {}, plan.consequences.map((c) => h('li', {}, c)))),
        !plan.exactNative && plan.widthsThatDividePixelCount.length ? h('div', { class: 'note' }, `Tip: a grid width that divides ${plan.pixelCount} keeps native effects pixel-exact under a matrix. Widths that do: ${plan.widthsThatDividePixelCount.join(', ')}. Currently ${plan.wanted.w}.`) : null,
        h('details', {}, h('summary', {}, 'Exactly what to enter in WLED by hand'), h('ol', { class: 'small' }, plan.manualSteps.map((s) => h('li', {}, s)))),
        h('div', { class: 'btns' }, h('button', { class: 'btn danger', onclick: act(async () => {
          const yes = await confirmBox('Enable 2D matrix on the controller', h('div', {},
            h('p', {}, `Set WLED to a ${plan.wanted.w} × ${plan.wanted.h} matrix and reboot it? cfg.json is backed up to data/backups first.`),
            h('p', { class: 'small dim' }, 'Set through WLED\'s own 2D settings form. To undo: the "Back to 1D strip" button here (or WLED > Config > 2D Configuration > "1D Strip"). Your Native look is available again through the Native button and through "TM Back to native" presets either way.')), 'Enable and reboot', 'danger');
          if (!yes) return;
          toast('Writing the setting and rebooting the controller…', '', 6000);
          const r = await post('/api/matrix/enable', { confirm: 'ENABLE-2D' });
          toast(r.note, r.ok ? 'ok' : 'warn', 8000);
          await refreshConn(); await refreshDevice();
        }) }, cur ? `Change the matrix to ${plan.wanted.w} × ${plan.wanted.h}` : `Set ${plan.wanted.w} × ${plan.wanted.h} matrix through the API`)),
        backTo1d),
    h('p', { class: 'small dim' }, 'You do not need this for the Live tab: the realtime engine renders front-facing and wrap-around 2D effects itself, in native order.'));
}

function render() {
  const c = S.config.layouts;
  const num = (key, label, min, max) => {
    const input = h('input', { type: 'number', min, max, value: c[key], inputmode: 'numeric', onchange: () => saveConfig({ layouts: { [key]: Math.max(min, Math.min(max, parseInt(input.value, 10) || min)) } }) });
    return h('label', { class: 'field', style: 'flex:1 1 90px' }, h('span', {}, label), input);
  };
  const regen = act(async () => { S.layouts = await post('/api/layouts/generate', {}); toast('Layouts generated.', 'ok', 1500); renderList(); setPreview(); await refreshDevice(); });
  const live = (patch) => { saveConfig({ layouts: patch }).then(() => post('/api/layouts/generate', {})).then((r) => { S.layouts = r; renderList(); setPreview(); S.view.setViewerAngle(S.config.layouts.viewerAngle); }).catch((e) => toast(e.message, 'bad')); };
  const seamAuto = check('Seam: automatic (behind the viewer, in the gap with the fewest pixels)', c.seamAngle == null, (v) => { live({ seamAngle: v ? null : (S.layouts?.seamAngle ?? 180) }); setTimeout(render, 400); });
  root.replaceChildren(
    h('div', { class: 'card' },
      h('h2', {}, 'Step 1 · Your tree\'s maps'),
      h('p', { class: 'small dim' }, S.layouts?.frontView != null
        ? 'Front 2D uses the LEDs visible in the selected camera view. Check the grid and preview it on the tree before uploading.'
        : 'Each map gives WLED a new order for your LEDs: Height runs effects up the tree, Angle round it, Spiral along an even spiral. Native is WLED as it is today. Tap one to see it on the 3D tree.'),
      listBox = h('div', {}),
      h('div', { class: 'btns' },
        h('button', { class: 'btn primary', onclick: regen }, S.layouts ? 'Regenerate' : 'Generate layouts'),
        S.layouts?.frontView != null && !S.pixels.meta.assumed && !S.pixels.meta.rescanRequired
          ? h('button', { class: 'btn', onclick: act(async () => {
            S.layouts = await post('/api/layouts/generate', { frontView: null });
            render();
            setPreview();
          }) }, 'Use reconstructed front') : null)),
    h('div', { class: 'card' },
      h('h2', {}, 'Step 2 · Put the maps on WLED'),
      devBox = h('div', {}, h('p', { class: 'dim' }, S.layouts ? 'Checking…' : 'Generate the layouts first.'))),
    h('div', { class: 'card adv' },
      h('h2', {}, 'Layout settings'),
      slider('Front of the tree', { min: 0, max: 359, step: 1, value: c.viewerAngle, fmt: (v) => `${v}°`, onInput: (v) => S.view.setViewerAngle(v), onChange: (v) => live({ viewerAngle: v }) }),
      h('p', { class: 'small dim' }, 'Where people look at the tree from (blue arrow). 0° is where the camera stood for view 1. Front 2D faces this way; the cylinder seam goes behind it. This is the same setting as "Front of the tree" on the Live tab, which can show it on the real tree while you set it.'),
      seamAuto,
      c.seamAngle != null ? slider('Seam angle', { min: 0, max: 359, step: 1, value: c.seamAngle, fmt: (v) => `${v}°`, onChange: (v) => live({ seamAngle: v }) }) : h('p', { class: 'small dim' }, S.layouts ? `Seam currently at ${Math.round(S.layouts.seamAngle)}°.` : ''),
      h('div', { class: 'row' }, h('label', {}, 'Back pixels in Front 2D'), h('div', { class: 'ctl' }, select([['hide', 'Hidden (dark)'], ['mirror', 'Mirrored (also show the picture)']], c.backMode, (v) => live({ backMode: v })))),
      h('div', { class: 'row' }, num('gridW', 'Front grid width', 4, 128), num('gridH', 'Front grid height', 4, 128), num('cylW', 'Cylinder width', 4, 128), num('cylH', 'Cylinder height', 4, 128)),
      h('div', { class: 'btns' }, h('button', { class: 'btn', disabled: !S.pixels?.pixels?.length, onclick: act(async () => {
        const s = suggestGridSize(S.pixels.pixels, { viewerAngle: c.viewerAngle, backMode: c.backMode });
        await saveConfig({ layouts: { gridW: s.w, gridH: s.h, cylW: s.w, cylH: s.h } });
        S.layouts = await post('/api/layouts/generate', {});
        toast(`Both 2D grids set to ${s.w} × ${s.h}: about ${(s.w * s.h / Math.max(1, s.front)).toFixed(1)} cells per LED seen from the front, in the tree's proportions. Upload the layouts again${device?.matrix ? ' and change the WLED matrix to match' : ''}.`, 'ok', 9000);
        render(); setPreview();
      }) }, 'Fit grid size to the tree')),
      h('p', { class: 'small dim' }, 'Fit: about 3 cells per LED that faces the viewer, in the tree\'s proportions (WLED-Mapper\'s rule). Fewer collisions than a tight grid, less wasted work for WLED than a big one, and both 2D layouts get the same size so one WLED matrix setting serves both.'),
      h('div', { class: 'row' }, num('spiralTurns', 'Spiral turns (0 = auto)', 0, 60), num('baseSlot', 'First ledmap slot', 1, 9)),
      check('Add "width"/"height" keys to 2D ledmap files (WLED-MM style; plain {"n","map"} otherwise)', c.includeDims, (v) => saveConfig({ layouts: { includeDims: v } })),
      h('p', { class: 'small dim' }, `Slots used: ledmap${c.baseSlot}.json … ledmap${c.baseSlot + 5}.json. ledmap.json (the default map) is never written.`),
      h('div', { class: 'btns' }, h('button', { class: 'btn', onclick: regen }, 'Apply and regenerate'))),
    h('div', { class: S.layouts?.frontView == null ? 'card adv' : 'card' }, h('h2', {}, 'WLED 2D matrix (opt-in)'), matrixBox = h('div', {}, h('p', { class: 'dim' }, 'Checking…'))),
  );
  renderList();
  refreshDevice();
}

export function init(el) {
  root = el;
  on('pixels', () => { if (S.tab === 'layouts') setPreview(); });
}
export async function show() {
  await loadLayouts().catch(() => {});
  if (S.layouts?.frontView != null) current = 'L4';
  render();
  setPreview();
  S.view.setViewerAngle(S.config.layouts.viewerAngle);
}
export function hide() {
  if (previewId) post('/api/layouts/preview/stop').catch(() => {});
  S.view.setViewerAngle(S.config.engine.viewerAngle || 0);
}
