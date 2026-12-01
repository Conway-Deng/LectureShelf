import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, computeBuildId, treeHash } from '../scripts/build.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(root, 'test', '.tmp', 'build');

test('version.json is validated against the real repository head', () => {
  const { buildId } = build(outDir);
  const version = JSON.parse(fs.readFileSync(path.join(outDir, 'version.json'), 'utf8'));
  assert.equal(version.buildId, buildId);
  assert.equal(buildId, computeBuildId());
  assert.match(buildId, /^[0-9a-f]{40}$/);
});

test('build writes shell assets, public samples and version.json', () => {
  build(outDir);
  assert.ok(fs.existsSync(path.join(outDir, 'index.html')));
  assert.ok(fs.existsSync(path.join(outDir, 'styles.css')));
  assert.ok(fs.existsSync(path.join(outDir, 'assets', 'main.js')));
  assert.ok(fs.existsSync(path.join(outDir, 'samples', 'structured-revision-notes.md')));
  assert.ok(fs.existsSync(path.join(outDir, 'samples', 'structured-revision-notes.txt')));
  assert.ok(
    fs.readFileSync(path.join(outDir, 'samples', 'structured-revision-notes.md'), 'utf8')
      .length > 100,
  );
});

test('clean rebuild of the same input is deterministic', () => {
  const first = treeHash(build(outDir).outDir);
  const second = treeHash(build(outDir).outDir);
  assert.equal(first, second);
});

test('build outputs and local secret files are gitignored and wrangler publishes dist only', () => {
  const ignored = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  assert.match(ignored, /(^|\n)dist\/(\r?\n|$)/);
  assert.match(ignored, /(^|\n)node_modules\/(\r?\n|$)/);
  assert.match(ignored, /^\.env\*$/m);
  assert.match(ignored, /^\.dev\.vars\*$/m);
  const wrangler = fs.readFileSync(path.join(root, 'wrangler.jsonc'), 'utf8');
  assert.match(wrangler, /"directory"\s*:\s*"\.\/dist"/);
});
