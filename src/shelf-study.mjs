import { entryKeyFor, nowStamp, sha256Hex, versionKeyFor } from './shelf-core.mjs';
import { readCommittedPages, sourceUnit } from './shelf-extract.mjs';
import { validateBackend } from './shelf-import.mjs';
import { refId } from './shelf-search.mjs';

const materialStores = ['courses', 'entries', 'extractions', 'pages'];
const attemptStores = [...materialStores, 'attempts'];
const encoder = new TextEncoder();
const pdfChapterLabel = /^(chapter|week)\s+\d+\b/i;

function headingFor({ ref, text, headingLevel }) {
  if (ref.kind === 'docx-paragraph') return headingLevel ? text.trim() : null;
  const [firstLine, nextLine] = text.trim().split('\n', 2);
  if (ref.kind === 'pptx-slide') {
    return firstLine.length <= 75 && /\p{L}/u.test(firstLine) && !/[.!?。！？]$/u.test(firstLine) ? firstLine : null;
  }
  const markdown = firstLine.match(/^#{1,6}\s+(.+?)(?:\s+#+)?$/u);
  if (markdown) return markdown[1];
  // PDF extraction supplies plain lines. A short lead line separated from
  // the body is the only layout cue available here.
  if (ref.kind === 'pdf-page' && nextLine !== undefined && firstLine.length <= 80
      && firstLine && !/[.!?。！？]$/u.test(firstLine)) return firstLine;
  return null;
}

export function studyLocation(ref) {
  const unit = sourceUnit(ref.kind);
  return `${unit[0].toUpperCase()}${unit.slice(1)} ${ref.number}`;
}

export async function buildStudyPath(backend, courseId) {
  return (await buildCourseMap(backend, courseId)).studyPath;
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
    if (ref.kind === 'pdf-page' || ref.kind === 'pptx-slide' || heading || !section) {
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

function conceptSnapshot({ ref, from, to }, passages) {
  const rows = [];
  for (let number = from; number <= to; number++) {
    if (passages.has(number)) rows.push([number, passages.get(number).text]);
  }
  // An unchanged range retains its progress when another concept is edited.
  // The active source hash is checked separately when writing answers.
  return JSON.stringify([ref.courseId, ref.fileName, ref.kind, ref.number, from, to, rows]);
}

async function chaptersFromPath(path, passagesByFile) {
  const chapters = [];
  for (const { fileName, steps } of path) {
    const passages = passagesByFile.get(fileName);
    let chapter;
    for (const step of steps) {
      const first = passages.get(step.from);
      const { kind } = first.ref;
      const isChapterHeading = (kind === 'docx-paragraph' && first.headingLevel === 1)
        || (kind === 'pdf-page' && pdfChapterLabel.test(headingFor(first) ?? ''))
        || (kind === 'text-line' && /^#\s+\S/u.test(first.text.trimStart()));
      if (!chapter || isChapterHeading) {
        chapter = { id: refId(first.ref), title: isChapterHeading ? step.title : fileName, concepts: [] };
        chapters.push(chapter);
      }
      const representatives = [passages.get(step.ref.number)];
      for (let number = step.ref.number + 1; number <= step.to && representatives.length < 3; number++) {
        const passage = passages.get(number);
        if (passage?.text.trim()) representatives.push(passage);
      }
      step.revision = await sha256Hex(encoder.encode(conceptSnapshot(step, passages)));
      step.passages = representatives;
      chapter.concepts.push({
        ...step,
        id: refId(step.ref),
        title: step.title === fileName ? studyLocation(step.ref) : step.title,
      });
    }
  }
  return chapters;
}

export async function buildCourseMap(backend, courseId, previous = null) {
  validateBackend(backend);
  if (typeof courseId !== 'string' || !courseId.trim()) throw new TypeError('A course ID is required.');
  const { files, docs, passagesByFile } = await studyTransaction(backend, [...materialStores, 'versions'], async (txn) => {
    if (!await txn.get('courses', courseId)) throw new Error(`unknown course: ${courseId}`);
    const entries = (await txn.getAll('entries')).filter((entry) => entry?.courseId === courseId
      && typeof entry.fileName === 'string' && /^[a-f0-9]{64}$/.test(entry.activeHash));
    const files = [];
    const docs = [];
    const passagesByFile = new Map();
    for (const { fileName, activeHash: hash } of entries.sort(compareFiles)) {
      const version = await txn.get('versions', versionKeyFor(courseId, fileName, hash));
      const { record, pages } = await readCommittedPages(txn, courseId, fileName, hash);
      const complete = record?.status === 'complete' && record.pageCount === pages.length;
      const hasText = pages.some(({ text }) => text.trim());
      const headings = new Set();
      for (const page of pages) {
        const heading = headingFor(page);
        if (heading && heading !== fileName) headings.add(heading);
      }
      files.push({ courseId, fileName, hash, headings: [...headings], createdAt: version?.createdAt ?? null,
        committed: pages.length, total: record?.pageCount ?? null,
        status: !record ? 'unindexed' : !complete ? 'partial' : hasText ? 'indexed' : 'empty' });
      const passages = pages.map(({ ref, text, headingLevel }) => ({ id: refId(ref), ref, text,
        ...(headingLevel && { headingLevel }) }));
      for (const passage of passages) docs.push(passage);
      passagesByFile.set(fileName, new Map(passages.map((passage) => [passage.ref.number, passage])));
    }
    return { files, docs, passagesByFile };
  });
  const materialRevision = await sha256Hex(encoder.encode(JSON.stringify(
    [courseId, docs.map(({ id, text, headingLevel }) => headingLevel ? [id, text, headingLevel] : [id, text])],
  )));
  const coverage = { total: files.length, indexed: 0, partial: 0, empty: 0, unindexed: 0 };
  for (const { status } of files) coverage[status]++;

  if (previous?.courseId === courseId && previous.materialRevision === materialRevision) {
    return { ...previous, files, coverage };
  }
  const studyPath = studyPathFromDocs(docs);
  const chapters = await chaptersFromPath(studyPath, passagesByFile);
  return { courseId, files, chapters, coverage, materialRevision, studyPath };
}

async function studyTransaction(backend, stores, run) {
  const txn = backend.transaction(stores);
  try {
    const result = await run(txn);
    await txn.done;
    return result;
  } catch (error) {
    await txn.abort?.();
    await txn.done.catch(() => {});
    throw error;
  }
}

async function activeConcept(txn, courseId, ref) {
  if (!await txn.get('courses', courseId)) throw new Error('This course is unavailable.');
  const entry = await txn.get('entries', entryKeyFor(courseId, ref.fileName));
  if (entry?.courseId !== courseId || entry.fileName !== ref.fileName || entry.activeHash !== ref.hash) {
    throw new Error('This practice is out of date. Open the active concept and try again.');
  }
  const { pages } = await readCommittedPages(txn, courseId, ref.fileName, ref.hash);
  const passages = new Map(pages.map((page) => [page.number, page]));
  const source = passages.get(ref.number);
  const step = studyPathFromDocs(pages)[0]?.steps.find(({ from, to }) => ref.number >= from && ref.number <= to);
  if (!step || !source?.text.trim() || source.ref.kind !== ref.kind) {
    throw new Error('The original passage is unavailable for this practice.');
  }
  return { ref: source.ref, snapshot: conceptSnapshot(step, passages) };
}

function verifySnapshot(current, prepared) {
  if (current.snapshot !== prepared.snapshot) {
    throw new Error('This practice is out of date. Open the active concept and try again.');
  }
}

export async function appendAttempt(backend, courseId, { id, ref, prompt, answer, revision }) {
  validateBackend(backend);
  if (typeof courseId !== 'string' || !courseId.trim() || ref?.courseId !== courseId) {
    throw new Error('The study reference must belong to this course.');
  }
  if (typeof id !== 'string' || !id.trim() || typeof prompt !== 'string' || !prompt.trim()) {
    throw new TypeError('An attempt ID and exercise prompt are required.');
  }
  if (typeof answer !== 'string' || !answer.trim()) throw new TypeError('Enter an answer before saving.');
  const prepared = await studyTransaction(backend, materialStores, (txn) => activeConcept(txn, courseId, ref));
  const currentRevision = await sha256Hex(encoder.encode(prepared.snapshot));
  if (revision !== undefined && revision !== currentRevision) {
    throw new Error('This practice is out of date. Open the active concept and try again.');
  }
  const key = JSON.stringify([courseId, id]);
  return studyTransaction(backend, attemptStores, async (txn) => {
    const current = await activeConcept(txn, courseId, ref);
    verifySnapshot(current, prepared);
    if (await txn.get('attempts', key) !== undefined) throw new Error('This attempt was already saved.');
    const record = { id, courseId, ref: current.ref, revision: currentRevision, prompt, answer,
      createdAt: nowStamp(), confirmedAt: null };
    await txn.put('attempts', key, record);
    return record;
  });
}

export async function confirmAttempt(backend, courseId, id) {
  validateBackend(backend);
  if (typeof id !== 'string' || !id.trim()) throw new TypeError('An attempt ID is required.');
  const key = JSON.stringify([courseId, id]);
  const readAttempt = async (txn) => {
    const record = await txn.get('attempts', key);
    if (record?.id !== id || record.courseId !== courseId || record.ref?.courseId !== courseId || !record.revision) {
      throw new Error('This answer is unavailable for current practice.');
    }
    return record;
  };
  const { attempt, prepared } = await studyTransaction(backend, attemptStores, async (txn) => {
    const attempt = await readAttempt(txn);
    return { attempt, prepared: await activeConcept(txn, courseId, attempt.ref) };
  });
  if (attempt.revision !== await sha256Hex(encoder.encode(prepared.snapshot))) {
    throw new Error('This practice is out of date. Open the active concept and try again.');
  }
  return studyTransaction(backend, attemptStores, async (txn) => {
    const record = await readAttempt(txn);
    if (record.revision !== attempt.revision || refId(record.ref) !== refId(attempt.ref)) {
      throw new Error('This answer is unavailable for current practice.');
    }
    verifySnapshot(await activeConcept(txn, courseId, record.ref), prepared);
    if (record.confirmedAt) return record;
    const confirmed = { ...record, confirmedAt: nowStamp() };
    await txn.put('attempts', key, confirmed);
    return confirmed;
  });
}

export async function listAttempts(backend, courseId, { revision } = {}) {
  validateBackend(backend);
  const records = await studyTransaction(backend, ['attempts'], (txn) => txn.getAll('attempts'));
  return records.filter((record) => record?.courseId === courseId && record.ref?.courseId === courseId
    && (revision === undefined || record.revision === revision))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
}

export function studyProgress(map, attempts) {
  const concepts = map.chapters.flatMap(({ concepts }) => concepts);
  const confirmed = new Set(attempts.filter(({ courseId, confirmedAt }) => courseId === map.courseId && confirmedAt)
    .map(({ revision }) => revision));
  const remaining = concepts.filter(({ revision }) => !confirmed.has(revision));
  const available = concepts.length;
  const studied = available - remaining.length;
  return { studied, available, percent: available ? Math.floor(studied * 100 / available) : 0,
    remaining, next: remaining[0] ?? null };
}
