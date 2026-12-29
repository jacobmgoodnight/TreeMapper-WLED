// Ground truth for the simulator: a string of pixels wound around a cone-shaped tree,
// and a pinhole camera that looks at it (mild perspective, occlusion, glow-through).
import { mulberry32, gauss, smoothstep, DEG } from '../../shared/util.js';

/** Pixel positions with the tree 1 unit tall: [{x, y, z}], y up. */
export function makeTree(n, seed = 7) {
  const rnd = mulberry32(seed);
  const turns = Math.max(3, Math.sqrt(n) / 1.6);
  const pixels = [];
  for (let i = 0; i < n; i++) {
    const s = n > 1 ? i / (n - 1) : 0;
    const h = 0.03 + 0.92 * (1 - Math.sqrt(1 - s * 0.97)); // constant spacing along the cone
    const r = (0.31 * (1 - h) + 0.02) * (1 + 0.12 * gauss(rnd));
    const ang = h * turns * 2 * Math.PI + 0.08 * gauss(rnd);
    pixels.push({ x: r * Math.sin(ang), y: h + 0.012 * gauss(rnd), z: r * Math.cos(ang) });
  }
  return { n, pixels, seed };
}

function hash01(a, b, seed) {
  let h = (Math.imul(a + 1, 374761393) ^ Math.imul(b + 7, 668265263) ^ Math.imul(seed + 3, 2147483647)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * What the camera sees when the tree has been turned by viewAngleDeg (same convention as recon.js).
 * colors: Uint8Array n*3 of physical pixel colours. Returns [{u, v, r, g, b, vis}] with u,v in 0..1.
 */
export function projectTree(tree, colors, viewAngleDeg, { aspect = 0.75, occlusion = 0.06, ghosts = 0.03 } = {}) {
  const c = Math.cos(viewAngleDeg * DEG);
  const s = Math.sin(viewAngleDeg * DEG);
  const viewKey = Math.round(viewAngleDeg * 10);
  const D = 3.0; // camera distance in tree heights
  const span = 1.25; // image height in tree heights at the trunk
  const du = (hash01(viewKey, 1, tree.seed) - 0.5) * 0.03;
  const dv = (hash01(viewKey, 2, tree.seed) - 0.5) * 0.016;
  const out = [];
  for (let i = 0; i < tree.n; i++) {
    const r8 = colors[i * 3]; const g8 = colors[i * 3 + 1]; const b8 = colors[i * 3 + 2];
    if (!r8 && !g8 && !b8) continue;
    const p = tree.pixels[i];
    const u = p.x * c + p.z * s;
    const d = -p.x * s + p.z * c;
    const persp = D / (D - d);
    const rad = Math.hypot(p.x, p.z) || 1e-6;
    let vis = 0.1 + 0.9 * smoothstep(-0.3, 0.3, d / rad);
    if (hash01(i, viewKey, tree.seed) < occlusion) vis *= 0.04; // behind a branch or an ornament
    const iu = 0.5 + du + (u * persp) / (span * aspect);
    const iv = 0.5 + dv - ((p.y - 0.5) * persp) / span;
    out.push({ i, u: iu, v: iv, r: r8, g: g8, b: b8, vis });
    if (hash01(i, viewKey + 5000, tree.seed) < ghosts) {
      // a reflection in a bauble: dimmer copy somewhere nearby
      const gx = (hash01(i, viewKey + 6000, tree.seed) - 0.5) * 0.25;
      const gy = (hash01(i, viewKey + 7000, tree.seed) - 0.5) * 0.2;
      out.push({ i, u: iu + gx, v: iv + gy, r: r8, g: g8, b: b8, vis: vis * 0.3, ghost: true });
    }
  }
  return out;
}
