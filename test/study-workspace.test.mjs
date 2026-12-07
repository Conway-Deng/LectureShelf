import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackend } from './backend/node-backend.mjs';
import { extractDocument, loadPdfDocument, pageKeyFor, resolveSourceRef } from '../src/shelf-extract.mjs';
import { applyCandidate, ensureCourse, getVersionBytes, importFiles, removeMaterial } from '../src/shelf-import.mjs';
import { appendAttempt, buildCourseMap, confirmAttempt, listAttempts, studyProgress } from '../src/shelf-study.mjs';

const bytes = (text) => new TextEncoder().encode(text);
const progressFor = async (backend, courseId) => studyProgress(
  await buildCourseMap(backend, courseId), await listAttempts(backend, courseId),
);

async function addFile(backend, courseId, fileName, text) {
  const { imported, candidates } = await importFiles(backend, courseId, [{ name: fileName, bytes: bytes(text) }]);
  return (imported[0] ?? candidates[0]).hash;
}

test('only explicit self-checks for current course concepts count towards progress', async () => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Ecology');
  const { courseId: other } = await ensureCourse(backend, 'Botany');
  assert.deepEqual(await progressFor(backend, courseId), { studied: 0, available: 0, percent: 0, remaining: [], next: null });
  await assert.rejects(confirmAttempt(backend, courseId), /attempt ID is required/);

  const fileName = 'Field notes.md';
  const text = '# Pools\nWater remains at low tide.\n## Grasses\nCordgrass tolerates salt.';
  const hash = await addFile(backend, courseId, fileName, text);
  await extractDocument(backend, courseId, fileName, hash);
  await extractDocument(backend, other, fileName, await addFile(backend, other, fileName, text));
  const [pools, grasses] = (await buildCourseMap(backend, courseId)).chapters[0].concepts;
  const save = (id, concept) => appendAttempt(backend, courseId, { ...concept, id, answer: 'My explanation.' });

  const legacy = { id: 'legacy', courseId, ref: pools.ref, prompt: pools.prompt, answer: 'Older answer.', createdAt: '2000-01-01T00:00:00.000Z' };
  const txn = backend.transaction(['attempts']);
  await txn.put('attempts', JSON.stringify([courseId, legacy.id]), legacy);
  await txn.done;
  await assert.rejects(confirmAttempt(backend, courseId, legacy.id), /unavailable/);
  await save('pools', pools);
  const pendingGrasses = await save('grasses', grasses);
  assert.equal((await progressFor(backend, courseId)).studied, 0);
  await assert.rejects(confirmAttempt(backend, other, 'pools'), /unavailable/);
  const confirmed = await confirmAttempt(backend, courseId, 'pools');
  assert.ok(confirmed.confirmedAt);
  assert.deepEqual(await confirmAttempt(backend, courseId, 'pools'), confirmed);
  await save('second-pools', pools);
  await confirmAttempt(backend, courseId, 'second-pools');
  assert.deepEqual(await progressFor(backend, courseId), { studied: 1, available: 2, percent: 50, remaining: [grasses], next: grasses });
  assert.equal((await progressFor(backend, other)).studied, 0);

  const changed = await addFile(backend, courseId, fileName, text.replace('tolerates salt', 'spreads by rhizomes'));
  assert.equal((await progressFor(backend, courseId)).studied, 1);
  await save('while-pending', grasses);
  await applyCandidate(backend, courseId, fileName, changed);
  assert.equal((await progressFor(backend, courseId)).available, 0);
  await assert.rejects(save('retired-source', grasses), /out of date/);
  await assert.rejects(confirmAttempt(backend, courseId, pendingGrasses.id), /out of date/);
  await extractDocument(backend, courseId, fileName, changed);
  const revised = await progressFor(backend, courseId);
  assert.equal(revised.studied, 1, 'unchanged range keeps its confirmation across file versions');
  assert.equal(revised.next.title, 'Grasses');
  assert.notEqual(revised.next.revision, grasses.revision);
  await assert.rejects(save('retired-revision', { ...revised.next, revision: grasses.revision }), /out of date/);
  await save('revised-grasses', revised.next);
  await confirmAttempt(backend, courseId, 'revised-grasses');
  assert.deepEqual(await progressFor(backend, courseId), { studied: 2, available: 2, percent: 100, remaining: [], next: null });

  const replacedPools = await addFile(backend, courseId, fileName, text.replace('Water remains at low tide.', 'Pools drain at low tide.'));
  await applyCandidate(backend, courseId, fileName, replacedPools);
  await extractDocument(backend, courseId, fileName, replacedPools);
  assert.equal((await progressFor(backend, courseId)).studied, 0);
  await removeMaterial(backend, courseId, fileName);
  assert.equal((await progressFor(backend, courseId)).next, null);
  await assert.rejects(confirmAttempt(backend, courseId, 'revised-grasses'), /out of date/);
  assert.deepEqual(await listAttempts(backend, courseId, { revision: grasses.revision }),
    (await listAttempts(backend, courseId)).filter(({ id }) => ['grasses', 'while-pending'].includes(id)));
  assert.deepEqual((await listAttempts(backend, courseId)).find(({ id }) => id === legacy.id), legacy);
  assert.equal((await progressFor(backend, other)).available, 2);
});

test('saving and confirming recheck the entire concept inside the writing transaction', async () => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Cell biology');
  const fileName = 'Cells.md';
  const hash = await addFile(backend, courseId, fileName, '# Membrane\nLipid bilayer\nTransport\nChannels\nTail detail');
  await extractDocument(backend, courseId, fileName, hash);
  const [concept] = (await buildCourseMap(backend, courseId)).chapters[0].concepts;
  assert.ok(concept.passages.every(({ ref }) => ref.number !== 5));
  const input = { ...concept, id: 'draft', answer: 'My explanation.' };
  const saved = await appendAttempt(backend, courseId, input);
  const key = pageKeyFor(courseId, fileName, hash, 5);

  function editAfterRead(text) {
    let edited = false;
    return {
      transaction(stores, options) {
        const txn = backend.transaction(stores, options);
        return { get: txn.get, getAll: txn.getAll, put: txn.put, abort: txn.abort,
          get done() {
            return txn.done.then(async () => {
              if (edited) return;
              edited = true;
              const edit = backend.transaction(['pages']);
              const page = await edit.get('pages', key);
              await edit.put('pages', key, { ...page, text, ref: { ...page.ref, text } });
              await edit.done;
            });
          },
        };
      },
    };
  }

  await assert.rejects(appendAttempt(editAfterRead('Edited tail'), courseId, { ...input, id: 'too-late' }), /out of date/);
  const [changed] = (await buildCourseMap(backend, courseId)).chapters[0].concepts;
  assert.notEqual(changed.revision, concept.revision);
  const updated = await appendAttempt(backend, courseId, { ...changed, id: 'updated', answer: input.answer });
  await assert.rejects(confirmAttempt(editAfterRead('Edited again'), courseId, updated.id), /out of date/);
  assert.deepEqual((await listAttempts(backend, courseId)).sort((a, b) => a.id.localeCompare(b.id)), [saved, updated]);
});

test('course map orders files and topics, reports partial coverage and preserves committed source identity', async () => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Coastal ecology');
  const text = '# Tidal zones\nRock pools retain water at low tide.\nShade slows evaporation.\n## Grazers\nLimpets scrape algae.\n# Monitoring\nUse the same transect each week.';
  const textFile = 'Week 2 notes.md';
  const pdfFile = 'Week 10 slides.pdf';
  const original = await addFile(backend, courseId, textFile, text);
  const pdf = await addFile(backend, courseId, pdfFile, 'Synthetic PDF bytes');
  for (const fileName of ['Chapter 11.md', 'Chapter 3.md', 'zebra.txt', 'Algae.txt']) {
    await addFile(backend, courseId, fileName, `Notes for ${fileName}`);
  }
  const blank = await addFile(backend, courseId, 'empty.txt', ' \r\n\t');
  await extractDocument(backend, courseId, 'empty.txt', blank);
  await extractDocument(backend, courseId, textFile, original);
  const pause = new Error('Synthetic interruption on page two');
  const pdfjsFactory = async () => ({
    numPages: async () => 2,
    async getPage(number) {
      if (number === 2) throw pause;
      return { getText: async () => 'Chapter 4 Estuaries\nFresh and salt water mix.' };
    },
  });
  await assert.rejects(extractDocument(backend, courseId, pdfFile, pdf, { pdfjsFactory }), pause);

  const map = await buildCourseMap(backend, courseId);
  assert.deepEqual(map.files.map(({ fileName }) => fileName), [
    textFile, pdfFile, 'Chapter 3.md', 'Chapter 11.md', 'Algae.txt', 'empty.txt', 'zebra.txt',
  ]);
  assert.deepEqual(map.coverage, { total: 7, indexed: 1, partial: 1, empty: 1, unindexed: 4 });
  const { createdAt, ...partial } = map.files[1];
  assert.ok(Number.isFinite(Date.parse(createdAt)));
  assert.deepEqual(partial, { courseId, fileName: pdfFile, hash: pdf, headings: ['Chapter 4 Estuaries'],
    status: 'partial', committed: 1, total: 2 });
  assert.deepEqual(map.chapters.map(({ title }) => title), ['Tidal zones', 'Monitoring', 'Chapter 4 Estuaries']);
  assert.deepEqual(map.chapters[0].concepts.map(({ title }) => title), ['Tidal zones', 'Grazers']);
  assert.deepEqual(map.chapters[0].concepts[0].passages.map(({ ref }) => ref.number), [2, 3]);
  for (const { concepts } of map.chapters) {
    for (const { passages } of concepts) {
      for (const { ref, text: passage } of passages) {
        assert.equal(ref.courseId, courseId);
        assert.equal((await resolveSourceRef(backend, ref)).text, passage);
      }
    }
  }

  await addFile(backend, courseId, 'Workbook.txt', 'A new unindexed file');
  const pending = await buildCourseMap(backend, courseId, map);
  assert.equal(pending.materialRevision, map.materialRevision);
  assert.equal(pending.chapters, map.chapters);
  assert.equal(pending.coverage.unindexed, 5);
  await extractDocument(backend, courseId, pdfFile, pdf, {
    pdfjsFactory: async () => ({
      numPages: async () => 2,
      getPage: async (number) => {
        assert.equal(number, 2);
        return { getText: async () => 'Salt marshes\nCordgrass tolerates flooding.' };
      },
    }),
  });
  const resumed = await buildCourseMap(backend, courseId, pending);
  assert.notEqual(resumed.materialRevision, pending.materialRevision);
  assert.equal(resumed.chapters.at(-1).concepts.at(-1).ref.number, 2);
  assert.deepEqual(resumed.chapters.at(-1).concepts[0].ref, map.chapters.at(-1).concepts[0].ref);

  const oldRef = map.chapters[0].concepts[0].ref;
  const revision = await addFile(backend, courseId, textFile, '# Sediments\nFine particles settle slowly.');
  assert.equal((await buildCourseMap(backend, courseId, resumed)).materialRevision, resumed.materialRevision);
  await applyCandidate(backend, courseId, textFile, revision);
  const activated = await buildCourseMap(backend, courseId, resumed);
  assert.notEqual(activated.materialRevision, resumed.materialRevision);
  assert.ok(activated.chapters.every(({ title }) => title !== 'Tidal zones'));
  assert.equal((await resolveSourceRef(backend, oldRef)).text, oldRef.text);
  assert.deepEqual(await getVersionBytes(backend, courseId, textFile, original), bytes(text));

  const { courseId: other } = await ensureCourse(backend, 'Another course');
  assert.equal(await addFile(backend, other, textFile, text), original);
  await extractDocument(backend, other, textFile, original);
  const otherMap = await buildCourseMap(backend, other, resumed);
  assert.notEqual(otherMap.materialRevision, resumed.materialRevision);
  assert.equal(otherMap.chapters[0].concepts[0].ref.courseId, other);
  await removeMaterial(backend, courseId, textFile);
  assert.equal(await resolveSourceRef(backend, oldRef), null);
  assert.equal((await resolveSourceRef(backend, otherMap.chapters[0].concepts[0].ref)).text, oldRef.text);
});

test('PDF reader bounds canvas size and cancels a pending page render', async () => {
  const entered = Promise.withResolvers();
  const rendering = Promise.withResolvers();
  const controller = new AbortController();
  let cancelled = 0;
  let destroyed = 0;
  const canvas = { getContext: () => ({}) };
  const document = await loadPdfDocument('course', 'slides.pdf', 'hash', async () => bytes('mock PDF'), {
    importModule: async () => ({
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 3,
          async getPage(number) {
            assert.equal(number, 2);
            return {
              getViewport: ({ scale }) => ({ width: 800 * scale, height: 1600 * scale }),
              render(options) {
                assert.equal(options.canvas, canvas);
                entered.resolve();
                return {
                  promise: rendering.promise,
                  cancel() { cancelled++; rendering.reject(new Error('Cancelled')); },
                };
              },
            };
          },
        }),
        async destroy() { destroyed++; },
      }),
    }),
  });
  const pending = document.renderPage(2, canvas, { signal: controller.signal });
  await entered.promise;
  assert.equal(canvas.height, 1280);
  assert.equal(canvas.width, 640);
  controller.abort();
  await assert.rejects(pending, (error) => ['Error', 'ExtractionCancelled'].includes(error.name));
  assert.equal(cancelled, 1);
  await document.dispose();
  await document.dispose();
  assert.equal(destroyed, 1);
});

test('PDF reader paints highlight rectangles when highlightText matches page text items', async () => {
  const filled = [];
  const stroked = [];
  const ctx = {
    save() {},
    restore() {},
    fillRect(x, y, w, h) { filled.push([x, y, w, h]); },
    strokeRect(x, y, w, h) { stroked.push([x, y, w, h]); },
  };
  const canvas = { getContext: () => ctx };
  const doc = await loadPdfDocument('course', 'slides.pdf', 'hash', async () => bytes('mock PDF'), {
    importModule: async () => ({
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 1,
          async getPage() {
            return {
              getViewport: ({ scale }) => ({
                width: 600 * scale,
                height: 800 * scale,
                scale,
                transform: [scale, 0, 0, -scale, 0, 800 * scale],
              }),
              render() { return { promise: Promise.resolve(), cancel() {} }; },
              async getTextContent() {
                return {
                  items: [
                    { str: 'Physical Page Anchors', width: 140, height: 12, transform: [12, 0, 0, 12, 48, 700], hasEOL: true },
                    { str: 'Unrelated line', width: 80, height: 12, transform: [12, 0, 0, 12, 48, 660], hasEOL: true },
                  ],
                };
              },
            };
          },
        }),
        async destroy() {},
      }),
    }),
  });
  await doc.renderPage(1, canvas, { highlightText: 'Physical Page Anchors' });
  assert.equal(filled.length, 1);
  assert.equal(stroked.length, 1);
  assert.ok(filled[0][2] > 100 && filled[0][3] > 10);
  await doc.dispose();
});
