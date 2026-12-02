import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, computeBuildId, treeHash } from '../scripts/build.mjs';
import { createDistServer } from '../scripts/serve-dist.mjs';
import http from 'node:http';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(root, 'test', '.tmp', 'build');

test('version.json is validated against the real repository head', () => {
  const { buildId } = build(outDir);
  const version = JSON.parse(fs.readFileSync(path.join(outDir, 'version.json'), 'utf8'));
  assert.equal(version.buildId, buildId);
  assert.equal(buildId, computeBuildId());
  assert.match(buildId, /^[0-9a-f]{40}$/);
});

const VENDOR = 'vendor/pdfjs-dist@6.5.438';

test('pinned pdfjs-dist 6.5.438 vendor tree is complete and matches its manifest', () => {
  const base = path.join(root, 'public', ...VENDOR.split('/'));
  const manifest = JSON.parse(fs.readFileSync(path.join(base, 'manifest.json'), 'utf8'));
  assert.equal(manifest.name, 'pdfjs-dist');
  assert.equal(manifest.version, '6.5.438');
  assert.equal(manifest.module, `/vendor/pdfjs-dist@6.5.438/build/pdf.min.mjs`);
  assert.equal(manifest.worker, `/vendor/pdfjs-dist@6.5.438/build/pdf.worker.min.mjs`);
  assert.equal(manifest.cMapUrl, `/vendor/pdfjs-dist@6.5.438/cmaps/`);
  assert.equal(manifest.standardFontDataUrl, `/vendor/pdfjs-dist@6.5.438/standard_fonts/`);
  assert.equal(manifest.wasmUrl, `/vendor/pdfjs-dist@6.5.438/wasm/`);
  for (const [rel, meta] of Object.entries(manifest.requiredFiles)) {
    const file = path.join(base, ...rel.split('/'));
    assert.ok(fs.existsSync(file), `vendor file missing: ${rel}`);
    assert.equal(
      createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
      meta.sha256,
      `vendor file drifted: ${rel}`,
    );
  }
  for (const [rel, count] of Object.entries(manifest.requiredDirectories)) {
    const dir = path.join(base, rel);
    assert.ok(fs.statSync(dir).isDirectory(), `vendor directory missing: ${rel}`);
    const files = fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile());
    assert.equal(files.length, count, `vendor directory count drifted: ${rel}`);
  }
});

test('build copies the pinned pdfjs-dist module, worker, cMaps, fonts and wasm into dist', () => {
  build(outDir);
  const distVendor = path.join(outDir, ...VENDOR.split('/'));
  const distManifest = JSON.parse(fs.readFileSync(path.join(distVendor, 'manifest.json'), 'utf8'));
  assert.equal(distManifest.version, '6.5.438');
  for (const rel of [
    'build/pdf.mjs',
    'build/pdf.min.mjs',
    'build/pdf.worker.mjs',
    'build/pdf.worker.min.mjs',
  ]) {
    assert.ok(fs.existsSync(path.join(distVendor, ...rel.split('/'))), `dist missing vendor ${rel}`);
  }
  for (const [rel, count] of Object.entries(distManifest.requiredDirectories)) {
    const dir = path.join(distVendor, rel);
    assert.ok(fs.statSync(dir).isDirectory(), `dist missing vendor dir ${rel}`);
    assert.equal(
      fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile()).length,
      count,
    );
  }
  // The worker and module must be byte-identical in dist and public.
  for (const rel of ['build/pdf.min.mjs', 'build/pdf.worker.min.mjs']) {
    assert.equal(
      fs.readFileSync(path.join(distVendor, ...rel.split('/'))).toString('hex'),
      fs.readFileSync(path.join(root, 'public', ...VENDOR.split('/'), ...rel.split('/'))).toString('hex'),
    );
  }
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

const serveOutDir = path.join(root, 'test', '.tmp', 'serve-dist');

async function request(server, requestPath) {
  const port = server.address().port;
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: requestPath }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        contentType: res.headers['content-type'],
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
  });
}

function assertFixedResponse(response, status) {
  assert.equal(response.status, status);
  assert.equal(response.body.toString('utf8'), status === 404 ? 'Not Found\n' : 'Server Error\n');
  assert.equal(response.contentType, 'text/plain; charset=utf-8');
  assert.doesNotMatch(response.body.toString('latin1'), /[A-Za-z]:[\\/]/);
}

test('localhost server serves the entry and pinned pdfjs-dist assets with correct types and bytes', async () => {
  build(serveOutDir);
  const server = createDistServer({ root: serveOutDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const cases = [
      ['/', 'index.html', 'text/html; charset=utf-8'],
      [`/${VENDOR}/build/pdf.min.mjs`, `${VENDOR}/build/pdf.min.mjs`, 'text/javascript; charset=utf-8'],
      [`/${VENDOR}/build/pdf.worker.min.mjs`, `${VENDOR}/build/pdf.worker.min.mjs`, 'text/javascript; charset=utf-8'],
      [`/${VENDOR}/cmaps/Adobe-Japan1-0.bcmap`, `${VENDOR}/cmaps/Adobe-Japan1-0.bcmap`, 'application/octet-stream'],
      [`/${VENDOR}/standard_fonts/LiberationSans-Regular.ttf`, `${VENDOR}/standard_fonts/LiberationSans-Regular.ttf`, 'font/ttf'],
      [`/${VENDOR}/wasm/openjpeg.wasm`, `${VENDOR}/wasm/openjpeg.wasm`, 'application/wasm'],
      ['/samples/lecture-shelf-sample.pdf', 'samples/lecture-shelf-sample.pdf', 'application/pdf'],
    ];
    for (const [requestPath, relative, contentType] of cases) {
      const response = await request(server, requestPath);
      assert.equal(response.status, 200, requestPath);
      assert.equal(response.contentType, contentType, requestPath);
      const expected = fs.readFileSync(path.join(serveOutDir, ...relative.split('/')));
      assert.ok(response.body.equals(expected), `bytes differ for ${requestPath}`);
    }
  } finally {
    server.close();
  }
});

test('localhost server returns the same fixed 404 for missing, encoded, traversal and linked targets', async () => {
  build(serveOutDir);
  const scratch = path.join(root, 'test', '.tmp', 'serve-boundary');
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(scratch, { recursive: true });
  const rootDir = path.join(scratch, 'dist');
  const outsideDir = path.join(scratch, 'outside');
  const prefixSibling = path.join(scratch, 'dist-evil');
  fs.mkdirSync(rootDir);
  fs.mkdirSync(outsideDir);
  fs.mkdirSync(prefixSibling);
  fs.writeFileSync(path.join(outsideDir, 'leaked.txt'), 'outside secret');
  fs.writeFileSync(path.join(prefixSibling, 'leak.txt'), 'prefix bypass secret');
  fs.copyFileSync(path.join(serveOutDir, 'index.html'), path.join(rootDir, 'index.html'));
  // A junction inside the served root that points outside it.
  fs.symlinkSync(outsideDir, path.join(rootDir, 'escape'), 'junction');
  // A junction to the same-name prefix sibling dist-evil.
  fs.symlinkSync(prefixSibling, path.join(rootDir, 'prefix'), 'junction');
  const server = createDistServer({ root: rootDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    assert.equal((await request(server, '/index.html')).status, 200);
    const cases = [
      '/missing.txt',
      '/%zz',
      '/%2e%2e/%2e%2e/outside/leaked.txt',
      '/..%2foutside%2fleaked.txt',
      '/index.html%2e%2e',
      '/prefix/leak.txt',
      '/escape/leaked.txt',
      '//dist-evil/leak.txt',
      'http://evil/leak.txt',
    ];
    for (const requestPath of cases) {
      const response = await request(server, requestPath);
      assertFixedResponse(response, 404);
    }
  } finally {
    server.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
