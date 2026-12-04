import {
  MAX_BODY_BYTES, REQUEST_WINDOW_MS, TUTOR_API, parseTutorRequest, parseTutorResult, tutorResult,
} from '../src/shelf-tutor-contract.mjs';
import { prepareIlmu, runIlmuMock, syntheticChatCompletion } from './ilmu-mock.mjs';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LIMITS = { minuteRequests: 4, dailyRequests: 16, minuteTokens: 4000, dailyTokens: 16_000 };
const LOCAL_PATH = '/#study';

function json(value, status = 200) {
  return Response.json(value, {
    status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

function fallback(reason, status) {
  return json({ status: 'unavailable', reason, localPath: LOCAL_PATH }, status);
}

function unavailable(input, reason, status) {
  return json(tutorResult(input, 'unavailable', null, reason), status);
}

async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

async function fingerprint(value) {
  return Array.from(await digest(JSON.stringify(value)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function outlineOffsets(result, sources) {
  return JSON.stringify({ status: result.status, chapters: result.outline.map(({ title, concepts, citations }) => ({
    citations: citations.map(({ sourceId, quote }) => {
      const index = sources.findIndex(({ id }) => id === sourceId);
      return [index, sources[index].excerpt.indexOf(quote), quote.length];
    }),
    labels: [title, ...concepts].map((label) => {
      const index = citations.findIndex(({ quote }) => quote.includes(label));
      return [index, citations[index].quote.indexOf(label), label.length];
    }),
  })) });
}

function restoreOutline(input, offsets) {
  try {
    const { status, chapters } = JSON.parse(offsets);
    const outline = chapters.map(({ citations: ranges, labels }) => {
      const citations = ranges.map(([index, start, length]) => ({
        sourceId: input.sources[index].id, quote: input.sources[index].excerpt.slice(start, start + length),
      }));
      const [title, ...concepts] = labels.map(([index, start, length]) =>
        citations[index].quote.slice(start, start + length));
      return { title, concepts, citations };
    });
    return parseTutorResult(tutorResult(input, status, outline), input);
  } catch {
    return null;
  }
}

async function inviteMatches(env, candidate) {
  const invite = env.TUTOR_MOCK_INVITE;
  if (typeof invite !== 'string' || invite.length < 8 || invite.length > 128
      || !candidate || candidate.length > 128) return false;
  const [expected, actual] = await Promise.all([digest(invite), digest(candidate)]);
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= expected[i] ^ actual[i];
  return difference === 0;
}

async function readBoundedJson(request) {
  if (!request.body || Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== TUTOR_API) return env.ASSETS.fetch(request);
    if (request.method !== 'POST') return fallback('method', 405);
    if (env.TUTOR_MODE !== 'local_mock' || url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
      return fallback('disabled', 503);
    }
    if (request.headers.get('Origin') !== url.origin) return fallback('origin', 403);
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return fallback('content_type', 415);
    }
    try {
      if (!await inviteMatches(env, request.headers.get('X-Tutor-Invite'))) return fallback('invite', 403);
      const value = await readBoundedJson(request);
      if (value?.consent?.accepted === false || (value && !value.consent)) return fallback('consent', 403);
      const input = parseTutorRequest(value);
      if (!input || Math.abs(Date.now() - input.issuedAt) > REQUEST_WINDOW_MS) return fallback('invalid_request', 400);
      const stub = env.TUTOR_LEDGER.get(env.TUTOR_LEDGER.idFromName('local-tutor'));
      return await stub.fetch('https://tutor-ledger.internal/reserve', {
        method: 'POST', body: JSON.stringify(input),
      });
    } catch {
      return fallback('unavailable', 503);
    }
  },
};

export class TutorLedger {
  constructor(ctx, env, transport = syntheticChatCompletion) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.scenario = env.TUTOR_MOCK_SCENARIO ?? 'success';
    this.transport = transport;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tutor_requests (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL,
      tokens INTEGER NOT NULL, state TEXT NOT NULL
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS tutor_requests_time ON tutor_requests(created_at)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tutor_outlines (
      course_id TEXT NOT NULL, revision TEXT NOT NULL, language TEXT NOT NULL,
      source_fingerprint TEXT NOT NULL, offsets TEXT,
      PRIMARY KEY (course_id, revision)
    )`);
  }

  async fetch(request) {
    const input = parseTutorRequest(await request.json());
    if (!input) return fallback('invalid_request', 400);
    const prepared = prepareIlmu(input);
    if (!prepared) return fallback('input_limit', 400);
    const [requestDigest, sourceDigest] = await Promise.all([
      fingerprint(input), input.materialRevision && fingerprint(input.sources),
    ]);
    const now = Date.now();
    if (Math.abs(now - input.issuedAt) > REQUEST_WINDOW_MS) return fallback('invalid_request', 400);
    if (sourceDigest && !input.sources.length) return json(tutorResult(input, 'incomplete', null));
    const admission = this.storage.transactionSync(() => this.reserve(input, requestDigest, sourceDigest, now, prepared.reserved));
    if (admission?.reason) return unavailable(input, admission.reason, admission.reason === 'quota' ? 429 : 409);
    if (admission?.offsets) {
      const cached = restoreOutline(input, admission.offsets);
      return cached ? json(cached) : unavailable(input, 'outline_used', 409);
    }

    const { result, reason, tokens } = await runIlmuMock(prepared, input, this.scenario, this.transport);
    // Unknown usage keeps the full reservation, including when the request timed out.
    this.storage.transactionSync(() => {
      this.sql.exec('UPDATE tutor_requests SET state = ?, tokens = ? WHERE id = ?',
        result ? 'complete' : 'uncertain', tokens ?? prepared.reserved, input.requestId);
      if (result?.outline) {
        this.sql.exec('UPDATE tutor_outlines SET offsets = ? WHERE course_id = ? AND revision = ?',
          outlineOffsets(result, input.sources), input.courseId, input.materialRevision);
      }
    });
    return result ? json(result) : unavailable(input, reason, 503);
  }

  reserve(input, fingerprint, sourceDigest, now, tokens) {
    const { requestId: id, courseId, materialRevision, language } = input;
    this.sql.exec('DELETE FROM tutor_requests WHERE created_at <= ?', now - DAY);
    const [previous] = this.sql.exec('SELECT fingerprint, state FROM tutor_requests WHERE id = ?', id).toArray();
    if (previous) {
      if (previous.fingerprint !== fingerprint) return { reason: 'request_conflict' };
      return { reason: previous.state === 'reserved' ? 'request_in_progress' : 'request_used' };
    }
    if (sourceDigest) {
      const [outline] = this.sql.exec('SELECT language, source_fingerprint, offsets FROM tutor_outlines WHERE course_id = ? AND revision = ?',
        courseId, materialRevision).toArray();
      if (outline) {
        return outline.language === language && outline.source_fingerprint === sourceDigest && outline.offsets
          ? { offsets: outline.offsets } : { reason: 'outline_used' };
      }
    }
    const totals = this.sql.exec(`SELECT COUNT(*) AS daily_requests,
      COALESCE(SUM(tokens), 0) AS daily_tokens,
      COUNT(CASE WHEN created_at > ? THEN 1 END) AS minute_requests,
      COALESCE(SUM(CASE WHEN created_at > ? THEN tokens END), 0) AS minute_tokens
      FROM tutor_requests`, now - MINUTE, now - MINUTE).one();
    if (totals.minute_requests >= LIMITS.minuteRequests || totals.daily_requests >= LIMITS.dailyRequests
        || totals.minute_tokens + tokens > LIMITS.minuteTokens || totals.daily_tokens + tokens > LIMITS.dailyTokens) {
      return { reason: 'quota' };
    }
    this.sql.exec('INSERT INTO tutor_requests VALUES (?, ?, ?, ?, ?)', id, fingerprint, now, tokens, 'reserved');
    if (sourceDigest) {
      this.sql.exec('INSERT INTO tutor_outlines (course_id, revision, language, source_fingerprint) VALUES (?, ?, ?, ?)',
        courseId, materialRevision, language, sourceDigest);
    }
    return null;
  }
}
