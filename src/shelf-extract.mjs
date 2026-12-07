// Test-only probe: lets tests observe the exact moment the queue entry
// settles. The extraction queue must only release the next document after
// the previous run loading-task disposal completed, so a queued TXT run
// may not observe any earlier state.
export const stateObservation = { queueEmpty: Promise.resolve() };
const __settle = (entry) => { stateObservation.queueEmpty = entry; return entry; };

// T2 extraction: page/line anchors over immutable versions.
//
// Contract (Phase 9/10 + CR-20261201-ILMU-FLASH):
//  - Extraction runs one document at a time against a version's original
//    bytes (never mutated; PDF.js receives a private copy).
//  - PDF: physical pages, 1-based. TXT/MD: UTF-8 lines, 1-based, with
//    BOM stripped from line 1 and CRLF/CR/LF all treated as line ends.
//  - Each page (or whole text file in one atomic unit) is committed
//    together with its resume cursor in a single transaction.
//  - Cancellation awaits loading-task disposal (task.destroy()) before
//    resolving, preserves committed checkpoints and leaves the original
//    bytes untouched.
//  - SourceRefs are pinned to an immutable (course, file name, hash)
//    triple: switching the entry's active version can never change what
//    an existing ref resolves to.
//
// Record layout (stores "extractions", "pages"):
//   extractions courseId~fileName~hash      -> { status, nextPage, pageCount, kind, updatedAt }
//   pages       courseId~fileName~hash~num  -> { ref, text, number }
//
// Concurrency model:
//   extractDocument serializes every document run (PDF, TXT and MD alike)
//   through one module-global queue. A run only leaves the queue after
//   its loading task disposal completed, so a second document can never
//   start while the first PDF is initializing, extracting or disposing.
//   The queue itself is also abort-aware: an abort while waiting for the
//   queue rejects immediately without starting the run.

import {
  blobKeyFor,
  versionKeyFor,
  nowStamp,
  shortHash,
} from './shelf-core.mjs';
import { extractDocxParagraphs } from './shelf-docx.mjs';
import { extractPptxSlides } from './shelf-pptx.mjs';

export const PDFJS_VERSION = '6.5.438';
export const PDFJS_ROOT = `/vendor/pdfjs-dist@${PDFJS_VERSION}`;
export const PDFJS_FILES = {
  module: `${PDFJS_ROOT}/build/pdf.min.mjs`,
  worker: `${PDFJS_ROOT}/build/pdf.worker.min.mjs`,
};
const SEP = '';

export function extractionKeyFor(courseId, fileName, hash) {
  return `${courseId}${SEP}${fileName}${SEP}${hash}`;
}

export function pageKeyFor(courseId, fileName, hash, number) {
  return `${courseId}${SEP}${fileName}${SEP}${hash}${SEP}${number}`;
}

export function sourceRefFor(courseId, fileName, hash, kind, number, text) {
  return {
    courseId,
    fileName,
    hash,
    kind,
    number,
    text,
    // Display id carries the short hash only. It is never a lookup key:
    // every resolver reads the full immutable triple from the stored ref.
    id: `${courseId}~${fileName}~${shortHash(hash)}~${kind}~${number}`,
  };
}

export function kindForFileName(fileName) {
  const name = String(fileName ?? '').toLowerCase();
  if (name.endsWith('.pdf')) return 'pdf-page';
  if (/\.(?:txt|md|markdown|lean)$/.test(name)) return 'text-line';
  if (name.endsWith('.docx')) return 'docx-paragraph';
  if (name.endsWith('.pptx')) return 'pptx-slide';
  return null;
}

export function sourceUnit(kind) {
  if (kind === 'pdf-page') return 'page';
  if (kind === 'docx-paragraph') return 'paragraph';
  if (kind === 'pptx-slide') return 'slide';
  return 'line';
}

// UTF-8 line splitter: 1-based lines, BOM removed from the first line,
// CR, LF and CRLF all end lines, trailing terminator adds no empty line.
export function splitTextLines(bytes) {
  let start = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) start = 3;
  const text = new TextDecoder('utf-8').decode(bytes.subarray(start));
  if (text === '') return [];
  const lines = [];
  let line = '';
  let prevCr = false;
  for (const ch of text) {
    if (ch === '\r' || ch === '\n') {
      if (prevCr && ch === '\n') { prevCr = false; continue; }
      lines.push(line);
      line = '';
      prevCr = ch === '\r';
    } else {
      line += ch;
      prevCr = false;
    }
  }
  if (line !== '' || lines.length === 0) lines.push(line);
  return lines;
}

function cancellationError(committed) {
  const err = new Error('extraction cancelled');
  err.name = 'ExtractionCancelled';
  if (committed !== undefined) err.committed = committed;
  return err;
}

// One shared serial queue (module-global): the next document can only
// begin after the previous run finished disposal.
let extractionQueue = Promise.resolve();
function serializeExtraction(run, signal) {
  // One serial queue: the next document only begins after the previous
  // run finished disposal. The queue entry settles exactly when the run
  // (including its finally loading-task disposal) settles, so a queued
  // TXT/MD run can never overtake a PDF that is still initializing,
  // extracting or disposing.
  let started = false;
  const runEntry = async () => {
    // The caller aborted while this document was still queued: never
    // start the run (no loader, no backend write, no disposal).
    if (signal?.aborted) throw cancellationError();
    // From this point the run owns the queue slot: an abort unwinds the
    // run itself, and the entry stays pending until the run, including
    // its finally disposal, has fully settled.
    started = true;
    return run();
  };
  const entry = extractionQueue.then(runEntry, runEntry);
  // Keep the chain alive regardless of individual run failures and
  // advance the queue only after the previous run finished disposal.
  extractionQueue = __settle(entry.then(() => {}, () => {}));
  if (!signal) return entry;
  if (signal.aborted) return Promise.reject(cancellationError());
  // Cancellation while still queued rejects immediately and never starts
  // the document. Once the run started, the caller-visible promise may
  // only settle together with the run: cancellation stays pending until
  // the loading-task disposal completed, exactly like the run itself.
  return Promise.race([
    entry,
    new Promise((_, reject) => {
      const onAbort = () => {
        // The run itself now owns cancellation timing: its finally block
        // awaits task.destroy() before the outcome settles.
        if (started) return;
        reject(cancellationError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.then(
        () => signal.removeEventListener('abort', onAbort),
        () => signal.removeEventListener('abort', onAbort),
      );
    }),
  ]);
}
export async function readExtraction(backend, courseId, fileName, hash, instanceId) {
  const stores = ['extractions', 'pages'];
  if (instanceId !== undefined) stores.push('versions');
  const txn = backend.transaction(stores, {});
  try {
    if (instanceId !== undefined) await requireVersionInstance(txn, versionKeyFor(courseId, fileName, hash), instanceId);
    const record = await txn.get('extractions', extractionKeyFor(courseId, fileName, hash));
    await txn.done;
    return record ?? null;
  } catch (error) {
    await txn.abort?.();
    throw error;
  }
}

// Search and SourceRef resolution share this committed snapshot.
export async function listExtractedPages(backend, courseId, fileName, hash) {
  const txn = backend.transaction(['extractions', 'pages'], {});
  try {
    const result = await readCommittedPages(txn, courseId, fileName, hash);
    await txn.done;
    return result;
  } catch (error) {
    await txn.abort?.();
    throw error;
  }
}

export async function readCommittedPages(txn, courseId, fileName, hash) {
  const key = extractionKeyFor(courseId, fileName, hash);
  const record = await txn.get('extractions', key);
  const kind = kindForFileName(fileName);
  const matchesVersion = (row) => row?.courseId === courseId && row.fileName === fileName && row.hash === hash;
  if (!kind || !/^[a-f0-9]{64}$/.test(hash) || !matchesVersion(record) || record.key !== key
      || record.kind !== kind || !Number.isSafeInteger(record.pageCount) || record.pageCount < 0
      || !Number.isSafeInteger(record.nextPage) || record.nextPage < 1
      || !(record.status === 'complete' && record.nextPage - 1 === record.pageCount
        || kind === 'pdf-page' && record.status === 'in-progress' && record.nextPage <= record.pageCount)) {
    return { record: null, pages: [] };
  }

  const matchesPage = (page, number) => matchesVersion(page) && matchesVersion(page.ref)
    && page.key === pageKeyFor(courseId, fileName, hash, number)
    && page.number === number && page.ref.number === number && page.ref.kind === kind
    && typeof page.text === 'string' && page.ref.text === page.text;
  const pages = [];
  const all = record.nextPage > 1 ? await txn.getAll('pages') : [];
  const numbers = new Set();
  for (const page of all) {
    const number = page?.number;
    if (Number.isSafeInteger(number) && number >= 1 && number < record.nextPage && matchesPage(page, number)) {
      numbers.add(number);
    }
  }
  // Verify each matching row at its canonical out-of-line key.
  for (const number of numbers) {
    const page = await txn.get('pages', pageKeyFor(courseId, fileName, hash, number));
    if (matchesPage(page, number)) pages.push(page);
  }
  return { record, pages: pages.sort((a, b) => a.number - b.number) };
}

// A stored ref resolves its immutable hash and exact location kind.
export async function resolveSourceRef(backend, ref) {
  if (!ref || !['pdf-page', 'text-line', 'docx-paragraph', 'pptx-slide'].includes(ref.kind)) {
    throw new TypeError('invalid source ref kind');
  }
  if (typeof ref.number !== 'number' || !Number.isInteger(ref.number) || ref.number < 1) {
    throw new TypeError('invalid source ref number');
  }
  const { pages } = await listExtractedPages(backend, ref.courseId, ref.fileName, ref.hash);
  const page = pages.find((p) => p.ref.number === ref.number && p.ref.kind === ref.kind);
  if (!page || (ref.kind === 'pptx-slide' && !page.text.trim())) return null;
  return { ref: page.ref, text: page.text, key: page.key };
}

function validateBackend(backend) {
  if (!backend || typeof backend.transaction !== 'function') {
    throw new TypeError('backend must provide transaction()');
  }
}

// Fetch a version's original bytes through a read-only transaction.
// The bytes handed out are always a private copy.
async function readVersionBytes(backend, courseId, fileName, hash, instanceId) {
  const txn = backend.transaction(['versions', 'blobs'], {});
  try {
    await requireVersionInstance(txn, versionKeyFor(courseId, fileName, hash), instanceId);
    const stored = await txn.get('blobs', blobKeyFor(courseId, hash));
    await txn.done;
    if (!(stored instanceof Uint8Array)) throw new Error(`original bytes missing: ${fileName}`);
    return new Uint8Array(stored);
  } catch (error) {
    await txn.abort?.();
    throw error;
  }
}

async function requireVersionInstance(txn, versionKey, instanceId) {
  const version = await txn.get('versions', versionKey);
  if (!version || (version.instanceId ?? null) !== instanceId) throw cancellationError();
  return version;
}

async function readVersionInstance(backend, courseId, fileName, hash, instanceId) {
  const txn = backend.transaction(['versions'], {});
  const versionKey = versionKeyFor(courseId, fileName, hash);
  try {
    const version = instanceId === undefined
      ? await txn.get('versions', versionKey)
      : await requireVersionInstance(txn, versionKey, instanceId);
    await txn.done;
    if (!version) throw new Error(`unknown version: ${fileName} @ ${hash}`);
    return version.instanceId ?? null;
  } catch (error) {
    await txn.abort?.();
    throw error;
  }
}

// Text and Office locations commit in one transaction after parsing.
async function extractText(backend, courseId, fileName, hash, kind, { signal, instanceId }) {
  let txn;
  const key = extractionKeyFor(courseId, fileName, hash);
  try {
    if (signal?.aborted) throw cancellationError();
    const original = await readVersionBytes(backend, courseId, fileName, hash, instanceId);
    let locations;
    if (kind === 'docx-paragraph') locations = await extractDocxParagraphs(original, { signal });
    else if (kind === 'pptx-slide') locations = await extractPptxSlides(original, { signal });
    else locations = splitTextLines(original).map((text) => ({ text }));
    if (signal?.aborted) throw cancellationError();
    txn = backend.transaction(['versions', 'extractions', 'pages'], { signal });
    await requireVersionInstance(txn, versionKeyFor(courseId, fileName, hash), instanceId);
    const record = {
      key,
      courseId,
      fileName,
      hash,
      kind,
      status: 'complete',
      nextPage: locations.length + 1,
      pageCount: locations.length,
      ...(kind === 'text-line' && { lineCount: locations.length }),
      updatedAt: nowStamp(),
    };
    await txn.put('extractions', key, record);
    for (const [i, { text, headingLevel }] of locations.entries()) {
      const number = i + 1;
      const locationKey = pageKeyFor(courseId, fileName, hash, number);
      await txn.put('pages', locationKey, {
        key: locationKey,
        courseId,
        fileName,
        hash,
        ref: sourceRefFor(courseId, fileName, hash, kind, number, text),
        text,
        number,
        ...(headingLevel && { headingLevel }),
      });
    }
    await txn.done;
    return { record, committed: locations.length, kind };
  } catch (error) {
    await txn?.abort?.();
    if (signal?.aborted || error?.name === 'ExtractionCancelled') {
      throw cancellationError();
    }
    throw error;
  }
}

// Wrap a step promise so an abort rejects it promptly. A stalled
// Imports and PDF.js operations may settle after the extraction has stopped.
function abortAware(promise, signal, makeError = cancellationError) {
  if (!signal) return promise;
  let onAbort;
  const abort = new Promise((_, reject) => {
    onAbort = () => reject(makeError());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  // Race even if already aborted so a late rejection is still observed.
  return Promise.race([abort, promise]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}

// PDF: per-page atomic commit plus cursor. pdfjsFactory is injectable so
// tests can simulate worker load failure and stalls; production uses
// loadPdfDocument below. Contract of the factory return value:
//   { numPages(): Promise<number>, getPage(n): Promise<{getText(): Promise<string>}>,
//     dispose(): Promise<void>, task? }
//
// The factory must register its loading-task cleanup with
// registerDisposal so that an abort during initialization (before
// task.promise settles) still runs and awaits task.destroy().
function extractPdf(backend, courseId, fileName, hash, {
  signal, expectedInstance, pdfjsFactory = null, pageSink = null, restart = false,
}) {
  const key = extractionKeyFor(courseId, fileName, hash);
  let document = null;
  let committed = 0;

  // Single disposal point, exactly once per run. Loaders register their
  // release callback immediately (the production PDF.js loading task
  // registers right after getDocument() returns, before task.promise
  // settles), so an abort during initialization still runs and awaits
  // task.destroy(). Disposal may itself be asynchronous and gated: the
  // run cannot settle, and the extraction queue cannot advance, until
  // disposal has finished.
  let dispose = null;
  const disposeDocument = async () => {
    if (dispose) {
      const fn = dispose;
      dispose = null; // exactly-once even on double invocation
      try { await fn(); } catch { /* disposal must never mask the outcome */ }
    } else if (document && typeof document.dispose === 'function') {
      try { await document.dispose(); } catch { /* already destroyed */ }
    }
    document = null;
  };
  const registerDisposal = (fn) => {
    if (typeof fn !== 'function') return;
    if (dispose) throw new Error('extraction disposal already registered');
    dispose = fn;
  };

  const run = async () => {
    const loader = pdfjsFactory ?? loadPdfDocument;
    try {
      const versionKey = versionKeyFor(courseId, fileName, hash);
      const instanceId = await expectedInstance;
      await readVersionInstance(backend, courseId, fileName, hash, instanceId);
      if (signal?.aborted) throw cancellationError();
      document = await loader(courseId, fileName, hash, async () => {
        if (signal?.aborted) throw cancellationError();
        return readVersionBytes(backend, courseId, fileName, hash, instanceId);
      }, { signal, registerDisposal });
      // Loader settled: disposal may already be registered through
      // registerDisposal above, or through the returned object.
      if (typeof document?.dispose === 'function' && !dispose) {
        dispose = document.dispose.bind(document);
      }

      const existing = restart ? null : await readExtraction(backend, courseId, fileName, hash, instanceId);
      if (existing?.status === 'complete') {
        return { record: existing, committed: 0, kind: 'pdf-page', resumed: true };
      }
      const nextPageStart = existing?.nextPage ?? 1;

      const checkAbort = () => {
        if (signal?.aborted) throw cancellationError(committed);
      };
      let nextPage = nextPageStart;
      const total = await abortAware(document.numPages(), signal);
      for (; nextPage <= total; nextPage += 1) {
        checkAbort();
        const page = await abortAware(document.getPage(nextPage), signal);
        checkAbort();
        const text = await abortAware(page.getText(), signal);
        checkAbort();
        const ref = sourceRefFor(courseId, fileName, hash, 'pdf-page', nextPage, text);
        // Atomic: the page row and the resume cursor commit together.
        const txn = backend.transaction(['versions', 'extractions', 'pages'], { signal });
        try {
          await requireVersionInstance(txn, versionKey, instanceId);
          await txn.put('extractions', key, {
            key,
            courseId,
            fileName,
            hash,
            kind: 'pdf-page',
            status: nextPage === total ? 'complete' : 'in-progress',
            nextPage: nextPage + 1,
            pageCount: total,
            updatedAt: nowStamp(),
          });
          await txn.put('pages', pageKeyFor(courseId, fileName, hash, nextPage), {
            key: pageKeyFor(courseId, fileName, hash, nextPage),
            courseId,
            fileName,
            hash,
            ref,
            text,
            number: nextPage,
          });
          await txn.done;
        } catch (error) {
          await txn.abort?.();
          throw error;
        }
        committed += 1;
        if (pageSink) await pageSink({ number: nextPage, text, total });
      }
      return {
        record: await readExtraction(backend, courseId, fileName, hash, instanceId),
        committed,
        kind: 'pdf-page',
      };
    } catch (error) {
      if (error?.name === 'ExtractionCancelled' || signal?.aborted) {
        throw cancellationError(committed);
      }
      throw error;
    } finally {
      // Always await loading-task disposal (task.destroy()) exactly once
      // before the run settles, on success, failure and cancel.
      await disposeDocument();
    }
  };

  return serializeExtraction(run, signal);
}

export async function extractDocument(
  backend,
  courseId,
  fileName,
  hash,
  {
    signal,
    instanceId,
    pdfjsFactory = null,
    pageSink = null,
    restart = false,
  } = {},
) {
  validateBackend(backend);
  const kind = kindForFileName(fileName);
  if (kind === null) {
    throw new Error(`unsupported file type for extraction: ${fileName}`);
  }
  if (signal?.aborted) throw cancellationError();
  // Start the lookup before reserving the queue slot so it captures the
  // submitted version while the previous extraction may still be running.
  const expectedInstance = instanceId === undefined
    ? readVersionInstance(backend, courseId, fileName, hash)
    : Promise.resolve(instanceId);
  // The run consumes the result when its slot starts. It may be cancelled first.
  expectedInstance.catch(() => {});
  if (kind !== 'pdf-page') {
    return serializeExtraction(
      async () => extractText(backend, courseId, fileName, hash, kind, { signal, instanceId: await expectedInstance }),
      signal,
    );
  }
  return extractPdf(backend, courseId, fileName, hash, {
    signal, expectedInstance, pdfjsFactory, pageSink, restart,
  });
}

export function itemsToText(items) {
  const text = [];
  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    text.push(item.str);
    if (item.hasEOL) text.push('\n');
  }
  return text.join('').trim();
}

// PDF.js 6.5.438 uses separate main and document message handlers on one
// port. The callback IDs overlap, so match replies by both endpoints.
function workerCallbackKey(sourceName, targetName, callbackId) {
  return JSON.stringify([sourceName, targetName, callbackId]);
}

function createPdfWorkerPort() {
  const nativeWorker = new Worker(PDFJS_FILES.worker, { type: 'module' });
  const port = new EventTarget();
  const pending = new Map();
  const lifetime = new AbortController();
  const listeners = new AbortController();
  let terminated = false;

  const forward = (data) => port.dispatchEvent(new MessageEvent('message', { data }));
  const settleLocally = ({ action, sourceName, targetName, callbackId }) => {
    const reply = { sourceName: targetName, targetName: sourceName, callbackId };
    // CallbackKind in the pinned PDF.js message protocol.
    if (action === 'GetDocRequest') {
      forward({
        ...reply,
        callback: 2,
        reason: { name: 'AbortException', message: 'PDF worker terminated' },
      });
    } else {
      forward({ ...reply, callback: 1, data: null });
    }
  };
  const terminate = (reason) => {
    if (terminated) return;
    terminated = true;
    nativeWorker.terminate();
    for (const request of pending.values()) settleLocally(request);
    pending.clear();
    lifetime.abort(reason);
  };
  const fail = (cause) => terminate(new Error('PDF worker communication failed', { cause }));

  port.postMessage = (message, transfers) => {
    const { action, sourceName, targetName, callbackId } = message;
    const tracked = callbackId !== undefined && (action === 'GetDocRequest' || action === 'Terminate');
    if (terminated) {
      // task.destroy() may send Terminate after the native worker is gone.
      if (tracked) settleLocally(message);
      return;
    }
    if (tracked) pending.set(workerCallbackKey(sourceName, targetName, callbackId), message);
    try {
      nativeWorker.postMessage(message, transfers ?? []);
    } catch (error) {
      fail(error);
    }
  };

  const options = { signal: listeners.signal };
  nativeWorker.addEventListener('message', ({ data }) => {
    if (terminated) return;
    if (data.callback) {
      pending.delete(workerCallbackKey(data.targetName, data.sourceName, data.callbackId));
    }
    forward(data);
  }, options);
  nativeWorker.addEventListener('error', fail, options);
  nativeWorker.addEventListener('messageerror', fail, options);

  return { port, terminate, lifetime: lifetime.signal, removeListeners: () => listeners.abort() };
}

function drawPdfHighlight(ctx, viewport, items, highlightText) {
  const normChars = [], itemIndices = [];
  for (let idx = 0; idx < items.length; idx++) {
    const str = items[idx]?.str;
    if (!str) continue;
    if (normChars.length && normChars.at(-1) !== ' ' && !/^\s/u.test(str)) {
      normChars.push(' ');
      itemIndices.push(-1);
    }
    for (const ch of str) {
      if (/\s/u.test(ch)) {
        if (normChars.length && normChars.at(-1) !== ' ') {
          normChars.push(' ');
          itemIndices.push(idx);
        }
      } else {
        normChars.push(ch);
        itemIndices.push(idx);
      }
    }
    if (items[idx]?.hasEOL && normChars.length && normChars.at(-1) !== ' ') {
      normChars.push(' ');
      itemIndices.push(-1);
    }
  }
  if (normChars.at(-1) === ' ') { normChars.pop(); itemIndices.pop(); }
  const normPage = normChars.join('');
  const lowerPage = normPage.toLowerCase();
  const normQuote = highlightText.trim().replace(/\s+/gu, ' ');
  if (!normPage || !normQuote) return;

  const matchedItems = new Set();
  const markRange = (start, len) => {
    for (let i = start; i < start + len; i++) {
      if (itemIndices[i] >= 0) matchedItems.add(itemIndices[i]);
    }
  };
  let pos = normPage.indexOf(normQuote);
  if (pos < 0) pos = lowerPage.indexOf(normQuote.toLowerCase());
  if (pos >= 0) {
    markRange(pos, normQuote.length);
  } else {
    const segments = highlightText.split(/[\r\n]+|(?<=[.!?。！？])\s+/u)
      .map(s => s.trim().replace(/\s+/gu, ' '))
      .filter(s => s.length >= 16);
    for (const seg of segments) {
      let sPos = normPage.indexOf(seg);
      if (sPos < 0) sPos = lowerPage.indexOf(seg.toLowerCase());
      if (sPos >= 0) markRange(sPos, seg.length);
    }
  }
  if (!matchedItems.size) return;

  const [a, b, c, d, e, f] = viewport.transform;
  const toCanvas = (x, y) => [a * x + c * y + e, b * x + d * y + f];
  const boxes = [];
  for (const idx of matchedItems) {
    const item = items[idx];
    const t = item?.transform;
    if (!Array.isArray(t) || t.length < 6 || !t.every(Number.isFinite)) continue;
    const baseLen = Math.hypot(t[0], t[1]);
    const upLen = Math.hypot(t[2], t[3]);
    const dx = baseLen ? t[0] / baseLen : 1, dy = baseLen ? t[1] / baseLen : 0;
    const ux = upLen ? t[2] / upLen : -dy, uy = upLen ? t[3] / upLen : dx;
    const uw = Number.isFinite(item.width) && item.width > 0 ? item.width : Math.max(4, (item.str?.length || 1) * (upLen || 8) * 0.5);
    const uh = Number.isFinite(item.height) && item.height > 0 ? item.height : (upLen || baseLen || 10);
    const tx = t[4], ty = t[5];
    const corners = [
      toCanvas(tx - ux * uh * 0.2, ty - uy * uh * 0.2),
      toCanvas(tx + dx * uw - ux * uh * 0.2, ty + dy * uw - uy * uh * 0.2),
      toCanvas(tx + ux * uh * 0.95, ty + uy * uh * 0.95),
      toCanvas(tx + dx * uw + ux * uh * 0.95, ty + dy * uw + uy * uh * 0.95),
    ];
    const xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
    const x = Math.min(...xs) - 2, y = Math.min(...ys) - 2;
    const w = Math.max(...xs) - Math.min(...xs) + 4, h = Math.max(...ys) - Math.min(...ys) + 4;
    if (w > 0 && h > 0) boxes.push({ x, y, r: x + w, b: y + h });
  }
  boxes.sort((u, v) => Math.abs(u.y - v.y) < 4 ? u.x - v.x : u.y - v.y);
  const merged = [];
  for (const box of boxes) {
    const prev = merged.at(-1);
    if (prev && Math.abs(prev.y - box.y) < 5 && Math.abs(prev.b - box.b) < 5 && box.x <= prev.r + 14) {
      prev.x = Math.min(prev.x, box.x);
      prev.y = Math.min(prev.y, box.y);
      prev.r = Math.max(prev.r, box.r);
      prev.b = Math.max(prev.b, box.b);
    } else {
      merged.push({ ...box });
    }
  }
  ctx.save();
  ctx.fillStyle = 'rgba(250, 204, 21, 0.36)';
  ctx.strokeStyle = 'rgba(217, 119, 6, 0.7)';
  ctx.lineWidth = 1.5;
  for (const box of merged) {
    ctx.fillRect(box.x, box.y, box.r - box.x, box.b - box.y);
    ctx.strokeRect(box.x, box.y, box.r - box.x, box.b - box.y);
  }
  ctx.restore();
}

export async function loadPdfDocument(courseId, fileName, hash, getBytes, {
  importModule = null, signal = null, registerDisposal = null,
} = {}) {
  const bytes = await getBytes();
  if (signal?.aborted) throw cancellationError();
  const pdfjs = await abortAware(
    importModule ? importModule() : import(/* webpackIgnore: true */ PDFJS_FILES.module),
    signal,
  );
  if (signal?.aborted) throw cancellationError();

  // Injected loaders may provide a loading-task stub without a PDFWorker.
  const owned = !importModule || pdfjs.PDFWorker ? createPdfWorkerPort() : null;
  const stopWorker = () => owned?.terminate();
  const watchWorker = (promise) => abortAware(promise, owned?.lifetime, () => owned.lifetime.reason);
  let pdfWorker;
  let task;
  let releasePromise;
  const release = () => {
    releasePromise ??= Promise.resolve().then(async () => {
      stopWorker();
      try {
        await task?.destroy();
      } catch { /* disposal must never mask the extraction outcome */ }
      try {
        await pdfWorker?.destroy();
      } finally {
        owned?.removeListeners();
        signal?.removeEventListener('abort', stopWorker);
      }
    });
    return releasePromise;
  };

  if (owned) signal?.addEventListener('abort', stopWorker, { once: true });
  try {
    if (owned) pdfWorker = new pdfjs.PDFWorker({ port: owned.port });
    task = pdfjs.getDocument({
      // PDF.js transfers this buffer to the worker.
      data: new Uint8Array(bytes),
      useWorkerFetch: false,
      isEvalSupported: false,
      disableWorkerRendering: true,
      worker: pdfWorker,
      cMapUrl: `${PDFJS_ROOT}/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${PDFJS_ROOT}/standard_fonts/`,
      wasmUrl: `${PDFJS_ROOT}/wasm/`,
    });
    registerDisposal?.(release);
    const pdf = await abortAware(watchWorker(task.promise), signal);
    return {
      task,
      numPages: async () => pdf.numPages,
      renderPage: async (number, canvas, { signal: renderSignal, highlightText = '' } = {}) => {
        const active = signal && renderSignal ? AbortSignal.any([signal, renderSignal]) : renderSignal ?? signal;
        const page = await abortAware(watchWorker(pdf.getPage(number)), active);
        if (active?.aborted) throw cancellationError();
        const original = page.getViewport({ scale: 1 });
        const scale = Math.min(1.5, 1280 / Math.max(original.width, original.height));
        const viewport = page.getViewport({ scale });
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const canvasContext = canvas.getContext('2d', { alpha: false });
        if (!canvasContext) throw new Error('PDF canvas is unavailable.');
        const render = page.render({ canvas, canvasContext, viewport });
        const cancel = () => render.cancel();
        active?.addEventListener('abort', cancel, { once: true });
        try {
          await abortAware(watchWorker(render.promise), active);
        } finally {
          active?.removeEventListener('abort', cancel);
        }
        const quote = typeof highlightText === 'string' ? highlightText.trim() : '';
        if (quote && typeof page.getTextContent === 'function' && Array.isArray(viewport.transform)) {
          try {
            const content = await abortAware(watchWorker(page.getTextContent()), active);
            if (!active?.aborted && Array.isArray(content?.items)) {
              drawPdfHighlight(canvasContext, viewport, content.items, quote);
            }
          } catch {
            // Highlighter is visual enhancement only; never fail page rendering.
          }
        }
      },
      getPage: async (n) => {
        const page = await watchWorker(pdf.getPage(n));
        return {
          getText: async () => {
            const content = await watchWorker(page.getTextContent());
            return itemsToText(content.items);
          },
        };
      },
      dispose: release,
    };
  } catch (error) {
    try { await release(); } catch { /* preserve the extraction outcome */ }
    throw error;
  }
}
