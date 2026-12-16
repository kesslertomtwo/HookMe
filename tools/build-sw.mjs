// Writes sw.js: the app shell file list and a content hash, so every deploy installs as one consistent version.
// Run after changing any shipped file: node tools/build-sw.mjs   (tests/sw.test.mjs fails if you forget)
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const walk = d => readdirSync(join(root, d)).flatMap(f => { const p = join(d, f); return statSync(join(root, p)).isDirectory() ? walk(p) : [p]; });
export function shellFiles() {
  return ['index.html', 'manifest.webmanifest', ...walk('app'), ...walk('engine')]
    .filter(f => !/\.(txt|md)$/.test(f)).map(f => f.replaceAll('\\', '/')).sort();
}
export function shellHash(files = shellFiles()) {
  const h = createHash('sha256');
  for (const f of files) { h.update(f); h.update(readFileSync(join(root, f))); }
  return h.digest('hex').slice(0, 12);
}
export function render(files = shellFiles()) {
  const tpl = readFileSync(join(root, 'tools/sw.template.js'), 'utf8');
  return tpl.replace('__VERSION__', shellHash(files)).replace('__FILES__', JSON.stringify(['./', ...files], null, 2));
}
if (process.argv[1] && import.meta.url.endsWith(relative(root, process.argv[1]).replaceAll('\\', '/'))) {
  writeFileSync(join(root, 'sw.js'), render());
  console.log('sw.js written, version', shellHash());
}
