// Lecture Shelf browser app (T1).
// Static entry with local IndexedDB import: original bytes, immutable
// versions, dedupe by (course, hash), candidate confirmation.
// Candidates are always scoped to the currently displayed course: they
// are derived from persisted records and reloaded on every course
// switch, and a confirmation only ever touches the candidate's own
// course.

import { createIndexedDBBackend } from './shelf-indexeddb.mjs';
import {
  applyCandidate,
  getActiveBytes,
  getVersionBytes,
  importFiles,
  listCourses,
  listCourseEntries,
  listPendingCandidates,
  listVersions,
  MAX_BATCH,
  removeMaterial,
  suggestCourseName,
} from './shelf-import.mjs';
import {
  extractDocument,
  kindForFileName,
  listExtractedPages,
  resolveSourceRef,
} from './shelf-extract.mjs';
import {
  createSearchRequests,
  enhancedSearch,
  search as literalSearch,
} from './shelf-search.mjs';
import { appendAttempt, buildStudyPath, listAttempts } from './shelf-study.mjs';
import { setupTutor } from './shelf-tutor-ui.mjs';
import { TUTOR_LANGUAGES } from './shelf-tutor-contract.mjs';
import { workspaceText } from './shelf-workspace-language.mjs';

const $ = (id) => document.getElementById(id);
const els = {
  app: $('app'),
  appError: $('app-error'),
  buildId: $('build-id'),
  courseSelect: $('course-select'),
  importDestination: $('import-destination'),
  importCourse: $('import-course'),
  importName: $('import-name'),
  importNameLabel: $('import-name-label'),
  fileInput: $('file-input'),
  folderInput: $('folder-input'),
  importDrop: $('import-drop'),
  pendingFiles: $('pending-files'),
  importConfirm: $('import-confirm'),
  importCancel: $('import-cancel'),
  importRetry: $('import-retry'),
  importStatus: $('import-status'),
  candidates: $('candidates'),
  candidateList: $('candidate-list'),
  library: $('library'),
  entryList: $('entry-list'),
  searchSection: $('search'),
  searchForm: $('search-form'),
  searchQuery: $('search-query'),
  searchMode: $('search-mode'),
  searchVersion: $('search-version'),
  searchResults: $('search-results'),
  searchStatus: $('search-status'),
  study: $('study'),
  studyStatus: $('study-status'),
  studyOutline: $('study-outline'),
  studyHistoryStatus: $('study-history-status'),
  studyHistory: $('study-history'),
  chapterNav: $('chapter-nav'),
  localChapters: $('local-chapters'),
  mockChapters: $('mock-chapters'),
  mockChaptersGroup: $('mock-chapters-group'),
  concept: $('concept'),
  conceptEmpty: $('concept-empty'),
  conceptContent: $('concept-content'),
  conceptAsk: $('concept-ask'),
  indexCoverage: $('index-coverage'),
  language: $('workspace-language'),
  studyEmpty: $('study-empty'),
};
const views = Object.fromEntries(['import', 'study', 'progress'].map((view) => [view, {
  button: $(`nav-${view}`), panel: $(`${view}-view`),
}]));
const NEW_COURSE = 'new';

const state = {
  backend: null,
  courses: [],
  courseId: null,
  libraryRequest: 0,
  pending: [],
  importAbort: null,
  language: 'en',
  selectedConcept: null,
  conceptRequest: 0,
  // The UI queues active versions by material, and extraction serializes writes.
  extractAbort: null,
  extractKey: null,
  extractionQueue: new Map(),
  removing: new Set(),
  manualView: false,
  studyReady: false,
  // fileName -> activeHash snapshot per rendered course row. Kept in
  // sync on every refreshLibrary so operations are pinned to the exact
  // immutable version shown when the row rendered.
  extractionRows: new Map(),
  searchCourse: null,
  searchRequests: createSearchRequests(),
  studyPlanRequest: 0,
  studyHistoryRequest: 0,
  // In-progress study answers, keyed by the immutable source identity
  // (course, file name, version hash, reference kind, page/line number).
  // studyForms tracks the rendered controls so drafts can be read
  // before any DOM replacement.
  studyDrafts: new Map(),
  studyForms: new Map(),
  studySaving: new Set(),
};

const t = (copy) => workspaceText(copy, state.language);
const staticCopy = [...(document.querySelectorAll?.('[data-copy]') ?? [])]
  .map((node) => [node, node.textContent.trim()]);

function locationText(ref) {
  return `${t(ref.kind === 'pdf-page' ? 'Page' : 'Line')} ${ref.number}`;
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function showError(message) {
  els.appError.textContent = message;
  els.appError.hidden = false;
}

function clearError() {
  els.appError.textContent = '';
  els.appError.hidden = true;
}

function showView(view) {
  els.app.dataset.view = view;
  for (const [name, { button, panel }] of Object.entries(views)) {
    panel.hidden = name !== view;
    if (name === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

function courseLabel(course) {
  return state.courses.some(({ id, name }) => id !== course.id && name === course.name)
    ? `${course.name} · ${course.id.slice(2, 10)}` : course.name;
}

function appendOption(select, value, label) {
  const option = document.createElement('option');
  option.value = value;
  option.textContent = label;
  select.append(option);
}

function renderImportCourses(selected = els.importCourse.value) {
  els.importCourse.replaceChildren();
  if (state.courses.length) appendOption(els.importCourse, '', t('Choose a destination'));
  for (const course of state.courses) appendOption(els.importCourse, course.id, courseLabel(course));
  appendOption(els.importCourse, NEW_COURSE, t('Create a new course'));
  els.importCourse.value = selected === NEW_COURSE || state.courses.some(({ id }) => id === selected)
    ? selected : state.courses.length ? '' : NEW_COURSE;
}

async function refreshCourses() {
  state.courses = await listCourses(state.backend);
  const prev = state.courseId;
  els.courseSelect.replaceChildren();
  if (state.courses.length === 0) {
    appendOption(els.courseSelect, '', t('Import materials to create a course'));
    els.courseSelect.disabled = true;
    state.courseId = null;
  } else {
    els.courseSelect.disabled = false;
    for (const course of state.courses) {
      appendOption(els.courseSelect, course.id, courseLabel(course));
    }
    const kept = state.courses.find((c) => c.id === prev);
    state.courseId = kept ? kept.id : state.courses[0].id;
    els.courseSelect.value = state.courseId;
  }
}

async function refreshLibrary() {
  const courseId = state.courseId;
  const request = ++state.libraryRequest;
  invalidateSearch();
  els.searchSection.hidden = true;
  state.extractionRows.clear();
  els.studyEmpty.hidden = Boolean(courseId);
  state.studyReady = false;
  els.entryList.replaceChildren();
  els.library.hidden = true;
  els.indexCoverage.textContent = '';
  resetConcept(courseId);
  resetStudy(courseId);
  resetTutor(courseId);
  if (!courseId) return;
  const entries = await listCourseEntries(state.backend, courseId);
  if (request !== state.libraryRequest || courseId !== state.courseId) return;
  renderSearchScope(courseId, entries);
  for (const entry of entries) {
    if (request !== state.libraryRequest || courseId !== state.courseId) return;
    const li = document.createElement('li');
    li.className = 'entry';
    li.dataset.courseId = entry.courseId;
    li.dataset.fileName = entry.fileName;
    li.innerHTML = `
      <div class="entry-head">
        <span class="entry-name" title="${esc(entry.fileName)}">${esc(entry.fileName)}</span>
        <button type="button" class="download secondary" data-file="${esc(entry.fileName)}">${t('Get active original')}</button>
        <button type="button" class="versions-toggle secondary" data-file="${esc(entry.fileName)}" aria-expanded="false">${t('Versions')} (${entry.versions.length})</button>
        <button type="button" class="remove-material secondary" aria-label="${esc(t('Remove {material}').replace('{material}', () => entry.fileName))}">${t('Remove')}</button>
      </div>
      <div class="extract-actions">
        <button type="button" class="extract-start primary" data-file="${esc(entry.fileName)}">${esc(t('Extract & index'))}</button>
        <button type="button" class="extract-cancel secondary" data-file="${esc(entry.fileName)}" hidden>${t('Cancel extraction')}</button>
      </div>
      <p class="extract-status" role="status" hidden></p>
      <ul class="page-list" hidden aria-label="Extracted page and line references"></ul>
      <ul class="version-list" hidden></ul>`;
    els.entryList.append(li);
    state.extractionRows.set(entry.fileName, { entry, li, indexed: false });
    li.querySelector('.download').addEventListener('click', () => downloadOriginal(entry, null,
      () => isCurrentExtractionRow(entry, li)));
    li.querySelector('.remove-material').addEventListener('click', () => onRemoveMaterial(entry, li));
    const toggle = li.querySelector('.versions-toggle');
    toggle.addEventListener('click', () => toggleVersions(li, entry, toggle));
    li.querySelector('.extract-start').addEventListener('click', () => onStartExtraction(entry, li));
    li.querySelector('.extract-cancel').addEventListener('click', () => onCancelExtraction(entry, li));
    await refreshExtractionList(entry, li);
  }
  if (request !== state.libraryRequest || courseId !== state.courseId) return;
  els.library.hidden = entries.length === 0;
  renderIndexCoverage();
  await refreshStudyPlan(courseId);
  if (request === state.libraryRequest && courseId === state.courseId) await refreshStudyHistory(courseId);
}

function invalidateSearch(message = '') {
  state.searchRequests.invalidate();
  els.searchResults.replaceChildren();
  els.searchResults.hidden = true;
  els.searchStatus.textContent = message;
}

function renderSearchScope(courseId, entries) {
  const sameCourse = state.searchCourse === courseId;
  const selected = sameCourse ? els.searchVersion.value : '';
  if (!sameCourse) els.searchQuery.value = '';
  state.searchCourse = courseId;
  els.searchVersion.replaceChildren();
  const active = document.createElement('option');
  active.value = '';
  active.textContent = t('All active versions');
  els.searchVersion.append(active);
  let selectedExists = false;
  for (const entry of entries) {
    for (const hash of uniqueVersionHashes(entry)) {
      const opt = document.createElement('option');
      opt.value = JSON.stringify({ fileName: entry.fileName, hash });
      opt.textContent = `${entry.fileName} · ${hash.slice(0, 12)} · ${t(hash === entry.activeHash ? 'active' : 'kept')}`;
      if (opt.value === selected) selectedExists = true;
      els.searchVersion.append(opt);
    }
  }
  els.searchVersion.value = selectedExists ? selected : '';
  els.searchSection.hidden = entries.length === 0;
}

function appendReferenceActions(item, ref, anchor, isCurrent) {
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'secondary';
  open.textContent = t('Open source');
  open.addEventListener('click', () => onOpenReference(ref, anchor, isCurrent));
  const original = document.createElement('button');
  original.type = 'button';
  original.className = 'secondary';
  original.textContent = t('Download original');
  original.addEventListener('click', () => downloadOriginal(ref, ref.hash, isCurrent));
  item.append(open, original);
}

function resetConcept(courseId) {
  state.conceptRequest++;
  state.selectedConcept = null;
  els.chapterNav.hidden = !courseId;
  els.localChapters.replaceChildren();
  els.concept.hidden = !courseId;
  els.conceptContent.replaceChildren();
  els.conceptEmpty.hidden = false;
  els.conceptAsk.hidden = true;
}

function chapterButton(title, ref, isCurrent) {
  const button = studyText('button', title);
  button.type = 'button';
  button.className = 'secondary';
  button.addEventListener('click', async () => {
    if (!isCurrent() || ref.courseId !== state.courseId) return;
    const ticket = ++state.conceptRequest;
    const active = () => ticket === state.conceptRequest && ref.courseId === state.courseId && isCurrent();
    state.selectedConcept = null;
    changeTutorContext();
    els.conceptContent.replaceChildren();
    els.conceptAsk.hidden = true;
    els.conceptEmpty.hidden = false;
    try {
      const resolved = await resolveSourceRef(state.backend, ref);
      if (!active() || !resolved) return;
      state.selectedConcept = ref;
      els.conceptEmpty.hidden = true;
      const excerpt = studyText('blockquote', resolved.text);
      const heading = studyText('h3', title);
      const source = studyText('p', `${ref.fileName} · ${locationText(ref)}`);
      heading.tabIndex = -1;
      els.conceptContent.append(heading, excerpt, source);
      appendReferenceActions(els.conceptContent, ref, source, () => ref.courseId === state.courseId && ticket === state.conceptRequest);
      els.conceptAsk.hidden = $('tutor-preview-form').hidden;
      heading.focus?.();
    } catch (error) {
      if (active()) showError(error.message);
    }
  });
  return button;
}

function renderMockChapters(outline, snapshot) {
  els.mockChapters.replaceChildren();
  els.mockChaptersGroup.hidden = !outline?.length;
  for (const chapter of outline ?? []) {
    const ref = snapshot.refs.get(chapter.citations[0].sourceId);
    const active = () => snapshot.courseId === state.courseId;
    const item = document.createElement('li');
    const concepts = document.createElement('ul');
    for (const concept of chapter.concepts) {
      if (concept === chapter.title) continue;
      const conceptSource = chapter.citations.find(({ quote }) => quote.includes(concept));
      const conceptItem = document.createElement('li');
      conceptItem.append(chapterButton(concept, snapshot.refs.get(conceptSource.sourceId), active));
      concepts.append(conceptItem);
    }
    const titleSource = chapter.citations.find(({ quote }) => quote.includes(chapter.title));
    item.append(chapterButton(chapter.title, snapshot.refs.get(titleSource?.sourceId) ?? ref, active), concepts);
    els.mockChapters.append(item);
  }
}

function renderIndexCoverage() {
  const rows = [...state.extractionRows.values()];
  const indexed = rows.filter((row) => row.indexed).length;
  els.indexCoverage.textContent = `${t(indexed === rows.length ? 'Index complete' : 'Index incomplete')} · ${indexed}/${rows.length} ${t('indexed files')}`;
}

function renderSearchResults(rows, isCurrent) {
  for (const { ref, snippet } of rows) {
    const item = document.createElement('li');
    const title = document.createElement('p');
    title.textContent = `${ref.fileName} · ${locationText(ref)} · ${ref.hash.slice(0, 12)}`;
    const preview = document.createElement('p');
    preview.textContent = snippet;
    item.append(title, preview);
    appendReferenceActions(item, ref, preview, isCurrent);
    els.searchResults.append(item);
  }
  els.searchResults.hidden = rows.length === 0;
  els.searchStatus.textContent = rows.length === 0
    ? t('No matches in committed text. Extract course materials to add searchable text.')
    : `${rows.length} ${t(rows.length === 1 ? 'match' : 'matches')}`;
}

async function onSearchSubmit(event) {
  event.preventDefault();
  const { courseId } = state;
  const query = els.searchQuery.value;
  if (!courseId || !query.trim()) return;
  invalidateSearch(t('Searching committed text…'));
  const isCurrent = state.searchRequests.start();
  const duringExtraction = state.extractKey?.courseId === courseId;
  const search = els.searchMode.value === 'literal' || duringExtraction ? literalSearch : enhancedSearch;
  try {
    const version = els.searchVersion.value;
    const route = version ? { pinned: [JSON.parse(version)] } : 'active';
    const rows = await search(state.backend, courseId, query, { route });
    if (isCurrent()) {
      renderSearchResults(rows, isCurrent);
      if (duringExtraction && els.searchMode.value !== 'literal') {
        els.searchStatus.textContent += ` ${t('Using literal search while extraction runs.')}`;
      }
    }
  } catch (error) {
    if (isCurrent()) els.searchStatus.textContent = `Search failed: ${error.message}`;
  }
}

function resetStudy(courseId) {
  state.studyPlanRequest++;
  state.studyHistoryRequest++;
  // A same-course library refresh (import, version switch) must keep the
  // open drafts: read them out of the live textareas before this redraw
  // removes those elements. A course change intentionally discards them.
  if (courseId && courseId === state.courseId) collectStudyDrafts();
  else {
    state.studyDrafts.clear();
    state.studyForms.clear();
  }
  els.study.hidden = !courseId;
  els.studyOutline.replaceChildren();
  els.studyHistory.replaceChildren();
  els.studyStatus.textContent = courseId ? t('Loading study plan…') : '';
  els.studyHistoryStatus.textContent = courseId ? '' : t('Saved answers will appear here.');
}

// Draft identity: course, file name, version hash, reference kind and
// page/line number. Titles and section bounds may change between redraws,
// but this key pins the exercise to the exact immutable source it cites.
function studyDraftKey(ref, courseId = state.courseId) {
  return JSON.stringify([courseId, ref.fileName, ref.hash, ref.kind, ref.number]);
}

// Read every open draft from the live textareas before the outline is
// replaced. An emptied answer drops its key so it stays cleared.
function collectStudyDrafts() {
  for (const [key, { answer }] of state.studyForms) {
    if (typeof answer?.value === 'string' && answer.value.trim()) {
      state.studyDrafts.set(key, answer.value);
    } else {
      state.studyDrafts.delete(key);
    }
  }
  state.studyForms.clear();
}

function studyText(tag, content) {
  const element = document.createElement(tag);
  element.textContent = content;
  return element;
}

function renderStudyStep({ title, ref, from, to, prompt }, isCurrent) {
  const item = document.createElement('li');
  const source = from === to ? locationText(ref)
    : `${t('Lines')} ${from}–${to} · ${t('exercise on line')} ${ref.number}`;
  const location = studyText('p', `${title} · ${source}`);
  item.append(location);
  appendReferenceActions(item, ref, location, isCurrent);

  const form = document.createElement('form');
  const label = document.createElement('label');
  const answer = document.createElement('textarea');
  const draftKey = studyDraftKey(ref);
  answer.required = true;
  answer.rows = 3;
  answer.value = state.studyDrafts.get(draftKey) ?? '';
  const question = state.language === 'en' ? prompt
    : t('Read {source}. Explain its main idea in your own words and identify one detail from the source that supports your explanation.')
      .replace('{source}', locationText(ref));
  label.append(studyText('span', question), answer);
  const save = studyText('button', t('Save answer'));
  save.type = 'submit';
  save.className = 'primary';
  const feedback = document.createElement('p');
  feedback.className = 'study-answer-feedback';
  feedback.setAttribute('role', 'status');
  const controls = { answer, save, feedback };
  state.studyForms.set(draftKey, controls);
  if (state.studySaving.has(draftKey)) {
    answer.disabled = save.disabled = true;
    feedback.textContent = t('Saving answer…');
  }
  form.append(label, save, feedback);
  item.append(form);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!isCurrent() || state.studyForms.get(draftKey) !== controls || state.studySaving.has(draftKey) || save.disabled) return;
    const submitted = answer.value;
    state.studySaving.add(draftKey);
    save.disabled = answer.disabled = true;
    feedback.textContent = t('Saving answer…');
    let saved;
    try {
      saved = await appendAttempt(state.backend, ref.courseId, {
        id: globalThis.crypto.randomUUID(), ref, prompt: question, answer: submitted,
      });
      state.studyDrafts.delete(draftKey);
      const current = state.studyForms.get(draftKey);
      if (current) {
        current.answer.value = '';
        const instruction = t('Compare your explanation with the cited passage and check that your detail appears there. Self-check · ungraded');
        current.feedback.textContent = `${t('Answer saved.')} ${instruction}\n\n${saved.ref.text}`;
      }
    } catch (error) {
      const current = state.studyForms.get(draftKey);
      if (ref.courseId === state.courseId) state.studyDrafts.set(draftKey, submitted);
      if (current) {
        current.answer.value = submitted;
        current.feedback.textContent = 'Could not save answer. ' + error.message;
      }
    } finally {
      state.studySaving.delete(draftKey);
      const current = state.studyForms.get(draftKey);
      if (current) current.save.disabled = current.answer.disabled = false;
    }
    if (saved && ref.courseId === state.courseId && !els.app.hidden) await refreshStudyHistory(ref.courseId);
  });
  return item;
}

async function refreshStudyPlan(courseId) {
  const request = ++state.studyPlanRequest;
  const isCurrent = () => request === state.studyPlanRequest && courseId === state.courseId;
  try {
    const outline = await buildStudyPath(state.backend, courseId);
    if (!isCurrent()) return;
    state.studyReady = outline.length > 0;
    // Read the current drafts before any input box is replaced; each
    // rendered step below restores its own draft (renderStudyStep).
    collectStudyDrafts();
    els.studyOutline.replaceChildren();
    els.localChapters.replaceChildren();
    for (const { fileName, steps } of outline) {
      const file = document.createElement('li');
      const plan = document.createElement('ol');
      plan.className = 'study-steps';
      const chapters = document.createElement('li');
      const links = document.createElement('ul');
      chapters.append(studyText('strong', fileName), links);
      for (const step of steps) {
        plan.append(renderStudyStep(step, isCurrent));
        const item = document.createElement('li');
        item.append(chapterButton(step.title === fileName ? locationText(step.ref) : step.title, step.ref, isCurrent));
        links.append(item);
      }
      els.localChapters.append(chapters);
      file.append(studyText('h3', fileName), plan);
      els.studyOutline.append(file);
    }
    els.studyStatus.textContent = outline.length
      ? t('Work through the sections in order and compare each explanation with its source.')
      : t('Extract a course material to create a study plan.');
  } catch (error) {
    if (isCurrent()) {
      // Read the drafts out of the replaced textareas before the outline
      // is cleared, so a later successful reload can restore them.
      collectStudyDrafts();
      els.studyOutline.replaceChildren();
      els.localChapters.replaceChildren();
      els.studyStatus.textContent = `Could not load study plan. ${error.message}`;
    }
  }
}

async function refreshStudyHistory(courseId) {
  const request = ++state.studyHistoryRequest;
  const isCurrent = () => request === state.studyHistoryRequest && courseId === state.courseId;
  try {
    const history = await listAttempts(state.backend, courseId);
    if (!isCurrent()) return;
    els.studyHistory.replaceChildren();
    const references = new Map();
    for (const { ref, prompt, answer, createdAt } of history) {
      const key = JSON.stringify([ref.fileName, ref.hash]);
      if (!references.has(key)) {
        const { pages } = await listExtractedPages(state.backend, courseId, ref.fileName, ref.hash);
        if (!isCurrent()) return;
        references.set(key, new Set(pages.map(({ ref }) => `${ref.kind}:${ref.number}`)));
      }
      const available = references.get(key).has(`${ref.kind}:${ref.number}`);
      const item = document.createElement('li');
      const location = studyText('p', `${ref.fileName} · ${locationText(ref)} · ${ref.hash.slice(0, 12)}`);
      const time = studyText('time', new Date(createdAt).toLocaleString(state.language));
      time.dateTime = createdAt;
      const response = studyText('p', answer);
      response.className = 'study-answer';
      item.append(location, time, studyText('p', prompt), response);
      if (available) appendReferenceActions(item, ref, location, isCurrent);
      else item.append(studyText('p', t('Source unavailable in this course')));
      els.studyHistory.append(item);
    }
    els.studyHistoryStatus.textContent = history.length ? '' : t('Saved answers will appear here.');
  } catch (error) {
    if (isCurrent()) els.studyHistoryStatus.textContent = `Could not load answer history. ${error.message}`;
  }
}

// ---- T2 extraction UI ----
//
// Every operation is pinned to the exact immutable triple
// (courseId, fileName, hash) captured when the row was rendered. Only
// committed checkpoints from listExtractedPages() are ever shown: an
// in-flight or cancelled run renders nothing until its pages have
// actually committed. All reference text is written with textContent.

// All immutable version hashes of an entry, de-duplicated, with the
// active hash first. Used to keep superseded versions citable.
function uniqueVersionHashes(entry) {
  const hashes = [];
  const seen = new Set();
  const push = (hash) => {
    if (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) && !seen.has(hash)) {
      seen.add(hash);
      hashes.push(hash);
    }
  };
  push(entry?.activeHash);
  if (Array.isArray(entry?.versions)) {
    for (const hash of entry.versions) push(hash);
  }
  return hashes;
}

function runningExtractionFor(entry) {
  const task = state.extractKey;
  return task?.courseId === entry.courseId && task.fileName === entry.fileName ? task : null;
}

function materialKey({ courseId, fileName }) {
  return JSON.stringify([courseId, fileName]);
}

function sameExtractionVersion(entry, other) {
  return other?.activeHash === entry.activeHash && other?.instanceId === entry.instanceId;
}

function queueExtraction(entry, force = false) {
  const key = materialKey(entry);
  if (state.removing.has(key) || sameExtractionVersion(entry, runningExtractionFor(entry))) return;
  if (!force && sameExtractionVersion(entry, state.extractionQueue.get(key))) return;
  state.extractionQueue.set(key, { ...entry, force });
}

async function drainExtractionQueue() {
  while (!state.extractAbort && !state.removing.size && state.extractionQueue.size && !els.app.hidden) {
    const [key, entry] = state.extractionQueue.entries().next().value;
    state.extractionQueue.delete(key);
    const row = state.extractionRows.get(entry.fileName);
    if (!entry.force && entry.courseId === state.courseId && sameExtractionVersion(entry, row?.entry) && row?.indexed) {
      renderExtractionControls(row.entry, row.li);
      continue;
    }
    await runExtraction(entry);
  }
}

function renderExtractionControls(entry, li) {
  const running = runningExtractionFor(entry);
  const extracting = sameExtractionVersion(entry, running);
  const queued = sameExtractionVersion(entry, state.extractionQueue.get(materialKey(entry)));
  const start = li.querySelector('.extract-start');
  start.disabled = running !== null || queued;
  start.textContent = t(extracting ? 'Extracting…' : queued ? 'Queued for indexing' : 'Extract & index');
  const cancel = li.querySelector('.extract-cancel');
  cancel.hidden = running === null;
  cancel.dataset.hash = running?.activeHash ?? '';
  cancel.textContent = t(running && !extracting ? 'Cancel old version extraction' : 'Cancel extraction');
}

function isCurrentExtractionRow(entry, li) {
  return entry.courseId === state.courseId && state.extractionRows.get(entry.fileName)?.li === li
    && !state.removing.has(materialKey(entry));
}

function setEntryStatus(li, text) {
  const status = li.querySelector('.extract-status');
  status.textContent = text ?? '';
  status.hidden = !text;
}

async function renderExtractionState(entry, li) {
  const courseId = entry.courseId;
  const request = state.libraryRequest;
  if (courseId !== state.courseId) return;
  const kind = kindForFileName(entry.fileName);
  const start = li.querySelector('.extract-start');
  if (kind === null) {
    start.disabled = true;
    start.textContent = 'No extractor for this file type';
    setEntryStatus(li, null);
    return;
  }
  const hash = entry.activeHash;
  let extracted;
  try {
    extracted = await listExtractedPages(state.backend, courseId, entry.fileName, hash);
  } catch (error) {
    if (request !== state.libraryRequest || courseId !== state.courseId) return;
    setEntryStatus(li, `Could not read extraction state: ${error.message}`);
    return;
  }
  if (request !== state.libraryRequest || courseId !== state.courseId) return;
  renderExtractionControls(entry, li);
  const statusParts = [];
  const { record, pages } = extracted;
  const row = state.extractionRows.get(entry.fileName);
  if (row?.li === li) {
    row.indexed = record?.status === 'complete' && pages.some(({ text }) => text.trim());
    row.emptyExtraction = record?.status === 'complete' && !row.indexed;
  }
  if (record) {
    const count = pages.length;
    const label = record.kind === 'text-line' ? 'line' : 'page';
    const done = record.status === 'complete';
    statusParts.push(`${done ? 'complete' : 'in progress'} \u00b7 ${count ?? '?'} ${label}${count === 1 ? '' : 's'} committed \u00b7 ${hash.slice(0, 12)}`);
    if (!start.disabled && !done) start.textContent = t('Resume extraction');
    if (row?.emptyExtraction) statusParts.push(t('No indexable text found. Download the original to read it.'));
  } else if (!sameExtractionVersion(entry, runningExtractionFor(entry))) {
    statusParts.push('not extracted yet \u00b7 ' + hash.slice(0, 12));
  }
  setEntryStatus(li, statusParts.join(' \u00b7 ') || null);
}

// Committed references of the whole entry, one labelled group per
// immutable version. The group carries the full 64-hex hash in its
// dataset; every page row keeps its own immutable ref object. A
// superseded version keeps its rows after the active pointer moved,
// because listExtractedPages is keyed by the ref's own hash.
function renderCommittedPages(entry, li, groups) {
  const list = li.querySelector('.page-list');
  list.replaceChildren();
  const rendered = Array.isArray(groups) ? groups : [];
  const visible = rendered.filter((g) => g && Array.isArray(g.pages) && g.pages.length > 0);
  if (visible.length === 0) {
    list.hidden = true;
    return;
  }
  const activeHash = rendered.find((g) => g?.active)?.hash ?? null;
  for (const group of visible) {
    const heading = document.createElement('li');
    heading.className = 'page-group';
    heading.dataset.hash = group.hash;
    heading.dataset.active = String(group.hash === activeHash);
    const kindLabel = group.pages[0].ref.kind === 'pdf-page' ? 'pages' : 'lines';
    heading.textContent = `${group.hash === activeHash ? 'active' : 'kept'} ${kindLabel} \u00b7 ${group.hash.slice(0, 12)} \u00b7 ${group.pages.length} committed`;
    list.append(heading);
    for (const page of group.pages) {
      const item = document.createElement('li');
      item.className = 'page-item';
      item.dataset.kind = page.ref.kind;
      item.dataset.number = String(page.ref.number);
      item.dataset.hash = page.ref.hash;
      const label = document.createElement('span');
      label.className = 'page-label';
      label.textContent = page.ref.kind === 'pdf-page'
        ? `Page ${page.ref.number}`
        : `Line ${page.ref.number}`;
      const text = document.createElement('span');
      text.className = 'page-text';
      text.textContent = page.text;
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'secondary page-open';
      open.textContent = t('Open source');
      open.addEventListener('click', () => onOpenReference(page.ref, list, () => isCurrentExtractionRow(entry, li)));
      item.append(label);
      item.append(text);
      item.append(open);
      list.append(item);
    }
  }
  list.hidden = false;
}

async function refreshExtractionList(entry, li) {
  if (entry.courseId !== state.courseId) return;
  const request = state.libraryRequest;
  const groups = [];
  for (const hash of uniqueVersionHashes(entry)) {
    let extracted;
    try {
      extracted = await listExtractedPages(state.backend, entry.courseId, entry.fileName, hash);
    } catch (error) {
      if (request !== state.libraryRequest || entry.courseId !== state.courseId) return;
      setEntryStatus(li, `Could not read extraction state: ${error.message}`);
      return;
    }
    if (request !== state.libraryRequest || entry.courseId !== state.courseId) return;
    // Only committed checkpoints are listed; uncommitted pages from an
    // in-flight or cancelled run are never citable here.
    if (extracted.pages.length > 0) {
      groups.push({ hash, active: hash === entry.activeHash, ...extracted });
    }
  }
  renderCommittedPages(entry, li, groups);
  await renderExtractionState(entry, li);
}

async function onStartExtraction(entry, li) {
  if (!isCurrentExtractionRow(entry, li) || !entry.activeHash) return;
  clearError();
  queueExtraction(entry, true);
  renderExtractionControls(entry, li);
  await drainExtractionQueue();
}

async function runExtraction(entry) {
  const { courseId, fileName, activeHash: hash, instanceId } = entry;
  const controller = new AbortController();
  const task = { courseId, fileName, activeHash: hash, instanceId, removed: false };
  state.extractAbort = controller;
  state.extractKey = task;
  const visible = () => !task.removed && !els.app.hidden && courseId === state.courseId;
  const currentRow = () => visible() && state.extractionRows.get(fileName);
  if (visible()) {
    invalidateSearch();
    resetTutor(courseId);
  }
  const row = currentRow();
  if (row) {
    renderExtractionControls(row.entry, row.li);
    if (sameExtractionVersion(entry, row.entry)) setEntryStatus(row.li, t('Extracting…'));
  }
  // The settled outcome (cancelled / failed / completed) must survive
  // the finally-block refresh: renderExtractionState() would otherwise
  // overwrite it with the generic persisted-state line.
  let settledStatus = null;
  let needsRetry = false;
  try {
    const result = await extractDocument(state.backend, courseId, fileName, hash, {
      signal: controller.signal,
      instanceId,
      pageSink({ number, total }) {
        const row = currentRow();
        if (row && sameExtractionVersion(entry, row.entry)) setEntryStatus(row.li, `${t('Extracting…')} ${number}/${total}`);
      },
    });
    if (!visible()) return;
    const count = result.committed;
    settledStatus = `Extraction ${result.record.status}: ${count} new ${result.kind === 'text-line' ? 'line' : 'page'}${count === 1 ? '' : 's'} committed.`;
  } catch (error) {
    if (!visible()) return;
    if (error && error.name === 'ExtractionCancelled') {
      const kept = error.committed ?? 0;
      settledStatus = `Extraction cancelled. ${kept} committed checkpoint${kept === 1 ? '' : 's'} kept; resume continues from the cursor.`;
    } else {
      showError(`${t('Extraction failed. The original is available to download.')} ${fileName}: ${error.message}`);
      settledStatus = `${t('Extraction failed')}: ${error.message}`;
      needsRetry = true;
    }
  } finally {
    // The status only settles after extractDocument resolves, and the
    // backend already awaited loading-task disposal by then.
    state.extractKey = null;
    try {
      if (visible()) invalidateSearch();
      const current = currentRow();
      if (current) {
        await refreshExtractionList(current.entry, current.li);
        if (settledStatus !== null && sameExtractionVersion(entry, current.entry) && isCurrentExtractionRow(current.entry, current.li)) {
          if (needsRetry || !current.emptyExtraction) setEntryStatus(current.li, settledStatus);
          if (needsRetry) current.li.querySelector('.extract-start').textContent = t('Retry extraction');
        }
      }
      if (visible()) await refreshStudyPlan(courseId);
      if (visible()) {
        renderIndexCoverage();
        await refreshStudyHistory(courseId);
      }
    } finally {
      state.extractAbort = null;
    }
  }
}

async function onRemoveMaterial(entry, li) {
  const key = materialKey(entry);
  if (!isCurrentExtractionRow(entry, li)) return;
  const course = state.courses.find(({ id }) => id === entry.courseId);
  const message = t('Remove “{material}” and all its local versions from “{course}”? The original disk files are kept.')
    .replace(/\{(material|course)\}/g, (_, field) => field === 'material' ? entry.fileName : courseLabel(course));
  if (!globalThis.confirm(message)) return;
  state.removing.add(key);
  state.extractionQueue.delete(key);
  if (runningExtractionFor(entry)) {
    state.extractKey.removed = true;
    state.extractAbort.abort();
  }
  try {
    await removeMaterial(state.backend, entry.courseId, entry.fileName);
    if (entry.courseId !== state.courseId) return;
    await refreshLibrary();
    await refreshCandidates();
    for (const draft of state.studyDrafts.keys()) {
      const [courseId, fileName] = JSON.parse(draft);
      if (courseId === entry.courseId && fileName === entry.fileName) state.studyDrafts.delete(draft);
    }
    if (els.app.dataset.view === 'import') $('import-heading').focus?.();
  } catch (error) {
    state.removing.delete(key);
    if (entry.courseId === state.courseId) {
      showError(`${t('Could not remove material')} ${error.message}`);
      if (isCurrentExtractionRow(entry, li)) renderExtractionControls(entry, li);
    }
  } finally {
    state.removing.delete(key);
    await drainExtractionQueue();
  }
}

function onCancelExtraction(entry, li) {
  if (!state.extractAbort || !isCurrentExtractionRow(entry, li)) return;
  const targetHash = li.querySelector('.extract-cancel').dataset.hash;
  if (!targetHash || targetHash !== runningExtractionFor(entry)?.activeHash) return;
  state.extractAbort.abort();
  setEntryStatus(li, 'Cancelling\u2026 waiting for the loader to release.');
}

async function onOpenReference(ref, anchor, isCurrent = () => true) {
  if (!isCurrent() || ref.courseId !== state.courseId) return;
  clearError();
  let resolved;
  try {
    resolved = await resolveSourceRef(state.backend, ref);
  } catch (error) {
    if (isCurrent() && ref.courseId === state.courseId) {
      showError(`Could not open reference: ${error.message}`);
    }
    return;
  }
  if (!isCurrent() || ref.courseId !== state.courseId) return;
  if (!resolved) {
    showError(`Reference is no longer committed: ${ref.kind} ${ref.number} of "${ref.fileName}".`);
    return;
  }
  if (resolved.ref.kind !== ref.kind) {
    showError(`Reference kind mismatch: asked for ${ref.kind}, found ${resolved.ref.kind}.`);
    return;
  }
  const detail = document.createElement('p');
  detail.className = 'ref-detail';
  detail.dataset.kind = resolved.ref.kind;
  detail.dataset.number = String(resolved.ref.number);
  detail.dataset.hash = resolved.ref.hash;
  detail.textContent = `${locationText(resolved.ref)} \u00b7 ${resolved.ref.fileName} @ ${resolved.ref.hash.slice(0, 12)}: ${resolved.text}`;
  anchor.after(detail);
}

function download(bytes, fileName, hash) {
  const copy = new Uint8Array(bytes); // defensive copy of stored bytes
  const blob = new Blob([copy], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = hash ? `${fileName}.${hash.slice(0, 12)}.bin` : fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function downloadOriginal({ courseId, fileName }, hash = null, isCurrent = () => true) {
  if (!isCurrent() || courseId !== state.courseId) return;
  clearError();
  try {
    const bytes = hash
      ? await getVersionBytes(state.backend, courseId, fileName, hash)
      : await getActiveBytes(state.backend, courseId, fileName);
    if (isCurrent() && courseId === state.courseId) download(bytes, fileName, hash);
  } catch (error) {
    if (isCurrent() && courseId === state.courseId) showError(`Could not retrieve original: ${error.message}`);
  }
}

// Versions render alongside the extractor so an old version's rows can
// still be opened after the active version switched: the reference
// keeps its own immutable hash.
async function toggleVersions(li, entry, toggle) {
  const isCurrent = () => isCurrentExtractionRow(entry, li);
  if (!isCurrent()) return;
  if (entry.courseId !== state.courseId) return;
  clearError();
  const listEl = li.querySelector('.version-list');
  listEl.hidden = !listEl.hidden;
  toggle.setAttribute('aria-expanded', String(!listEl.hidden));
  if (listEl.hidden) return;
  let versions;
  try {
    versions = await listVersions(state.backend, entry.courseId, entry.fileName);
  } catch (error) {
    if (!isCurrent() || listEl.hidden) return;
    listEl.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    showError(`Could not retrieve versions: ${error.message}`);
    return;
  }
  if (!isCurrent() || listEl.hidden) return;
  listEl.replaceChildren();
  for (const v of versions) {
    const active = v.hash === entry.activeHash;
    const liV = document.createElement('li');
    liV.className = `version${active ? ' active' : ''}`;
    liV.innerHTML = `
      <span class="version-meta">${t(active ? 'active' : 'kept')} &middot; ${v.hash.slice(0, 12)} &middot; ${fmtBytes(v.size)}</span>
      <button type="button" class="secondary" data-hash="${v.hash}">${t('Get this version')}</button>`;
    liV.querySelector('button').addEventListener('click', () => downloadOriginal(entry, v.hash, isCurrent));
    listEl.append(liV);
  }
}

function renderPending() {
  els.pendingFiles.replaceChildren();
  const busy = Boolean(state.importAbort);
  const ready = state.pending.some(({ status }) => status === 'ready');
  const hasDestination = els.importCourse.value === NEW_COURSE
    ? Boolean(els.importName.value?.trim()) : Boolean(els.importCourse.value);
  els.fileInput.disabled = els.folderInput.disabled = busy;
  els.importDestination.hidden = !ready && !busy;
  els.importCourse.disabled = els.importName.disabled = busy;
  els.importNameLabel.hidden = els.importCourse.value !== NEW_COURSE;
  els.pendingFiles.hidden = state.pending.length === 0;
  els.importConfirm.disabled = !hasDestination || busy || !ready;
  els.importCancel.hidden = !busy && !ready;
  els.importRetry.hidden = busy || !state.pending.some(canRetryImport);
  if (!state.pending.length) return;
  const list = document.createElement('ul');
  for (const { label, status, size } of state.pending) {
    list.append(studyText('li', `${label} · ${fmtBytes(size)} · ${t(importStates[status])}`));
  }
  els.pendingFiles.append(list);
}

const importStates = {
  ready: 'Ready to read', reading: 'Reading…', saving: 'Ready to save', skipped: 'Skipped unsupported type',
  limit: 'Skipped batch limit', readFailed: 'Read failed', saveFailed: 'Save failed', cancelled: 'Import cancelled',
  imported: 'Imported', reused: 'Original already saved', candidate: 'Candidate version',
};
const canRetryImport = ({ status }) => ['readFailed', 'saveFailed', 'cancelled'].includes(status);

function queueFiles(files) {
  if (!state.backend || state.importAbort || !files?.length) return;
  clearError();
  setStatus('');
  let eligible = 0;
  state.pending = Array.from(files, (file) => {
    const status = !kindForFileName(file.name) ? 'skipped' : ++eligible > MAX_BATCH ? 'limit' : 'ready';
    return { file: status === 'ready' ? file : null, label: file.webkitRelativePath || file.name, size: file.size ?? 0, status };
  });
  renderImportCourses('');
  els.importName.value = suggestCourseName(state.pending.filter(({ file }) => file).map(({ file }) => file));
  els.fileInput.value = els.folderInput.value = '';
  renderPending();
}

function setStatus(text) {
  els.importStatus.textContent = text;
}

async function readImportFile(file, signal) {
  signal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return new Uint8Array(await Promise.race([file.arrayBuffer(), cancelled]));
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function onConfirmImport() {
  const target = els.importCourse.value;
  const newCourseName = target === NEW_COURSE ? els.importName.value.trim() : undefined;
  const queue = state.pending;
  const batch = queue.filter(({ status }) => status === 'ready');
  if (!batch.length || state.importAbort || (target === NEW_COURSE
    ? !newCourseName || newCourseName.length > 255 : !state.courses.some(({ id }) => id === target))) return;
  clearError();
  invalidateSearch();
  const controller = new AbortController();
  const { signal } = controller;
  state.importAbort = controller;
  const redraw = () => { if (state.pending === queue) renderPending(); };
  const prepared = [];
  const files = [];
  let result;
  try {
    for (const [index, item] of batch.entries()) {
      signal.throwIfAborted();
      item.status = 'reading';
      if (state.pending === queue) setStatus(`${t('Reading…')} ${index + 1}/${batch.length}`);
      redraw();
      try {
        const bytes = await readImportFile(item.file, signal);
        if (!bytes.length) throw new Error('Empty file');
        files.push({ name: item.file.name, bytes });
        prepared.push(item);
        item.status = 'saving';
      } catch (error) {
        if (signal.aborted) throw error;
        item.status = 'readFailed';
      }
    }
    redraw();
    if (files.length) {
      result = await importFiles(state.backend, target === NEW_COURSE ? null : target, files, { signal, newCourseName });
      for (const [index, item] of prepared.entries()) {
        item.status = result.fileStatuses[index];
        item.file = null;
      }
    }
    if (state.pending === queue) setStatus(`${t('Import finished')} · ${files.length}/${batch.length}`);
  } catch (error) {
    const cancelled = signal.aborted || error.name === 'ImportCancelled';
    for (const item of batch) {
      if (item.status !== 'readFailed') item.status = cancelled ? 'cancelled' : 'saveFailed';
    }
    if (state.pending === queue) {
      setStatus(t(cancelled ? 'Import cancelled' : 'Save failed'));
      if (!cancelled) showError(error.message);
    }
  } finally {
    state.importAbort = null;
    renderPending();
  }
  if (result && !els.app.hidden) {
    const { courseId } = result;
    for (const { fileName, hash, activeHash, instanceId } of [...result.imported, ...result.reused]) {
      if (hash === activeHash) queueExtraction({ courseId, fileName, activeHash, instanceId });
    }
    try {
      if (newCourseName) await refreshCourses();
      if (queue === state.pending) {
        state.courseId = courseId;
        els.courseSelect.value = courseId;
        renderImportCourses(courseId);
        renderPending();
        await refreshLibrary();
        await refreshCandidates();
      }
    } catch (error) {
      if (courseId === state.courseId) showError(error.message);
    }
    await drainExtractionQueue();
  }
}

function onCancelImport() {
  if (state.importAbort) {
    state.importAbort.abort();
    return;
  }
  state.pending = [];
  setStatus(t('Import cancelled'));
  renderPending();
}

function resetImportQueue() {
  state.importAbort?.abort();
  state.pending = [];
  renderImportCourses('');
  setStatus('');
  renderPending();
}

// Candidates are always re-derived from persisted records for the
// currently displayed course, so a reload or course switch restores the
// exact same confirmation queue.
async function refreshCandidates() {
  const courseId = state.courseId;
  if (!courseId) {
    els.candidateList.replaceChildren();
    els.candidates.hidden = true;
    return;
  }
  const candidates = await listPendingCandidates(state.backend, courseId);
  if (courseId === state.courseId) renderCandidates(candidates);
}

function renderCandidates(candidates) {
  els.candidateList.replaceChildren();
  if (!candidates || candidates.length === 0) {
    els.candidates.hidden = true;
    return;
  }
  for (const c of candidates) {
    const li = document.createElement('li');
    li.className = 'candidate';
    li.innerHTML = `
      <div class="candidate-head">
        <span class="candidate-name" title="${esc(c.fileName)}">${esc(c.fileName)}</span>
        <span class="candidate-meta">new ${c.shortHash} &middot; ${fmtBytes(c.size)} &middot; current active ${c.activeHash.slice(0, 12)}</span>
      </div>
      <button type="button" class="primary" data-file="${esc(c.fileName)}" data-hash="${c.hash}">${t('Use this version (confirm)')}</button>
      <button type="button" class="secondary" data-file="${esc(c.fileName)}">${t('Keep current active')}</button>`;
    li.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => onCandidateDecision(c, Boolean(btn.dataset.hash)));
    });
    els.candidateList.append(li);
  }
  els.candidates.hidden = false;
}

async function onCandidateDecision({ courseId, fileName, hash }, activate) {
  if (courseId !== state.courseId) return;
  clearError();
  try {
    const updated = await applyCandidate(state.backend, courseId, fileName, hash, { keepCurrent: !activate });
    if (activate) queueExtraction(updated);
    if (courseId !== state.courseId) {
      if (activate) await drainExtractionQueue();
      return;
    }
    if (activate) invalidateSearch();
    setStatus(activate
      ? `Active version for "${fileName}" is now ${hash.slice(0, 12)}. Old versions stay retrievable.`
      : `Kept current active version for "${fileName}". The candidate stays retrievable under Versions.`);
    await refreshCandidates();
    if (activate && courseId === state.courseId) await refreshLibrary();
    if (activate) await drainExtractionQueue();
  } catch (error) {
    showError(`Could not save version decision: ${error.message}`);
  }
}

async function onCourseSelectChange() {
  clearError();
  const courseId = els.courseSelect.value || null;
  if (courseId !== state.courseId) {
    state.courseId = courseId;
    resetImportQueue();
  }
  try {
    await refreshLibrary();
    await refreshCandidates();
  } catch (error) {
    showError(`Could not load course materials: ${error.message}`);
  }
  renderPending();
}

async function init() {
  // Build id badge (T0 behavior preserved).
  fetch('/version.json', { cache: 'no-store' })
    .then((response) => (response.ok ? response.json() : null))
    .then((version) => {
      els.buildId.textContent = version?.buildId
        ? `build ${version.buildId}`
        : 'build id unavailable';
    })
    .catch(() => {
      els.buildId.textContent = 'build id unavailable';
    });

  try {
    state.backend = await createIndexedDBBackend({
      onVersionChange() {
        state.extractionQueue.clear();
        state.extractAbort?.abort();
        resetImportQueue();
        invalidateSearch();
        resetStudy(null);
        resetTutor(null);
        els.app.hidden = true;
        showError('Local storage changed in another tab. Reload this page to continue. Your saved courses are kept.');
      },
    });
    await refreshCourses();
    renderImportCourses();
    await refreshLibrary();
    await refreshCandidates();
    if (!state.manualView) showView(state.studyReady ? 'study' : 'import');
    renderPending();
    els.app.hidden = false;
  } catch (error) {
    showError(error.name === 'BlockedError' ? error.message : `Local storage is unavailable in this browser: ${error.message}`);
  }
}

showView('import');
for (const [view, { button }] of Object.entries(views)) {
  button.addEventListener('click', () => {
    state.manualView = true;
    showView(view);
  });
}
els.courseSelect.addEventListener('change', onCourseSelectChange);
els.searchForm.addEventListener('submit', onSearchSubmit);
els.searchQuery.addEventListener('input', () => invalidateSearch());
els.searchVersion.addEventListener('change', () => invalidateSearch());
els.searchMode.addEventListener('change', () => invalidateSearch());
els.fileInput.addEventListener('change', () => queueFiles(els.fileInput.files));
els.folderInput.addEventListener('change', () => queueFiles(els.folderInput.files));
$('folder-picker').hidden = !('webkitdirectory' in els.folderInput);
els.importDrop.addEventListener('dragover', (event) => {
  if (!Array.from(event.dataTransfer?.types ?? []).includes('Files')) return;
  event.preventDefault();
  if (!els.fileInput.disabled) els.importDrop.dataset.dragging = '';
});
els.importDrop.addEventListener('dragleave', () => { delete els.importDrop.dataset.dragging; });
els.importDrop.addEventListener('drop', (event) => {
  event.preventDefault();
  delete els.importDrop.dataset.dragging;
  queueFiles(event.dataTransfer?.files);
});
els.importConfirm.addEventListener('click', onConfirmImport);
els.importCourse.addEventListener('change', renderPending);
els.importName.addEventListener('input', renderPending);
els.importCancel.addEventListener('click', onCancelImport);
els.importRetry.addEventListener('click', () => {
  if (state.importAbort) return;
  for (const item of state.pending) if (canRetryImport(item)) item.status = 'ready';
  setStatus('');
  renderPending();
  els.importConfirm.focus?.();
});

const { reset: resetTutor, changeContext: changeTutorContext, focusQuestion } = setupTutor({
  getScope: () => ({
    backend: state.backend, courseId: state.courseId, extracting: state.extractKey?.courseId === state.courseId,
    language: state.language, selectedRef: state.selectedConcept,
  }),
  appendReferenceActions,
  locationText,
  renderMockChapters,
  t,
});

els.conceptAsk.addEventListener('click', focusQuestion);
$('open-tutor').addEventListener('click', focusQuestion);
els.language.addEventListener('change', async () => {
  if (!TUTOR_LANGUAGES.includes(els.language.value) || els.language.value === state.language) return;
  state.language = els.language.value;
  if (document.documentElement) document.documentElement.lang = state.language;
  for (const [node, copy] of staticCopy) node.textContent = t(copy);
  renderPending();
  if (!state.backend) return;
  try {
    await refreshCourses();
    renderImportCourses();
    renderPending();
    await refreshLibrary();
  } catch (error) {
    showError(error.message);
  }
});

init();
