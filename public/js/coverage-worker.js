// Keep provisional reconstruction off the camera thread. No stored maps or manual edits here.
import { reconstruct } from '/shared/recon.js';
import { chooseStartAngles } from '/shared/turnmeter.js';

self.onmessage = ({ data: { scans, opts, id } }) => {
  try {
    const { start } = chooseStartAngles(scans, opts.minConf);
    const { pixels } = reconstruct(scans.map((s, k) => ({ ...s, angleDeg: start[k] })), opts);
    self.postMessage({ id, pixels });
  } catch {
    self.postMessage({ id, pixels: null }); // too little geometry while the next angle is starting
  }
};
