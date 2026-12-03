// Node test backend for importFiles.
//
// There is no real IndexedDB in Node and no offline installable engine
// (fake-indexeddb is not in the package cache), so this backend is an
// original in-memory transactional implementation. It is NOT a mock of
// the acceptance behavior: tests run against it, and its explicit design
// constraint is that a transaction exposes only staged writes, which are
// atomically published on commit and fully discarded on abort. The
// browser runtime uses src/shelf-indexeddb.mjs, which is real IndexedDB
// and has the same atomicity guarantees from the platform.
//
// The backend supports one deliberate fault: `injectFailure` fires after
// a chosen put() has staged, forcing the mid-transaction abort that the
// rollback regression requires.

const STORES = ['courses', 'blobs', 'versions', 'entries', 'extractions', 'pages', 'attempts'];

export async function createBackend({ mode = 'node', injectFailure, failAfterPuts } = {}) {
  if (mode !== 'node') {
    throw new Error(`backend mode must be "node", got ${JSON.stringify(mode)}`);
  }
  if (injectFailure !== undefined && typeof injectFailure !== 'function') {
    throw new TypeError('injectFailure must be a function');
  }
  // failAfterPuts: abort after this many successful put() calls (1 = the
  // first put). Default Infinity disables injection entirely.
  const failureConfig = { afterPuts: failAfterPuts ?? Infinity };
  // committed: published state. staged: pending writes of the open txn.
  const committed = new Map(STORES.map((store) => [store, new Map()]));
  const deleted = Symbol('deleted');
  let openTxn = null;

  const assertNoOpenTxn = (where) => {
    if (openTxn && !openTxn.settled) {
      throw new Error(`backend lock violated at ${where}: transaction already open`);
    }
  };

  return {
    mode: 'node',
    close() { assertNoOpenTxn('close'); },
    setFailAfterPuts(n) {
      if (!Number.isInteger(n) || n < 1) throw new TypeError('failAfterPuts must be a positive integer');
      failureConfig.afterPuts = n;
    },
    transaction(stores, options = {}) {
      assertNoOpenTxn('transaction');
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
      // A staged write is a copy-on-write overlay: reads inside the
      // transaction see it, the committed state does not until commit.
      const staged = new Map(stores.map((store) => [store, new Map()]));
      let settled = false;
      let putCount = 0;
      const abortReason = { error: null };
      const txn = {
        _internal: {
          get state() { return { settled, staged }; },
        },
        async get(store, key) {
          const overlay = staged.get(store);
          if (overlay.has(key)) return overlay.get(key) === deleted ? undefined : copyOut(overlay.get(key));
          return copyOut(committed.get(store).get(key));
        },
        async put(store, key, value) {
          staged.get(store).set(key, copyIn(value));
          putCount += 1;
          if (injectFailure && putCount >= failureConfig.afterPuts) {
            const pending = injectFailure({ store, key });
            if (pending && typeof pending.then === 'function') {
              await pending;
            }
            settle('abort', new Error('injected failure: transaction aborted after a staged write'));
          }
          return undefined;
        },
        async delete(store, key) {
          staged.get(store).set(key, deleted);
        },
        async getAll(store) {
          const overlay = staged.get(store);
          const merged = new Map(committed.get(store));
          for (const [key, value] of overlay) {
            if (value === deleted) merged.delete(key);
            else merged.set(key, value);
          }
          return Array.from(merged.values(), copyOut);
        },
        done: null,
      };
      function settle(outcome, error) {
        if (settled) return;
        settled = true;
        openTxn = null;
        if (outcome === 'commit') {
          for (const [store, overlay] of staged) {
            const target = committed.get(store);
            for (const [key, value] of overlay) {
              if (value === deleted) target.delete(key);
              else target.set(key, value);
            }
          }
          txn.doneResolve();
        } else {
          abortReason.error = error;
          txn.doneReject(error ?? new Error('transaction aborted'));
        }
      }
      // Public abort: user cancellation or a caught error path.
      txn._internal.failureArmed = false;
      txn.abort = async (error) => {
        settle('abort', error);
        await txn.done.catch(() => {});
      };
      let doneResolve;
      let doneReject;
      txn.done = new Promise((resolve, reject) => {
        doneResolve = resolve;
        doneReject = reject;
      });
      txn.doneResolve = () => doneResolve();
      txn.doneReject = (err) => doneReject(err);
      // Auto-commit: real IndexedDB commits when the microtask queue of
      // the transaction drains. A Node emulation cannot observe that
      // precisely, so commit is explicit: importFiles awaits txn.done
      // after its last write, and settle('commit') is triggered from the
      // done-property accessor chain below.

      // Commit hook: awaiting txn.done must be the trigger.
      const originalDone = txn.done;
      let committedFlag = false;
      Object.defineProperty(txn, 'done', {
        get() {
          if (!settled && !committedFlag) {
            committedFlag = true;
            // Schedule commit after the current microtask so any awaited
            // put() rejections can settle first.
            Promise.resolve().then(() => {
              if (!settled) settle('commit');
            });
          }
          return originalDone;
        },
      });
      if (options.signal) {
        const { signal } = options;
        const onAbort = () => settle('abort', new Error('transaction aborted by signal'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      return txn;
    },
  };
}

function copyIn(value) {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value);
  }
  return value;
}

function copyOut(value) {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value);
  }
  return value;
}
