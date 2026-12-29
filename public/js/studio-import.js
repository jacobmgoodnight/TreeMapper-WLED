import { fromRecipe, decodeRecipe } from '/shared/studio.js';
import { h, confirmBox, put, toast } from './ui.js';

// The URL fragment stays in the browser. Rebuild from built-ins and save only
// a new copy after confirmation. Never change a running scene or playlist.
export async function reviewDesign(input) {
  const design = fromRecipe(input);
  const opts = decodeRecipe(input);
  const name = h('input', { 'aria-label': 'Scene name', maxlength: 64, value: design.name + ' · Studio' });
  const accepted = await confirmBox('Save this Studio design?', h('div', {},
    h('p', {}, design.name),
    h('p', { class: 'small' }, 'Speed ' + opts.speed + '× · Size ' + opts.size + '× · Extra sparkle ' + Math.round(100 * opts.sparkle) + '%'),
    h('label', {}, 'Scene name', name),
    h('p', { class: 'small dim' }, 'Save a new copy in Play. Your lights, playlist and existing scenes stay as they are.')), 'Save a copy');
  if (!accepted) return null;
  const scene = { ...design, name: name.value.trim().slice(0, 64) || design.name + ' · Studio', id: 'studio-' + crypto.randomUUID() };
  await put('/api/scenes', { scene });
  toast('Saved ' + scene.name + ' in Play.', 'ok');
  return scene;
}
