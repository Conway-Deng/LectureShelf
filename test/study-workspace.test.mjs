import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackend } from './backend/node-backend.mjs';
import { extractDocument, loadPdfDocument, resolveSourceRef } from '../src/shelf-extract.mjs';
import { applyCandidate, ensureCourse, getVersionBytes, importFiles, removeMaterial } from '../src/shelf-import.mjs';
import { buildCourseMap } from '../src/shelf-study.mjs';

const bytes = (text) => new TextEncoder().encode(text);

async function addFile(backend, courseId, fileName, text) {
  const { imported, candidates } = await importFiles(backend, courseId, [{ name: fileName, bytes: bytes(text) }]);
  return (imported[0] ?? candidates[0]).hash;
}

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
  assert.deepEqual(map.files[1], { courseId, fileName: pdfFile, hash: pdf, status: 'partial', committed: 1, total: 2 });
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
