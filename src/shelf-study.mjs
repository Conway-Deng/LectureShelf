import { nowStamp, sha256Hex } from './shelf-core.mjs';
import { resolveSourceRef } from './shelf-extract.mjs';
import { validateBackend } from './shelf-import.mjs';
import { loadCommittedPages, refId, selectTargets } from './shelf-search.mjs';

function headingFor({ ref, text }) {
  const [firstLine, nextLine] = text.trim().split('\n', 2);
  const markdown = firstLine.match(/^#{1,6}\s+(.+?)(?:\s+#+)?$/u);
  if (markdown) return markdown[1];
  // PDF extraction supplies plain lines. A short lead line separated from
  // the body is the only layout cue available here.
  if (ref.kind === 'pdf-page' && nextLine !== undefined && firstLine.length <= 80
      && firstLine && !/[.!?。！？]$/u.test(firstLine)) return firstLine;
  return null;
}

export function studyLocation(ref) {
  return `${ref.kind === 'pdf-page' ? 'Page' : 'Line'} ${ref.number}`;
}

export async function buildStudyPath(backend, courseId) {
  const { targets } = await selectTargets(backend, courseId);
  return studyPathFromDocs(await loadCommittedPages(backend, courseId, targets));
}

function studyPathFromDocs(docs) {
  const files = new Map();
  let section;
  for (const doc of docs) {
    if (!doc.text.trim()) continue;
    const { ref } = doc;
    if (!files.has(ref.fileName)) {
      files.set(ref.fileName, { fileName: ref.fileName, steps: [] });
      section = null;
    }
    const { steps } = files.get(ref.fileName);
    const heading = headingFor(doc);
    if (ref.kind === 'pdf-page' || heading || !section) {
      section = { title: heading, ref, from: ref.number, to: ref.number };
      steps.push(section);
    } else {
      // Anchor a titled text section to its first body line if it has one.
      if (section.ref.number === section.from && section.title) section.ref = ref;
      section.to = ref.number;
    }
  }
  return [...files.values()].map(({ fileName, steps }) => ({
    fileName,
    steps: steps.map((step) => ({
      ...step,
      title: step.title ?? fileName,
      prompt: `Read ${studyLocation(step.ref).toLowerCase()}. Explain its main idea in your own words and identify one detail from the source that supports your explanation.`,
    })),
  }));
}

const fileOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const orderLabel = /\b(week|chapter|wk|ch)[\s._-]*(\d+)\b/i;

function numberedFile(fileName) {
  const match = fileName.replaceAll('_', ' ').match(orderLabel);
  if (!match) return [2, 0];
  return [/^w/i.test(match[1]) ? 0 : 1, Number(match[2])];
}

function compareFiles(a, b) {
  const [groupA, numberA] = numberedFile(a.fileName);
  const [groupB, numberB] = numberedFile(b.fileName);
  return groupA - groupB || numberA - numberB || fileOrder.compare(a.fileName, b.fileName)
    || (a.fileName < b.fileName ? -1 : Number(a.fileName > b.fileName));
}

function chaptersFromPath(path, docs) {
  const passagesByFile = new Map();
  for (const doc of docs) {
    const fileName = doc.ref.fileName;
    if (!passagesByFile.has(fileName)) passagesByFile.set(fileName, new Map());
    passagesByFile.get(fileName).set(doc.ref.number, doc);
  }

  const chapters = [];
  for (const { fileName, steps } of path) {
    const passages = passagesByFile.get(fileName);
    let chapter;
    for (const step of steps) {
      const first = passages.get(step.from);
      const isChapterHeading = step.ref.kind === 'pdf-page'
        ? /^(chapter|week)\s+\d+\b/i.test(headingFor(first) ?? '')
        : /^#\s+\S/u.test(first.text.trimStart());
      if (!chapter || isChapterHeading) {
        chapter = { id: refId(first.ref), title: isChapterHeading ? step.title : fileName, concepts: [] };
        chapters.push(chapter);
      }
      const representatives = [passages.get(step.ref.number)];
      for (let number = step.ref.number + 1; number <= step.to && representatives.length < 3; number++) {
        if (passages.has(number)) representatives.push(passages.get(number));
      }
      chapter.concepts.push({
        ...step,
        id: refId(step.ref),
        title: step.title === fileName ? studyLocation(step.ref) : step.title,
        passages: representatives,
      });
    }
  }
  return chapters;
}

export async function buildCourseMap(backend, courseId, previous = null) {
  const { targets } = await selectTargets(backend, courseId);
  const { docs, coverage: files } = await loadCommittedPages(backend, courseId, targets.sort(compareFiles), { withCoverage: true });
  const passages = docs.filter(({ text }) => text.trim());
  const materialRevision = await sha256Hex(new TextEncoder().encode(JSON.stringify(
    [courseId, passages.map(({ id, text }) => [id, text])],
  )));
  const coverage = { total: files.length, indexed: 0, partial: 0, empty: 0, unindexed: 0 };
  for (const { status } of files) coverage[status]++;

  if (previous?.courseId === courseId && previous.materialRevision === materialRevision) {
    return { ...previous, files, coverage };
  }
  const studyPath = studyPathFromDocs(passages);
  return { courseId, files, chapters: chaptersFromPath(studyPath, passages), coverage, materialRevision, studyPath };
}

export async function appendAttempt(backend, courseId, { id, ref, prompt, answer }) {
  validateBackend(backend);
  if (typeof courseId !== 'string' || !courseId.trim() || ref?.courseId !== courseId) {
    throw new Error('The study reference must belong to this course.');
  }
  if (typeof id !== 'string' || !id.trim() || typeof prompt !== 'string' || !prompt.trim()) {
    throw new TypeError('An attempt ID and exercise prompt are required.');
  }
  if (typeof answer !== 'string' || !answer.trim()) throw new TypeError('Enter an answer before saving.');
  const source = await resolveSourceRef(backend, ref);
  if (!source || !source.text.trim()) throw new Error('The original passage is unavailable.');

  const key = JSON.stringify([courseId, id]);
  const record = { id, courseId, ref: source.ref, prompt, answer, createdAt: nowStamp() };
  const txn = backend.transaction(['courses', 'attempts']);
  try {
    const course = await txn.get('courses', courseId);
    const existing = await txn.get('attempts', key);
    if (!course || existing !== undefined) {
      await txn.done;
      throw new Error(course ? 'This attempt was already saved.' : 'This course is unavailable.');
    }
    await txn.put('attempts', key, record);
    await txn.done;
    return record;
  } catch (error) {
    await txn.abort?.();
    await txn.done.catch(() => {});
    throw error;
  }
}

export async function listAttempts(backend, courseId) {
  validateBackend(backend);
  const txn = backend.transaction(['attempts']);
  const records = await txn.getAll('attempts');
  await txn.done;
  return records.filter((record) => record?.courseId === courseId && record.ref?.courseId === courseId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}
