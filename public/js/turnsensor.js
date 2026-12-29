// Browser side of the turn meter: feeds the phone's orientation sensor into a YawTracker.
// start() must run inside a tap on iPhone (permission prompt).
import { yawFromEuler, YawTracker } from '/shared/turnmeter.js';

export const sensor = { available: null, denied: false, listening: false, tracker: new YawTracker(), rate: null, lastAt: 0, listeners: new Set() };

function onOrientation(e) {
  const yaw = yawFromEuler(e.alpha, e.beta, e.gamma);
  if (yaw === null) return;
  sensor.available = true;
  sensor.lastAt = performance.now();
  sensor.tracker.update(yaw, sensor.rate);
  for (const fn of sensor.listeners) { try { fn(sensor.tracker.value); } catch { /* a view went away */ } }
}
function onMotion(e) {
  const r = e.rotationRate;
  if (r && r.alpha != null) sensor.rate = Math.hypot(r.alpha || 0, r.beta || 0, r.gamma || 0);
}

/** Ask for permission (iPhone) and start listening. Resolves true when readings arrive. */
export async function startSensor() {
  if (sensor.listening) return sensor.available !== false;
  if (typeof DeviceOrientationEvent === 'undefined') { sensor.available = false; return false; }
  try {
    if (typeof DeviceOrientationEvent.requestPermission === 'function' && (await DeviceOrientationEvent.requestPermission()) !== 'granted') { sensor.available = false; sensor.denied = true; return false; }
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') await DeviceMotionEvent.requestPermission().catch(() => {});
  } catch { sensor.available = false; sensor.denied = true; return false; }
  window.addEventListener('deviceorientation', onOrientation);
  window.addEventListener('devicemotion', onMotion);
  sensor.listening = true;
  for (let k = 0; k < 20 && !sensor.available; k++) await new Promise((r) => setTimeout(r, 100));
  if (!sensor.available) sensor.available = false;
  return !!sensor.available;
}

export const onTurn = (fn) => { sensor.listeners.add(fn); return () => sensor.listeners.delete(fn); };
export const zeroTurn = () => sensor.tracker.zero();
export const turnValue = () => sensor.tracker.value;
