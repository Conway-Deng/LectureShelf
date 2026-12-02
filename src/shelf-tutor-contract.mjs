export const TUTOR_API = '/api/tutor';
export const TUTOR_SCHEMA = 1;
export const TUTOR_LANGUAGE = 'en';
export const MAX_SOURCES = 4;
export const MAX_EXCERPT = 400;
export const MAX_QUESTION = 400;
export const MAX_BODY_BYTES = 8192;
export const REQUEST_WINDOW_MS = 10 * 60_000;

const operations = ['course_outline', 'tutor_answer'];
const reasons = ['provider_unavailable', 'invalid_response', 'unknown_usage',
  'quota', 'request_in_progress', 'request_used', 'request_conflict'];
const sourceId = /^s[1-4]$/u;
const scopedId = /^[a-zA-Z0-9_-]{1,80}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

function fields(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function boundedText(value, max) {
  return typeof value === 'string' && value.length <= max && value.isWellFormed()
    && value.trim().length > 0;
}

export function parseTutorRequest(value) {
  const operation = value?.operation;
  const keys = ['schema', 'requestId', 'issuedAt', 'operation', 'courseId', 'language', 'sources', 'consent'];
  if (operation === 'tutor_answer') keys.push('question');
  if (!fields(value, keys) || !operations.includes(operation) || value.schema !== TUTOR_SCHEMA
      || typeof value.requestId !== 'string' || !uuid.test(value.requestId)
      || !Number.isSafeInteger(value.issuedAt) || value.language !== TUTOR_LANGUAGE
      || typeof value.courseId !== 'string' || !scopedId.test(value.courseId)
      || (operation === 'tutor_answer' && !boundedText(value.question, MAX_QUESTION))
      || !Array.isArray(value.sources) || value.sources.length > MAX_SOURCES) return null;

  const sources = [];
  for (const source of value.sources) {
    if (!fields(source, ['id', 'courseId', 'versionHash', 'excerpt'])
        || typeof source.id !== 'string' || !sourceId.test(source.id)
        || source.courseId !== value.courseId || sources.some(({ id }) => id === source.id)
        || typeof source.versionHash !== 'string' || !/^[a-f0-9]{64}$/u.test(source.versionHash)
        || !boundedText(source.excerpt, MAX_EXCERPT)) return null;
    const { id, courseId, versionHash, excerpt } = source;
    sources.push({ id, courseId, versionHash, excerpt });
  }
  const consent = value.consent;
  if (!fields(consent, ['accepted', 'courseId', 'sourceIds']) || consent.accepted !== true
      || consent.courseId !== value.courseId || !Array.isArray(consent.sourceIds)
      || consent.sourceIds.length !== sources.length
      || sources.some(({ id }, index) => consent.sourceIds[index] !== id)) return null;

  const { schema, requestId, issuedAt, courseId, language } = value;
  const input = {
    schema, requestId, issuedAt, operation, courseId, language, sources,
    consent: { accepted: true, courseId, sourceIds: sources.map(({ id }) => id) },
  };
  if (operation === 'tutor_answer') input.question = value.question;
  return input;
}

function validCitations(citations, input) {
  if (!Array.isArray(citations) || !citations.length || citations.length > MAX_SOURCES) return false;
  const cited = new Set();
  for (const citation of citations) {
    if (!fields(citation, ['sourceId', 'quote']) || !boundedText(citation.quote, MAX_EXCERPT)
        || cited.has(citation.sourceId)) return false;
    const source = input.sources.find(({ id, courseId }) => id === citation.sourceId && courseId === input.courseId);
    if (!source?.excerpt.includes(citation.quote)) return false;
    cited.add(citation.sourceId);
  }
  return true;
}

export function parseTutorResult(value, input) {
  const field = input.operation === 'course_outline' ? 'outline' : 'answer';
  const keys = ['schema', 'mode', 'operation', 'courseId', 'language', 'status', field];
  if (value?.status === 'unavailable') keys.push('reason');
  if (!fields(value, keys) || value.schema !== TUTOR_SCHEMA || value.mode !== 'synthetic_mock'
      || value.operation !== input.operation || value.courseId !== input.courseId
      || value.language !== input.language) return null;

  const content = value[field];
  if (value.status === 'unavailable') {
    return content === null && reasons.includes(value.reason) ? value : null;
  }
  if (value.status === 'incomplete' && content === null) return value;
  if (!['complete', 'incomplete'].includes(value.status)) return null;
  if (field === 'answer') {
    return fields(content, ['text', 'citations']) && boundedText(content.text, 800)
      && validCitations(content.citations, input) ? value : null;
  }
  const valid = Array.isArray(content) && content.length > 0 && content.length <= MAX_SOURCES
    && content.every((chapter) => fields(chapter, ['title', 'concepts', 'citations'])
      && boundedText(chapter.title, 120) && Array.isArray(chapter.concepts)
      && chapter.concepts.length > 0 && chapter.concepts.length <= 4
      && chapter.concepts.every((concept) => boundedText(concept, 100))
      && validCitations(chapter.citations, input));
  return valid ? value : null;
}

export function tutorResult(input, status, content, reason) {
  const { operation, courseId, language } = input;
  const field = operation === 'course_outline' ? 'outline' : 'answer';
  const result = { schema: TUTOR_SCHEMA, mode: 'synthetic_mock', operation, courseId, language, status, [field]: content };
  if (status === 'unavailable') result.reason = reason;
  return result;
}
