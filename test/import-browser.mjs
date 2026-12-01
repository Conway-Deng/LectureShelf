// Run with: node test/import-browser.mjs <Chromium executable>
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../scripts/build.mjs';

const executable = process.argv[2];
if (!executable) throw new Error('Pass the path to a Chromium executable');

const scratch = fileURLToPath(new URL('./.tmp/', import.meta.url));
await mkdir(scratch, { recursive: true });
const runDir = await mkdtemp(path.join(scratch, 'import-browser-'));
const site = path.join(runDir, 'site');
const fixture = fileURLToPath(new URL('./import-browser-page.mjs', import.meta.url));
const mime = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = createServer(async (request, response) => {
  if (request.method === 'POST' && request.url === '/result') {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    response.end();
    server.emit('result', Buffer.concat(chunks).toString());
    return;
  }
  if (request.url === '/test') {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><iframe src="/"></iframe><script type="module" src="/fixture.mjs"></script>');
    return;
  }
  const url = request.url === '/' ? '/index.html' : request.url;
  const file = url === '/fixture.mjs' ? fixture : path.resolve(site, `.${url}`);
  if (file !== fixture && !file.startsWith(site + path.sep)) {
    response.writeHead(404).end();
    return;
  }
  try {
    const body = await readFile(file);
    response.writeHead(200, { 'Content-Type': mime[path.extname(file)] ?? 'text/plain' }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});

let browser;
let exited;
let timer;
try {
  build(site);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const result = once(server, 'result');
  const origin = `http://127.0.0.1:${server.address().port}/test`;
  const profile = path.join(runDir, 'profile');
  let diagnostics = '';
  const startup = executable === '--serve' ? console.log(origin, profile) : spawn(executable, [
    '--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run',
    `--user-data-dir=${profile}`, origin,
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  browser = startup;
  browser?.stderr.setEncoding('utf8').on('data', (chunk) => { diagnostics += chunk; });
  if (browser) exited = once(browser, 'exit');
  const [report] = await Promise.race([
    result,
    ...(exited ? [exited.then(([code]) => { throw new Error(`Browser exited (${code})\n${diagnostics}`); })] : []),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Browser test timed out\n${diagnostics}`)), 25_000);
    }),
  ]);
  const { passed, error } = JSON.parse(report);
  for (const name of passed) console.log(`PASS ${name}`);
  if (error) throw new Error(error);
} finally {
  clearTimeout(timer);
  if (browser?.pid) browser.kill();
  await exited?.catch(() => {});
  server.close();
  if (path.dirname(path.resolve(runDir)) === path.resolve(scratch)) {
    await rm(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
