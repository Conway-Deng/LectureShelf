import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createDistServer } from '../scripts/serve-dist.mjs';
import { ORGANIZATION_API, ORGANIZATION_CONSENT_API, ORGANIZATION_READINESS_API } from '../src/shelf-organization-contract.mjs';
import { TUTOR_API } from '../src/shelf-tutor-contract.mjs';
import worker, { TutorLedger } from '../worker/index.mjs';
import { LOCAL_STUDY_SESSION } from '../src/shelf-course-analysis.mjs';

// Reuse the Worker admission, adapter and quota ledger with process-local SQLite.
export function createLocalTutorServer({ invite, scenario, root, databasePath, transport, organizationTransport,
  organizationMode, organizationKey, courseAITotalTokenLimit, courseAIAnalysisModel, browserAccess = false } = {}) {
  if (typeof invite !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/u.test(invite)) {
    throw new Error('Set TUTOR_MOCK_INVITE to a generated local invite.');
  }
  const dist = createDistServer({ root });
  const database = new DatabaseSync(databasePath ?? resolve('server', 'local-tutor.sqlite'));
  const storage = {
    sql: {
      exec(query, ...parameters) {
        const statement = database.prepare(query);
        if (query.startsWith('SELECT')) {
          return { one: () => statement.get(...parameters), toArray: () => statement.all(...parameters) };
        }
        statement.run(...parameters);
      },
    },
    transactionSync(run) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const result = run();
        database.exec('COMMIT');
        return result;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const env = { ...(courseAIAnalysisModel !== undefined && { COURSE_AI_ANALYSIS_MODEL: courseAIAnalysisModel }), ...(courseAITotalTokenLimit !== undefined && { COURSE_AI_TOTAL_TOKEN_LIMIT: courseAITotalTokenLimit }), TUTOR_MODE: 'local_mock', TUTOR_MOCK_INVITE: invite, TUTOR_MOCK_SCENARIO: scenario };
  if (typeof organizationTransport === 'function') {
    env.COURSE_ORGANIZATION_MODE = 'flash';
    Reflect.set(env, 'ILMU_PRODUCT_API_KEY', crypto.randomUUID());
  } else if (organizationMode === 'flash' && organizationKey) {
    env.COURSE_ORGANIZATION_MODE = 'flash';
    Reflect.set(env, 'ILMU_PRODUCT_API_KEY', organizationKey);
  }
  const ledger = new TutorLedger({ storage }, env, transport, organizationTransport);
  const browserToken = browserAccess ? randomBytes(32).toString('base64url') : null;
  const sessionCookie = browserToken && 'lecture_shelf_session=' + browserToken;
  const stub = { fetch: (url, init) => ledger.fetch(new Request(url, init)) };
  env.TUTOR_LEDGER = { idFromName: (name) => name, get: () => stub };

  const server = createServer(async (request, response) => {
    const host = `127.0.0.1:${request.socket.localPort}`;
    if (request.headers.host !== host || request.socket.localAddress !== '127.0.0.1') {
      response.writeHead(403, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    const path = request.url?.split('?')[0];
    const ownBrowser = request.headers.origin === `http://${host}` && request.headers['sec-fetch-site'] === 'same-origin';
    if (path === LOCAL_STUDY_SESSION) {
      if (request.method !== 'POST' || !sessionCookie || !ownBrowser) {
        response.writeHead(403, { 'Cache-Control': 'no-store' }).end();
        return;
      }
      response.writeHead(204, { 'Cache-Control': 'no-store',
        'Set-Cookie': sessionCookie + '; Path=/api; HttpOnly; SameSite=Strict' }).end();
      return;
    }
    if (![TUTOR_API, ORGANIZATION_API, ORGANIZATION_CONSENT_API, ORGANIZATION_READINESS_API].includes(path)) {
      dist.emit('request', request, response);
      return;
    }
    const hasBody = request.method === 'POST';
    try {
      const headers = new Headers(request.headers);
      if (sessionCookie && ownBrowser && request.headers.cookie?.split(/;\s*/u).includes(sessionCookie)) {
        headers.set('X-Tutor-Invite', invite);
      }
      const result = await worker.fetch(new Request(`http://${host}${path}`, {
        method: request.method,
        headers,
        ...(hasBody ? { body: Readable.toWeb(request), duplex: 'half' } : {}),
      }), env);
      const body = await result.text();
      response.writeHead(result.status, Object.fromEntries(result.headers)).end(body);
    } catch {
      response.writeHead(500, { 'Cache-Control': 'no-store' }).end();
    }
  });
  server.once('close', () => database.close());
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Use a port from 1 through 65535.');
  const server = createLocalTutorServer({
    invite: process.env.TUTOR_MOCK_INVITE,
    scenario: process.env.TUTOR_MOCK_SCENARIO,
    organizationMode: process.env.COURSE_ORGANIZATION_MODE,
    courseAITotalTokenLimit: process.env.COURSE_AI_TOTAL_TOKEN_LIMIT,
    courseAIAnalysisModel: process.env.COURSE_AI_ANALYSIS_MODEL,
    organizationKey: Reflect.get(process.env, 'ILMU_PRODUCT_API_KEY'),
    browserAccess: process.env.LECTURESHELF_LOCAL_BROWSER === '1',
    ...(process.env.TUTOR_MOCK_DB && { databasePath: resolve(process.env.TUTOR_MOCK_DB) }),
  });
  server.listen(port, '127.0.0.1', () => console.log(`LectureShelf local preview at http://127.0.0.1:${port}`));
}
