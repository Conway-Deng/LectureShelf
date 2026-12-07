import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveObjectURL } from 'node:buffer';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { createBackend } from './backend/node-backend.mjs';
import { applyCandidate, ensureCourse, importFiles, listCourseEntries, listCourses, listVersions, removeMaterial } from '../src/shelf-import.mjs';
import { versionKeyFor } from '../src/shelf-core.mjs';
import * as extractApi from '../src/shelf-extract.mjs';
import { tutorEvidenceAnswer, tutorResult } from '../src/shelf-tutor-contract.mjs';
import { buildSamplePdf } from '../scripts/make-sample-pdf.mjs';
import { syntheticDocx, wordCode, wordXml } from './fixtures/synthetic-docx.mjs';
import { imageSlide, leanSource, logicSlide, slideRelationship, slideShape, slideXml, syntheticPptx } from './fixtures/synthetic-pptx.mjs';

const enc = new TextEncoder();
const workspaceHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const importCopyLabels = ['choose-files', 'import-formats', 'import-skipped-hint'].map((id) => {
  const [, label] = workspaceHtml.match(new RegExp(`id="${id}"[^>]* data-copy>([^<]+)<`));
  return [id, label];
});

// The study adapter delegates to these live globals so tests can
// substitute real module functions (course map failure path) and
// always restore them.
const studyModule = await import('../src/shelf-study.mjs');
globalThis.selectionTestStudyLocation = studyModule.studyLocation;
globalThis.selectionTestAppendAttempt = studyModule.appendAttempt;
globalThis.selectionTestListAttempts = studyModule.listAttempts;
globalThis.selectionTestBuildCourseMap = studyModule.buildCourseMap;
globalThis.selectionTestConfirmAttempt = studyModule.confirmAttempt;
globalThis.selectionTestStudyProgress = studyModule.studyProgress;
const bytesOf = (s) => enc.encode(s);
const SAMPLE_PDF = () => new Uint8Array(buildSamplePdf());
const SAMPLE_TXT = () => bytesOf('alpha line one\nbeta line two\ngamma line three');
const SAMPLE_MD = () => bytesOf('# Heading\n\n- point one\n- point two');
const EXPECTED_PDF_PAGES = [
  'LECTURE SHELF SAMPLE\nPage one physical page\nStable anchor alpha',
  'Second page header\nquadratic funding notes\nStable anchor beta',
  'Third page summary\nStable anchor gamma',
];

// Real pdf.js 6.5.438 module + worker loaded directly from the pinned
// in-repo vendor tree (public/vendor/pdfjs-dist@6.5.438) over file:
// URLs: no network, no install, and no Git-ignored test/.tmp cache,
// matching the production loader contract (private data copy, same
// cMap/font asset base) and the exact assets the build ships.

// Node 24.18 ships Uint8Array.prototype.toHex behind --js-base-64;
// the pinned pdf.js worker hashes originals with it. This minimal,
// test-only polyfill keeps this suite hermetic on the default runtime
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

const root = fs.realpathSync('.');
const vendorDir = path.join(root, 'public', 'vendor', 'pdfjs-dist@6.5.438');
const vendorUrl = (rel) => 'file:///' + path.join(vendorDir, rel).replaceAll('\\', '/');
let pdfjsModule = null;
async function getPdfjs() {
  if (!pdfjsModule) {
    pdfjsModule = await import(vendorUrl('build/pdf.mjs'));
    pdfjsModule.GlobalWorkerOptions.workerSrc = vendorUrl('build/pdf.worker.mjs');
  }
  return pdfjsModule;
}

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
  const pdf = await task.promise;
  return {
    task,
    numPages: async () => pdf.numPages,
    getPage: async (n) => {
      const page = await pdf.getPage(n);
      return {
        getText: async () => {
          const content = await page.getTextContent();
          return extractApi.itemsToText(content.items);
        },
      };
    },
    dispose: async () => {
      try { await task.destroy(); } catch { /* already destroyed */ }
    },
  };
}

function realExtractDocument(backend, courseId, fileName, hash, options) {
  const opts = { ...options };
  if (extractApi.kindForFileName(fileName) === 'pdf-page') {
    opts.pdfjsFactory = realPdfLoader;
  }
  return extractApi.extractDocument(backend, courseId, fileName, hash, opts);
}

// A PDF loader whose initialization never settles, mimicking a stalled
// PDF worker for UI degradation checks.
function stallingPdfLoader() {
  return {
    numPages: async () => 3,
    getPage: async () => ({ getText: async () => 'never reached' }),
    dispose: async () => {},
  };
}

function rowsOf(entryList) {
  return entryList.children.filter((child) => child.className === 'entry');
}

function rowFor(entryList, fileName) {
  return rowsOf(entryList).find((row) => row.dataset.fileName === fileName);
}

function pageItemsOf(row) {
  return row.querySelector('.page-list').children
    .filter((child) => child.className === 'page-item');
}

function openButtonsOf(row) {
  const items = pageItemsOf(row);
  // Buttons carry a space-separated class list ("secondary page-open"),
  // so match the token, not the whole className.
  const hasPageOpen = (node) => typeof node.className === 'string'
    && node.className.split(/\s+/).includes('page-open');
  const buttons = items.map((item) => item.children.find(hasPageOpen));
  return buttons;
}

function refDetailsOf(row) {
  return row.querySelector('.page-list').children
    .filter((child) => child.className === 'ref-detail');
}

async function mockOriginalPdf(_courseId, _fileName, _hash, readBytes) {
  await readBytes();
  return {
    numPages: async () => 3,
    renderPage: async (number, canvas) => { canvas.dataset.page = String(number); },
  };
}

const fetchMocks = new WeakMap();
const courseStores = new WeakMap();

async function openApp(t, backend, fetchResponse = async () => ({ ok: false }), loadOriginal = mockOriginalPdf, {realBrowser=false, extractor=extractApi.extractDocument}={}) {
  const appUrl = new URL('../src/main.js', import.meta.url);
  appUrl.searchParams.set('test', t.name);
  // A fresh module URL per openApp() call: the app module holds
  // module-level UI state, so a second open within one test must never
  // reuse the first instance's state.
  openApp.instances = (openApp.instances ?? 0) + 1;
  appUrl.searchParams.set('instance', String(openApp.instances));
  const fakeAdapter = 'data:text/javascript,export const createIndexedDBBackend = () => globalThis.selectionTestBackend';
  // The extract adapter re-exports the real API from the app's live
  // globals so individual tests can temporarily substitute
  // selectionTestExtractDocument (fake PDF loaders) and always restore
  // it in t.after().
  const extractAdapter = 'data:text/javascript,' + encodeURIComponent(
    'export function kindForFileName(f) { return globalThis.selectionTestKindForFileName(f); }'
      + 'export function sourceUnit(k) { return globalThis.selectionTestSourceUnit(k); }'
      + 'export function listExtractedPages(b, c, f, h) { return globalThis.selectionTestListExtractedPages(b, c, f, h); }'
      + 'export function resolveSourceRef(b, r) { return globalThis.selectionTestResolveSourceRef(b, r); }'
      + 'export function splitTextLines(bytes) { return globalThis.selectionTestSplitTextLines(bytes); }'
      + 'export function loadPdfDocument(...args) { return globalThis.selectionTestLoadPdfDocument(...args); }'
      + 'export function extractDocument(b, c, f, h, o) { return globalThis.selectionTestExtractDocument(b, c, f, h, o); }',
  );
  const studyAdapter = 'data:text/javascript,' + encodeURIComponent(
    'export const studyLocation = (r) => globalThis.selectionTestStudyLocation(r);'
      + 'export function appendAttempt(b, c, a) { return globalThis.selectionTestAppendAttempt(b, c, a); }'
      + 'export function listAttempts(...args) { return globalThis.selectionTestListAttempts(...args); }'
      + 'export function confirmAttempt(...args) { return globalThis.selectionTestConfirmAttempt(...args); }'
      + 'export function studyProgress(...args) { return globalThis.selectionTestStudyProgress(...args); }'
      + 'export function buildCourseMap(...args) { return globalThis.selectionTestBuildCourseMap(...args); }',
  );
  const courseStoreAdapter = 'data:text/javascript,export const createCourseStore = () => globalThis.selectionTestCourseStore';
  if (!courseStores.has(backend)) {
    const rows = new Map();
    const key = (...parts) => JSON.stringify(parts);
    courseStores.set(backend, {
      async load(courseId) { return [...rows.values()].filter(row => row.courseId === courseId); },
      async put(courseId, type, id, value) { rows.set(key(courseId, type, id), structuredClone({ courseId, type, id, value })); },
      async remove(courseId, type, id) { rows.delete(key(courseId, type, id)); },
      async deleteCourse(courseId) {
        for (const [id, row] of rows) if (row.courseId === courseId) rows.delete(id);
      },
    });
  }
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './shelf-course-store.mjs') {
        return { url: courseStoreAdapter, format: 'module', shortCircuit: true };
      }
      if (context.parentURL === appUrl.href) {
        if (specifier === './shelf-indexeddb.mjs') {
          return { url: fakeAdapter, shortCircuit: true };
        }
        if (specifier === './shelf-extract.mjs') {
          return { url: extractAdapter, shortCircuit: true };
        }
        if (specifier === './shelf-study.mjs') {
          return { url: studyAdapter, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
  });
  const elements = new Map();
  const downloads = [];
  function element(tag) {
    const matches = new Map();
    const attributes = new Map();
    let candidateButtons;
    return {
      hidden: true,
      style: {},
      value: '',
      handlers: {},
      children: [],
      dataset: {},
      setAttribute(name, value) { attributes.set(name, value); },
      removeAttribute(name) { attributes.delete(name); },
      getAttribute(name) { return attributes.get(name); },
      focus() { globalThis.document.activeElement = this; },
      contains(node) {
        for (let current = node; current; current = current.parent) if (current === this) return true;
        return false;
      },
      addEventListener(name, handler) { this.handlers[name] = handler; },
      replaceChildren() { this.children = []; },
      append(...children) {
        for (const child of children) {
          child.parent = this;
          this.children.push(child);
        }
      },
      after(child) { this.children.push(child); },
      querySelector(selector) {
        if (!matches.has(selector)) matches.set(selector, element());
        return matches.get(selector);
      },
      querySelectorAll(selector) {
        if (selector !== 'button') throw Error('Unexpected test selector: ' + selector);
        candidateButtons ??= [...String(this.innerHTML ?? '').matchAll(/<button\b([^>]*)>/g)].map(([, attrs]) => {
          const button = element('button');
          button.parent = this;
          const hash = attrs.match(/\bdata-hash="([^"]+)"/);
          if (hash) button.dataset.hash = hash[1];
          return button;
        });
        return candidateButtons;
      },
      click() {
        if (tag === 'a') {
          // Record the download name alongside the blob so assertions
          // can key by file name.
          const blob = resolveObjectURL(this.href);
          downloads.push({ name: this.download, blob });
          return;
        }
        const event = { currentTarget: this };
        const pending = this.handlers.click(event);
        event.currentTarget = null;
        return pending;
      },
      remove() {
        const parent = this.parent ?? globalThis.document.body;
        if (parent && Array.isArray(parent.children)) {
          parent.children = parent.children.filter((child) => child !== this);
        }
      },
    };
  }
  function get(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  const languageLabel = element('span');
  languageLabel.textContent = 'Language';
  const copyLabels = [['nav-courses', 'My courses'], ['nav-import', 'Import'], ['nav-study', 'Study Space'], ['nav-progress', 'Progress'],
    ['study-browse-label', 'Browse course materials'],
    ['import-review-versions', 'Review pending versions'], ...importCopyLabels];
  for (const [id, label] of copyLabels) {
    get(id).textContent = label;
  }
  globalThis.document = { getElementById: get, createElement: element, body: element(),
    documentElement: element('html'), querySelectorAll: () => [languageLabel, ...copyLabels.map(([id]) => get(id))] };
  if (realBrowser) {
    const previousWindow=globalThis.window;
    globalThis.window={};
    t.after(()=>{if(previousWindow===undefined)delete globalThis.window;else globalThis.window=previousWindow;});
    globalThis.document.createTextNode = text => ({textContent:text});
  }
  get('folder-input').webkitdirectory = true;
  globalThis.selectionTestBackend = backend;
  globalThis.selectionTestCourseStore = courseStores.get(backend);
  globalThis.selectionTestKindForFileName = extractApi.kindForFileName;
  globalThis.selectionTestSourceUnit = extractApi.sourceUnit;
  globalThis.selectionTestListExtractedPages = extractApi.listExtractedPages;
  globalThis.selectionTestResolveSourceRef = extractApi.resolveSourceRef;
  globalThis.selectionTestSplitTextLines = extractApi.splitTextLines;
  globalThis.selectionTestLoadPdfDocument = loadOriginal;
  globalThis.selectionTestExtractDocument = extractor;
  const fetchMock = fetchMocks.get(t);
  if (fetchMock) {
    fetchMock.mock.mockImplementation(fetchResponse);
  } else {
    fetchMocks.set(t, t.mock.method(globalThis, 'fetch', fetchResponse));
  }
  t.after(() => {
    hook.deregister();
    delete globalThis.document;
    delete globalThis.selectionTestBackend;
    delete globalThis.selectionTestCourseStore;
    delete globalThis.selectionTestKindForFileName;
    delete globalThis.selectionTestSourceUnit;
    delete globalThis.selectionTestListExtractedPages;
    delete globalThis.selectionTestResolveSourceRef;
    delete globalThis.selectionTestSplitTextLines;
    delete globalThis.selectionTestLoadPdfDocument;
    delete globalThis.selectionTestExtractDocument;
  });
  const app = get('app');
  const ready = Promise.withResolvers();
  let hidden = app.hidden;
  Object.defineProperty(app, 'hidden', {
    get: () => hidden,
    set(value) {
      hidden = value;
      if (value === false) ready.resolve();
    },
  });
  const { readCurrentImportBatch } = await import(appUrl);
  let timer;
  try {
    await Promise.race([ready.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('App did not initialize: ' + (get('app-error').textContent ?? 'no UI error'))), 3000);
    })]);
  } finally {
    clearTimeout(timer);
  }
  assert.equal(app.hidden, false);
  return { get, downloads, readCurrentImportBatch };
}

test('reopening the app restores the original fetch when the UI fixture ends', async (t) => {
  const originalFetch = globalThis.fetch;
  await t.test('open two app instances in the same fixture', async (fixture) => {
    const backend = await createBackend();
    await openApp(fixture, backend);
    await openApp(fixture, backend);
  });
  assert.equal(globalThis.fetch, originalFetch);
});

test('Example imports both demo courses and their real PDF pages once', async t => {
  const backend = await createBackend();
  const requests = [];
  const fetchSample = async url => {
    if (!url.startsWith('/samples/demo-course/') || !url.endsWith('.pdf')) return new Response(null,{status:404});
    requests.push(url);
    return new Response(fs.readFileSync(path.join(root,'public',url)));
  };
  const {get} = await openApp(t,backend,fetchSample);
  globalThis.selectionTestExtractDocument = realExtractDocument;
  await get('auth-demo-quick').click();
  await get('auth-demo-quick').click();
  const courses = await listCourses(backend);
  assert.equal(courses.length,2);
  assert.deepEqual(courses.map(course=>course.name).sort(),['CS101 · Algorithms & Data Structures','LOGIC101 · Introduction to Formal Logic']);
  assert.equal(requests.length,5);
  const logic = courses.find(course=>course.name.startsWith('LOGIC101'));
  const {createCourseReview}=await import('../src/shelf-course-review.mjs');
  const queue=await createCourseReview({storage:courseStores.get(backend)}).queue(await studyModule.buildCourseMap(backend,logic.id));
  assert.ok(queue.dueCount>=1);
  const files = await listCourseEntries(backend,logic.id);
  assert.equal(files.length,2);
  for (const {fileName,activeHash} of files) {
    const {pages} = await extractApi.listExtractedPages(backend,logic.id,fileName,activeHash);
    assert.equal(pages.length,2);
    assert.match(pages[1].text,/creativecommons\.org\/licenses\/by\/4\.0/);
  }
});

test('refreshing an existing Example adds only the missing course and preserves existing courses and files', async t => {
  const backend = await createBackend();
  const {courseId:oldId} = await ensureCourse(backend,'CS101 · 算法与数据结构（英文完整示范课）');
  const {courseId:personalId} = await ensureCourse(backend,'My own course');
  await importFiles(backend,oldId,[{name:'Existing notes.txt',bytes:bytesOf('Existing local data')}]);
  const local = new Map([['lectureshelf:demo-session:v1',JSON.stringify({email:'example@123.com',name:'Example'})]]);
  const original = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:k=>local.get(k)??null,setItem:(k,v)=>local.set(k,v),removeItem:k=>local.delete(k)}});
  t.after(()=>{if(original)Object.defineProperty(globalThis,'localStorage',original);else delete globalThis.localStorage;});
  const requested = [];
  await openApp(t,backend,async url=>{
    if (!url.startsWith('/samples/demo-course/') || !url.endsWith('.pdf')) return new Response(null,{status:404});
    requested.push(url);
    return new Response(fs.readFileSync(path.join(root,'public',url)));
  },mockOriginalPdf,{realBrowser:true,extractor:realExtractDocument});
  // Startup opens the workspace before the background demo seeding finishes.
  for (let attempt=0;attempt<120;attempt++) {
    const logic=(await listCourses(backend)).find(({name})=>name.startsWith('LOGIC101'));
    if(logic&&(await courseStores.get(backend).load(logic.id)).some(row=>row.type==='demo-progress-v1'))break;
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  const courses = await listCourses(backend);
  assert.equal(courses.length,3);
  assert.equal(courses.find(course=>course.name.startsWith('CS101')).id,oldId);
  assert.ok(courses.some(course=>course.id===personalId));
  assert.deepEqual((await listCourseEntries(backend,oldId)).map(file=>file.fileName),['Existing notes.txt']);
  assert.equal(requested.length,2);
  assert.ok(requested.every(url=>url.includes('/Logic-')));
});

function chooseDestination(get, courseId, name = '') {
  get('import-course').value = courseId ?? 'new';
  get('import-name').value = name;
  get('import-course').handlers.change();
}

test('choosing a file shows a cited AI lesson, quiz and progress by learned topic', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Formal reasoning');
  const material = 'Lecture 1.txt';
  const quote = 'Conjunction requires both operands to be true.';
  const { imported: [{ hash }] } = await importFiles(backend, courseId, [{ name: material, bytes: bytesOf(quote) }]);
  await realExtractDocument(backend, courseId, material, hash);
  globalThis.confirm = () => true;
  t.after(() => { delete globalThis.confirm; });
  const requests = [];
  const { get } = await openApp(t, backend, async (url, request) => {
    if (url === '/api/local-study-session') return new Response(null, { status: 204 });
    if (url === '/api/course-organization/readiness') return Response.json({ status: 'ready' });
    if (url === '/api/course-organization/consent') return Response.json({ grant: crypto.randomUUID() });
    if (url !== '/api/course-organization') return new Response(null, { status: 404 });
    const input = JSON.parse(request.body);
    requests.push(input.study);
    const { schema, requestId, courseId, materialRevision, language } = input;
    const evidence = { sourceId: 's1', quote };
    const asking = input.study.operation === 'assistant';
    return Response.json({ schema, requestId, courseId, materialRevision, language, title: asking ? '' : 'Understanding conjunction',
      topics: asking ? [] : [{ title: 'Both operands', explanation: 'Test the left and right propositions individually.', translations: { en: { title: 'Both operands', explanation: 'Test the left and right propositions individually.' }, zh: { title: '两个操作数', explanation: '分别检查左右命题。' }, ms: { title: 'Kedua-dua operan', explanation: 'Semak setiap proposisi.' } }, evidence }],
      quiz: asking ? [] : [{ question: 'How many operands must be true?', options: ['Both', 'One', 'None'], correct: 0,
        explanation: 'Both are required.', evidence }], answer: asking ? 'Check both propositions.' : '', evidence: asking ? [evidence] : [] });
  });
  await courseCard(get, courseId).children[1].children[0].click();
  await get('study-file-list').children[0].children[0].click();
  assert.equal(get('lesson-title').textContent, material);
  assert.equal(get('original-reader').hidden, false);
  await get('lesson-knowledge').click();
  await get('lesson-run').click();
  assert.equal(get('lesson-title').textContent, 'Understanding conjunction', JSON.stringify([get('lesson-status').textContent, get('lesson-course-notice').textContent, requests]));
  const topic = () => get('lesson-topics').children[0];
  await topic().children[0].click();
  assert.equal(topic().children[1].hidden, false);
  assert.match(topic().children[1].children[1].children[0].textContent, /individually/u);
  await topic().children[1].children[0].children[1].click();
  assert.equal(topic().children[0].textContent, '两个操作数');
  assert.equal(requests.length, 1);
  await topic().children[1].children[0].children[0].click();
  await topic().children[1].children.at(-1).children.at(-1).click();
  const quiz = get('lesson-quiz').children[0];
  await quiz.children[1].children[0].click();
  assert.match(quiz.children[2].textContent, /Correct/u);
  assert.match(get('lesson-progress').children[0].textContent, /1\/1 AI topics studied/u);
  await topic().children[1].children.at(-1).children[1].click();
  for (let i = 0; i < 15 && get('lesson-bot-answer').children.length < 2; i++) await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 15 && !get('lesson-bot-stop').hidden; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests[1].topic, 'Both operands');
  assert.match(get('lesson-bot-answer').children[1].children[1].textContent, /Check both propositions/u);
  await get('lesson-bot-scope').click();
  get('lesson-bot-question').value = 'Can you explain why?';
  assert.equal(get('lesson-bot').open, true);
  await get('lesson-bot-form').handlers.submit({ preventDefault() {} });
  assert.deepEqual(requests[2].history, [{ question: requests[1].question, answer: 'Check both propositions.' }]);
  assert.deepEqual(get('lesson-bot-answer').children.map(({ dataset }) => dataset.role), ['learner', 'assistant', 'learner', 'assistant']);
  get('lesson-bot').open = true;
  get('lesson-bot-minimize').click();
  assert.equal(get('lesson-bot').open, false);
});

test('AI import enables automatic outline after indexing and puts AI knowledge points under the original file', async (t) => {
  const backend = await createBackend();
  const phrase = 'A proposition is a statement that can be true or false.';
  const actual = Promise.withResolvers();
  const { get } = await openApp(t, backend, async (url, request) => {
    if (url === '/api/local-study-session') return new Response(null, { status: 204 });
    if (url === '/api/course-organization/readiness') return Response.json({ status: 'ready' });
    if (url === '/api/course-organization/consent') return Response.json({ grant: crypto.randomUUID() });
    if (url !== '/api/course-organization') return new Response(null, { status: 404 });
    const { study, schema, requestId, courseId, materialRevision, language } = JSON.parse(request.body);
    actual.resolve(study.operation);
    return Response.json({ schema, requestId, courseId, materialRevision, language, title: 'Introduction to propositions',
      topics: [{ title: 'Truth values', explanation: 'A proposition can have either a true or false value.', translations: { en: { title: 'Truth values', explanation: 'A proposition can have either a true or false value.' }, zh: { title: '真值', explanation: '命题的真值可以是真或假。' }, ms: { title: 'Nilai kebenaran', explanation: 'Proposisi boleh benar atau palsu.' } },
        evidence: { sourceId: 's1', quote: phrase } }], quiz: [], answer: '', evidence: [] });
  });
  globalThis.selectionTestExtractDocument = realExtractDocument;
  globalThis.confirm = () => assert.fail('AI import is already the single confirmation');
  t.after(() => { delete globalThis.confirm; });
  const bytes = bytesOf(phrase);
  get('file-input').files = [{ name: 'Lecture 1.txt', arrayBuffer: async () => bytes.buffer }];
  get('file-input').handlers.change();
  chooseDestination(get, 'new', 'Formal reasoning');
  await get('import-confirm-ai').click();
  assert.match(get('lesson-course-notice').textContent, /materials analyzed|indexing/u);
  const operation = await Promise.race([actual.promise, new Promise((_, reject) => {
    const timeout = setTimeout(() => reject(new Error('Automatic outline did not run: ' + get('lesson-course-notice').textContent)), 4200);
    timeout.unref?.();
  })]);
  assert.equal(operation, 'analyze');
  for (let i = 0; i < 10 && !get('lesson-course-notice').textContent.includes('1/1'); i++) await new Promise(resolve => setImmediate(resolve));
  assert.match(get('lesson-course-notice').textContent, /1\/1 materials analyzed/u);
  const fileRow = get('study-file-list').children[0];
  await fileRow.children[0].click();
  const tree = get('lesson-outline').children[0];
  assert.ok(tree.children[1].children.some(row => row.children.some(button => /Truth values/u.test(button.textContent ?? ''))));
  assert.equal(get('original-reader').hidden, false);
  await get('lesson-knowledge').click();
  assert.equal(get('lesson-topics').children[0].children[0].textContent, 'Truth values');
});

// Release the backend lock before delaying the result delivered to the UI.
function holdNextResult(t, backend) {
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const transaction = backend.transaction.bind(backend);
  t.mock.method(backend, 'transaction', (...args) => {
    const tx = transaction(...args);
    return {
      get: tx.get,
      getAll: tx.getAll,
      get done() {
        return tx.done.then(() => {
          ready.resolve();
          return resume.promise;
        });
      },
    };
  }, { times: 1 });
  return { ready: ready.promise, release: resume.resolve };
}

test('switching courses invalidates old rows, downloads and late list results', async (t) => {
  const backend = await createBackend();
  const { courseId: a } = await ensureCourse(backend, 'A');
  const { courseId: b } = await ensureCourse(backend, 'B');
  const file = (byte) => ({ name: 'notes.txt', bytes: Uint8Array.of(byte) });
  await importFiles(backend, a, [file(65)]);
  await importFiles(backend, b, [file(66)]);
  const { get, downloads } = await openApp(t, backend);
  const entries = get('entry-list');
  function switchTo(courseId) {
    const select = get('course-select');
    select.value = courseId;
    return select.handlers.change();
  }

  const oldRow = entries.children[0];
  const oldButton = oldRow.querySelector('.download');
  const heldBytes = holdNextResult(t, backend);
  const pendingDownload = oldButton.click();
  await heldBytes.ready;

  const heldList = holdNextResult(t, backend);
  const loadingB = switchTo(b);
  await heldList.ready;
  await oldButton.click();
  heldBytes.release();
  await pendingDownload;
  assert.equal(downloads.length, 0, 'neither an old row nor an in-flight read can download after the switch');
  assert.deepEqual(entries.children, []);
  heldList.release();
  await loadingB;
  await entries.children[0].querySelector('.download').click();
  assert.deepEqual(new Uint8Array(await downloads[0].blob.arrayBuffer()), Uint8Array.of(66));

  const staleList = holdNextResult(t, backend);
  const loadingA = switchTo(a);
  await staleList.ready;
  await switchTo(b);
  const currentRow = entries.children[0];
  staleList.release();
  await loadingA;
  assert.deepEqual(entries.children, [currentRow]);
});

test('version clicks expand and collapse, retrieve the old bytes and respect course changes', async (t) => {
  const backend = await createBackend();
  const { courseId: a } = await ensureCourse(backend, 'A');
  const { courseId: b } = await ensureCourse(backend, 'B');
  const file = (byte) => ({ name: 'notes.txt', bytes: Uint8Array.of(byte) });
  const { candidates } = await importFiles(backend, a, [file(64), file(65)]);
  await applyCandidate(backend, a, 'notes.txt', candidates[0].hash);
  await importFiles(backend, b, [file(66)]);
  const { get, downloads } = await openApp(t, backend);
  const row = get('entry-list').children[0];
  const toggle = row.querySelector('.versions-toggle');
  const list = row.querySelector('.version-list');
  await toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(list.hidden, false);
  assert.equal(list.children.length, 2);
  const oldVersion = list.children[0].querySelector('button');
  await oldVersion.click();
  assert.deepEqual(new Uint8Array(await downloads[0].blob.arrayBuffer()), Uint8Array.of(64));
  const heldBytes = holdNextResult(t, backend);
  const pendingDownload = oldVersion.click();
  await heldBytes.ready;
  await toggle.click();
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(list.hidden, true);

  const heldVersions = holdNextResult(t, backend);
  const opening = toggle.click();
  await heldVersions.ready;
  const select = get('course-select');
  select.value = b;
  await select.handlers.change();
  const previousRows = list.children.slice();
  heldVersions.release();
  heldBytes.release();
  await Promise.all([pendingDownload, opening]);
  await oldVersion.click();
  assert.equal(downloads.length, 1);
  assert.equal(get('app-error').hidden, true);
  assert.deepEqual(list.children, previousRows);
});

// ---- T2 sub-task 2/3: course UI wiring ----
//
// The four tests below drive the real course material rows in
// src/main.js: extraction start/cancel/resume, committed reference
// listing and opening, immutability across active-version switches,
// and PDF-failure degradation with original downloads. PDF runs use
// the real pinned pdfjs-dist 6.5.438 module + worker; the failure case
// injects a loader the same way the production code allows.

test('UI cancellation after switching courses refreshes the current row and resumes from its saved cursor', { timeout: 5000 }, async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'T2 UI extraction');
  const { courseId: otherCourse } = await ensureCourse(backend, 'T2 UI switch target');
  const { fileName, hash } = (await importFiles(backend, courseId, [
    { name: 'sample.pdf', bytes: SAMPLE_PDF() },
  ])).imported[0];
  const { get } = await openApp(t, backend);
  globalThis.selectionTestExtractDocument = realExtractDocument;
  const select = get('course-select');
  select.value = courseId;
  await select.handlers.change();
  const originalRow = rowFor(get('entry-list'), 'sample.pdf');
  assert.ok(originalRow, 'the imported PDF renders a course material row');

  // Cancel after page 1 commits: the UI must surface only the committed
  // checkpoint and keep the run resumable from the persisted cursor. The
  // click promise resolves: onStartExtraction catches and reports the
  // cancellation itself, so the test must not expect a rejection.
  let pageOneCommitted;
  const pageOne = new Promise((resolve) => { pageOneCommitted = resolve; });
  const patched = (backendArg, courseIdArg, fileNameArg, hashArg, options) => {
    const opts = { ...options };
    opts.pageSink = async ({ number }) => {
      if (number !== 1) return;
      await new Promise((resolve) => {
        options.signal.addEventListener('abort', resolve, { once: true });
        pageOneCommitted();
      });
    };
    return realExtractDocument(backendArg, courseIdArg, fileNameArg, hashArg, opts);
  };
  globalThis.selectionTestExtractDocument = patched;
  const firstRun = originalRow.querySelector('.extract-start').click();
  await pageOne;
  select.value = otherCourse;
  await select.handlers.change();
  select.value = courseId;
  await select.handlers.change();
  const row = rowFor(get('entry-list'), 'sample.pdf');
  assert.notEqual(row, originalRow);
  assert.match(row.querySelector('.extract-status').textContent, /1 page committed/);
  assert.doesNotMatch(row.querySelector('.extract-status').textContent, /3 pages committed/);
  row.querySelector('.extract-cancel').click();
  await firstRun;
  assert.equal(row.querySelector('.extract-cancel').hidden, true);
  assert.equal(row.querySelector('.extract-start').disabled, false);

  const items = pageItemsOf(row);
  assert.equal(items.length, 1, 'only the committed checkpoint is listed');
  assert.equal(items[0].dataset.kind, 'pdf-page');
  assert.equal(items[0].dataset.number, '1');
  assert.equal(items[0].dataset.hash, hash);
  assert.equal(items[0].children.find((n) => n.className === 'page-text').textContent,
    EXPECTED_PDF_PAGES[0]);
  assert.ok(row.querySelector('.extract-status').textContent.includes('cancelled'),
    'the cancel status explains the kept checkpoint and resume cursor');
  assert.equal(row.querySelector('.page-list').hidden, false);

  // Resume: no signal, no sink, only pages 2 and 3 remain.
  globalThis.selectionTestExtractDocument = realExtractDocument;
  await row.querySelector('.extract-start').click();
  const resumed = pageItemsOf(row);
  assert.equal(resumed.length, 3);
  assert.deepEqual(resumed.map((n) => n.dataset.number), ['1', '2', '3']);
  assert.deepEqual(
    resumed.map((n) => n.children.find((c) => c.className === 'page-text').textContent),
    EXPECTED_PDF_PAGES,
  );
  assert.ok(row.querySelector('.extract-status').textContent.includes('complete'));
  await select.handlers.change();
  assert.match(rowFor(get('entry-list'), 'sample.pdf').querySelector('.extract-status').textContent, /3 pages committed/);
});

test('activating a replacement PDF can cancel the stalled old version and then extract TXT', { timeout: 5000 }, async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'T2 cancel superseded PDF');
  const fileName = 'sample.pdf';
  const original = SAMPLE_PDF();
  const replacement = new Uint8Array([...original, 10]);
  const { imported, candidates } = await importFiles(backend, courseId, [
    { name: fileName, bytes: original }, { name: fileName, bytes: replacement },
    { name: 'notes.txt', bytes: SAMPLE_TXT() },
  ]);
  const oldHash = imported.find((entry) => entry.fileName === fileName).hash;
  const { get, downloads } = await openApp(t, backend);
  const pageTwoStarted = Promise.withResolvers();
  const unblockPage = Promise.withResolvers();
  let releases = 0;
  const stalledLoader = async (...args) => {
    const pdf = await realPdfLoader(...args);
    return {
      ...pdf,
      async getPage(number) {
        if (number === 2) {
          pageTwoStarted.resolve();
          await unblockPage.promise;
        }
        return pdf.getPage(number);
      },
      async dispose() {
        releases++;
        await pdf.dispose();
      },
    };
  };
  let signal;
  globalThis.selectionTestExtractDocument = (db, course, name, hash, options) => {
    if (name === fileName) signal = options.signal;
    return extractApi.extractDocument(db, course, name, hash, { ...options, pdfjsFactory: stalledLoader });
  };
  const list = get('entry-list');
  const oldRow = rowFor(list, fileName);
  const run = oldRow.querySelector('.extract-start').click();
  try {
    await pageTwoStarted.promise;
    const approve = get('candidate-list').children[0].querySelectorAll('button')[0];
    assert.equal(approve.dataset.hash, candidates[0].hash);
    await approve.click();
    const cancel = rowFor(list, fileName).querySelector('.extract-cancel');
    assert.equal(cancel.hidden, false);
    assert.equal(cancel.textContent, 'Cancel old version extraction');
    assert.equal(cancel.dataset.hash, oldHash);
    oldRow.querySelector('.extract-cancel').click();
    cancel.dataset.hash = oldHash.slice(0, -1) + (oldHash.endsWith('0') ? '1' : '0');
    cancel.click();
    assert.equal(signal.aborted, false, 'a detached row or a mismatched full hash cannot cancel the task');
    cancel.dataset.hash = oldHash;
    cancel.click();
    assert.equal(signal.aborted, true);
  } finally {
    unblockPage.resolve();
    await run;
  }
  assert.equal(releases, 2, 'the cancelled loader and automatically indexed replacement are both disposed');
  const row = rowFor(list, fileName);
  assert.equal(row.querySelector('.extract-cancel').hidden, true);
  assert.equal(row.querySelector('.extract-start').disabled, false);
  const ref = { courseId, fileName, hash: oldHash, kind: 'pdf-page', number: 1 };
  assert.deepEqual(pageItemsOf(row).filter((item) => item.dataset.hash === oldHash).map((item) => item.dataset.number), ['1']);
  assert.equal(pageItemsOf(row).filter((item) => item.dataset.hash === candidates[0].hash).length, 3);
  assert.equal((await extractApi.resolveSourceRef(backend, ref)).text, EXPECTED_PDF_PAGES[0]);
  assert.equal(await extractApi.resolveSourceRef(backend, { ...ref, number: 2 }), null);
  const txt = rowFor(list, 'notes.txt');
  await txt.querySelector('.extract-start').click();
  assert.match(txt.querySelector('.extract-status').textContent, /complete/);
  assert.equal(pageItemsOf(txt).length, 3);
  await row.querySelector('.versions-toggle').click();
  await row.querySelector('.version-list').children[0].querySelector('button').click();
  await row.querySelector('.download').click();
  assert.deepEqual(new Uint8Array(await downloads[0].blob.arrayBuffer()), original);
  assert.deepEqual(new Uint8Array(await downloads[1].blob.arrayBuffer()), replacement);
});

test('reopening the app keeps PDF pages, TXT/MD lines, kinds, numbers and text identical', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'T2 UI reopen');
  await importFiles(backend, courseId, [
    { name: 'sample.pdf', bytes: SAMPLE_PDF() },
    { name: 'notes.txt', bytes: SAMPLE_TXT() },
    { name: 'notes.md', bytes: SAMPLE_MD() },
  ]);
  const first = await openApp(t, backend);
  globalThis.selectionTestExtractDocument = realExtractDocument;
  for (const fileName of ['sample.pdf', 'notes.txt', 'notes.md']) {
    await rowFor(first.get('entry-list'), fileName).querySelector('.extract-start').click();
  }
  const snapshot = (app) => {
    const out = {};
    for (const fileName of ['sample.pdf', 'notes.txt', 'notes.md']) {
      const row = rowFor(app.get('entry-list'), fileName);
      out[fileName] = pageItemsOf(row).map((n) => ({
        kind: n.dataset.kind,
        number: n.dataset.number,
        hash: n.dataset.hash,
        text: n.children.find((c) => c.className === 'page-text').textContent,
      }));
    }
    return out;
  };
  const before = snapshot(first);

  // Reopen (new module instance, same persisted backend state).
  const second = await openApp(t, backend);
  globalThis.selectionTestExtractDocument = realExtractDocument;
  const after = snapshot(second);
  assert.deepEqual(after, before);
  assert.deepEqual(before['sample.pdf'].map((n) => n.kind), ['pdf-page', 'pdf-page', 'pdf-page']);
  assert.deepEqual(before['sample.pdf'].map((n) => n.number), ['1', '2', '3']);
  assert.deepEqual(before['notes.txt'].map((n) => n.kind), ['text-line', 'text-line', 'text-line']);
  assert.deepEqual(before['notes.txt'].map((n) => n.text),
    ['alpha line one', 'beta line two', 'gamma line three']);
  assert.deepEqual(before['notes.md'].map((n) => n.number), ['1', '2', '3', '4']);
  assert.deepEqual(before['notes.md'].map((n) => n.text), ['# Heading', '', '- point one', '- point two']);

  // Opening a reference renders the same original text through the
  // resolver in both instances.
  const openOne = async (app, fileName, index) => {
    const row = rowFor(app.get('entry-list'), fileName);
    await openButtonsOf(row)[index].click();
    return refDetailsOf(row)[0].textContent;
  };
  const detailBefore = await openOne(first, 'sample.pdf', 2);
  const detailAfter = await openOne(second, 'notes.txt', 1);
  assert.equal(detailBefore, `Page 3 \u00b7 sample.pdf @ ${before['sample.pdf'][2].hash.slice(0, 12)}: ${EXPECTED_PDF_PAGES[2]}`);
  assert.equal(detailAfter, `Line 2 \u00b7 notes.txt @ ${before['notes.txt'][1].hash.slice(0, 12)}: beta line two`);
});

test('switching the active version keeps old references opening the old original text', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'T2 UI versions');
  await importFiles(backend, courseId, [
    { name: 'notes.txt', bytes: SAMPLE_TXT() },
  ]);
  const app = await openApp(t, backend);
  globalThis.selectionTestExtractDocument = realExtractDocument;
  const row = rowFor(app.get('entry-list'), 'notes.txt');
  await row.querySelector('.extract-start').click();
  const oldHash = pageItemsOf(row)[1].dataset.hash;

  // Same name, different bytes: pending candidate, then activated. The
  // fake DOM cannot render a candidate row's innerHTML, so the decision
  // is applied directly and the library is reloaded through the real
  // course-select change handler.
  const second = (await importFiles(backend, courseId, [
    { name: 'notes.txt', bytes: bytesOf('completely different content\nline 2') },
  ])).candidates[0];
  await applyCandidate(backend, courseId, 'notes.txt', second.hash);
  const select = app.get('course-select');
  select.value = courseId;
  await select.handlers.change();
  const updatedRow = rowFor(app.get('entry-list'), 'notes.txt');
  // The superseded version stays citable immediately; the new active
  // version gains its own committed references only after it is
  // extracted, which is what a user switching versions would do next.
  await updatedRow.querySelector('.extract-start').click();
  const oldOpen = openButtonsOf(updatedRow).find((btn, i) => {
    const items = pageItemsOf(updatedRow);
    return items[i]?.dataset.hash === oldHash && items[i]?.dataset.number === '2';
  });
  assert.ok(oldOpen, 'the superseded version keeps its open-reference button');

  // Superseded version keeps its own committed reference rows.
  const groups = updatedRow.querySelector('.page-list').children
    .filter((n) => n.className === 'page-group');
  assert.equal(groups.length, 2, 'old and new version references both stay listed');
  const kept = groups.find((n) => n.dataset.hash === oldHash);
  assert.ok(kept, 'the superseded hash keeps its group');
  assert.equal(kept.dataset.active, 'false');

  // The old reference still opens the old original text.
  await oldOpen.click();
  const detail = refDetailsOf(updatedRow).at(-1);
  assert.equal(detail.dataset.kind, 'text-line');
  assert.equal(detail.dataset.number, '2');
  assert.equal(detail.dataset.hash, oldHash);
  assert.equal(detail.textContent, `Line 2 \u00b7 notes.txt @ ${oldHash.slice(0, 12)}: beta line two`);
});

test('PDF worker failure still extracts TXT/MD and downloads every original byte-identically', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'T2 UI degradation');
  const { hash: pdfHash } = (await importFiles(backend, courseId, [
    { name: 'sample.pdf', bytes: SAMPLE_PDF() },
  ])).imported[0];
  const { hash: txtHash } = (await importFiles(backend, courseId, [
    { name: 'notes.txt', bytes: SAMPLE_TXT() },
  ])).imported[0];
  const { hash: mdHash } = (await importFiles(backend, courseId, [
    { name: 'notes.md', bytes: SAMPLE_MD() },
  ])).imported[0];

  // PDF loader that fails while loading (worker load failure). TXT/MD
  // keep using the real extraction path.
  let pdfFailures = 0;
  const failingPdfLoader = async () => {
    pdfFailures += 1;
    throw new Error('simulated PDF worker load failure');
  };
  const { get, downloads } = await openApp(t, backend);
  globalThis.selectionTestExtractDocument = (backendArg, courseIdArg, fileNameArg, hashArg, options) => {
    if (fileNameArg === 'sample.pdf') {
      return extractApi.extractDocument(backendArg, courseIdArg, fileNameArg, hashArg, {
        ...options,
        pdfjsFactory: failingPdfLoader,
      });
    }
    return realExtractDocument(backendArg, courseIdArg, fileNameArg, hashArg, options);
  };

  const pdfRow = rowFor(get('entry-list'), 'sample.pdf');
  await pdfRow.querySelector('.extract-start').click();
  assert.equal(pdfFailures, 1, 'the PDF run failed through the injected worker failure');
  assert.equal(get('app-error').hidden, false, 'the failure is surfaced, not swallowed');
  assert.equal(pageItemsOf(pdfRow).length, 0, 'no PDF page is citable after the failure');

  // TXT and MD still extract behind the failed PDF run.
  await rowFor(get('entry-list'), 'notes.txt').querySelector('.extract-start').click();
  await rowFor(get('entry-list'), 'notes.md').querySelector('.extract-start').click();
  assert.deepEqual(
    pageItemsOf(rowFor(get('entry-list'), 'notes.txt')).map((n) => n.children
      .find((c) => c.className === 'page-text').textContent),
    ['alpha line one', 'beta line two', 'gamma line three'],
  );
  assert.deepEqual(
    pageItemsOf(rowFor(get('entry-list'), 'notes.md')).map((n) => n.children
      .find((c) => c.className === 'page-text').textContent),
    ['# Heading', '', '- point one', '- point two'],
  );

  // Every original stays byte-identically downloadable from the rows.
  await rowFor(get('entry-list'), 'sample.pdf').querySelector('.download').click();
  await rowFor(get('entry-list'), 'notes.txt').querySelector('.download').click();
  await rowFor(get('entry-list'), 'notes.md').querySelector('.download').click();
  assert.equal(downloads.length, 3);
  const byName = (name) => downloads.find((f) => f.name === name);
  assert.deepEqual(new Uint8Array(await byName('sample.pdf').blob.arrayBuffer()), SAMPLE_PDF());
  assert.deepEqual(new Uint8Array(await byName('notes.txt').blob.arrayBuffer()), SAMPLE_TXT());
  assert.deepEqual(new Uint8Array(await byName('notes.md').blob.arrayBuffer()), SAMPLE_MD());
  assert.equal(pdfHash.length, 64);
  assert.ok(txtHash !== mdHash);
});

test('picker, drop and folder queues read only after confirmation and preserve retry and course boundaries', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Selection test');
  const { courseId: otherCourse } = await ensureCourse(backend, 'Unrelated course');
  const { get } = await openApp(t, backend);

  const bytes = new TextEncoder().encode('content').buffer;
  const input = get('file-input');
  const confirm = get('import-confirm');
  const cancel = get('import-cancel');
  const retry = get('import-retry');
  const rows = () => [...get('pending-file-preview').children, ...get('pending-file-rows').children]
    .map(({ textContent }) => textContent);
  let reads = 0;
  function file(name, read = async () => bytes) {
    return { name, arrayBuffer() { reads++; return read(); } };
  }

  input.files = [file('old.txt')];
  input.handlers.change();
  chooseDestination(get, courseId);
  assert.equal(confirm.disabled, false);
  assert.equal(reads, 0);
  cancel.handlers.click();
  await confirm.handlers.click();
  assert.equal(reads, 0);
  assert.deepEqual(rows(), []);

  input.files = [file('old.txt')];
  input.handlers.change();
  const folder = get('folder-input');
  assert.equal(get('folder-picker').hidden, false);
  folder.files = [{ ...file('folder.md'), webkitRelativePath: 'week-one/folder.md' }];
  folder.handlers.change();
  assert.match(rows()[0], /week-one\/folder\.md.*Ready to read/);
  assert.equal(reads, 0);

  let shouldFail = true;
  const flaky = file('flaky.txt', async () => {
    if (shouldFail) throw new Error('Read failure');
    return bytes;
  });
  get('import-drop').handlers.drop({
    preventDefault() {}, dataTransfer: { files: [file('latest.txt'), flaky, file('unsupported.zip')] },
  });
  chooseDestination(get, courseId);
  assert.equal(reads, 0);
  const saving = confirm.handlers.click();
  assert.equal(confirm.disabled, true);
  assert.match(rows()[0], /Reading/);
  await saving;
  assert.equal(reads, 2);
  assert.ok(rows().some((row) => /flaky\.txt.*Read failed/.test(row)));
  assert.ok(rows().some((row) => /unsupported\.zip.*Skipped/.test(row)));
  assert.equal(retry.hidden, false);
  shouldFail = false;
  retry.handlers.click();
  assert.equal(reads, 2);
  await confirm.handlers.click();
  assert.equal(reads, 3);
  assert.deepEqual((await listCourseEntries(backend, courseId)).map(({ fileName }) => fileName), ['flaky.txt', 'latest.txt']);

  const slow = Promise.withResolvers();
  input.files = [file('slow.txt', () => slow.promise), file('unread.txt')];
  input.handlers.change();
  chooseDestination(get, courseId);
  const cancelling = confirm.handlers.click();
  cancel.handlers.click();
  await cancelling;
  assert.equal(reads, 4);
  assert.ok(rows().every((row) => /Import cancelled/.test(row)));
  retry.handlers.click();
  const crossing = confirm.handlers.click();
  get('course-select').value = otherCourse;
  await get('course-select').handlers.change();
  slow.resolve(bytes);
  await crossing;
  assert.equal(reads, 5);
  assert.deepEqual(await listCourseEntries(backend, otherCourse), []);
  assert.deepEqual((await listCourseEntries(backend, courseId)).map(({ fileName }) => fileName), ['flaky.txt', 'latest.txt']);
});

test('import review groups mixed and skipped selections, resets details on reselection and leads to Study Space', async (t) => {
  const backend = await createBackend();
  const { get } = await openApp(t, backend);
  const input = get('file-input');
  const confirm = get('import-confirm');
  const details = get('pending-file-details');
  const count = get('pending-file-count');
  const hint = get('import-skipped-hint');
  let reads = 0;
  const file = (name) => ({ name, arrayBuffer: async () => { reads++; return SAMPLE_MD().buffer; } });
  const select = (...files) => {
    input.files = files;
    input.handlers.change();
  };

  get('add-materials').click();
  assert.equal(get('course-sidebar').hidden, true);
  assert.equal(get('nav-import').getAttribute('aria-current'), 'page');
  assert.equal(document.activeElement, get('import-heading'));
  assert.match(workspaceHtml, /id="file-input"[^>]+accept="\.pdf,\.docx,\.pptx,\.txt,\.md,\.markdown,\.lean"/);

  select(file('original.md'), file('worksheet.doc'));
  assert.equal(count.textContent, '1 supported · 1 skipped');
  assert.equal(hint.hidden, true);
  assert.equal(get('pending-file-preview').hidden, false);
  assert.equal(details.hidden, false);
  assert.equal(details.open, false);
  assert.equal(confirm.hidden, false);
  assert.equal(confirm.textContent, 'Import only');
  assert.equal(get('choose-files').className, 'secondary');
  details.open = true;

  select(file('worksheet.doc'), file('outline.ppt'));
  assert.equal(count.textContent, '0 supported · 2 skipped');
  assert.equal(hint.hidden, false);
  assert.equal(get('pending-file-preview').hidden, true);
  assert.equal(get('pending-file-preview').children.length, 0);
  assert.equal(get('pending-file-rows').children.length, 2);
  assert.equal(details.open, false);
  assert.equal(get('import-destination').hidden, true);
  assert.equal(confirm.hidden, true);
  assert.equal(get('choose-files').className, 'primary');
  let pickerOpened = false;
  input.handlers.click = () => { pickerOpened = true; };
  get('choose-files').click();
  assert.equal(pickerOpened, true);
  assert.equal(reads, 0);
  assert.deepEqual(await listCourses(backend), []);

  details.open = true;
  for (const [language, grouped, heading, recovery, picker] of [
    ['ms', '0 disokong · 2 dilangkau', 'Fail yang dilangkau (2)', /^Pilih fail lain/, 'Pilih fail'],
    ['zh', '支持 0 个文件 · 跳过 2 个', '跳过的文件（2）', /^请选择其他文件/, '选择文件'],
    ['en', '0 supported · 2 skipped', 'Skipped files (2)', /^Choose different files/, 'Choose files'],
  ]) {
    get('workspace-language').value = language;
    await get('workspace-language').handlers.change();
    assert.equal(count.textContent, grouped);
    assert.equal(get('pending-file-summary').textContent, heading);
    assert.match(hint.textContent, recovery);
    assert.ok(['PDF', 'DOCX', 'PPTX'].every((format) => hint.textContent.includes(format)));
    assert.equal(get('choose-files').textContent, picker);
    assert.ok(['.docx', '.pptx', '.md', '.markdown', '.lean'].every((suffix) => get('import-formats').textContent.includes(suffix)));
    assert.equal(details.open, true);
  }

  select(file('replacement.md'), file('outline.ppt'));
  assert.equal(details.open, false);
  assert.equal(hint.hidden, true);
  assert.equal(reads, 0);
  chooseDestination(get, null, 'Synthetic study course');
  await confirm.click();
  assert.equal(reads, 1);
  assert.equal(get('import-open-course').textContent, 'Continue studying');
  await get('import-open-course').click();
  assert.equal(get('study-view').hidden, false);
  assert.equal(get('course-sidebar').hidden, false);
  assert.equal(get('nav-study').getAttribute('aria-current'), 'page');
  assert.equal(document.activeElement, get('nav-study'));
});

test('Word imports through picker, drop and folder after consent, then opens and downloads an old cited paragraph', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Synthetic Word course');
  const { get, downloads } = await openApp(t, backend);
  const original = syntheticDocx();
  let reads = 0;
  const file = (name, data = original) => ({
    name,
    async arrayBuffer() { reads++; return data.buffer; },
  });
  const entries = () => listCourseEntries(backend, courseId);
  const picker = get('file-input');
  const folder = get('folder-input');
  assert.match(fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8'), /id="file-input"[^>]+accept="[^"]*\.docx[,"]/);

  const confirm = get('import-confirm');
  async function consent(expectedBefore) {
    chooseDestination(get, courseId);
    const before = reads;
    assert.equal((await entries()).length, expectedBefore);
    assert.equal(reads, before);
    assert.equal(confirm.disabled, false);
    await confirm.click();
  }
  picker.files = [file('picker.docx')];
  picker.handlers.change();
  assert.equal(reads, 0);
  await consent(0);
  assert.equal(reads, 1);

  get('import-drop').handlers.drop({ preventDefault() {}, dataTransfer: {
    files: [file('bad.docx', bytesOf('invalid archive')), file('drop.DOCX')],
  } });
  assert.equal(reads, 1);
  await consent(1);
  assert.equal(reads, 3);
  assert.match(get('import-index-issues').children[0].textContent, /bad\.docx.*corrupt Office archive/);
  await rowFor(get('entry-list'), 'bad.docx').querySelector('.download').click();
  assert.equal(await downloads.at(-1).blob.text(), 'invalid archive');

  folder.files = [{ ...file('folder.docx'), webkitRelativePath: 'logic/folder.docx' }];
  folder.handlers.change();
  assert.equal(reads, 3);
  await consent(3);
  assert.equal(reads, 4);
  const saved = await entries();
  for (const entry of saved.filter(({ fileName }) => fileName !== 'bad.docx')) {
    assert.equal(pageItemsOf(rowFor(get('entry-list'), entry.fileName)).length, 7);
  }
  get('search-mode').value = 'literal';
  get('search-query').value = 'theorem demo';
  await get('search-form').handlers.submit({ preventDefault() {} });
  assert.equal(get('search-results').children.length, 3);
  assert.match(get('search-results').children[0].children[0].textContent, /Paragraph 5/);

  const oldHash = saved.find(({ fileName }) => fileName === 'picker.docx').activeHash;
  const replacement = syntheticDocx({ document: wordXml('<d:p><d:r><d:t>New version</d:t></d:r></d:p>') });
  const { candidates: [candidate] } = await importFiles(backend, courseId, [{ name: 'picker.docx', bytes: replacement }]);
  await applyCandidate(backend, courseId, 'picker.docx', candidate.hash);
  await get('course-select').handlers.change();
  const row = rowFor(get('entry-list'), 'picker.docx');
  const oldIndex = pageItemsOf(row).findIndex(({ dataset }) => dataset.hash === oldHash && dataset.number === '5');
  assert.ok(oldIndex >= 0);
  await openButtonsOf(row)[oldIndex].click();
  assert.equal(refDetailsOf(row).at(-1).dataset.kind, 'docx-paragraph');
  assert.match(get('original-status').textContent, /Paragraphs 1–7/);
  const paragraph = get('original-content').children[0].children[4];
  assert.equal(paragraph.getAttribute('aria-current'), 'location');
  assert.equal(paragraph.textContent, wordCode);
  await get('original-controls').children.find(({ textContent }) => textContent === 'Download original').click();
  assert.equal(downloads.at(-1).name, `picker.${oldHash.slice(0, 12)}.docx`);
  assert.deepEqual(new Uint8Array(await downloads.at(-1).blob.arrayBuffer()), original);
});

test('mixed Office and Lean imports restore literal search and open the cited PowerPoint version', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Synthetic reasoning lectures');
  const first = await openApp(t, backend);
  const { get } = first;
  const original = syntheticPptx();
  const imageOnly = syntheticPptx({ ids: ['image'], relationships: [slideRelationship('image', 'slides/slide2.xml')],
    parts: [['ppt/slides/slide2.xml', imageSlide]] });
  const reads = [];
  const file = (name, data = original) => ({ name, size: data.length, async arrayBuffer() { reads.push(name); return data.buffer; } });
  async function consent() {
    chooseDestination(get, courseId);
    await get('import-confirm').click();
  }

  get('file-input').files = [file('lecture.pptx'), file('Lab.docx', syntheticDocx())];
  get('file-input').handlers.change();
  assert.deepEqual(reads, []);
  await consent();
  get('import-drop').handlers.drop({ preventDefault() {}, dataTransfer: {
    files: [file('invalid.PPTX', bytesOf('bad archive')), file('diagram.pptx', imageOnly), file('legacy.ppt'), file('legacy.doc')],
  } });
  assert.deepEqual(reads, ['lecture.pptx', 'Lab.docx']);
  assert.match(get('pending-file-count').textContent, /2 supported · 2 skipped/);
  await consent();
  assert.deepEqual(reads, ['lecture.pptx', 'Lab.docx', 'invalid.PPTX', 'diagram.pptx']);
  const issues = get('import-index-issues').children.map(({ textContent }) => textContent);
  assert.ok(issues.some((text) => /invalid\.PPTX.*corrupt Office archive/.test(text)));
  assert.ok(issues.some((text) => /diagram\.pptx.*Image-only slides/.test(text)));
  assert.deepEqual(pageItemsOf(rowFor(get('entry-list'), 'diagram.pptx')), []);

  get('folder-input').files = [file('deck.pptx'), file('source.lean', bytesOf(leanSource))]
    .map((item) => ({ ...item, webkitRelativePath: `Reasoning/week 1/${item.name}` }));
  get('folder-input').handlers.change();
  assert.equal(reads.length, 4);
  await consent();
  assert.deepEqual(reads.slice(4), ['deck.pptx', 'source.lean']);

  const saved = await listCourseEntries(backend, courseId);
  const oldHash = saved.find(({ fileName }) => fileName === 'lecture.pptx').activeHash;
  const replacement = syntheticPptx({ ids: ['first'], relationships: [slideRelationship('first', 'slides/slide1.xml')],
    parts: [['ppt/slides/slide1.xml', slideXml(slideShape('<d:p><d:r><d:t>Changed lecture</d:t></d:r></d:p>'))]] });
  const { candidates: [candidate] } = await importFiles(backend, courseId, [{ name: 'lecture.pptx', bytes: replacement }]);
  await applyCandidate(backend, courseId, 'lecture.pptx', candidate.hash);
  await extractApi.extractDocument(backend, courseId, 'lecture.pptx', candidate.hash);

  const second = await openApp(t, backend);
  const reopened = second.get;
  const query = async (text) => {
    reopened('search-mode').value = 'literal';
    reopened('search-query').value = text;
    await reopened('search-form').handlers.submit({ preventDefault() {} });
    return reopened('search-results').children.map((result) => result.children[0].textContent);
  };
  assert.deepEqual((await query('∀')).map((hit) => hit.split(' · ').slice(0, 2)).sort(),
    [['Lab.docx', 'Paragraph 2'], ['deck.pptx', 'Slide 3']]);
  assert.match((await query('quantifierIdentity'))[0], /^source\.lean · Line 1/);
  const row = rowFor(reopened('entry-list'), 'lecture.pptx');
  const oldSlides = pageItemsOf(row).filter(({ dataset }) => dataset.hash === oldHash);
  assert.deepEqual(oldSlides.map(({ dataset }) => dataset.number), ['3', '4']);
  await openButtonsOf(row)[pageItemsOf(row).indexOf(oldSlides[0])].click();
  assert.equal(refDetailsOf(row).at(-1).dataset.hash, oldHash);
  assert.match(reopened('original-status').textContent, /^Slide 3 \/ 4.*diagrams and layout/);
  assert.equal(reopened('original-content').children[0].textContent, logicSlide);
  const controls = reopened('original-controls').children;
  await controls.find(({ textContent }) => textContent === 'Previous slide').click();
  assert.match(reopened('original-status').textContent, /^Slide 2 \/ 4/);
  assert.match(reopened('original-content').children[0].textContent, /No indexable text/);
  await controls.find(({ textContent }) => textContent === 'Download original').click();
  assert.equal(second.downloads.at(-1).name, `lecture.${oldHash.slice(0, 12)}.pptx`);
  assert.deepEqual(new Uint8Array(await second.downloads.at(-1).blob.arrayBuffer()), original);
});

test('empty workspace previews metadata, names new courses explicitly and restores the next action', async (t) => {
  const backend = await createBackend();
  const { get } = await openApp(t, backend);
  const input = get('file-input');
  let reads = 0;
  const folder = get('folder-input');
  const file = (name, webkitRelativePath, fail = false) => ({
    name, webkitRelativePath,
    async arrayBuffer() {
      reads++;
      if (fail) throw new Error('read fixture failed');
      return bytesOf('# Matrix methods\nA characteristic polynomial').buffer;
    },
  });
  assert.equal(get('app').dataset.view, 'courses');
  assert.equal(get('nav-courses').getAttribute('aria-current'), 'page');
  assert.equal(get('courses-empty').hidden, false);
  get('add-materials').click();
  assert.equal(get('import-view').hidden, false);
  assert.equal(get('nav-study').textContent, 'Study Space');
  assert.equal(input.disabled, false);
  input.files = [file('Week 1.pdf')];
  input.handlers.change();
  assert.equal(get('import-name').value, 'Untitled course');
  assert.equal(get('import-confirm').textContent, 'Import only');
  assert.match(get('pending-file-count').textContent, /1 supported · 0 skipped/);
  folder.files = [file('Linear Algebra - Week 1.md', 'Math cohort/week1/notes.md', true)];
  folder.handlers.change();
  assert.equal(get('import-name').value, 'Math cohort');
  assert.equal(reads, 0);
  assert.deepEqual(await listCourses(backend), []);
  await get('import-confirm').click();
  assert.equal(reads, 1);
  assert.deepEqual(await listCourses(backend), []);

  input.files = [file('Linear Algebra - Week 1.md'), file('Linear Algebra - Week 2.md')];
  input.handlers.change();
  assert.equal(get('import-name').value, 'Linear Algebra');
  assert.equal(reads, 1);
  chooseDestination(get, null, 'Linear Algebra edited');
  await get('import-confirm').click();
  const [course] = await listCourses(backend);
  assert.equal(course.name, 'Linear Algebra edited');
  assert.equal(get('study-outline').children.length, 2);
  assert.equal(get('import-open-course').textContent, 'Continue studying');
  await get('import-open-course').click();
  assert.equal(get('study-view').hidden, false);

  const reopened = (await openApp(t, backend)).get;
  assert.equal(reopened('app').dataset.view, 'courses');
  assert.equal(reopened('courses-empty').hidden, true);
  const [courseCard] = reopened('course-cards').children;
  assert.equal(courseCard.dataset.courseId, course.id);
  assert.equal(courseCard.children[0].textContent, 'Linear Algebra edited');
  await courseCard.children[1].children[0].click();
  assert.equal(reopened('study-view').hidden, false);
  reopened('nav-progress').focus();
  reopened('nav-progress').click();
  assert.equal(reopened('nav-study').getAttribute('aria-current'), undefined);
  for (const [language, labels] of [['ms', ['Import', 'Ruang Belajar', 'Kemajuan']], ['zh', ['导入', '学习空间', '学习进度']]]) {
    reopened('workspace-language').value = language;
    await reopened('workspace-language').handlers.change();
    assert.deepEqual(['import', 'study', 'progress'].map((view) => reopened(`nav-${view}`).textContent), labels);
    assert.equal(reopened('nav-progress').getAttribute('aria-current'), 'page');
    assert.equal(reopened('progress-view').hidden, false);
    assert.equal(document.activeElement, reopened('nav-progress'));
  }
});

function courseCard(get, courseId) {
  return get('course-cards').children.find(({ dataset }) => dataset.courseId === courseId);
}

test('Add materials from My courses starts a fresh destination after a completed import', async (t) => {
  const backend = await createBackend();
  const { get } = await openApp(t, backend);
  const folder = get('folder-input');
  const name = get('import-name');
  const confirm = get('import-confirm');
  let reads = 0;
  function chooseFolder(path, content) {
    folder.files = [{
      name: path.split('/').at(-1), webkitRelativePath: path,
      async arrayBuffer() { reads++; return bytesOf(content).buffer; },
    }];
    folder.handlers.change();
  }

  get('add-materials').click();
  chooseFolder('Biology/cells.txt', 'Cells divide.');
  assert.equal(name.value, 'Biology');
  assert.equal(reads, 0);
  await confirm.click();
  assert.equal(reads, 1);

  get('nav-courses').click();
  get('add-materials').click();
  assert.equal(get('import-course').value, 'new');
  assert.equal(get('import-target-summary').textContent, 'Destination: new course');
  assert.equal(get('import-target-choice').hidden, true);
  chooseFolder('Chemistry/bonds.txt', 'Chemical bonds hold atoms together.');
  assert.equal(get('import-course').value, 'new');
  assert.equal(get('import-name-label').hidden, false);
  assert.equal(name.disabled, false);
  assert.equal(name.value, 'Chemistry');
  assert.equal(reads, 1);
  await confirm.click();
  assert.equal(reads, 2);

  const courses = await listCourses(backend);
  assert.equal(get('app').dataset.view, 'study');
  assert.equal(get('course-select').value, courses.find(({ name }) => name === 'Chemistry').id);
  assert.deepEqual(courses.map(({ name }) => name).sort(), ['Biology', 'Chemistry']);
  for (const { id, name } of courses) {
    assert.deepEqual((await listCourseEntries(backend, id)).map(({ fileName }) => fileName),
      [name === 'Biology' ? 'cells.txt' : 'bonds.txt']);
  }
  get('nav-courses').click();
  get('nav-import').click();
  assert.equal(get('import-course').value, 'new');
});

test('Add materials from a course keeps that destination when the selection changes', async (t) => {
  const backend = await createBackend();
  const { courseId: otherId } = await ensureCourse(backend, 'Algebra');
  const { courseId } = await ensureCourse(backend, 'Chemistry');
  const { get } = await openApp(t, backend);
  const card = get('course-cards').children.find(({ dataset }) => dataset.courseId === courseId);
  await card.children[1].children[0].click();
  assert.equal(get('course-add-materials').hidden, false);
  get('course-add-materials').click();
  assert.equal(get('import-view').hidden, false);
  assert.equal(get('import-course').value, courseId);
  assert.equal(get('import-target-summary').textContent, 'Destination: Chemistry');
  assert.equal(get('import-target-choice').hidden, true);
  const input = get('file-input');
  let reads = 0;
  input.handlers.click = () => { assert.equal(reads, 0); };
  get('choose-files').click();
  const file = (name) => ({ name, async arrayBuffer() { reads++; return bytesOf('Chemical bonds').buffer; } });
  input.files = [file('discarded.txt')];
  input.handlers.change();
  input.files = [file('bonds.txt')];
  input.handlers.change();
  assert.equal(get('import-course').value, courseId);
  assert.equal(get('import-name-label').hidden, true);
  assert.match(get('pending-file-preview').children[0].textContent, /bonds\.txt/);
  assert.equal(reads, 0);
  await get('import-confirm').click();
  assert.equal(reads, 1);
  assert.equal(get('app').dataset.view, 'study');
  assert.equal(get('course-select').value, courseId);
  assert.deepEqual((await listCourseEntries(backend, courseId)).map(({ fileName }) => fileName), ['bonds.txt']);
  assert.deepEqual(await listCourseEntries(backend, otherId), []);
});

test('Change preserves a learner-edited new destination across file reselection', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Existing seminar');
  const { get } = await openApp(t, backend);
  await courseCard(get, courseId).children[1].children[0].click();
  get('course-add-materials').click();
  const reads = [];
  const select = (name) => {
    get('folder-input').files = [{
      name, webkitRelativePath: `Suggested name/${name}`,
      async arrayBuffer() { reads.push(name); return bytesOf('A seminar note.').buffer; },
    }];
    get('folder-input').handlers.change();
  };
  select('first.txt');
  get('import-change').click();
  assert.equal(get('import-target-choice').hidden, false);
  assert.equal(document.activeElement, get('import-course'));
  chooseDestination(get, null, 'My seminar notes');
  get('import-name').handlers.input();
  select('second.txt');
  assert.equal(get('import-course').value, 'new');
  assert.equal(get('import-name').value, 'My seminar notes');
  assert.equal(get('import-target-choice').hidden, true);
  assert.deepEqual(reads, []);
  await get('import-confirm').click();
  assert.deepEqual(reads, ['second.txt']);
  assert.deepEqual(await listCourseEntries(backend, courseId), []);
  const destination = (await listCourses(backend)).find(({ name }) => name === 'My seminar notes');
  assert.equal(get('course-select').value, destination.id);
  assert.equal(get('app').dataset.view, 'study');
});

test('an existing destination override opens that course and keeps candidate review available', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Original destination');
  const { courseId: otherId } = await ensureCourse(backend, 'Chosen destination');
  const original = bytesOf('Previously imported text.');
  await importFiles(backend, otherId, [{ name: 'notes.txt', bytes: original }]);
  const { get } = await openApp(t, backend);
  await courseCard(get, courseId).children[1].children[0].click();
  get('course-add-materials').click();
  get('import-change').click();
  chooseDestination(get, otherId);
  get('file-input').files = [{ name: 'notes.txt', async arrayBuffer() { return SAMPLE_TXT().buffer; } }];
  get('file-input').handlers.change();
  assert.equal(get('import-target-summary').textContent, 'Destination: Chosen destination');
  await get('import-confirm').click();
  assert.equal(get('app').dataset.view, 'study');
  assert.equal(get('course-select').value, otherId);
  assert.equal(get('import-feedback').hidden, false);
  assert.equal(get('import-review-versions').hidden, false);
  get('import-review-versions').click();
  assert.equal(get('app').dataset.view, 'import');
  assert.equal(document.activeElement, get('candidate-summary'));
  assert.deepEqual(await listCourseEntries(backend, courseId), []);
});

test('a concurrent name collision preserves the selection and requires an explicit destination', async (t) => {
  const backend = await createBackend();
  const { get } = await openApp(t, backend);
  get('add-materials').click();
  let reads = 0;
  let courseId;
  const folder = get('folder-input');
  folder.files = [{
    name: 'notes.txt', webkitRelativePath: 'Biology/notes.txt',
    async arrayBuffer() {
      reads++;
      ({ courseId } = await ensureCourse(backend, 'Biology'));
      return bytesOf('Cell division').buffer;
    },
  }];
  folder.handlers.change();
  const confirm = get('import-confirm');
  assert.equal(get('import-name').value, 'Biology');
  assert.equal(reads, 0);
  await confirm.click();
  assert.equal(reads, 1);
  assert.equal(get('import-name').value, 'Biology');
  assert.equal(get('import-course').value, 'new');
  assert.equal(get('import-conflict').hidden, false);
  assert.equal(confirm.disabled, true);
  assert.deepEqual(await listCourseEntries(backend, courseId), []);

  get('import-name').value = ' Biology ';
  get('import-name').handlers.input();
  await confirm.click();
  assert.equal(reads, 1, 'a known name collision must not read from the file');
  chooseDestination(get, courseId);
  assert.equal(get('import-conflict').hidden, true);
  assert.equal(reads, 1);
  await confirm.click();
  assert.equal(reads, 2);
  assert.equal(get('course-select').value, courseId);
  assert.equal(get('app').dataset.view, 'study');
  assert.deepEqual((await listCourses(backend)).map(({ id }) => id), [courseId]);
  assert.deepEqual((await listCourseEntries(backend, courseId)).map(({ fileName }) => fileName), ['notes.txt']);
});

test('Teacher materials sorts naturally or by active import date and filters only the open course', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Proof workshop');
  const { courseId: otherId } = await ensureCourse(backend, 'Second workshop');
  await importFiles(backend, otherId, [{ name: 'Natural deduction.md', bytes: SAMPLE_MD() }]);
  const { get, downloads } = await openApp(t, backend);
  await courseCard(get, courseId).children[1].children[0].click();
  assert.match(get('study-material-empty').textContent, /Add materials/);
  get('course-add-materials').click();
  const word = syntheticDocx();
  const lean = bytesOf(leanSource);
  const originals = new Map([
    ['Week 10.md', bytesOf('# <em>Heading</em>\nA heading shown as text.')],
    ['Week 2.docx', word], ['Week 3.lean', lean], ['Week 1.txt', SAMPLE_TXT()],
  ]);
  const reads = [];
  get('file-input').files = [...originals].map(([name, bytes]) => ({
    name, async arrayBuffer() { reads.push(name); return bytes.buffer; },
  }));
  get('file-input').handlers.change();
  assert.deepEqual(reads, []);
  await get('import-confirm').click();
  assert.deepEqual(reads, [...originals.keys()]);
  const files = () => get('study-file-list').children.map(({ children }) => children[0].textContent);
  const alphabetical = ['Week 1.txt', 'Week 2.docx', 'Week 3.lean', 'Week 10.md'];
  assert.deepEqual(files(), alphabetical);
  assert.deepEqual(get('study-file-list').children[3].children.at(-1).children.map(child => child.textContent),
    ['Key concepts', 'Download original']);
  const wordRow = rowFor(get('entry-list'), 'Week 2.docx');
  assert.equal(wordRow.querySelector('.source-details').hidden, false);
  assert.equal(Boolean(wordRow.querySelector('.source-details').open), false);
  assert.ok(pageItemsOf(wordRow).length > 0);
  await get('study-file-list').children[1].children.at(-1).children.at(-1).click();
  assert.deepEqual(new Uint8Array(await downloads.at(-1).blob.arrayBuffer()), word);
  await get('study-file-list').children[2].children.at(-1).children.at(-1).click();
  assert.deepEqual(new Uint8Array(await downloads.at(-1).blob.arrayBuffer()), lean);

  const entries = await listCourseEntries(backend, courseId);
  assert.ok(entries.every(({ createdAt }) => Number.isFinite(Date.parse(createdAt))));
  const dates = new Map([
    ['Week 2.docx', '2026-12-01T00:00:00Z'], ['Week 3.lean', '2026-12-02T00:00:00Z'], ['Week 10.md', '2026-12-01T00:00:00Z'],
  ]);
  const txn = backend.transaction(['versions'], { mode: 'readwrite' });
  for (const { fileName, activeHash } of entries) {
    const key = versionKeyFor(courseId, fileName, activeHash);
    const version = await txn.get('versions', key);
    if (dates.has(fileName)) version.createdAt = dates.get(fileName);
    else delete version.createdAt;
    await txn.put('versions', key, version);
  }
  await txn.done;
  await get('course-select').handlers.change();
  const sorter = get('study-material-sort');
  sorter.value = 'latest';
  sorter.handlers.change();
  assert.deepEqual(files(), ['Week 3.lean', 'Week 2.docx', 'Week 10.md', 'Week 1.txt']);
  const query = get('study-material-query');
  query.value = 'natural deduction';
  query.handlers.input();
  assert.deepEqual(files(), ['Week 2.docx']);
  query.value = 'no match';
  query.handlers.input();
  assert.deepEqual(files(), []);
  assert.match(get('study-material-empty').textContent, /No files match/);
  await courseCard(get, otherId).children[1].children[0].click();
  assert.equal(query.value, '');
  assert.equal(sorter.value, 'name');
  assert.deepEqual(files(), ['Natural deduction.md']);
});

test('Teacher materials shows ordinary PDF headings, scoped to the open course, with source text folded', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Hydrology');
  const { courseId: otherId } = await ensureCourse(backend, 'Geology');
  const heading = 'Groundwater Flow';
  const originalHeading = 'Second page header';
  // Keep the PDF stream length and cross-reference offsets intact.
  const pdf = bytesOf(buildSamplePdf().toString('latin1').replace(
    `(${originalHeading})`, `(${heading})`.padEnd(originalHeading.length + 2),
  ));
  const { imported: [{ hash }] } = await importFiles(backend, otherId, [{ name: 'other.pdf', bytes: pdf }]);
  await realExtractDocument(backend, otherId, 'other.pdf', hash);

  const { get, downloads } = await openApp(t, backend);
  globalThis.selectionTestExtractDocument = realExtractDocument;
  await courseCard(get, courseId).children[1].children[0].click();
  get('course-add-materials').click();
  get('file-input').files = [{ name: 'handout.pdf', arrayBuffer: async () => pdf.buffer }];
  get('file-input').handlers.change();
  await get('import-confirm').click();

  const files = get('study-file-list');
  const [handout] = files.children;
  assert.equal(handout.children[0].textContent, 'handout.pdf');
  assert.deepEqual(handout.children.at(-1).children.map(child => child.textContent), ['Key concepts', 'Download original']);
  assert.ok(handout.children.every(({ textContent }) => !(textContent ?? '').includes('quadratic funding notes')));
  const row = rowFor(get('entry-list'), 'handout.pdf');
  const source = row.querySelector('.source-details');
  assert.equal(source.hidden, false);
  assert.equal(Boolean(source.open), false);
  assert.equal(pageItemsOf(row).length, 3);
  await handout.children.at(-1).children.at(-1).click();
  assert.deepEqual(new Uint8Array(await downloads.at(-1).blob.arrayBuffer()), pdf);

  const query = get('study-material-query');
  const search = () => {
    query.value = heading.toLowerCase();
    query.handlers.input();
    return files.children.map(({ children }) => children[0].textContent);
  };
  assert.deepEqual(search(), ['handout.pdf']);
  await courseCard(get, otherId).children[1].children[0].click();
  assert.deepEqual(search(), ['other.pdf']);
});

test('the current import receipt reports committed indexing and filters stale versions and callbacks', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Local course');
  const { courseId: otherId } = await ensureCourse(backend, 'Other course');
  const reused = { name: 'kept.md', bytes: SAMPLE_MD() };
  const old = { name: 'versioned.md', bytes: bytesOf('# Original\nKeep this source.') };
  await importFiles(backend, courseId, [reused, old]);
  await importFiles(backend, otherId, [reused]);
  const { get, readCurrentImportBatch, downloads } = await openApp(t, backend);
  await courseCard(get, courseId).children[1].children[0].click();
  get('course-add-materials').click();
  const added = { name: 'new.md', bytes: bytesOf('# Added\nRead the source.') };
  const proposed = { name: old.name, bytes: bytesOf('# Proposed\nInspect this version.') };
  get('file-input').files = [added, reused, reused, proposed].map(({ name, bytes }) => ({
    name, async arrayBuffer() { return bytes.buffer; },
  }));
  get('file-input').handlers.change();
  assert.equal(await readCurrentImportBatch(), null);
  await get('import-confirm').click();
  const batch = await readCurrentImportBatch();
  assert.equal(batch.courseId, courseId);
  assert.deepEqual(batch.materials.map(({ fileName, change, status }) => [fileName, change, status]),
    [['new.md', 'imported', 'indexed'], ['kept.md', 'reused', 'indexed']]);
  assert.equal(batch.candidates.length, 1);
  const [candidate] = batch.candidates;
  assert.equal(candidate.fileName, old.name);
  assert.ok([...batch.materials, candidate].every((item) => item.courseId === courseId && item.instanceId));
  assert.ok(batch.materials.every(({ activeHash, hash }) => activeHash === hash));
  assert.deepEqual(batch.materials.map(({ committed }) => committed), [2, 4]);

  await applyCandidate(backend, courseId, old.name, candidate.hash);
  await get('course-select').handlers.change();
  const row = rowFor(get('entry-list'), old.name);
  await row.querySelector('.download').click();
  assert.deepEqual(new Uint8Array(await downloads.at(-1).blob.arrayBuffer()), proposed.bytes);
  await row.querySelector('.versions-toggle').click();
  const previous = row.querySelector('.version-list').children.find(({ className }) => className === 'version');
  await previous.querySelector('button').click();
  assert.deepEqual(new Uint8Array(await downloads.at(-1).blob.arrayBuffer()), old.bytes);
  await removeMaterial(backend, courseId, added.name);
  await importFiles(backend, courseId, [added]);
  const updated = await readCurrentImportBatch();
  assert.deepEqual(updated.candidates, []);
  assert.deepEqual(updated.materials.map(({ fileName }) => fileName), [reused.name]);

  const held = holdNextResult(t, backend);
  const lateBatch = readCurrentImportBatch();
  await held.ready;
  get('course-add-materials').click();
  held.release();
  assert.equal(await lateBatch, null);
});

test('course cards support rename and confirmed removal while preserving the other course and its pending import', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Algebra');
  const { courseId: otherId } = await ensureCourse(backend, 'Statistics');
  const original = bytesOf('Shared reading');
  await importFiles(backend, courseId, [{ name: 'notes.txt', bytes: original }]);
  await importFiles(backend, otherId, [{ name: 'notes.txt', bytes: original }]);
  let proposedName = null;
  let confirmDelete = false;
  let deletionMessage;
  globalThis.prompt = () => proposedName;
  globalThis.confirm = (message) => { deletionMessage = message; return confirmDelete; };
  t.after(() => { delete globalThis.prompt; delete globalThis.confirm; });

  const first = (await openApp(t, backend)).get;
  const actions = () => courseCard(first, courseId).children[1].children;
  assert.deepEqual(actions().map(({ textContent }) => textContent), ['Open course', 'Rename', 'Delete']);
  assert.equal(actions()[1].getAttribute('aria-label'), 'Rename Algebra');
  await actions()[1].click();
  assert.equal(first('app-error').hidden, true);
  proposedName = '   ';
  await actions()[1].click();
  assert.match(first('app-error').textContent, /1 to 255 characters/);
  proposedName = ' Statistics ';
  await actions()[1].click();
  assert.match(first('app-error').textContent, /already uses the name/);
  proposedName = ' Linear Algebra ';
  await actions()[1].click();

  const { get, downloads } = await openApp(t, backend);
  assert.equal(get('app').dataset.view, 'courses');
  const renamed = courseCard(get, courseId);
  assert.equal(renamed.children[0].textContent, 'Linear Algebra');
  const remove = renamed.children[1].children[2];
  assert.equal(remove.getAttribute('aria-label'), 'Delete Linear Algebra');
  await remove.click();
  assert.match(deletionMessage, /Linear Algebra.*saved materials.*study progress.*original files on disk will be kept/);
  assert.deepEqual((await listCourseEntries(backend, courseId)).map(({ fileName }) => fileName), ['notes.txt']);

  await courseCard(get, otherId).children[1].children[0].click();
  get('nav-import').click();
  const delayed = Promise.withResolvers();
  get('file-input').files = [{ name: 'new.txt', arrayBuffer: () => delayed.promise }];
  get('file-input').handlers.change();
  chooseDestination(get, otherId);
  const importing = get('import-confirm').click();
  get('nav-courses').click();
  confirmDelete = true;
  await remove.click();
  assert.equal(get('course-select').value, otherId);
  assert.equal(courseCard(get, courseId), undefined);
  await renamed.children[1].children[0].click();
  assert.equal(get('app').dataset.view, 'courses');
  delayed.resolve(original.buffer);
  await importing;
  assert.deepEqual((await listCourseEntries(backend, otherId)).map(({ fileName }) => fileName), ['new.txt', 'notes.txt']);
  await rowFor(get('entry-list'), 'notes.txt').querySelector('.download').click();
  assert.deepEqual(new Uint8Array(await downloads[0].blob.arrayBuffer()), original);
});

test('deleting the last course discards its pending import and extraction', { timeout: 5000 }, async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Algebra');
  const { imported: [{ hash }] } = await importFiles(backend, courseId, [{ name: 'notes.pdf', bytes: SAMPLE_PDF() }]);
  const { get } = await openApp(t, backend);
  globalThis.confirm = () => true;
  t.after(() => { delete globalThis.confirm; });
  const started = Promise.withResolvers();
  const heldPage = Promise.withResolvers();
  globalThis.selectionTestExtractDocument = (db, course, fileName, version, options) =>
    extractApi.extractDocument(db, course, fileName, version, {
      ...options, pdfjsFactory: async () => ({
        numPages: async () => 1,
        getPage: async () => ({ getText() { started.resolve(options.signal); return heldPage.promise; } }),
      }),
    });
  const extracting = rowFor(get('entry-list'), 'notes.pdf').querySelector('.extract-start').click();
  const signal = await started.promise;
  const heldFile = Promise.withResolvers();
  get('file-input').files = [{ name: 'late.txt', arrayBuffer: () => heldFile.promise }];
  await get('file-input').handlers.change();
  chooseDestination(get, courseId);
  const importing = get('import-confirm').click();
  try {
    await courseCard(get, courseId).children[1].children[2].click();
    assert.equal(signal.aborted, true);
  } finally {
    heldPage.resolve('Late page text');
    heldFile.resolve(bytesOf('Late imported text').buffer);
    await Promise.all([extracting, importing]);
  }
  assert.equal(get('app').dataset.view, 'courses');
  assert.equal(get('courses-empty').hidden, false);
  assert.equal(get('course-select').disabled, true);
  assert.equal(get('pending-files').hidden, true);
  assert.equal(get('entry-list').children.length, 0);
  assert.equal(get('app-error').hidden, true);
  assert.deepEqual(await listCourses(backend), []);
  assert.deepEqual(await extractApi.listExtractedPages(backend, courseId, 'notes.pdf', hash), { record: null, pages: [] });
  const reopened = (await openApp(t, backend)).get;
  assert.equal(reopened('courses-empty').hidden, false);
});

test('deleting the active course drops a late Tutor answer and selects the surviving course', { timeout: 5000 }, async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Algebra');
  const { courseId: otherId } = await ensureCourse(backend, 'Statistics');
  const { imported: [{ hash }] } = await importFiles(backend, courseId,
    [{ name: 'notes.txt', bytes: bytesOf('Retrieval practice strengthens recall.') }]);
  await extractApi.extractDocument(backend, courseId, 'notes.txt', hash);
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  const invite = crypto.randomUUID();
  globalThis.location = new URL('http://127.0.0.1:8787/');
  globalThis.confirm = () => true;
  t.after(() => { delete globalThis.location; delete globalThis.confirm; });
  const { get } = await openApp(t, backend, async (url, init) => {
    if (url !== '/api/tutor') return { ok: false };
    assert.ok(new Headers(init.headers).get('X-Tutor-Invite') === invite);
    const input = JSON.parse(init.body);
    entered.resolve(init.signal);
    await response.promise;
    const [source] = input.sources;
    return Response.json(tutorResult(input, 'incomplete', {
      text: tutorEvidenceAnswer(input.language, source.excerpt),
      citations: [{ sourceId: source.id, quote: source.excerpt }],
    }));
  });
  await courseCard(get, courseId).children[1].children[0].click();
  const event = { preventDefault() {} };
  get('tutor-question').value = 'What is retrieval practice?';
  await get('tutor-preview-form').handlers.submit({ ...event, submitter: { value: 'tutor_answer' } });
  get('tutor-invite').value = invite;
  get('tutor-consent').checked = true;
  const pending = get('tutor-send-form').handlers.submit(event);
  const signal = await entered.promise;
  try {
    get('nav-courses').click();
    await courseCard(get, courseId).children[1].children[2].click();
    assert.equal(signal.aborted, true);
  } finally {
    response.resolve();
    await pending;
  }
  assert.equal(get('course-select').value, otherId);
  assert.equal(get('tutor-answer').children.length, 0);
  assert.equal(get('tutor-excerpts').children.length, 0);
  assert.equal(get('tutor-context').textContent, 'Course · Statistics');
});

test('import review focuses pending versions and keeps their localized count until resolved', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Biology');
  const names = ['cells.txt', 'plants.txt'];
  const { imported } = await importFiles(backend, courseId, names.map((name) => ({ name, bytes: bytesOf(`Original ${name}`) })));
  const { get } = await openApp(t, backend);
  get('nav-import').click();
  get('file-input').files = names.map((name) => ({ name, async arrayBuffer() { return bytesOf(`Edited ${name}`).buffer; } }));
  get('file-input').handlers.change();
  chooseDestination(get, courseId);
  await get('import-confirm').click();

  const review = get('import-review-versions');
  const disclosure = get('candidates');
  const summary = get('candidate-summary');
  assert.equal(review.hidden, false);
  assert.equal(disclosure.open, false);
  assert.equal(summary.textContent, 'Candidate versions: 2 pending review');
  review.click();
  disclosure.handlers.toggle();
  assert.equal(document.activeElement, summary);
  assert.equal(disclosure.open, true);
  assert.equal(review.getAttribute('aria-expanded'), 'true');

  for (const [language, count, browse] of [
    ['ms', 'Versi calon: 2 menunggu semakan', 'Layari bahan kursus'],
    ['zh', '候选版本：2 个待审', '浏览课程资料'],
    ['en', 'Candidate versions: 2 pending review', 'Browse course materials'],
  ]) {
    get('workspace-language').value = language;
    await get('workspace-language').handlers.change();
    assert.equal(summary.textContent, count);
    assert.equal(get('study-browse-label').textContent, browse);
    assert.equal(disclosure.open, true);
    assert.equal(review.hidden, false);
  }

  const candidates = get('candidate-list');
  const keepCurrent = () => candidates.children[0].querySelectorAll('button')[1];
  keepCurrent().focus();
  await keepCurrent().click();
  assert.equal(summary.textContent, 'Candidate versions: 1 pending review');
  assert.equal(document.activeElement, summary);
  keepCurrent().focus();
  await keepCurrent().click();
  assert.equal(disclosure.hidden, true);
  assert.equal(review.hidden, true);
  assert.equal(document.activeElement, get('import-open-course'));
  const entries = await listCourseEntries(backend, courseId);
  assert.deepEqual(entries.map(({ activeHash }) => activeHash), imported.map(({ hash }) => hash));
  assert.ok(entries.every(({ versions }) => versions.length === 2));
});

test('confirmed imports retry failed extraction and keep the original available', async (t) => {
  const backend = await createBackend();
  const { get, downloads } = await openApp(t, backend);
  const original = bytesOf('An eigenvector preserves its direction.');
  let reads = 0;
  get('file-input').files = [{ name: 'notes.txt', async arrayBuffer() { reads++; return original.buffer; } }];
  get('file-input').handlers.change();
  chooseDestination(get, null, 'Study notes');
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  globalThis.selectionTestExtractDocument = async () => {
    started.resolve();
    await gate.promise;
    throw new Error('test extraction fault');
  };
  const confirming = get('import-confirm').click();
  await started.promise;
  const row = rowFor(get('entry-list'), 'notes.txt');
  assert.equal(row.querySelector('.extract-start').textContent, 'Extracting…');
  assert.match(get('import-index-status').textContent, /Indexing… 0\/1/);
  assert.equal(get('import-open-course').textContent, 'Open course');
  gate.resolve();
  await confirming;
  assert.equal(row.querySelector('.extract-start').textContent, 'Retry extraction');
  assert.match(get('import-index-status').textContent, /Need attention: 1/);
  assert.match(get('import-index-issues').children[0].textContent, /notes\.txt.*test extraction fault/);
  assert.equal(Boolean(get('import-index-details').open), false);
  await row.querySelector('.download').click();
  assert.deepEqual(new Uint8Array(await downloads[0].blob.arrayBuffer()), original);
  globalThis.selectionTestExtractDocument = realExtractDocument;
  await get('import-retry-index').click();
  assert.equal(reads, 1);
  assert.equal(get('import-index-details').hidden, true);
  assert.equal(get('import-open-course').textContent, 'Continue studying');
  assert.equal(get('study-outline').children.length, 1);
});

test('removing and reimporting queued material indexes the new instance alongside other imports', { timeout: 5000 }, async (t) => {
  const backend = await createBackend();
  const { get } = await openApp(t, backend);
  const fixture = bytesOf('Material content for the course');
  const started = Promise.withResolvers();
  const pendingPage = Promise.withResolvers();
  const runs = [];
  let replacement;
  let pdfSignal;
  globalThis.selectionTestExtractDocument = (db, course, fileName, hash, options) => {
    runs.push({ fileName, instanceId: options.instanceId });
    if (fileName !== 'first.pdf') return realExtractDocument(db, course, fileName, hash, options);
    pdfSignal = options.signal;
    return extractApi.extractDocument(db, course, fileName, hash, {
      ...options, pdfjsFactory: async () => ({
        numPages: async () => 1,
        getPage: async () => ({ getText() { started.resolve(); return pendingPage.promise; } }),
      }),
    });
  };
  Object.defineProperty(globalThis, 'confirm', { configurable: true, value: () => true });
  t.after(() => { delete globalThis.confirm; });
  const input = get('file-input');
  input.files = ['first.pdf', 'queued.txt', 'retained.txt'].map((name) => ({ name, arrayBuffer: async () => fixture.buffer }));
  input.handlers.change();
  chooseDestination(get, null, 'Queue removal');
  const confirming = get('import-confirm').click();
  try {
    await started.promise;
    const [{ id: courseId }] = await listCourses(backend);
    const row = (name) => rowFor(get('entry-list'), name);
    assert.equal(row('queued.txt').querySelector('.extract-start').textContent, 'Queued for indexing');
    const [removed] = await listVersions(backend, courseId, 'queued.txt');
    await row('queued.txt').querySelector('.remove-material').click();
    assert.equal(pdfSignal.aborted, false);
    input.files = [{ name: 'queued.txt', arrayBuffer: async () => fixture.buffer }];
    input.handlers.change();
    chooseDestination(get, courseId);
    await get('import-confirm').click();
    [replacement] = await listVersions(backend, courseId, 'queued.txt');
    assert.equal(replacement.hash, removed.hash);
    assert.notEqual(replacement.instanceId, removed.instanceId);
    assert.equal(row('queued.txt').querySelector('.extract-start').textContent, 'Queued for indexing');
    await row('first.pdf').querySelector('.remove-material').click();
    assert.equal(pdfSignal.aborted, true);
  } finally {
    pendingPage.resolve('unexpected old text');
    await confirming;
  }
  assert.deepEqual(runs.map(({ fileName }) => fileName), ['first.pdf', 'retained.txt', 'queued.txt']);
  assert.equal(runs[2].instanceId, replacement.instanceId);
  assert.deepEqual(rowsOf(get('entry-list')).map(({ dataset }) => dataset.fileName), ['queued.txt', 'retained.txt']);
  assert.equal(pageItemsOf(rowFor(get('entry-list'), 'queued.txt')).length, 1);
  assert.match(get('import-index-status').textContent, /Files saved: 1\. Indexed: 1\./);
  assert.equal(get('import-index-details').hidden, true);
  assert.equal(get('study-outline').children.length, 2);
});

// A2 regression: refreshStudyPlan reads every open draft before
// replacing the outline and restores each answer to the same exercise,
// matched by course, file name, version hash, reference kind and page or
// line number. Extraction finishing triggers that refresh while the user
// is typing, so the draft must survive the redraw.
test('a study draft survives a study plan redraw and lands back on the same exercise', { timeout: 5000 }, async (t) => {
  const backend = await createBackend();
  const event = { preventDefault() {} };
  const fileName = 'draft-notes.md';
  const bytes = bytesOf(`# Draft heading

Body line for the draft exercise.

## Second source heading
Another independent exercise.`);
  const app = await openApp(t, backend);
  const input = app.get('file-input');
  input.files = [{ name: fileName, arrayBuffer: async () => bytes.buffer }];
  await input.handlers.change();
  chooseDestination(app.get, null, 'A2 Draft course');
  await app.get('import-confirm').handlers.click();
  const courseId = app.get('course-select').value;
  const row = rowFor(app.get('entry-list'), fileName);
  assert.ok(row, 'the imported file renders a course material row');

  const outline = app.get('study-outline');
  const steps = outline.children[0].children[1].children;
  assert.ok(steps.length >= 2, 'at least two exercises validate draft isolation');
  const step = steps[steps.length - 1];
  const form = step.children[step.children.length - 1];
  const [label, , ] = form.children;
  const answer = label.children[1];
  const draft = 'a partial answer typed while the plan refreshes';
  answer.value = draft;

  // The redraw path under test: refreshStudyPlan replaces the outline.
  // It is the function onStartExtraction calls after every run settles,
  // so drive it through the real UI path: re-run extraction (resume).
  await rowFor(app.get('entry-list'), fileName).querySelector('.extract-start').click();

  const redoneSteps = app.get('study-outline').children[0].children[1].children;
  const redoneStep = redoneSteps[redoneSteps.length - 1];
  const redoneForm = redoneStep.children[redoneStep.children.length - 1];
  const [redoneLabel, , ] = redoneForm.children;
  const redoneAnswer = redoneLabel.children[1];
  assert.equal(redoneAnswer.value, draft);

  // The draft must stay matched to its own exercise, not bleed into a
  // different step or a different version of the same file.
  const otherSteps = redoneSteps.filter((_, index) => index !== redoneSteps.length - 1);
  for (const other of otherSteps) {
    const otherForm = other.children[other.children.length - 1];
    const otherAnswer = otherForm.children[0].children[1];
    assert.notEqual(otherAnswer.value, draft);
  }
  assert.equal(app.get('app-error').hidden, true);

  // An emptied draft stays cleared after the next redraw.
  redoneAnswer.value = '   ';
  await rowFor(app.get('entry-list'), fileName).querySelector('.extract-start').click();
  const clearedSteps = app.get('study-outline').children[0].children[1].children;
  const clearedStep = clearedSteps[clearedSteps.length - 1];
  const clearedForm = clearedStep.children[clearedStep.children.length - 1];
  const clearedAnswer = clearedForm.children[0].children[1];
  assert.equal(clearedAnswer.value, '');

  // Same-course import triggers refreshLibrary -> resetStudy, which used to
  // clear every draft before refreshStudyPlan could read them. Drive the real
  // import UI path and assert the draft comes back on its own exercise.
  const restoredAnswer = clearedAnswer;
  restoredAnswer.value = 'draft kept across a same-course import';
  const secondBytes = bytesOf(`# Second import

Another body line.`);
  const importInput = app.get('file-input');
  importInput.files = [{ name: 'second-import.md', arrayBuffer: async () => secondBytes.buffer }];
  await importInput.handlers.change();
  chooseDestination(app.get, courseId);
  await app.get('import-confirm').handlers.click();
  assert.ok(rowFor(app.get('entry-list'), 'second-import.md'), 'the second file renders a row');
  const afterImportSteps = app.get('study-outline').children[0].children[1].children;
  const afterImportStep = afterImportSteps[afterImportSteps.length - 1];
  const afterImportForm = afterImportStep.children[afterImportStep.children.length - 1];
  const afterImportAnswer = afterImportForm.children[0].children[1];
  assert.equal(afterImportAnswer.value, 'draft kept across a same-course import');

  // A failed study-plan load must not discard unread drafts either: the
  // course map build fails once, the outline is replaced, and the
  // next successful load restores the draft to the same exercise.
  afterImportAnswer.value = 'draft kept across a failed study-plan load';
  const originalBuild = globalThis.selectionTestBuildCourseMap;
  globalThis.selectionTestBuildCourseMap = async () => { throw new Error('planned study-plan failure'); };
  try {
    await rowFor(app.get('entry-list'), fileName).querySelector('.extract-start').click();
    assert.ok(String(app.get('study-status').textContent).includes('Could not load study plan'));
  } finally {
    globalThis.selectionTestBuildCourseMap = originalBuild;
  }
  await rowFor(app.get('entry-list'), fileName).querySelector('.extract-start').click();
  const recoveredSteps = app.get('study-outline').children[0].children[1].children;
  const recoveredStep = recoveredSteps[recoveredSteps.length - 1];
  const recoveredForm = recoveredStep.children[recoveredStep.children.length - 1];
  const recoveredAnswer = recoveredForm.children[0].children[1];
  assert.equal(recoveredAnswer.value, 'draft kept across a failed study-plan load');

  const entered = recoveredAnswer.value;
  const originalAppend = globalThis.selectionTestAppendAttempt;
  const waiting = Promise.withResolvers();
  const currentForm = () => app.get('study-outline').children[0].children[1].children.at(-1).children.at(-1);
  let calls = 0;
  globalThis.selectionTestAppendAttempt = async (...args) => {
    calls++;
    if (calls === 1) { await waiting.promise; throw Error('planned save failure'); }
    return originalAppend(...args);
  };
  try {
    const saving = recoveredForm.handlers.submit(event);
    try {
      await rowFor(app.get('entry-list'), fileName).querySelector('.extract-start').click();
      assert.notEqual(currentForm(), recoveredForm);
      assert.equal(currentForm().children[1].disabled, true);
      await currentForm().handlers.submit(event);
      assert.equal(calls, 1);
    } finally { waiting.resolve(); await saving; }
    assert.equal(currentForm().children[1].disabled, false);
    assert.equal(currentForm().children[0].children[1].value, entered);
    assert.equal(app.get('study-history').children.length, 0);
    await currentForm().handlers.submit(event);
    assert.equal(calls, 2);
    assert.equal(currentForm().children[0].children[1].value, '');
    assert.equal(app.get('study-history').children.length, 1);
  } finally { globalThis.selectionTestAppendAttempt = originalAppend; }
});

test('a new local course can import, search, study and restore append-only answers', async (t) => {
  const backend = await createBackend();
  const event = { preventDefault() {} };
  const fileName = 'field-notes.md';
  const passage = '<img src=x onerror=alert(1)> Quartz responds to pressure.';
  const original = bytesOf(`Introduction to the lab\n# <b>Quartz</b>\n${passage}\n\n## Calibration\nAn oscillator has a reference frequency.`);
  const replacement = bytesOf('# Revised Quartz\nA replacement for the original passage.');
  const other = await ensureCourse(backend, 'Z Other course');
  const first = await openApp(t, backend);
  const upload = async (app, bytes, courseId) => {
    const input = app.get('file-input');
    input.files = [{ name: fileName, arrayBuffer: async () => bytes.buffer }];
    await input.handlers.change();
    chooseDestination(app.get, courseId, 'A Synthetic lab');
    await app.get('import-confirm').handlers.click();
  };
  await upload(first, original);
  const courseId = first.get('course-select').value;

  first.get('search-mode').value = 'literal';
  first.get('search-query').value = 'Quartz responds';
  await first.get('search-form').handlers.submit(event);
  const searchHit = first.get('search-results').children[0];
  assert.match(searchHit.children[0].textContent, /Line 3/);
  assert.equal(searchHit.children[1].textContent, passage);

  const outline = first.get('study-outline').children[0];
  const steps = outline.children[1].children;
  assert.equal(outline.children[0].textContent, fileName);
  assert.deepEqual(steps.map((step) => step.children[0].textContent), [
    'field-notes.md · Line 1', '<b>Quartz</b> · Lines 2–3 · exercise on line 3',
    'Calibration · Lines 5–6 · exercise on line 6',
  ]);
  const [location, open, download, form] = steps[1].children;
  assert.equal(location.innerHTML, undefined);
  await open.click();
  const refDetail = location.children[0];
  assert.equal(refDetail.dataset.number, '3');
  assert.equal(refDetail.dataset.kind, 'text-line');
  assert.ok(refDetail.textContent.endsWith(passage));
  assert.equal(refDetail.innerHTML, undefined);
  await download.click();
  assert.deepEqual(new Uint8Array(await first.downloads[0].blob.arrayBuffer()), original);

  const [label, save, feedback] = form.children;
  const answer = label.children[1];
  const responses = ['<script>first explanation</script>', 'Quartz changes when pressure is applied.'];
  answer.value = '   ';
  await form.handlers.submit(event);
  assert.match(feedback.textContent, /Enter an answer/);
  assert.equal(first.get('study-history').children.length, 0);
  for (const response of responses) {
    answer.value = response;
    const saving = form.handlers.submit(event);
    assert.equal(save.disabled, true);
    await form.handlers.submit(event);
    await saving;
    assert.match(feedback.textContent, /Answer saved.*ungraded/);
    assert.ok(feedback.textContent.endsWith(passage));
    assert.equal(feedback.innerHTML, undefined);
  }

  const second = await openApp(t, backend);
  const history = second.get('study-history');
  assert.equal(second.get('course-select').value, courseId);
  assert.deepEqual(history.children.map((row) => row.children[3].textContent).sort(), responses.slice().sort());
  assert.ok(history.children.every((row) => row.children[3].innerHTML === undefined));
  const select = second.get('course-select');
  select.value = other.courseId;
  await select.handlers.change();
  assert.equal(history.children.length, 0);
  assert.equal(second.get('study-outline').children.length, 0);
  select.value = courseId;
  await select.handlers.change();
  assert.equal(history.children.length, 2);

  await upload(second, replacement, courseId);
  assert.equal((await listCourseEntries(backend, courseId))[0].activeHash, refDetail.dataset.hash);
  await second.get('candidate-list').children[0].querySelectorAll('button')[0].click();
  assert.match(second.get('study-outline').children[0].children[1].children[0].children[0].textContent, /Revised Quartz/);
  const [oldLocation, , , , oldOpen, oldDownload] = history.children[0].children;
  await oldOpen.click();
  assert.equal(oldLocation.children[0].dataset.hash, refDetail.dataset.hash);
  assert.ok(oldLocation.children[0].textContent.endsWith(passage));
  await oldDownload.click();
  assert.deepEqual(new Uint8Array(await second.downloads[0].blob.arrayBuffer()), original);

  const remove = rowFor(second.get('entry-list'), fileName).querySelector('.remove-material');
  let accept = false;
  Object.defineProperty(globalThis, 'confirm', { configurable: true, value(message) {
    assert.match(message, /field-notes\.md.*all its local versions.*A Synthetic lab.*original disk files/);
    return accept;
  } });
  t.after(() => { delete globalThis.confirm; });
  await remove.click();
  assert.equal((await listCourseEntries(backend, courseId)).length, 1);
  accept = true;
  await remove.click();
  assert.equal(second.get('study-outline').children.length, 0);
  assert.equal(second.get('local-chapters').children.length, 0);
  assert.equal(second.get('search-results').children.length, 0);
  assert.equal(second.get('search').hidden, true);
  assert.equal(history.children.length, 2);
  assert.ok(history.children.every((item) => item.children.at(-1).textContent === 'Source unavailable in this course'));
  const afterRemoval = (await openApp(t, backend)).get;
  assert.equal(afterRemoval('app').dataset.view, 'courses');
  assert.equal(afterRemoval('entry-list').children.length, 0);
  assert.equal(afterRemoval('study-history').children.length, 2);
});

test('a selected chapter opens its original and supports localized mock loading, failure and recovery', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Active course');
  const { courseId: otherCourse } = await ensureCourse(backend, 'Other course');
  const passage = 'Retrieval practice strengthens recall.';
  const { imported } = await importFiles(backend, courseId, [{ name: 'notes.txt', bytes: bytesOf(passage) }]);
  await extractApi.extractDocument(backend, courseId, 'notes.txt', imported[0].hash);
  const requests = [];
  const invite = crypto.randomUUID();
  const firstReply = Promise.withResolvers();
  const firstEntered = Promise.withResolvers();
  globalThis.location = new URL('http://127.0.0.1:8787/');
  t.after(() => { delete globalThis.location; });
  const { get } = await openApp(t, backend, async (url, init) => {
    if (url !== '/api/tutor') return { ok: false };
    assert.ok(new Headers(init.headers).get('X-Tutor-Invite') === invite);
    const input = JSON.parse(init.body);
    requests.push(input);
    if (requests.length === 1) {
      firstEntered.resolve();
      await firstReply.promise;
    }
    if (input.operation === 'course_outline' && !requests.some((row) => row.language === 'zh')) {
      return Response.json(tutorResult(input, 'unavailable', null, 'provider_unavailable'), { status: 503 });
    }
    const citation = { sourceId: input.sources[0].id, quote: passage };
    if (input.operation === 'course_outline') {
      return Response.json(tutorResult(input, 'complete', [{ title: 'Retrieval practice', concepts: ['recall'], citations: [citation] }]));
    }
    return Response.json(tutorResult(input, 'incomplete', {
      text: tutorEvidenceAnswer(input.language, passage),
      citations: [citation],
    }));
  });
  const preview = get('tutor-preview-form');
  const send = get('tutor-send-form');
  const event = { preventDefault() {} };
  const chapter = get('local-chapters').children[0].children[0];
  await chapter.click();
  assert.match(get('tutor-context').textContent, /^Chapter · notes\.txt/);
  assert.equal(get('concept-content').children[1].textContent, passage);
  assert.equal(get('concept-ask').hidden, false);
  get('concept-ask').handlers.click();
  assert.equal(get('tutor-panel').open, true);
  get('tutor-question').value = 'What is retrieval practice?';
  await preview.handlers.submit({ ...event, submitter: { value: 'tutor_answer' } });
  assert.match(get('tutor-excerpts').children[1].textContent, /notes\.txt.*Line 1.*Retrieval practice/);
  assert.equal(requests.length, 0);
  get('tutor-invite').value = invite;
  await send.handlers.submit(event);
  assert.equal(requests.length, 0);
  get('tutor-consent').checked = true;
  const pendingAnswer = send.handlers.submit(event);
  await firstEntered.promise;
  assert.match(get('tutor-status').textContent, /Running the local mock/);
  firstReply.resolve();
  await pendingAnswer;
  assert.equal(requests.length, 1);
  const [source] = requests[0].sources;
  assert.match(source.id, /^s_[0-9a-f]{64}$/);
  assert.deepEqual(requests[0].consent, { accepted: true, courseId, sourceIds: [source.id] });
  const answer = get('tutor-answer');
  assert.equal(answer.children[0].textContent, 'Tutor preview');
  assert.match(answer.children[2].textContent, /Evidence incomplete/);
  assert.match(answer.children[3].textContent, /answer unverified/);
  assert.equal(answer.children.at(-1).href, '#study');
  const citation = answer.children.find((child) => child.textContent?.includes('Line 1'));
  await citation.children[0].click();
  assert.equal(citation.children.at(-1).dataset.hash, imported[0].hash);
  assert.equal(answer.children.length, 0);

  await preview.handlers.submit({ ...event, submitter: { value: 'course_outline' } });
  get('tutor-invite').value = invite;
  get('tutor-consent').checked = true;
  await send.handlers.submit(event);
  assert.deepEqual(requests.map(({ operation }) => operation), ['tutor_answer', 'course_outline']);
  assert.equal(get('tutor-outline').children.at(-1).href, '#study');
  assert.equal(answer.children.length, 0);
  get('workspace-language').value = 'ms';
  await get('workspace-language').handlers.change();
  assert.equal(document.documentElement.lang, 'ms');
  get('tutor-question').value = 'Apakah retrieval practice?';
  await preview.handlers.submit({ ...event, submitter: { value: 'tutor_answer' } });
  get('tutor-invite').value = invite;
  get('tutor-consent').checked = true;
  await send.handlers.submit(event);
  assert.equal(requests[2].language, 'ms');
  assert.match(answer.children[3].textContent, /Petikan kursus berkaitan.*Retrieval practice/);

  const added = await importFiles(backend, courseId, [{ name: 'z-notes.txt', bytes: bytesOf('A new source for this revision.') }]);
  await extractApi.extractDocument(backend, courseId, 'z-notes.txt', added.imported[0].hash);
  get('workspace-language').value = 'zh';
  await get('workspace-language').handlers.change();
  assert.equal(document.documentElement.lang, 'zh');
  await preview.handlers.submit({ ...event, submitter: { value: 'course_outline' } });
  get('tutor-invite').value = invite;
  get('tutor-consent').checked = true;
  await send.handlers.submit(event);
  assert.equal(requests[3].language, 'zh');
  assert.notEqual(requests[3].materialRevision, requests[1].materialRevision);
  assert.equal(requests[3].sources[0].id, source.id);
  assert.equal(get('mock-chapters-group').hidden, false);
  assert.match(get('tutor-outline').children[1].textContent, /有可用证据/);
  const concept = get('mock-chapters').children[0].children[1].children[0].children[0];
  await concept.click();
  assert.match(get('tutor-context').textContent, /^概念 · recall/);
  assert.equal(get('concept-content').children[0].textContent, 'recall');
  get('course-select').value = otherCourse;
  await get('course-select').handlers.change();
  assert.equal(answer.children.length, 0);
  assert.equal(get('tutor-outline').children.length, 0);
  assert.equal(get('concept-content').children.length, 0);
});

test('reader navigation invalidates Tutor previews and prefers the visible committed passage', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Recall workshop');
  const slides = 'Week 1 recall.pdf';
  const notes = 'Week 2 exercises.txt';
  const pdfPages = ['Retrieval practice strengthens recall.', 'Retrieval practice rehearses recall.'];
  const textLines = ['Retrieval practice checks recall.', ...Array(80).fill(''), 'Retrieval practice improves recall.'];
  const { imported } = await importFiles(backend, courseId, [
    { name: slides, bytes: bytesOf('Mock PDF original') },
    { name: notes, bytes: bytesOf(textLines.join('\n')) },
  ]);
  const versions = new Map(imported.map(({ fileName, hash }) => [fileName, hash]));
  await extractApi.extractDocument(backend, courseId, slides, versions.get(slides), {
    pdfjsFactory: async () => ({
      numPages: async () => pdfPages.length,
      getPage: async (number) => ({ getText: async () => pdfPages[number - 1] }),
    }),
  });
  await extractApi.extractDocument(backend, courseId, notes, versions.get(notes));

  const invite = crypto.randomUUID();
  const sent = [];
  const mockEntered = Promise.withResolvers();
  const mockReply = Promise.withResolvers();
  globalThis.location = new URL('http://127.0.0.1:8787/');
  t.after(() => { delete globalThis.location; });
  const { get } = await openApp(t, backend, async (url, init) => {
    if (url !== '/api/tutor') return { ok: false };
    assert.ok(new Headers(init.headers).get('X-Tutor-Invite') === invite);
    const input = JSON.parse(init.body);
    sent.push(input);
    mockEntered.resolve(init.signal);
    await mockReply.promise;
    const [source] = input.sources;
    return Response.json(tutorResult(input, 'incomplete', {
      text: tutorEvidenceAnswer(input.language, source.excerpt),
      citations: [{ sourceId: source.id, quote: source.excerpt }],
    }));
  }, async () => ({
    numPages: async () => pdfPages.length,
    async renderPage(number, canvas) { canvas.dataset.page = String(number); },
  }));
  const event = { preventDefault() {} };
  const context = get('tutor-context');
  const excerpts = get('tutor-excerpts');
  const sendForm = get('tutor-send-form');
  const preview = (submitter) => get('tutor-preview-form').handlers.submit({ ...event, submitter });
  const send = () => {
    get('tutor-invite').value = invite;
    get('tutor-consent').checked = true;
    return sendForm.handlers.submit(event);
  };
  const files = get('study-file-list').children;
  get('tutor-question').value = 'What is retrieval practice?';
  await files[0].children[0].click();
  assert.match(context.textContent, /^Week 1 recall\.pdf/);
  assert.equal(get('tutor-explain').hidden, false);
  const controls = get('original-controls').children;
  await preview();
  assert.match(excerpts.children[1].textContent, /Page 1.*strengthens recall/);
  await controls.find(({ textContent }) => textContent === 'Next page').click();
  assert.match(context.textContent, /Page 2$/);
  assert.equal(sendForm.hidden, true);
  assert.equal(excerpts.children.length, 0);
  await send();
  assert.equal(sent.length, 0);
  await preview();
  assert.match(excerpts.children[1].textContent, /Page 2.*rehearses recall/);
  assert.ok(excerpts.children.slice(1).every(({ textContent }) => /Week 1 recall\.pdf · Page 2/.test(textContent)));
  const pendingSend = send();
  const signal = await mockEntered.promise;
  assert.equal(sent[0].sources[0].excerpt, pdfPages[1]);
  await controls.find(({ textContent }) => textContent === 'Previous page').click();
  assert.equal(signal.aborted, true);
  mockReply.resolve();
  await pendingSend;
  assert.equal(get('tutor-answer').children.length, 0);

  const heldPreview = holdNextResult(t, backend);
  const previousPreview = preview();
  await heldPreview.ready;
  await controls.find(({ textContent }) => textContent === 'Next page').click();
  heldPreview.release();
  await previousPreview;
  assert.equal(sendForm.hidden, true);
  assert.equal(excerpts.children.length, 0);

  const heldLocation = holdNextResult(t, backend);
  const previousPage = controls.find(({ textContent }) => textContent === 'Previous page').click();
  await heldLocation.ready;
  assert.match(context.textContent, /Page 1$/);
  const pendingPreview = preview();
  assert.equal(sendForm.hidden, true);
  await controls.find(({ textContent }) => textContent === 'Next page').click();
  heldLocation.release();
  await Promise.all([previousPage, pendingPreview]);
  assert.match(context.textContent, /Page 2$/);
  assert.equal(sendForm.hidden, true);

  await files[1].children[0].click();
  await preview();
  assert.match(excerpts.children[1].textContent, /Line 1\b.*checks recall/);
  await get('original-controls').children.find(({ textContent }) => textContent.startsWith('Next ')).click();
  assert.match(get('original-status').textContent, /Lines 81–82/);
  assert.match(context.textContent, /Line 82$/);
  assert.equal(sendForm.hidden, true);
  await preview();
  assert.match(excerpts.children[1].textContent, /Line 82.*improves recall/);
  await preview({ value: 'lesson_summary' });
  assert.equal(sent.length, 1);
  assert.deepEqual(excerpts.children.map(({ textContent }) => textContent), [`${notes} · Line 82 — ${textLines.at(-1)}`]);
  await send();
  assert.equal(sent[1].operation, 'lesson_summary');
  assert.match(get('tutor-answer').children[0].textContent, /Lesson summary preview/);
  assert.match(get('tutor-answer').children[1].textContent, /Synthetic mock · Evidence incomplete/);
});

test('Study Space switches between partial files, exact original locations and a focused concept quiz', async (t) => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'A Signal processing');
  const { courseId: other } = await ensureCourse(backend, 'B Statistics');
  const slides = 'Week 10 transfer.pdf';
  const notes = 'Week 2 notes.md';
  const unsafeText = '<img src=x onerror=alert(1)> A transform separates frequency components.';
  const pdfBytes = bytesOf('Mock slides used by the reader');
  const { imported } = await importFiles(backend, courseId, [
    { name: slides, bytes: pdfBytes },
    { name: notes, bytes: bytesOf(`# Harmonics\n${unsafeText}\nA sine wave has a single frequency.`) },
  ]);
  const versions = new Map(imported.map(({ fileName, hash }) => [fileName, hash]));
  await extractApi.extractDocument(backend, courseId, notes, versions.get(notes));
  await assert.rejects(extractApi.extractDocument(backend, courseId, slides, versions.get(slides), {
    pdfjsFactory: async () => ({
      numPages: async () => 2,
      async getPage(number) {
        if (number === 2) throw new Error('Synthetic interruption');
        return { getText: async () => 'Transfer function\nThe output is related to the input.' };
      },
    }),
  }), /Synthetic interruption/);

  const firstPage = Promise.withResolvers();
  const firstRender = Promise.withResolvers();
  const requests = [];
  let loads = 0;
  let disposals = 0;
  const { get } = await openApp(t, backend, async (url) => {
    requests.push(url);
    return { ok: false };
  }, async (scope, file, hash, readBytes, { registerDisposal }) => {
    assert.equal(scope, courseId);
    assert.equal(file, slides);
    assert.equal(hash, versions.get(slides));
    assert.deepEqual(await readBytes(), pdfBytes);
    const load = ++loads;
    registerDisposal(async () => { disposals++; });
    return {
      numPages: async () => 2,
      async renderPage(number, canvas, { signal }) {
        if (load === 1 && number === 1) {
          firstPage.resolve(signal);
          await firstRender.promise;
        }
        canvas.dataset.page = String(number);
      },
    };
  });
  const fileList = get('study-file-list');
  assert.deepEqual(fileList.children.map((row) => row.children[0].textContent), [notes, slides]);
  assert.match(get('study-coverage').textContent, /Partial coverage.*1\/2/);
  assert.match(fileList.children[1].children[1].textContent, /Partial coverage.*1\/2/);
  const firstOpen = fileList.children[1].children[0].click();
  const firstSignal = await firstPage.promise;
  await get('original-controls').children.find(({ textContent }) => textContent === 'Next page').click();
  assert.equal(firstSignal.aborted, true);
  assert.equal(get('original-content').children[0].dataset.page, '2');
  assert.equal(get('tutor-context').hidden, false);
  assert.ok(get('tutor-context').textContent.endsWith(`${slides} · Page 2`));
  get('study-topics').click();
  assert.equal(fileList.hidden, true);
  assert.equal(get('study-topic-list').hidden, false);
  const chapter = get('local-chapters').children[0];
  await chapter.children[1].children[0].children[0].click();
  firstRender.resolve();
  await firstOpen;
  assert.equal(disposals, 1);
  assert.equal(get('original-reader').hidden, true);
  assert.equal(get('original-content').children.length, 0);
  const lesson = get('concept-content');
  assert.equal(lesson.children[1].textContent, unsafeText);
  assert.equal(lesson.children[1].innerHTML, undefined);
  assert.match(get('tutor-context').textContent, /Week 2 notes\.md.*Line 2/);
  const quizForm = () => lesson.children.at(-1).children[0].children.at(-1);
  await lesson.children.find((item) => item.textContent === 'Quiz me').click();
  const answer = quizForm().children[0].children[1];
  assert.equal(document.activeElement, answer);
  assert.match(get('progress-summary').textContent, /^0\/2.*0%/);
  answer.value = '<script>My account of harmonics</script>';
  await quizForm().handlers.submit({ preventDefault() {} });
  assert.match(quizForm().children[2].textContent, /Answer saved.*ungraded/);
  assert.match(get('progress-summary').textContent, /^0\/2.*0%/);
  const review = () => quizForm().children[3];
  assert.equal(review().children[1].textContent, '<script>My account of harmonics</script>');
  assert.equal(review().children[1].innerHTML, undefined);
  await review().children.find((item) => item.textContent === 'Open original').click();
  const line = get('original-content').children[0].children[1];
  assert.equal(line.getAttribute('aria-current'), 'location');
  assert.equal(line.textContent, unsafeText);
  assert.equal(line.innerHTML, undefined);
  await get('original-controls').children.find((item) => item.textContent === 'Back to quiz').click();
  assert.equal(review().children[1].textContent, '<script>My account of harmonics</script>');
  await review().children.find((item) => item.textContent === 'Mark as studied').click();
  assert.match(get('progress-summary').textContent, /^1\/2.*50%/);
  assert.equal(get('progress-remaining').children.length, 1);
  get('nav-progress').click();
  await get('progress-next').children[1].click();
  assert.equal(get('nav-study').getAttribute('aria-current'), 'page');
  assert.equal(lesson.children[0].textContent, 'Transfer function');

  get('search-mode').value = 'literal';
  get('search-query').value = 'related to the input';
  await get('search-form').handlers.submit({ preventDefault() {} });
  await get('search-results').children[0].children[2].click();
  assert.equal(get('original-content').children[0].dataset.page, '1');
  get('course-select').value = other;
  await get('course-select').handlers.change();
  assert.equal(disposals, 2);
  assert.equal(get('original-reader').hidden, true);
  assert.equal(get('study-file-list').children.length, 0);
  assert.deepEqual(requests, []);
});

test('saving A directly after extracting B preserves the answer and its original reference', async (t) => {
  const backend = await createBackend();
  const event = { preventDefault() {} };
  const { courseId } = await ensureCourse(backend, 'A3 Study course');
  const aName = 'a-notes.md';
  const bName = 'b-notes.md';
  const passage = 'A original target line';
  const aBytes = bytesOf(`# A original heading\n${passage}`);
  const bBytes = bytesOf('# B original heading\nB original target line');
  await importFiles(backend, courseId, [{ name: aName, bytes: aBytes }, { name: bName, bytes: bBytes }]);
  const { get } = await openApp(t, backend);

  const extract = (name) => rowFor(get('entry-list'), name).querySelector('.extract-start').click();
  const studyFile = (name) => get('study-outline').children.find((file) => file.children[0].textContent === name);
  const aStep = () => studyFile(aName).children[1].children[0];
  await extract(aName);
  const [originalLocation, openOriginal, , originalForm] = aStep().children;
  await openOriginal.click();
  const { hash } = originalLocation.children[0].dataset;
  const response = '  Answer pinned to A original\nSecond line.  ';
  originalForm.children[0].children[1].value = response;
  assert.equal(studyFile(bName), undefined);

  await extract(bName);
  assert.ok(studyFile(bName), 'the extracted B exercise appears in the study plan');
  const form = aStep().children.at(-1);
  assert.notEqual(form, originalForm);
  const history = get('study-history');
  const before = history.children.length;
  await form.handlers.submit(event);

  assert.equal(history.children.length, before + 1);
  const [location, , , savedAnswer, openSaved] = history.children[0].children;
  assert.equal(savedAnswer.textContent, response);
  const [saved] = await studyModule.listAttempts(backend, courseId);
  assert.equal(saved.answer, response);
  assert.partialDeepStrictEqual(saved.ref, { courseId, fileName: aName, hash, kind: 'text-line', number: 2 });
  await openSaved.click();
  assert.ok(location.children[0].textContent.endsWith(passage));
});
