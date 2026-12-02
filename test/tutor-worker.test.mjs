import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { mock } from 'node:test';
import { parseTutorRequest, parseTutorResult, REQUEST_WINDOW_MS } from '../src/shelf-tutor-contract.mjs';
import { previewTutor, tutorSourcesAreCurrent } from '../src/shelf-tutor.mjs';
import { applyCandidate, ensureCourse, getVersionBytes, importFiles } from '../src/shelf-import.mjs';
import { extractDocument } from '../src/shelf-extract.mjs';
import { createBackend } from './backend/node-backend.mjs';

// Load the entry before its dependencies are cached so the probe covers startup.
const { default: worker, TutorLedger } = await importWorkerWithoutStartupRandomness();
const { ILMU_MODEL, ILMU_URL, syntheticChatCompletion } = await import('../worker/ilmu-mock.mjs');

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
  return { calls, env, rows, send };
}

test('two English mock operations share the fixed non-streaming Chat Completions adapter and keep independent output shapes', async (t) => {
  const { calls, rows, send } = harness(t);
  for (const operation of ['course_outline', 'tutor_answer']) {
    const input = payload(operation);
    const response = await send(input);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const result = await response.json();
    assert.ok(parseTutorResult(result, input));
    assert.equal(result.mode, 'synthetic_mock');
    assert.equal(result.status, 'complete');
    assert.equal(result.operation, operation);
    const content = result.outline?.[0] ?? result.answer;
    assert.equal(content.citations[0].sourceId, 's1');
    assert.ok(citationText.includes(content.citations[0].quote));
    assert.equal('outline' in result, operation === 'course_outline');
    assert.equal('answer' in result, operation === 'tutor_answer');
  }
  assert.equal(calls.length, 2);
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
    assert.deepEqual(wire.response_format, { type: 'json_object' });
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
      assert.equal((await response.json()).status, 'complete');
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
    (input) => { input.language = 'ms'; },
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
  'unknown_usage', 'truncated', 'cross_course', 'bad_source']) {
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
      : ['truncated', 'cross_course', 'bad_source'].includes(scenario) ? 'invalid_response' : 'provider_unavailable';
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
  const ref = answer.refs.get('s1');
  const { candidates } = await importFiles(backend, firstCourse, [{ name: 'notes.txt', bytes: other }]);
  await applyCandidate(backend, firstCourse, 'notes.txt', candidates[0].hash);
  assert.equal(await tutorSourcesAreCurrent(backend, outline), false);
  assert.equal(await tutorSourcesAreCurrent(backend, answer), false);
  assert.deepEqual(await getVersionBytes(backend, firstCourse, ref.fileName, ref.hash), original);
});
