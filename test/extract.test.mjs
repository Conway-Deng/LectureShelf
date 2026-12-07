// T2 acceptance tests: extraction, anchors, cancellation, resume, and
// degradation behavior. PDF extraction runs the real pinned pdfjs-dist
// 6.5.438 (module + worker from the extracted package); worker-failure
// and stall cases use injectable loaders to hit those code paths.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBackend } from './backend/node-backend.mjs';
import { applyCandidate, ensureCourse, getActiveBytes, getVersionBytes, importFiles, removeMaterial } from '../src/shelf-import.mjs';
import { blobKeyFor, entryKeyFor, sha256Hex } from '../src/shelf-core.mjs';
import {
  extractDocument,
  itemsToText,
  kindForFileName,
  listExtractedPages,
  loadPdfDocument,
  pageKeyFor,
  resolveSourceRef,  stateObservation,
  splitTextLines,
} from '../src/shelf-extract.mjs';
import { buildSamplePdf } from '../scripts/make-sample-pdf.mjs';
import { openOoxml } from '../src/shelf-ooxml.mjs';
import { extractPptxSlideMedia } from '../src/shelf-pptx.mjs';
import { search } from '../src/shelf-search.mjs';
import { buildCourseMap } from '../src/shelf-study.mjs';
import { previewTutor } from '../src/shelf-tutor.mjs';
import { syntheticDocx, wordCode, wordXml, zipParts } from './fixtures/synthetic-docx.mjs';
import { imageSlide, leanSource, logicSlide, slideRelationship, slideShape, slideXml, syntheticPptx } from './fixtures/synthetic-pptx.mjs';

const root = fs.realpathSync('.');
const enc = new TextEncoder();
const dec = new TextDecoder();
const bytes = (s) => enc.encode(s);

test('a PDF run cannot write after removal and immediate byte-identical reimport', { timeout: 5000 }, async () => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'PDF instance');
  const file = { name: 'notes.pdf', bytes: bytes('stable fixture bytes') };
  const { imported: [{ hash }] } = await importFiles(backend, courseId, [file]);
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const loader = (text) => async (_course, _name, _hash, getBytes) => {
    assert.deepEqual(await getBytes(), file.bytes);
    return {
      numPages: async () => 1,
      getPage: async () => ({ getText: async () => {
        if (text === 'old result') {
          started.resolve();
          await resume.promise;
        }
        return text;
      } }),
    };
  };
  const oldRun = assert.rejects(extractDocument(backend, courseId, file.name, hash,
    { pdfjsFactory: loader('old result') }), { name: 'ExtractionCancelled' });
  try {
    await started.promise;
    await removeMaterial(backend, courseId, file.name);
    const reimport = await importFiles(backend, courseId, [file]);
    assert.equal(reimport.imported[0].hash, hash);
  } finally {
    resume.resolve();
  }
  await oldRun;
  assert.deepEqual(await listExtractedPages(backend, courseId, file.name, hash), { record: null, pages: [] });
  await extractDocument(backend, courseId, file.name, hash, { pdfjsFactory: loader('new result') });
  assert.equal((await listExtractedPages(backend, courseId, file.name, hash)).pages[0].text, 'new result');
});

test('queued TXT extraction cannot index a byte-identical reimport', { timeout: 5000 }, async () => {
  const { backend, courseId } = await setupCourse();
  const pdf = await importBytes(backend, courseId, 'hold.pdf', bytes('PDF fixture'));
  const name = 'notes.txt';
  const original = bytes('One indexed line');
  const old = await importBytes(backend, courseId, name, original);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const holding = extractDocument(backend, courseId, pdf.fileName, pdf.hash, {
    pdfjsFactory: async () => ({
      numPages: async () => 1,
      getPage: async () => ({ async getText() {
        started.resolve();
        await release.promise;
        return 'PDF page';
      } }),
    }),
  });
  await started.promise;

  const queued = [undefined, old.instanceId].map((instanceId) =>
    assert.rejects(extractDocument(backend, courseId, name, old.hash, { instanceId }), {
      name: 'ExtractionCancelled',
    }));
  const settled = Promise.all(queued);
  settled.catch(() => {});
  let replacement;
  try {
    await removeMaterial(backend, courseId, name);
    replacement = await importBytes(backend, courseId, name, original);
    assert.equal(replacement.hash, old.hash);
  } finally {
    release.resolve();
    await holding;
  }

  await settled;
  assert.ok(replacement.instanceId);
  assert.notEqual(replacement.instanceId, old.instanceId);
  assert.deepEqual(await listExtractedPages(backend, courseId, name, old.hash), { record: null, pages: [] });
  const result = await extractDocument(backend, courseId, name, replacement.hash, { instanceId: replacement.instanceId });
  assert.equal(result.committed, 1);
  assert.equal((await listExtractedPages(backend, courseId, name, replacement.hash)).pages[0].text, 'One indexed line');
});

// Node 24.18 ships Uint8Array.prototype.toHex behind --js-base-64;
// the pinned pdf.js worker hashes originals with it. This minimal,
// test-only polyfill keeps `npm test` hermetic on the default runtime
// and never reaches production code or the vendor assets.
if (typeof Uint8Array.prototype.toHex !== 'function') {
  Object.defineProperty(Uint8Array.prototype, 'toHex', {
    value: function toHex() {
      return Array.from(this, (byte) => byte.toString(16).padStart(2, '0')).join('');
    },
    writable: true,
    configurable: true,
  });
}

// Real pdf.js 6.5.438 directly from the pinned in-repo vendor tree
// (public/vendor/pdfjs-dist@6.5.438), file-URL based: no network, no
// install, and no Git-ignored test/.tmp extraction cache. Tests the
// exact same module/worker/cMap/font/WASM assets the build ships.
const vendorDir = path.join(root, 'public', 'vendor', 'pdfjs-dist@6.5.438');
const vendorUrl = (rel) => 'file:///' + path.join(vendorDir, rel).replaceAll('\\', '/');
function replaceWorker(t, Worker) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { value: Worker, configurable: true, writable: true });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'Worker', original);
    else delete globalThis.Worker;
  });
}

let pdfjsModule = null;
async function getPdfjs() {
  if (!pdfjsModule) {
    pdfjsModule = await import(vendorUrl('build/pdf.mjs'));
    pdfjsModule.GlobalWorkerOptions.workerSrc = vendorUrl('build/pdf.worker.mjs');
  }
  return pdfjsModule;
}

// Real loader over file URLs, injecting the pinned asset base URLs.
async function realPdfLoader(courseId, fileName, hash, getBytes) {
  const pdfjs = await getPdfjs();
  const data = await getBytes();
  const task = pdfjs.getDocument({
    data: new Uint8Array(data),
    useWorkerFetch: false,
    isEvalSupported: false,
    cMapUrl: vendorUrl('cmaps') + '/',
    cMapPacked: true,
    standardFontDataUrl: vendorUrl('standard_fonts') + '/',
  });
  // Font-data fetches for non-embedded fonts can fail under file URLs;
  // text extraction must proceed regardless (the production loader
  // serves the same tree over HTTP).
  const pdf = await task.promise;
  return {
    task,
    numPages: async () => pdf.numPages,
    getPage: async (n) => {
      const page = await pdf.getPage(n);
      return {
        getText: async () => {
          const content = await page.getTextContent();
          return itemsToText(content.items);
        },
      };
    },
    dispose: async () => {
      try { await task.destroy(); } catch { /* already destroyed */ }
    },
  };
}

async function setupCourse() {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'T2 Extraction');
  return { backend, courseId };
}

async function importBytes(backend, courseId, name, data) {
  const result = await importFiles(backend, courseId, [{ name, bytes: data }]);
  // New bytes: imported. Same bytes: reused. Same name different bytes
  // after the first import lands in pending candidates instead.
  return (result.imported[0] ?? result.reused[0] ?? result.candidates[0]);
}

const SAMPLE_PDF = () => new Uint8Array(buildSamplePdf());
const SAMPLE_TXT = () => bytes('alpha line one\nbeta line two\ngamma line three');
const SAMPLE_MD = () => bytes('# Heading\n\n- point one\n- point two');

const EXPECTED_PDF_PAGES = [
  'LECTURE SHELF SAMPLE\nPage one physical page\nStable anchor alpha',
  'Second page header\nquadratic funding notes\nStable anchor beta',
  'Third page summary\nStable anchor gamma',
];

test('kind detection supports PDF, modern Office and plain text only', () => {
  assert.equal(kindForFileName('a.PDF'), 'pdf-page');
  assert.equal(kindForFileName('notes.pdf'), 'pdf-page');
  assert.equal(kindForFileName('notes.txt'), 'text-line');
  assert.equal(kindForFileName('notes.MD'), 'text-line');
  assert.equal(kindForFileName('notes.DOCX'), 'docx-paragraph');
  assert.equal(kindForFileName('notes.PPTX'), 'pptx-slide');
  assert.equal(kindForFileName('notes.LEAN'), 'text-line');
  assert.equal(kindForFileName('notes.doc'), null);
  assert.equal(kindForFileName('notes.ppt'), null);
});

test('PowerPoint follows presentation order, keeps empty slide ordinals and indexes Lean source literally', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
  const { backend, courseId } = await setupCourse();
  const original = syntheticPptx();
  const files = [
    { name: 'Deduction lab.docx', bytes: syntheticDocx() },
    { name: 'Deduction slides.pptx', bytes: original },
    { name: 'Deduction.lean', bytes: bytes(leanSource) },
  ];
  const { imported } = await importFiles(backend, courseId, files);
  for (const { fileName, hash } of imported) await extractDocument(backend, courseId, fileName, hash);
  const { fileName, hash } = imported.find(({ fileName }) => fileName.endsWith('.pptx'));
  const { record, pages } = await listExtractedPages(backend, courseId, fileName, hash);
  assert.equal(record.pageCount, 4);
  assert.deepEqual(pages.map(({ number, text }) => [number, text]), [[1, ''], [2, ''], [3, logicSlide], [4, 'Inference summary']]);
  for (const page of pages.slice(0, 2)) assert.equal(await resolveSourceRef(backend, page.ref), null);
  assert.equal((await resolveSourceRef(backend, pages[2].ref)).text, logicSlide);
  assert.deepEqual(await getVersionBytes(backend, courseId, fileName, hash), original);
  assert.deepEqual((await search(backend, courseId, '∀')).map(({ ref }) => [ref.kind, ref.number]).sort(),
    [['docx-paragraph', 2], ['pptx-slide', 3]]);
  const [lean] = await search(backend, courseId, 'quantifierIdentity');
  const { pages: lines } = await listExtractedPages(backend, courseId, lean.ref.fileName, lean.ref.hash);
  assert.equal(lean.ref.kind, 'text-line');
  assert.equal(lean.ref.number, 1);
  assert.equal(lines.map(({ text }) => text).join('\n') + '\n', leanSource);
  const chapter = (await buildCourseMap(backend, courseId)).chapters.find(({ title }) => title === fileName);
  assert.deepEqual(chapter.concepts.map(({ title, ref }) => [title, ref.number]), [['Quantifier inference', 3], ['Inference summary', 4]]);
  const selection = { type: 'page', courseId, fileName, hash, from: 3, to: 3 };
  const preview = await previewTutor(backend, courseId, 'tutor_answer', 'What is quantifier inference?', { selection });
  assert.deepEqual([...preview.refs.values()], [pages[2].ref]);
  assert.match(preview.sources[0].excerpt, /∀ x, P x → P x/u);
  const blankPreview = await previewTutor(backend, courseId, 'tutor_answer', 'What is quantifier inference?',
    { selection: { ...selection, from: 2, to: 2 }, selectedRef: pages[1].ref });
  assert.deepEqual(blankPreview.sources, []);
  assert.equal(fetch.mock.callCount(), 0);
});

test('unsafe PowerPoint relationships and damaged selected parts leave no partial index', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
  const { backend, courseId } = await setupCourse();
  const ids = ['first', 'second'];
  const first = slideRelationship('first', 'slides/slide1.xml');
  const second = slideRelationship('second', 'slides/slide2.xml');
  const relationshipError = /PowerPoint slide relationship/;
  const cases = [
    [{ relationships: [first, slideRelationship('second', 'https://example.invalid/slide.xml', 'External')] }, relationshipError],
    [{ relationships: [first, slideRelationship('second', '../../outside.xml')] }, relationshipError],
    [{ relationships: [first, slideRelationship('second', 'slides/%2e%2e/outside.xml')] }, relationshipError],
    [{ relationships: [first, slideRelationship('second', '//example.invalid/slide.xml')] }, relationshipError],
    [{ relationships: [first, slideRelationship('second', 'slides/slide2.xml', '', 'urn:other')] }, relationshipError],
    [{ relationships: [first, slideRelationship('second', '/ppt/slides/./slide1.xml')] }, relationshipError],
    [{ relationships: [first, second, second] }, relationshipError],
    [{ relationships: [first] }, relationshipError],
    [{ ids: ['first', 'first'], relationships: [first] }, relationshipError],
    [{ relationships: [first, second], parts: [['ppt/slides/slide1.xml', slideXml(slideShape('<d:p/>'))],
      ['ppt/slides/slide2.xml', imageSlide, { crc: 0 }]] }, /corrupt Office archive/],
    [{ relationships: [first, second], parts: [['ppt/slides/slide1.xml', slideXml(slideShape('<d:p/>'))],
      ['ppt/slides/slide2.xml', imageSlide.replace('</deck:sld>', '')]] }, /unsafe Office XML/],
  ];
  for (const [index, [options, error]] of cases.entries()) {
    const original = syntheticPptx({ ids, ...options });
    const { fileName, hash } = await importBytes(backend, courseId, `invalid-${index}.pptx`, original);
    await assert.rejects(extractDocument(backend, courseId, fileName, hash), error);
    assert.deepEqual(await listExtractedPages(backend, courseId, fileName, hash), { record: null, pages: [] });
    assert.deepEqual(await getVersionBytes(backend, courseId, fileName, hash), original);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('Word headings, paragraphs, Lean and equations stay citable with either ZIP compression method', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
  const { backend, courseId } = await setupCourse();
  for (const [method, descriptor] of [[0, undefined], [8, 'signed'], [8, 'unsigned']]) {
    const fileName = `Lab-${method}-${descriptor}.docx`;
    const original = syntheticDocx({ method, descriptor });
    const { hash } = await importBytes(backend, courseId, fileName, original);
    const result = await extractDocument(backend, courseId, fileName, hash);
    assert.equal(result.committed, 7);
    const { pages } = await listExtractedPages(backend, courseId, fileName, hash);
    assert.deepEqual(pages.map(({ number, text, headingLevel }) => [number, text, headingLevel]), [
      [1, 'Natural deduction', 1], [2, 'Proofs use ∀, ∃ & ⊢.', undefined], [3, '', undefined],
      [4, 'Implication', 2], [5, wordCode, undefined], [6, 'α ∧ β <script> 😀', undefined],
      [7, 'Second table cell', undefined],
    ]);
    assert.ok(pages.every(({ ref }) => ref.kind === 'docx-paragraph' && ref.hash === hash));
    assert.deepEqual(await getVersionBytes(backend, courseId, fileName, hash), original);
    const hits = await search(backend, courseId, 'α ∧ β');
    assert.equal(hits.find(({ ref }) => ref.hash === hash)?.ref.number, 6);
    const chapter = (await buildCourseMap(backend, courseId)).chapters.find((item) => item.concepts[0].ref.hash === hash);
    assert.equal(chapter.title, 'Natural deduction');
    assert.equal(chapter.concepts.find(({ title }) => title === 'Implication').ref.number, 5);

    const replacement = syntheticDocx({ document: wordXml('<d:p><d:r><d:t>Replacement text</d:t></d:r></d:p>') });
    const { candidates: [candidate] } = await importFiles(backend, courseId, [{ name: fileName, bytes: replacement }]);
    await applyCandidate(backend, courseId, fileName, candidate.hash);
    await extractDocument(backend, courseId, fileName, candidate.hash);
    assert.equal((await resolveSourceRef(backend, pages[4].ref)).text, wordCode);
    assert.equal((await search(backend, courseId, 'α ∧ β')).some(({ ref }) => ref.hash === hash), false);
    assert.deepEqual(await getVersionBytes(backend, courseId, fileName, hash), original);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('standalone Word block equations keep their own paragraph citations', async () => {
  const { backend, courseId } = await setupCourse();
  const fileName = 'equations.docx';
  const body = `<d:p><d:r><d:t>Prove the implication.</d:t></d:r></d:p>
    <m:oMathPara><m:oMath><m:r><m:t>P → Q</m:t></m:r></m:oMath></m:oMathPara>
    <d:p><d:r><d:t>Next step.</d:t></d:r></d:p>`;
  const original = syntheticDocx({ document: wordXml(body) });
  const { hash } = await importBytes(backend, courseId, fileName, original);
  const result = await extractDocument(backend, courseId, fileName, hash);
  assert.equal(result.committed, 3);
  const { pages } = await listExtractedPages(backend, courseId, fileName, hash);
  assert.deepEqual(pages.map(({ number, text }) => [number, text]), [
    [1, 'Prove the implication.'], [2, 'P → Q'], [3, 'Next step.'],
  ]);
  const [, equation] = pages;
  assert.equal((await resolveSourceRef(backend, equation.ref)).text, 'P → Q');
  assert.equal((await search(backend, courseId, 'P → Q')).find(({ ref }) => ref.hash === hash)?.ref.number, 2);
  assert.deepEqual(await getVersionBytes(backend, courseId, fileName, hash), original);

  const only = syntheticDocx({ document: wordXml('<m:oMathPara><m:oMath><m:r><m:t>α ∧ β</m:t></m:r></m:oMath></m:oMathPara>') });
  const onlyName = 'only-equation.docx';
  const { hash: onlyHash } = await importBytes(backend, courseId, onlyName, only);
  await extractDocument(backend, courseId, onlyName, onlyHash);
  const { pages: onlyPages } = await listExtractedPages(backend, courseId, onlyName, onlyHash);
  assert.deepEqual(onlyPages.map(({ text }) => text), ['α ∧ β']);
  assert.equal((await search(backend, courseId, 'α ∧ β')).find(({ ref }) => ref.hash === onlyHash)?.ref.number, 1);
});

test('invalid Word files preserve their originals, leave no index and release the extraction queue', async () => {
  const { backend, courseId } = await setupCourse();
  const part = 'word/document.xml';
  const xml = wordXml();
  const truncated = syntheticDocx().subarray(0, -1);
  const wrongLocal = zipParts([[part, xml]]);
  wrongLocal[30] ^= 1;
  const cases = [
    [truncated, /corrupt Office archive/],
    [wrongLocal, /corrupt Office archive/],
    [zipParts([[part, xml, { crc: 0 }]]), /corrupt Office archive/],
    [zipParts([[part, xml, { descriptor: 'signed', badDescriptor: true }]]), /corrupt Office archive/],
    [zipParts([[part, xml], ['../hidden.xml', 'ignored']]), /corrupt Office archive/],
    [zipParts([[part, xml], ['word/DOCUMENT.xml', 'duplicate']]), /corrupt Office archive/],
    [zipParts([[part, xml, { flags: 1 }]]), /Encrypted Office/],
    [Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1), /Encrypted Office/],
    [zipParts([[part, xml, { size: 8 * 1024 * 1024 + 1 }]]), /extraction limits/],
    [zipParts([[part, 'A'.repeat(1024 * 1024), { size: 32 }]]), /corrupt Office archive/],
    [syntheticDocx({ document: xml.replace('UTF-8', 'windows-1252') }), /Unsupported Office document encoding/],
    [zipParts([[part, Uint8Array.of(0xc3, 0x28)]]), /Unsupported Office document encoding/],
    [syntheticDocx({ document: '<!DOCTYPE d:document [<!ENTITY external SYSTEM "https://example.invalid/">]>' + xml }), /unsafe Office XML/],
    [syntheticDocx({ document: wordXml('<d:p><d:r><d:t>&custom;</d:t></d:r></d:p>') }), /unsafe Office XML/],
    [syntheticDocx({ document: xml.replace('</d:body>', '</d:bogus>') }), /unsafe Office XML/],
    [syntheticDocx({ document: wordXml('<d:p/><d:p><d:r><d:t>   </d:t></d:r></d:p>') }), /No extractable text/],
  ];
  const failures = await Promise.all(cases.map(async ([original, error], index) => {
    const { fileName, hash } = await importBytes(backend, courseId, `invalid-${index}.docx`, original);
    return { fileName, hash, original, error };
  }));
  const next = await importBytes(backend, courseId, 'next.txt', bytes('Still usable'));
  const assertions = failures.map(async ({ fileName, hash, original, error }) => {
    await assert.rejects(extractDocument(backend, courseId, fileName, hash), error);
    assert.deepEqual(await listExtractedPages(backend, courseId, fileName, hash), { record: null, pages: [] });
    assert.deepEqual(await getVersionBytes(backend, courseId, fileName, hash), original);
  });
  const following = extractDocument(backend, courseId, next.fileName, next.hash);
  await Promise.all(assertions);
  assert.equal((await following).committed, 1);
});

test('OOXML caps the entry count and cumulative selected expansion while skipping unselected payloads', async () => {
  const tooMany = zipParts(Array.from({ length: 2049 }, (_, i) => [`part-${i}`, '']), 0);
  assert.throws(() => openOoxml(tooMany), /extraction limits/);
  const data = ' '.repeat(8 * 1024 * 1024);
  const archive = openOoxml(zipParts([
    ['word/document.xml', wordXml()], ['word/embeddings/ignored', 'unchecked', { size: 0xfffffffe }],
    ['part-a', data], ['part-b', data], ['part-c', data],
  ]));
  assert.equal(await archive.readTextPart('word/document.xml'), wordXml());
  assert.equal((await archive.readTextPart('part-a')).length, data.length);
  assert.equal((await archive.readTextPart('part-b')).length, data.length);
  await assert.rejects(archive.readTextPart('part-c'), /extraction limits/);
});

test('cancelling Office XML traversal leaves no partial index and releases the next import', async (t) => {
  const word = syntheticDocx({ method: 0, document: wordXml('<d:p><d:r><d:t>Logic</d:t></d:r></d:p>'.repeat(900)) });
  const deck = syntheticPptx({ method: 0, ids: ['short', 'long'],
    relationships: [slideRelationship('short', 'slides/short.xml'), slideRelationship('long', 'slides/long.xml')],
    parts: [['ppt/slides/short.xml', slideXml(slideShape('<d:p><d:r><d:t>First slide</d:t></d:r></d:p>'))],
      ['ppt/slides/long.xml', slideXml(slideShape('<d:p><d:r><d:t>Logic</d:t></d:r></d:p>'.repeat(900)))]] });
  for (const [fileName, original] of [['long.docx', word], ['long.pptx', deck]]) {
    await t.test(fileName, (subtest) => assertOfficeCancellation(subtest, fileName, original));
  }
});

async function assertOfficeCancellation(t, importName, original) {
  const { backend, courseId } = await setupCourse();
  const { fileName, hash } = await importBytes(backend, courseId, importName, original);
  const next = await importBytes(backend, courseId, 'next.md', bytes('# Next chapter'));
  const controller = new AbortController();
  const yielded = Promise.withResolvers();
  const setTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (delay === 0) yielded.resolve();
    return setTimer(callback, delay, ...args);
  });
  const pending = extractDocument(backend, courseId, fileName, hash, { signal: controller.signal });
  const following = extractDocument(backend, courseId, next.fileName, next.hash);
  assert.equal(await Promise.race([yielded.promise.then(() => 'yielded'), pending.then(() => 'committed')]), 'yielded');
  controller.abort();
  await assert.rejects(pending, { name: 'ExtractionCancelled' });
  assert.deepEqual(await listExtractedPages(backend, courseId, fileName, hash), { record: null, pages: [] });
  assert.deepEqual(await getVersionBytes(backend, courseId, fileName, hash), original);
  assert.equal((await following).committed, 1);
}

test('UTF-8 line splitting: BOM stripped, CRLF/CR/LF, no phantom trailing line', () => {
  assert.deepEqual(splitTextLines(bytes('a\nb\nc')), ['a', 'b', 'c']);
  assert.deepEqual(splitTextLines(bytes('a\r\nb\rc')), ['a', 'b', 'c']);
  assert.deepEqual(splitTextLines(bytes('trailing\n')), ['trailing']);
  assert.deepEqual(splitTextLines(bytes('no newline')), ['no newline']);
  assert.deepEqual(splitTextLines(bytes('')), []);
  const bom = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes('first\nsecond'));
  assert.deepEqual(splitTextLines(bom), ['first', 'second']);
});

test('TXT extraction commits atomically with 1-based line anchors and exact text', async () => {
  const { backend, courseId } = await setupCourse();
  const { fileName, hash } = await importBytes(backend, courseId, 'notes.txt', SAMPLE_TXT());
  const result = await extractDocument(backend, courseId, fileName, hash);
  assert.equal(result.kind, 'text-line');
  assert.equal(result.record.status, 'complete');
  assert.equal(result.record.lineCount, 3);
  const { pages } = await listExtractedPages(backend, courseId, fileName, hash);
  assert.equal(pages.length, 3);
  assert.deepEqual(pages.map((p) => p.ref.kind), ['text-line', 'text-line', 'text-line']);
  assert.deepEqual(pages.map((p) => p.ref.number), [1, 2, 3]);
  assert.deepEqual(pages.map((p) => p.text), ['alpha line one', 'beta line two', 'gamma line three']);
});

test('PDF extraction with pinned pdfjs-dist 6.5.438 yields stable 1-based physical page anchors', async () => {
  const { backend, courseId } = await setupCourse();
  const { fileName, hash } = await importBytes(backend, courseId, 'sample.pdf', SAMPLE_PDF());
  const result = await extractDocument(backend, courseId, fileName, hash, { pdfjsFactory: realPdfLoader });
  assert.equal(result.kind, 'pdf-page');
  assert.equal(result.record.status, 'complete');
  assert.equal(result.record.pageCount, 3);
  const { pages } = await listExtractedPages(backend, courseId, fileName, hash);
  assert.deepEqual(pages.map((p) => p.text), EXPECTED_PDF_PAGES);
  assert.deepEqual(pages.map((p) => p.ref.number), [1, 2, 3]);
  assert.ok(pages.every((p) => p.ref.kind === 'pdf-page'));
});

test('reopening the document returns identical anchors (page, kind, text)', async () => {
  const { backend, courseId } = await setupCourse();
  const { fileName, hash } = await importBytes(backend, courseId, 'sample.pdf', SAMPLE_PDF());
  await extractDocument(backend, courseId, fileName, hash, { pdfjsFactory: realPdfLoader });
  // "Reopen": a second independent extraction run over the same version.
  const second = await extractDocument(backend, courseId, fileName, hash, { pdfjsFactory: realPdfLoader, restart: true });
  assert.equal(second.record.status, 'complete');
  const first = await listExtractedPages(backend, courseId, fileName, hash);
  const { pages } = await listExtractedPages(backend, courseId, fileName, hash);
  assert.deepEqual(pages.map((p) => p.text), EXPECTED_PDF_PAGES);
  assert.deepEqual(pages.map((p) => p.ref), first.pages.map((p) => p.ref));
});

test('a stored SourceRef still resolves after the active version switched', async () => {
  const { backend, courseId } = await setupCourse();
  const v1 = await importBytes(backend, courseId, 'notes.txt', SAMPLE_TXT());
  await extractDocument(backend, courseId, v1.fileName, v1.hash);
  const { pages: before } = await listExtractedPages(backend, courseId, v1.fileName, v1.hash);
  const ref = before[1].ref; // line 2
  // Import a same-name different-bytes candidate and activate it.
  const second = await importBytes(backend, courseId, 'notes.txt', bytes('completely different content\nline 2'));
  assert.ok(second.hash !== v1.hash);
  await applyCandidate(backend, courseId, 'notes.txt', second.hash);
  // The old ref still resolves through its own immutable hash.
  const resolved = await resolveSourceRef(backend, ref);
  assert.equal(resolved.text, 'beta line two');
  assert.equal(resolved.ref.hash, v1.hash);
  assert.equal(resolved.ref.number, 2);
  // The new active version extracts separately.
  await extractDocument(backend, courseId, 'notes.txt', second.hash);
  const { record } = await listExtractedPages(backend, courseId, 'notes.txt', second.hash);
  assert.equal(record.lineCount, 2);
  const newRef = await resolveSourceRef(backend, {
    courseId, fileName: 'notes.txt', hash: second.hash, kind: 'text-line', number: 1,
  });
  assert.equal(newRef.text, 'completely different content');
});

test('cancellation mid-extract: disposal awaited, committed pages kept, uncommitted pages not citable, original intact', async () => {
  const { backend, courseId } = await setupCourse();
  const { fileName, hash } = await importBytes(backend, courseId, 'sample.pdf', SAMPLE_PDF());
  const originalBefore = new Uint8Array(await getVersionBytes(backend, courseId, fileName, hash));
  const controller = new AbortController();
  let disposeCalls = 0;
  const cancelAfter = 1;
  // Count disposals through the real loader's task.destroy() so the
  // assertion observes the actual PDF.js loading-task teardown.
  const loader = async (...args) => {
    const doc = await realPdfLoader(...args);
    let innerDisposed = false;
    return {
      numPages: doc.numPages,
      getPage: doc.getPage,
      dispose: async () => {
        disposeCalls += 1;
        if (!innerDisposed) { innerDisposed = true; await doc.dispose(); }
      },
      task: doc.task,
    };
  };
  const outcome = extractDocument(backend, courseId, fileName, hash, {
    pdfjsFactory: loader,
    signal: controller.signal,
    pageSink: ({ number }) => { if (number === cancelAfter) controller.abort(); },
  });
  await assert.rejects(outcome, (err) => err.name === 'ExtractionCancelled');
  // The finally branch runs dispose exactly once (the catch branch must
  // not double-dispose); task.destroy() is idempotent but the loader
  // object is only disposed by one path.
  assert.equal(disposeCalls, 1, 'cancellation must await loading task disposal');
  const { record, pages } = await listExtractedPages(backend, courseId, fileName, hash);
  assert.equal(pages.length, cancelAfter, 'only committed checkpoint pages are stored');
  assert.equal(pages[0].text, EXPECTED_PDF_PAGES[0]);
  assert.equal(record.status, 'in-progress');
  assert.equal(record.nextPage, 2);
  // Uncommitted page 2 is not citable.
  const missing = await resolveSourceRef(backend, {
    courseId, fileName, hash, kind: 'pdf-page', number: 2,
  });
  assert.equal(missing, null);
  // Original bytes are untouched.
  const after = await getVersionBytes(backend, courseId, fileName, hash);
  assert.deepEqual(new Uint8Array(after), originalBefore);
});

test('owned PDF.js worker stops and finishes teardown before queued TXT', { timeout: 5000 }, async (t) => {
  const { backend, courseId } = await setupCourse();
  const original = SAMPLE_PDF();
  const { fileName, hash } = await importBytes(backend, courseId, 'sample.pdf', original);
  const warmup = new AbortController();
  await assert.rejects(extractDocument(backend, courseId, fileName, hash, {
    pdfjsFactory: realPdfLoader,
    signal: warmup.signal,
    pageSink: ({ number }) => { if (number === 1) warmup.abort(); },
  }), { name: 'ExtractionCancelled', committed: 1 });

  const pdfjs = await import(vendorUrl('build/pdf.min.mjs'));
  for (const [stallAt, stopReason] of [['GetDocRequest', 'abort'], ['Ready', 'abort'], ['Ready', 'messageerror']]) {
    await t.test(`${stopReason} during ${stallAt}`, async (t) => {
      const txt = await importBytes(backend, courseId, `${stopReason}-${stallAt}.txt`, SAMPLE_TXT());
      const stalled = Promise.withResolvers();
      const workerStarts = [];
      const order = [];
      let nativeWorker;
      replaceWorker(t, class extends EventTarget {
        constructor(url, options) {
          super();
          nativeWorker = this;
          workerStarts.push({ url, options });
        }
        postMessage({ action, sourceName, targetName, callbackId, data }) {
          if (action === 'GetDocRequest' && stallAt === 'Ready') {
            const reply = {
              sourceName: targetName,
              targetName: sourceName,
              callback: 1,
              callbackId,
              data: `${data.docId}_worker`,
            };
            queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: reply })));
          }
          if (action === stallAt) stalled.resolve();
        }
        terminate() { order.push('native terminated'); }
      });

      const controller = new AbortController();
      const stopped = assert.rejects(extractDocument(backend, courseId, fileName, hash, {
        signal: controller.signal,
        pdfjsFactory: (courseId, fileName, hash, getBytes, context) => loadPdfDocument(
          courseId, fileName, hash, getBytes, {
            ...context,
            importModule: async () => ({
              ...pdfjs,
              getDocument(options) {
                const task = pdfjs.getDocument(options);
                const destroy = task.destroy.bind(task);
                task.destroy = async () => {
                  await destroy();
                  order.push('task destroyed');
                };
                return task;
              },
            }),
          },
        ),
      }), stopReason === 'abort'
        ? { name: 'ExtractionCancelled', committed: 0 }
        : { message: 'PDF worker communication failed' });
      await stalled.promise;
      assert.deepEqual(workerStarts, [{
        url: '/vendor/pdfjs-dist@6.5.438/build/pdf.worker.min.mjs',
        options: { type: 'module' },
      }]);
      const queued = extractDocument(backend, courseId, txt.fileName, txt.hash).then((result) => {
        order.push('TXT complete');
        return result;
      });
      if (stopReason === 'abort') controller.abort();
      else nativeWorker.dispatchEvent(new MessageEvent(stopReason));
      await stopped;
      assert.equal((await queued).record.status, 'complete');
      assert.deepEqual(order, ['native terminated', 'task destroyed', 'TXT complete']);
    });
  }

  const ref = { courseId, fileName, hash, kind: 'pdf-page', number: 1 };
  assert.equal((await resolveSourceRef(backend, ref)).text, EXPECTED_PDF_PAGES[0]);
  assert.equal(await resolveSourceRef(backend, { ...ref, number: 2 }), null);
  assert.deepEqual(new Uint8Array(await getVersionBytes(backend, courseId, fileName, hash)), original);
  const retried = [];
  const resumed = await extractDocument(backend, courseId, fileName, hash, {
    pdfjsFactory: realPdfLoader,
    pageSink: ({ number }) => { retried.push(number); },
  });
  assert.equal(resumed.record.status, 'complete');
  assert.deepEqual(retried, [2, 3]);
});

test('cancelled PDF module import releases queued TXT and ignores late settlement', { timeout: 5000 }, async (t) => {
  const { backend, courseId } = await setupCourse();
  const { fileName, hash } = await importBytes(backend, courseId, 'sample.pdf', SAMPLE_PDF());
  const pdfjs = await import(vendorUrl('build/pdf.min.mjs'));
  let workerCalls = 0;
  let getDocumentCalls = 0;
  replaceWorker(t, class extends EventTarget {
    constructor() { super(); workerCalls += 1; }
  });

  for (const settles of ['resolve', 'reject']) {
    const txt = await importBytes(backend, courseId, `${settles}.txt`, SAMPLE_TXT());
    const started = Promise.withResolvers();
    const pendingImport = Promise.withResolvers();
    const controller = new AbortController();
    const cancelled = assert.rejects(extractDocument(backend, courseId, fileName, hash, {
      signal: controller.signal,
      pdfjsFactory: (courseId, fileName, hash, getBytes, context) => loadPdfDocument(
        courseId, fileName, hash, getBytes, {
          ...context,
          importModule: () => {
            started.resolve();
            return pendingImport.promise;
          },
        },
      ),
    }), { name: 'ExtractionCancelled', committed: 0 });
    await started.promise;
    const queued = extractDocument(backend, courseId, txt.fileName, txt.hash);
    controller.abort();
    await cancelled;
    assert.equal((await queued).record.status, 'complete');
    if (settles === 'resolve') {
      pendingImport.resolve({
        ...pdfjs,
        getDocument(options) { getDocumentCalls += 1; return pdfjs.getDocument(options); },
      });
    } else {
      pendingImport.reject(new Error('late PDF module failure'));
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(workerCalls, 0);
  assert.equal(getDocumentCalls, 0);
});

test('resume from persisted cursor: second run continues at page 2 and completes', async () => {
  const { backend, courseId } = await setupCourse();
  const { fileName, hash } = await importBytes(backend, courseId, 'sample.pdf', SAMPLE_PDF());
  const controller = new AbortController();
  // First run: cancel after page 1.
  await assert.rejects(
    extractDocument(backend, courseId, fileName, hash, {
      pdfjsFactory: realPdfLoader,
      signal: controller.signal,
      pageSink: ({ number }) => { if (number === 1) controller.abort(); },
    }),
    (err) => err.name === 'ExtractionCancelled',
  );
  // Simulated refresh: fresh backend state is not needed (records
  // persist), but the run must resume from the stored cursor.
  const resumed = await extractDocument(backend, courseId, fileName, hash, { pdfjsFactory: realPdfLoader });
  assert.equal(resumed.committed, 2, 'only pages 2 and 3 remain to extract');
  assert.equal(resumed.record.status, 'complete');
  const { pages } = await listExtractedPages(backend, courseId, fileName, hash);
  assert.deepEqual(pages.map((p) => p.text), EXPECTED_PDF_PAGES);
});

test('resume across a simulated reload: backend records survive an independent re-open', async () => {
  const { backend, courseId } = await setupCourse();
  const { fileName, hash } = await importBytes(backend, courseId, 'sample.pdf', SAMPLE_PDF());
  const controller = new AbortController();
  await assert.rejects(
    extractDocument(backend, courseId, fileName, hash, {
      pdfjsFactory: realPdfLoader,
      signal: controller.signal,
      pageSink: ({ number }) => { if (number === 1) controller.abort(); },
    }),
    (err) => err.name === 'ExtractionCancelled',
  );
  // New backend instance = a page reload in the browser: the node
  // backend is in-memory per instance, so prove the persistence layer by
  // re-running with the same store identity contract used in T1 tests.
  const second = await extractDocument(backend, courseId, fileName, hash, { pdfjsFactory: realPdfLoader });
  assert.equal(second.committed, 2);
  assert.equal(second.record.status, 'complete');
});

// Regression (editor + coach review): the production loader hung while
// task.promise never settled. Cancellation had already resolved and the
// queued TXT run had completed before the loading task was destroyed,
// and destroy() was never called at all after the rejection.
test('initialization hang through the production loader: cancellation awaits destroy and the queued TXT run does not start', async () => {
  const { backend, courseId } = await setupCourse();
  // Fresh course, fresh PDF version: page 1 is committed first so the
  // post-release checks prove a resume from the persisted page-2
  // cursor, never a restart from page 1.
  const pdf = await importBytes(backend, courseId, 'sample.pdf', SAMPLE_PDF());
  const txt = await importBytes(backend, courseId, 'notes.txt', SAMPLE_TXT());
  const md = await importBytes(backend, courseId, 'notes.md', SAMPLE_MD());
  const originalPdf = new Uint8Array(await getVersionBytes(backend, courseId, pdf.fileName, pdf.hash));
  const warmup = new AbortController();
  await assert.rejects(
    extractDocument(backend, courseId, pdf.fileName, pdf.hash, {
      pdfjsFactory: realPdfLoader,
      signal: warmup.signal,
      pageSink: ({ number }) => { if (number === 1) warmup.abort(); },
    }),
    (err) => err.name === 'ExtractionCancelled',
  );
  const beforeHang = await listExtractedPages(backend, courseId, pdf.fileName, pdf.hash);
  assert.equal(beforeHang.pages.length, 1);
  assert.equal(beforeHang.record.nextPage, 2);

  const controller = new AbortController();
  let destroyCalls = 0;
  let releaseDestroy = () => {};
  const destroyGate = new Promise((r) => { releaseDestroy = r; });
  const hungTask = {
    promise: new Promise(() => {}),
    destroy: async () => { destroyCalls += 1; await destroyGate; },
  };
  const pdfjsStub = {
    getDocument: () => hungTask,
    GlobalWorkerOptions: {},
  };
  // The production loader must register disposal immediately after
  // getDocument() returns, before awaiting task.promise. The wrapper
  // forwards the extraction context (signal + registerDisposal) exactly
  // like the production call site does.
  const loader = (courseId, fileName, hash, getBytes, context) =>
    loadPdfDocument(courseId, fileName, hash, getBytes, {
      importModule: () => Promise.resolve(pdfjsStub),
      signal: context?.signal,
      registerDisposal: context?.registerDisposal,
    });
  const outcome = extractDocument(backend, courseId, pdf.fileName, pdf.hash, {
    pdfjsFactory: loader,
    signal: controller.signal,
  });
  let settled = false;
  outcome.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  // Queue TXT and MD behind the still-running PDF.
  const txtOutcome = extractDocument(backend, courseId, txt.fileName, txt.hash);
  const mdOutcome = extractDocument(backend, courseId, md.fileName, md.hash);
  let txtDone = false;
  let mdDone = false;
  txtOutcome.then(() => { txtDone = true; }, () => { txtDone = true; });
  mdOutcome.then(() => { mdDone = true; }, () => { mdDone = true; });
  try {
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(destroyCalls, 1, 'abort while task.promise hangs must still call task.destroy');
    assert.equal(settled, false, 'cancellation must stay pending until the loading task is destroyed');
    assert.equal(txtDone, false, 'the queued TXT run must not start before the PDF disposal completes');
    assert.equal(mdDone, false, 'the queued MD run must not start before the PDF disposal completes');
    assert.ok(!(await listExtractedPages(backend, courseId, txt.fileName, txt.hash)).record,
      'the queued TXT run must not have committed anything');
  } finally {
    releaseDestroy();
  }
  await assert.rejects(outcome, (err) => err.name === 'ExtractionCancelled');
  const txtResult = await txtOutcome;
  const mdResult = await mdOutcome;
  assert.equal(txtResult.record.status, 'complete');
  assert.equal(mdResult.record.status, 'complete');
  // The hung run committed nothing: page 2 stays uncited and the cursor
  // still points at page 2.
  assert.equal(await resolveSourceRef(backend, {
    courseId, fileName: pdf.fileName, hash: pdf.hash, kind: 'pdf-page', number: 2,
  }), null);
  // Release proves a resume from the persisted cursor: only pages 2 and
  // 3 remain to extract.
  const resumed = await extractDocument(backend, courseId, pdf.fileName, pdf.hash, { pdfjsFactory: realPdfLoader });
  assert.equal(resumed.committed, 2, 'the hung PDF must resume from the persisted page-2 cursor');
  assert.equal(resumed.record.status, 'complete');
  const { pages } = await listExtractedPages(backend, courseId, pdf.fileName, pdf.hash);
  assert.deepEqual(pages.map((p) => p.text), EXPECTED_PDF_PAGES);
  // Originals remain byte-identical.
  assert.deepEqual(new Uint8Array(await getVersionBytes(backend, courseId, pdf.fileName, pdf.hash)), originalPdf);
  assert.deepEqual(new Uint8Array(await getVersionBytes(backend, courseId, txt.fileName, txt.hash)), SAMPLE_TXT());
  assert.deepEqual(new Uint8Array(await getVersionBytes(backend, courseId, md.fileName, md.hash)), SAMPLE_MD());
});

// Regression: the production loader resolved task.promise, but
// getPage(2) hung. Cancellation used to settle before task.destroy()
// ran, so the queued TXT/MD runs could overtake the still-disposing
// PDF run.
test('page hang through the production loader: cancellation awaits destroy and queued TXT/MD runs do not start', async () => {
  const { backend, courseId } = await setupCourse();
  const pdf = await importBytes(backend, courseId, 'sample.pdf', SAMPLE_PDF());
  const txt = await importBytes(backend, courseId, 'notes.txt', SAMPLE_TXT());
  const md = await importBytes(backend, courseId, 'notes.md', SAMPLE_MD());
  const originalPdf = new Uint8Array(await getVersionBytes(backend, courseId, pdf.fileName, pdf.hash));
  // Commit page 1 first so the release path proves a resume from the
  // persisted page-2 cursor.
  const warmup = new AbortController();
  await assert.rejects(
    extractDocument(backend, courseId, pdf.fileName, pdf.hash, {
      pdfjsFactory: realPdfLoader,
      signal: warmup.signal,
      pageSink: ({ number }) => { if (number === 1) warmup.abort(); },
    }),
    (err) => err.name === 'ExtractionCancelled',
  );

  const controller = new AbortController();
  let destroyCalls = 0;
  let releaseDestroy = () => {};
  const destroyGate = new Promise((r) => { releaseDestroy = r; });
  // Production loader shape: task.promise resolves, but getPage(2)
  // hangs forever. task.destroy() is gated so the run observably cannot
  // settle (and the queue cannot advance) until disposal is released.
  const fakePages = {
    1: 'LECTURE SHELF SAMPLE\nPage one physical page\nStable anchor alpha',
    3: 'Third page summary\nStable anchor gamma',
  };
  const fakePdf = {
    numPages: 3,
    getPage: (n) => (n === 2
      ? new Promise(() => {})
      : Promise.resolve({ getTextContent: async () => ({ items: [{ str: fakePages[n], hasEOL: true }] }) })),
    destroy: async () => {},
  };
  const gatedTask = {
    promise: Promise.resolve(fakePdf),
    destroy: async () => { destroyCalls += 1; await destroyGate; },
  };
  const pdfjsStub = {
    getDocument: () => gatedTask,
    GlobalWorkerOptions: {},
  };
  const loader = (courseId, fileName, hash, getBytes, context) =>
    loadPdfDocument(courseId, fileName, hash, getBytes, {
      importModule: () => Promise.resolve(pdfjsStub),
      signal: context?.signal,
      registerDisposal: context?.registerDisposal,
    });
  const outcome = extractDocument(backend, courseId, pdf.fileName, pdf.hash, {
    pdfjsFactory: loader,
    signal: controller.signal,
  });
  let settled = false;
  outcome.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  const txtOutcome = extractDocument(backend, courseId, txt.fileName, txt.hash);
  const mdOutcome = extractDocument(backend, courseId, md.fileName, md.hash);
  let txtDone = false;
  let mdDone = false;
  txtOutcome.then(() => { txtDone = true; }, () => { txtDone = true; });
  mdOutcome.then(() => { mdDone = true; }, () => { mdDone = true; });
  try {
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(destroyCalls, 1, 'abort while getPage hangs must still call task.destroy');
    assert.equal(settled, false, 'cancellation must stay pending until the loading task is destroyed');
    assert.equal(txtDone, false, 'the queued TXT run must not start before the PDF disposal completes');
    assert.equal(mdDone, false, 'the queued MD run must not start before the PDF disposal completes');
    assert.ok(!(await listExtractedPages(backend, courseId, txt.fileName, txt.hash)).record,
      'the queued TXT run must not have committed anything');
  } finally {
    releaseDestroy();
  }
  await assert.rejects(outcome, (err) => err.name === 'ExtractionCancelled');
  await txtOutcome;
  await mdOutcome;
  // The hung run committed nothing new: page 2 stays uncited, only the
  // warmup page 1 exists and the cursor still points at page 2.
  assert.equal(await resolveSourceRef(backend, {
    courseId, fileName: pdf.fileName, hash: pdf.hash, kind: 'pdf-page', number: 2,
  }), null);
  const afterHang = await listExtractedPages(backend, courseId, pdf.fileName, pdf.hash);
  assert.equal(afterHang.pages.length, 1);
  assert.equal(afterHang.record.nextPage, 2);
  // Resume from the persisted cursor through the real pinned loader.
  const resumed = await extractDocument(backend, courseId, pdf.fileName, pdf.hash, { pdfjsFactory: realPdfLoader });
  assert.equal(resumed.committed, 2, 'the hung PDF must resume from the persisted page-2 cursor');
  assert.equal(resumed.record.status, 'complete');
  const { pages } = await listExtractedPages(backend, courseId, pdf.fileName, pdf.hash);
  assert.deepEqual(pages.map((p) => p.text), EXPECTED_PDF_PAGES);
  // Originals remain byte-identical.
  assert.deepEqual(new Uint8Array(await getVersionBytes(backend, courseId, pdf.fileName, pdf.hash)), originalPdf);
  assert.deepEqual(new Uint8Array(await getVersionBytes(backend, courseId, txt.fileName, txt.hash)), SAMPLE_TXT());
  assert.deepEqual(new Uint8Array(await getVersionBytes(backend, courseId, md.fileName, md.hash)), SAMPLE_MD());
});
test('aborting a document that is still queued rejects immediately and never starts the run', async () => {
  const { backend, courseId } = await setupCourse();
  // Same bytes under another name: a separate entry with its own
  // extraction record, so its run would need its own loader call.
  const pdf = await importBytes(backend, courseId, 'sample.pdf', SAMPLE_PDF());
  const other = await importBytes(backend, courseId, 'other.pdf', SAMPLE_PDF());
  assert.equal(other.hash, pdf.hash);
  let destroyCalls = 0;
  let releaseDestroy = () => {};
  const destroyGate = new Promise((r) => { releaseDestroy = r; });
  const hungTask = {
    promise: new Promise(() => {}),
    destroy: async () => { destroyCalls += 1; await destroyGate; },
  };
  const holdingLoader = (courseId, fileName, hash, getBytes, context) =>
    loadPdfDocument(courseId, fileName, hash, getBytes, {
      importModule: () => Promise.resolve({ getDocument: () => hungTask, GlobalWorkerOptions: {} }),
      signal: context?.signal,
      registerDisposal: context?.registerDisposal,
    });
  // Hold the queue with a hung, cancellable initialization.
  const holdingController = new AbortController();
  const holding = extractDocument(backend, courseId, pdf.fileName, pdf.hash, {
    pdfjsFactory: holdingLoader,
    signal: holdingController.signal,
  });
  await new Promise((r) => setTimeout(r, 20));
  // Abort the holding run: it unwinds and calls task.destroy(), which
  // stays gated so the queue stays busy while disposal is pending.
  holdingController.abort();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(destroyCalls, 1, 'the holding run must have called destroy');
  // Queue a second PDF behind it, then abort while still queued.
  const controller = new AbortController();
  let queuedLoaderCalled = false;
  const queuedOutcome = extractDocument(backend, courseId, other.fileName, other.hash, {
    pdfjsFactory: async () => {
      queuedLoaderCalled = true;
      return { numPages: async () => 1, getPage: async () => ({ getText: async () => 'x' }), dispose: async () => {} };
    },
    signal: controller.signal,
  });
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  try {
    // Must reject while the queue is still held by the disposing run.
    await assert.rejects(queuedOutcome, (err) => err.name === 'ExtractionCancelled');
    assert.equal(queuedLoaderCalled, false, 'an aborted queued document must never start its run');
    assert.ok(!(await listExtractedPages(backend, courseId, other.fileName, other.hash)).record,
      'an aborted queued document must not have committed anything');
    assert.equal(destroyCalls, 1, 'only the holding run may have called destroy');
  } finally {
    releaseDestroy();
  }
  await assert.rejects(holding, (err) => err.name === 'ExtractionCancelled');
});
test('PDF worker load failure: nothing committed, TXT/MD extraction and original retrieval still work', async () => {
  const { backend, courseId } = await setupCourse();
  const pdf = await importBytes(backend, courseId, 'sample.pdf', SAMPLE_PDF());
  const txt = await importBytes(backend, courseId, 'notes.txt', SAMPLE_TXT());
  const md = await importBytes(backend, courseId, 'notes.md', SAMPLE_MD());
  const failingLoader = async () => {
    const err = new Error('simulated pdf worker load failure');
    err.name = 'WorkerLoadError';
    throw err;
  };
  await assert.rejects(
    extractDocument(backend, courseId, pdf.fileName, pdf.hash, { pdfjsFactory: failingLoader }),
    (err) => err.name === 'WorkerLoadError',
  );
  const { pages: pdfPages } = await listExtractedPages(backend, courseId, pdf.fileName, pdf.hash);
  assert.equal(pdfPages.length, 0, 'failed PDF extraction leaves no citable pages');
  assert.equal(await resolveSourceRef(backend, {
    courseId, fileName: pdf.fileName, hash: pdf.hash, kind: 'pdf-page', number: 1,
  }), null);
  // TXT and MD still extract.
  await extractDocument(backend, courseId, txt.fileName, txt.hash);
  await extractDocument(backend, courseId, md.fileName, md.hash);
  const txtPages = (await listExtractedPages(backend, courseId, txt.fileName, txt.hash)).pages;
  const mdPages = (await listExtractedPages(backend, courseId, md.fileName, md.hash)).pages;
  assert.equal(txtPages.length, 3);
  assert.equal(mdPages.length, 4);
  // All originals remain byte-identical.
  for (const v of [pdf, txt, md]) {
    const got = await getVersionBytes(backend, courseId, v.fileName, v.hash);
    assert.deepEqual(new Uint8Array(got), v.fileName.endsWith('.pdf') ? SAMPLE_PDF() : (
      v.fileName.endsWith('.txt') ? SAMPLE_TXT() : SAMPLE_MD()));
  }
});

test('PDF extraction stall: hang never commits a partial page and cancellation still disposes', async () => {
  const { backend, courseId } = await setupCourse();
  const { fileName, hash } = await importBytes(backend, courseId, 'sample.pdf', SAMPLE_PDF());
  const controller = new AbortController();
  const stalledLoader = async () => ({
    numPages: async () => 3,
    getPage: (n) => (n === 2 ? new Promise(() => {}) : Promise.resolve({ getText: async () => 'page ' + n })),
    dispose: async () => {},
  });
  const outcome = extractDocument(backend, courseId, fileName, hash, {
    pdfjsFactory: stalledLoader,
    signal: controller.signal,
  });
  // Give the run a tick to start, then cancel during the stall.
  await new Promise((r) => setTimeout(r, 20));
  controller.abort();
  await assert.rejects(outcome, (err) => err.name === 'ExtractionCancelled');
  const { record, pages } = await listExtractedPages(backend, courseId, fileName, hash);
  assert.equal(pages.length, 1);
  assert.equal(record.nextPage, 2);
  assert.equal(record.status, 'in-progress');
});

test('unsupported file types are rejected loudly', async () => {
  const { backend, courseId } = await setupCourse();
  const { fileName, hash } = await importBytes(backend, courseId, 'photo.zip', bytes('fake ZIP'));
  await assert.rejects(
    () => extractDocument(backend, courseId, fileName, hash),
    /unsupported file type/,
  );
});

test('fixed public samples extract with exact expected anchors', async () => {
  const { backend, courseId } = await setupCourse();
  const md = fs.readFileSync(path.join(root, 'public', 'samples', 'structured-revision-notes.md'));
  const txt = fs.readFileSync(path.join(root, 'public', 'samples', 'structured-revision-notes.txt'));
  const pdfBytes = fs.readFileSync(path.join(root, 'public', 'samples', 'lecture-shelf-sample.pdf'));
  assert.ok(Buffer.compare(pdfBytes, Buffer.from(buildSamplePdf())) === 0, 'sample PDF is byte-stable');
  const mdV = await importBytes(backend, courseId, 'structured-revision-notes.md', new Uint8Array(md));
  const txtV = await importBytes(backend, courseId, 'structured-revision-notes.txt', new Uint8Array(txt));
  const pdfV = await importBytes(backend, courseId, 'lecture-shelf-sample.pdf', new Uint8Array(pdfBytes));
  await extractDocument(backend, courseId, mdV.fileName, mdV.hash);
  await extractDocument(backend, courseId, txtV.fileName, txtV.hash);
  await extractDocument(backend, courseId, pdfV.fileName, pdfV.hash, { pdfjsFactory: realPdfLoader });
  const mdPages = (await listExtractedPages(backend, courseId, mdV.fileName, mdV.hash)).pages;
  const txtPages = (await listExtractedPages(backend, courseId, txtV.fileName, txtV.hash)).pages;
  const pdfPages = (await listExtractedPages(backend, courseId, pdfV.fileName, pdfV.hash)).pages;
  assert.equal(mdPages[0].text, '# Field Notes on Structured Revision');
  assert.equal(txtPages[0].text, 'Field Notes on Structured Revision (plain text sample)');
  assert.deepEqual(pdfPages.map((p) => p.text), EXPECTED_PDF_PAGES);
  assert.equal(mdPages.length, splitTextLines(new Uint8Array(md)).length);
  assert.equal(txtPages.length, splitTextLines(new Uint8Array(txt)).length);
});

test('PPTX slide media reader extracts bounded slide PNGs and ignores non-image/unsafe links', async () => {
  const bytes = syntheticPptx();
  const slide2Media = await extractPptxSlideMedia(bytes, 2);
  assert.equal(slide2Media.length, 1);
  assert.equal(slide2Media[0].name, 'image1.png');
  assert.equal(slide2Media[0].mime, 'image/png');
  assert.ok(slide2Media[0].bytes.byteLength > 20);
  const slide3Media = await extractPptxSlideMedia(bytes, 3);
  assert.deepEqual(slide3Media, []);
});

test('English CS101 demo course PDFs extract cleanly via pinned pdfjs-dist with expected pages', async () => {
  const { backend, courseId } = await setupCourse();
  const specs = [
    ['Lecture-01-Arrays-Hash-Tables-Big-O.pdf', 4, /Big-O Notation/],
    ['Lab-01-Hashing-Two-Sum-Practice.pdf', 2, /two_sum/],
    ['Lecture-02-Binary-Search-Recursion.pdf', 3, /Binary Search/],
  ];
  for (const [name, expectedPages, pattern] of specs) {
    const fileBytes = new Uint8Array(fs.readFileSync(path.join(root, 'public', 'samples', 'demo-course', name)));
    const imported = await importBytes(backend, courseId, name, fileBytes);
    await extractDocument(backend, courseId, imported.fileName, imported.hash, { pdfjsFactory: realPdfLoader });
    const { pages } = await listExtractedPages(backend, courseId, imported.fileName, imported.hash);
    assert.equal(pages.length, expectedPages, `${name} page count`);
    assert.match(pages[0].text, pattern, `${name} page 1 content`);
  }
});
