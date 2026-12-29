import { h } from './ui.js';

let worker;
let token = 0;
let last = -Infinity;

export function coveragePanel() {
  const panel = h('div', { class: 'scan-coverage', hidden: true });
  const canvas = h('canvas', { width: 244, height: 310, 'aria-label': 'Provisional map by LED quality' });
  const text = h('div', { class: 'small' });
  const rotate = h('input', { type: 'range', min: -180, max: 180, value: 0, 'aria-label': 'Rotate coverage preview' });
  panel.append(canvas, text);
  panel.showData = (pixels, n, count) => {
    const multi = pixels?.filter((p) => p.status === 'tri').length || 0;
    const weak = pixels?.filter((p) => p.status !== 'tri' && p.glowViews).length || 0;
    canvas.hidden = !pixels;
    text.replaceChildren(h('b', {}, pixels ? '3D coverage estimate' : 'Scan coverage'),
      h('div', {}, count + ' / ' + n + ' detected'),
      pixels ? [
        h('div', { style: 'color:var(--accent)' }, multi + ' placed in 3D'),
        h('div', { style: 'color:var(--warn)' }, (n - multi - weak) + ' need depth'),
        h('div', { style: 'color:var(--bad)' }, weak + ' with conflicting heights'),
        rotate, h('div', { class: 'dim' }, 'Rotate to inspect. Final positions may change.'),
      ] : h('div', { class: 'dim' }, 'Scan a second angle to estimate depth.'));
    if (!pixels) return;
    const radius = Math.max(0.001, ...pixels.map((p) => p.radius));
    rotate.oninput = () => {
      const g = canvas.getContext('2d');
      g.clearRect(0, 0, canvas.width, canvas.height);
      const a = Number(rotate.value) * Math.PI / 180;
      const c = Math.cos(a); const s = Math.sin(a);
      const depth = (p) => p.x * s + p.z * c;
      for (const p of [...pixels].sort((p, q) => depth(p) - depth(q))) {
        g.globalAlpha = depth(p) < 0 ? 0.45 : 1;
        g.fillStyle = p.status === 'tri' ? '#3ddc84' : p.glowViews ? '#ff5a52' : '#ffb020';
        g.beginPath();
        g.arc(122 + (p.x * c - p.z * s) / radius * 110, 296 - p.height * 282, p.status === 'tri' ? 3 : 5, 0, Math.PI * 2);
        g.fill();
      }
    };
    rotate.oninput();
  };
  return panel;
}

export function updateCoverage(panel, slots, cfg, running) {
  if (!panel || (running && performance.now() - last < 1800)) return;
  last = performance.now();
  const id = ++token;
  const minConf = cfg.scan.minConfidence;
  const good = (p) => !p.skipped && p.conf >= minConf;
  const count = new Set(slots.flatMap((s) => s?.points.filter(good).map((p) => p.i) || [])).size;
  panel.hidden = !count;
  if (!count) return;
  const scans = slots.filter((s) => s?.points.filter(good).length >= 6);
  const draw = (pixels) => { if (id === token) panel.showData(pixels, cfg.pixelCount, count); };
  if (scans.length < 2 || !window.Worker) return draw(null);
  if (!worker) worker = new Worker(new URL('./coverage-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => { if (data.id === id) draw(data.pixels); };
  worker.onerror = () => { worker.terminate(); worker = null; draw(null); };
  worker.postMessage({ scans, id, opts: { n: cfg.pixelCount, minConf, heightM: cfg.treeHeightM, iterations: 6 } });
}
