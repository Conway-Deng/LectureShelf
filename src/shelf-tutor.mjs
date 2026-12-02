import { resolveSourceRef } from './shelf-extract.mjs';
import { enhancedSearch, loadCommittedPages, selectTargets } from './shelf-search.mjs';
import {
  MAX_EXCERPT, MAX_SOURCES, TUTOR_API, TUTOR_LANGUAGE, TUTOR_SCHEMA, parseTutorRequest, parseTutorResult,
} from './shelf-tutor-contract.mjs';

export function tutorLocalPreviewAvailable(url = globalThis.location) {
  return url?.protocol === 'http:' && url.hostname === '127.0.0.1';
}

export async function previewTutor(backend, courseId, operation, question) {
  let rows;
  if (operation === 'course_outline') {
    const { targets } = await selectTargets(backend, courseId);
    rows = await loadCommittedPages(backend, courseId, targets);
  } else {
    const query = question.replace(/[?!.]+$/u, '').trim();
    rows = await enhancedSearch(backend, courseId, query || question);
  }
  const refs = new Map();
  const sources = [];
  for (const { ref, text, snippet } of rows) {
    if (ref.courseId !== courseId) continue;
    const excerpt = (text ?? snippet).trim().slice(0, MAX_EXCERPT)
      .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, '');
    if (!excerpt.trim() || !excerpt.isWellFormed()) continue;
    const id = `s${sources.length + 1}`;
    sources.push({ id, courseId, versionHash: ref.hash, excerpt });
    refs.set(id, ref);
    if (sources.length === MAX_SOURCES) break;
  }
  const preview = { operation, courseId, sources, refs };
  if (operation === 'tutor_answer') preview.question = question;
  return preview;
}

export async function tutorSourcesAreCurrent(backend, preview) {
  const { courseId, sources, refs } = preview;
  const { targets } = await selectTargets(backend, courseId);
  for (const { id, versionHash, excerpt } of sources) {
    const ref = refs.get(id);
    if (ref?.courseId !== courseId || ref.hash !== versionHash
        || !targets.some(({ fileName, hash }) => ref.fileName === fileName && ref.hash === hash)) return false;
    const source = await resolveSourceRef(backend, ref);
    if (!source?.text.includes(excerpt)) return false;
  }
  return true;
}

export async function sendTutor(preview, invite, signal) {
  if (!tutorLocalPreviewAvailable()) return null;
  const { operation, courseId, sources, question } = preview;
  const input = {
    schema: TUTOR_SCHEMA,
    requestId: crypto.randomUUID(),
    issuedAt: Date.now(),
    operation, courseId, language: TUTOR_LANGUAGE, sources,
    consent: { accepted: true, courseId, sourceIds: sources.map(({ id }) => id) },
  };
  if (operation === 'tutor_answer') input.question = question;
  if (!parseTutorRequest(input)) return null;
  const response = await fetch(TUTOR_API, {
    method: 'POST', cache: 'no-store', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', 'X-Tutor-Invite': invite },
    body: JSON.stringify(input),
  });
  if (!response.headers.get('Content-Type')?.startsWith('application/json')) return null;
  const result = parseTutorResult(await response.json(), input);
  return result && response.ok === (result.status !== 'unavailable') ? result : null;
}
