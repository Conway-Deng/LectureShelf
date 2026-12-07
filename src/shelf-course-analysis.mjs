import { ORGANIZATION_API, ORGANIZATION_CONSENT_API, ORGANIZATION_GRANT_HEADER,
  ORGANIZATION_READINESS_API, parseOrganizationRequest, parseOrganizationResult } from './shelf-organization-contract.mjs';
import { prepareOrganization } from './shelf-organization-wire.mjs';
import { MAX_EXCERPT, MAX_SOURCES } from './shelf-tutor-contract.mjs';

export const LOCAL_STUDY_SESSION = '/api/local-study-session';

export function courseAnalysisDraft(map, language) {
  if (!map?.materialRevision) return null;
  const sources = [];
  const references = new Map();
  for (const { fileName, steps } of map.studyPath) {
    const active = map.files.find(file => file.fileName === fileName && file.status === 'indexed');
    if (!active) continue;
    const passages = steps.flatMap(step => step.passages)
      .filter(item => item.ref.hash === active.hash && item.ref.courseId === map.courseId && item.text.trim());
    const passage = passages.find(item => item.text.includes('\n') && item.text.length >= 70) ?? passages[0];
    if (!passage || passage.ref.courseId !== map.courseId) continue;
    const excerpt = passage.text.slice(0, MAX_EXCERPT).toWellFormed().trim();
    if (!excerpt) continue;
    const id = `s${sources.length + 1}`;
    sources.push({ id, courseId: map.courseId, versionHash: active.hash, kind: 'other', label: null, excerpt });
    references.set(id, passage.ref);
    if (sources.length >= MAX_SOURCES) break;
  }
  const binding = { schema: 1, requestId: crypto.randomUUID(), courseId: map.courseId, materialRevision: map.materialRevision, language };
  // Fit the exact serialized provider request before displaying the consent preview.
  while (sources.length && !prepareOrganization({ ...binding, sources })) {
    const longest = sources.reduce((left, right) => left.excerpt.length >= right.excerpt.length ? left : right);
    if (longest.excerpt.length <= 32) {
      references.delete(sources.pop().id);
    } else {
      const cut = longest.excerpt.slice(0, Math.floor(longest.excerpt.length * 0.75)).toWellFormed().trim();
      const sentences = cut.match(/^.*[.!?。！？](?=\s|$)/u);
      longest.excerpt = sentences?.[0] || cut;
    }
  }
  return sources.length ? { ...binding, sources, references } : null;
}

export async function requestCourseAnalysis(draft, invite, { fetcher = globalThis.fetch, signal } = {}) {
  const { courseId, materialRevision, language, sources, references } = draft;
  const input = parseOrganizationRequest({ schema: 1, requestId: crypto.randomUUID(), issuedAt: Date.now(),
    courseId, materialRevision, language, sources,
    consent: { accepted: true, courseId, materialRevision, sourceIds: sources.map(source => source.id) } });
  if (!input) return { status: 'error' };
  const response = await openOrganizationRequest(input, invite, { fetcher, signal });
  if (response.status !== 'ready') return response;
  const result = parseOrganizationResult(response.value, input);
  if (!result) return { status: 'error' };
  return { status: 'ready', courseId, materialRevision, language, suggestedTitle: result.suggestedTitle?.text,
    sampleCount: sources.length,
    topics: result.topics.map(({ text, evidence }) => ({ title: text, ref: references.get(evidence.sourceId) })) };
}

function organizationPost(fetcher,invite,signal) {
  const headers = { 'Content-Type': 'application/json', ...(invite && { 'X-Tutor-Invite': invite }) };
  return (path,body,extra) => fetcher(path,{method:'POST',headers:{...headers,...extra},
    cache:'no-store',redirect:'error',credentials:'same-origin',signal,body});
}

// Report Worker readiness without asking ILMU to generate anything.
export async function probeCourseAIConnection({invite='',fetcher=globalThis.fetch,signal,
  local=!globalThis.location || ['127.0.0.1','localhost'].includes(globalThis.location.hostname)} = {}) {
  let sessionFailed = false;
  if (local && !invite) {
    const session = await fetcher(LOCAL_STUDY_SESSION, { method: 'POST', credentials: 'same-origin', redirect: 'error', signal }).catch(() => null);
    sessionFailed = !session?.ok;
  }
  try {
    const response = await organizationPost(fetcher,invite,signal)(ORGANIZATION_READINESS_API);
    const payload = await response.json().catch(() => null);
    if (response.ok && payload?.status === 'ready') return {status:'ready'};
    const reason = payload?.reason || (sessionFailed ? 'local_session' : undefined);
    return {status:'disabled',...(reason && {reason})};
  } catch(error) {
    if (signal?.aborted) throw error;
    return {status:'disabled',reason:'network'};
  }
}

export async function openOrganizationRequest(input, invite, { fetcher = globalThis.fetch, signal } = {}) {
  const ready = await probeCourseAIConnection({invite,fetcher,signal});
  if (ready.status !== 'ready') return ready;
  const send = organizationPost(fetcher,invite,signal);
  const body = JSON.stringify(input);
  const approval = await send(ORGANIZATION_CONSENT_API, body);
  if (!approval.ok) return { status: 'error', reason: await approval.json().then(value => value.reason, () => undefined) };
  const { grant } = await approval.json();
  if (typeof grant !== 'string' || !grant) return { status: 'error' };
  const response = await send(ORGANIZATION_API, body, { [ORGANIZATION_GRANT_HEADER]: grant });
  if (!response.ok) {
    const reason = await response.json().then(value => value.reason, () => undefined);
    return { status: 'error', reason };
  }
  return { status: 'ready', value: await response.json() };
}
