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
  deleteCourse,
  getActiveBytes,
  getVersionBytes,
  importFiles,
  listCourses,
  listCourseEntries,
  listPendingCandidates,
  listVersions,
  MAX_BATCH,
  readImportBatch,
  removeMaterial,
  renameCourse,
  suggestCourseName,
} from './shelf-import.mjs';
import {
  extractDocument,
  kindForFileName,
  listExtractedPages,
  loadPdfDocument,
  resolveSourceRef,
  sourceUnit,
  splitTextLines,
} from './shelf-extract.mjs';
import {
  createSearchRequests,
  enhancedSearch,
  refId,
  search as literalSearch,
} from './shelf-search.mjs';
import { appendAttempt, buildCourseMap, confirmAttempt, listAttempts, studyProgress } from './shelf-study.mjs';
import { setupTutor } from './shelf-tutor-ui.mjs';
import { TUTOR_LANGUAGES } from './shelf-tutor-contract.mjs';
import { workspaceText } from './shelf-workspace-language.mjs';
import { createOrganizationPanel } from './shelf-organization-ui.mjs';
import { courseAnalysisDraft, LOCAL_STUDY_SESSION, requestCourseAnalysis } from './shelf-course-analysis.mjs';
import { ORGANIZATION_READINESS_API } from './shelf-organization-contract.mjs';
import { createLessonWorkspace } from './shelf-lesson-workspace.mjs';
import { createCourseStore } from './shelf-course-store.mjs';
import { seedDemoProgress } from './shelf-demo-progress.mjs';
import { matchVerbatimSpan } from './shelf-lesson-contract.mjs';
import { extractPptxSlideMedia } from './shelf-pptx.mjs';
import { mainTopics } from './shelf-course-engine.mjs';

const $ = (id) => document.getElementById(id);
const els = {
  app: $('app'),
  appError: $('app-error'),
  courseSelect: $('course-select'),
  importDestination: $('import-destination'),
  importTargetSummary: $('import-target-summary'),
  importTargetChoice: $('import-target-choice'),
  importChange: $('import-change'),
  importCourse: $('import-course'),
  importName: $('import-name'),
  importNameLabel: $('import-name-label'),
  importConflict: $('import-conflict'),
  chooseFiles: $('choose-files'),
  chooseFolder: $('folder-picker'),
  fileInput: $('file-input'),
  folderInput: $('folder-input'),
  importDrop: $('import-drop'),
  pendingFiles: $('pending-files'),
  pendingFileCount: $('pending-file-count'),
  importSkippedHint: $('import-skipped-hint'),
  pendingFilePreview: $('pending-file-preview'),
  pendingFileDetails: $('pending-file-details'),
  pendingFileSummary: $('pending-file-summary'),
  pendingFileRows: $('pending-file-rows'),
  importConfirm: $('import-confirm'),
  importConfirmAI: $('import-confirm-ai'),
  importAIDisclosure: $('import-ai-disclosure'),
  importCancel: $('import-cancel'),
  importRetry: $('import-retry'),
  importStatus: $('import-status'),
  importFeedback: $('import-feedback'),
  importReturn: $('import-return'),
  importIndexStatus: $('import-index-status'),
  importOpen: $('import-open-course'),
  importReviewVersions: $('import-review-versions'),
  importRetryIndex: $('import-retry-index'),
  importIndexDetails: $('import-index-details'),
  importIndexIssues: $('import-index-issues'),
  courseAddMaterials: $('course-add-materials'),
  candidates: $('candidates'),
  candidateSummary: $('candidate-summary'),
  candidateList: $('candidate-list'),
  library: $('library'),
  entryList: $('entry-list'),
  searchSection: $('search'),
  searchDialog: $('course-search-dialog'),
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
  progressSummary: $('progress-summary'),
  progressNext: $('progress-next'),
  progressRemaining: $('progress-remaining'),
  chapterNav: $('chapter-nav'),
  studyFiles: $('study-files'),
  studyTopics: $('study-topics'),
  studyMaterials: $('study-materials'),
  studyMaterialControls: $('study-material-controls'),
  studyMaterialQuery: $('study-material-query'),
  studyMaterialSort: $('study-material-sort'),
  studyMaterialEmpty: $('study-material-empty'),
  studyFileList: $('study-file-list'),
  studyTopicList: $('study-topic-list'),
  organizationPreviewRoot: $('organization-preview-root'),
  studyTopicsEmpty: $('study-topics-empty'),
  studyCoverage: $('study-coverage'),
  studyPractice: $('study-practice'),
  localChapters: $('local-chapters'),
  mockChapters: $('mock-chapters'),
  mockChaptersGroup: $('mock-chapters-group'),
  concept: $('concept'),
  conceptEmpty: $('concept-empty'),
  conceptContent: $('concept-content'),
  conceptAsk: $('concept-ask'),
  reader: $('original-reader'),
  readerHeading: $('original-heading'),
  readerStatus: $('original-status'),
  readerControls: $('original-controls'),
  readerContent: $('original-content'),
  tutorContext: $('tutor-context'),
  indexCoverage: $('index-coverage'),
  language: $('workspace-language'),
  studyEmpty: $('study-empty'),
};
const views = Object.fromEntries(['courses', 'import', 'study', 'progress'].map((view) => [view, {
  button: $(`nav-${view}`), panel: $(`${view}-view`),
}]));
const NEW_COURSE = 'new';
const DUPLICATE_COURSE_MESSAGE = 'This course name already exists. Edit the name or use Change to select an existing course.';

const state = {
  backend: null,
  courses: [],
  courseId: null,
  courseMutation: false,
  libraryRequest: 0,
  pending: [],
  importAbort: null,
  importTarget: null,
  importOrigin: null,
  importSuggestion: '',
  importIndex: null,
  candidates: [],
  language: (() => { try { const saved = localStorage.getItem('lectureshelf:ui-language'); return TUTOR_LANGUAGES.includes(saved) ? saved : 'en'; } catch { return 'en'; } })(),
  selectedConcept: null,
  selectedConceptRevision: null,
  tutorSelection: null,
  selection: null,
  readerTarget: null,
  workspaceCourse: null,
  courseMap: null,
  organizationState: null,
  fileButtons: new Map(),
  topicButtons: new Map(),
  // The UI queues active versions by material, and extraction serializes writes.
  extractAbort: null,
  extractKey: null,
  extractionQueue: new Map(),
  removing: new Set(),
  // fileName -> activeHash snapshot per rendered course row. Kept in
  // sync on every refreshLibrary so operations are pinned to the exact
  // immutable version shown when the row rendered.
  extractionRows: new Map(),
  searchCourse: null,
  searchRequests: createSearchRequests(),
  studyPlanRequest: 0,
  studyHistoryRequest: 0,
  // Drafts and rendered controls stay scoped to their practice revision.
  studyDrafts: new Map(),
  studyForms: new Map(),
  studySaving: new Set(),
  loadingSample: false,
  courseCardRender: 0,
  searchDebounce: null,
  toastTimer: null,
  splitView: false,
  splitViewPreference: 'auto',
  aiStatus: 'local',
  authMode: 'login',
  authSession: null,
};

function fileExt(fileName = '') {
  const match = String(fileName).match(/\.([a-z0-9]+)$/i);
  if (!match) return 'FILE';
  const ext = match[1].toUpperCase();
  return ext === 'MARKDOWN' ? 'MD' : ext;
}

function showToast(message) {
  const toast = $('app-toast');
  if (!toast || !message) return;
  clearTimeout(state.toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  state.toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 2800);
  state.toastTimer.unref?.();
}

const t = (copy) => workspaceText(copy, state.language);
const staticCopy = [...(document.querySelectorAll?.('[data-copy]') ?? [])]
  .map((node) => [node, node.textContent.trim()]);

function locationText(ref) {
  const unit = sourceUnit(ref.kind);
  return `${t(unit[0].toUpperCase() + unit.slice(1))} ${ref.number}`;
}

const emptyExtractionLabel = (fileName) => kindForFileName(fileName) === 'pptx-slide'
  ? 'No indexable slide text. Image-only slides have no indexed text. Download the original to view the slides.'
  : 'No indexable text found. Download the original to read it.';

function textRangeLabel(kind) {
  if (kind === 'docx-paragraph') return 'Paragraphs';
  if (kind === 'pptx-slide') return 'Slides';
  return 'Lines';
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

const courseAIStorage = createCourseStore();
const lessonWorkspace = createLessonWorkspace({
  getScope: () => ({ courseId: state.courseId, courseName: state.courses.find(({ id }) => id === state.courseId)?.name,
    language: state.language, map: state.courseMap, reader: state.readerTarget, readerPage: state.tutorSelection?.type==='page'?state.tutorSelection.from:null, readerKind:state.readerTarget?kindForFileName(state.readerTarget.fileName):null, view: els.app.dataset.view }),
  storage: courseAIStorage,
  getSplitView: () => state.splitView && Boolean(state.readerTarget),
  isPublicAIReady: () => state.aiStatus === 'ready',
  onOpenAISettings: openAISettings,
  onOpenTopic: (file, topic) => { showView('study'); lessonWorkspace.selectTopic(file, topic); },
  onKnowledge: () => { state.splitView = false; clearStudySelection(); if(els.app.dataset.materials==='true')setStudyMode('topics'); },
  onOpenView: showView,
  onReturnToReview: () => { state.splitView = false; clearStudySelection(); showView('progress'); },
  canResetDemo: id => state.authSession?.email?.toLowerCase()===DEFAULT_DEMO_ACCOUNT.email && DEMO_COURSES.some(preset=>findDemoCourse(preset)?.id===id),
  onResetDemo: id => prepareDemoProgress(id,true),
  onError: showError,
  loadPages: ({ courseId, fileName, hash }) => listExtractedPages(state.backend, courseId, fileName, hash),
  openSource: (ref, isCurrent, returnToPractice, quote) => onOpenReference(ref, null, isCurrent, returnToPractice, quote),
  openOriginal,
  onProgress: () => lessonWorkspace.renderProgress(),
  onSelection: markStudySelection,
  onFileTopics: renderStudyFiles,
  onFileUnlocked: (file, next) => {
    if (!IS_REAL_BROWSER) return;
    const count = mainTopics(next?.topics || []).length;
    showToast(t('{file} unlocked · {count} concepts ready').replace('{file}', file.fileName).replace('{count}', String(count)));
  },
  t,
  locationText,
});

function showView(view) {
  if (view !== 'study' && els.searchDialog.open) els.searchDialog.close();
  els.app.dataset.view = view;
  if(view==='study') { setStudyMode('topics'); els.app.dataset.searchOpen='false'; }
  $('course-sidebar').hidden = view === 'courses' || view === 'import';
  for (const [name, { button, panel }] of Object.entries(views)) {
    panel.hidden = name !== view;
    if (name === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  renderImportIndex();
  const progressEmpty = $('progress-empty');
  if (progressEmpty) progressEmpty.hidden = Boolean(state.courseId);
  lessonWorkspace.render();
  lessonWorkspace.renderOutline();
  if (view === 'progress') lessonWorkspace.renderProgress();
  lessonWorkspace.schedule();
}

function courseLabel(course) {
  const label = DEMO_COURSES.some(({name})=>name===course.name) ? t(course.name) : course.name;
  return state.courses.some(({ id, name }) => id !== course.id && name === course.name)
    ? `${label} · ${course.id.slice(2, 10)}` : label;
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

function renderCourseChoices() {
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
  if (prev !== state.courseId) renderCandidates([]);
  renderImportCourses();
  renderPending();
  renderImportIndex();
  els.courseAddMaterials.hidden = !state.courseId;
  const progressEmpty = $('progress-empty');
  if (progressEmpty) progressEmpty.hidden = Boolean(state.courseId);
  renderCourseCards();
}

async function refreshCourses() {
  state.courses = await listCourses(state.backend);
  renderCourseChoices();
}

function openCourse(courseId, { imported = false } = {}) {
  if (!state.courses.some(({ id }) => id === courseId)) return;
  showView('study');
  views.study.button.focus();
  if (imported) {
    setStudyMode('topics');
    els.courseSelect.value = courseId;
    return onCourseSelectChange(true);
  }
  if (state.courseId === courseId) return;
  els.courseSelect.value = courseId;
  return onCourseSelectChange();
}

function renderCourseCards() {
  const list = $('course-cards');
  list.replaceChildren();
  $('courses-empty').hidden = state.courses.length > 0;
  const renderId = ++state.courseCardRender;
  for (const course of state.courses) {
    const card = studyText('li', '');
    card.className = 'card course-card';
    card.dataset.courseId = course.id;
    const actions = document.createElement('div');
    actions.className = 'course-card-actions';
    let hasPosition=false;
    try { hasPosition=Boolean(localStorage.getItem('lectureshelf:study-position:'+course.id)); } catch {}
    const open = workspaceButton(t(hasPosition?'Continue learning':'Open course'), async () => {
      await openCourse(course.id);
      if (hasPosition) await lessonWorkspace.resumeLearning(course.id);
    });
    open.className = 'primary';
    const rename = workspaceButton(t('Rename'), () => onRenameCourse(course.id));
    rename.setAttribute('aria-label', t('Rename {course}').replace('{course}', () => courseLabel(course)));
    const remove = workspaceButton(t('Delete'), () => onDeleteCourse(course.id));
    remove.className = 'course-delete';
    remove.setAttribute('aria-label', t('Delete {course}').replace('{course}', () => courseLabel(course)));
    actions.append(open, rename, remove);
    const meta = studyText('p', '');
    meta.className = 'course-card-meta';
    card.append(studyText('h3', courseLabel(course)), actions, meta);
    list.append(card);
    if (state.backend) {
      void listCourseEntries(state.backend, course.id).then((entries) => {
        if (renderId !== state.courseCardRender || !entries) return;
        const count = entries.length;
        if (count === 0) {
          meta.textContent = t('No materials yet');
          return;
        }
        const exts = [...new Set(entries.map(({ fileName }) => fileExt(fileName)))].slice(0, 4);
        const countLabel = t(count === 1 ? '{count} material' : '{count} materials').replace('{count}', String(count));
        meta.textContent = exts.length ? `${countLabel} · ${exts.join(', ')}` : countLabel;
      }).catch(() => {});
    }
  }
}

async function onRenameCourse(courseId) {
  const course = state.courses.find(({ id }) => id === courseId);
  if (!course || state.courseMutation) return;
  const name = globalThis.prompt(t('Course name'), course.name);
  if (name === null) return;
  clearError();
  state.courseMutation = true;
  try {
    const renamed = await renameCourse(state.backend, courseId, name);
    state.courses = state.courses.map((entry) => entry.id === courseId ? { ...entry, ...renamed } : entry)
      .sort((a, b) => a.name.localeCompare(b.name));
    renderCourseChoices();
    renderTutorContext();
    showToast(t('Course renamed'));
    if (els.app.dataset.view === 'courses') views.courses.button.focus();
  } catch (error) {
    showError(`${t('Could not rename course')} · ${error.message}`);
  } finally {
    state.courseMutation = false;
  }
}

function discardCourseWork(courseId) {
  if ((state.importTarget ?? els.importCourse.value) === courseId) resetImportQueue();
  else if (state.importIndex?.courseId === courseId) clearImportIndex();
  for (const [key, entry] of state.extractionQueue) {
    if (entry.courseId === courseId) state.extractionQueue.delete(key);
  }
  if (state.extractKey?.courseId === courseId) {
    state.extractKey.removed = true;
    state.extractAbort.abort();
  }
  for (const records of [state.studyDrafts, state.studyForms]) {
    for (const key of records.keys()) {
      if (JSON.parse(key)[0] === courseId) records.delete(key);
    }
  }
}

async function onDeleteCourse(courseId) {
  const course = state.courses.find(({ id }) => id === courseId);
  if (!course || state.courseMutation) return;
  const message = t('Delete “{course}”? Its saved materials, versions, indexed text and study progress will be removed from LectureShelf. Your original files on disk will be kept.')
    .replace('{course}', () => courseLabel(course));
  if (!globalThis.confirm(message)) return;
  clearError();
  state.courseMutation = true;
  try {
    await deleteCourse(state.backend, courseId);
  } catch (error) {
    showError(`${t('Could not delete course')} · ${error.message}`);
    return;
  } finally {
    state.courseMutation = false;
  }
  const wasActive = state.courseId === courseId;
  state.courses = state.courses.filter(({ id }) => id !== courseId);
  discardCourseWork(courseId);
  await lessonWorkspace.discardCourse(courseId);
  renderCourseChoices();
  if (els.app.dataset.view === 'courses') {
    (state.courses.length ? views.courses.button : $('add-materials')).focus();
  }
  if (!wasActive) return;
  renderCandidates([]);
  if (!state.courseId) showView('courses');
  await refreshSelectedCourse(state.courseId);
}

async function refreshLibrary() {
  const courseId = state.courseId;
  const request = ++state.libraryRequest;
  invalidateSearch();
  els.searchSection.hidden = true;
  state.extractionRows.clear();
  els.studyEmpty.hidden = Boolean(courseId);
  els.entryList.replaceChildren();
  els.library.hidden = true;
  els.indexCoverage.textContent = '';
  if (state.workspaceCourse !== courseId) resetStudyWorkspace(courseId);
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
      <details class="source-details" hidden>
        <summary>${t('Extracted source details')}</summary>
        <ul class="page-list" hidden></ul>
      </details>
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
  clearTimeout(state.searchDebounce);
  state.searchDebounce = null;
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

function appendReferenceActions(item, ref, anchor, isCurrent, { openLabel = 'Open source', returnToQuiz, beforeOpen } = {}) {
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'secondary';
  open.textContent = t(openLabel);
  open.addEventListener('click', () => {
    if (!isCurrent()) return;
    beforeOpen?.();
    return onOpenReference(ref, anchor, isCurrent, returnToQuiz);
  });
  const original = document.createElement('button');
  original.type = 'button';
  original.className = 'secondary';
  original.textContent = t('Download original');
  original.addEventListener('click', () => downloadOriginal(ref, ref.hash, isCurrent));
  item.append(open, original);
}

// Organization preview panel (V5-03A). Front-end only: V5-03 will call
// setOrganizationState with an in-memory state of the documented shape.
// The panel keeps rendering course-scoped and source-checked, so the local
// Teacher materials, Topics and study plan views stay available by default.
function isActiveOrganizationSource(ref) {
  return state.courseId === ref.courseId && state.courseMap?.courseId === ref.courseId
    && state.courseMap.files.some(({ fileName, hash }) => fileName === ref.fileName && hash === ref.hash);
}

const organizationPanel = createOrganizationPanel({
  language: () => state.language,
  t: (copy, language) => workspaceText(copy, language),
  openSource: (ref, isCurrent) => onOpenReference(ref, null, isCurrent),
  isActiveFile: isActiveOrganizationSource,
  async canOpenSource(ref) {
    const backend = state.backend;
    if (!await resolveSourceRef(backend, ref) || !isActiveOrganizationSource(ref)) return false;
    // The persisted active version can change before the course map refreshes.
    const entries = await listCourseEntries(backend, ref.courseId);
    return backend === state.backend && isActiveOrganizationSource(ref)
      && entries.some(({ fileName, activeHash }) => fileName === ref.fileName && activeHash === ref.hash);
  },
  getActiveCourseId: () => state.courseId,
});

function setOrganizationState(input) {
  state.organizationState = input ?? null;
  renderOrganizationPreview();
}

let organizationPanelMounted = false;

function renderOrganizationPreview() {
  const root = els.organizationPreviewRoot;
  if (!root) return;
  if (!organizationPanelMounted) {
    root.replaceChildren(organizationPanel.el);
    organizationPanelMounted = true;
  }
  organizationPanel.render(state.organizationState);
  root.hidden = organizationPanel.el.hidden;
}

function setStudyMode(mode) {
  const files = mode === 'files';
  els.app.dataset.materials = String(files);
  els.studyFiles.setAttribute('aria-pressed', String(files));
  els.studyTopics.setAttribute('aria-pressed', String(!files));
  els.studyFiles.title = t('Choose a PDF, PowerPoint, or document and study its knowledge points.');
  els.studyTopics.title = t('Browse the course organized into lessons by AI.');
  els.studyMaterials.hidden = !files;
  els.studyFileList.hidden = !files;
  els.studyTopicList.hidden = files;
  if (!files) {
    renderCourseAnalysis();
    lessonWorkspace.renderOutline();
  }
}

function markStudySelection() {
  for (const [fileName, button] of state.fileButtons) {
    const file = state.readerTarget;
    const selected = file ? file.fileName === fileName && file.hash === button.dataset.hash
      : lessonWorkspace.isSelected(fileName, button.dataset.hash);
    button.setAttribute('aria-current', selected ? 'true' : 'false');
  }
  for (const [id, button] of state.topicButtons) {
    const selected = !state.readerTarget && state.selectedConcept && refId(state.selectedConcept) === id;
    button.setAttribute('aria-current', selected ? 'true' : 'false');
  }
}

function setCitationBanner(quote, active = false) {
  const banner = $('original-citation-banner');
  if (!banner) return;
  const text = typeof quote === 'string' ? quote.trim() : '';
  if (!active || !text) {
    banner.replaceChildren?.();
    banner.hidden = true;
    return;
  }
  banner.replaceChildren?.();
  if (typeof document.createTextNode === 'function') {
    const label = document.createElement('span');
    label.className = 'citation-banner-label';
    label.textContent = t('Cited excerpt');
    const body = document.createElement('q');
    body.className = 'citation-banner-quote';
    body.textContent = text;
    banner.append(label, body);
  } else {
    banner.textContent = `${t('Cited excerpt')}: ${text}`;
  }
  banner.hidden = false;
}

function appendHighlightedText(container, text, quote = '') {
  if (typeof document.createTextNode !== 'function' || !quote) {
    container.textContent = text;
    return false;
  }
  const ranges = [];
  const full = matchVerbatimSpan(text, quote);
  if (full) {
    const pos = text.indexOf(full);
    if (pos >= 0) ranges.push([pos, pos + full.length]);
  } else {
    const parts = quote.split(/[\r\n]+|(?<=[.!?。！？])\s+/u)
      .map(s => s.trim())
      .filter(s => s.length >= 14);
    for (const part of parts) {
      const matched = matchVerbatimSpan(text, part);
      if (!matched) continue;
      const pos = text.indexOf(matched);
      if (pos >= 0) ranges.push([pos, pos + matched.length]);
    }
  }
  if (!ranges.length) {
    container.textContent = text;
    return false;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [start, end] of ranges) {
    const prev = merged.at(-1);
    if (prev && start <= prev[1]) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) container.append(document.createTextNode(text.slice(cursor, start)));
    const mark = document.createElement('mark');
    mark.className = 'source-quote-hit';
    mark.textContent = text.slice(start, end);
    container.append(mark);
    cursor = end;
  }
  if (cursor < text.length) container.append(document.createTextNode(text.slice(cursor)));
  return true;
}

function clearStudySelection() {
  setCitationBanner('', false);
  collectStudyDrafts('quiz');
  state.selection?.abort();
  state.selection = null;
  state.readerTarget = null;
  delete els.app.dataset.reader;
  els.app.dataset.split = 'false';
  state.selectedConcept = null;
  state.selectedConceptRevision = null;
  state.tutorSelection = null;
  els.reader.hidden = true;
  els.readerControls.replaceChildren();
  els.readerContent.replaceChildren();
  els.concept.hidden = !state.workspaceCourse;
  els.conceptContent.replaceChildren();
  els.conceptEmpty.hidden = false;
  els.conceptAsk.hidden = true;
  renderTutorContext();
  markStudySelection();
}

function renderTutorContext() {
  const selection = state.tutorSelection;
  const ref = state.selectedConcept;
  const course = state.courses.find(({ id }) => id === state.courseId);
  const labels = { file: 'File', chapter: 'Chapter', concept: 'Concept' };
  const location = ref ? locationText(ref) : '';
  const context = selection
    ? [labels[selection.type] ? t(labels[selection.type]) : '', selection.label,
      selection.label === selection.fileName ? '' : selection.fileName,
      selection.location === location ? '' : selection.location, location]
    : [t('Course'), course ? courseLabel(course) : ''];
  els.tutorContext.hidden = !state.courseId;
  els.tutorContext.textContent = state.courseId ? context.filter(Boolean).join(' · ') : '';
  $('tutor-explain').hidden = $('tutor-example').hidden = !selection;
}

function resetStudyWorkspace(courseId) {
  state.workspaceCourse = courseId;
  state.courseMap = null;
  lessonWorkspace.reset();
  lessonWorkspace.renderOutline();
  setOrganizationState(null);
  state.fileButtons.clear();
  state.topicButtons.clear();
  els.chapterNav.hidden = !courseId;
  els.studyCoverage.textContent = '';
  els.studyMaterialQuery.value = '';
  els.studyMaterialSort.value = 'name';
  els.studyFileList.replaceChildren();
  els.studyMaterialControls.hidden = els.studyMaterialEmpty.hidden = true;
  els.localChapters.replaceChildren();
  els.studyTopicsEmpty.hidden = false;
  els.studyPractice.open = false;
  setStudyMode('topics');
  clearStudySelection();
  resetStudy(courseId);
  resetTutor(courseId);
}

function beginStudySelection() {
  clearStudySelection();
  changeTutorContext();
  const controller = new AbortController();
  state.selection = controller;
  return controller.signal;
}

function workspaceButton(title, action) {
  const button = studyText('button', title);
  button.type = 'button';
  button.className = 'secondary';
  button.addEventListener('click', action);
  return button;
}

function conceptForRef(map, ref) {
  return map?.chapters.flatMap(({ concepts }) => concepts).find((concept) =>
    concept.ref.fileName === ref.fileName && concept.ref.courseId === ref.courseId
    && concept.ref.hash === ref.hash && concept.ref.kind === ref.kind
    && ref.number >= concept.from && ref.number <= concept.to);
}

function chapterButton(title, ref, isCurrent, { type = 'concept', from = ref.number, to = ref.number, passages = [] } = {}) {
  async function select(showQuiz = false) {
    if (!isCurrent() || ref.courseId !== state.courseId) return;
    const signal = beginStudySelection();
    const { courseId, fileName, hash } = ref;
    state.tutorSelection = { type, courseId, fileName, hash, from, to, label: title };
    renderTutorContext();
    const exercise = type === 'concept' && conceptForRef(state.courseMap, ref);
    const active = () => !signal.aborted && ref.courseId === state.courseId && isCurrent()
      && (!exercise || conceptForRef(state.courseMap, ref)?.revision === exercise.revision);
    try {
      const resolved = await resolveSourceRef(state.backend, ref);
      if (!active()) return;
      if (!resolved) throw new Error('The original passage is unavailable.');
      state.selectedConcept = resolved.ref;
      state.selectedConceptRevision = exercise?.revision ?? null;
      renderTutorContext();
      markStudySelection();
      els.conceptEmpty.hidden = true;
      const heading = studyText('h3', title);
      heading.tabIndex = -1;
      els.conceptContent.append(heading);
      for (const passage of [resolved, ...passages.slice(1)]) {
        const source = studyText('p', `${passage.ref.fileName} · ${locationText(passage.ref)}`);
        const excerpt = passage.text.length > 900 ? `${passage.text.slice(0, 900)}…` : passage.text;
        els.conceptContent.append(studyText('blockquote', excerpt), source);
        appendReferenceActions(els.conceptContent, passage.ref, source, active);
      }
      if (exercise) {
        const quiz = document.createElement('ul');
        quiz.className = 'study-steps';
        const showPractice = async () => {
          if (!active()) return;
          if (!quiz.children.length) {
            const key = studyDraftKey(exercise.ref, exercise.revision, 'quiz');
            quiz.append(renderStudyStep(exercise, active, 'quiz', () => {
              if (conceptForRef(state.courseMap, ref)?.revision === exercise.revision) return select(true);
              showError(t('This practice is out of date. Open the active concept and try again.'));
            }));
            const controls = state.studyForms.get(key);
            controls.answer.focus?.();
            try {
              const attempts = await listAttempts(state.backend, courseId, { revision: exercise.revision });
              const latest = attempts.find((attempt) => refId(attempt.ref) === refId(exercise.ref));
              if (active() && latest && !controls.attempt && !controls.save.disabled) controls.showAnswer(latest);
            } catch (error) {
              if (active()) showError(`${t('Could not load answer history.')} ${error.message}`);
            }
          } else {
            state.studyForms.get(studyDraftKey(exercise.ref, exercise.revision, 'quiz'))?.answer.focus?.();
          }
        };
        els.conceptContent.append(workspaceButton(t('Quiz me'), showPractice), quiz);
        if (showQuiz) await showPractice();
      }
      if (!active()) return;
      els.conceptAsk.hidden = $('tutor-preview-form').hidden;
      if (!showQuiz) heading.focus?.();
    } catch (error) {
      if (active()) showError(error.message);
    }
  }
  return workspaceButton(title, () => select());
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
    item.append(chapterButton(chapter.title, snapshot.refs.get(titleSource?.sourceId) ?? ref, active, { type: 'chapter' }), concepts);
    els.mockChapters.append(item);
  }
}

function renderIndexCoverage() {
  const rows = [...state.extractionRows.values()];
  const indexed = rows.filter((row) => row.indexed).length;
  els.indexCoverage.textContent = `${t(indexed === rows.length ? 'Index complete' : 'Index incomplete')} · ${indexed}/${rows.length} ${t('indexed files')}`;
}

function appendHighlightedSnippet(host, snippet, query) {
  if (typeof document.createTextNode !== 'function' || !query?.trim()) {
    host.textContent = snippet;
    return;
  }
  const terms = [...new Set(query.trim().split(/\s+/u).filter((term) => term.length >= 2))].slice(0, 6);
  if (!terms.length) {
    host.textContent = snippet;
    return;
  }
  const escaped = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const matcher = new RegExp(`(${escaped})`, 'giu');
  host.replaceChildren();
  let last = 0;
  for (const match of snippet.matchAll(matcher)) {
    const start = match.index ?? 0;
    if (start > last) host.append(document.createTextNode(snippet.slice(last, start)));
    const mark = document.createElement('mark');
    mark.className = 'search-hit';
    mark.textContent = match[0];
    host.append(mark);
    last = start + match[0].length;
  }
  if (last < snippet.length) host.append(document.createTextNode(snippet.slice(last)));
}

function renderSearchResults(rows, isCurrent, query = '') {
  for (const { ref, snippet } of rows) {
    const item = document.createElement('li');
    const title = document.createElement('p');
    title.textContent = `${ref.fileName} · ${locationText(ref)} · ${ref.hash.slice(0, 12)}`;
    const preview = document.createElement('p');
    appendHighlightedSnippet(preview, snippet, query);
    item.append(title, preview);
    appendReferenceActions(item, ref, preview, isCurrent, { beforeOpen: () => {
      if (els.searchDialog.open) els.searchDialog.close();
    } });
    els.searchResults.append(item);
  }
  els.searchResults.hidden = rows.length === 0;
  els.searchStatus.textContent = rows.length === 0
    ? t('No matches in committed text. Extract course materials to add searchable text.')
    : `${rows.length} ${t(rows.length === 1 ? 'match' : 'matches')}`;
}

async function runSearch() {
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
      renderSearchResults(rows, isCurrent, query);
      if (duringExtraction && els.searchMode.value !== 'literal') {
        els.searchStatus.textContent += ` ${t('Using literal search while extraction runs.')}`;
      }
    }
  } catch (error) {
    if (isCurrent()) els.searchStatus.textContent = `Search failed: ${error.message}`;
  }
}

function renderSearchSuggestions() {
  const host = $('search-suggestions');
  if (!host) return;
  host.replaceChildren();
  const files = state.courseMap?.courseId === state.courseId ? state.courseMap.files : [];
  const candidates = [];
  for (const file of files) {
    for (const heading of file.headings ?? []) {
      const clean = String(heading).replace(/^#+\s*/u, '').trim();
      if (clean.length >= 3 && clean.length <= 28 && !candidates.includes(clean)) candidates.push(clean);
      if (candidates.length >= 4) break;
    }
    if (candidates.length >= 4) break;
  }
  const hasIndexed = files.some((f) => f.status === 'indexed');
  const chips = candidates.length ? candidates : hasIndexed ? ['references', 'loop', 'alpha'] : [];
  host.hidden = !chips.length;
  if (!chips.length) return;
  host.append(studyText('span', t('Try searching:')));
  for (const term of chips) {
    const chip = workspaceButton(term, () => {
      els.searchQuery.value = term;
      els.searchQuery.focus?.();
      void runSearch();
    });
    chip.className = 'secondary suggestion-chip';
    host.append(chip);
  }
}

async function onSearchSubmit(event) {
  event.preventDefault();
  await runSearch();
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
  renderProgress(null, []);
  els.studyStatus.textContent = courseId ? t('Loading study plan…') : '';
  els.studyHistoryStatus.textContent = courseId ? '' : t('Saved answers will appear here.');
}

function studyDraftKey(ref, revision, mode) {
  return JSON.stringify([ref.courseId, ref.fileName, ref.hash, revision, mode]);
}

// Read every open draft from the live textareas before the outline is
// replaced. An emptied answer drops its key so it stays cleared.
function collectStudyDrafts(mode) {
  for (const [key, { answer, mode: formMode }] of state.studyForms) {
    if (mode && mode !== formMode) continue;
    if (typeof answer?.value === 'string' && answer.value.trim()) {
      state.studyDrafts.set(key, answer.value);
    } else {
      state.studyDrafts.delete(key);
    }
    state.studyForms.delete(key);
  }
}

function studyText(tag, content) {
  const element = document.createElement(tag);
  element.textContent = content;
  return element;
}

function renderStudyStep({ title, ref, from, to, prompt, revision, passages }, isCurrent, mode = 'plan', returnToQuiz) {
  const item = document.createElement('li');
  const source = from === to ? locationText(ref)
    : `${t(textRangeLabel(ref.kind))} ${from}–${to} · ${t(`exercise on ${sourceUnit(ref.kind)}`)} ${ref.number}`;
  const location = studyText('p', `${title} · ${source}`);
  item.append(location);
  appendReferenceActions(item, ref, location, isCurrent, { returnToQuiz });

  const form = document.createElement('form');
  const label = document.createElement('label');
  const answer = document.createElement('textarea');
  const draftKey = studyDraftKey(ref, revision, mode);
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
  const review = document.createElement('div');
  const controls = { answer, save, feedback, mode, isCurrent, attempt: null, showAnswer };
  state.studyForms.set(draftKey, controls);
  const currentControls = () => {
    const current = state.studyForms.get(draftKey);
    return current?.isCurrent() ? current : null;
  };
  const refreshProgress = () => {
    if (ref.courseId === state.courseId && !els.app.hidden) return refreshStudyHistory(ref.courseId);
  };
  function showAnswer(attempt) {
    controls.attempt = attempt;
    const instruction = t('Compare your explanation with the cited passage and check that your detail appears there. Self-check · ungraded');
    feedback.textContent = `${t('Answer saved.')} ${instruction}${mode === 'plan' ? `\n\n${attempt.ref.text}` : ''}`;
    review.replaceChildren();
    if (mode === 'quiz') {
      review.append(studyText('h4', t('Saved answer')), studyText('p', attempt.answer));
    }
    review.append(studyText('h4', t('Reference points from your material')));
    for (const { ref: citation, text } of passages) {
      if (mode === 'quiz' || refId(citation) !== refId(attempt.ref)) {
        review.append(studyText('blockquote', text.length > 900 ? `${text.slice(0, 900)}…` : text));
      }
      const source = studyText('p', `${citation.fileName} · ${locationText(citation)}`);
      review.append(source);
      appendReferenceActions(review, citation, source, isCurrent, { openLabel: 'Open original', returnToQuiz });
    }
    const studied = studyText('p', attempt.confirmedAt ? t('Studied · self-assessed') : '');
    studied.setAttribute('role', 'status');
    const mark = workspaceButton(t('Mark as studied'), async () => {
      if (!isCurrent() || mark.disabled || controls.attempt?.id !== attempt.id) return;
      mark.disabled = true;
      try {
        const confirmed = await confirmAttempt(state.backend, ref.courseId, attempt.id);
        const current = currentControls();
        if (current?.attempt?.id === attempt.id) current.showAnswer(confirmed);
        await refreshProgress();
      } catch (error) {
        if (isCurrent() && controls.attempt?.id === attempt.id) {
          mark.disabled = false;
          studied.textContent = `${t('Could not mark as studied.')} ${error.message}`;
        }
      }
    });
    if (!attempt.confirmedAt) review.append(mark);
    review.append(studied);
  }
  if (state.studySaving.has(draftKey)) {
    answer.disabled = save.disabled = true;
    feedback.textContent = t('Saving answer…');
  }
  form.append(label, save, feedback, review);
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
        id: globalThis.crypto.randomUUID(), ref, prompt: question, answer: submitted, revision,
      });
      state.studyDrafts.delete(draftKey);
      const current = currentControls();
      if (current) {
        current.answer.value = '';
        current.showAnswer(saved);
      }
    } catch (error) {
      const current = currentControls();
      if (ref.courseId === state.courseId) state.studyDrafts.set(draftKey, submitted);
      if (current) {
        current.answer.value = submitted;
        current.feedback.textContent = `${t('Could not save answer.')} ${error.message}`;
      }
    } finally {
      state.studySaving.delete(draftKey);
      const current = currentControls();
      if (current) current.save.disabled = current.answer.disabled = false;
    }
    if (saved) await refreshProgress();
  });
  return item;
}

async function refreshStudyPlan(courseId) {
  const request = ++state.studyPlanRequest;
  const isCurrent = () => request === state.studyPlanRequest && courseId === state.courseId;
  try {
    const previous = state.courseMap;
    const map = await buildCourseMap(state.backend, courseId, previous);
    if (!isCurrent()) return;
    state.courseMap = map;
    lessonWorkspace.render();
    lessonWorkspace.renderOutline();
    lessonWorkspace.renderProgress();
    lessonWorkspace.schedule();
    renderCourseAnalysis();
    if (previous && previous.materialRevision !== map.materialRevision) resetTutor(courseId);
    const reader = state.readerTarget;
    const concept = !reader && state.selectedConcept;
    if (reader && !map.files.some(({ fileName, hash }) => fileName === reader.fileName && (reader.pinned || hash === reader.hash))
        || concept && (!map.files.some(({ fileName, hash }) => fileName === concept.fileName && hash === concept.hash)
          || state.selectedConceptRevision && conceptForRef(map, concept)?.revision !== state.selectedConceptRevision)) {
      clearStudySelection();
      changeTutorContext();
    }
    if (previous?.chapters !== map.chapters) renderStudyTopics(map);
    renderStudyFiles();
    renderOrganizationPreview();
    // Read the current drafts before any input box is replaced; each
    // rendered step below restores its own draft (renderStudyStep).
    collectStudyDrafts('plan');
    els.studyOutline.replaceChildren();
    for (const { fileName, steps } of map.studyPath) {
      const file = document.createElement('li');
      const plan = document.createElement('ol');
      plan.className = 'study-steps';
      for (const step of steps) {
        plan.append(renderStudyStep(step, isCurrent));
      }
      file.append(studyText('h3', fileName), plan);
      els.studyOutline.append(file);
    }
    els.studyStatus.textContent = map.studyPath.length
      ? t('Work through the sections in order and compare each explanation with its source.')
      : t('Extract a course material to create a study plan.');
  } catch (error) {
    if (isCurrent()) {
      // Read the drafts out of the replaced textareas before the outline
      // is cleared, so a later successful reload can restore them.
      collectStudyDrafts('plan');
      state.courseMap = null;
      renderProgress(null, []);
      state.fileButtons.clear();
      state.topicButtons.clear();
      clearStudySelection();
      resetTutor(courseId);
      els.studyOutline.replaceChildren();
      els.localChapters.replaceChildren();
      renderStudyFiles();
      els.studyTopicsEmpty.hidden = false;
      renderOrganizationPreview();
      els.studyCoverage.textContent = 'Course coverage is unavailable.';
      els.studyStatus.textContent = `Could not load study plan. ${error.message}`;
    }
  }
}

const teacherFileOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function compareTeacherFiles(a, b) {
  return teacherFileOrder.compare(a.fileName, b.fileName)
    || (a.fileName < b.fileName ? -1 : Number(a.fileName > b.fileName));
}

function importTime({ createdAt }) {
  const time = Date.parse(createdAt);
  return Number.isFinite(time) ? time : -Infinity;
}

const analysisCache = new Map();
const analysisPending = new Set();

function analysisKey() {
  const map = state.courseMap;
  return map?.courseId === state.courseId ? JSON.stringify([map.courseId, map.materialRevision, state.language]) : null;
}

function renderCourseAnalysis(message) {
  const key = analysisKey();
  const result = analysisCache.get(key);
  const list = $('course-analysis-result');
  const status = $('course-analysis-status');
  $('course-analysis-start').disabled = !key || analysisPending.has(key);
  list.replaceChildren();
  status.textContent = message ?? (analysisPending.has(key) ? t('Analyzing course…') : '');
  if (!result) return;
  status.textContent = t('AI outline from {count} selected excerpts.').replace('{count}', result.sampleCount);
  if (result.suggestedTitle) status.textContent += ' · ' + result.suggestedTitle;
  const isCurrent = () => analysisKey() === key && analysisCache.get(key) === result;
  for (const { title, ref } of result.topics) {
    if (!ref || !isActiveOrganizationSource(ref)) continue;
    const item = document.createElement('li');
    item.append(chapterButton(title, ref, isCurrent), studyText('p', ref.fileName + ' · ' + locationText(ref)));
    list.append(item);
  }
  if (!list.children.length) status.textContent += ' ' + t('No supported topics were found. Use local topics below.');
}

async function analyzeCourse() {
  const key = analysisKey();
  if (!key || analysisPending.has(key)) return;
  if (analysisCache.has(key)) return renderCourseAnalysis();
  const draft = courseAnalysisDraft(state.courseMap, state.language);
  if (!draft) return renderCourseAnalysis(t('Index materials to see local chapters and concepts.'));
  const invite = $('course-analysis-invite').value.trim();
  if (!invite) return renderCourseAnalysis(t('Enter the local access code to analyze this course.'));
  if (!confirm(t('Send these selected excerpts to ILMU to build an AI outline?') + '\n\n'
      + draft.sources.map(({ id, excerpt }) => draft.references.get(id).fileName + ':\n' + excerpt).join('\n\n'))) return;
  analysisPending.add(key);
  renderCourseAnalysis();
  let message;
  try {
    const result = await requestCourseAnalysis(draft, invite, { signal: AbortSignal.timeout(16000) });
    if (result.status === 'ready') {
      analysisCache.set(key, result);
      if (analysisCache.size > 12) analysisCache.delete(analysisCache.keys().next().value);
    } else message = t('AI analysis is unavailable. You can still study the local topics.');
  } catch {
    message = t('AI analysis is unavailable. You can still study the local topics.');
  } finally {
    analysisPending.delete(key);
    if (analysisKey() === key) renderCourseAnalysis(message);
  }
}

function renderStudyFiles() {
  const map = state.courseMap;
  const files = map?.courseId === state.courseId ? map.files : [];
  const coverage = map?.courseId === state.courseId ? map.coverage : { total: 0, indexed: 0, empty: 0 };
  const labels = { indexed: 'Indexed', empty: 'Indexed without text', partial: 'Partial coverage', unindexed: 'Unindexed' };
  const complete = coverage.indexed + coverage.empty;
  els.studyCoverage.textContent = coverage.total
    ? `${t(complete === coverage.total ? 'Index complete' : 'Partial coverage')} · ${complete}/${coverage.total} ${t('indexed files')}`
    : t('No course files yet.');
  els.studyCoverage.dataset.complete = String(coverage.total > 0 && complete === coverage.total);
  els.studyFileList.replaceChildren();
  state.fileButtons.clear();
  const query = els.studyMaterialQuery.value.trim().toLowerCase();
  const latest = els.studyMaterialSort.value === 'latest';
  const matches = files.filter(({ fileName, headings }) => !query
    || [fileName, ...headings].some((text) => text.toLowerCase().includes(query)));
  matches.sort((a, b) => (latest ? importTime(b) - importTime(a) : 0) || compareTeacherFiles(a, b));
  els.studyMaterialControls.hidden = !files.length;
  els.studyMaterialEmpty.hidden = !map || matches.length > 0;
  els.studyMaterialEmpty.textContent = t(files.length ? 'No files match this search.' : 'Add materials to start studying this course.');
  for (const file of matches) {
    const item = document.createElement('li');
    item.dataset.ext = fileExt(file.fileName);
    item.dataset.status = file.status;
    const isCurrent = () => state.fileButtons.get(file.fileName) === button && file.courseId === state.courseId;
    const button = workspaceButton(file.fileName, () => {
      if (!isCurrent()) return;
      clearStudySelection();
      return openOriginal(file);
    });
    button.dataset.hash = file.hash;
    state.fileButtons.set(file.fileName, button);
    const progress = file.total === null ? '' : ` · ${file.committed}/${file.total}`;
    item.append(button, studyText('p', `${t(labels[file.status])}${progress}`));
    // The course outline is the sole knowledge navigation.
    const download = workspaceButton(t('Download original'), () => downloadOriginal(file, file.hash, isCurrent));
    download.setAttribute('aria-label', t('Download original: {file}').replace('{file}', () => file.fileName));
    const actions=document.createElement('div');actions.className='material-actions';
    actions.append(workspaceButton(t('Key concepts'),()=>{if(isCurrent())lessonWorkspace.select(file,false);}),download);
    item.append(actions);
    els.studyFileList.append(item);
  }
  markStudySelection();
}

function renderStudyTopics({ chapters, courseId }) {
  els.localChapters.replaceChildren();
  state.topicButtons.clear();
  els.studyTopicsEmpty.hidden = chapters.length > 0;
  for (const chapter of chapters) {
    const item = document.createElement('li');
    const concepts = document.createElement('ol');
    const { ref, from } = chapter.concepts[0];
    const { to } = chapter.concepts.at(-1);
    const activeChapter = () => courseId === state.courseId && state.topicButtons.has(chapter.concepts[0].id);
    const passages = chapter.concepts.flatMap((concept) => concept.passages).slice(0, 4);
    item.append(chapterButton(chapter.title, ref, activeChapter, { type: 'chapter', from, to, passages }), concepts);
    for (const { id, title, ref, from, to, passages } of chapter.concepts) {
      const concept = document.createElement('li');
      const active = () => courseId === state.courseId && state.topicButtons.has(id);
      const button = chapterButton(title, ref, active, { from, to, passages });
      state.topicButtons.set(id, button);
      concept.append(button);
      concepts.append(concept);
    }
    els.localChapters.append(item);
  }
}

function renderProgress(map, history) {
  els.progressSummary.textContent = '';
  els.progressNext.replaceChildren();
  els.progressRemaining.replaceChildren();
  if (!map) return;
  const { studied, available, percent, remaining, next } = studyProgress(map, history);
  els.progressSummary.textContent = t('{studied}/{available} topics studied ({percent}%)')
    .replace('{studied}', studied).replace('{available}', available).replace('{percent}', percent);
  const openTopic = ({ id, title, ref }) => workspaceButton(`${title} · ${ref.fileName}`, () => {
    if (state.courseMap !== map || state.courseId !== map.courseId) return;
    const button = state.topicButtons.get(id);
    if (!button) return;
    showView('study');
    setStudyMode('topics');
    return button.click();
  });
  if (next) els.progressNext.append(studyText('h3', t('Next topic')), openTopic(next));
  for (const concept of remaining) {
    const item = document.createElement('li');
    item.append(openTopic(concept));
    els.progressRemaining.append(item);
  }
  if (!remaining.length) {
    els.progressRemaining.append(studyText('li', t(available ? 'All current topics studied.' : 'No topics available yet.')));
  }
}

async function refreshStudyHistory(courseId) {
  const request = ++state.studyHistoryRequest;
  const isCurrent = () => request === state.studyHistoryRequest && courseId === state.courseId;
  try {
    const history = await listAttempts(state.backend, courseId);
    if (!isCurrent()) return;
    const map = state.courseMap;
    renderProgress(map, history);
    const currentRevisions = new Set(map?.chapters.flatMap(({ concepts }) => concepts.map(({ revision }) => revision)));
    els.studyHistory.replaceChildren();
    const references = new Map();
    for (const { ref, prompt, answer, createdAt, revision, confirmedAt } of history) {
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
      if (revision) {
        const label = !confirmedAt ? 'Saved · ungraded' : currentRevisions.has(revision)
          ? 'Studied · self-assessed' : 'Previously studied · self-assessed';
        item.append(studyText('p', t(label)));
      }
      if (!available) item.append(studyText('p', t('Source unavailable in this course')));
      els.studyHistory.append(item);
    }
    els.studyHistoryStatus.textContent = history.length ? '' : t('Saved answers will appear here.');
  } catch (error) {
    if (isCurrent()) els.studyHistoryStatus.textContent = `${t('Could not load answer history.')} ${error.message}`;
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
  if (!state.courses.some(({ id }) => id === entry.courseId)) return;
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
      updateImportIndex(entry, 'indexed');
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
    const label = sourceUnit(record.kind);
    const done = record.status === 'complete';
    statusParts.push(`${done ? 'complete' : 'in progress'} \u00b7 ${count ?? '?'} ${label}${count === 1 ? '' : 's'} committed \u00b7 ${hash.slice(0, 12)}`);
    if (!start.disabled && !done) start.textContent = t('Resume extraction');
    if (row?.emptyExtraction) statusParts.push(t(emptyExtractionLabel(entry.fileName)));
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
  const details = li.querySelector('.source-details');
  const list = li.querySelector('.page-list');
  list.replaceChildren();
  const rendered = Array.isArray(groups) ? groups : [];
  const visible = rendered.filter((g) => g && Array.isArray(g.pages) && g.pages.length > 0);
  details.hidden = visible.length === 0;
  if (visible.length === 0) {
    details.open = false;
    list.hidden = true;
    return;
  }
  const activeHash = rendered.find((g) => g?.active)?.hash ?? null;
  for (const group of visible) {
    const heading = document.createElement('li');
    heading.className = 'page-group';
    heading.dataset.hash = group.hash;
    heading.dataset.active = String(group.hash === activeHash);
    const kindLabel = `${sourceUnit(group.pages[0].ref.kind)}s`;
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
      label.textContent = locationText(page.ref);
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
    const pages = extracted.record?.kind === 'pptx-slide'
      ? extracted.pages.filter(({ text }) => text.trim()) : extracted.pages;
    if (pages.length > 0) {
      groups.push({ hash, active: hash === entry.activeHash, pages });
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
  updateImportIndex(entry, 'indexing');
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
  let complete = false;
  try {
    const result = await extractDocument(state.backend, courseId, fileName, hash, {
      signal: controller.signal,
      instanceId,
      pageSink({ number, total }) {
        const row = currentRow();
        if (row && sameExtractionVersion(entry, row.entry)) setEntryStatus(row.li, `${t('Extracting…')} ${number}/${total}`);
      },
    });
    complete = true;
    if (!visible()) return;
    const count = result.committed;
    settledStatus = `Extraction ${result.record.status}: ${count} new ${sourceUnit(result.kind)}${count === 1 ? '' : 's'} committed.`;
  } catch (error) {
    const cancelled = error?.name === 'ExtractionCancelled';
    if (!task.removed) updateImportIndex(entry, cancelled ? 'cancelled' : 'failed', cancelled ? undefined : error.message);
    if (!visible()) return;
    if (cancelled) {
      const kept = error.committed ?? 0;
      settledStatus = `Extraction cancelled. ${kept} committed checkpoint${kept === 1 ? '' : 's'} kept; resume continues from the cursor.`;
    } else {
      if (!trackedImportMaterial(entry)) {
        showError(`${t('Extraction failed. The original is available to download.')} ${fileName}: ${error.message}`);
      }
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
      const tracked = trackedImportMaterial(entry);
      try {
        if (complete && !task.removed && tracked) {
          const { pages } = await listExtractedPages(state.backend, courseId, fileName, hash);
          if (tracked === trackedImportMaterial(entry)) {
            updateImportIndex(entry, pages.some(({ text }) => text.trim()) ? 'indexed' : 'empty');
          }
        }
      } catch (error) {
        if (tracked === trackedImportMaterial(entry)) updateImportIndex(entry, 'failed', error.message);
      } finally {
        state.extractAbort = null;
      }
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
    await lessonWorkspace.discardMaterial(entry.courseId, entry.fileName);
    updateImportIndex(entry, 'removed');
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

async function onOpenReference(ref, anchor, isCurrent = () => true, returnToQuiz, quote = '') {
  if (!isCurrent() || ref.courseId !== state.courseId) return;
  if (IS_REAL_BROWSER && globalThis.window?.innerWidth >= 1100 && state.splitViewPreference === 'auto' && !state.readerTarget) {
    state.splitView = true;
  }
  return openOriginal(ref, { ref, anchor, isCurrent, returnToQuiz, quote });
}

async function openOriginal({ courseId, fileName, hash }, { ref, anchor, isCurrent = () => true, returnToQuiz, quote = '' } = {}) {
  if (courseId !== state.courseId || !isCurrent()) return;
  clearError();
  const signal = beginStudySelection();
  const active = () => courseId === state.courseId && !signal.aborted;
  const readerTarget = { courseId, fileName, hash, pinned: Boolean(ref) };
  state.readerTarget = readerTarget;
  els.app.dataset.reader = 'true';
  els.app.dataset.split = String(state.splitView);
  lessonWorkspace.reader({ courseId, fileName, hash });
  state.tutorSelection = { type: 'file', courseId, fileName, hash, label: fileName };
  renderTutorContext();
  markStudySelection();
  showView('study');
  els.concept.hidden = true;
  els.reader.hidden = false;
  els.readerHeading.textContent = fileName;
  els.readerHeading.focus?.();
  els.readerStatus.textContent = t('Loading original…');
  const splitBtn = workspaceButton(t(state.splitView ? 'Single view' : 'Split view'), () => {
    if (!active()) return;
    state.splitView = !state.splitView;
    state.splitViewPreference = state.splitView ? 'split' : 'single';
    els.app.dataset.split = String(state.splitView);
    splitBtn.textContent = t(state.splitView ? 'Single view' : 'Split view');
    splitBtn.setAttribute('aria-pressed', String(state.splitView));
    lessonWorkspace.render();
  });
  splitBtn.dataset.readerSplit = 'true';
  splitBtn.setAttribute('aria-pressed', String(state.splitView));
  const actionButtons = [
    workspaceButton(t('Key concepts'), () => { if (active()) lessonWorkspace.select({courseId,fileName,hash}, false); }),
    splitBtn,
    workspaceButton(t('Ask about this material'), () => { if(active()) $('lesson-ask-material').click(); }),
    workspaceButton(t('Download original'), () => downloadOriginal({ courseId, fileName }, hash, active)),
  ];
  if (returnToQuiz) {
    actionButtons.push(workspaceButton(t('Back to quiz'), () => { if (active()) return returnToQuiz(); }));
  }
  for (const btn of actionButtons) {
    btn.dataset.readerGroup = 'actions';
    els.readerControls.append(btn);
  }
  const getBytes = () => getVersionBytes(state.backend, courseId, fileName, hash);
  const kind = kindForFileName(fileName);
  let locationRequest = 0;
  function updateContext(start, end) {
    const request = ++locationRequest;
    changeTutorContext();
    state.selectedConcept = null;
    if (start != null) {
      const location = start === end ? locationText({ kind, number: start })
        : `${t(textRangeLabel(kind))} ${start}–${end}`;
      state.tutorSelection = { type: 'page', courseId, fileName, hash, from: start, to: end, label: fileName, location };
    }
    renderTutorContext();
    lessonWorkspace.render();
    readerTarget.contextReady = listExtractedPages(state.backend, courseId, fileName, hash).then(({ pages }) => {
      if (!active() || request !== locationRequest) return;
      const visible = pages.filter(({ number, text }) => number >= start && number <= end && text.trim());
      const cited = visible.find(({ number }) => number === ref?.number);
      state.selectedConcept = (cited ?? visible[0])?.ref ?? null;
      renderTutorContext();
    }, () => {});
    return readerTarget.contextReady;
  }
  let resolved;
  try {
    if (ref) {
      resolved = await resolveSourceRef(state.backend, ref);
      if (!active()) return;
      if (!resolved) throw new Error(`Reference is no longer committed: ${locationText(ref)} of "${fileName}".`);
      const detail = studyText('p', `${locationText(ref)} · ${fileName} @ ${hash.slice(0, 12)}: ${resolved.text}`);
      detail.className = 'ref-detail';
      detail.dataset.kind = ref.kind;
      detail.dataset.number = String(ref.number);
      detail.dataset.hash = hash;
      if (isCurrent()) anchor?.after(detail);
    }
    if (kind === 'pdf-page') {
      await openPdfOriginal({ courseId, fileName, hash, getBytes, active, signal, resolved, updateContext, quote });
    } else if (kind === 'docx-paragraph' || kind === 'pptx-slide') {
      const { record, pages } = await listExtractedPages(state.backend, courseId, fileName, hash);
      if (!active()) return;
      if (record && record.pageCount !== pages.length) throw new Error(t('The indexed locations are incomplete.'));
      const locations = pages.map(({ text }) => text);
      if (kind === 'pptx-slide') await openSlideOriginal(locations, ref?.number ?? 1, active, updateContext, record, { getBytes, signal, quote, citedSlide: ref?.number ?? null });
      else await openTextOriginal(locations, ref?.number ?? 1, active, updateContext, kind, { quote, citedLocation: ref?.number ?? null });
    } else {
      const bytes = await getBytes();
      if (active()) await openTextOriginal(splitTextLines(bytes), ref?.number ?? 1, active, updateContext, 'text-line', { quote, citedLocation: ref?.number ?? null });
    }
  } catch (error) {
    if (active()) showReaderError(error, resolved);
  }
}

function showReaderError(error, resolved) {
  els.readerStatus.textContent = `Could not display original. ${error.message}`;
  if (resolved) els.readerContent.append(studyText('blockquote', resolved.text));
}

function readerNavigation(label, initial, count, blockSize, active, display) {
  let number = Math.min(count, initial);
  const previous = workspaceButton(t(`Previous ${label}`), () => show(Math.max(1, number - blockSize)));
  const next = workspaceButton(t(`Next ${label}`), () => show(number + blockSize));
  previous.dataset.readerNav = 'prev';
  next.dataset.readerNav = 'next';
  previous.dataset.readerGroup = 'nav';
  next.dataset.readerGroup = 'nav';
  els.readerControls.append(previous, next);
  function show(start) {
    if (!active() || start < 1 || start > count) return;
    number = start;
    const end = Math.min(count, start + blockSize - 1);
    previous.disabled = start === 1;
    next.disabled = end === count;
    return display(start, end);
  }
  return show(number);
}

async function openPdfOriginal({ courseId, fileName, hash, getBytes, active, signal, resolved, updateContext, quote = '' }) {
  const pdf = await loadPdfDocument(courseId, fileName, hash, getBytes, {
    signal,
    registerDisposal: (dispose) => {
      const release = () => { void dispose().catch(() => {}); };
      if (signal.aborted) release();
      else signal.addEventListener('abort', release, { once: true });
    },
  });
  if (!active()) return;
  const count = await pdf.numPages();
  if (!active()) return;
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('This PDF has no readable pages.');
  const citedPage = resolved?.ref.number ?? null;
  let pageRequest, zoom = 1, fit = 'width', currentPage = 1;
  const updateStatus = () => {
    els.readerStatus.textContent = `${t('Page')} ${currentPage} / ${count} · ${fit === 'page' ? t('Fit page') : `${Math.round(zoom * 100)}%`}`;
  };
  const applyZoom = (canvas = els.readerContent.querySelector('canvas')) => {
    updateStatus();
    if (!canvas?.style) return;
    canvas.style.height = 'auto';
    if (fit === 'page') {
      canvas.style.width = 'auto';
      canvas.style.maxWidth = '100%';
      canvas.style.maxHeight = 'max(14rem, calc(100dvh - 14rem))';
    } else {
      canvas.style.width = `${Math.round(zoom * 100)}%`;
      canvas.style.maxWidth = 'none';
      canvas.style.maxHeight = 'none';
    }
  };
  const minus = workspaceButton('−', () => { fit = 'width'; zoom = Math.max(.75,zoom-.25); applyZoom(); });
  const plus = workspaceButton('+', () => { fit = 'width'; zoom = Math.min(2.5,zoom+.25); applyZoom(); });
  const fitPage = workspaceButton(t('Fit page'), () => {fit='page';zoom=1;applyZoom();});
  const fitWidth = workspaceButton(t('Fit width'), () => {fit='width';zoom=1;applyZoom();});
  minus.setAttribute('aria-label', t('Zoom out'));
  plus.setAttribute('aria-label', t('Zoom in'));
  for (const btn of [minus, plus, fitPage, fitWidth]) btn.dataset.readerGroup = 'zoom';
  els.readerControls.append(minus, plus, fitPage, fitWidth);
  return readerNavigation('page', resolved?.ref.number ?? 1, count, 1, active, async (number) => {
    currentPage = number;
    const isCitedPage = Boolean(quote && citedPage === number);
    setCitationBanner(quote, isCitedPage);
    const contextReady = updateContext(number, number);
    pageRequest?.abort();
    pageRequest = new AbortController();
    const pageSignal = AbortSignal.any([signal, pageRequest.signal]);
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-label', `${t('Page')} ${number} · ${fileName}`);
    els.readerContent.replaceChildren();
    updateStatus();
    try {
      await pdf.renderPage(number, canvas, { signal: pageSignal, ...(isCitedPage && { highlightText: quote }) });
      if (active() && !pageSignal.aborted) { els.readerContent.append(canvas); applyZoom(canvas); }
    } catch (error) {
      if (active() && !pageSignal.aborted) showReaderError(error, resolved?.ref.number === number ? resolved : null);
    }
    await contextReady;
  });
}

const isCodeLine = (line) => /^(?:\s{2,}\S|--\s|def\s|theorem\s|lemma\s|example\s|inductive\s|structure\s|namespace\s|section\s|open\s|variable\s|universe\s|import\s|begin\b|end\b|#(?:check|eval|print|reduce)\b|\/-|-\/)/u.test(line)
  || /:=\s*(?:\S|$)|sorry\b/u.test(line);

function openSlideOriginal(locations, selected, active, updateContext, record, { getBytes = null, signal = null, quote = '', citedSlide = null } = {}) {
  const isBrowserDom = typeof document.createTextNode === 'function';
  const note = t(isBrowserDom ? 'Export PPTX to PDF for pixel-exact slide layout, or download original.' : 'Download the original to view diagrams and layout.');
  if (!locations.length) {
    els.readerStatus.textContent = t(record ? 'This presentation has no slides.' : 'Extract and index this PowerPoint to preview slide text.');
    return;
  }
  let cachedBytesPromise = null;
  let activeUrls = [];
  let slideToken = 0;
  const clearMediaUrls = () => {
    for (const url of activeUrls) URL.revokeObjectURL(url);
    activeUrls = [];
  };
  signal?.addEventListener?.('abort', clearMediaUrls, { once: true });

  return readerNavigation('slide', selected, locations.length, 1, active, (number) => {
    clearMediaUrls();
    const currentToken = ++slideToken;
    const contextReady = updateContext(number, number);
    const text = locations[number - 1];
    const isCited = Boolean(quote && (citedSlide ?? selected) === number);
    setCitationBanner(quote, isCited);
    els.readerStatus.textContent = `${locationText({ kind: 'pptx-slide', number })} / ${locations.length} · ${note}`;
    els.readerContent.replaceChildren();

    if (!isBrowserDom) {
      const preview = studyText(text ? 'pre' : 'p', text || t('No indexable text on this slide.'));
      preview.className = 'original-slide';
      els.readerContent.append(preview);
      return contextReady;
    }

    const card = document.createElement('article');
    card.className = 'original-slide slide-deck-card';
    const rawLines = text ? text.split(/\r?\n/u) : [];
    const lines = rawLines.map(l => l.replace(/\s+$/u, '')).filter(Boolean);
    let emptyNotice = null;
    if (lines.length) {
      const title = document.createElement('h3');
      title.className = 'slide-title';
      appendHighlightedText(title, lines[0], isCited ? quote : '');
      card.append(title);

      const body = document.createElement('div');
      body.className = 'slide-body';
      let codeBuffer = [];
      const flushCode = () => {
        if (!codeBuffer.length) return;
        const pre = document.createElement('pre');
        pre.className = 'slide-code';
        appendHighlightedText(pre, codeBuffer.join('\n'), isCited ? quote : '');
        body.append(pre);
        codeBuffer = [];
      };
      for (const line of lines.slice(1)) {
        if (isCodeLine(line)) {
          codeBuffer.push(line);
        } else {
          flushCode();
          const p = document.createElement('p');
          p.className = 'slide-line';
          appendHighlightedText(p, line, isCited ? quote : '');
          body.append(p);
        }
      }
      flushCode();
      card.append(body);
    } else {
      emptyNotice = studyText('p', t('No indexable text on this slide.'));
      card.append(emptyNotice);
    }
    els.readerContent.append(card);
    card.querySelector?.('.source-quote-hit')?.scrollIntoView?.({ block: 'nearest' });

    if (typeof getBytes === 'function') {
      cachedBytesPromise ??= getBytes();
      void cachedBytesPromise
        .then(bytes => extractPptxSlideMedia(bytes, number, { signal }))
        .then((images) => {
          if (!active() || signal?.aborted || slideToken !== currentToken || !images.length) return;
          if (emptyNotice) emptyNotice.remove();
          const gallery = document.createElement('div');
          gallery.className = 'slide-media';
          for (const imgData of images) {
            const url = URL.createObjectURL(new Blob([imgData.bytes], { type: imgData.mime }));
            activeUrls.push(url);
            const fig = document.createElement('figure');
            fig.className = 'slide-figure';
            const img = document.createElement('img');
            img.src = url;
            img.alt = t('Slide diagram');
            fig.append(img);
            gallery.append(fig);
          }
          card.append(gallery);
        })
        .catch(() => {});
    }
    return contextReady;
  });
}

function openTextOriginal(locations, selected, active, updateContext, kind = 'text-line', { quote = '', citedLocation = null } = {}) {
  if (!locations.length) {
    els.readerStatus.textContent = t(kind === 'docx-paragraph'
      ? 'Extract and index this Word document to read its paragraphs here.' : 'This file has no text.');
    return;
  }
  const isBrowserDom = typeof document.createTextNode === 'function';
  const blockSize = 80;
  const initial = 1 + Math.floor((selected - 1) / blockSize) * blockSize;
  const label = textRangeLabel(kind);
  const targetLoc = citedLocation ?? selected;
  return readerNavigation(label.toLowerCase(), initial, locations.length, blockSize, active, (start, end) => {
    const contextReady = updateContext(start, end);
    const hasCitationInRange = Boolean(quote && targetLoc >= start && targetLoc <= end);
    setCitationBanner(quote, hasCitationInRange);
    const list = document.createElement('ol');
    list.className = 'original-lines';
    list.dataset.kind = kind;
    list.start = start;
    let highlighted;
    for (let number = start; number <= end; number++) {
      const lineText = locations[number - 1];
      const line = document.createElement('li');
      if (isBrowserDom && hasCitationInRange && (number === targetLoc || (quote.length >= 16 && matchVerbatimSpan(lineText, quote)))) {
        appendHighlightedText(line, lineText, quote);
      } else {
        line.textContent = lineText;
      }
      if (number === selected) {
        line.setAttribute('aria-current', 'location');
        highlighted = line;
      }
      list.append(line);
    }
    els.readerStatus.textContent = `${t(label)} ${start}–${end} / ${locations.length}`;
    els.readerContent.replaceChildren();
    els.readerContent.append(list);
    if (start === initial && selected > 1) highlighted?.scrollIntoView?.({ block: 'nearest' });
    return contextReady;
  });
}

function download(bytes, fileName, hash) {
  const copy = new Uint8Array(bytes); // defensive copy of stored bytes
  const blob = new Blob([copy], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  if (!hash) a.download = fileName;
  else if (/\.(?:docx|pptx|lean)$/i.test(fileName)) {
    const extension = fileName.slice(-5);
    a.download = `${fileName.slice(0, -5)}.${hash.slice(0, 12)}${extension.toLowerCase()}`;
  }
  else a.download = `${fileName}.${hash.slice(0, 12)}.bin`;
  document.body.append(a);
  a.click();
  a.remove();
  showToast(t('Download started'));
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

function hasCourseNameConflict(name) {
  return state.courses.some((course) => course.name === name);
}

function renderImportDestination() {
  const busy = Boolean(state.importAbort);
  const ready = state.pending.some(({ status }) => status === 'ready');
  const creating = els.importCourse.value === NEW_COURSE;
  const course = state.courses.find(({ id }) => id === els.importCourse.value);
  const name = els.importName.value.trim();
  const conflict = ready && creating && hasCourseNameConflict(name);
  const hasDestination = creating ? Boolean(name) && name.length <= 255 && !conflict : Boolean(course);
  els.chooseFiles.disabled = els.chooseFolder.disabled = els.fileInput.disabled = els.folderInput.disabled = busy;
  els.chooseFiles.className = ready || busy || state.importIndex ? 'secondary' : 'primary';
  els.importDestination.hidden = !ready && !busy && Boolean(state.pending.length || state.importIndex);
  els.importChange.disabled = els.importCourse.disabled = els.importName.disabled = busy;
  els.importTargetSummary.textContent = creating ? t('Destination: new course')
    : course ? t('Destination: {course}').replace('{course}', () => courseLabel(course))
      : t('Choose a destination');
  els.importTargetChoice.hidden = (creating || Boolean(course)) && els.importChange.getAttribute('aria-expanded') !== 'true';
  els.importNameLabel.hidden = !creating;
  els.importConflict.hidden = !conflict;
  els.importConflict.textContent = conflict ? t(DUPLICATE_COURSE_MESSAGE) : '';
  if (conflict) els.importName.setAttribute('aria-invalid', 'true');
  else els.importName.removeAttribute('aria-invalid');
  els.importConfirm.hidden = !ready && !busy;
  els.importConfirm.textContent = t(busy ? 'Importing…' : 'Import only');
  els.importConfirm.disabled = !hasDestination || busy || !ready;
  els.importConfirmAI.hidden = !ready || busy;
  els.importConfirmAI.disabled = !hasDestination || busy || !ready;
  els.importAIDisclosure.hidden = !ready || busy;
  els.importCancel.hidden = !busy && !ready;
  els.importRetry.hidden = busy || !state.pending.some(canRetryImport);
}

function renderPending() {
  renderImportDestination();
  const total = state.pending.length;
  const skipped = state.pending.filter(({ status }) => isSkippedImport(status)).length;
  const allSkipped = total > 0 && total === skipped;
  const preview = state.pending.filter(({ status }) => !isSkippedImport(status) && !canRetryImport({ status })).slice(0, 5);
  const previewed = new Set(preview);
  const details = state.pending.filter((item) => !previewed.has(item));
  els.pendingFiles.hidden = total === 0;
  const count = total ? t('{files} supported · {skipped} skipped')
    .replace('{files}', total - skipped).replace('{skipped}', skipped) : '';
  if (els.pendingFileCount.textContent !== count) els.pendingFileCount.textContent = count;
  els.importSkippedHint.hidden = !allSkipped;
  els.pendingFilePreview.hidden = preview.length === 0;
  els.pendingFileDetails.hidden = details.length === 0;
  if (!total) els.pendingFileDetails.open = false;
  els.pendingFileSummary.textContent = t(allSkipped ? 'Skipped files ({count})' : 'More files and issues ({count})')
    .replace('{count}', details.length);
  for (const [list, files] of [[els.pendingFilePreview, preview], [els.pendingFileRows, details]]) {
    list.replaceChildren();
    for (const { label, status, size } of files) {
      const row = studyText('li', `${label} · ${fmtBytes(size)} · ${t(importStates[status])}`);
      row.dataset.ext = fileExt(label);
      row.dataset.status = status;
      list.append(row);
    }
  }
}

const importStates = {
  ready: 'Ready to read', reading: 'Reading…', saving: 'Ready to save', skipped: 'Skipped unsupported type',
  limit: 'Skipped batch limit', readFailed: 'Read failed', saveFailed: 'Save failed', cancelled: 'Import cancelled',
  imported: 'Imported', reused: 'Original already saved', candidate: 'Candidate version',
};
const canRetryImport = ({ status }) => ['readFailed', 'saveFailed', 'cancelled'].includes(status);
const isSkippedImport = (status) => status === 'skipped' || status === 'limit';

function hasCompletedImport() {
  return state.pending.some(({ status }) => !isSkippedImport(status))
    && state.pending.every(({ file }) => !file);
}

function clearImportIndex() {
  state.importIndex = null;
  els.importIndexDetails.open = false;
  renderImportIndex();
}

function queueFiles(files) {
  if (!state.backend || state.importAbort || !files?.length) return;
  els.pendingFileDetails.open = false;
  clearError();
  setStatus('');
  clearImportIndex();
  let eligible = 0;
  state.pending = Array.from(files, (file) => {
    const status = !kindForFileName(file.name) ? 'skipped' : ++eligible > MAX_BATCH ? 'limit' : 'ready';
    return { file: status === 'ready' ? file : null, label: file.webkitRelativePath || file.name, size: file.size ?? 0, status };
  });
  const eligibleFiles = state.pending.flatMap(({ file }) => file ? [file] : []);
  const suggestion = eligibleFiles.length ? suggestCourseName(eligibleFiles) || t('Untitled course') : '';
  if (state.importSuggestion !== null && els.importName.value === state.importSuggestion) {
    els.importName.value = suggestion;
    state.importSuggestion = suggestion;
  }
  els.fileInput.value = els.folderInput.value = '';
  renderPending();
}

function setStatus(text) {
  els.importStatus.textContent = text;
}

const importIndexIssues = {
  failed: 'Extraction failed',
  cancelled: 'Extraction cancelled',
  removed: 'Material is no longer active',
};
const canRetryIndex = ({ status }) => status === 'failed' || status === 'cancelled';

function renderImportIndex() {
  const batch = state.importIndex;
  const view = els.app.dataset.view;
  const inCourse = view === 'study' && batch?.courseId === state.courseId;
  els.importFeedback.hidden = !batch || !(view === 'import' || inCourse);
  els.importOpen.hidden = !batch || inCourse;
  els.importReturn.hidden = !inCourse || !state.pending.some(canRetryImport);
  els.importReviewVersions.hidden = batch?.courseId !== state.courseId || !state.candidates.length;
  els.importIndexStatus.hidden = !batch;
  els.importIndexDetails.hidden = true;
  els.importRetryIndex.hidden = true;
  els.importIndexIssues.replaceChildren();
  if (!batch) {
    els.importIndexStatus.textContent = '';
    return;
  }
  const materials = [...batch.materials.values()];
  const waiting = materials.filter(({ status }) => status === 'queued' || status === 'indexing').length;
  const indexed = materials.filter(({ status }) => status === 'indexed').length;
  const issues = materials.filter(({ status }) => status === 'empty' || Object.hasOwn(importIndexIssues, status));
  const saved = t('Files saved: {count}.').replace('{count}', batch.saved);
  const summary = waiting ? t('Indexing… {done}/{total}').replace('{done}', materials.length - waiting).replace('{total}', materials.length)
    : materials.length ? t('Indexed: {count}.').replace('{count}', indexed) : '';
  const attention = issues.length ? t('Need attention: {count}.').replace('{count}', issues.length) : '';
  els.importOpen.textContent = t(indexed ? 'Continue studying' : 'Open course');
  els.importIndexStatus.textContent = [saved, summary, attention].filter(Boolean).join(' ');
  els.importRetryIndex.hidden = !materials.some(canRetryIndex);
  els.importIndexDetails.hidden = !issues.length;
  for (const { fileName, status, detail } of issues.slice(0, 20)) {
    const label = status === 'empty' ? emptyExtractionLabel(fileName) : importIndexIssues[status];
    els.importIndexIssues.append(studyText('li', [fileName, t(label), detail].filter(Boolean).join(' · ')));
  }
  if (issues.length > 20) els.importIndexIssues.append(studyText('li', t('See Course materials for the remaining files.')));
}

export async function readCurrentImportBatch() {
  const commit = state.importIndex?.commit;
  if (!commit) return null;
  const snapshot = await readImportBatch(state.backend, commit);
  return state.importIndex?.commit === commit ? snapshot : null;
}

function trackedImportMaterial(entry) {
  const batch = state.importIndex;
  const material = batch?.materials.get(entry.fileName);
  return batch?.courseId === entry.courseId && material?.status !== 'removed' && sameExtractionVersion(entry, material) ? material : null;
}

function updateImportIndex(entry, status, detail) {
  const material = trackedImportMaterial(entry);
  if (!material) return;
  Object.assign(material, { status, detail });
  renderImportIndex();
}

async function retryImportIndex() {
  const batch = state.importIndex;
  if (!batch) return;
  for (const material of batch.materials.values()) {
    if (!canRetryIndex(material)) continue;
    material.status = 'queued';
    queueExtraction(material, true);
  }
  renderImportIndex();
  await drainExtractionQueue();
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

async function onConfirmImport({ useAI = false } = {}) {
  const target = els.importCourse.value;
  const newCourseName = target === NEW_COURSE ? els.importName.value.trim() : undefined;
  const queue = state.pending;
  const batch = queue.filter(({ status }) => status === 'ready');
  if (!batch.length || state.importAbort || (target === NEW_COURSE
    ? !newCourseName || newCourseName.length > 255 : !state.courses.some(({ id }) => id === target))) return;
  if (newCourseName && hasCourseNameConflict(newCourseName)) {
    renderImportDestination();
    els.importName.focus();
    return;
  }
  clearError();
  invalidateSearch();
  const controller = new AbortController();
  const { signal } = controller;
  state.importAbort = controller;
  state.importTarget = target;
  const redraw = () => { if (state.pending === queue) renderPending(); };
  const prepared = [];
  const files = [];
  let result;
  try {
    for (const [index, item] of batch.entries()) {
      signal.throwIfAborted();
      item.status = 'reading';
      if (state.pending === queue) setStatus(`${t('Reading…')} ${index + 1}/${batch.length}`);
      if (index === 0) redraw();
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
      if (queue === state.pending) setStatus(t('Saving files…'));
      result = await importFiles(state.backend, target === NEW_COURSE ? null : target, files, {
        signal, newCourseName, rejectDuplicateCourseName: true,
      });
      for (const [index, item] of prepared.entries()) {
        item.status = result.fileStatuses[index];
        item.file = null;
      }
    }
    if (queue === state.pending) {
      const unread = batch.length - files.length;
      setStatus(unread ? t('Files that could not be read: {count}.').replace('{count}', unread) : '');
    }
  } catch (error) {
    const cancelled = signal.aborted || error.name === 'ImportCancelled';
    const duplicate = !cancelled && error.name === 'DuplicateCourseName';
    for (const item of batch) {
      if (item.status !== 'readFailed') item.status = cancelled ? 'cancelled' : duplicate ? 'ready' : 'saveFailed';
    }
    if (state.pending === queue) {
      if (duplicate) {
        setStatus(t(DUPLICATE_COURSE_MESSAGE));
        try {
          await refreshCourses();
        } catch (refreshError) {
          if (state.pending === queue) showError(refreshError.message);
        }
        if (state.pending === queue && hasCourseNameConflict(newCourseName)) setStatus('');
      } else {
        setStatus(t(cancelled ? 'Import cancelled' : 'Save failed'));
        if (!cancelled) showError(error.message);
      }
    }
  } finally {
    state.importAbort = null;
    state.importTarget = null;
    renderPending();
  }
  if (result && !els.app.hidden) {
    const { courseId } = result;
    try {
      try { if (useAI) await lessonWorkspace.permit(courseId, true);
        else await lessonWorkspace.revoke(courseId); } catch(error) { showError(error.message); }
      if (newCourseName) await refreshCourses();
      if (els.app.hidden || !state.courses.some(({ id }) => id === courseId)) return;
      const current = queue === state.pending;
      if (current && state.importIndex?.courseId !== courseId) {
        state.importIndex = { courseId, saved: 0, materials: new Map() };
      }
      for (const { fileName, hash, activeHash, instanceId } of [...result.imported, ...result.reused]) {
        if (hash !== activeHash) continue;
        const entry = { courseId, fileName, activeHash, instanceId };
        if (current) state.importIndex.materials.set(fileName, { ...entry, status: 'queued' });
        queueExtraction(entry);
      }
      if (current) {
        state.importIndex.commit = result;
        state.importIndex.saved += result.count;
        renderImportCourses(courseId);
        await openCourse(courseId, { imported: true });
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
  state.importOrigin = null;
  state.importSuggestion = '';
  els.importName.value = '';
  clearImportIndex();
  renderImportCourses(NEW_COURSE);
  els.importChange.setAttribute('aria-expanded', 'false');
  setStatus('');
  renderPending();
}

// Candidates are always re-derived from persisted records for the
// currently displayed course, so a reload or course switch restores the
// exact same confirmation queue.
async function refreshCandidates() {
  const courseId = state.courseId;
  if (!courseId) {
    renderCandidates([]);
    return;
  }
  const candidates = await listPendingCandidates(state.backend, courseId);
  if (courseId === state.courseId) renderCandidates(candidates);
}

function renderCandidates(candidates) {
  const hadDecisionFocus = els.candidateList.contains(document.activeElement);
  state.candidates = candidates;
  els.candidateList.replaceChildren();
  els.candidateSummary.textContent = candidates.length
    ? t('Candidate versions: {count} pending review').replace('{count}', candidates.length)
    : t('Candidate versions');
  els.candidates.hidden = !candidates.length;
  if (!candidates.length) els.candidates.open = false;
  els.importReviewVersions.hidden = state.importIndex?.courseId !== state.courseId || !candidates.length;
  for (const c of candidates) {
    const li = document.createElement('li');
    li.className = 'candidate';
    li.innerHTML = `
      <div class="candidate-head">
        <span class="candidate-name" title="${esc(c.fileName)}">${esc(c.fileName)}</span>
        <span class="candidate-meta">${t('New version')} ${c.shortHash} &middot; ${fmtBytes(c.size)} &middot; ${t('Current version')} ${c.activeHash.slice(0, 12)}</span>
      </div>
      <button type="button" class="primary" data-file="${esc(c.fileName)}" data-hash="${c.hash}">${t('Use this version (confirm)')}</button>
      <button type="button" class="secondary" data-file="${esc(c.fileName)}">${t('Keep current active')}</button>`;
    li.querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => onCandidateDecision(c, Boolean(btn.dataset.hash)));
    });
    els.candidateList.append(li);
  }
  if (hadDecisionFocus) {
    const next = candidates.length ? els.candidateSummary : els.importOpen.hidden ? els.chooseFiles : els.importOpen;
    next.focus();
  }
}

async function onCandidateDecision({ courseId, fileName, hash }, activate) {
  if (courseId !== state.courseId) return;
  clearError();
  try {
    const updated = await applyCandidate(state.backend, courseId, fileName, hash, { keepCurrent: !activate });
    if (activate) {
      const previous = state.importIndex?.materials.get(fileName);
      if (previous?.courseId === courseId && !sameExtractionVersion(updated, previous)) updateImportIndex(previous, 'removed');
      queueExtraction(updated);
    }
    if (courseId !== state.courseId) {
      if (activate) await drainExtractionQueue();
      return;
    }
    if (activate) invalidateSearch();
    setStatus(activate
      ? t('Active version for “{file}” is now {hash}. Previous versions stay available.').replace('{hash}', hash.slice(0, 12)).replace('{file}', () => fileName)
      : t('Kept the current version of “{file}”. The candidate is available under Versions.').replace('{file}', () => fileName));
    await refreshCandidates();
    if (activate && courseId === state.courseId) await refreshLibrary();
    if (activate) await drainExtractionQueue();
  } catch (error) {
    if (courseId === state.courseId) showError(`${t('Could not save version decision')} · ${error.message}`);
  }
}

async function refreshSelectedCourse(courseId) {
  try {
    await refreshLibrary();
    if (courseId === state.courseId) await refreshCandidates();
  } catch (error) {
    if (courseId === state.courseId) showError(`Could not load course materials: ${error.message}`);
  }
}

async function onCourseSelectChange(preserveImport = false) {
  clearError();
  const courseId = els.courseSelect.value || null;
  if (courseId && !state.courses.some(({ id }) => id === courseId)) {
    els.courseSelect.value = state.courseId ?? '';
    return;
  }
  if (courseId !== state.courseId) {
    state.courseId = courseId;
    renderCandidates([]);
    if (preserveImport) renderImportIndex();
    else resetImportQueue();
  }
  await refreshSelectedCourse(courseId);
  renderPending();
}

const IS_REAL_BROWSER = typeof globalThis.window !== 'undefined' && typeof globalThis.document?.createTextNode === 'function';
const DEFAULT_DEMO_ACCOUNT = { email: 'example@123.com', password: '123', name: 'Example' };
const DEMO_CATALOG_KEY = 'lectureshelf:installed-examples:v1';
const DEMO_COURSES = [
  {
    id:'cs101',name:'CS101 · Algorithms & Data Structures',legacyName:'Sample Course · Structured Revision',
    materials:[
      ['Lecture 01 - Arrays, Hash Tables & Big-O.pdf','Lecture-01-Arrays-Hash-Tables-Big-O.pdf'],
      ['Lab 01 - Hashing & Two-Sum Practice.pdf','Lab-01-Hashing-Two-Sum-Practice.pdf'],
      ['Lecture 02 - Binary Search & Recursion.pdf','Lecture-02-Binary-Search-Recursion.pdf'],
    ],
  },
  {
    id:'logic101',name:'LOGIC101 · Introduction to Formal Logic',
    materials:[
      ['Lecture 01 - Propositions and Truth Tables.pdf','Logic-Lecture-01-Propositions-and-Truth-Tables.pdf'],
      ['Lab 01 - Arguments and Counterexamples.pdf','Logic-Lab-01-Arguments-and-Counterexamples.pdf'],
    ],
  },
];
const AUTH_ACCOUNTS_KEY = 'lectureshelf:demo-accounts:v1';
const AUTH_SESSION_KEY = 'lectureshelf:demo-session:v1';

function getAuthAccounts() {
  let saved = [];
  try {
    const raw = JSON.parse(localStorage.getItem(AUTH_ACCOUNTS_KEY) || '[]');
    if (Array.isArray(raw)) saved = raw.filter((item) => item?.email && item?.password);
  } catch {}
  const merged = new Map([[DEFAULT_DEMO_ACCOUNT.email.toLowerCase(), DEFAULT_DEMO_ACCOUNT]]);
  for (const item of saved) merged.set(String(item.email).trim().toLowerCase(), item);
  return merged;
}

function readAuthSession() {
  try {
    const parsed = JSON.parse(localStorage.getItem(AUTH_SESSION_KEY) || 'null');
    if (parsed?.email) return { email: String(parsed.email), name: String(parsed.name || 'Example') };
  } catch {}
  return null;
}

function saveAuthSession(session) {
  try { localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(session)); } catch {}
}

function clearAuthSession() {
  try { localStorage.removeItem(AUTH_SESSION_KEY); } catch {}
}

function setAuthError(message = '') {
  const errEl = $('auth-error');
  if (!errEl) return;
  errEl.textContent = message;
  errEl.hidden = !message;
}

function setAuthMode(mode = 'login') {
  state.authMode = mode === 'register' ? 'register' : 'login';
  const isReg = state.authMode === 'register';
  const loginTab = $('auth-tab-login');
  const regTab = $('auth-tab-register');
  const nameWrap = $('auth-name-wrap');
  const submitBtn = $('auth-submit');
  const emailEl = $('auth-email');
  const passEl = $('auth-password');
  if (loginTab) loginTab.setAttribute('aria-pressed', String(!isReg));
  if (regTab) regTab.setAttribute('aria-pressed', String(isReg));
  if (nameWrap) nameWrap.hidden = !isReg;
  if (submitBtn) submitBtn.textContent = t(isReg ? 'Create account' : 'Sign in');
  if (passEl) passEl.autocomplete = isReg ? 'new-password' : 'current-password';
  if (!isReg && emailEl && !emailEl.value.trim()) emailEl.value = DEFAULT_DEMO_ACCOUNT.email;
  if (!isReg && passEl && !passEl.value) passEl.value = DEFAULT_DEMO_ACCOUNT.password;
  setAuthError('');
}

async function enterWorkspaceAfterAuth(session, { autoSeed = false } = {}) {
  state.authSession = session;
  const gate = $('auth-gate');
  const userMenu = $('auth-user-menu');
  const userName = $('auth-user-name');
  if (gate) gate.hidden = true;
  els.app.hidden = false;
  if (userName) userName.textContent = session?.name || 'Example';
  if (userMenu) userMenu.hidden = false;
  const example = session?.email?.toLowerCase() === DEFAULT_DEMO_ACCOUNT.email;
  if (autoSeed && (example || state.courses.length === 0)) {
    await ensureDemoCourses({ open: !example, includeLogic: example });
  }
}

async function completeSignIn(account) {
  const session = { email: account.email, name: account.name || 'Example' };
  saveAuthSession(session);
  if (account.email.toLowerCase() === DEFAULT_DEMO_ACCOUNT.email) showView('courses');
  await enterWorkspaceAfterAuth(session, { autoSeed: true });
  showToast(t('Signed in as {name}').replace('{name}', () => session.name));
}

function signOut() {
  lessonWorkspace.clearGeneralChat();
  clearAuthSession();
  state.authSession = null;
  els.app.hidden = true;
  const userMenu = $('auth-user-menu');
  const gate = $('auth-gate');
  if (userMenu) userMenu.hidden = true;
  if (gate) gate.hidden = false;
  const emailEl = $('auth-email');
  const passEl = $('auth-password');
  if (emailEl) emailEl.value = DEFAULT_DEMO_ACCOUNT.email;
  if (passEl) passEl.value = DEFAULT_DEMO_ACCOUNT.password;
  setAuthMode('login');
  showToast(t('Signed out'));
}

async function init() {
  try {
    state.backend = await createIndexedDBBackend({
      onVersionChange() {
        state.extractionQueue.clear();
        state.extractAbort?.abort();
        resetImportQueue();
        invalidateSearch();
        resetStudyWorkspace(null);
        els.app.hidden = true;
        showError(t('Local storage changed in another tab. Reload this page to continue. Your saved courses are kept.'));
      },
    });
    await refreshCourses();
    await refreshLibrary();
    await refreshCandidates();
    if (IS_REAL_BROWSER) {
      const session = readAuthSession();
      if (session) {
        await enterWorkspaceAfterAuth(session, { autoSeed: true });
      } else {
        const gate = $('auth-gate');
        if (gate) gate.hidden = false;
        setAuthMode('login');
      }
    } else {
      els.app.hidden = false;
    }
  } catch (error) {
    showError(error.name === 'BlockedError' ? t('Close other LectureShelf tabs, then reload this page.')
      : `${t('Local storage is unavailable in this browser.')} ${error.message}`);
  } finally {
    $('workspace-loading').hidden = true;
  }
}

function findDemoCourse(preset) {
  const names = [preset.name,preset.legacyName].filter(Boolean).flatMap(name=>['en','ms','zh'].map(lang=>workspaceText(name,lang)));
  return state.courses.find(({name})=>names.includes(name));
}

function installedDemoIds() {
  try {
    const ids = JSON.parse(localStorage.getItem(DEMO_CATALOG_KEY) ?? '[]');
    return new Set(Array.isArray(ids)?ids:[]);
  } catch { return new Set(); }
}

async function importDemoCourse(preset) {
  const files = await Promise.all(preset.materials.map(async ([name,asset])=>{
    const response = await fetch(`/samples/demo-course/${asset}`);
    if (!response.ok) throw new Error(`Failed to fetch sample (${response.status})`);
    return {name,bytes:new Uint8Array(await response.arrayBuffer())};
  }));
  if (els.app.hidden) return null;
  let result;
  try {
    result=await importFiles(state.backend,null,files,{newCourseName:preset.name,rejectDuplicateCourseName:true});
  } catch (error) {
    if (error.name !== 'DuplicateCourseName') throw error;
    await refreshCourses();
    return findDemoCourse(preset)?.id ?? null;
  }
  await refreshCourses();
  for (const {fileName,hash,activeHash,instanceId} of [...result.imported,...result.reused]) {
    if (hash===activeHash) queueExtraction({courseId:result.courseId,fileName,activeHash,instanceId});
  }
  return result.courseId;
}

let preparedDemoNotes;
async function prepareDemoProgress(courseId,reset=false){
  const map=await buildCourseMap(state.backend,courseId);
  preparedDemoNotes??=fetch('/samples/demo-course/prepared-analysis.json').then(response=>response.ok?response.json():{}).catch(()=>({}));
  if(await seedDemoProgress({storage:courseAIStorage,map,language:state.language,reset,prepared:await preparedDemoNotes,
    loadPages:({courseId,fileName,hash})=>listExtractedPages(state.backend,courseId,fileName,hash)})){
    await lessonWorkspace.reloadSavedCourse(courseId);
  }
}

async function ensureDemoCourses({ open = true, includeLogic = true, triggerBtn = null } = {}) {
  if (state.loadingSample || state.importAbort || !state.backend) return;
  const installed = installedDemoIds();
  state.loadingSample = true;
  const prevBtnText = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = t('Setting up demo course…');
  }
  try {
    let first = null, added = false;
    for (const preset of includeLogic ? DEMO_COURSES : DEMO_COURSES.slice(0,1)) {
      const existing = findDemoCourse(preset);
      if (existing) {
        first ??= existing.id;
        installed.add(preset.id);
        continue;
      }
      // Refresh adds newly introduced demos once, while an explicit Example action can restore a removed demo.
      if ((!triggerBtn && installed.has(preset.id)) || els.app.hidden) continue;
      try {
        const id = await importDemoCourse(preset);
        if (!id) continue;
        first ??= id;
        added = true;
        installed.add(preset.id);
      } catch (error) { showError(error.message); }
    }
    try { localStorage.setItem(DEMO_CATALOG_KEY,JSON.stringify([...installed])); } catch {}
    if (open && first && !els.app.hidden) await openCourse(first,{imported:added});
    await drainExtractionQueue();
    if(state.authSession?.email?.toLowerCase()===DEFAULT_DEMO_ACCOUNT.email){
      for(const preset of DEMO_COURSES){
        const course=findDemoCourse(preset);
        if(course)await prepareDemoProgress(course.id);
      }
    }
    if (added) showToast(t('Sample course ready'));
  } catch (error) {
    showError(error.message);
  } finally {
    state.loadingSample = false;
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = prevBtnText || t('Try sample course');
    }
  }
}

async function trySampleCourse(triggerBtn) {
  return ensureDemoCourses({ open: true, triggerBtn });
}

els.language.value = state.language;
if (document.documentElement) document.documentElement.lang = state.language;
for (const [node, copy] of staticCopy) node.textContent = t(copy);
els.importName.placeholder = t('e.g. COMP2042 Software Engineering');
els.searchQuery.placeholder = t('Type to search instantly across all indexed materials…');
showView('courses');
for (const [view, { button }] of Object.entries(views)) {
  button.addEventListener('click', () => {
    const currentView = els.app.dataset.view;
    if (view === 'import' && (currentView === 'courses' || !state.pending.length && !state.importIndex)) {
      openImport(currentView === 'study' ? state.courseId : null);
    } else showView(view);
  });
}
function openImport(courseId = null) {
  if (!state.importAbort) {
    const fresh = !state.pending.length || hasCompletedImport() || Boolean(state.importIndex);
    if (fresh) resetImportQueue();
    if (fresh || state.importOrigin !== courseId) {
      state.importOrigin = courseId;
      renderImportCourses(courseId ?? NEW_COURSE);
      els.importChange.setAttribute('aria-expanded', 'false');
    }
    renderImportDestination();
  }
  showView('import');
  $('import-heading').focus();
}
$('add-materials').addEventListener('click', () => openImport());
els.courseAddMaterials.addEventListener('click', () => openImport(state.courseId));
$('course-navigation-toggle').addEventListener('click', () => {
  const toggle = $('course-navigation-toggle');
  toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
});
$('course-search-shortcut').addEventListener('click', () => {
  if (els.searchSection.hidden) return;
  renderSearchSuggestions();
  if (!els.searchDialog.open) els.searchDialog.showModal();
  els.searchQuery.focus();
});
function closeCourseSearch() {
  clearTimeout(state.searchDebounce);
  state.searchDebounce = null;
  els.searchDialog.close();
  $('course-search-shortcut').focus();
}
$('course-search-close').addEventListener('click', closeCourseSearch);
els.searchDialog.addEventListener('cancel', event => {
  event.preventDefault();
  closeCourseSearch();
});
els.courseSelect.addEventListener('change', () => onCourseSelectChange());
els.searchForm.addEventListener('submit', onSearchSubmit);
els.searchQuery.addEventListener('input', () => {
  invalidateSearch();
  if (els.searchDialog.open && els.searchQuery.value.trim().length >= 2) {
    state.searchDebounce = setTimeout(() => { void runSearch(); }, 180);
    state.searchDebounce.unref?.();
  }
});
els.searchVersion.addEventListener('change', () => invalidateSearch());
els.searchMode.addEventListener('change', () => invalidateSearch());
els.fileInput.addEventListener('change', () => queueFiles(els.fileInput.files));
els.folderInput.addEventListener('change', () => queueFiles(els.folderInput.files));
els.chooseFiles.addEventListener('click', () => els.fileInput.click());
els.chooseFolder.addEventListener('click', () => els.folderInput.click());
els.chooseFolder.hidden = !('webkitdirectory' in els.folderInput);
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
els.importConfirm.addEventListener('click', () => onConfirmImport());
els.importConfirmAI.addEventListener('click', () => onConfirmImport({ useAI: true }));
els.importChange.addEventListener('click', () => {
  const opening = els.importTargetChoice.hidden;
  els.importChange.setAttribute('aria-expanded', String(opening));
  renderImportDestination();
  if (opening) els.importCourse.focus();
});
els.importCourse.addEventListener('change', () => {
  els.importChange.setAttribute('aria-expanded', 'false');
  renderImportDestination();
  (els.importNameLabel.hidden ? els.importChange : els.importName).focus();
});
els.importName.addEventListener('input', () => {
  state.importSuggestion = null;
  renderImportDestination();
});
els.importCancel.addEventListener('click', onCancelImport);
els.importOpen.addEventListener('click', () => state.importIndex && openCourse(state.importIndex.courseId));
els.importReturn.addEventListener('click', () => {
  showView('import');
  els.importRetry.focus();
});
els.importReviewVersions.addEventListener('click', () => {
  if (els.importReviewVersions.hidden) return;
  showView('import');
  els.candidates.open = true;
  els.candidateSummary.focus();
});
els.candidates.addEventListener('toggle', () => {
  els.importReviewVersions.setAttribute('aria-expanded', String(els.candidates.open));
});
els.importRetryIndex.addEventListener('click', retryImportIndex);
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
    language: state.language, materialRevision: state.courseMap?.materialRevision, selection: state.tutorSelection,
    selectedRef: state.selectedConcept, contextReady: state.readerTarget?.contextReady,
  }),
  appendReferenceActions,
  locationText,
  renderMockChapters,
  t,
});

els.conceptAsk.addEventListener('click', focusQuestion);
els.studyFiles.addEventListener('click', () => setStudyMode('files'));
els.studyTopics.addEventListener('click', () => setStudyMode('topics'));
$('course-analysis-start').addEventListener('click', analyzeCourse);
els.studyMaterialQuery.addEventListener('input', renderStudyFiles);
els.studyMaterialSort.addEventListener('change', renderStudyFiles);
$('open-tutor').addEventListener('click', () => lessonWorkspace.focusAssistant());
$('import-feedback-dismiss')?.addEventListener?.('click', clearImportIndex);
$('progress-export-sheet')?.addEventListener?.('click', () => {
  const md = lessonWorkspace.buildStudySheet?.();
  if (!md) return;
  const course = state.courses.find(({ id }) => id === state.courseId);
  const slug = (courseLabel(course) || 'course').replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'course';
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${slug}-study-sheet.md`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(t('Study sheet exported'));
});

function savedPreviewInvite() {
  const fromDialog = $('ai-settings-invite')?.value?.trim?.() || '';
  const fromBot = $('lesson-ai-invite')?.value?.trim?.() || '';
  if (fromDialog) return fromDialog;
  if (fromBot) return fromBot;
  try { return sessionStorage.getItem('lectureshelf:preview-access') || ''; } catch { return ''; }
}

function updateAIStatus(aiState) {
  state.aiStatus = aiState;
  const pill = $('ai-status-pill');
  const label = $('ai-status-label');
  const banner = $('ai-settings-banner');
  const summary = $('ai-settings-summary');
  const localTip = $('ai-settings-local-tip');
  if (pill) pill.dataset.aiState = aiState;
  if (banner) banner.dataset.aiState = aiState;
  const labelKey = aiState === 'ready' ? 'AI Ready' : aiState === 'invite' ? 'Access code' : aiState === 'checking' ? 'Checking AI…' : 'Local mode';
  const summaryKey = aiState === 'ready'
    ? 'Connected to ILMU AI. Automatic course notes, Q&A, and practice quizzes are ready.'
    : aiState === 'invite'
      ? 'This server requires an access code to use AI features. Enter it below to unlock AI notes and Q&A.'
      : 'Running in local offline mode. PDF/Word/PPT/Markdown reading, instant search, and originals work privately on your device. Start with ILMU API configured to enable AI.';
  if (label) label.textContent = t(labelKey);
  if (pill) {
    pill.title = t('AI Settings');
    pill.setAttribute('aria-label', `${t('AI Settings')} · ${t(labelKey)}`);
  }
  if (summary) summary.textContent = t(summaryKey);
  if (localTip) localTip.hidden = aiState !== 'local';
}

async function probeAIConnection(explicitInvite = null) {
  const inviteInput = $('ai-settings-invite');
  const botInvite = $('lesson-ai-invite');
  const feedback = $('ai-settings-feedback');
  const code = explicitInvite !== null ? explicitInvite.trim() : savedPreviewInvite();
  if (explicitInvite !== null) {
    if (botInvite) botInvite.value = code;
    if (inviteInput) inviteInput.value = code;
    try {
      if (code) sessionStorage.setItem('lectureshelf:preview-access', code);
      else sessionStorage.removeItem('lectureshelf:preview-access');
    } catch {}
  }
  updateAIStatus('checking');
  if (feedback) feedback.textContent = '';
  try {
    if (!code) {
      await fetch(LOCAL_STUDY_SESSION, { method: 'POST', credentials: 'same-origin', redirect: 'error' }).catch(() => null);
    }
    const headers = { 'Content-Type': 'application/json', ...(code && { 'X-Tutor-Invite': code }) };
    const response = await fetch(ORGANIZATION_READINESS_API, {
      method: 'POST', headers, cache: 'no-store', redirect: 'error', credentials: 'same-origin',
    });
    if (response.ok) {
      const payload = await response.json().catch(() => null);
      if (payload?.status === 'ready') {
        updateAIStatus('ready');
        if (explicitInvite !== null) {
          if (feedback) feedback.textContent = t('Connection verified! AI is ready.');
          showToast(t('Connection verified! AI is ready.'));
          lessonWorkspace.clearWaiting(state.courseId);
        }
        return 'ready';
      }
    }
    const body = await response.json().catch(() => null);
    if (response.status === 403 || body?.reason === 'invite') {
      updateAIStatus('invite');
      if (explicitInvite !== null && feedback) {
        feedback.textContent = t('Access code rejected. Please check and try again.');
      }
      return 'invite';
    }
    updateAIStatus('local');
    if (explicitInvite !== null && feedback) {
      feedback.textContent = t('Could not reach AI endpoint. Local reading and search remain available.');
    }
    return 'local';
  } catch {
    updateAIStatus('local');
    if (explicitInvite !== null && feedback) {
      feedback.textContent = t('Could not reach AI endpoint. Local reading and search remain available.');
    }
    return 'local';
  }
}

function openAISettings() {
  const dialog = $('ai-settings-dialog');
  if (!dialog || typeof dialog.showModal !== 'function') return;
  const inviteInput = $('ai-settings-invite');
  if (inviteInput) {
    inviteInput.placeholder = t('Enter preview or server access code');
    inviteInput.value = savedPreviewInvite();
  }
  const feedback = $('ai-settings-feedback');
  if (feedback) feedback.textContent = '';
  if (!dialog.open) dialog.showModal();
  void probeAIConnection();
}

$('ai-status-pill')?.addEventListener?.('click', openAISettings);
$('lesson-bot-settings')?.addEventListener?.('click', openAISettings);
$('ai-settings-close')?.addEventListener?.('click', () => $('ai-settings-dialog')?.close?.());
$('ai-settings-form')?.addEventListener?.('submit', (event) => {
  event.preventDefault();
  void probeAIConnection($('ai-settings-invite')?.value ?? '');
});

if (IS_REAL_BROWSER) {
  void probeAIConnection();
}

$('auth-tab-login')?.addEventListener?.('click', () => setAuthMode('login'));
$('auth-tab-register')?.addEventListener?.('click', () => setAuthMode('register'));
$('auth-sign-out')?.addEventListener?.('click', signOut);
$('auth-demo-quick')?.addEventListener?.('click', () => completeSignIn(DEFAULT_DEMO_ACCOUNT));
$('auth-form')?.addEventListener?.('submit', (event) => {
  event.preventDefault();
  setAuthError('');
  const email = $('auth-email')?.value?.trim?.() || '';
  const password = $('auth-password')?.value || '';
  const displayName = $('auth-name')?.value?.trim?.() || '';
  if (!email || !password) {
    setAuthError(t('Please enter a valid email and password.'));
    return;
  }
  const accounts = getAuthAccounts();
  const key = email.toLowerCase();
  if (state.authMode === 'register') {
    if (accounts.has(key)) {
      setAuthError(t('Account already exists. Please sign in.'));
      return;
    }
    const created = { email, password, name: displayName || email.split('@')[0] || 'Example' };
    try {
      const existing = [...accounts.values()].filter((item) => item.email.toLowerCase() !== DEFAULT_DEMO_ACCOUNT.email.toLowerCase());
      existing.push(created);
      localStorage.setItem(AUTH_ACCOUNTS_KEY, JSON.stringify(existing));
    } catch {}
    void completeSignIn(created);
    return;
  }
  const found = accounts.get(key);
  if (!found || found.password !== password) {
    setAuthError(t('Invalid email or password.'));
    return;
  }
  void completeSignIn(found);
});

$('hero-import').addEventListener('click', () => openImport(null));
for (const id of ['hero-try-sample', 'import-try-sample', 'study-empty-sample', 'progress-empty-sample']) {
  const button = $(id);
  button?.addEventListener?.('click', () => trySampleCourse(button));
}
for (const id of ['study-empty-import', 'progress-empty-import']) {
  $(id)?.addEventListener?.('click', () => openImport(null));
}
globalThis.addEventListener?.('keydown', (event) => {
  if (els.app.hidden || els.app.dataset.view !== 'study') return;
  if ((event.ctrlKey || event.metaKey) && String(event.key).toLowerCase() === 'k' && !els.searchSection.hidden) {
    event.preventDefault();
    renderSearchSuggestions();
    if (!els.searchDialog.open) els.searchDialog.showModal();
    els.searchQuery.focus();
    return;
  }
  if (!els.reader.hidden && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    const tag = event.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const nav = els.readerControls.querySelector?.(`[data-reader-nav="${event.key === 'ArrowLeft' ? 'prev' : 'next'}"]`);
    if (nav && !nav.disabled) {
      event.preventDefault();
      nav.click();
    }
  }
});
els.language.addEventListener('change', async () => {
  if (!TUTOR_LANGUAGES.includes(els.language.value) || els.language.value === state.language) return;
  state.language = els.language.value;
  try { localStorage.setItem('lectureshelf:ui-language',state.language); } catch {}
  if (document.documentElement) document.documentElement.lang = state.language;
  for (const [node, copy] of staticCopy) node.textContent = t(copy);
  els.importName.placeholder = t('e.g. COMP2042 Software Engineering');
  els.searchQuery.placeholder = t('Type to search instantly across all indexed materials…');
  if ($('ai-settings-invite')) $('ai-settings-invite').placeholder = t('Enter preview or server access code');
  setAuthMode(state.authMode);
  updateAIStatus(state.aiStatus);
  if (els.searchDialog.open) renderSearchSuggestions();
  setStudyMode(els.studyFiles.getAttribute('aria-pressed') === 'true' ? 'files' : 'topics');
  lessonWorkspace.render();
  lessonWorkspace.renderProgress();
  renderCandidates(state.candidates);
  renderTutorContext();
  resetTutor(state.courseId);
  renderOrganizationPreview();
  renderCourseChoices();
  if (!state.backend) return;
  try {
    await refreshLibrary();
  } catch (error) {
    showError(error.message);
  }
});

init();
