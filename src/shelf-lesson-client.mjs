import { parseOrganizationRequest } from './shelf-organization-contract.mjs';
import { parseLessonResult } from './shelf-lesson-contract.mjs';
import { prepareOrganization } from './shelf-organization-wire.mjs';
import { openOrganizationRequest } from './shelf-course-analysis.mjs';

export function classNumber(fileName) {
  const match = /(?:^|[^A-Za-z0-9])(?:lecture|lesson|week|chapter|lec|lab|tutorial|exercise|prac)[ ._-]*(\d{1,3})(?=$|\D)/iu.exec(fileName);
  return match ? Number(match[1]) : null;
}

export function lessonDraft({ file, revision, language, pages, cursor = 0, topic = '', question = '', history = [], operation = 'lesson' }) {
  const textPages = pages.filter(({ text }) => text.trim()).flatMap(({ ref, text }) => {
    const characters = Array.from(text.trim());
    if (operation === 'course' || question) return [{ ref, text: characters.slice(0, 180).join('').trim() }];
    const chunks = [];
    for (let index = 0; index < characters.length; index += 180) {
      const chunk = characters.slice(index, index + 180).join('').trim();
      if (chunk) chunks.push({ ref, text: chunk });
    }
    return chunks;
  });
  if (cursor >= textPages.length) return null;
  const study = { operation: question ? 'ask' : operation, material: file.fileName.slice(0, 130).toWellFormed().trim(),
    topic: topic.slice(0, 90).toWellFormed().trim(), question: question.trim() };
  if (question && history.length) study.history = history.slice(-2);
  const binding = { schema: 1, requestId: crypto.randomUUID(), courseId: file.courseId, materialRevision: revision, language };
  const sources = [];
  const references = new Map();
  const batchSize = operation === 'course' ? 2 : 4;
  for (const { ref, text } of textPages.slice(cursor, cursor + batchSize)) {
    const id = `s${sources.length + 1}`;
    const excerpt = text.trim().slice(0, 400).toWellFormed().trim();
    if (ref.courseId !== file.courseId || (operation !== 'course' && ref.hash !== file.hash)) return null;
    sources.push({ id, courseId: file.courseId, versionHash: ref.hash, kind: 'other', label: null, excerpt });
    references.set(id, ref);
  }
  // Match the Worker's actual serialized budget, including escaped text and multibyte Unicode.
  if (study.history && !prepareOrganization({ ...binding, study, sources })) delete study.history;
  while (sources.length && !prepareOrganization({ ...binding, study, sources })) references.delete(sources.pop().id);
  const input = parseOrganizationRequest({ ...binding, study, issuedAt: Date.now(), sources,
    consent: { accepted: true, courseId: file.courseId, materialRevision: revision, sourceIds: sources.map(({ id }) => id) } });
  return input ? { input, references, next: cursor + sources.length, total: textPages.length } : null;
}

export function courseLessonPages(map) {
  return (map?.studyPath ?? []).flatMap(({ steps }) => {
    const passages = steps.flatMap(step => step.passages).filter(({ text }) => text.trim());
    const content = passages.find(({ text }) => text.length > 80) ?? passages[0];
    return content ? [content] : [];
  });
}

export async function requestLesson(draft, invite, options = {}) {
  const input = { ...draft.input, issuedAt: Date.now() };
  const response = await openOrganizationRequest(input, invite, options);
  if (response.status !== 'ready') return response;
  const decoded = parseLessonResult(response.value, input);
  if (!decoded) return { status: 'error', reason: 'invalid_response' };
  const addRef = ({ evidence, ...data }) => ({ ...data, quote: evidence.quote, ref: draft.references.get(evidence.sourceId) });
  return {
    status: 'ready', title: decoded.title, topics: decoded.topics.map(addRef), quiz: decoded.quiz.map(addRef),
    answer: decoded.evidence.length ? decoded.answer : '',
    sources: decoded.evidence.map(({ sourceId, quote }) => ({ quote, ref: draft.references.get(sourceId) })),
  };
}
