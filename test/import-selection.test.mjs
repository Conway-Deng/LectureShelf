import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { registerHooks } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createBackend } from './shelf-backend-node.mjs';
import { applyCandidate, ensureCourse, importFiles, listCourseEntries } from '../src/shelf-import.mjs';

async function openApp(t, backend) {
  const appUrl = new URL('../src/main.js', import.meta.url);
  appUrl.searchParams.set('test', t.name);
  const fakeAdapter = 'data:text/javascript,export const createIndexedDBBackend = () => globalThis.selectionTestBackend';
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === appUrl.href && specifier === './shelf-indexeddb.mjs') {
        return { url: fakeAdapter, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  const elements = new Map();
  const downloads = [];
  function element(tag) {
    const matches = new Map();
    const attributes = new Map();
    return {
      hidden: true,
      handlers: {},
      children: [],
      setAttribute(name, value) { attributes.set(name, value); },
      getAttribute(name) { return attributes.get(name); },
      addEventListener(name, handler) { this.handlers[name] = handler; },
      replaceChildren() { this.children = []; },
      append(child) { this.children.push(child); },
      querySelector(selector) {
        if (!matches.has(selector)) matches.set(selector, element());
        return matches.get(selector);
      },
      click() {
        if (tag === 'a') {
          downloads.push(resolveObjectURL(this.href));
          return;
        }
        const event = { currentTarget: this };
        const pending = this.handlers.click(event);
        event.currentTarget = null;
        return pending;
      },
      remove() {},
    };
  }
  function get(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  globalThis.document = { getElementById: get, createElement: element, body: element() };
  globalThis.selectionTestBackend = backend;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: false }));
  t.after(() => {
    hook.deregister();
    delete globalThis.document;
    delete globalThis.selectionTestBackend;
  });
  await import(appUrl);
  await setImmediate();
  assert.equal(get('app').hidden, false);
  return { get, downloads };
}

// Release the backend lock before delaying the result delivered to the UI.
function holdNextResult(t, backend) {
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const transaction = backend.transaction.bind(backend);
  t.mock.method(backend, 'transaction', (...args) => {
    const tx = transaction(...args);
    return {
      get: tx.get,
      getAll: tx.getAll,
      get done() {
        return tx.done.then(() => {
          ready.resolve();
          return resume.promise;
        });
      },
    };
  }, { times: 1 });
  return { ready: ready.promise, release: resume.resolve };
}

test('switching courses invalidates old rows, downloads and late list results', async (t) => {
  const backend = await createBackend();
  const { courseId: a } = await ensureCourse(backend, 'A');
  const { courseId: b } = await ensureCourse(backend, 'B');
  const file = (byte) => ({ name: 'notes.txt', bytes: Uint8Array.of(byte) });
  await importFiles(backend, a, [file(65)]);
  await importFiles(backend, b, [file(66)]);
  const { get, downloads } = await openApp(t, backend);
  const entries = get('entry-list');
  function switchTo(courseId) {
    const select = get('course-select');
    select.value = courseId;
    return select.handlers.change();
  }

  const oldRow = entries.children[0];
  const oldButton = oldRow.querySelector('.download');
  const heldBytes = holdNextResult(t, backend);
  const pendingDownload = oldButton.click();
  await heldBytes.ready;

  const heldList = holdNextResult(t, backend);
  const loadingB = switchTo(b);
  await heldList.ready;
  await oldButton.click();
  heldBytes.release();
  await pendingDownload;
  assert.equal(downloads.length, 0, 'neither an old row nor an in-flight read can download after the switch');
  assert.deepEqual(entries.children, []);
  heldList.release();
  await loadingB;
  await entries.children[0].querySelector('.download').click();
  assert.deepEqual(new Uint8Array(await downloads[0].arrayBuffer()), Uint8Array.of(66));

  const staleList = holdNextResult(t, backend);
  const loadingA = switchTo(a);
  await staleList.ready;
  await switchTo(b);
  const currentRow = entries.children[0];
  staleList.release();
  await loadingA;
  assert.deepEqual(entries.children, [currentRow]);
});

test('version clicks expand and collapse, retrieve the old bytes and respect course changes', async (t) => {
  const backend = await createBackend();
  const { courseId: a } = await ensureCourse(backend, 'A');
  const { courseId: b } = await ensureCourse(backend, 'B');
  const file = (byte) => ({ name: 'notes.txt', bytes: Uint8Array.of(byte) });
  const { candidates } = await importFiles(backend, a, [file(64), file(65)]);
  await applyCandidate(backend, a, 'notes.txt', candidates[0].hash);
  await importFiles(backend, b, [file(66)]);
  const { get, downloads } = await openApp(t, backend);
  const row = get('entry-list').children[0];
  const toggle = row.querySelector('.versions-toggle');
  const list = row.querySelector('.version-list');
  await toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(list.hidden, false);
  assert.equal(list.children.length, 2);
  const oldVersion = list.children[0].querySelector('button');
  await oldVersion.click();
  assert.deepEqual(new Uint8Array(await downloads[0].arrayBuffer()), Uint8Array.of(64));
  const heldBytes = holdNextResult(t, backend);
  const pendingDownload = oldVersion.click();
  await heldBytes.ready;
  await toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(list.hidden, true);

  const heldVersions = holdNextResult(t, backend);
  const opening = toggle.click();
  await heldVersions.ready;
  const select = get('course-select');
  select.value = b;
  await select.handlers.change();
  const previousRows = list.children.slice();
  heldVersions.release();
  heldBytes.release();
  await Promise.all([pendingDownload, opening]);
  await oldVersion.click();
  assert.equal(downloads.length, 1);
  assert.equal(get('app-error').hidden, true);
  assert.deepEqual(list.children, previousRows);
});

test('only the most recent file selection can be confirmed', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Selection test');
  const { get } = await openApp(t, backend);

  const bytes = new TextEncoder().encode('content').buffer;
  const input = get('file-input');
  const confirm = get('import-confirm');
  function select(name, read = async () => bytes) {
    input.files = [{ name, arrayBuffer: read }];
    return input.handlers.change();
  }

  await select('old.txt');
  assert.equal(confirm.disabled, false);
  const slow = Promise.withResolvers();
  const firstRead = select('slow.txt', () => slow.promise);
  assert.equal(confirm.disabled, true);
  assert.equal(get('pending-files').hidden, true);
  await confirm.handlers.click();
  assert.deepEqual(await listCourseEntries(backend, courseId), []);

  await select('latest.txt');
  slow.resolve(bytes);
  await firstRead;
  assert.match(get('pending-files').textContent, /latest\.txt/);
  await confirm.handlers.click();
  const entries = await listCourseEntries(backend, courseId);
  assert.deepEqual(entries.map((entry) => entry.fileName), ['latest.txt']);
});
