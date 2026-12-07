import { isCourseAI, parseLessonResult } from '../src/shelf-lesson-contract.mjs';
import { COURSE_AI_BODY_BYTES, ASSISTANT_BODY_BYTES } from '../src/shelf-organization-wire.mjs';
import {
  MAX_BODY_BYTES, REQUEST_WINDOW_MS, TUTOR_API, parseTutorRequest, parseTutorResult, tutorResult,
} from '../src/shelf-tutor-contract.mjs';
import {
  hasOrganizationConsent, ORGANIZATION_API, ORGANIZATION_CONSENT_API, ORGANIZATION_GRANT_HEADER,
  ORGANIZATION_READINESS_API, parseOrganizationRequest,
} from '../src/shelf-organization-contract.mjs';
import { readBoundedJson } from './bounded-json.mjs';
import { prepareIlmu, runIlmuMock, syntheticChatCompletion } from './ilmu-mock.mjs';
import { organizationConfigIssue, prepareOrganization, runOrganization } from './ilmu-organization.mjs';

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const readiness = url.pathname === ORGANIZATION_READINESS_API;
    const organization = readiness || url.pathname === ORGANIZATION_CONSENT_API || url.pathname === ORGANIZATION_API;
    if (!organization && url.pathname !== TUTOR_API) return env.ASSETS.fetch(request);
    if (request.method !== 'POST') return fallback('method', 405);
    const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1';
    if (!organization && (env.TUTOR_MODE !== 'local_mock' || !loopback)) {
      return fallback('disabled', 503);
    }
    if ((!loopback && url.protocol !== 'https:') || request.headers.get('Origin') !== url.origin) {
      return fallback('origin', 403);
    }
    if (!readiness && request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return fallback('content_type', 415);
    }
    try {
      const publicCourseAI = organization && env.COURSE_AI_PUBLIC_ACCESS === 'true';
      if (!publicCourseAI && !await inviteMatches(env, request.headers.get('X-Tutor-Invite'))) return fallback('invite', 403);
      if (organization) {
        const issue = organizationConfigIssue(env);
        if (issue) return fallback(issue, 503);
        if (typeof env.TUTOR_LEDGER?.idFromName !== 'function' || typeof env.TUTOR_LEDGER?.get !== 'function') {
          return fallback('ledger_unavailable', 503);
        }
        if (readiness) return json({ status: 'ready' });
      }
      const value = await readBoundedJson(request, organization ? COURSE_AI_BODY_BYTES : MAX_BODY_BYTES);
      if (value && (organization ? !hasOrganizationConsent(value)
        : value.consent?.accepted === false || !value.consent)) return fallback('consent', 403);
      const input = organization ? parseOrganizationRequest(value) : parseTutorRequest(value);
      if (!input || (organization && input.study?.operation === 'assistant' && new TextEncoder().encode(JSON.stringify(value)).length > ASSISTANT_BODY_BYTES) || (organization && !isCourseAI(input.study) && new TextEncoder().encode(JSON.stringify(value)).length > MAX_BODY_BYTES) || Math.abs(Date.now() - input.issuedAt) > REQUEST_WINDOW_MS) return fallback('invalid_request', 400);
      const stub = env.TUTOR_LEDGER.get(env.TUTOR_LEDGER.idFromName('local-tutor'));
      const path = organization ? url.pathname : '/reserve';
      const grant = request.headers.get(ORGANIZATION_GRANT_HEADER);
      return await stub.fetch('https://tutor-ledger.internal' + path, {
        method: 'POST', body: JSON.stringify(input),
        headers: organization && grant ? { [ORGANIZATION_GRANT_HEADER]: grant } : {},
      });
    } catch {
      return fallback('unavailable', 503);
    }
  },
};

export class TutorLedger {
  constructor(ctx, env, transport = syntheticChatCompletion, organizationTransport) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.scenario = env.TUTOR_MOCK_SCENARIO ?? 'success';
    this.transport = transport;
    this.env = env;
    this.organizationTransport = organizationTransport;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tutor_requests (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL,
      tokens INTEGER NOT NULL, state TEXT NOT NULL
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS tutor_requests_time ON tutor_requests(created_at)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS course_ai_requests (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL,
      tokens INTEGER NOT NULL, state TEXT NOT NULL
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS course_ai_requests_time ON course_ai_requests(created_at)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS course_ai_cache (
      cache_key TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at INTEGER NOT NULL
    )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS course_ai_cache_time ON course_ai_cache(created_at)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS organization_consents (
      request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, grant_id TEXT NOT NULL, expires_at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS tutor_outlines (
      course_id TEXT NOT NULL, revision TEXT NOT NULL, language TEXT NOT NULL,
      source_fingerprint TEXT NOT NULL, offsets TEXT,
      PRIMARY KEY (course_id, revision)
    )`);
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const approving = path === ORGANIZATION_CONSENT_API;
    const organization = approving || path === ORGANIZATION_API;
    if (organization) {
      const issue = organizationConfigIssue(this.env);
      if (issue) return fallback(issue, 503);
    }
    const value = await readBoundedJson(request, organization ? COURSE_AI_BODY_BYTES : MAX_BODY_BYTES);
    const input = organization ? parseOrganizationRequest(value) : parseTutorRequest(value);
    if (!input || (organization && input.study?.operation === 'assistant' && new TextEncoder().encode(JSON.stringify(value)).length > ASSISTANT_BODY_BYTES) || (organization && !isCourseAI(input.study) && new TextEncoder().encode(JSON.stringify(value)).length > MAX_BODY_BYTES)) return fallback('invalid_request', 400);
    const modern = organization && isCourseAI(input.study);
    const prepared = organization ? prepareOrganization(input, { analysisModel: this.env.COURSE_AI_ANALYSIS_MODEL }) : prepareIlmu(input);
    if (!prepared) return fallback('input_limit', 400);
    const [requestDigest, sourceDigest, analysisCacheKey] = await Promise.all([
      fingerprint(organization ? [ORGANIZATION_API, input] : input),
      !organization && input.materialRevision && fingerprint(input.sources),
      modern && input.study?.operation === 'analyze' && fingerprint([
        'v1-analyze', prepared.model, input.language, Boolean(input.study.localized),
        input.study.material, input.sources.map(({ id, excerpt }) => [id, excerpt]),
      ]),
    ]);
    const now = Date.now();
    if (Math.abs(now - input.issuedAt) > REQUEST_WINDOW_MS) return fallback('invalid_request', 400);
    if (organization) {
      const response = this.storage.transactionSync(() => {
        this.sql.exec('DELETE FROM organization_consents WHERE expires_at <= ?', now);
        const [record] = this.sql.exec('SELECT * FROM organization_consents WHERE request_id = ?', input.requestId).toArray();
        if (approving) {
          if (record) return record.fingerprint === requestDigest
            ? json({ grant: record.grant_id, expiresAt: record.expires_at }) : fallback('request_conflict', 409);
          const { count } = this.sql.exec('SELECT COUNT(*) AS count FROM organization_consents').one();
          if (count >= (modern ? 128 : LIMITS.dailyRequests)) return fallback('quota', 429);
          const grant = crypto.randomUUID();
          const expiresAt = Math.min(now, input.issuedAt) + REQUEST_WINDOW_MS;
          if (expiresAt <= now) return fallback('invalid_request', 400);
          this.sql.exec('INSERT INTO organization_consents VALUES (?, ?, ?, ?)', input.requestId, requestDigest, grant, expiresAt);
          return json({ grant, expiresAt });
        }
        if (!record || record.fingerprint !== requestDigest || record.grant_id !== request.headers.get(ORGANIZATION_GRANT_HEADER)) {
          return fallback('consent', 403);
        }
        return null;
      });
      if (response) return response;
    }
    if (sourceDigest && !input.sources.length) return json(tutorResult(input, 'incomplete', null));
    const admission = this.storage.transactionSync(() => modern ? this.reserveCourseAI(input, requestDigest, now, prepared.reserved) : this.reserve(input, requestDigest, sourceDigest, now, prepared.reserved));
    if (admission?.reason) {
      const status = ['quota','busy','emergency_budget'].includes(admission.reason) ? 429 : 409;
      return organization ? fallback(admission.reason, status) : unavailable(input, admission.reason, status);
    }
    if (admission?.offsets) {
      const cached = restoreOutline(input, admission.offsets);
      return cached ? json(cached) : unavailable(input, 'outline_used', 409);
    }

    if (analysisCacheKey) {
      let cachedHit = null;
      try {
        const [entry] = this.sql.exec('SELECT payload FROM course_ai_cache WHERE cache_key = ?', analysisCacheKey).toArray();
        if (entry?.payload) {
          const parsed = JSON.parse(entry.payload);
          const rebound = parseLessonResult({
            ...parsed,
            schema: input.schema,
            requestId: input.requestId,
            courseId: input.courseId,
            materialRevision: input.materialRevision,
            language: input.language,
          }, input);
          if (rebound) {
            cachedHit = rebound;
            this.storage.transactionSync(() => {
              this.sql.exec('UPDATE course_ai_requests SET state = ?, tokens = ? WHERE id = ?', 'complete', 0, input.requestId);
              this.sql.exec('UPDATE course_ai_cache SET created_at = ? WHERE cache_key = ?', now, analysisCacheKey);
            });
          }
        }
      } catch {
        cachedHit = null;
      }
      if (cachedHit) return json(cachedHit);
    }

    const { result, reason, tokens } = organization
      ? await runOrganization(prepared, input, this.env.ILMU_PRODUCT_API_KEY, this.organizationTransport)
      : await runIlmuMock(prepared, input, this.scenario, this.transport);
    // Unknown usage keeps the full reservation, including when the request timed out.
    this.storage.transactionSync(() => {
      this.sql.exec(modern ? 'UPDATE course_ai_requests SET state = ?, tokens = ? WHERE id = ?' : 'UPDATE tutor_requests SET state = ?, tokens = ? WHERE id = ?',
        result ? 'complete' : 'uncertain', tokens ?? prepared.reserved, input.requestId);
      if (analysisCacheKey && result && Array.isArray(result.topics) && result.topics.length > 0) {
        this.sql.exec('INSERT OR REPLACE INTO course_ai_cache VALUES (?, ?, ?)', analysisCacheKey, JSON.stringify(result), now);
        this.sql.exec('DELETE FROM course_ai_cache WHERE cache_key NOT IN (SELECT cache_key FROM course_ai_cache ORDER BY created_at DESC LIMIT 256)');
      }
      if (result?.outline) {
        this.sql.exec('UPDATE tutor_outlines SET offsets = ? WHERE course_id = ? AND revision = ?',
          outlineOffsets(result, input.sources), input.courseId, input.materialRevision);
      }
    });
    if (result) return json(result);
    return organization ? fallback(reason, 503) : unavailable(input, reason, 503);
  }

  reserveCourseAI(input, fingerprint, now, tokens) {
    const id = input.requestId;
    const [previous] = this.sql.exec('SELECT fingerprint, state FROM course_ai_requests WHERE id = ?', id).toArray();
    if (previous) return { reason: previous.fingerprint !== fingerprint ? 'request_conflict' : previous.state === 'reserved' ? 'request_in_progress' : 'request_used' };
    // A crashed reservation keeps its estimated charge; it is never silently replayed.
    const { active } = this.sql.exec("SELECT COUNT(*) AS active FROM course_ai_requests WHERE state = 'reserved' AND created_at > ?", now - 180000).one();
    if (active >= 3) return { reason: 'busy' };
    const configured = this.env.COURSE_AI_TOTAL_TOKEN_LIMIT;
    if (configured !== undefined && configured !== '' && (!/^\d+$/u.test(String(configured)) || !Number.isSafeInteger(Number(configured)))) return { reason: 'emergency_budget' };
    const limit = Number(configured || 0);
    if (limit > 0) {
      const { total } = this.sql.exec('SELECT COALESCE(SUM(tokens),0) AS total FROM course_ai_requests').one();
      if (total + tokens > limit) return { reason: 'emergency_budget' };
    }
    this.sql.exec('INSERT INTO course_ai_requests VALUES (?, ?, ?, ?, ?)', id, fingerprint, now, tokens, 'reserved');
    // Consume this grant once admitted, leaving request identity in the ledger.
    this.sql.exec('DELETE FROM organization_consents WHERE request_id = ?', id);
    return null;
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
