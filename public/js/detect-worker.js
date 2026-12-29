// Runs blob detection off the main thread so the camera preview stays smooth.
import { detectBlob } from '/shared/detect.js';

self.onmessage = (e) => {
  const { id, dark, lit, w, h } = e.data;
  try {
    const r = detectBlob(dark ? new Uint8ClampedArray(dark) : null, new Uint8ClampedArray(lit), w, h);
    self.postMessage({ id, result: r });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
