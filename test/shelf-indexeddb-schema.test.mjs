// Regression for the browser IndexedDB schema (T2).
//
// The defect this guards against: the browser backend historically
// created only the four T1 stores, while extraction writes to
// "extractions" and "pages". In a real browser that surfaces as
// NotFoundError on the very first extraction. Node has no indexedDB
// global, so these tests install a minimal structural fake that
// implements open()/onupgradeneeded and store-level get/put/cursor
// semantics. It is intentionally NOT a second transactional backend:
// the behavior under test here is "which stores exist after open and
// do they read/write", not commit/rollback ordering (that is covered
// by the IndexedDB abort-shim test and the Node backend tests).
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ensureCourse, importFiles } from '../src/shelf-import.mjs';
import { extractDocument } from '../src/shelf-extract.mjs';
import { createIndexedDBBackend, SCHEMA_VERSION, STORES } from '../src/shelf-indexeddb.mjs';
import { appendAttempt, buildCourseMap, buildStudyPath, confirmAttempt, listAttempts, studyProgress } from '../src/shelf-study.mjs';

const clone = (value) =>
  value === undefined ? undefined : globalThis.structuredClone(value);

class FakeStringSet {
  constructor(iterable) { this.items = Array.from(iterable); }
  contains(name) { return this.items.includes(name); }
  get size() { return this.items.length; }
  [Symbol.iterator]() { return this.items[Symbol.iterator](); }
}

function installFakeIndexedDB(t, { initialStores = [], initialVersion = 0 } = {}) {
  const stores = new Map(initialStores.map((name) => [name, new Map()]));
  let currentVersion = initialVersion;

  const normalDb = {
    objectStoreNames: new FakeStringSet(stores.keys()),
    get version() { return currentVersion; },
    transaction(names, mode) {
      if (inUpgrade) throw new DOMException('transaction during upgrade', 'InvalidStateError');
      return makeTransaction(stores, names);
    },
    close() {},
  };
  // The upgrade database only exposes createObjectStore; the module reads
  // request.result synchronously inside onupgradeneeded, so the upgrade db
  // must already be assigned when the handler fires.
  const upgradeDb = {
    objectStoreNames: new FakeStringSet(stores.keys()),
    createObjectStore(name) {
      if (stores.has(name)) {
        throw new DOMException(`object store exists: ${name}`, 'ConstraintError');
      }
      stores.set(name, new Map());
      return null;
    },
    transaction() { throw new DOMException('upgrade transaction not implemented', 'InvalidStateError'); },
    close() {},
  };
  let inUpgrade = false;
  const syncStoreNames = () => {
    normalDb.objectStoreNames = new FakeStringSet(stores.keys());
    upgradeDb.objectStoreNames = new FakeStringSet(stores.keys());
  };

  function openDatabase(requestedVersion) {
    const request = {
      result: null,
      error: null,
      readyState: 'pending',
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    };
    queueMicrotask(() => {
      if (requestedVersion < currentVersion) {
        request.error = new DOMException('attempted to downgrade', 'VersionError');
        request.readyState = 'done';
        request.onerror?.({ target: request });
        return;
      }
      if (requestedVersion > currentVersion) {
        inUpgrade = true;
        request.result = upgradeDb;
        request.onupgradeneeded?.({
          target: request,
          oldVersion: currentVersion,
          newVersion: requestedVersion,
        });
        currentVersion = requestedVersion;
        inUpgrade = false;
        syncStoreNames();
      }
      request.result = normalDb;
      request.readyState = 'done';
      request.onsuccess?.({ target: request });
    });
    return request;
  }

  globalThis.indexedDB = {
    open: (_name, requestedVersion) => openDatabase(requestedVersion),
    deleteDatabase() {},
  };
  t.after(() => { delete globalThis.indexedDB; });
  return { stores };
}

// A transaction stages writes and publishes them at the end of the
// macrotask (after queued request callbacks run), mirroring IDB
// auto-commit. abort() discards the staged overlay.
function makeTransaction(stores, names) {
  const staged = new Map(names.map((name) => [name, new Map()]));
  let settled = false;
  const tx = {
    error: null,
    oncomplete: null,
    onabort: null,
    onerror: null,
    abort() {
      if (settled) throw new DOMException('transaction already settled', 'InvalidStateError');
      settled = true;
      tx.onabort?.({ target: tx });
    },
    objectStore(name) {
      if (!stores.has(name)) {
        const error = new DOMException(`object store not found: ${name}`, 'NotFoundError');
        const failedRequest = { result: undefined, error, onsuccess: null, onerror: null };
        queueMicrotask(() => failedRequest.onerror?.({ target: failedRequest }));
        return {
          get: () => failedRequest,
          put: () => failedRequest,
          openCursor: () => failedRequest,
        };
      }
      const store = stores.get(name);
      const overlay = staged.get(name);
      return {
        get(key) {
          const request = { result: undefined, error: null, onsuccess: null, onerror: null };
          queueMicrotask(() => {
            const value = overlay.has(key) ? overlay.get(key) : store.get(key);
            request.result = clone(value);
            request.onsuccess?.({ target: request });
          });
          return request;
        },
        put(value, key) {
          const request = { result: undefined, error: null, onsuccess: null, onerror: null };
          overlay.set(key, clone(value));
          queueMicrotask(() => request.onsuccess?.({ target: request }));
          return request;
        },
        openCursor() {
          const merged = new Map(store);
          for (const [key, value] of overlay) merged.set(key, value);
          const entries = Array.from(merged.entries());
          const request = { result: null, error: null, onsuccess: null, onerror: null };
          let index = 0;
          const advance = () => {
            if (index < entries.length) {
              const [key, value] = entries[index];
              index += 1;
              request.result = {
                key,
                value: clone(value),
                continue() { queueMicrotask(advance); },
              };
            } else {
              request.result = null;
            }
            request.onsuccess?.({ target: request });
          };
          queueMicrotask(advance);
          return request;
        },
      };
    },
  };
  void setImmediate().then(() => {
    if (settled) return;
    settled = true;
    for (const [name, overlay] of staged) {
      const target = stores.get(name);
      for (const [key, value] of overlay) target.set(key, clone(value));
    }
    tx.oncomplete?.({ target: tx });
  });
  return tx;
}

test('blocked upgrades fail clearly, abandon the queued transaction and allow a clean retry', async (t) => {
  installFakeIndexedDB(t, { initialStores: STORES.slice(0,4), initialVersion: 1 });
  const openUnblocked = indexedDB.open;
  let request;
  let aborted = 0;
  t.mock.method(indexedDB, 'open', () => (request = { transaction: { abort() { aborted++; } } }));
  const ready = createIndexedDBBackend();
  request.onblocked();
  await assert.rejects(ready, { name: 'BlockedError', message: /Close other LectureShelf tabs, then reload/ });
  request.onupgradeneeded();
  assert.equal(aborted, 1);
  let closed = 0;
  request.result = { close() { closed++; } };
  request.onsuccess();
  assert.equal(closed, 1);
  indexedDB.open = openUnblocked;
  const retried = await createIndexedDBBackend();
  assert.equal(retried.mode, 'browser');
  retried.close();
});

test('versionchange closes the stale connection before notifying the app', async (t) => {
  const db = { close: t.mock.fn() };
  const request = {};
  globalThis.indexedDB = { open: () => request };
  t.after(() => { delete globalThis.indexedDB; });
  const notify = t.mock.fn(() => assert.equal(db.close.mock.callCount(), 1));
  const opening = createIndexedDBBackend({ onVersionChange: notify });
  request.result = db;
  request.onsuccess();
  await opening;
  db.onversionchange();
  assert.equal(notify.mock.callCount(), 1);
});

test('browser backend schema includes the extraction and study stores', () => {
  assert.equal(SCHEMA_VERSION, 3);
  assert.deepEqual(STORES, [
    'courses',
    'blobs',
    'versions',
    'entries',
    'extractions',
    'pages',
    'attempts',
  ]);
});

test('fresh database creates stores for extraction and study', async (t) => {
  installFakeIndexedDB(t, { initialStores: [], initialVersion: 0 });
  const backend = await createIndexedDBBackend();
  assert.equal(backend.mode, 'browser');

  // The failing operation before the fix: extraction transactions.
  const txn = backend.transaction(['extractions', 'pages', 'attempts'], {});
  await txn.put('extractions', 'course~file~hash', { status: 'complete' });
  await txn.put('pages', 'course~file~hash~1', { number: 1, text: 'page one' });
  await txn.done;
  backend.close();

  const second = await createIndexedDBBackend();
  const read = second.transaction(['extractions', 'pages'], {});
  const record = await read.get('extractions', 'course~file~hash');
  const page = await read.get('pages', 'course~file~hash~1');
  await read.done;
  assert.deepEqual(record, { status: 'complete' });
  assert.deepEqual(page, { number: 1, text: 'page one' });
  second.close();
});

test('existing T1 (v1) database upgrades in place and preserves its records', async (t) => {
  const { stores } = installFakeIndexedDB(t, {
    initialStores: ['courses', 'blobs', 'versions', 'entries'],
    initialVersion: 1,
  });
  // One pre-existing T1 record.
  stores.get('courses').set('course-1', { id: 'course-1', name: 'Data 101' });

  const backend = await createIndexedDBBackend();
  // Migration adds extraction and study stores while preserving old records.
  assert.deepEqual(Array.from(stores.keys()).sort(), STORES.slice().sort());
  const read = backend.transaction(['courses', 'extractions', 'pages'], {});
  const course = await read.get('courses', 'course-1');
  assert.deepEqual(course, { id: 'course-1', name: 'Data 101' });

  // Extraction now works against the upgraded database.
  const txn = backend.transaction(['extractions', 'pages'], {});
  await txn.put('extractions', 'course-1~file~hash', { status: 'in-progress' });
  await txn.done;
  backend.close();

  const reopened = await createIndexedDBBackend();
  const verify = reopened.transaction(['extractions'], {});
  assert.deepEqual(await verify.get('extractions', 'course-1~file~hash'), { status: 'in-progress' });
  await verify.done;
  reopened.close();
});

test('existing v2 stores keep their records when the attempts store is added', async (t) => {
  const initialStores = ['courses', 'blobs', 'versions', 'entries', 'extractions', 'pages'];
  const { stores } = installFakeIndexedDB(t, { initialStores, initialVersion: 2 });
  const legacy = new Map(initialStores.map((store) => [store, { value: store }]));
  legacy.set('blobs', Uint8Array.of(1, 2, 3));
  for (const [store, record] of legacy) stores.get(store).set('legacy-key', record);

  const backend = await createIndexedDBBackend();
  const read = backend.transaction(STORES);
  for (const [store, record] of legacy) assert.deepEqual(await read.get(store, 'legacy-key'), record);
  assert.deepEqual(await read.getAll('attempts'), []);
  await read.done;
  backend.close();
});

test('study writes commit once per ID, roll back on failure, and survive reopening storage', async (t) => {
  installFakeIndexedDB(t);
  const backend = await createIndexedDBBackend();
  const { courseId } = await ensureCourse(backend, 'Synthetic measurement notes');
  const { courseId: otherId } = await ensureCourse(backend, 'Separate course');
  const fileName = 'balance.txt';
  const bytes = new TextEncoder().encode('A beam balances when its net torque is zero.');
  const { imported: [{ hash }] } = await importFiles(backend, courseId, [{ name: fileName, bytes }]);
  await extractDocument(backend, courseId, fileName, hash);
  const [{ steps: [{ prompt, ref }] }] = await buildStudyPath(backend, courseId);
  await assert.rejects(appendAttempt(backend, otherId, { id: 'one', ref, prompt, answer: 'test' }), /belong to this course/);
  await assert.rejects(appendAttempt(backend, courseId, { id: 'one', ref: { ...ref, number: 2 }, prompt, answer: 'test' }), /original passage is unavailable/);
  const first = await appendAttempt(backend, courseId, {
    id: 'one', ref: { ...ref, text: 'tampered text' }, prompt, answer: 'The turning effects cancel.',
  });
  assert.deepEqual(first.ref, ref);
  await assert.rejects(appendAttempt(backend, courseId, { id: 'one', ref, prompt, answer: 'overwrite' }), /already saved/);

  const failingBackend = {
    transaction(names) {
      const txn = backend.transaction(names);
      if (!names.includes('attempts')) return txn;
      return {
        ...txn,
        async put(...args) {
          await txn.put(...args);
          await txn.abort();
        },
      };
    },
  };
  await assert.rejects(appendAttempt(failingBackend, courseId, { id: 'two', ref, prompt, answer: 'rollback' }), /transaction aborted/);
  assert.deepEqual(await listAttempts(backend, courseId), [first]);
  const second = await appendAttempt(backend, courseId, { id: 'two', ref, prompt, answer: 'The net torque is zero.' });
  await assert.rejects(confirmAttempt(failingBackend, courseId, second.id), /transaction aborted/);
  const studied = await confirmAttempt(backend, courseId, second.id);
  backend.close();

  const reopened = await createIndexedDBBackend();
  const attempts = await listAttempts(reopened, courseId);
  assert.deepEqual(attempts.sort((a, b) => a.id.localeCompare(b.id)), [first, studied]);
  assert.deepEqual(studyProgress(await buildCourseMap(reopened, courseId), attempts),
    { studied: 1, available: 1, percent: 100, remaining: [], next: null });
  assert.deepEqual(await listAttempts(reopened, otherId), []);
  reopened.close();
});

test('unknown store names are rejected instead of failing at open time', async (t) => {
  installFakeIndexedDB(t, { initialStores: STORES, initialVersion: SCHEMA_VERSION });
  const backend = await createIndexedDBBackend();
  assert.throws(
    () => backend.transaction(['extractions', 'not-a-store'], {}),
    /unknown object store: not-a-store/,
  );
  backend.close();
});

test('getAll walks committed records through the cursor', async (t) => {
  installFakeIndexedDB(t, { initialStores: [], initialVersion: 0 });
  const backend = await createIndexedDBBackend();
  const txn = backend.transaction(['pages'], {});
  await txn.put('pages', 'a~f~h~1', { number: 1 });
  await txn.put('pages', 'a~f~h~2', { number: 2 });
  await txn.put('pages', 'b~f~h~1', { number: 1 });
  await txn.done;

  const list = backend.transaction(['pages'], {});
  const pages = await list.getAll('pages');
  await list.done;
  assert.deepEqual(pages.map((p) => p.number).sort(), [1, 1, 2]);
  backend.close();
});

test('staged writes are visible to reads inside the same transaction', async (t) => {
  installFakeIndexedDB(t, { initialStores: [], initialVersion: 0 });
  const backend = await createIndexedDBBackend();
  const txn = backend.transaction(['pages'], {});
  await txn.put('pages', 'a~f~h~7', { number: 7, text: 'staged' });
  const seen = await txn.get('pages', 'a~f~h~7');
  assert.deepEqual(seen, { number: 7, text: 'staged' });
  await txn.done;
  backend.close();
});

test('abort discards staged writes and settles the transaction', async (t) => {
  installFakeIndexedDB(t, { initialStores: [], initialVersion: 0 });
  const backend = await createIndexedDBBackend();
  const txn = backend.transaction(['extractions', 'pages'], {});
  await txn.put('extractions', 'course~file~hash', { status: 'should-rollback' });
  await txn.abort();
  await assert.rejects(() => txn.done, /transaction aborted/);

  const verify = backend.transaction(['extractions'], {});
  assert.equal(await verify.get('extractions', 'course~file~hash'), undefined);
  await verify.done;
  backend.close();
});
