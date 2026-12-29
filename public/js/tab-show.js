// Show tab. Mode A: WLED presets + playlist that switch layouts. Mode B: segment layers in one layout.
// Both run entirely inside WLED (no streaming); what is offered follows the capability test results.
import { h, get, post, toast, act, confirmBox, slider, select, check, field } from './ui.js';
import { S, saveConfig, loadLayouts, setLabel, refreshConn, go, isAdvanced } from './app.js';
import { layoutCoords, paintLayer, styleFor } from './preview.js';

let root;
let lists = null; // { effects, palettes } from the controller
let meta = null; // /api/shows
let layerMeta = null; // /api/layers
let show = null;
let plan = null;
let previewStep = 0;
let layerSpec = { layout: 'L0', layers: [] };
let which = 'A';
let looks = null; // /api/looks
let looksPlan = null;
const looksPick = { playlistId: null, keys: null, seconds: 35 };
let boxA; let boxB;

const layoutsList = () => S.layouts?.layouts || [{ id: 'L0', name: 'Native', kind: '1d', slot: null }];
const layoutById = (id) => layoutsList().find((l) => l.id === id) || layoutsList()[0];
const fxName = (v) => (Array.isArray(v) ? v.find((n) => lists?.effects.some((e) => e.name === n)) || v[0] : v);
// WLED effects that read well through a map (up the tree, round it, along a spiral), offered first.
const MAP_FRIENDLY = ['Rainbow', 'Running', 'Running Dual', 'Colorwaves', 'Palette', 'Pride 2015', 'Chase', 'Chase 2', 'Chase Rainbow', 'Theater', 'Theater Rainbow',
  'Fire 2012', 'Fireworks 1D', 'Fireworks Starburst', 'Popcorn', 'Bouncing Balls', 'Drip', 'Rain', 'Ripple', 'Scan', 'Scanner', 'Scanner Dual', 'Lighthouse',
  'Meteor', 'Meteor Smooth', 'Sinelon', 'Juggle', 'Sweep', 'Wipe', 'Colorloop', 'Pacifica', 'Lake', 'Flow', 'Tetrix', 'Aurora', 'Twinklefox', 'Sparkle'];
/** Effect picker: a search box over a list grouped into "good with your maps", "other", "needs a microphone". */
function fxPicker(kind, value, onChange) {
  const all = (lists?.effects || []).filter((e) => (kind === '2d' ? true : e.d1));
  const label = (e) => (kind === '2d' && e.d2 ? `${e.name} (2D)` : e.name);
  const sel = h('select', { onchange: () => onChange(sel.value) });
  const fill = (q) => {
    const hit = (e) => !q || e.name.toLowerCase().includes(q.toLowerCase());
    const groups = [
      ['Good with your maps', all.filter((e) => MAP_FRIENDLY.includes(e.name) && hit(e))],
      ['Other effects', all.filter((e) => !MAP_FRIENDLY.includes(e.name) && !e.audio && hit(e))],
      ['Need a microphone (sound reactive)', all.filter((e) => e.audio && !MAP_FRIENDLY.includes(e.name) && hit(e))],
    ];
    const cur = all.find((e) => e.name === value);
    sel.replaceChildren(
      cur && !hit(cur) ? h('option', { value: cur.name, selected: true }, label(cur)) : null,
      ...groups.filter(([, list]) => list.length).map(([g, list]) => h('optgroup', { label: g }, list.map((e) => h('option', { value: e.name, selected: e.name === value }, label(e))))));
  };
  fill('');
  const search = h('input', { type: 'search', placeholder: 'Search effects…', autocapitalize: 'off', oninput: () => { fill(search.value.trim()); } });
  return h('div', { class: 'fxpick' }, search, sel);
}
const palOptions = () => (lists?.palettes || []).map((p) => [p.name, p.name]);

function setPreview() {
  if (S.tab !== 'show' || S.peek) return;
  const n = S.pixels.pixels.length;
  const buf = new Float32Array(n * 3);
  let t = 0;
  S.view.setMode('colors');
  if (which === 'A') {
    const step = show?.steps[previewStep];
    const layout = layoutById(step?.layout || 'L0');
    const C = layoutCoords(layout, n);
    const style = styleFor(fxName(step?.effect));
    S.view.frameSource = (dt) => { t += dt; buf.fill(0); paintLayer(C, n, t, buf, { style }); return buf; };
    setLabel(step ? `Step ${previewStep + 1}: ${layout.name} ordering with a stand-in animation (WLED's "${fxName(step.effect) || 'preset'}" will look different, the direction is what matters)` : '');
  } else {
    const layout = layoutById(layerSpec.layout);
    const C = layoutCoords(layout, n);
    S.view.frameSource = (dt) => {
      t += dt; buf.fill(0);
      layerSpec.layers.forEach((L, k) => {
        paintLayer(C, n, t * (0.6 + (L.sx ?? 128) / 128), buf, {
          style: styleFor(fxName(L.effect)), from: L.abs ? L.abs.start / n : L.range?.from ?? 0, to: L.abs ? (L.abs.stop - 1) / n : L.range?.to ?? 1, rows: [L.rows?.from ?? 0, L.rows?.to ?? 1],
          interleave: L.interleave, gain: (L.opacity ?? 255) / 255, add: k > 0 && !!L.blend,
        });
      });
      return buf;
    };
    setLabel(`Layer preview on ${layout.name}: shows where each layer runs, with stand-in animations`);
  }
}

// ---------------- Mode A ----------------
function stepEditor(step, k) {
  const layout = layoutById(step.layout);
  const upd = (patch) => { Object.assign(step, patch); plan = null; renderA(); setPreview(); };
  const copy = !!step.copyPreset;
  return h('div', { class: `item ${previewStep === k ? 'sel' : ''}`, onclick: () => { if (previewStep !== k) { previewStep = k; renderA(); setPreview(); } } },
    h('div', { class: 'head' }, h('b', {}, `Step ${k + 1}`), h('span', { class: 'tag' }, layout.slot == null ? 'no ledmap' : `ledmap ${layout.slot}`),
      h('button', { class: 'btn small icon', title: 'Remove', onclick: (e) => { e.stopPropagation(); show.steps.splice(k, 1); previewStep = 0; plan = null; renderA(); setPreview(); } }, '✕')),
    h('div', { class: 'row' },
      field('Layout', select(layoutsList().map((l) => [l.id, `${l.id} ${l.name}`]), step.layout, (v) => upd({ layout: v }))),
      field('Seconds', h('input', { type: 'number', min: 1, max: 3600, value: step.seconds, inputmode: 'numeric', onchange: (e) => upd({ seconds: Math.max(1, parseInt(e.target.value, 10) || 60) }) }))),
    layout.id === 'L0' && meta?.devicePresets?.length ? check('Use a copy of one of my presets (keeps my exact look, adds "ledmap 0")', copy, (v) => upd({ copyPreset: v ? meta.devicePresets.find((p) => !p.playlist)?.id : null })) : null,
    copy ? field('Preset to copy', select(meta.devicePresets.filter((p) => !p.playlist).map((p) => [p.id, `${p.id} · ${p.name}`]), step.copyPreset, (v) => upd({ copyPreset: +v })))
      : h('div', {},
        h('div', { class: 'row' },
          field('Effect', fxPicker(layout.kind, fxName(step.effect), (v) => upd({ effect: v }))),
          field('Palette', select(palOptions(), step.palette || 'Default', (v) => upd({ palette: v })))),
        slider('Speed', { min: 0, max: 255, value: step.sx ?? 128, onChange: (v) => upd({ sx: v }) }),
        slider('Intensity', { min: 0, max: 255, value: step.ix ?? 128, onChange: (v) => upd({ ix: v }) })));
}

function diffView() {
  if (!plan) return null;
  return h('div', {},
    h('h3', {}, 'What will be written'),
    plan.blockers.map((b) => h('div', { class: 'note bad' }, b)),
    plan.warnings.map((w) => h('div', { class: 'note warn' }, w)),
    h('p', { class: 'small' }, `${plan.diff.length} new presets in unused ids. Your ${plan.untouchedCount} existing preset${plan.untouchedCount === 1 ? '' : 's'} (${plan.existing.map((p) => p.id).join(', ') || 'none'}) ${plan.untouchedCount === 1 ? 'is' : 'are'} not touched. presets.json is backed up first.`),
    h('div', { class: 'list' }, plan.diff.map((d) => h('details', { class: 'item' },
      h('summary', {}, h('span', { style: 'color:var(--accent)' }, `+ id ${d.id}`), ` (empty → new) · ${d.name} `, h('span', { class: 'tag' }, d.role)),
      h('pre', {}, JSON.stringify(d.after, null, 1))))),
    h('div', { class: 'btns' }, h('button', { class: 'btn primary', disabled: plan.blockers.length > 0, onclick: act(async () => {
      if (!(await confirmBox('Save show to WLED', `Write ${plan.diff.length} new presets (ids ${plan.diff[0].id}–${plan.diff[plan.diff.length - 1].id}) to the controller? Existing presets stay as they are.`, 'Save'))) return;
      const r = await post('/api/shows/write', { playlistId: plan.playlistId });
      plan = null;
      toast(r.ok ? `Saved. Playlist is preset ${r.playlistId}; "TM Back to native" is preset ${r.nativeId}. Backup: data/${r.backup}` : `Written, but verification found problems: missing ${r.missing.join(',') || 'none'}, changed ${r.existingChanged.join(',') || 'none'}. Backup: data/${r.backup}`, r.ok ? 'ok' : 'bad', 9000);
      meta = await get('/api/shows');
      renderA();
    }) }, 'Save to WLED')));
}

function renderA() {
  if (!boxA) return;
  const capsA = S.caps?.A_presetSwitching;
  const sw = meta?.caps?.httpMsMedian;
  boxA.replaceChildren(
    capsA?.viable === false ? h('div', { class: 'note bad' }, 'The capability test could not switch ledmaps at runtime on this controller, so layout shows are disabled.') : null,
    !S.layouts ? h('div', { class: 'note warn' }, 'Generate and upload the layouts first (Layouts tab). Until then only Native steps are possible.') : null,
    h('p', { class: 'small' }, sw != null ? `Measured on ${S.capsSource === 'simulator' ? 'the simulator' : 'your controller'}: a layout switch takes about ${sw} ms (max ${meta.caps.httpMsMax} ms)${meta.flicker ? `; flicker by eye: ${meta.flicker.answer}` : '; flicker not yet confirmed by eye'}.` : 'Layout switch time has not been measured yet (Setup > Run capability test).'),
    field('Show name', h('input', { type: 'text', value: show.name, maxlength: 16, onchange: (e) => { show.name = e.target.value || 'Show'; plan = null; } })),
    h('div', { class: 'list' }, show.steps.map(stepEditor)),
    h('div', { class: 'btns' },
      h('button', { class: 'btn', onclick: () => { show.steps.push({ layout: 'L0', effect: 'Rainbow', palette: 'Default', sx: 128, ix: 128, seconds: 60 }); plan = null; renderA(); } }, '+ Add step'),
      (meta?.templates || []).map((t) => h('button', { class: 'btn', onclick: () => { show = structuredClone(t); show.steps.forEach((s) => { s.effect = fxName(s.effect); }); plan = null; previewStep = 0; renderA(); setPreview(); } }, `Template: ${t.name}`))),
    check('Fade out and back in around each switch (hides the re-ordering)', show.fade !== false, (v) => { show.fade = v; plan = null; renderA(); }),
    show.fade !== false ? slider('Fade time', { min: 2, max: 30, value: show.fadeTenths ?? 7, fmt: (v) => `${(v / 10).toFixed(1)} s`, onChange: (v) => { show.fadeTenths = v; plan = null; } }) : null,
    h('div', { class: 'row' },
      field('Repeat', select([[0, 'Forever'], [1, 'Once, then back to native'], [3, '3 times, then native'], [10, '10 times, then native']], show.repeat || 0, (v) => { show.repeat = +v; plan = null; })),
      field('First preset id to use', h('input', { type: 'number', min: 1, max: 240, value: show.startId || 100, inputmode: 'numeric', onchange: (e) => { show.startId = Math.max(1, Math.min(240, parseInt(e.target.value, 10) || 100)); plan = null; } }))),
    h('div', { class: 'btns' }, h('button', { class: 'btn primary', disabled: capsA?.viable === false, onclick: act(async () => { plan = await post('/api/shows/plan', { show, startId: show.startId || 100 }); renderA(); }) }, 'Plan (nothing is written yet)')),
    diffView(),
    meta?.saved?.length ? h('div', {}, h('h3', {}, 'Shows saved by TreeMapper'), h('div', { class: 'list' }, meta.saved.map((s, k) => h('div', { class: 'item' },
      h('div', { class: 'head' }, h('b', {}, s.name), h('span', { class: 'tag' }, `presets ${Math.min(...s.ids)}–${Math.max(...s.ids)}`)),
      h('div', { class: 'btns' },
        h('button', { class: 'btn small primary', onclick: act(async () => { await post('/api/shows/play', { id: s.playlistId }); toast('Playlist started in WLED. It keeps running without this app.', 'ok'); refreshConn(); }) }, '▶ Play'),
        h('button', { class: 'btn small', onclick: act(async () => { await post('/api/shows/play', { id: s.nativeId }); toast('Back to native.', 'ok'); refreshConn(); }) }, 'Back to native'),
        h('button', { class: 'btn small danger', onclick: act(async () => { if (!(await confirmBox('Remove show', `Delete presets ${s.ids.join(', ')} from the controller? Only presets still named "TM …" are removed; presets.json is backed up first.`, 'Remove', 'danger'))) return; const r = await post('/api/shows/remove', { index: k }); toast(`Removed ${r.removed.length} presets.`, 'ok'); meta = await get('/api/shows'); renderA(); }) }, 'Remove from WLED')))))) : null,
    h('p', { class: 'small dim' }, 'A ledmap stays active until something sets another one or the controller restarts. Every preset written here names its map, and "TM Back to native" (or the Native button at the top) returns to the plain string order your own presets expect.'),
  );
}

// ---------------- Mode B ----------------
function layerEditor(L, k) {
  const sup = layerMeta.support;
  const layout = layoutById(layerSpec.layout);
  const upd = (patch) => { Object.assign(L, patch); renderB(); setPreview(); };
  return h('div', { class: 'item' },
    h('div', { class: 'head' }, h('b', {}, k === 0 ? 'Layer 1 (bottom)' : `Layer ${k + 1}`),
      h('button', { class: 'btn small icon', onclick: () => { layerSpec.layers.splice(k, 1); renderB(); setPreview(); } }, '✕')),
    h('div', { class: 'row' },
      field('Effect', fxPicker(layout.kind, fxName(L.effect), (v) => upd({ effect: v }))),
      field('Palette', select(palOptions(), L.palette || 'Default', (v) => upd({ palette: v })))),
    slider('Speed', { min: 0, max: 255, value: L.sx ?? 128, onChange: (v) => upd({ sx: v }) }),
    slider('From', { min: 0, max: 1, step: 0.01, value: L.range?.from ?? 0, fmt: (v) => `${Math.round(v * 100)}%`, onChange: (v) => upd({ range: { from: v, to: Math.max(v + 0.01, L.range?.to ?? 1) }, abs: null }) }),
    slider('To', { min: 0, max: 1, step: 0.01, value: L.range?.to ?? 1, fmt: (v) => `${Math.round(v * 100)}%`, onChange: (v) => upd({ range: { from: Math.min(L.range?.from ?? 0, v - 0.01), to: v }, abs: null }) }),
    layout.kind !== '2d' && sup.interleave ? field('Pixel pattern', select([['', 'Every pixel in the range'], ['2:0', 'Every 2nd pixel (even)'], ['2:1', 'Every 2nd pixel (odd)'], ['3:0', 'Every 3rd pixel (1 of 3)'], ['3:1', 'Every 3rd pixel (2 of 3)'], ['3:2', 'Every 3rd pixel (3 of 3)']], L.interleave ? `${L.interleave.of}:${L.interleave.index}` : '', (v) => upd({ interleave: v ? { of: +v.split(':')[0], index: +v.split(':')[1] } : null }))) : null,
    k > 0 ? slider(sup.opacity ? 'Opacity (blends with layers below)' : 'Brightness (this firmware does not blend)', { min: 0, max: 255, value: L.opacity ?? 255, onChange: (v) => upd({ opacity: v }) }) : null,
    k > 0 && sup.blendModes.length ? field('Blend mode', select(sup.blendModes.map((m) => [m.id, m.name]), L.blend ?? 0, (v) => upd({ blend: +v }))) : null);
}

function renderB() {
  if (!boxB) return;
  const sup = layerMeta.support;
  const levelText = {
    blend: 'This controller blends overlapping segments: opacity and blend modes are available.',
    interleave: 'On this controller an upper segment simply covers the lower one. Mixing is offered as side-by-side ranges and alternating-pixel ("interleaved") segments.',
    cover: 'On this controller an upper segment covers the lower one and interleaving was not confirmed; use side-by-side ranges.',
    none: 'Overlapping segments did not work in the capability test.',
    unknown: 'Segment layering has not been tested on this controller yet. Run the capability test on the Setup tab; until then everything is offered and warnings are shown.',
  }[sup.level];
  const usable = (c) => (c.needs === 'blend' ? sup.level === 'blend' || sup.level === 'unknown' : c.needs === 'interleave' ? sup.interleave : true);
  boxB.replaceChildren(
    h('div', { class: `note ${sup.level === 'blend' ? 'ok' : sup.level === 'unknown' ? 'warn' : ''}` }, levelText, sup.source === 'simulator' ? ' (measured on the simulator)' : ''),
    h('h3', {}, 'Ready-made'),
    h('div', { class: 'list' }, layerMeta.combos.map((c) => h('div', { class: 'item' },
      h('div', { class: 'head' }, h('b', {}, c.name), h('span', { class: 'tag' }, layoutById(c.layout).name), !usable(c) ? h('span', { class: 'tag warn' }, 'not on this firmware') : null),
      h('div', { class: 'btns' },
        h('button', { class: 'btn small', onclick: act(async () => { const r = await post('/api/layers/preview', { combo: c.id }); layerSpec = { layout: c.layout, layers: structuredClone(c.layers) }; if (c.mix) { layerSpec.layers.forEach((L, k) => { L.abs = { start: r.state.seg[k].start, stop: r.state.seg[k].stop }; }); } renderB(); setPreview(); }) }, 'Edit / preview'),
        h('button', { class: 'btn small primary', disabled: !usable(c), onclick: act(async () => { const r = await post('/api/layers/apply', { combo: c.id }); toast(`Running on the tree${r.warnings.length ? ` — ${r.warnings[0]}` : ''}.`, r.warnings.length ? 'warn' : 'ok', 5000); refreshConn(); }) }, 'Run on tree'))))),
    h('h3', {}, 'Layer editor'),
    field('Active layout', select(layoutsList().map((l) => [l.id, `${l.id} ${l.name}`]), layerSpec.layout, (v) => { layerSpec.layout = v; renderB(); setPreview(); })),
    h('div', { class: 'list' }, layerSpec.layers.map(layerEditor)),
    h('div', { class: 'btns' },
      h('button', { class: 'btn', onclick: () => { layerSpec.layers.push({ effect: layerSpec.layers.length ? 'Sparkle' : 'Rainbow', palette: 'Default', sx: 128, ix: 128, opacity: 255, blend: sup.blendModes.length && layerSpec.layers.length ? 2 : 0, range: { from: 0, to: 1 } }); renderB(); setPreview(); } }, '+ Add layer'),
      h('button', { class: 'btn primary', disabled: !layerSpec.layers.length, onclick: act(async () => { const r = await post('/api/layers/apply', layerSpec); toast(`Layers are live${r.warnings.length ? ` — ${r.warnings.join(' ')}` : ''}.`, r.warnings.length ? 'warn' : 'ok', 6000); refreshConn(); }) }, 'Run on tree'),
      h('button', { class: 'btn', disabled: !layerSpec.layers.length, onclick: act(async () => { const r = await post('/api/layers/preview', layerSpec); await confirmBox('State that would be sent to WLED', h('pre', {}, JSON.stringify(r.state, null, 1)), 'Close'); }) }, 'Show JSON')),
    h('p', { class: 'small dim' }, 'To keep a layered look, save it as a preset in WLED\'s own UI once it runs (tick "include brightness" and choose the ledmap). The Native button at the top restores the segments that were there before.'),
  );
}

function render() {
  if (!isAdvanced()) which = 'A'; // the simple view only offers preset shows
  root.replaceChildren(
    h('div', { class: 'chips adv' },
      h('button', { class: `chip ${which === 'A' ? 'on' : ''}`, onclick: () => { which = 'A'; render(); setPreview(); } }, 'A · Preset show (switch layouts)'),
      h('button', { class: `chip ${which === 'B' ? 'on' : ''}`, onclick: () => { which = 'B'; render(); setPreview(); } }, 'B · Segment layers'),
      h('button', { class: 'chip', onclick: () => go('live') }, 'C · 3D effects (Play tab) →')),
    which === 'A' ? h('div', { class: 'card' }, h('h2', {}, 'Step 3 · WLED presets that use the maps'), h('p', { class: 'small dim' }, 'Build a timed show of WLED\'s own effects, each running through one of your maps. It is saved as new WLED presets plus a WLED playlist, so it keeps running with this computer off. Your existing presets are never changed.'), boxA = h('div', {})) : null,
    which === 'A' ? looksCard() : null,
    which === 'B' ? h('div', { class: 'card' }, h('h2', {}, 'Segment layers'), h('p', { class: 'small dim' }, 'Several WLED segments at once inside one layout, each with its own WLED effect.'), boxB = h('div', {})) : null,
  );
  if (which === 'A') renderA(); else renderB();
}

// ---------------- WLED versions of the 3D favourites ----------------
function looksCard() {
  const box = h('div', { class: 'card' }, h('h2', {}, 'Step 4 · Add to a playlist you already have'));
  if (!looks) { box.append(h('p', { class: 'dim small' }, 'Could not read the presets on WLED.')); return box; }
  const pls = looks.playlists.filter((p) => !String(p.n).startsWith('TM '));
  box.append(h('p', { class: 'small dim' }, 'Adds WLED versions of the 3D favourites (WLED\'s own effects running through your maps) to one of your WLED playlists. They keep running with this computer off. Your own presets are not changed, apart from "use no map", so that a map never carries over into them.'));
  if (!pls.length) { box.append(h('div', { class: 'note' }, 'There is no playlist on WLED yet. Make one in WLED, or build a show above.')); return box; }
  if (!pls.some((p) => p.id === looksPick.playlistId)) looksPick.playlistId = pls[0].id;
  if (!looksPick.keys) looksPick.keys = looks.looks.map((l) => l.key);
  const redo = () => { looksPlan = null; render(); };
  box.append(
    field('Playlist', select(pls.map((p) => [p.id, `${p.n} (${p.items} presets)`]), looksPick.playlistId, (v) => { looksPick.playlistId = +v; redo(); })),
    h('div', { class: 'list' }, looks.looks.map((l) => check(`${l.n.replace(/^TM /, '')} — like "${l.like}"${l.onController ? ' (already on WLED)' : ''}`, looksPick.keys.includes(l.key), (on) => { looksPick.keys = on ? [...looksPick.keys, l.key] : looksPick.keys.filter((k) => k !== l.key); looksPlan = null; }))),
    field('Seconds each', h('input', { type: 'number', min: 5, max: 600, value: looksPick.seconds, inputmode: 'numeric', onchange: (e) => { looksPick.seconds = Math.max(5, Math.min(600, parseInt(e.target.value, 10) || 35)); looksPlan = null; } })),
    h('div', { class: 'btns' }, h('button', { class: 'btn primary', disabled: !looksPick.keys.length, onclick: act(async () => { looksPlan = await post('/api/looks/plan', looksPick); render(); }) }, 'Show what will change')));
  if (looksPlan) {
    const p = looksPlan;
    const fresh = p.looks.filter((l) => l.status === 'new');
    box.append(h('div', {},
      p.problems.map((x) => h('div', { class: 'note bad' }, x)),
      !p.changes ? h('div', { class: 'note ok' }, `Nothing to do: all of these are already in "${p.playlistName}".`) : h('ul', { class: 'small' },
        fresh.length ? h('li', {}, `New presets: ${fresh.map((l) => `${l.id} ${l.n}`).join(', ')}`) : null,
        p.added.length ? h('li', {}, `Added to the end of "${p.playlistName}": ${p.added.map((a) => a.n.replace(/^TM /, '')).join(', ')}`) : null,
        p.noMap.length ? h('li', {}, `"Use no map" added to ${p.noMap.length} of your presets (${p.noMap.map((x) => x.id).join(', ')}); their look stays the same`) : null,
        h('li', {}, 'presets.json is backed up to this computer first, then read back and checked')),
      p.changes && !p.problems.length ? h('div', { class: 'btns' }, h('button', { class: 'btn primary', onclick: act(async () => {
        if (!(await confirmBox('Add to WLED', `Make these ${p.changes} changes to the presets on WLED? A backup is taken first.`, 'Add'))) return;
        const r = await post('/api/looks/apply', { ...looksPick, confirm: 'ADD' });
        toast(r.ok ? `Done and checked. Backup: data/${r.backup}` : 'Written, but the read-back did not match. Restore the backup from Connect > Presets safety net.', r.ok ? 'ok' : 'bad', 8000);
        looksPlan = null; looks = await get('/api/looks').catch(() => looks); meta = await get('/api/shows').catch(() => meta); render();
      }) }, 'Add to WLED')) : null));
  }
  return box;
}

export function init(el) { root = el; }

async function load() {
  await loadLayouts().catch(() => {});
  const st = await get('/api/status').catch(() => ({}));
  S.caps = st.capabilities; S.capsSource = st.capsSource;
  try { lists = await get('/api/wled/lists'); } catch (e) { lists = { effects: [{ id: 0, name: 'Solid', d1: true }, { id: 9, name: 'Rainbow', d1: true }], palettes: [{ id: 0, name: 'Default' }] }; toast(`Effect list not available: ${e.message}`, 'warn'); }
  meta = await get('/api/shows').catch(() => ({ templates: [], saved: [], devicePresets: [] }));
  layerMeta = await get('/api/layers');
  looks = await get('/api/looks').catch(() => null);
  if (!show) { show = structuredClone(meta.templates?.[0] || { name: 'Evening', steps: [] }); show.steps.forEach((s) => { s.effect = fxName(s.effect); }); show.fade = S.config.show.fade; show.fadeTenths = S.config.show.fadeTenths; show.startId = 100; }
  if (!layerSpec.layers.length) layerSpec = { layout: 'L0', layers: [{ effect: 'Rainbow', palette: 'Default', sx: 128, ix: 128, opacity: 255, range: { from: 0, to: 1 } }] };
}

export { showTab as show };
async function showTab() {
  root.replaceChildren(h('p', { class: 'dim' }, 'Loading…'));
  try { await load(); } catch (e) { root.replaceChildren(h('div', { class: 'note bad' }, e.message)); return; }
  render();
  setPreview();
}
export function hide() { saveConfig({ show: { fade: show?.fade !== false, fadeTenths: show?.fadeTenths ?? 7 } }).catch(() => {}); }
