// Standalone, dependency-free Pages export. Only explicit simulation assets may ship.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../', import.meta.url));
export const files = [
  'index.html', 'studio.js', 'studio.css', 'tree.js', 'tree.svg', 'icon-192.png', 'icon-512.png', 'app.webmanifest',
  ...['studio','compositor','effects','util','palette','layouts','font','interactive','picture'].map(name => 'shared/' + name + '.js'),
];
export function build(out = path.join(root, 'dist/studio')) {
  const hash = createHash('sha256');
  fs.mkdirSync(out, { recursive: true });
  const allowed = new Set([...files, 'sw.js', 'shared']);
  for (const rel of fs.readdirSync(out, { recursive: true })) {
    if (!allowed.has(rel.split(path.sep).join('/')) || fs.lstatSync(path.join(out, rel)).isSymbolicLink()) {
      throw new Error('Unexpected file in Studio output. Choose an empty directory.');
    }
  }
  fs.mkdirSync(path.join(out, 'shared'), { recursive: true });
  for (const file of files) {
    const src = path.join(root, file.startsWith('shared/') ? '' : 'public/studio', file);
    if (!fs.lstatSync(src).isFile()) throw new Error('Expected a regular file: ' + file);
    const data = fs.readFileSync(src);
    fs.writeFileSync(path.join(out, file), data);
    hash.update(file).update(data);
  }
  const worker = fs.readFileSync(path.join(root, 'scripts/studio-worker.js'), 'utf8');
  const version = hash.update(worker).digest('hex').slice(0, 16);
  fs.writeFileSync(path.join(out, 'sw.js'),
    'const version = ' + JSON.stringify(version) + ', assets = ' + JSON.stringify(files) + ';\n' + worker);
  return version;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log('Studio build', build(), 'in dist/studio');
