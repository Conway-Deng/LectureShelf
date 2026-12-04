import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { mock } from 'node:test';
import { parseExternalSourceRequest, parseTutorRequest, parseTutorResult, REQUEST_WINDOW_MS, TUTOR_API, tutorEvidenceAnswer } from '../src/shelf-tutor-contract.mjs';
import { previewTutor, tutorSourcesAreCurrent } from '../src/shelf-tutor.mjs';
import { applyCandidate, ensureCourse, getVersionBytes, importFiles } from '../src/shelf-import.mjs';
import { extractDocument } from '../src/shelf-extract.mjs';
import { createBackend } from './backend/node-backend.mjs';

// Load the entry before its dependencies are cached so the probe covers startup.
const { default: worker, TutorLedger } = await importWorkerWithoutStartupRandomness();
const { ILMU_MODEL, ILMU_URL, syntheticChatCompletion } = await import('../worker/ilmu-mock.mjs');
const { createLocalTutorServer } = await import('../server/local-tutor.mjs');

async function importWorkerWithoutStartupRandomness() {
  const prohibitRandomness = () => { throw new Error('Worker startup must not generate random values'); };
  const randomUUID = mock.method(crypto, 'randomUUID', prohibitRandomness);
  const getRandomValues = mock.method(crypto, 'getRandomValues', prohibitRandomness);
  try {
    return await import('../worker/index.mjs');
  } finally {
    getRandomValues.mock.restore();
    randomUUID.mock.restore();
  }
}

const origin = 'http://127.0.0.1:8787';
const invite = crypto.randomUUID();
const courseId = 'course_one';
const citationText = 'Synthetic course excerpt about retrieval practice.';
const versionHash = '5'.repeat(64);
const minute = 60_000;

function payload(operation = 'tutor_answer') {
  const input = {
    schema: 1,
    operation,
    issuedAt: Date.now(),
    requestId: crypto.randomUUID(),
    courseId,
    language: 'en',
    sources: [{ id: 's1', courseId, versionHash, excerpt: citationText }],
    consent: { accepted: true, courseId, sourceIds: ['s1'] },
  };
  if (operation === 'tutor_answer') input.question = 'What is retrieval practice?';
  if (operation === 'course_outline') input.materialRevision = 'a'.repeat(64);
  return input;
}

function harness(t, { scenario, transport } = {}) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  const calls = [];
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
    transactionSync(operation) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const response = operation();
        database.exec('COMMIT');
        return response;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const env = { TUTOR_MODE: 'local_mock', TUTOR_MOCK_INVITE: invite, TUTOR_MOCK_SCENARIO: scenario };
  const ledger = new TutorLedger({ storage }, env, (url, request, mode) => {
    calls.push({ url, request });
    return (transport ?? syntheticChatCompletion)(url, request, mode);
  });
  env.TUTOR_LEDGER = {
    idFromName(name) {
      assert.equal(name, 'local-tutor');
      return name;
    },
    get() {
      return { fetch: (url, init) => ledger.fetch(new Request(url, init)) };
    },
  };
  env.ASSETS = { fetch: () => new Response('local study assets') };
  const rows = () => database.prepare('SELECT * FROM tutor_requests').all();
  const send = (body, { url = origin, headers = {}, method = 'POST' } = {}) => worker.fetch(
    new Request(`${url}/api/tutor`, {
      method,
      headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Tutor-Invite': invite, ...headers },
      body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    }), env,
  );
  const outlines = () => database.prepare('SELECT * FROM tutor_outlines').all();
  return { calls, env, rows, outlines, send };
}

test('all mock operations share the fixed non-streaming Chat Completions adapter and keep independent output shapes', async (t) => {
  const { calls, rows, send } = harness(t);
  for (const operation of ['course_outline', 'lesson_summary', 'worked_example', 'tutor_answer']) {
    const input = payload(operation);
    const response = await send(input);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const result = await response.json();
    assert.ok(parseTutorResult(result, input));
    assert.equal(result.mode, 'synthetic_mock');
    assert.equal(result.status, operation === 'course_outline' ? 'complete' : 'incomplete');
    assert.equal(result.operation, operation);
    const content = result.outline?.[0] ?? result.answer;
    assert.equal(content.citations[0].sourceId, 's1');
    assert.ok(citationText.includes(content.citations[0].quote));
    assert.equal('outline' in result, operation === 'course_outline');
    assert.equal('answer' in result, operation !== 'course_outline');
  }
  assert.equal(calls.length, 4);
  const authorization = calls[0].request.headers.get('Authorization');
  assert.ok(/^Bearer [0-9a-f-]{36}$/.test(authorization));
  for (const { url, request } of calls) {
    assert.equal(url, ILMU_URL);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('Content-Type'), 'application/json');
    assert.ok(request.headers.get('Authorization') === authorization);
    const wire = JSON.parse(request.body);
    assert.equal(wire.model, ILMU_MODEL);
    assert.equal(wire.stream, false);
    assert.equal(wire.max_tokens, 480);
    assert.equal(Object.hasOwn(wire, 'response_format'), false);
    assert.ok(!request.body.includes(invite));
    assert.ok(!request.body.includes(versionHash));
  }
  assert.ok(rows().every(({ state, tokens }) => state === 'complete' && tokens === 192));
});

test('the adapter sends mock authorization and the fixture rejects missing or wrong values', async (t) => {
  const logs = ['log', 'warn', 'error'].map((key) => t.mock.method(console, key, () => {}));
  for (const mode of ['valid', 'missing', 'wrong']) {
    let credential;
    let upstreamStatus;
    const { calls, rows, send } = harness(t, {
      async transport(url, request, scenario) {
        credential = request.headers.get('authorization')?.slice('Bearer '.length);
        if (mode === 'missing') request.headers.delete('authorization');
        if (mode === 'wrong') request.headers.set('authorization', 'Bearer ' + globalThis.crypto.randomUUID());
        const response = await syntheticChatCompletion(url, request, scenario);
        upstreamStatus = response.status;
        return response;
      },
    });
    const input = payload();
    const response = await send(input);
    assert.equal(calls.length, 1);
    assert.ok(credential);
    assert.ok(!calls[0].request.body.includes(credential));
    assert.ok(!JSON.stringify(rows()).includes(credential));
    assert.equal(upstreamStatus, mode === 'valid' ? 200 : 401);
    if (mode === 'valid') {
      assert.equal(response.status, 200);
      assert.equal((await response.json()).status, 'incomplete');
      assert.equal(rows()[0].state, 'complete');
      assert.equal(rows()[0].tokens, 192);
    } else {
      assert.equal(response.status, 503);
      assert.equal((await response.json()).reason, 'provider_unavailable');
      assert.equal(rows().length, 1);
      assert.equal(rows()[0].state, 'uncertain');
      assert.ok(rows()[0].tokens > 480);
      assert.equal((await send(input)).status, 409);
      assert.equal(calls.length, 1);
    }
  }
  assert.ok(logs.every(({ mock }) => mock.callCount() === 0));
});

test('missing evidence returns the operation-specific incomplete result', async (t) => {
  const { send } = harness(t);
  for (const operation of ['course_outline', 'tutor_answer']) {
    const input = payload(operation);
    input.sources = [];
    input.consent.sourceIds = [];
    const response = await send(input);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.status, 'incomplete');
    assert.equal(operation === 'course_outline' ? result.outline : result.answer, null);
    assert.ok(parseTutorResult(result, input));
  }
  const unrelated = payload();
  unrelated.question = 'When was the Byzantine Empire founded?';
  const result = await (await send(unrelated)).json();
  assert.equal(result.status, 'incomplete');
  assert.equal(result.answer, null);
});

test('an answer requires evidence for the requested fact about a mutex', async (t) => {
  const baseExcerpt = 'A mutex protects a critical section.';
  for (const [question, hasPassage, excerpt = baseExcerpt] of [
    ['How many bytes is a mutex?', false],
    ['What size is a mutex?', false],
    ['What does the server encrypt?', false, 'The client encrypts traffic to the server.'],
    ['What does the server encrypt?', true, 'The server encrypts traffic.'],
    ['What does the server sign?', false, 'The client signs traffic to the server.'],
    ['What does a mutex protect?', false, 'Unverified report: a mutex protects a critical section.'],
    ['What does a mutex protect?', false, 'This is unconfirmed. A mutex protects a critical section.'],
    ['What does a mutex protect?', true],
    ['What protects a critical section?', true],
    ['Why does a mutex protect a critical section?', false],
    ['What protects a mutex?', false],
    ['What does a critical section protect?', false],
    ['What does a critical section protect？', false],
    ['What can a critical section protect?', false],
    ['What can a mutex protect?', true],
    ['What can a critical section protect from?', false, 'A mutex protects a critical section from concurrent access.'],
    ['What can a critical section protect from?', false, 'A mutex near a critical section protects a queue from concurrent access.'],
    ['What protects a critical section?', false, 'A mutex protects the scheduler near a critical section.'],
    ['What protects a critical section?', true, 'A mutex protects a critical section from concurrent access.'],
    ['Why does a mutex protect a critical section?', false, 'A mutex protects a critical section, and the lab closes because the building is empty.'],
    ['What can a mutex protect from?', true, 'A mutex protects a critical section from concurrent access.'],
    ['What does a mutex protect?', false, 'A mutex does not protect a critical section.'],
    ['What does a mutex protect?', false, 'A mutex never protects a critical section.'],
  ]) {
    const input = payload();
    input.question = question;
    input.sources[0].excerpt = excerpt;
    const { send } = harness(t);
    const response = await send(input);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.status, 'incomplete', question);
    assert.deepEqual(result.answer?.citations ?? null, hasPassage ? [{ sourceId: 's1', quote: excerpt }] : null);
    assert.ok(parseTutorResult(result, input));
    {
      const forged = { ...result, status: 'complete', answer: {
        text: tutorEvidenceAnswer(input.language, excerpt), citations: [{ sourceId: 's1', quote: excerpt }],
      } };
      assert.equal(parseTutorResult(forged, input), null, question);
    }
  }
});

test('synthetic previews cannot certify an answer even when an exact course quote is available', async (t) => {
  for (const [language, question, excerpt] of [
    ['en', 'What protects a critical section?', 'A mutex fails to protect a critical section.'],
    ['ms', 'Apakah yang melindungi seksyen kritikal?', 'Muteks gagal melindungi seksyen kritikal.'],
    ['zh', '什么保护临界区？', '互斥锁未能保护临界区。'],
    ['en', 'What is a mutex?', 'A mutex appears in the appendix.'],
    ['en', 'What protects a critical section?', 'A mutex protects a critical section.'],
  ]) {
    const { send } = harness(t);
    const input = { ...payload(), language, question };
    input.sources[0].excerpt = excerpt;
    const response = await send(input);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.status, 'incomplete', question);
    assert.ok(parseTutorResult(result, input));
    const answer = {
      text: tutorEvidenceAnswer(language, excerpt),
      citations: [{ sourceId: 's1', quote: excerpt }],
    };
    assert.equal(parseTutorResult({ ...result, status: 'complete', answer }, input), null);
  }
});

test('the shared verifier rejects a literal substring that drops a negation', async (t) => {
  const { send } = harness(t);
  const input = payload();
  const clip = 'a mutex protects a critical section.';
  const excerpt = `It is false that ${clip}`;
  input.question = 'What does a mutex protect?';
  input.sources[0].excerpt = excerpt;
  const result = await (await send(input)).json();
  assert.equal(result.status, 'incomplete');
  assert.equal(result.answer, null);
  assert.ok(parseTutorResult(result, input));
  for (const quote of [excerpt, clip]) {
    const claimed = { ...result, status: 'complete', answer: {
      text: tutorEvidenceAnswer(input.language, quote), citations: [{ sourceId: 's1', quote }],
    } };
    assert.equal(parseTutorResult(claimed, input), null);
  }
});

test('negative or reversed Malay and Chinese sources do not support a complete answer', async (t) => {
  for (const [language, question, excerpt, hasPassage] of [
    ['ms', 'Muteks melindungi apa?', 'Muteks melindungi seksyen kritikal.', true],
    ['ms', 'Pelayan menyulitkan apa?', 'Pelanggan menyulitkan trafik kepada pelayan.', false],
    ['ms', 'Apakah yang diproses oleh pelayan?', 'Pelanggan memproses trafik pelayan.', false],
    ['zh', '服务器加密什么？', '客户端加密前往服务器的流量。', false],
    ['zh', '服务器加密什么？', '服务器加密流量。', true],
    ['zh', '服务器签署什么？', '客户端签署服务器的请求。', false],
    ['ms', 'Apakah yang melindungi muteks?', 'Muteks melindungi seksyen kritikal.', false],
    ['ms', 'Apakah latihan ingatan?', 'Latihan ingatan tidak menguatkan hafalan.', false],
    ['zh', '互斥锁保护什么？', '互斥锁保护临界区。', true],
    ['zh', '什么保护互斥锁？', '互斥锁保护临界区。', false],
    ['zh', '检索练习如何巩固记忆？', '检索练习不能巩固记忆。', false],
  ]) {
    const { send } = harness(t);
    const input = { ...payload(), language, question };
    input.sources[0].excerpt = excerpt;
    const response = await send(input);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.status, 'incomplete', question);
    assert.ok(parseTutorResult(result, input));
    {
      const claimed = { ...result, status: 'complete', answer: {
        text: tutorEvidenceAnswer(language, excerpt), citations: [{ sourceId: 's1', quote: excerpt }],
      } };
      assert.equal(parseTutorResult(claimed, input), null, question);
    }
  }
});

test('Malay and Chinese Flash fixtures keep original evidence with localized responses', async (t) => {
  const { calls, send } = harness(t);
  for (const [language, name, excerpt, question, prefix] of [
    ['ms', 'Bahasa Melayu', 'Latihan ingatan menguatkan hafalan.', 'Apakah latihan ingatan?', /^Petikan kursus berkaitan/],
    ['zh', 'Chinese', '检索练习能巩固记忆。', '检索练习如何巩固记忆？', /^相关课程原文/],
  ]) {
    for (const operation of ['course_outline', 'tutor_answer']) {
      const input = payload(operation);
      input.language = language;
      input.sources[0].excerpt = excerpt;
      if (operation === 'tutor_answer') input.question = question;
      else input.materialRevision = (language === 'ms' ? 'b' : 'c').repeat(64);
      const response = await send(input);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.status, operation === 'course_outline' ? 'complete' : 'incomplete');
      assert.ok(parseTutorResult(result, input));
      const content = result.answer ?? result.outline[0];
      assert.equal(content.citations[0].quote, excerpt);
      if (result.answer) assert.match(result.answer.text, prefix);
      else assert.equal(content.title, excerpt);
      const wire = JSON.parse(calls.at(-1).request.body);
      assert.equal(wire.model, ILMU_MODEL);
      assert.ok(wire.messages[0].content.includes(name));
    }
  }
});

test('a former model envelope and an invented answer with a genuine citation are rejected', async (t) => {
  for (const change of [
    (wire) => { wire.model = 'retired-model-fixture'; },
    (wire) => {
      const message = wire.choices[0].message;
      const result = JSON.parse(message.content);
      result.answer.text = 'The correct answer is always true.';
      message.content = JSON.stringify(result);
    },
  ]) {
    const { send } = harness(t, {
      async transport(url, request, scenario) {
        const wire = await (await syntheticChatCompletion(url, request, scenario)).json();
        change(wire);
        return Response.json(wire);
      },
    });
    const response = await send(payload());
    assert.equal(response.status, 503);
    assert.equal((await response.json()).reason, 'invalid_response');
  }
});

test('rejects external, uninvited, unconsented and malformed requests before reserving quota', async (t) => {
  const { calls, env, rows, send } = harness(t);
  assert.equal((await send(payload(), { method: 'GET' })).status, 405);
  assert.equal((await send(payload(), { url: 'https://example.invalid', headers: { Origin: 'https://example.invalid' } })).status, 503);
  assert.equal((await send(payload(), { headers: { Origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await send(payload(), { headers: { Origin: '' } })).status, 403);
  assert.equal((await send(payload(), { headers: { 'X-Tutor-Invite': '' } })).status, 403);
  assert.equal((await send(payload(), { headers: { 'X-Tutor-Invite': crypto.randomUUID() } })).status, 403);
  assert.equal((await send(payload(), { headers: { 'Content-Type': 'text/plain' } })).status, 415);
  const noConsent = payload();
  noConsent.consent.accepted = false;
  assert.equal((await send(noConsent)).status, 403);
  for (const mutate of [
    (input) => { input.consent.sourceIds = ['s2']; },
    (input) => { input.sources[0].courseId = 'other_course'; },
    (input) => { input.sources[0].excerpt = 'x'.repeat(401); },
    (input) => { input.sources.push(input.sources[0]); },
    (input) => { input.question = 42; },
    (input) => { input.language = 'fr'; },
    (input) => { input.issuedAt -= REQUEST_WINDOW_MS + 1; },
    (input) => { input.sources[0].id = 's9'; },
  ]) {
    const input = payload();
    mutate(input);
    assert.equal((await send(input)).status, 400);
  }
  assert.equal((await send(' '.repeat(8193))).status, 400);
  const tooManyTokens = payload();
  tooManyTokens.sources = ['s1', 's2', 's3', 's4'].map((id) => ({
    ...tooManyTokens.sources[0], id, excerpt: '学'.repeat(400),
  }));
  tooManyTokens.consent.sourceIds = tooManyTokens.sources.map(({ id }) => id);
  assert.equal((await (await send(tooManyTokens)).json()).reason, 'input_limit');
  env.TUTOR_MODE = 'disabled';
  const disabled = await send(payload());
  assert.equal(disabled.status, 503);
  assert.deepEqual(await disabled.json(), { status: 'unavailable', reason: 'disabled', localPath: '/#study' });
  assert.equal(await (await worker.fetch(new Request(origin), env)).text(), 'local study assets');
  assert.equal(rows().length, 0);
  assert.equal(calls.length, 0);
});

test('parallel duplicates reserve once and a changed request cannot reuse the same ID', async (t) => {
  const arriving = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { calls, rows, send } = harness(t, {
    async transport(...args) {
      arriving.resolve();
      await release.promise;
      return syntheticChatCompletion(...args);
    },
  });
  const input = payload();
  const first = send(input);
  await arriving.promise;
  try {
    const responses = await Promise.all(Array.from({ length: 8 }, () => send(input)));
    for (const response of responses) {
      assert.equal(response.status, 409);
      assert.equal((await response.json()).reason, 'request_in_progress');
    }
    assert.equal((await (await send({ ...input, question: 'A different question?' })).json()).reason, 'request_conflict');
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].state, 'reserved');
    assert.equal(calls.length, 1);
  } finally {
    release.resolve();
  }
  assert.equal((await first).status, 200);
  assert.equal((await (await send(input)).json()).reason, 'request_used');
  assert.equal(calls.length, 1);
  assert.equal(rows().length, 1);
});

test('parallel unique requests obey the rolling request cap', async (t) => {
  const { calls, rows, send } = harness(t);
  const responses = await Promise.all(Array.from({ length: 10 }, () => send(payload())));
  const counts = Object.groupBy(responses, ({ status }) => status);
  assert.equal(counts[200].length, 4);
  assert.equal(counts[429].length, 6);
  assert.equal(rows().length, 4);
  assert.equal(calls.length, 4);
});

test('outline claims survive concurrent IDs and daily cleanup; cached citations require the same course, language and excerpts', async (t) => {
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { calls, rows, outlines, send } = harness(t, {
    async transport(...args) {
      arrived.resolve();
      await release.promise;
      return syntheticChatCompletion(...args);
    },
  });
  const input = payload('course_outline');
  assert.equal((await send({ ...input, materialRevision: undefined })).status, 400);
  const withoutEvidence = { ...input, sources: [], consent: { ...input.consent, sourceIds: [] } };
  assert.equal((await (await send(withoutEvidence)).json()).status, 'incomplete');
  assert.equal(outlines().length, 0);
  assert.equal(calls.length, 0);
  const fresh = (changes = {}) => ({ ...input, requestId: crypto.randomUUID(), issuedAt: Date.now(), ...changes });
  const first = send(input);
  await arrived.promise;
  try {
    const duplicate = await send(fresh());
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).reason, 'outline_used');
    assert.equal(rows().length, 1);
    assert.equal(calls.length, 1);
  } finally {
    release.resolve();
  }
  const original = await (await first).json();
  assert.equal(original.status, 'complete');
  assert.equal(outlines().length, 1);
  assert.ok(!JSON.stringify(outlines()).includes(citationText));

  time += 24 * 60 * minute + 1;
  const cached = await send(fresh());
  assert.equal(cached.status, 200);
  assert.deepEqual(await cached.json(), original);
  assert.equal(rows().length, 0);
  for (const changes of [{ language: 'zh' }, { sources: [{ ...input.sources[0], excerpt: 'Different consented excerpt.' }] }]) {
    const response = await send(fresh(changes));
    assert.equal(response.status, 409);
    assert.equal((await response.json()).reason, 'outline_used');
  }
  assert.equal(calls.length, 1);
  const otherCourse = 'course_two';
  const independent = fresh({ courseId: otherCourse, sources: [{ ...input.sources[0], courseId: otherCourse }],
    consent: { ...input.consent, courseId: otherCourse } });
  assert.equal((await send(independent)).status, 200);
  assert.equal((await send(fresh({ materialRevision: 'd'.repeat(64) }))).status, 200);
  assert.equal(calls.length, 3);
});

test('localhost Tutor restores exact outline citations after reopening its SQLite ledger', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lecture-shelf-tutor-'));
  const databasePath = join(directory, 'tutor.sqlite');
  t.after(async () => {
    await rm(databasePath, { force: true });
    await rmdir(directory);
  });
  let calls = 0;
  const transport = (...args) => {
    calls += 1;
    return syntheticChatCompletion(...args);
  };
  const input = payload('course_outline');
  async function withLocalServer(run) {
    const server = createLocalTutorServer({ invite, databasePath, transport });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const send = (language, inviteHeaders = { 'X-Tutor-Invite': invite }) => fetch(`${origin}${TUTOR_API}`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', ...inviteHeaders },
        body: JSON.stringify({ ...input, language, issuedAt: Date.now(), requestId: crypto.randomUUID() }),
      });
      return await run(send);
    } finally {
      await once(server.close(), 'close');
    }
  }

  const original = await withLocalServer(async (send) => {
    for (const headers of [{}, { 'X-Tutor-Invite': crypto.randomUUID() }]) {
      const denied = await send('en', headers);
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).reason, 'invite');
    }
    const response = await send('en');
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.status, 'complete');
    assert.deepEqual(result.outline[0].citations, [{ sourceId: input.sources[0].id, quote: citationText }]);
    return result;
  });
  assert.equal(calls, 1);

  await withLocalServer(async (send) => {
    const cached = await send('en');
    assert.equal(cached.status, 200);
    assert.deepEqual(await cached.json(), original);
    const differentLanguage = await send('ms');
    assert.equal(differentLanguage.status, 409);
    assert.equal((await differentLanguage.json()).reason, 'outline_used');
  });
  assert.equal(calls, 1);
});

for (const scenario of ['refusal', 'timeout', 'bad_quote']) {
  test(`an outline ${scenario} falls back and keeps its claim across days`, async (t) => {
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    const { calls, outlines, send } = harness(t, { scenario });
    const input = payload('course_outline');
    assert.equal((await send(input)).status, 503);
    assert.equal(outlines()[0].offsets, null);
    time += 24 * 60 * minute + 1;
    const response = await send({ ...input, requestId: crypto.randomUUID(), issuedAt: time });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).reason, 'outline_used');
    assert.equal(calls.length, 1);
  });
}

test('external query authorization is separate and carries no course sources', async (t) => {
  const { calls, send } = harness(t);
  const external = { query: 'open textbooks on retrieval practice', consent: { accepted: true, purpose: 'external_search' } };
  assert.deepEqual(parseExternalSourceRequest(external), external);
  assert.equal(parseExternalSourceRequest({ ...external, sources: payload().sources }), null);
  assert.equal(parseExternalSourceRequest({ ...external, consent: payload().consent }), null);
  assert.equal((await send({ ...payload(), external })).status, 400);
  assert.equal(calls.length, 0);
});

test('the rolling daily cap survives minute rollover and rejects an expired original request', async (t) => {
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const { calls, rows, send } = harness(t);
  const old = payload();
  for (let batch = 0; batch < 4; batch++) {
    for (let current = 0; current < 4; current++) {
      const input = batch === 0 && current === 0 ? old : payload();
      assert.equal((await send(input)).status, 200);
    }
    time += minute;
  }
  assert.equal((await send(payload())).status, 429);
  assert.equal(calls.length, 16);
  time += 24 * 60 * minute;
  assert.equal((await send(old)).status, 400);
  assert.equal((await send(payload())).status, 200);
  assert.equal(rows().length, 1);
  assert.equal(calls.length, 17);
});

test('in-flight token reservations enforce the token cap before the request cap', async (t) => {
  const arriving = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { calls, rows, send } = harness(t, {
    async transport(...args) {
      arriving.resolve();
      await release.promise;
      return syntheticChatCompletion(...args);
    },
  });
  const input = payload();
  input.sources = ['s1', 's2', 's3', 's4'].map((id) => ({ ...input.sources[0], id, excerpt: 'a'.repeat(400) }));
  input.consent.sourceIds = input.sources.map(({ id }) => id);
  const first = send(input);
  await arriving.promise;
  try {
    const rejected = await send({ ...input, requestId: crypto.randomUUID() });
    assert.equal(rejected.status, 429);
    assert.equal((await rejected.json()).reason, 'quota');
    assert.equal(calls.length, 1);
    assert.ok(rows()[0].tokens > 2000);
  } finally {
    release.resolve();
  }
  assert.equal((await first).status, 200);
  assert.equal(rows()[0].tokens, 192);
});

for (const scenario of ['400', '401', '402', '403', '429', '500', '503', 'timeout',
  'unknown_usage', 'truncated', 'cross_course', 'bad_source', 'bad_quote', 'refusal']) {
  test(`fixture ${scenario} returns a sanitized fallback and keeps the reservation without replay`, async (t) => {
    const logs = ['log', 'warn', 'error'].map((key) => t.mock.method(console, key, () => {}));
    const { calls, rows, send } = harness(t, { scenario });
    const input = payload(scenario === 'cross_course' ? 'course_outline' : 'tutor_answer');
    const response = await send(input);
    const body = await response.text();
    const value = parseTutorResult(JSON.parse(body), input);
    assert.equal(response.status, 503);
    assert.equal(value?.status, 'unavailable');
    const reason = scenario === 'unknown_usage' ? 'unknown_usage'
      : ['truncated', 'cross_course', 'bad_source', 'bad_quote', 'refusal'].includes(scenario) ? 'invalid_response' : 'provider_unavailable';
    assert.equal(value.reason, reason);
    assert.ok(!body.includes(invite) && !body.includes(citationText) && !body.includes('x-lectureshelf-mock'));
    assert.equal((await send(input)).status, 409);
    assert.equal(calls.length, 1);
    if (scenario === 'timeout') assert.equal(calls[0].request.signal.aborted, true);
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].state, 'uncertain');
    assert.ok(rows()[0].tokens > 480);
    assert.ok(!JSON.stringify(rows()).includes(citationText));
    assert.ok(logs.every(({ mock }) => mock.callCount() === 0));
  });
}

test('the shared verifier rejects wrong language, extra fields and invented quotes', async (t) => {
  const { send } = harness(t);
  const input = parseTutorRequest(payload());
  const result = await (await send(input)).json();
  for (const mutate of [
    (value) => { value.language = 'ms'; },
    (value) => { value.outline = []; },
    (value) => { value.answer.citations[0].quote = 'a different passage'; },
    (value) => { value.answer.citations[0].sourceId = 's4'; },
    (value) => { value.answer.citations = []; },
    (value) => { value.mode = 'live'; },
  ]) {
    const copy = structuredClone(result);
    mutate(copy);
    assert.equal(parseTutorResult(copy, input), null);
  }
  const outlineInput = payload('course_outline');
  const outline = await (await send(outlineInput)).json();
  outline.outline[0].concepts = ['Made up concept'];
  assert.equal(parseTutorResult(outline, outlineInput), null);
});

test('local previews use only active-course originals and become stale after the active version changes', async () => {
  const backend = await createBackend();
  const { courseId: firstCourse } = await ensureCourse(backend, 'First course');
  const { courseId: otherCourse } = await ensureCourse(backend, 'Other course');
  const original = new TextEncoder().encode('Retrieval practice works.\nUse the cited passage.');
  const other = new TextEncoder().encode('Retrieval practice private to the other course.');
  for (const [id, bytes] of [[firstCourse, original], [otherCourse, other]]) {
    const { imported } = await importFiles(backend, id, [{ name: 'notes.txt', bytes }]);
    await extractDocument(backend, id, 'notes.txt', imported[0].hash);
  }
  const outline = await previewTutor(backend, firstCourse, 'course_outline');
  const answer = await previewTutor(backend, firstCourse, 'tutor_answer', 'What is retrieval practice?');
  assert.equal(outline.sources.length, 2);
  assert.equal(answer.sources.length, 1);
  assert.equal(answer.sources[0].excerpt, 'Retrieval practice works.');
  assert.ok([...outline.refs.values()].every((ref) => ref.courseId === firstCourse));
  assert.equal(await tutorSourcesAreCurrent(backend, answer), true);
  const [source] = answer.sources;
  const ref = answer.refs.get(source.id);
  assert.equal(outline.sources[0].id, source.id);
  const { candidates } = await importFiles(backend, firstCourse, [{ name: 'notes.txt', bytes: other }]);
  await applyCandidate(backend, firstCourse, 'notes.txt', candidates[0].hash);
  assert.equal(await tutorSourcesAreCurrent(backend, outline), false);
  assert.equal(await tutorSourcesAreCurrent(backend, answer), false);
  assert.deepEqual(await getVersionBytes(backend, firstCourse, ref.fileName, ref.hash), original);
});

test('course-level Chinese questions keep their wording and find the same source with a fullwidth question mark', async (t) => {
  const { send } = harness(t);
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Concurrency');
  const name = 'notes.txt';
  const excerpt = '互斥锁保护临界区。';
  const { imported } = await importFiles(backend, courseId, [{ name, bytes: new TextEncoder().encode(excerpt) }]);
  await extractDocument(backend, courseId, name, imported[0].hash);

  const question = '互斥锁保护什么';
  const previews = [];
  for (const wording of [question, `${question}？`]) {
    const preview = await previewTutor(backend, courseId, 'tutor_answer', wording, { language: 'zh' });
    assert.equal(preview.question, wording);
    assert.equal(preview.sources.length, 1, wording);
    assert.equal(preview.sources[0].excerpt, excerpt);
    previews.push(preview);
  }
  assert.deepEqual(previews[1].sources, previews[0].sources);
  for (const { question, sources } of previews) {
    const input = { ...payload(), courseId, language: 'zh', question, sources,
      consent: { accepted: true, courseId, sourceIds: sources.map(({ id }) => id) } };
    const result = await (await send(input)).json();
    assert.equal(result.status, 'incomplete');
    assert.deepEqual(result.answer.citations, [{ sourceId: sources[0].id, quote: excerpt }]);
  }
});

test('representative outline sources span files and Tutor prioritizes a selected course passage', async () => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Course with multiple materials');
  for (const [name, text] of [
    ['one.md', '# First material\nA retrieval technique\nAnother retrieval technique'],
    ['two.markdown', '# Second material\nA different retrieval technique'],
  ]) {
    const { imported } = await importFiles(backend, courseId, [{ name, bytes: new TextEncoder().encode(text) }]);
    await extractDocument(backend, courseId, name, imported[0].hash);
  }
  const outline = await previewTutor(backend, courseId, 'course_outline');
  assert.deepEqual(outline.sources.slice(0, 2).map(({ id }) => outline.refs.get(id).fileName), ['one.md', 'two.markdown']);
  const selectedRef = [...outline.refs.values()].find(({ fileName, number }) => fileName === 'one.md' && number === 2);
  const answer = await previewTutor(backend, courseId, 'tutor_answer', 'Explain retrieval technique', { selectedRef });
  assert.deepEqual(answer.refs.get(answer.sources[0].id), selectedRef);
  assert.equal(answer.sources[0].id, outline.sources.find(({ id }) => outline.refs.get(id) === selectedRef).id);
});

test('outline waits for extraction and unrelated material changes invalidate scoped Tutor evidence', async () => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Course revisions');
  const { imported } = await importFiles(backend, courseId, [
    { name: 'one.txt', bytes: new TextEncoder().encode('Retrieval practice strengthens recall.\nAnother passage.') },
    { name: 'two.txt', bytes: new TextEncoder().encode('Retrieval practice supports long-term memory.') },
  ]);
  const [one, two] = imported;
  await extractDocument(backend, courseId, one.fileName, one.hash);
  const unready = await previewTutor(backend, courseId, 'course_outline');
  assert.equal(unready.outlineReady, false);
  assert.deepEqual(unready.sources, []);

  const selection = { courseId, fileName: one.fileName, hash: one.hash, type: 'concept', label: 'Retrieval', from: 1, to: 1 };
  const preview = await previewTutor(backend, courseId, 'worked_example', '', { selection });
  assert.deepEqual(preview.sources.map(({ excerpt }) => excerpt), ['Retrieval practice strengthens recall.']);
  assert.equal(await tutorSourcesAreCurrent(backend, preview), true);
  await extractDocument(backend, courseId, two.fileName, two.hash);
  assert.equal(await tutorSourcesAreCurrent(backend, preview), false);
  const ready = await previewTutor(backend, courseId, 'course_outline');
  assert.equal(ready.outlineReady, true);
  assert.notEqual(ready.materialRevision, unready.materialRevision);
  const example = await previewTutor(backend, courseId, 'worked_example', '', { selection });
  assert.deepEqual(example.sources.map(({ excerpt }) => excerpt), preview.sources.map(({ excerpt }) => excerpt));
});
