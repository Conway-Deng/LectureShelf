import { resolveSourceRef } from './shelf-extract.mjs';
import { sha256Hex } from './shelf-core.mjs';
import { enhancedSearch, loadCommittedPages, refId, selectTargets } from './shelf-search.mjs';
import { buildCourseMap } from './shelf-study.mjs';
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

function outlineIsReady(map) {
  return map.coverage.indexed > 0 && map.coverage.indexed + map.coverage.empty === map.coverage.total;
}

function selectedPassage(selection, ref) {
  if (!selection) return true;
  if (ref.courseId !== selection.courseId || ref.fileName !== selection.fileName || ref.hash !== selection.hash) return false;
  return selection.type === 'file' || ref.number >= selection.from && ref.number <= selection.to;
}

export async function previewTutor(backend, courseId, operation, question, {
  language = TUTOR_LANGUAGE, materialRevision, selection, selectedRef,
} = {}) {
  const map = await buildCourseMap(backend, courseId);
  if (materialRevision && map.materialRevision !== materialRevision) return null;
  const outline = operation === 'course_outline';
  const outlineReady = !outline || outlineIsReady(map);
  const { targets } = await selectTargets(backend, courseId);
  const scopedTargets = selection ? targets.filter((target) => target.courseId === selection.courseId
    && target.fileName === selection.fileName && target.hash === selection.hash) : targets;
  let rows;
  if (outline) {
    const pages = outlineReady ? (await loadCommittedPages(backend, courseId, targets)).filter(({ text }) => text.trim()) : [];
    const firstByFile = new Map();
    for (const page of pages) {
      if (!firstByFile.has(page.ref.fileName)) firstByFile.set(page.ref.fileName, page);
    }
    rows = [...firstByFile.values(), ...pages];
  } else if (operation === 'tutor_answer') {
    const query = question.trim().replace(/[?!.。！？]+$/u, '').trimEnd();
    const options = selection ? { route: { pinned: scopedTargets } } : undefined;
    rows = scopedTargets.length ? await enhancedSearch(backend, courseId, query || question, options) : [];
  } else {
    rows = selection ? await loadCommittedPages(backend, courseId, scopedTargets) : [];
  }
  if (!outline) {
    rows = rows.filter(({ ref }) => selectedPassage(selection, ref));
    if (selectedRef?.courseId === courseId && selectedPassage(selection, selectedRef)
        && scopedTargets.some(({ fileName, hash }) => fileName === selectedRef.fileName && hash === selectedRef.hash)) {
      const selected = await resolveSourceRef(backend, selectedRef);
      if (selected) rows.unshift(selected);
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
  const preview = { operation, courseId, language, materialRevision: map.materialRevision, selection, outlineReady, sources, refs };
  if (operation === 'tutor_answer') preview.question = question;
  return preview;
}

export async function tutorSourcesAreCurrent(backend, preview) {
  const { courseId, sources, refs, materialRevision, operation, selection } = preview;
  const map = await buildCourseMap(backend, courseId);
  if (map.materialRevision !== materialRevision || (operation === 'course_outline' && !outlineIsReady(map))) return false;
  const { targets } = await selectTargets(backend, courseId);
  for (const { id, versionHash, excerpt } of sources) {
    const ref = refs.get(id);
    if (ref?.courseId !== courseId || ref.hash !== versionHash
        || (operation !== 'course_outline' && !selectedPassage(selection, ref))
        || !targets.some(({ fileName, hash }) => ref.fileName === fileName && ref.hash === hash)) return false;
    const source = await resolveSourceRef(backend, ref);
    if (!source?.text.includes(excerpt)) return false;
  }
  return true;
}

export async function sendTutor(preview, invite, signal) {
  if (!tutorLocalPreviewAvailable()) return null;
  const { operation, courseId, language, sources, question, materialRevision } = preview;
  const input = {
    schema: TUTOR_SCHEMA,
    requestId: crypto.randomUUID(),
    issuedAt: Date.now(),
    operation, courseId, language, sources,
    consent: { accepted: true, courseId, sourceIds: sources.map(({ id }) => id) },
  };
  if (operation === 'tutor_answer') input.question = question;
  if (operation === 'course_outline') input.materialRevision = materialRevision;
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
