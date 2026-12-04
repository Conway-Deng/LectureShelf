import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { importFiles } from '../src/shelf-import.mjs';
import { createIndexedDBBackend } from '../src/shelf-indexeddb.mjs';

test('IndexedDB checks a new course name in the import write transaction and waits for conflict rollback', async (t) => {
  const aborting = Promise.withResolvers();
  const tx = new EventTarget();
  const put = t.mock.fn();
  tx.abort = () => aborting.resolve();
  tx.objectStore = (store) => {
    assert.equal(store, 'courses');
    return {
      put,
      openCursor() {
        const request = { result: {
          value: { id: 'existing', name: 'Biology' },
          continue() {
            request.result = null;
            queueMicrotask(() => request.onsuccess());
          },
        } };
        queueMicrotask(() => request.onsuccess());
        return request;
      },
    };
  };
  globalThis.indexedDB = {
    open() {
      const request = { result: { transaction(stores, mode) {
        assert.equal(mode, 'readwrite');
        assert.deepEqual(stores, ['courses', 'blobs', 'versions', 'entries']);
        return tx;
      } } };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  t.after(() => { delete globalThis.indexedDB; });
  const backend = await createIndexedDBBackend();
  let settled = false;
  const outcome = importFiles(backend, null, [{ name: 'notes.txt', bytes: Uint8Array.of(1) }], {
    newCourseName: ' Biology ', rejectDuplicateCourseName: true,
  }).catch((error) => { settled = true; return error; });
  await aborting.promise;
  try {
    assert.equal(put.mock.callCount(), 0);
    assert.equal(settled, false);
  } finally {
    tx.onabort();
  }
  assert.equal((await outcome).name, 'DuplicateCourseName');
});

for (const mode of ['synchronous', 'asynchronous']) {
  test(`IndexedDB import waits for rollback after a write fails ${mode}ly`, async (t) => {
    const fault = new DOMException('injected write failure', mode === 'synchronous' ? 'DataCloneError' : 'ConstraintError');
    const failed = Promise.withResolvers();
    const tx = new EventTarget();
    let successfulWrites = 0;
    let aborting = false;
    tx.abort = () => {
      if (aborting) throw new DOMException('transaction already aborting', 'InvalidStateError');
      aborting = true;
    };
    tx.objectStore = (store) => ({
      get() {
        const request = { result: store === 'courses' ? { id: 'course' } : undefined };
        queueMicrotask(() => request.onsuccess());
        return request;
      },
      put() {
        if (successfulWrites === 2) {
          failed.resolve();
          if (mode === 'synchronous') throw fault;
          const request = { error: fault };
          queueMicrotask(() => {
            aborting = true;
            request.onerror();
            tx.onerror?.();
            tx.error = fault;
          });
          return request;
        }
        const request = {};
        queueMicrotask(() => {
          successfulWrites++;
          request.onsuccess();
        });
        return request;
      },
    });
    globalThis.indexedDB = {
      open() {
        const request = { result: { transaction: () => tx } };
        queueMicrotask(() => request.onsuccess());
        return request;
      },
    };
    t.after(() => { delete globalThis.indexedDB; });

    const backend = await createIndexedDBBackend();
    let reported = false;
    const outcome = importFiles(backend, 'course', [{ name: 'notes.txt', bytes: Uint8Array.of(1) }])
      .catch((error) => { reported = true; return error; });
    await failed.promise;
    await setImmediate();
    try {
      assert.equal(successfulWrites, 2);
      assert.equal(aborting, true);
      assert.equal(reported, false, 'Import reported failure before IndexedDB fired abort');
    } finally {
      tx.onabort();
      tx.dispatchEvent(new Event('abort'));
    }
    assert.equal(await outcome, fault);
  });
}
