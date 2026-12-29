// Explicit release command. GitHub Pages serves only the separate demo repo.
// Start from a clean clone and stage the allowlist by name, never this checkout.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build, files } from './build-studio.js';

const remote = 'https://github.com/jacobmgoodnight/treemapper-studio.git';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'treemapper-pages-'));
const web = path.join(tmp, 'export');
const repo = path.join(tmp, 'public');
const git = (...args) => execFileSync('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', ...args],
  { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
try {
  const version = build(web);
  const release = [...files, 'sw.js', '.nojekyll'];
  fs.writeFileSync(path.join(web, '.nojekyll'), '');
  git('clone', '--depth=1', remote, repo);
  const run = (...args) => git('-C', repo, ...args);
  if (run('branch', '--show-current') !== 'main') throw new Error('Expected main');
  const tracked = run('ls-files').split('\n').filter(Boolean);
  if (tracked.some(name => !release.includes(name))) throw new Error('Review unexpected files in the public repo before deploying.');
  for (const file of release) {
    const dest = path.join(repo, file);
    if (fs.existsSync(dest) && !fs.lstatSync(dest).isFile()) throw new Error('Unexpected destination: ' + file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(web, file), dest);
  }
  run('add', '--', ...release);
  if (run('status', '--porcelain')) {
    run('commit', '-m', 'Publish TreeMapper Studio ' + version);
    run('push', 'origin', 'HEAD:main');
  }
  console.log('Studio release', version, run('rev-parse', 'HEAD'));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
