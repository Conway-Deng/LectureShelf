import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { allChunks, analysisDraft, pruneAnalysisChunks } from '../src/shelf-course-engine.mjs';
import { createLessonWorkspace } from '../src/shelf-lesson-workspace.mjs';
import { ORGANIZATION_API, ORGANIZATION_CONSENT_API, ORGANIZATION_GRANT_HEADER } from '../src/shelf-organization-contract.mjs';
import { FLASH_MODEL } from '../src/shelf-organization-wire.mjs';
import worker, { TutorLedger } from '../worker/index.mjs';

test('pruneAnalysisChunks collapses incremental-reveal slides, strips pure noise, and leaves tiny decks untouched', () => {
  const file = { courseId: 'c1', fileName: 'Slides.pptx', hash: 'a'.repeat(64) };
  const ref = number => ({ ...file, kind: 'pptx-slide', number });
  const tiny = [
    { ref: ref(1), text: 'Agenda' },
    { ref: ref(2), text: 'Thank you' },
    { ref: ref(3), text: 'A definition.' },
  ];
  assert.deepEqual(pruneAnalysisChunks(tiny), tiny);

  const deck = [
    { ref: ref(1), text: 'Course title' },
    { ref: ref(2), text: 'Binary search halves the sorted search interval at each step.' },
    { ref: ref(3), text: 'Binary search halves the sorted search interval at each step. Time complexity is O(log n) using low, mid, and high pointers.' },
    { ref: ref(4), text: 'Thank you! Any questions?' },
    { ref: ref(5), text: 'References: CLRS Chapter 2 and Course Notes.' },
  ];
  const pruned = pruneAnalysisChunks(deck);
  assert.deepEqual(pruned.map(c => c.ref.number), [3]);
});

test('TutorLedger course_ai_cache rebinds cached analysis with zero upstream calls and zero tokens', async (t) => {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  const storage = {
    sql: {
      exec(query, ...params) {
        const statement = database.prepare(query);
        if (query.startsWith('SELECT')) {
          return { one: () => statement.get(...params), toArray: () => statement.all(...params) };
        }
        statement.run(...params);
      },
    },
    transactionSync(op) {
      database.exec('BEGIN IMMEDIATE');
      try { const res = op(); database.exec('COMMIT'); return res; } catch (err) { database.exec('ROLLBACK'); throw err; }
    },
  };
  const key = 'test-key-secret';
  const invite = 'test-invite-1234';
  const upstreamCalls = [];
  const env = {
    COURSE_ORGANIZATION_MODE: 'flash',
    COURSE_AI_ANALYSIS_MODEL: FLASH_MODEL,
    COURSE_AI_PUBLIC_ACCESS: 'true',
    ILMU_PRODUCT_API_KEY: key,
    TUTOR_MODE: 'disabled',
    TUTOR_MOCK_INVITE: invite,
  };
  const quote = 'A binary search tree stores keys so left subtree keys are smaller and right subtree keys are larger.';
  const ledger = new TutorLedger({ storage }, env, undefined, async (_url, req) => {
    const body = JSON.parse(req.body);
    upstreamCalls.push(body);
    const user = JSON.parse(body.messages[1].content);
    assert.equal(body.model, FLASH_MODEL);
    assert.equal(body.temperature, 0.2);
    return Response.json({
      object: 'chat.completion',
      model: FLASH_MODEL,
      choices: [{
        index: 0,
        finish_reason: 'stop',
        message: {
          role: 'assistant',
          content: JSON.stringify({
            title: 'Binary Search Trees',
            topics: [{
              translations: {
                en: { title: 'BST Invariant', explanation: 'Left subtree keys are strictly smaller and right subtree keys are larger.' },
                zh: { title: '二叉搜索树不变式', explanation: '左子树关键字严格小于当前节点，右子树大于当前节点。' },
                ms: { title: 'Invarian BST', explanation: 'Subpokok kiri lebih kecil dan subpokok kanan lebih besar.' },
              },
              evidence: { sourceId: user.sources[0].id, quote },
            }],
          }),
        },
      }],
      usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
    });
  });
  env.TUTOR_LEDGER = { idFromName: () => 'local-tutor', get: () => ({ fetch: (u, i) => ledger.fetch(new Request(u, i)) }) };
  env.ASSETS = { fetch: () => new Response('ok') };

  const origin = 'https://lectureshelf.example';
  const post = (path, body, extra = {}) => worker.fetch(new Request(`${origin}${path}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...extra },
    body: JSON.stringify(body),
  }), env);

  const fileA = { courseId: 'course-a', fileName: 'Lecture 01.pdf', hash: 'a'.repeat(64) };
  const fileB = { courseId: 'course-b', fileName: 'Lecture 01.pdf', hash: 'b'.repeat(64) };
  const draftA = analysisDraft(fileA, '1'.repeat(64), 'en', allChunks([{ ref: { ...fileA, kind: 'pdf-page', number: 1 }, text: quote }], fileA), 0, 64, true).input;
  const draftB = analysisDraft(fileB, '2'.repeat(64), 'en', allChunks([{ ref: { ...fileB, kind: 'pdf-page', number: 1 }, text: quote }], fileB), 0, 64, true).input;

  const grantA = (await (await post(ORGANIZATION_CONSENT_API, draftA)).json()).grant;
  const resA = await post(ORGANIZATION_API, draftA, { [ORGANIZATION_GRANT_HEADER]: grantA });
  assert.equal(resA.status, 200);
  const jsonA = await resA.json();
  assert.equal(jsonA.requestId, draftA.requestId);
  assert.equal(jsonA.topics.length, 1);

  const grantB = (await (await post(ORGANIZATION_CONSENT_API, draftB)).json()).grant;
  const resB = await post(ORGANIZATION_API, draftB, { [ORGANIZATION_GRANT_HEADER]: grantB });
  assert.equal(resB.status, 200);
  const jsonB = await resB.json();
  assert.equal(jsonB.requestId, draftB.requestId);
  assert.equal(jsonB.courseId, 'course-b');
  assert.equal(jsonB.materialRevision, '2'.repeat(64));
  assert.equal(jsonB.topics[0].title, jsonA.topics[0].title);
  assert.equal(upstreamCalls.length, 1);

  const ledgerRows = database.prepare('SELECT id, tokens, state FROM course_ai_requests ORDER BY created_at ASC').all();
  assert.deepEqual(ledgerRows.map(r => [r.id, r.tokens, r.state]), [
    [draftA.requestId, 180, 'complete'],
    [draftB.requestId, 0, 'complete'],
  ]);
});

test('workspace runs bounded parallel analysis (max 2), prioritizes clicked materials, and unlocks progressively', async (t) => {
  class Element {
    constructor() { this.children = []; this.dataset = {}; this.handlers = {}; this.value = ''; this.textContent = ''; this.hidden = false; this.open = false; this.disabled = false; this.max = 1; this.valueNum = 0; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(name, fn) { this.handlers[name] = fn; }
    setAttribute() {}
    focus() {}
    click() { return this.handlers.click?.(); }
  }
  const nodes = new Map();
  const get = id => { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); };
  const oldDoc = globalThis.document, oldFetch = globalThis.fetch;
  globalThis.document = { getElementById: get, createElement: () => new Element() };
  t.after(() => { globalThis.document = oldDoc; globalThis.fetch = oldFetch; });

  const id = 'cs101';
  const f1 = { courseId: id, fileName: 'Lecture 01.pdf', hash: '1'.repeat(64), status: 'indexed', committed: 1, total: 1 };
  const f2 = { courseId: id, fileName: 'Lecture 02.pdf', hash: '2'.repeat(64), status: 'indexed', committed: 1, total: 1 };
  const f3 = { courseId: id, fileName: 'Lecture 03.pdf', hash: '3'.repeat(64), status: 'indexed', committed: 1, total: 1 };
  const f4 = { courseId: id, fileName: 'Lecture 04.pdf', hash: '4'.repeat(64), status: 'indexed', committed: 1, total: 1 };

  const records = new Map();
  const storage = {
    load: async c => [...records.values()].filter(r => r.courseId === c),
    put: async (c, type, key, value) => { records.set(JSON.stringify([c, type, key]), { courseId: c, type, id: key, value: structuredClone(value) }); },
    remove: async (c, type, key) => records.delete(JSON.stringify([c, type, key])),
  };
  const scope = { courseId: id, courseName: 'CS101', language: 'en', view: 'study', map: { courseId: id, materialRevision: 'c'.repeat(64), files: [f1, f2, f3, f4], coverage: {}, studyPath: [] }, reader: null };

  let inFlight = 0, peakInFlight = 0;
  const startedOrder = [];
  const gates = new Map();
  const unlockedOrder = [];

  globalThis.fetch = async (url, options) => {
    if (url === '/api/local-study-session') return new Response(null, { status: 204 });
    if (url.endsWith('/readiness')) return Response.json({ status: 'ready' });
    if (url.endsWith('/consent')) return Response.json({ grant: 'g' });
    const input = JSON.parse(options.body);
    const mat = input.study.material;
    startedOrder.push(mat);
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    const gate = Promise.withResolvers();
    gates.set(mat, gate);
    await gate.promise;
    inFlight--;
    const quote = `Core theorem from ${mat}`;
    return Response.json({
      schema: input.schema, requestId: input.requestId, courseId: input.courseId, materialRevision: input.materialRevision, language: input.language,
      title: mat,
      topics: [{ title: `Concept of ${mat}`, explanation: 'Verified definition.', translations: { en: { title: `Concept of ${mat}`, explanation: 'Verified definition.' }, zh: { title: `概念 ${mat}`, explanation: '已核验定义。' }, ms: { title: `Konsep ${mat}`, explanation: 'Definisi disahkan.' } }, evidence: { sourceId: 's1', quote } }],
      quiz: [], answer: '', evidence: [],
    });
  };

  const ws = createLessonWorkspace({
    getScope: () => scope,
    storage,
    loadPages: async f => ({ record: { status: 'complete', pageCount: 1 }, pages: [{ ref: { ...f, kind: 'pdf-page', number: 1 }, text: `Core theorem from ${f.fileName}` }] }),
    openSource: () => {},
    openOriginal: () => {},
    onProgress: () => {},
    onSelection: () => {},
    onFileTopics: () => {},
    onFileUnlocked: f => unlockedOrder.push(f.fileName),
    t: x => x,
    locationText: r => `Page ${r.number}`,
  });

  await ws.permit(id, true);
  // Wait until the first 2 parallel requests have started.
  for (let i = 0; i < 60 && startedOrder.length < 2; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(peakInFlight, 2);
  assert.deepEqual(startedOrder, ['Lecture 01.pdf', 'Lecture 02.pdf']);

  // Click Lecture 04 while 01 & 02 are in flight so 04 jumps ahead of 03!
  ws.select(f4, true);
  // Verify progressive shimmer UI is visible on incomplete Lecture 04 while analyzing/queued.
  assert.equal(get('lesson-detail').children[0].className, 'lesson-analyzing-card');

  gates.get('Lecture 01.pdf').resolve();
  for (let i = 0; i < 60 && startedOrder.length < 3; i++) await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(unlockedOrder, ['Lecture 01.pdf']);
  assert.equal(startedOrder[2], 'Lecture 04.pdf');

  gates.get('Lecture 02.pdf').resolve();
  gates.get('Lecture 04.pdf').resolve();
  for (let i = 0; i < 60 && !gates.has('Lecture 03.pdf'); i++) await new Promise(r => setTimeout(r, 20));
  gates.get('Lecture 03.pdf').resolve();

  for (let i = 0; i < 60 && unlockedOrder.length < 4; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(unlockedOrder.length, 4);
  assert.equal(peakInFlight, 2);
  assert.match(get('lesson-course-notice').textContent, /4\/4 materials analyzed/);
});
