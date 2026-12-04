// importFiles: batch import of course materials.
// Original bytes are stored once per (courseId, hash). Versions are
// immutable. An import never flips an existing activeHash; new hashes for
// an existing file name become candidates that the user must confirm via
// applyCandidate. A fresh file name becomes active immediately because
// there is no earlier version to displace.
//
// A single batch may contain the same name with different bytes: every
// distinct hash is stored as an immutable version; the first distinct
// hash for a fresh name becomes active and later hashes become
// candidates. Byte-identical repeats inside the batch are deduplicated
// against the versions already staged in the same transaction.
//
// Record layout (keys composed in shelf-core):
//   courses  courseId                      -> { id, name, createdAt }
//   blobs    courseId~hash                 -> Uint8Array (original bytes)
//   entries  courseId~fileName             -> { courseId, fileName, activeHash, versions: [hash], pendingHashes: [hash] }
//   versions courseId~fileName~hash        -> { key, courseId, fileName, hash, size, createdAt }

import {
  blobKeyFor,
  entryKeyFor,
  newCourseId,
  normalizeFile,
  nowStamp,
  sha256Hex,
  shortHash,
  versionKeyFor,
} from './shelf-core.mjs';
import { extractionKeyFor, pageKeyFor, readCommittedPages } from './shelf-extract.mjs';

export const MAX_BATCH = 2000;

export function suggestCourseName(files) {
  const roots = files.map(({ webkitRelativePath = '' }) => webkitRelativePath.split('/'));
  const folder = roots[0]?.[0].trim();
  if (folder && folder.length <= 255 && roots.every((path) => path.length > 1 && path[0].trim() === folder)) {
    return folder;
  }
  // A repeated, delimited course prefix must precede distinct file titles.
  const names = [...new Set(files.map(({ name }) => name))];
  const prefixes = names.map((name) => name.match(/^(.{3,255}?)\s+[-–—]\s+\S/u)?.[1].trim());
  const prefix = prefixes[0];
  const generic = /^(?:chapter|course|file|lecture|module|notes?|part|session|unit|week)$/iu;
  return names.length > 1 && prefix && /\p{L}/u.test(prefix) && !generic.test(prefix)
    && prefixes.every((value) => value === prefix) ? prefix : '';
}

function pendingHashesFor(entry) {
  // Older entries did not record decisions. Their first version was active on import.
  return entry.pendingHashes ?? entry.versions.slice(1).filter((hash) => hash !== entry.activeHash);
}

// Abort helper: prefers the backend transaction's public abort()
// (which must settle the transaction) and falls back to the raw
// IndexedDB transaction handle. Never throws: the original error is
// always the one reported to the caller. The transaction's done
// promise is expected to reject on abort; that rejection is observed
// here so it can never surface as an unhandled rejection.
async function abortTransaction(txn) {
  if (typeof txn.abort === 'function') {
    try {
      await txn.abort();
    } catch {
      /* already settled */
    }
  } else {
    const tx = txn._internal?.tx;
    if (tx && typeof tx.abort === 'function') {
      try { tx.abort(); } catch { /* already settled */ }
    }
  }
  await txn.done?.catch(() => { /* expected on the abort path */ });
}

export async function importFiles(backend, courseId, files, options = {}) {
  validateBackend(backend);
  const creatingCourse = options.newCourseName !== undefined;
  if (creatingCourse) {
    if (courseId !== null || typeof options.newCourseName !== 'string'
        || !options.newCourseName.trim() || options.newCourseName.length > 255) {
      throw new TypeError('select an existing course or enter a new course name');
    }
    courseId = newCourseId();
  } else if (typeof courseId !== 'string' || courseId === '') {
    throw new TypeError('courseId is required');
  }
  if (files === null || files === undefined) {
    files = [];
  }
  const iterable = typeof files[Symbol.iterator] === 'function';
  if (!iterable) {
    throw new TypeError('files must be iterable');
  }
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
    throw new TypeError('options.signal must be an AbortSignal');
  }
  const normalized = Array.from(files, normalizeFile);
  if (normalized.length === 0) {
    throw new RangeError('nothing to import: batch is empty');
  }
  if (normalized.length > MAX_BATCH) {
    throw new RangeError(`batch too large: max ${MAX_BATCH} files`);
  }
  // Hash before the transaction (pure CPU, keeps the txn short) and
  // bail before any writes if already cancelled.
  if (options.signal?.aborted) {
    const err = new Error('import cancelled before any writes');
    err.name = 'ImportCancelled';
    throw err;
  }
  const hashed = [];
  for (const [index, item] of normalized.entries()) {
    hashed.push({ ...item, index, hash: await sha256Hex(item.bytes) });
  }
  // Group by name, preserving first-seen order so "first distinct hash
  // becomes active" is the user's selection order.
  const byName = new Map();
  for (const item of hashed) {
    if (!byName.has(item.name)) byName.set(item.name, []);
    byName.get(item.name).push(item);
  }

  const stores = ['courses', 'blobs', 'versions', 'entries'];
  const txn = backend.transaction(stores, { signal: options.signal });
  const stamp = nowStamp();
  const candidates = [];
  const imported = [];
  const reused = [];
  const fileStatuses = [];
  try {
    if (creatingCourse) {
      const name = options.newCourseName.trim();
      if (options.rejectDuplicateCourseName && (await txn.getAll('courses')).some((course) => course?.id && course.name === name)) {
        const error = new Error('A course already uses this name.');
        error.name = 'DuplicateCourseName';
        throw error;
      }
      await txn.put('courses', courseId, { id: courseId, name, createdAt: stamp });
    } else if (!await txn.get('courses', courseId)) {
      throw new Error(`unknown course: ${courseId}`);
    }
    for (const [fileName, items] of byName) {
      const entryKey = entryKeyFor(courseId, fileName);
      const prior = await txn.get('entries', entryKey);
      const existedBeforeBatch = prior !== undefined && prior !== null;
      const versions = existedBeforeBatch && Array.isArray(prior.versions)
        ? prior.versions.slice()
        : [];
      const pendingHashes = existedBeforeBatch ? [...pendingHashesFor(prior)] : [];
      let activeHash = existedBeforeBatch ? prior.activeHash : null;
      // A name that did not exist before this batch: its first distinct
      // hash becomes active. Otherwise the pointer never moves here.
      let freshName = !existedBeforeBatch;
      for (const item of items) {
        const versionKey = versionKeyFor(courseId, fileName, item.hash);
        if (versions.includes(item.hash)) {
          // Immutable version already recorded (from history or earlier
          // in this same batch): reuse it. Active pointer stays put.
          const version = await txn.get('versions', versionKey);
          reused.push({ fileName, hash: item.hash, activeHash, instanceId: version?.instanceId ?? null });
          fileStatuses[item.index] = 'reused';
          continue;
        }
        const instanceId = globalThis.crypto.randomUUID();
        await txn.put('versions', versionKey, {
          key: versionKey,
          courseId,
          fileName,
          hash: item.hash,
          size: item.bytes.byteLength,
          createdAt: stamp,
          instanceId,
        });
        versions.push(item.hash);
        if (freshName) {
          freshName = false;
          activeHash = item.hash;
          imported.push({ fileName, hash: item.hash, activeHash, instanceId });
          fileStatuses[item.index] = 'imported';
        } else {
          fileStatuses[item.index] = 'candidate';
          pendingHashes.push(item.hash);
          candidates.push({
            courseId,
            fileName,
            hash: item.hash,
            instanceId,
            shortHash: shortHash(item.hash),
            size: item.bytes.byteLength,
            activeHash,
          });
        }
      }
      await txn.put('entries', entryKey, {
        courseId,
        fileName,
        activeHash,
        versions,
        pendingHashes,
      });
      // Bytes are written per scope+hash. Writing unconditionally keeps
      // the flow simple; overwriting identical content is a no-op for
      // IndexedDB and keeps byte-equality invariants easy to assert.
      for (const item of items) {
        await txn.put('blobs', blobKeyFor(courseId, item.hash), item.bytes);
      }
    }
    await txn.done;
  } catch (error) {
    // Roll back anything the transaction has staged and wait for the
    // transaction to actually settle before reporting the failure.
    await abortTransaction(txn);
    throw error;
  }
  return {
    courseId,
    count: hashed.length,
    imported,
    reused,
    candidates,
    fileStatuses,
  };
}

// Resolve a successful import receipt against the current committed versions.
// Only active materials with matching identities can be used for organization.
export async function readImportBatch(backend, receipt) {
  validateBackend(backend);
  const { courseId } = receipt;
  const txn = backend.transaction(['courses', 'entries', 'versions', 'extractions', 'pages']);
  try {
    if (!await txn.get('courses', courseId)) {
      await txn.done;
      return null;
    }
    const materials = [];
    const candidates = [];
    const seen = new Set();
    for (const change of ['imported', 'reused', 'candidates']) {
      for (const { fileName, hash, activeHash, instanceId } of receipt[change]) {
        const key = versionKeyFor(courseId, fileName, hash);
        if (seen.has(key)) continue;
        const entry = await txn.get('entries', entryKeyFor(courseId, fileName));
        if (entry?.courseId !== courseId || entry.fileName !== fileName
            || entry.activeHash !== activeHash || !entry.versions.includes(hash)) continue;
        const version = await txn.get('versions', key);
        if (version?.courseId !== courseId || version.fileName !== fileName || version.hash !== hash
            || (version.instanceId ?? null) !== instanceId) continue;
        seen.add(key);
        const identity = { courseId, fileName, hash, activeHash, instanceId };
        if (hash !== activeHash) {
          if (pendingHashesFor(entry).includes(hash)) candidates.push(identity);
          continue;
        }
        const { record, pages } = await readCommittedPages(txn, courseId, fileName, hash);
        const status = !record ? 'unindexed' : record.status !== 'complete' || pages.length !== record.pageCount
          ? 'partial' : pages.some(({ text }) => text.trim()) ? 'indexed' : 'empty';
        materials.push({ ...identity, change, status, committed: pages.length, total: record?.pageCount ?? null });
      }
    }
    await txn.done;
    return { courseId, materials, candidates };
  } catch (error) {
    await abortTransaction(txn);
    throw error;
  }
}

export async function removeMaterial(backend, courseId, fileName) {
  validateBackend(backend);
  if (typeof courseId !== 'string' || !courseId || typeof fileName !== 'string' || !fileName) {
    throw new TypeError('courseId and fileName are required');
  }
  const txn = backend.transaction(['entries', 'versions', 'blobs', 'extractions', 'pages'], {});
  const entryKey = entryKeyFor(courseId, fileName);
  try {
    const entry = await txn.get('entries', entryKey);
    if (!entry) {
      await txn.done;
      return false;
    }
    await txn.delete('entries', entryKey);
    const retainedHashes = new Set((await txn.getAll('entries'))
      .filter((other) => other.courseId === courseId).flatMap((other) => other.versions));
    for (const hash of entry.versions) {
      await txn.delete('versions', versionKeyFor(courseId, fileName, hash));
      await txn.delete('extractions', extractionKeyFor(courseId, fileName, hash));
      if (!retainedHashes.has(hash)) await txn.delete('blobs', blobKeyFor(courseId, hash));
    }
    for (const page of await txn.getAll('pages')) {
      if (page.courseId === courseId && page.fileName === fileName
          && page.key === pageKeyFor(courseId, fileName, page.hash, page.number)) {
        await txn.delete('pages', page.key);
      }
    }
    await txn.done;
    return true;
  } catch (error) {
    await abortTransaction(txn);
    throw error;
  }
}

// Resolve one candidate. Only an explicit activation flips the pointer.
export async function applyCandidate(backend, courseId, fileName, hash, options = {}) {
  validateBackend(backend);
  if (typeof courseId !== 'string' || courseId === '') {
    throw new TypeError('courseId is required');
  }
  if (typeof fileName !== 'string' || fileName === '') {
    throw new TypeError('fileName is required');
  }
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
    throw new TypeError('hash must be a lowercase sha-256 hex string');
  }
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
    throw new TypeError('options.signal must be an AbortSignal');
  }
  const txn = backend.transaction(['courses', 'blobs', 'versions', 'entries'], { signal: options.signal });
  try {
    const course = await txn.get('courses', courseId);
    if (course === undefined || course === null) {
      throw new Error(`unknown course: ${courseId}`);
    }
    const entryKey = entryKeyFor(courseId, fileName);
    const entry = await txn.get('entries', entryKey);
    if (entry === undefined || entry === null) {
      throw new Error(`unknown file entry: ${fileName}`);
    }
    const version = await txn.get('versions', versionKeyFor(courseId, fileName, hash));
    if (version === undefined || version === null) {
      throw new Error(`unknown version: ${fileName} @ ${hash}`);
    }
    if (!entry.versions.includes(hash)) {
      throw new Error(`version not registered for entry: ${fileName} @ ${hash}`);
    }
    const pendingHashes = pendingHashesFor(entry);
    if (!pendingHashes.includes(hash)) {
      throw new Error(`version is no longer pending for entry: ${fileName} @ ${hash}`);
    }
    const updated = {
      ...entry,
      activeHash: options.keepCurrent ? entry.activeHash : hash,
      pendingHashes: pendingHashes.filter((pendingHash) => pendingHash !== hash),
    };
    await txn.put('entries', entryKey, updated);
    await txn.done;
    return options.keepCurrent ? updated : { ...updated, instanceId: version.instanceId ?? null };
  } catch (error) {
    await abortTransaction(txn);
    throw error;
  }
}

export async function getActiveBytes(backend, courseId, fileName) {
  validateBackend(backend);
  const txn = backend.transaction(['courses', 'blobs', 'entries'], {});
  const entry = await txn.get('entries', entryKeyFor(courseId, fileName));
  if (entry === undefined || entry === null) {
    throw new Error(`unknown file entry: ${fileName}`);
  }
  const bytes = await txn.get('blobs', blobKeyFor(courseId, entry.activeHash));
  if (!(bytes instanceof Uint8Array)) {
    throw new Error(`original bytes missing for ${fileName}`);
  }
  await txn.done;
  return bytes;
}

export async function getVersionBytes(backend, courseId, fileName, hash) {
  validateBackend(backend);
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw new TypeError('hash must be a lowercase sha-256 hex string');
  }
  const txn = backend.transaction(['courses', 'versions', 'blobs'], {});
  const version = await txn.get('versions', versionKeyFor(courseId, fileName, hash));
  if (version === undefined || version === null) {
    throw new Error(`unknown version: ${fileName} @ ${hash}`);
  }
  const bytes = await txn.get('blobs', blobKeyFor(courseId, hash));
  if (!(bytes instanceof Uint8Array)) {
    throw new Error(`original bytes missing for ${fileName} @ ${hash}`);
  }
  await txn.done;
  return bytes;
}

// Reload and course switches restore the persisted confirmation queue.
export async function listPendingCandidates(backend, courseId) {
  validateBackend(backend);
  if (typeof courseId !== 'string' || courseId === '') {
    throw new TypeError('courseId is required');
  }
  const txn = backend.transaction(['courses', 'entries', 'versions'], {});
  try {
    const course = await txn.get('courses', courseId);
    if (course === undefined || course === null) {
      throw new Error(`unknown course: ${courseId}`);
    }
    const all = await txn.getAll?.('entries');
    const candidates = [];
    if (Array.isArray(all)) {
      for (const entry of all) {
        if (!entry || entry.courseId !== courseId || !Array.isArray(entry.versions)) {
          continue;
        }
        for (const hash of pendingHashesFor(entry)) {
          const version = await txn.get('versions', versionKeyFor(courseId, entry.fileName, hash));
          if (version !== undefined && version !== null) {
            candidates.push({
              courseId,
              fileName: entry.fileName,
              hash,
              shortHash: shortHash(hash),
              size: version.size,
              createdAt: version.createdAt,
              activeHash: entry.activeHash,
            });
          }
        }
      }
    }
    await txn.done;
    return candidates.sort((a, b) =>
      a.fileName.localeCompare(b.fileName) || (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
  } catch (error) {
    await abortTransaction(txn);
    throw error;
  }
}

export async function listCourseEntries(backend, courseId) {
  validateBackend(backend);
  const txn = backend.transaction(['courses', 'entries', 'versions'], {});
  const course = await txn.get('courses', courseId);
  if (course === undefined || course === null) {
    throw new Error(`unknown course: ${courseId}`);
  }
  const all = await txn.getAll?.('entries');
  const entries = [];
  if (Array.isArray(all)) {
    for (const entry of all) {
      if (entry?.courseId !== courseId) continue;
      const version = await txn.get('versions', versionKeyFor(courseId, entry.fileName, entry.activeHash));
      entries.push({ ...entry, instanceId: version?.instanceId ?? null, createdAt: version?.createdAt ?? null });
    }
  }
  await txn.done;
  return entries.sort((a, b) => a.fileName.localeCompare(b.fileName));
}

export async function listVersions(backend, courseId, fileName) {
  validateBackend(backend);
  const txn = backend.transaction(['courses', 'versions', 'entries'], {});
  const entry = await txn.get('entries', entryKeyFor(courseId, fileName));
  if (entry === undefined || entry === null) {
    throw new Error(`unknown file entry: ${fileName}`);
  }
  const versions = [];
  for (const hash of entry.versions) {
    const version = await txn.get('versions', versionKeyFor(courseId, fileName, hash));
    if (version !== undefined && version !== null) {
      versions.push(version);
    }
  }
  await txn.done;
  return versions.sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
}

export function validateBackend(backend) {
  if (!backend || typeof backend.transaction !== 'function') {
    throw new TypeError('backend must provide transaction()');
  }
}

export async function ensureCourse(backend, courseName) {
  validateBackend(backend);
  if (typeof courseName !== 'string' || courseName.trim() === '' || courseName.length > 255) {
    throw new TypeError('courseName is required');
  }
  const txn = backend.transaction(['courses'], {});
  // Sequential scan is fine: the number of courses is small.
  const all = await txn.getAll?.('courses');
  let match = null;
  if (Array.isArray(all)) {
    match = all.find((c) => c && c.name === courseName.trim()) ?? null;
  }
  if (match) {
    await txn.done;
    return { courseId: match.id, created: false };
  }
  const courseId = newCourseId();
  await txn.put('courses', courseId, {
    id: courseId,
    name: courseName.trim(),
    createdAt: nowStamp(),
  });
  await txn.done;
  return { courseId, created: true };
}

export async function listCourses(backend) {
  validateBackend(backend);
  const txn = backend.transaction(['courses'], {});
  const all = await txn.getAll?.('courses');
  await txn.done;
  const courses = Array.isArray(all) ? all.filter((c) => c && c.id && c.name) : [];
  return courses.sort((a, b) => a.name.localeCompare(b.name));
}

// Rename one course. The trimmed name must be 1-255 characters and must
// not collide with another course's exact (existing) name; ensureCourse
// dedupes by trimmed exact name, so a collision would merge identities.
// The course ID, files, versions and study progress are untouched.
export async function renameCourse(backend, courseId, courseName) {
  validateBackend(backend);
  if (typeof courseId !== 'string' || courseId === '') {
    throw new TypeError('courseId is required');
  }
  if (typeof courseName !== 'string') {
    throw new TypeError('courseName must be a string');
  }
  const name = courseName.trim();
  if (name === '' || name.length > 255) {
    throw new Error('Course name must be 1 to 255 characters after trimming.');
  }
  const txn = backend.transaction(['courses'], {});
  try {
    const courses = (await txn.getAll('courses')).filter((course) => course?.id && course.name);
    const course = courses.find((c) => c.id === courseId);
    if (!course) {
      throw new Error(`unknown course: ${courseId}`);
    }
    const clash = courses.find((c) => c.id !== courseId && c.name === name);
    if (clash) {
      throw new Error(`a course already uses the name "${name}"`);
    }
    await txn.put('courses', courseId, { ...course, name });
    await txn.done;
    return { id: courseId, name };
  } catch (error) {
    await abortTransaction(txn);
    throw error;
  }
}

// Course-scoped atomic deletion. Every record of the course is removed in
// one transaction: the course row, its entries, immutable versions,
// extractions, committed pages and study attempts. Blobs are keyed by
// (courseId, hash) so they belong to this course only; they are deleted
// as part of the same transaction. Original files on disk are never
// touched. A rollback leaves the whole course exactly as it was.
export async function deleteCourse(backend, courseId) {
  validateBackend(backend);
  if (typeof courseId !== 'string' || courseId === '') {
    throw new TypeError('courseId is required');
  }
  const txn = backend.transaction(
    ['courses', 'entries', 'versions', 'extractions', 'pages', 'attempts', 'blobs'],
    {},
  );
  try {
    const course = await txn.get('courses', courseId);
    if (course === undefined || course === null) {
      await txn.done;
      return false;
    }
    await txn.delete('courses', courseId);

    const entries = await txn.getAll('entries');
    const courseEntries = entries.filter((entry) => entry?.courseId === courseId);
    for (const entry of courseEntries) {
      await txn.delete('entries', entryKeyFor(courseId, entry.fileName));
      for (const hash of entry.versions ?? []) {
        await txn.delete('versions', versionKeyFor(courseId, entry.fileName, hash));
        await txn.delete('extractions', extractionKeyFor(courseId, entry.fileName, hash));
      }
    }

    for (const page of await txn.getAll('pages')) {
      if (page?.courseId === courseId
          && page.key === pageKeyFor(courseId, page.fileName, page.hash, page.number)) {
        await txn.delete('pages', page.key);
      }
    }

    // The backend returns values, so rebuild the key used by appendAttempt.
    for (const attempt of await txn.getAll('attempts')) {
      if (attempt?.courseId === courseId) {
        const key = JSON.stringify([courseId, attempt.id]);
        await txn.delete('attempts', key);
      }
    }

    const hashes = new Set(courseEntries.flatMap((entry) => entry.versions ?? []));
    for (const hash of hashes) {
      await txn.delete('blobs', blobKeyFor(courseId, hash));
    }
    await txn.done;
    return true;
  } catch (error) {
    await abortTransaction(txn);
    throw error;
  }
}
