// Setup: WLED address, pixel count, views, tree height, connection test, simulator, capability test.
import { h, get, post, toast, act, modal, confirmBox, select, field, check, sleep } from './ui.js';
import { S, saveConfig, refreshConn, loadPixels, go, on } from './app.js';

let root;
let capsBox;
let presetsBox;

/** Is presets.json on the controller healthy, and does it still match the first backup we took? */
async function refreshPresets() {
  const p = await get('/api/presets/health');
  const c = p.compare;
  const restoreBtn = (file, label, cls) => h('button', { class: `btn ${cls}`, onclick: act(async () => {
    const ok = await confirmBox('Restore presets.json', h('div', {},
      h('p', {}, `Replace presets.json on the controller with the backup ${file}?`),
      h('p', { class: 'small dim' }, 'The file is uploaded as a whole (like WLED\'s own "Restore presets"), read back and compared byte for byte. The file that is on the controller now is saved to data/backups first. A running playlist is paused during the upload and loaded again afterwards.')), 'Restore', 'danger');
    if (!ok) return;
    const r = await post('/api/presets/restore', { file, confirm: 'RESTORE' });
    toast(`presets.json restored and verified (${r.bytes} bytes). Reload WLED's own page to see it.`, 'ok', 7000);
    await refreshPresets();
  }) }, label);
  presetsBox.replaceChildren(
    !p.exists ? h('p', { class: 'dim' }, 'The controller has no presets.json.') : null,
    p.exists && !p.valid ? h('div', { class: 'note bad' }, h('b', {}, 'presets.json on the controller is not valid JSON.'), ' Presets inside the damaged part will not load, and saving a preset in WLED now could make it worse. Restore the backup below.') : null,
    p.exists && p.valid ? h('p', { class: 'small' }, `presets.json on the controller is valid: ${p.presets} presets, ${p.bytes} bytes.`) : null,
    c && !c.identical ? h('div', { class: `note ${c.controllerValid ? 'warn' : 'bad'}` }, `Compared with the backup ${c.file}: ${c.differingBytes} byte${c.differingBytes === 1 ? '' : 's'} differ`, c.affected.length ? `, inside preset${c.affected.length > 1 ? 's' : ''} ${c.affected.map((a) => `${a.id} "${a.name}"`).join(', ')}.` : '.', c.controllerValid ? ' (That is expected if you changed presets since.)' : '') : null,
    c && c.identical ? h('p', { class: 'small dim' }, `Identical to the backup ${c.file}.`) : null,
    c && !c.identical ? h('div', { class: 'btns' }, restoreBtn(c.file, 'Restore this backup to the controller', c.controllerValid ? '' : 'primary')) : null,
    p.backups.length ? h('details', {}, h('summary', {}, `${p.backups.length} backup${p.backups.length > 1 ? 's' : ''} in data/backups`), h('div', { class: 'list' }, p.backups.map((b) => h('div', { class: 'item' }, h('div', { class: 'head' }, h('b', { class: 'small' }, b.file), h('span', { class: `tag ${b.valid ? 'ok' : 'bad'}` }, b.valid ? `${b.presets} presets` : 'not valid JSON')), b.valid ? h('div', { class: 'btns' }, restoreBtn(b.file, 'Restore', 'small')) : null)))) : h('p', { class: 'small dim' }, 'No backups yet. One is taken automatically before anything writes presets.json.'));
}

const yn = (v) => (v === true ? 'yes' : v === false ? 'no' : '—');

function renderCaps(data) {
  const R = data.results;
  if (!R) return h('p', { class: 'dim' }, data.other ? `Not run yet for this controller. (Stored results are for ${data.other.source === 'simulator' ? 'the simulator' : data.other.host} and are not used here.)` : 'Not run yet.');
  const st = R.strategies || {};
  const A = st.A_presetSwitching || {}; const B = st.B_segmentLayering || {}; const C = st.C_realtime || {};
  const tag = (ok, text) => h('span', { class: `tag ${ok === true ? 'ok' : ok === false ? 'bad' : 'warn'}` }, text);
  const bLabel = { blend: 'opacity + blend modes', interleave: 'interleave only', cover: 'top covers bottom', none: 'not available', unknown: 'not tested' }[B.level || 'unknown'];
  const vis = R.visual || {};
  const visRow = (kind, def) => h('div', { class: 'item' },
    h('div', { class: 'head' }, h('b', {}, def.title), vis[kind] ? tag(def.expect ? vis[kind].answer === def.expect : true, vis[kind].answer) : tag(null, 'not confirmed')),
    h('div', { class: 'btns' }, h('button', { class: 'btn small', onclick: act(() => runVisual(kind, def)) }, vis[kind] ? 'Check again' : 'Flash test pattern')));
  return h('div', {},
    h('p', { class: 'small dim' }, `Last run ${new Date(R.at).toLocaleString()} on ${R.source === 'simulator' ? 'the SIMULATOR (a model, not your controller)' : R.host}${R.active ? '' : ' — read-only part only'}.`),
    R.source === 'simulator' ? h('div', { class: 'note warn' }, 'These results describe the built-in simulator. Enter your tree controller above and run the test again to measure the real thing.') : null,
    h('table', {},
      h('tr', {}, h('td', {}, 'Firmware'), h('td', {}, `${R.passive?.ver ?? '?'} · ${R.passive?.ledCount ?? '?'} LEDs · ${R.passive?.matrix ? `2D ${R.passive.matrix.w}×${R.passive.matrix.h}` : '1D strip'}`)),
      h('tr', {}, h('td', {}, 'A · Preset switching'), h('td', {}, tag(A.viable ?? null, A.viable ? `works, ~${A.switchMs} ms per switch` : A.viable === false ? 'ledmap switch not confirmed' : 'not tested'))),
      h('tr', {}, h('td', {}, 'B · Segment layering'), h('td', {}, tag(B.level === 'blend' ? true : B.level === 'unknown' ? null : B.level !== 'none' && B.level !== 'cover', bLabel), B.blendModes?.length ? h('div', { class: 'small dim' }, `modes verified: ${B.blendModes.join(', ')}`) : null)),
      h('tr', {}, h('td', {}, 'C · Realtime engine'), h('td', {}, tag(C.viable ?? null, C.viable ? `${String(C.protocol).toUpperCase()}${C.maxConfirmedFps ? `, ${C.maxConfirmedFps} fps confirmed` : ''}` : C.viable === false ? 'not accepted' : 'not tested'), C.viable ? h('div', { class: 'small dim' }, `hand-back ${C.safeHandoff ? 'verified' : 'NOT verified'} · returns ${R.realtime?.ddp?.returnAfterStopMs ?? '?'} ms after a dropped stream`) : null)),
      h('tr', {}, h('td', {}, 'WLED-native 2D layouts'), h('td', {}, tag(st.native2D?.matrixConfigured ? true : null, st.native2D?.matrixConfigured ? 'matrix configured' : 'needs 2D matrix (opt-in, Layouts tab)')))),
    R.errors?.length ? h('div', { class: 'note bad' }, R.errors.join(' · ')) : null,
    R.leftoverFiles?.length ? h('div', { class: 'note bad' }, `Test files left on the controller: ${R.leftoverFiles.join(', ')}`) : null,
    R.active ? h('div', {}, h('h3', {}, 'Confirm by eye'), h('p', { class: 'small dim' }, 'Each check flashes a simple known pattern on the tree, asks what you see, then restores the previous state.'),
      h('div', { class: 'list' }, Object.entries(data.visualTests).map(([k, def]) => visRow(k, def)))) : null,
    h('p', { class: 'small dim' }, 'Full report in the local data folder under docs/wled-capabilities.md'));
}

async function runVisual(kind, def) {
  toast('Watch the tree…', '', 2500);
  const r = await post('/api/caps/visual/start', { kind });
  if (r.auto !== null && r.auto !== undefined) { toast(`Simulator answered automatically: ${r.auto}`, 'ok'); return refreshCaps(); }
  const answer = await modal(def.title, def.question, def.options.map(([v, label]) => [label, v, '']));
  await post('/api/caps/visual/answer', { kind, answer });
  await refreshCaps();
}

async function refreshCaps() {
  const data = await get('/api/caps');
  capsBox.replaceChildren(renderCaps(data));
  return data;
}

async function runCaps(active, probeSlots) {
  if (active && !S.simActive) {
    const ok = await confirmBox('Run capability test', h('div', {},
      h('p', {}, 'For about a minute the tree shows red/blue/green test patterns. The test:'),
      h('ul', {}, h('li', {}, 'uploads two temporary ledmap files to free slots and deletes them again'), h('li', {}, 'streams test frames over DDP and UDP'), h('li', {}, 'restores the state the tree was in')),
      h('p', { class: 'dim small' }, 'Nothing existing is overwritten and presets.json is not written at all.')), 'Run test');
    if (!ok) return;
  }
  await post('/api/caps/run', { active, probeSlots });
  const log = h('pre', {}, 'Starting…');
  capsBox.replaceChildren(h('p', {}, 'Running…'), log);
  for (;;) {
    await sleep(700);
    const d = await get('/api/caps');
    log.textContent = d.run.log.join('\n') || 'Starting…';
    log.scrollTop = log.scrollHeight;
    if (!d.run.running) {
      if (d.run.error) toast(`Capability test failed: ${d.run.error}`, 'bad', 8000);
      else toast('Capability test finished.', 'ok');
      capsBox.replaceChildren(renderCaps(d));
      break;
    }
  }
}

function render() {
  const c = S.config;
  const host = h('input', { type: 'text', value: c.wled.host, placeholder: 'e.g. 192.168.1.50 or wled-tree.local', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false', disabled: S.simActive });
  const count = h('input', { type: 'number', min: 1, max: 4096, value: c.pixelCount, inputmode: 'numeric' });
  const height = h('input', { type: 'number', min: 0.2, max: 12, step: 0.05, value: c.treeHeightM, inputmode: 'decimal' });
  const result = h('div', {});
  const found = h('div', { class: 'list' });
  const probe = check('Also probe how many ledmap slots work (writes and deletes up to 17 tiny files)', S.simActive, () => {});

  const save = async () => {
    await saveConfig({ wled: { host: host.value.trim() }, pixelCount: Math.max(1, parseInt(count.value, 10) || 300), treeHeightM: Math.max(0.2, parseFloat(height.value) || 1.8) });
    await loadPixels();
  };
  const test = act(async () => {
    await save();
    await refreshConn();
    const t = await post('/api/wled/test');
    let mismatch = !t.matrix && t.leds !== S.config.pixelCount;
    if (mismatch && S.pixels?.meta?.assumed) { count.value = t.leds; await save(); mismatch = false; } // nothing scanned yet: just use WLED's count
    result.replaceChildren(h('div', { class: `note ${mismatch ? 'warn' : 'ok'}` },
      `Connected to "${t.name}" (WLED ${t.ver}) in ${t.ms} ms. It reports ${t.leds} LEDs${t.matrix ? `, 2D matrix ${t.matrix.w}×${t.matrix.h}` : ''}.`,
      mismatch ? h('div', {}, `The app is set to ${S.config.pixelCount} pixels. `, h('button', { class: 'btn small', onclick: act(async () => { count.value = t.leds; await save(); toast(`Pixel count set to ${t.leds}.`, 'ok'); test(); }) }, `Use ${t.leds}`)) : null));
  });

  root.replaceChildren(
    h('div', { class: 'card' },
      h('h2', {}, 'Connect to WLED'),
      h('details', {}, h('summary', {}, 'TreeMapper Studio'),
        h('p', { class: 'small' }, 'Design on a simulated tree, then save a copy in Play. On this device the local address is ',
          h('code', {}, location.origin), '. On a phone use the HTTPS address printed by the computer.'),
        h('a', { class: 'btn small', href: '/studio/', target: '_blank', rel: 'noopener' }, 'Open Studio')),
      S.forceSim ? h('div', { class: 'note warn' }, 'Started with --sim: everything talks to the built-in WLED simulator and a simulated camera. No hardware is touched.') : null,
      field('WLED address (hostname or IP)', host),
      h('div', { class: 'btns' },
        h('button', { class: 'btn primary', onclick: test }, 'Test connection'),
        h('button', { class: 'btn', disabled: S.simActive, onclick: act(async () => {
          found.replaceChildren(h('p', { class: 'dim' }, 'Looking for WLED controllers on your network…'));
          const r = await get('/api/discover');
          found.replaceChildren(r.found.length ? r.found.map((d) => h('button', { class: 'btn block', onclick: () => { host.value = d.ip; test(); } }, `${d.name} — ${d.ip}`)) : h('p', { class: 'dim' }, 'None answered. Type the address instead.'));
        }) }, 'Find on network')),
      found, result,
      field('Number of LEDs', count),
      field('Tree height in metres (lowest to highest LED; a guess is fine)', height),
      h('div', { class: 'row adv' }, h('label', {}, 'Camera views'), h('div', { class: 'ctl' }, select([[2, '2 (90° apart, leaves a blind quarter)'], [3, '3 at 120°'], [4, '4 at 90° (recommended)'], [6, '6 at 60°']], c.views, (v) => saveConfig({ views: +v })))),
      h('div', { class: 'row adv' }, h('label', {}, 'Between views the side facing the camera moves to…'), h('div', { class: 'ctl' }, select([['right', 'the camera\'s right'], ['left', 'the camera\'s left']], c.rotation === 'left' ? 'left' : 'right', (v) => saveConfig({ rotation: v })))),
      h('p', { class: 'small dim adv' }, 'Turn the tree (or walk around it) the same way every time. If you get it backwards the app notices from which pixels each view could see, and there is a Mirror button on the Map tab.'),
      h('div', { class: 'btns' }, h('button', { class: 'btn', onclick: act(save, { okMsg: 'Saved.' }) }, 'Save'), h('button', { class: 'btn primary', onclick: () => go('scan') }, 'Go to scan →'))),

    h('div', { class: 'card adv' },
      h('h2', {}, 'What can this controller do?'),
      h('p', { class: 'small dim' }, 'TreeMapper does not assume: it tests ledmap switching, overlapping segments and realtime streaming on your controller and enables features accordingly.'),
      h('div', { class: 'btns' },
        h('button', { class: 'btn primary', onclick: act(() => runCaps(true, probe.input.checked)) }, 'Run capability test'),
        h('button', { class: 'btn', onclick: act(() => runCaps(false, false)) }, 'Read-only check')),
      probe,
      capsBox = h('div', {}, h('p', { class: 'dim' }, 'Loading…'))),

    h('div', { class: 'card adv' }, h('h2', {}, 'Presets safety net'), presetsBox = h('div', {}, h('p', { class: 'dim' }, 'Checking presets.json on the controller…'))),

    h('div', { class: 'card adv' },
      h('h2', {}, 'Without hardware'),
      check('Use the built-in WLED simulator', S.simActive, async (v) => { await saveConfig({ sim: { wled: v, camera: v ? true : S.config.sim.camera } }); await refreshConn(); await loadPixels(); render(); refreshCaps(); }),
      check('Use a simulated camera on the Scan tab', S.forceSim || c.sim.camera, (v) => saveConfig({ sim: { camera: v } })),
      check('Simulator has a 2D matrix configured (to try native 2D layouts)', c.sim.matrix, async (v) => { await saveConfig({ sim: { matrix: v } }); refreshConn(); }),
      h('div', { class: 'row' }, h('label', {}, 'Simulated firmware'), h('div', { class: 'ctl' }, select([['16', 'WLED 16 (segment blend modes)'], ['15', 'WLED 0.15 model (top segment covers)']], c.sim.profile, async (v) => { await saveConfig({ sim: { profile: v } }); refreshConn(); })))),

    h('div', { class: 'card' },
      h('h2', {}, 'Using your phone'),
      h('p', { class: 'small' }, 'This page must be opened over https for the camera to work. The certificate is self-signed; accept the warning once, or install it: ', h('a', { href: '/treemapper-cert.crt', style: 'color:var(--info)' }, 'download certificate'), '.'),
      h('p', { class: 'small' }, 'Evening remote control: ', h('a', { href: '/remote.html', style: 'color:var(--info)' }, '/remote.html'))),
  );
  const about = h('div', { class: 'card' }, h('h2', {}, 'About TreeMapper'));
  root.append(about);
  const refreshVersion = async () => {
    const { version, desktop } = await get('/api/version');
    const states = {
      disabled: 'Automatic updates are disabled.',
      offline: 'Unable to check for updates. The installed version will keep working.',
      current: 'Up to date at the last check.',
      ready: 'Version ' + desktop?.next + ' is ready. It will install the next time you close and reopen TreeMapper.',
      checking: 'Checking GitHub for a newer release…',
    };
    about.replaceChildren(h('h2', {}, 'TreeMapper ' + version),
      h('p', { class: 'small' }, desktop ? states[desktop.updates] : 'Running from source. Updates are manual.'),
      h('a', { href: 'https://github.com/jacobmgoodnight/TreeMapper-WLED/releases/latest', target: '_blank', rel: 'noopener' }, 'Release notes and Windows installer'));
    if (desktop?.updates === 'checking' && about.isConnected) setTimeout(() => refreshVersion().catch(() => {}), 5000);
  };
  refreshVersion().catch(() => about.remove());
  refreshCaps().catch(() => {});
  refreshPresets().catch((e) => presetsBox.replaceChildren(h('p', { class: 'dim small' }, e.message)));
}

export function init(el) {
  root = el;
  render();
  on('config', () => { /* values are read on demand */ });
}
export function show() {}
