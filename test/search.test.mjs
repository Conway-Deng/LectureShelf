import assert from 'node:assert/strict';
import test from 'node:test';
import MiniSearch from '../public/vendor/minisearch@7.2.0/index.js';
import { createBackend } from './backend/node-backend.mjs';
import { applyCandidate, ensureCourse, getVersionBytes, importFiles } from '../src/shelf-import.mjs';
import { extractDocument, extractionKeyFor, pageKeyFor, resolveSourceRef, sourceRefFor } from '../src/shelf-extract.mjs';
import { createSearchRequests, enhancedSearch, refId, search } from '../src/shelf-search.mjs';

const bytes = (text) => new TextEncoder().encode(text);

async function addVersion(backend, courseId, fileName, data) {
  const imported = await importFiles(backend, courseId, [{ name: fileName, bytes: data }]);
  const version = imported.imported[0] ?? imported.candidates[0];
  if (imported.candidates.length) await applyCandidate(backend, courseId, fileName, version.hash);
  return version.hash;
}

async function write(backend, store, key, value) {
  const txn = backend.transaction([store], {});
  await txn.put(store, key, value);
  await txn.done;
}

// Phase 8 evidence/search.json, kept local so this regression runs offline.
const phase8Docs = [
  ['os2', 'os', 'v2', '操作系统的线程调度：抢占与优先级。FIFO 就绪队列'],
  ['os1', 'os', 'v1', '旧线程调度办法为 LOTTERY。'],
  ['os3', 'os', 'v2', '调度器保存线程状态，scheduling policy'],
  ['ai', 'ai', 'v2', '搜索队列以估价排序，FIFO 仅用于另外一章。'],
  ['fr', 'fr', 'v2', '命题 P → Q，反例取 P ∧ ¬Q。Lean 示例 h : P → Q'],
  ['fr2', 'fr', 'v2', '命题 Q → P；这里的合取 Q ∧ P。'],
  ['java', 'java', 'v2', 'int m = n++; 读取旧值。super() 调用父类。'],
  ['cpp', 'cpp', 'v2', 'C++ 使用 std::vector<int>；:: 是作用域运算符。'],
  ['os4', 'os', 'v2', '内存分页的页表记录页帧映射。'],
  ['os5', 'os', 'v2', '线程池管理 worker；先入先出 FIFO。'],
];

const phase8Cases = [
  ['phrase', '线程调度', 'os', 'v2', 'os2'],
  ['one-char', '帧', 'os', 'v2', 'os4'],
  ['two-char', '队列', 'os', 'v2', 'os2'],
  ['mixed', 'FIFO 就绪', 'os', 'v2', 'os2'],
  ['lean', 'h : P → Q', 'fr', 'v2', 'fr'],
  ['arrow', 'Q → P', 'fr', 'v2', 'fr2'],
  ['negation', '∧ ¬Q', 'fr', 'v2', 'fr'],
  ['java', 'n++', 'java', 'v2', 'java'],
  ['cpp', 'std::vector<int>', 'cpp', 'v2', 'cpp'],
  ['typo', 'schedulng', 'os', 'v2', 'os3'],
  ['polysemy', '队列', 'ai', 'v2', 'ai'],
  ['retired', 'LOTTERY', 'os', 'v2', null],
  ['pinned-old', 'LOTTERY', 'os', 'v1', 'os1'],
  ['cross-course', 'super()', 'os', 'v2', null],
  ['scattered', '线程 抢占', 'os', 'v2', 'os2'],
  ['punct', 'C++', 'cpp', 'v2', 'cpp'],
];

test('Phase 8 returns 16/16 with default MiniSearch and 14/16 with 12h literal', async () => {
  const backend = await createBackend();
  const fileName = 'lecture.txt';
  const courses = new Map();
  const scopes = new Map();
  for (const course of new Set(phase8Docs.map((row) => row[1]))) {
    const { courseId } = await ensureCourse(backend, course);
    courses.set(course, courseId);
    for (const version of ['v1', 'v2']) {
      const rows = phase8Docs.filter((row) => row[1] === course && row[2] === version);
      if (rows.length === 0) continue;
      const hash = await addVersion(backend, courseId, fileName, bytes(rows.map((row) => row[3]).join('\n')));
      await extractDocument(backend, courseId, fileName, hash);
      scopes.set(`${course}/${version}`, { hash, rows });
    }
  }
  for (const [label, query, course, version, expected] of phase8Cases) {
    const courseId = courses.get(course);
    const { hash, rows } = scopes.get(`${course}/${version}`);
    const route = version === 'v1' ? { pinned: [{ fileName, hash }] } : 'active';
    const matches = await enhancedSearch(backend, courseId, query, { route });
    const literal = await search(backend, courseId, query, { route });
    for (const hit of [...matches, ...literal]) {
      assert.equal(hit.ref.courseId, courseId, label);
      assert.equal(hit.ref.hash, hash, label);
      assert.equal(hit.ref.text, rows[hit.ref.number - 1][3], label);
    }
    const top = (hits) => hits.length ? rows[hits[0].ref.number - 1][0] : null;
    assert.equal(top(matches), expected, label);
    assert.equal(top(literal), ['typo', 'scattered'].includes(label) ? null : expected, label);
  }
});

test('ranking receives only committed pages in the selected course and full version', async () => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Course');
  const { courseId: otherCourse } = await ensureCourse(backend, 'Other course');
  const fileName = 'notes.pdf';
  const oldHash = await addVersion(backend, courseId, fileName, bytes('old original'));
  const hash = await addVersion(backend, courseId, fileName, bytes('active original'));
  const sharedHash = await addVersion(backend, otherCourse, fileName, bytes('active original'));
  assert.equal(sharedHash, hash);
  const kind = 'pdf-page';
  const firstCommitted = Promise.withResolvers();
  const continueExtraction = Promise.withResolvers();
  const run = extractDocument(backend, courseId, fileName, hash, {
    pdfjsFactory: async () => ({
      numPages: async () => 2,
      async getPage(number) {
        if (number === 2) {
          firstCommitted.resolve();
          await continueExtraction.promise;
        }
        return { getText: async () => `shared active ${number}` };
      },
    }),
  });
  try {
    await Promise.race([firstCommitted.promise, run]);
    const seedPage = async (scope, version, number, text) => {
      const key = pageKeyFor(scope, fileName, version, number);
      const ref = sourceRefFor(scope, fileName, version, kind, number, text);
      await write(backend, 'pages', key, { ...ref, key, ref });
    };
    for (const [scope, version] of [[courseId, oldHash], [otherCourse, hash]]) {
      const key = extractionKeyFor(scope, fileName, version);
      await write(backend, 'extractions', key, {
        key, courseId: scope, fileName, hash: version, kind, status: 'complete', nextPage: 2, pageCount: 1,
      });
      await seedPage(scope, version, 1, 'shared outside scope');
    }
    await seedPage(courseId, hash, 2, 'shared uncommitted draft');
    let indexed;
    class ObservedMiniSearch extends MiniSearch {
      addAll(docs) {
        indexed = docs;
        super.addAll(docs);
      }
    }
    const [hit, ...otherHits] = await enhancedSearch(backend, courseId, 'shared', { MiniSearchCtor: ObservedMiniSearch });
    assert.deepEqual(otherHits, []);
    assert.equal(hit.snippet, 'shared active 1');
    assert.deepEqual(indexed, [{ id: refId(hit.ref), text: hit.snippet }]);
    const pinned = { pinned: [{ fileName, hash: oldHash }] };
    assert.equal((await search(backend, courseId, 'shared', { route: pinned }))[0].ref.hash, oldHash);
  } finally {
    continueExtraction.resolve();
    await run;
  }
  assert.deepEqual((await enhancedSearch(backend, courseId, 'shared')).map((hit) => hit.ref.number), [1, 2]);
});

test('malformed extraction records and page keys cannot provide search or SourceRef text', async () => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Checkpoint');
  const fileName = 'notes.pdf';
  const hash = await addVersion(backend, courseId, fileName, bytes('PDF checkpoint fixture'));
  const kind = 'pdf-page';
  const key = extractionKeyFor(courseId, fileName, hash);
  const checkpoint = { key, courseId, fileName, hash, kind, status: 'in-progress', nextPage: 2, pageCount: 3 };
  const ref = sourceRefFor(courseId, fileName, hash, kind, 2, 'draft sentinel');
  const pageKey = pageKeyFor(courseId, fileName, hash, 2);
  const page = { ...ref, ref, key: pageKey };
  await write(backend, 'pages', pageKey, page);
  assert.deepEqual(await enhancedSearch(backend, courseId, 'sentinel'), []);
  for (const corruption of [
    { nextPage: 2 }, { courseId: 'another course' }, { fileName: 'another.pdf' }, { hash: `${hash.slice(0, 12)}${'0'.repeat(52)}` },
    { key: `${key}-wrong` }, { nextPage: 3.5 }, { nextPage: 5 }, { pageCount: 1 }, { status: 'pending' },
  ]) {
    await write(backend, 'extractions', key, { ...checkpoint, nextPage: 3, ...corruption });
    assert.deepEqual(await enhancedSearch(backend, courseId, 'sentinel'), [], JSON.stringify(corruption));
    assert.equal(await resolveSourceRef(backend, ref), null);
  }
  await write(backend, 'extractions', key, { ...checkpoint, nextPage: 3 });
  assert.equal((await search(backend, courseId, 'sentinel')).length, 1);
  await write(backend, 'pages', `${pageKey}-alias`, page);
  for (const corruption of [
    { key: 'wrong embedded key' }, { courseId: 'another course' }, { fileName: 'another.pdf' }, { hash: hash.slice(0, 12) },
    { number: 3 }, { ref: { ...ref, kind: 'text-line' } }, { ref: { ...ref, hash: '1'.repeat(64) } },
  ]) {
    await write(backend, 'pages', pageKey, { ...page, ...corruption });
    assert.deepEqual(await enhancedSearch(backend, courseId, 'sentinel'), [], JSON.stringify(corruption));
    assert.equal(await resolveSourceRef(backend, ref), null);
  }
});

test('index failures fall back to the pinned old text, whose SourceRef opens exact original bytes', async () => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Versions');
  const fileName = 'logic.txt';
  const original = bytes('shared <img src=x> P → Q\nshared scheduling notes');
  const oldHash = await addVersion(backend, courseId, fileName, original);
  await extractDocument(backend, courseId, fileName, oldHash);
  const hash = await addVersion(backend, courseId, fileName, bytes('shared Q → P\nshared active version'));
  await extractDocument(backend, courseId, fileName, hash);
  const route = { pinned: [{ fileName, hash: oldHash }] };
  const literal = await search(backend, courseId, 'shared', { route });
  class BrokenIndex {
    constructor() { throw new Error('index construction failed'); }
  }
  const brokenSearch = { search() { throw new Error('index query failed'); } };
  for (const fault of [{ MiniSearchCtor: BrokenIndex }, { index: brokenSearch }]) {
    assert.deepEqual(await enhancedSearch(backend, courseId, 'shared', { route, ...fault }), literal);
  }
  const [hit] = literal;
  assert.equal(hit.snippet, 'shared <img src=x> P → Q');
  assert.match(hit.reason, /^literal\(/);
  assert.equal((await resolveSourceRef(backend, hit.ref)).text, hit.snippet);
  assert.deepEqual(await getVersionBytes(backend, hit.ref.courseId, hit.ref.fileName, hit.ref.hash), original);
  const index = {
    search: () => [
      { id: refId({ ...hit.ref, hash }), score: 200, terms: ['shared'] },
      { id: refId(hit.ref), score: 100, terms: ['shared'] },
    ],
  };
  const ranked = await enhancedSearch(backend, courseId, 'shared scheduling', { route, index });
  assert.deepEqual(ranked.map((row) => [row.ref.hash, row.ref.number]), [[oldHash, 2], [oldHash, 1]]);
  assert.match(ranked[0].reason, /^literal\(/);
  assert.match(ranked[1].reason, /^index\(/);
  assert.deepEqual(await enhancedSearch(backend, courseId, 'P → Q'), []);
  assert.deepEqual(await search(backend, courseId, 'shared', { route: { pinned: [{ fileName, hash: oldHash.slice(0, 12) }] } }), []);
});

test('late successful or failed searches cannot update a superseded view', async () => {
  const requests = createSearchRequests();
  const displayed = [];
  const run = async (promise) => {
    const isCurrent = requests.start();
    try {
      const result = await promise;
      if (isCurrent()) displayed.push(result);
    } catch (error) {
      if (isCurrent()) displayed.push(error.message);
    }
  };
  const old = Promise.withResolvers();
  const oldRun = run(old.promise);
  await run(Promise.resolve('new query'));
  old.resolve('late result');
  await oldRun;
  const stale = Promise.withResolvers();
  const staleRun = run(stale.promise);
  requests.invalidate();
  stale.reject(new Error('late failure after scope change'));
  await staleRun;
  assert.deepEqual(displayed, ['new query']);
});
