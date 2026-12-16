// The service worker must list exactly the shipped files and carry their current hash; otherwise phones keep an old app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { render, shellFiles } from '../tools/build-sw.mjs';

test('sw.js is up to date with the shipped files (run: node tools/build-sw.mjs)', () => {
  assert.equal(readFileSync(new URL('../sw.js', import.meta.url), 'utf8'), render());
});
test('every file the page loads is in the shell', () => {
  const files = shellFiles();
  for (const f of ['index.html', 'app/app.js', 'app/app.css', 'app/window.js', 'engine/api.js', 'engine/taste.js', 'app/fonts/big-shoulders-display.woff2', 'manifest.webmanifest', 'app/icons/icon-192.png'])
    assert.ok(files.includes(f), f);
  for (const f of files) assert.ok(existsSync(new URL('../' + f, import.meta.url)), f);
  assert.ok(!files.some(f => f.startsWith('lab/') || f.startsWith('tests/') || f.startsWith('probe/')));
});

test('every shipped script parses as an ES module (a stray quote must not reach the phone)', async () => {
  const { execFileSync } = await import('node:child_process');
  for (const f of shellFiles().filter(f => f.endsWith('.js')))
    execFileSync(process.execPath, ['--input-type=module', '--check'], { input: readFileSync(new URL('../' + f, import.meta.url)) });
});
