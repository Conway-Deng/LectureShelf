// IndexedDB backend used by the browser app. Mirrors the Node backend API
// so importFiles behavior is identical across both.
//
// Transaction contract (mirrored by the Node test backend):
//   - txn.get/put/getAll stage/see writes inside the transaction
//   - txn.abort() aborts the raw IDB transaction and resolves only when
//     the transaction has actually settled (onabort/oncomplete), so callers
//     can await rollback completion before inspecting the store
//   - txn.done settles with commit (oncomplete) or failure/abort
//
// Schema history:
//   1: courses, blobs, versions, entries (T1 import)
//   2: adds extractions and pages (T2 page/line anchors). Existing v1
//      databases are upgraded in place; the upgrade loop is idempotent so
//      re-running it (fresh create, v1->v2, or a partially upgraded db)
//      always ends with all six stores present.
export const STORES = [
  'courses',
  'blobs',
  'versions',
  'entries',
  'extractions',
  'pages',
];
export const SCHEMA_VERSION = 2;

export async function createIndexedDBBackend({ dbName = 'lectureshelf', version = SCHEMA_VERSION, onVersionChange } = {}) {
  if (typeof indexedDB === 'undefined') {
    throw new Error('IndexedDB is unavailable in this environment');
  }
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, version);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new DOMException('Close other LectureShelf tabs, then reload this page to upgrade local storage. Your saved courses are kept.', 'BlockedError'));
    };
    request.onupgradeneeded = () => {
      // The browser cannot cancel a queued open. Roll back its late upgrade
      // so the tab that explicitly retries owns the upgrade and connection.
      if (blocked) {
        request.transaction.abort();
        return;
      }
      const { result } = request;
      for (const store of STORES) {
        if (!result.objectStoreNames.contains(store)) {
          result.createObjectStore(store);
        }
      }
    };
    request.onsuccess = () => {
      const opened = request.result;
      if (blocked) opened.close();
      else {
        opened.onversionchange = () => {
          opened.close();
          onVersionChange?.();
        };
        resolve(opened);
      }
    };
    request.onerror = () => reject(request.error ?? new Error('failed to open IndexedDB'));
  });
  return {
    mode: 'browser',
    close: () => db.close(),
    transaction(stores, options = {}) {
      if (!Array.isArray(stores) || stores.length === 0) {
        throw new Error('transaction needs a non-empty store list');
      }
      for (const store of stores) {
        if (!STORES.includes(store)) {
          throw new Error(`unknown object store: ${store}`);
        }
      }
      if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
        throw new TypeError('signal must be an AbortSignal');
      }
      const tx = db.transaction(stores, 'readwrite');
      const done = new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        // Request errors can bubble through the transaction before rollback.
        tx.onabort = () => {
          // tx.error is the original cause when the platform aborted on a
          // failed request; a caller-invoked abort() has no tx.error.
          reject(tx.error ?? new Error('transaction aborted'));
        };
      });
      const wrap = (request) => {
        if (request === null || request === undefined) {
          return Promise.resolve(undefined);
        }
        return new Promise((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error ?? new Error('request failed'));
        });
      };
      // Public abort: invalidates the transaction and resolves once the
      // abort has propagated, so callers never observe a half-open txn.
      const abort = async () => {
        try {
          tx.abort();
        } catch (error) {
          if (error.name !== 'InvalidStateError') throw error;
        }
        await done.catch(() => {});
      };
      const txn = {
        _internal: { tx },
        get: (store, key) => wrap(tx.objectStore(store).get(key)),
        put: (store, key, value) => wrap(tx.objectStore(store).put(value, key)),
        // Cursor walk so listing APIs work on both backends. The caller
        // filters results by scope (courseId) because keys are composite.
        getAll: (store) =>
          new Promise((resolve, reject) => {
            const results = [];
            const request = tx.objectStore(store).openCursor();
            request.onsuccess = () => {
              const cursor = request.result;
              if (cursor) {
                results.push(cursor.value);
                cursor.continue();
              } else {
                resolve(results);
              }
            };
            request.onerror = () => reject(request.error ?? new Error('getAll failed'));
          }),
        abort,
        done,
      };
      const { signal } = options;
      const onAbort = () => { void abort(); };
      // Observe terminal rejection even when a request failed first.
      const removeAbortListener = () => signal?.removeEventListener('abort', onAbort);
      void done.then(removeAbortListener, removeAbortListener);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      return txn;
    },
  };
}
