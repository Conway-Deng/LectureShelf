import { resolveSourceRef } from './shelf-extract.mjs';
import { sha256Hex } from './shelf-core.mjs';
import { enhancedSearch, loadCommittedPages, refId, selectTargets } from './shelf-search.mjs';
import {
  MAX_EXCERPT, MAX_SOURCES, TUTOR_API, TUTOR_LANGUAGE, TUTOR_SCHEMA, parseTutorRequest, parseTutorResult, tutorEvidenceQuote,
} from './shelf-tutor-contract.mjs';

export function tutorLocalPreviewAvailable(url = globalThis.location) {
  return url?.protocol === 'http:' && url.hostname === '127.0.0.1';
}

const encoder = new TextEncoder();

function boundedExcerpt(text) {
  let excerpt = '';
  let size = 0;
  for (const character of text.trim()) {
    size += encoder.encode(JSON.stringify(character)).length - 2;
    if (size > 390 || excerpt.length + character.length > MAX_EXCERPT) break;
    excerpt += character;
  }
  return excerpt.trimEnd();
}

export async function previewTutor(backend, courseId, operation, question, { language = TUTOR_LANGUAGE, selectedRef } = {}) {
  let rows;
  if (operation === 'course_outline') {
    const { targets } = await selectTargets(backend, courseId);
    const pages = (await loadCommittedPages(backend, courseId, targets)).filter(({ text }) => text.trim());
    const firstByFile = new Map();
    for (const page of pages) {
      if (!firstByFile.has(page.ref.fileName)) firstByFile.set(page.ref.fileName, page);
    }
    rows = [...firstByFile.values(), ...pages];
  } else {
    const query = question.trim().replace(/[?!.。！？]+$/u, '').trimEnd();
    rows = await enhancedSearch(backend, courseId, query || question);
    if (selectedRef?.courseId === courseId) {
      const { targets } = await selectTargets(backend, courseId);
      if (targets.some(({ fileName, hash }) => fileName === selectedRef.fileName && hash === selectedRef.hash)) {
        const selected = await resolveSourceRef(backend, selectedRef);
        if (selected) rows.unshift({ ref: selectedRef, text: selected.text });
      }
    }
  }
  const refs = new Map();
  const sources = [];
  for (const { ref, text, snippet } of rows) {
    if (ref.courseId !== courseId) continue;
    const candidate = (text ?? (await resolveSourceRef(backend, ref))?.text ?? snippet).trim();
    let excerpt = boundedExcerpt(candidate);
    if (operation === 'tutor_answer') {
      const evidence = tutorEvidenceQuote(candidate, question, language);
      if (!evidence) continue;
      if (excerpt !== candidate) {
        if (boundedExcerpt(evidence) !== evidence) continue;
        excerpt = evidence;
      }
    }
    if (!excerpt || !excerpt.isWellFormed()) continue;
    const id = `s_${await sha256Hex(encoder.encode(refId(ref)))}`;
    if (refs.has(id)) continue;
    sources.push({ id, courseId, versionHash: ref.hash, excerpt });
    refs.set(id, ref);
    if (sources.length === MAX_SOURCES) break;
  }
  const preview = { operation, courseId, language, sources, refs };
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
  const { operation, courseId, language, sources, question } = preview;
  const input = {
    schema: TUTOR_SCHEMA,
    requestId: crypto.randomUUID(),
    issuedAt: Date.now(),
    operation, courseId, language, sources,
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
