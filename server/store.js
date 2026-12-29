// Persistence in ./data: config, raw scans, pixels, layouts, scenes, backups.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let dataDir = process.env.TREEMAPPER_DATA || path.join(ROOT, 'data');

let docs;
let cfgCache = null;
export function setDataDir(dir) { dataDir = dir; cfgCache = null; }
/** Where data/docs/wled-capabilities.md goes; null disables writing (tests). */
export function setDocsDir(dir) { docs = dir; }
export function docsDir() { return docs === undefined ? dataPath('docs') : docs; }
export function dataPath(...rel) { return path.join(dataDir, ...rel); }

function ensureDir(file) { fs.mkdirSync(path.dirname(file), { recursive: true }); }

export function exists(rel) { return fs.existsSync(dataPath(rel)); }

export function readJson(rel, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(dataPath(rel), 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeText(rel, text) {
  const file = dataPath(rel);
  ensureDir(file);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
  return file;
}

export function writeJson(rel, obj, pretty = true) {
  return writeText(rel, pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));
}

export function readText(rel, fallback = null) {
  try { return fs.readFileSync(dataPath(rel), 'utf8'); } catch { return fallback; }
}

export function remove(rel) {
  try { fs.rmSync(dataPath(rel), { force: true }); } catch { /* ignore */ }
}

export function list(relDir) {
  try { return fs.readdirSync(dataPath(relDir)); } catch { return []; }
}

/** Name part that says which controller a backup came from: "simulator" or the address. */
export function deviceTag(host, simulated = false) {
  return simulated ? 'simulator' : String(host || 'unknown').replace(/^https?:\/\//, '').replace(/[^\w.-]/g, '_');
}

/**
 * Save a timestamped copy of something read from the controller before we change it.
 * File name: <time>__<device>__<name>, so a backup can never be offered to another controller.
 */
export function backup(name, content, device = 'unknown') {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const rel = path.join('backups', `${ts}__${deviceTag(device)}__${name.replace(/[^\w.-]/g, '_')}`);
  writeText(rel, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return rel.replace(/\\/g, '/');
}

export const DEFAULT_CONFIG = {
  wled: { host: '', ddpPort: 4048, udpPort: 21324, timeoutMs: 4000 },
  // cameraLagMs / autoExposure: make the simulated camera behave like a phone that delivers its picture
  // late and keeps re-adjusting its exposure (an iPhone in a web page), for testing
  sim: { wled: false, camera: false, profile: '16', seed: 7, matrix: false, turnError: 0, cameraLagMs: 0, autoExposure: false },
  pixelCount: 300,
  views: 4,
  rotation: 'right', // between views the side facing the camera moves to the camera's right | left
  treeHeightM: 1.8,
  scan: {
    settleMs: 60, // one at a time: minimum wait after lighting an LED (the camera's delay is learned on top)
    retrySettleMs: 320,
    minConfidence: 0.35,
    threshold: 30, // one at a time: how much brighter (0..255) the lit LED's spot must get
    roi: null, // one at a time: detection area {x, y, w, h} in 0..1 of the picture, null = everywhere
    method: 'auto', // auto | ddp | json
    capture: 'live', // live (in the page) | video (the page records a light sequence, decoded on the computer)
    mode: 'thorough', // thorough (every LED on its own, the WLED-Mapper method) | fast (coded pass + follow-up)
    refineAngles: true,
    viewChange: 'tree', // between views: 'tree' = the tree is turned, 'camera' = the tripod is carried around it
    darkEvery: 30,
    procWidth: 480,
    countdownS: 5,
  },
  layouts: {
    baseSlot: 1,
    gridW: 32,
    gridH: 64,
    cylW: 32,
    cylH: 64,
    viewerAngle: 0,
    seamAngle: null, // null = directly behind the viewer
    backMode: 'hide', // hide | mirror
    spiralTurns: 0, // 0 = auto
    includeDims: false,
  },
  engine: {
    fps: 30,
    protocol: 'auto', // auto | ddp | udp
    brightness: 0.7,
    brightnessCap: 0.85,
    maxCurrentmA: 4000,
    mAPerPixel: 55,
    gamma: 2.2,
    returnPreset: 0, // 0 = restore whatever was running
    sleepMinutes: 0,
    viewerAngle: 0,
  },
  show: { fade: true, fadeTenths: 7 },
  // advanced: show every option (Simple shows the essentials); checked/played/guideHidden drive the step guide
  ui: { night: false, advanced: false, checked: false, played: false, guideHidden: false },
};

function merge(base, over) {
  if (over === null || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over;
  const out = { ...(base && typeof base === 'object' ? base : {}) };
  for (const [k, v] of Object.entries(over)) out[k] = merge(out[k], v);
  return out;
}

/** Current settings (cached; treat the returned object as read-only and use patchConfig to change it). */
export function loadConfig() {
  if (!cfgCache) cfgCache = merge(structuredClone(DEFAULT_CONFIG), readJson('config.json', {}));
  return cfgCache;
}

export function saveConfig(cfg) {
  writeJson('config.json', cfg);
  cfgCache = cfg;
  return cfg;
}

export function patchConfig(patch) {
  // One "front of the tree": the realtime effects (engine) and the WLED maps (layouts) always share it.
  const front = patch?.engine?.viewerAngle ?? patch?.layouts?.viewerAngle;
  if (Number.isFinite(front)) {
    const deg = ((Math.round(front) % 360) + 360) % 360;
    patch = { ...patch, engine: { ...(patch.engine || {}), viewerAngle: deg }, layouts: { ...(patch.layouts || {}), viewerAngle: deg } };
  }
  const next = merge(structuredClone(loadConfig()), patch);
  return saveConfig(next);
}

export { merge };
