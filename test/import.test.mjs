// T1 acceptance tests: importFiles semantics over a transactional backend.
// Every test below exercises the real import pipeline (hashing, staging,
// commit/abort), not a mock of its outcomes.

import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackend } from './backend/node-backend.mjs';
import {
  applyCandidate,
  ensureCourse,
  getActiveBytes,
  getVersionBytes,
  importFiles,
  listCourses,
  listCourseEntries,
  listPendingCandidates,
  listVersions,
  removeMaterial,
  renameCourse,
  deleteCourse,
} from '../src/shelf-import.mjs';
import { blobKeyFor, entryKeyFor, sha256Hex } from '../src/shelf-core.mjs';
import { extractDocument, listExtractedPages } from '../src/shelf-extract.mjs';
import { appendAttempt, listAttempts } from '../src/shelf-study.mjs';

const enc = new TextEncoder();
const dec = new TextDecoder();
const bytes = (s) => enc.encode(s);

async function setup(courseName = 'Biology 101') {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, courseName);
  return { backend, courseId };
}

test('a new course commits with its first originals and uses a distinct ID even for the same name', async () => {
  const files = [{ name: 'notes.txt', bytes: bytes('new notes') }];
  const backend = await createBackend({ injectFailure() {}, failAfterPuts: 2 });
  await assert.rejects(importFiles(backend, null, files, { newCourseName: 'Course' }), /injected failure/);
  assert.deepEqual(await listCourses(backend), []);
  backend.setFailAfterPuts(100);
  const first = await importFiles(backend, null, files, { newCourseName: 'Course' });
  const second = await importFiles(backend, null, files, { newCourseName: 'Course' });
  assert.notEqual(first.courseId, second.courseId);
  assert.equal((await listCourses(backend)).length, 2);
  await importFiles(backend, second.courseId, [{ name: 'other.txt', bytes: bytes('other notes') }]);
  assert.equal((await listCourseEntries(backend, first.courseId)).length, 1);
  assert.equal((await listCourseEntries(backend, second.courseId)).length, 2);
});

test('guarded concurrent imports create one course and preserve only the winning originals', async () => {
  const backend = await createBackend();
  const originals = [bytes('first original'), bytes('second original')];
  const results = await Promise.allSettled(originals.map((original, index) => importFiles(
    backend, null, [{ name: `notes-${index}.txt`, bytes: original }],
    { newCourseName: index ? '  Chemistry  ' : 'Chemistry', rejectDuplicateCourseName: true },
  )));
  const winner = results.findIndex(({ status }) => status === 'fulfilled');
  assert.notEqual(winner, -1);
  assert.equal(results[1 - winner].reason?.name, 'DuplicateCourseName');
  const { courseId } = results[winner].value;
  const fileName = `notes-${winner}.txt`;
  assert.deepEqual((await listCourses(backend)).map(({ id, name }) => [id, name]), [[courseId, 'Chemistry']]);
  assert.deepEqual((await listCourseEntries(backend, courseId)).map((entry) => entry.fileName), [fileName]);
  assert.deepEqual(await getActiveBytes(backend, courseId, fileName), originals[winner]);
  const txn = backend.transaction(['blobs', 'versions', 'entries']);
  for (const store of ['blobs', 'versions', 'entries']) assert.equal((await txn.getAll(store)).length, 1);
  await txn.done;
});

test('removal rolls back together and reclaims only the course blobs that lost their last reference', async (t) => {
  const { backend, courseId } = await setup();
  const { courseId: otherId } = await ensureCourse(backend, 'Other course');
  const original = bytes('shared original');
  const candidate = bytes('replacement');
  const removedFile = 'remove.txt';
  const keptFile = 'keep.txt';
  const { imported: [active], candidates: [pending] } = await importFiles(backend, courseId, [
    { name: removedFile, bytes: original }, { name: removedFile, bytes: candidate }, { name: keptFile, bytes: original },
  ]);
  await importFiles(backend, otherId, [{ name: removedFile, bytes: original }]);
  for (const ref of [active, pending]) await extractDocument(backend, courseId, removedFile, ref.hash);
  await extractDocument(backend, otherId, removedFile, active.hash);

  const transaction = backend.transaction.bind(backend);
  t.mock.method(backend, 'transaction', (...args) => {
    const txn = transaction(...args);
    const remove = txn.delete.bind(txn);
    txn.delete = async (store, key) => {
      await remove(store, key);
      if (store === 'pages') throw new Error('injected delete failure');
    };
    return txn;
  }, { times: 1 });
  await assert.rejects(removeMaterial(backend, courseId, removedFile), /injected delete failure/);
  assert.equal((await listVersions(backend, courseId, removedFile)).length, 2);
  const snapshot = await listExtractedPages(backend, courseId, removedFile, pending.hash);
  assert.equal(snapshot.pages[0].text, 'replacement');

  assert.equal(await removeMaterial(backend, courseId, removedFile), true);
  assert.equal(await removeMaterial(backend, courseId, removedFile), false);
  assert.deepEqual(await listPendingCandidates(backend, courseId), []);
  for (const ref of [active, pending]) {
    await assert.rejects(getVersionBytes(backend, courseId, removedFile, ref.hash), /unknown version/);
    assert.deepEqual(await listExtractedPages(backend, courseId, removedFile, ref.hash), { record: null, pages: [] });
  }
  assert.deepEqual(await getActiveBytes(backend, courseId, keptFile), original);
  assert.deepEqual(await getActiveBytes(backend, otherId, removedFile), original);
  assert.equal((await listExtractedPages(backend, otherId, removedFile, active.hash)).pages.length, 1);
  const txn = backend.transaction(['blobs', 'pages'], {});
  assert.equal(await txn.get('blobs', blobKeyFor(courseId, pending.hash)), undefined);
  assert.deepEqual((await txn.getAll('pages')).map(({ courseId }) => courseId), [otherId]);
  await txn.done;
});

test('batch import stores originals, dedupes identical bytes per course scope', async () => {
  const { backend, courseId } = await setup();
  const original = bytes('lecture 1 original text');
  const sameBytes = bytes('lecture 1 original text'); // distinct buffer, same content
  const result = await importFiles(backend, courseId, [
    { name: 'lecture1.txt', bytes: original },
    { name: 'lecture1-copy.txt', bytes: sameBytes },
    { name: 'lecture2.txt', bytes: bytes('other content') },
  ]);
  assert.equal(result.imported.length, 3);
  assert.equal(result.candidates.length, 0);
  // Byte-identical content is stored once per scope even though two names
  // reference it.
  const hash = await sha256Hex(original);
  const stored = await readBlob(backend, courseId, hash);
  assert.deepEqual(stored, original);
  // Both names resolve to the same original bytes.
  assert.deepEqual(await getActiveBytes(backend, courseId, 'lecture1.txt'), original);
  assert.deepEqual(await getActiveBytes(backend, courseId, 'lecture1-copy.txt'), original);
});

test('reusing an input buffer during import preserves both originals and their hash', async (t) => {
  const original = Uint8Array.of(1, 2, 3);
  for (const kind of ['Uint8Array subarray', 'ArrayBuffer']) {
    await t.test(kind, async () => {
      const { backend, courseId } = await setup();
      const { imported: [{ hash }] } = await importFiles(backend, courseId, [
        { name: 'original.txt', bytes: original },
      ]);
      const inputView = kind === 'Uint8Array subarray'
        ? Uint8Array.of(255, ...original, 254).subarray(1, 4)
        : new Uint8Array(original);
      const input = kind === 'ArrayBuffer' ? inputView.buffer : inputView;

      const pending = importFiles(backend, courseId, [{ name: 'copy.txt', bytes: input }]);
      inputView[0] = 9;
      const { imported: [copy] } = await pending;
      assert.equal(copy.hash, hash);
      for (const name of ['original.txt', 'copy.txt']) {
        const stored = await getVersionBytes(backend, courseId, name, hash);
        assert.deepEqual(stored, original, name);
        assert.equal(await sha256Hex(stored), hash, name);
      }
    });
  }
});

test('same name with different bytes becomes a candidate; only confirmation switches the active version', async () => {
  const { backend, courseId } = await setup();
  const v1 = bytes('version one');
  const first = await importFiles(backend, courseId, [{ name: 'notes.txt', bytes: v1 }]);
  assert.equal(first.imported.length, 1);
  const v2 = bytes('version two - different bytes');
  const second = await importFiles(backend, courseId, [{ name: 'notes.txt', bytes: v2 }]);
  // Candidate reported, active version untouched.
  assert.equal(second.candidates.length, 1);
  const candidate = second.candidates[0];
  assert.equal(candidate.fileName, 'notes.txt');
  assert.equal(candidate.hash, await sha256Hex(v2));
  assert.deepEqual(await getActiveBytes(backend, courseId, 'notes.txt'), v1);
  // Old version still retrievable before and after confirmation.
  assert.deepEqual(await getVersionBytes(backend, courseId, 'notes.txt', candidate.hash), v2);
  await applyCandidate(backend, courseId, 'notes.txt', candidate.hash);
  assert.deepEqual(await getActiveBytes(backend, courseId, 'notes.txt'), v2);
  assert.deepEqual(await getVersionBytes(backend, courseId, 'notes.txt', first.imported[0].hash), v1);
  const versions = await listVersions(backend, courseId, 'notes.txt');
  assert.equal(versions.length, 2);
});

test('re-importing an already known version reuses it and never flips the pointer', async () => {
  const { backend, courseId } = await setup();
  const v1 = bytes('first');
  const v2 = bytes('second');
  await importFiles(backend, courseId, [{ name: 'a.txt', bytes: v1 }]);
  await importFiles(backend, courseId, [{ name: 'a.txt', bytes: v2 }]);
  const third = await importFiles(backend, courseId, [{ name: 'a.txt', bytes: v1 }]);
  assert.equal(third.reused.length, 1);
  assert.deepEqual(await getActiveBytes(backend, courseId, 'a.txt'), v1);
});

test('a fresh name becomes active immediately; hash reuse across names shares one original', async () => {
  const { backend, courseId } = await setup();
  const content = bytes('shared content');
  await importFiles(backend, courseId, [{ name: 'one.md', bytes: content }]);
  await importFiles(backend, courseId, [{ name: 'two.md', bytes: content }]);
  const entries = await listCourseEntries(backend, courseId);
  assert.deepEqual(entries.map((e) => e.fileName), ['one.md', 'two.md']);
  for (const entry of entries) {
    assert.equal(entry.versions.length, 1);
  }
});

test('same name with different bytes inside one batch: all versions stored, first becomes active, later ones are candidates', async () => {
  const { backend, courseId } = await setup('Mixed Batch 100');
  const v1 = bytes('same-name variant one');
  const v2 = bytes('same-name variant two');
  const v3 = bytes('same-name variant two'); // byte-identical repeat of v2
  const result = await importFiles(backend, courseId, [
    { name: 'notes.txt', bytes: v1 },
    { name: 'notes.txt', bytes: v2 },
    { name: 'notes.txt', bytes: v3 },
    { name: 'other.txt', bytes: bytes('unrelated') },
  ]);
  // v1 is the first distinct hash for a fresh name: active immediately.
  assert.equal(result.imported.length, 2);
  assert.equal(result.imported[0].fileName, 'notes.txt');
  assert.equal(result.imported[0].hash, await sha256Hex(v1));
  // v2 is a candidate; its byte-identical repeat v3 is deduped to reuse.
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].fileName, 'notes.txt');
  assert.equal(result.candidates[0].hash, await sha256Hex(v2));
  assert.equal(result.candidates[0].courseId, courseId);
  assert.equal(result.reused.length, 1);
  assert.equal(result.reused[0].fileName, 'notes.txt');
  // Both distinct versions exist and are retrievable; active is v1.
  const versions = await listVersions(backend, courseId, 'notes.txt');
  assert.equal(versions.length, 2);
  assert.deepEqual(await getActiveBytes(backend, courseId, 'notes.txt'), v1);
  assert.deepEqual(await getVersionBytes(backend, courseId, 'notes.txt', await sha256Hex(v2)), v2);
  // Exactly one original is stored for the duplicated bytes v2==v3.
  const entries = await listCourseEntries(backend, courseId);
  const notes = entries.find((e) => e.fileName === 'notes.txt');
  assert.equal(notes.versions.length, 2);
  // Confirmation flips the pointer only when explicitly requested.
  await applyCandidate(backend, courseId, 'notes.txt', await sha256Hex(v2));
  assert.deepEqual(await getActiveBytes(backend, courseId, 'notes.txt'), v2);
  assert.deepEqual(await getVersionBytes(backend, courseId, 'notes.txt', await sha256Hex(v1)), v1);
});

test('same name with different bytes in one batch against existing history: pointer never auto-flips', async () => {
  const { backend, courseId } = await setup('Mixed Batch 200');
  const v1 = bytes('history version');
  await importFiles(backend, courseId, [{ name: 'doc.txt', bytes: v1 }]);
  const v2 = bytes('new variant a');
  const v3 = bytes('new variant b');
  const result = await importFiles(backend, courseId, [
    { name: 'doc.txt', bytes: v2 },
    { name: 'doc.txt', bytes: v3 },
  ]);
  assert.equal(result.imported.length, 0);
  assert.equal(result.candidates.length, 2);
  assert.deepEqual(await getActiveBytes(backend, courseId, 'doc.txt'), v1);
  const versions = await listVersions(backend, courseId, 'doc.txt');
  assert.equal(versions.length, 3);
  for (const v of [v2, v3]) {
    assert.deepEqual(await getVersionBytes(backend, courseId, 'doc.txt', await sha256Hex(v)), v);
  }
});

test('reload recovery: all records survive a backend reopen simulation and bytes compare equal', async () => {
  // The Node backend is in-memory per instance; "reload" is modeled by
  // re-reading every record through fresh transactions after the import
  // session ends, which is the same read path a page reload takes.
  const { backend, courseId } = await setup('Chemistry 201');
  const batch = [
    { name: 'a.txt', bytes: bytes('alpha bytes') },
    { name: 'b.txt', bytes: bytes('beta bytes') },
    { name: 'c.txt', bytes: bytes('beta bytes') }, // byte duplicate of b
    { name: 'd.txt', bytes: bytes('delta bytes') },
  ];
  const result = await importFiles(backend, courseId, batch);
  assert.equal(result.imported.length, 4);
  // Simulate reload: re-open read transactions and verify course
  // ownership, versions, pointers and byte equality.
  const entries = await listCourseEntries(backend, courseId);
  assert.equal(entries.length, 4);
  for (const item of batch) {
    const entry = entries.find((e) => e.fileName === item.name);
    assert.ok(entry, `missing entry after reload: ${item.name}`);
    assert.equal(entry.courseId, courseId);
    const stored = await getActiveBytes(backend, courseId, item.name);
    assert.deepEqual(stored, item.bytes, `byte mismatch after reload: ${item.name}`);
  }
  // Duplicate content is stored once.
  const bHash = await sha256Hex(bytes('beta bytes'));
  const blob = await readBlob(backend, courseId, bHash);
  assert.deepEqual(blob, bytes('beta bytes'));
  // Reload also restores the pending-candidate queue from records.
  const pending = await listPendingCandidates(backend, courseId);
  assert.equal(pending.length, 0);
});

test('reload restores pending candidates scoped to their course after a same-name batch', async () => {
  const backend = await createBackend();
  const a = await ensureCourse(backend, 'Math A');
  const b = await ensureCourse(backend, 'Math B');
  const v1 = bytes('shared variant one');
  const v2 = bytes('shared variant two');
  // Both courses import the same name with the same two byte variants.
  await importFiles(backend, a.courseId, [{ name: 'quiz.txt', bytes: v1 }, { name: 'quiz.txt', bytes: v2 }]);
  await importFiles(backend, b.courseId, [{ name: 'quiz.txt', bytes: v1 }, { name: 'quiz.txt', bytes: v2 }]);
  // Reload: candidate queues are re-derived from persisted records and
  // are strictly per-course.
  const pendingA = await listPendingCandidates(backend, a.courseId);
  const pendingB = await listPendingCandidates(backend, b.courseId);
  assert.equal(pendingA.length, 1);
  assert.equal(pendingB.length, 1);
  assert.equal(pendingA[0].courseId, a.courseId);
  assert.equal(pendingB[0].courseId, b.courseId);
  assert.equal(pendingA[0].hash, await sha256Hex(v2));
  // Confirming A's candidate must not touch B's pointer.
  await applyCandidate(backend, a.courseId, 'quiz.txt', pendingA[0].hash);
  assert.deepEqual(await getActiveBytes(backend, a.courseId, 'quiz.txt'), v2);
  assert.deepEqual(await getActiveBytes(backend, b.courseId, 'quiz.txt'), v1);
  const stillPendingB = await listPendingCandidates(backend, b.courseId);
  assert.equal(stillPendingB.length, 1);
  assert.equal(stillPendingB[0].courseId, b.courseId);
});

test('candidate decisions persist while every stored version remains retrievable', async () => {
  const { backend, courseId } = await setup();
  const fileName = 'week-1.txt';
  const originals = ['original', 'kept in history', 'chosen', 'still pending'].map(bytes);
  const [originalHash, dismissedHash, chosenHash, pendingHash] = await Promise.all(originals.map(sha256Hex));
  await importFiles(backend, courseId, originals.map((data) => ({ name: fileName, bytes: data })));

  // Simulate an entry written by the older schema before recording decisions.
  const txn = backend.transaction(['entries']);
  const key = entryKeyFor(courseId, fileName);
  const legacy = await txn.get('entries', key);
  delete legacy.pendingHashes;
  await txn.put('entries', key, legacy);
  await txn.done;
  const pending = async () => (await listPendingCandidates(backend, courseId)).map(({ hash }) => hash);
  assert.deepEqual(await pending(), [dismissedHash, chosenHash, pendingHash]);
  await applyCandidate(backend, courseId, fileName, dismissedHash, { keepCurrent: true });
  assert.deepEqual(await getActiveBytes(backend, courseId, fileName), originals[0]);
  assert.deepEqual(await pending(), [chosenHash, pendingHash]);
  await applyCandidate(backend, courseId, fileName, chosenHash);
  assert.deepEqual(await getActiveBytes(backend, courseId, fileName), originals[2]);
  assert.deepEqual(await pending(), [pendingHash]);

  await importFiles(backend, courseId, originals.map((data) => ({ name: fileName, bytes: data })));
  await assert.rejects(applyCandidate(backend, courseId, fileName, originalHash), /no longer pending/);
  assert.deepEqual(await pending(), [pendingHash]);
  const hashes = [originalHash, dismissedHash, chosenHash, pendingHash];
  for (const [index, hash] of hashes.entries()) {
    assert.deepEqual(await getVersionBytes(backend, courseId, fileName, hash), originals[index]);
  }
});

test('a legacy entry with a replacement active only restores the remaining possible candidates', async () => {
  const { backend, courseId } = await setup();
  const fileName = 'legacy.txt';
  const versions = ['original active', 'replacement active', 'pending'].map(bytes);
  const [, replacementHash, pendingHash] = await Promise.all(versions.map(sha256Hex));
  await importFiles(backend, courseId, versions.map((data) => ({ name: fileName, bytes: data })));
  const txn = backend.transaction(['entries']);
  const key = entryKeyFor(courseId, fileName);
  const legacy = await txn.get('entries', key);
  delete legacy.pendingHashes;
  legacy.activeHash = replacementHash;
  await txn.put('entries', key, legacy);
  await txn.done;
  assert.deepEqual((await listPendingCandidates(backend, courseId)).map(({ hash }) => hash), [pendingHash]);
});

test('mid-transaction abort rolls back the whole batch: no partial records, existing data intact', async () => {
  const { backend, courseId } = await setup('Physics 301');
  const existing = bytes('existing material');
  await importFiles(backend, courseId, [{ name: 'keep.txt', bytes: existing }]);
  const before = await listCourseEntries(backend, courseId);
  // A second backend stands in for the same store: setup writes commit
  // first, then the import transaction is forced to abort after its
  // first staged put().
  const failing = await createBackend({ injectFailure: () => true });
  const { courseId: courseId2 } = await ensureCourse(failing, 'Physics 301');
  await importFiles(failing, courseId2, [{ name: 'keep.txt', bytes: existing }]);
  // Arm the abort now: the next transaction fails after its first put,
  // while the writes above are already committed and must survive.
  failing.setFailAfterPuts(1);
  const attempt = [
    { name: 'new1.txt', bytes: bytes('new one') },
    { name: 'new2.txt', bytes: bytes('new two') },
  ];
  await assert.rejects(
    () => importFiles(failing, courseId2, attempt),
    /aborted|injected failure|transaction/i,
  );
  const entriesAfter = await listCourseEntries(failing, courseId2);
  assert.equal(entriesAfter.length, 1);
  assert.equal(entriesAfter[0].fileName, 'keep.txt');
  assert.deepEqual(await getActiveBytes(failing, courseId2, 'keep.txt'), existing);
  // Original backend state is untouched as well.
  assert.deepEqual(await listCourseEntries(backend, courseId), before);
});

test('mid-transaction abort in a same-name mixed batch leaves no partial versions', async () => {
  const failing = await createBackend({ injectFailure: () => true });
  const { courseId } = await ensureCourse(failing, 'Rollback 401');
  const v1 = bytes('stable version');
  await importFiles(failing, courseId, [{ name: 'doc.txt', bytes: v1 }]);
  failing.setFailAfterPuts(1);
  await assert.rejects(
    () => importFiles(failing, courseId, [
      { name: 'doc.txt', bytes: bytes('cand one') },
      { name: 'doc.txt', bytes: bytes('cand two') },
    ]),
    /aborted|injected failure|transaction/i,
  );
  // Neither candidate version, nor a pointer move, nor an extra original
  // may survive the aborted batch.
  const versions = await listVersions(failing, courseId, 'doc.txt');
  assert.equal(versions.length, 1);
  assert.deepEqual(await getActiveBytes(failing, courseId, 'doc.txt'), v1);
  const entries = await listCourseEntries(failing, courseId);
  assert.equal(entries.length, 1);
});

test('user cancellation via AbortSignal rejects before any writes land', async () => {
  const { backend, courseId } = await setup();
  const controller = new AbortController();
  const promise = importFiles(
    backend,
    courseId,
    [{ name: 'x.txt', bytes: bytes('cancel me') }],
    { signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(promise, /cancel|abort/i);
  assert.deepEqual(await listCourseEntries(backend, courseId), []);
});

test('user cancellation via AbortSignal during a same-name batch writes nothing', async () => {
  const { backend, courseId } = await setup('Cancel 501');
  await importFiles(backend, courseId, [{ name: 'base.txt', bytes: bytes('base') }]);
  const controller = new AbortController();
  const promise = importFiles(backend, courseId, [
    { name: 'base.txt', bytes: bytes('variant one') },
    { name: 'other.txt', bytes: bytes('other') },
  ], { signal: controller.signal });
  controller.abort();
  await assert.rejects(promise, /cancel|abort/i);
  assert.deepEqual(await getActiveBytes(backend, courseId, 'base.txt'), bytes('base'));
  const entries = await listCourseEntries(backend, courseId);
  assert.equal(entries.length, 1);
});

test('empty batches, empty files and unknown courses fail loudly', async () => {
  const { backend, courseId } = await setup();
  await assert.rejects(() => importFiles(backend, courseId, []), /empty/i);
  await assert.rejects(
    () => importFiles(backend, courseId, [{ name: 'empty.txt', bytes: new Uint8Array() }]),
    /empty file/i,
  );
  await assert.rejects(
    () => importFiles(backend, courseId + '-nope', [{ name: 'a.txt', bytes: bytes('x') }]),
    /unknown course/i,
  );
});

test('listPendingCandidates scopes strictly to one course and rejects unknown courses', async () => {
  const backend = await createBackend();
  const a = await ensureCourse(backend, 'Scope A');
  const b = await ensureCourse(backend, 'Scope B');
  await importFiles(backend, a.courseId, [
    { name: 'n.txt', bytes: bytes('a1') },
  ]);
  await importFiles(backend, a.courseId, [
    { name: 'n.txt', bytes: bytes('a2') },
    { name: 'm.txt', bytes: bytes('shared-bytes') },
  ]);
  await importFiles(backend, b.courseId, [
    { name: 'n.txt', bytes: bytes('b1') },
    { name: 'n.txt', bytes: bytes('shared-bytes') },
  ]);
  const pendingA = await listPendingCandidates(backend, a.courseId);
  const pendingB = await listPendingCandidates(backend, b.courseId);
  assert.equal(pendingA.length, 1);
  assert.equal(pendingA[0].fileName, 'n.txt');
  assert.equal(pendingA[0].courseId, a.courseId);
  assert.equal(pendingB.length, 1);
  // Same name+hash in two courses produces two separate version
  // records and two independent candidate queues.
  assert.equal(pendingB[0].fileName, 'n.txt');
  assert.equal(pendingB[0].courseId, b.courseId);
  await assert.rejects(
    () => listPendingCandidates(backend, 'nope'),
    /unknown course/i,
  );
});

test('applyCandidate is scoped to its courseId and cannot cross courses', async () => {
  const backend = await createBackend();
  const a = await ensureCourse(backend, 'Guard A');
  const b = await ensureCourse(backend, 'Guard B');
  const shared = bytes('cross-course same bytes');
  await importFiles(backend, a.courseId, [{ name: 'doc.txt', bytes: shared }]);
  await importFiles(backend, b.courseId, [{ name: 'doc.txt', bytes: shared }]);
  const vA = bytes('A candidate');
  await importFiles(backend, a.courseId, [{ name: 'doc.txt', bytes: vA }]);
  const pendingA = await listPendingCandidates(backend, a.courseId);
  assert.equal(pendingA.length, 1);
  // Attempting to apply A's candidate hash to course B (where that
  // version does not exist) must fail and leave B untouched.
  await assert.rejects(
    () => applyCandidate(backend, b.courseId, 'doc.txt', pendingA[0].hash),
    /unknown version|not registered/i,
  );
  assert.deepEqual(await getActiveBytes(backend, b.courseId, 'doc.txt'), shared);
});

async function readBlob(backend, courseId, hash) {
  const txn = backend.transaction(['blobs'], {});
  const blob = await txn.get('blobs', blobKeyFor(courseId, hash));
  await txn.done;
  return blob;
}

// V3-01: course rename and course-scoped atomic deletion.
test('renameCourse trims, rejects empty and duplicate names, keeps the course ID and data', async () => {
  const { backend, courseId } = await setup('Biology 101');
  const { imported } = await importFiles(backend, courseId, [
    { name: 'notes.txt', bytes: bytes('shared original') },
  ]);
  assert.equal(imported.length, 1);
  await extractDocument(backend, courseId, 'notes.txt', imported[0].hash);
  const [page] = (await listExtractedPages(backend, courseId, 'notes.txt', imported[0].hash)).pages;
  const attempt = await appendAttempt(backend, courseId, { id: 'attempt', ref: page.ref, prompt: 'p', answer: 'a' });

  const renamed = await renameCourse(backend, courseId, '  Biology 201  ');
  assert.equal(renamed.id, courseId);
  assert.equal(renamed.name, 'Biology 201');
  const stored = (await listCourses(backend)).find((c) => c.id === courseId);
  assert.equal(stored.name, 'Biology 201');
  assert.equal((await listCourseEntries(backend, courseId)).length, 1);
  assert.deepEqual(await getActiveBytes(backend, courseId, 'notes.txt'), bytes('shared original'));
  assert.deepEqual(await listAttempts(backend, courseId), [attempt]);

  await assert.rejects(renameCourse(backend, courseId, '   '), /1 to 255 characters/);
  await assert.rejects(renameCourse(backend, courseId, 'x'.repeat(256)), /1 to 255 characters/);

  // ensureCourse dedupes exact names, so the two courses must be created
  // with distinct names first; a rename colliding with the other course's
  // current name is rejected and changes nothing.
  const { courseId: otherId } = await ensureCourse(backend, 'Chemistry 201');
  assert.notEqual(otherId, courseId);
  await assert.rejects(renameCourse(backend, courseId, 'Chemistry 201'), /already uses the name/);
  await assert.rejects(renameCourse(backend, otherId, 'Biology 201'), /already uses the name/);
  await assert.rejects(renameCourse(backend, 'nope', 'Name'), /unknown course/);
  // Failed renames changed nothing.
  assert.deepEqual((await listCourses(backend)).map(({ name }) => name).sort(),
    ['Biology 201', 'Chemistry 201']);
  assert.equal((await listCourseEntries(backend, courseId)).length, 1);
  assert.deepEqual(await getActiveBytes(backend, courseId, 'notes.txt'), bytes('shared original'));
});

test('deleteCourse is atomic, preserves shared content in other courses, and isolates course data', async (t) => {
  const { backend, courseId } = await setup('Biology 101');
  const { courseId: otherId } = await ensureCourse(backend, 'Other course');
  const original = bytes('shared original');
  const replacement = bytes('replacement');
  const { imported: [active], candidates: [pending] } = await importFiles(backend, courseId, [
    { name: 'notes.txt', bytes: original },
    { name: 'notes.txt', bytes: replacement },
    { name: 'keep.txt', bytes: original },
  ]);
  await importFiles(backend, otherId, [{ name: 'notes.txt', bytes: original }]);
  for (const ref of [active, pending]) await extractDocument(backend, courseId, 'notes.txt', ref.hash);
  await extractDocument(backend, otherId, 'notes.txt', active.hash);
  const [ownPage] = (await listExtractedPages(backend, courseId, 'notes.txt', active.hash)).pages;
  const [otherPage] = (await listExtractedPages(backend, otherId, 'notes.txt', active.hash)).pages;
  await appendAttempt(backend, courseId, { id: 'attempt-1', ref: ownPage.ref, prompt: 'p', answer: 'a' });
  await appendAttempt(backend, otherId, { id: 'attempt-2', ref: otherPage.ref, prompt: 'p', answer: 'a' });

  const transaction = backend.transaction.bind(backend);
  t.mock.method(backend, 'transaction', (...args) => {
    const txn = transaction(...args);
    const remove = txn.delete.bind(txn);
    txn.delete = async (store, key) => {
      await remove(store, key);
      if (store === 'pages') throw new Error('injected delete failure');
    };
    return txn;
  }, { times: 1 });
  await assert.rejects(deleteCourse(backend, courseId), /injected delete failure/);
  // Rollback restored every course record.
  assert.equal((await listCourses(backend)).length, 2);
  assert.equal((await listCourseEntries(backend, courseId)).length, 2);
  assert.equal((await listVersions(backend, courseId, 'notes.txt')).length, 2);
  assert.equal((await listExtractedPages(backend, courseId, 'notes.txt', pending.hash)).pages.length, 1);
  assert.equal((await listAttempts(backend, courseId)).length, 1);
  assert.deepEqual(await getActiveBytes(backend, courseId, 'notes.txt'), original);

  assert.equal(await deleteCourse(backend, courseId), true);
  assert.equal(await deleteCourse(backend, courseId), false);
  assert.deepEqual((await listCourses(backend)).map(({ id }) => id), [otherId]);
  await assert.rejects(listCourseEntries(backend, courseId), /unknown course/);
  await assert.rejects(getActiveBytes(backend, courseId, 'notes.txt'), /unknown file entry/);
  await assert.rejects(getVersionBytes(backend, courseId, 'notes.txt', active.hash), /unknown version/);
  assert.deepEqual((await listExtractedPages(backend, courseId, 'notes.txt', active.hash)), { record: null, pages: [] });
  // The deleted course leaves no attempt rows in raw storage; the other
  // course keeps exactly its own attempt record.
  const rawAttemptsTxn = backend.transaction(['attempts'], {});
  const rawAttempts = await rawAttemptsTxn.getAll('attempts');
  await rawAttemptsTxn.done;
  assert.equal(rawAttempts.length, 1);
  assert.equal(rawAttempts[0].courseId, otherId);
  assert.equal(rawAttempts[0].id, 'attempt-2');

  // Other-course isolation: same content, own records and own attempt stay.
  assert.deepEqual(await getActiveBytes(backend, otherId, 'notes.txt'), original);
  assert.equal((await listExtractedPages(backend, otherId, 'notes.txt', active.hash)).pages.length, 1);
  assert.equal((await listAttempts(backend, otherId)).length, 1);
  assert.equal((await listCourseEntries(backend, otherId)).length, 1);

  await assert.rejects(importFiles(backend, courseId, [{ name: 'late.txt', bytes: original }]), /unknown course/);
  await assert.rejects(extractDocument(backend, courseId, 'notes.txt', active.hash,
    { instanceId: active.instanceId }), { name: 'ExtractionCancelled' });
  await assert.rejects(appendAttempt(backend, courseId,
    { id: 'late-attempt', ref: ownPage.ref, prompt: 'p', answer: 'a' }), /course is unavailable/);

  // The deleted course's blobs are gone, including the shared hash under
  // its own (courseId, hash) key; the other course keeps its own copy.
  const blobs = await backend.transaction(['blobs'], {});
  assert.equal((await blobs.getAll('blobs')).length, 1);
  await blobs.done;
});
