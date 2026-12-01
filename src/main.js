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
  ensureCourse,
  getActiveBytes,
  getVersionBytes,
  importFiles,
  listCourses,
  listCourseEntries,
  listPendingCandidates,
  listVersions,
} from './shelf-import.mjs';

const $ = (id) => document.getElementById(id);
const els = {
  app: $('app'),
  appError: $('app-error'),
  buildId: $('build-id'),
  courseForm: $('course-form'),
  courseName: $('course-name'),
  courseSelect: $('course-select'),
  fileInput: $('file-input'),
  pendingFiles: $('pending-files'),
  importConfirm: $('import-confirm'),
  importCancel: $('import-cancel'),
  importStatus: $('import-status'),
  candidates: $('candidates'),
  candidateList: $('candidate-list'),
  library: $('library'),
  entryList: $('entry-list'),
};

const state = {
  backend: null,
  courses: [],
  courseId: null,
  libraryRequest: 0,
  pending: [],
  selectionId: 0,
  importAbort: null,
};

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

async function readPendingFiles(fileList) {
  // Read bytes now, before the transaction: importFiles stores exactly
  // these bytes and never re-reads the File objects.
  const out = [];
  for (const file of fileList) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    out.push({ name: file.name, bytes });
  }
  return out;
}

async function refreshCourses() {
  state.courses = await listCourses(state.backend);
  const prev = state.courseId;
  els.courseSelect.replaceChildren();
  if (state.courses.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'no course yet \u2014 create one above';
    els.courseSelect.append(opt);
    els.courseSelect.disabled = true;
    state.courseId = null;
  } else {
    els.courseSelect.disabled = false;
    for (const course of state.courses) {
      const opt = document.createElement('option');
      opt.value = course.id;
      opt.textContent = course.name;
      els.courseSelect.append(opt);
    }
    const kept = state.courses.find((c) => c.id === prev);
    state.courseId = kept ? kept.id : state.courses[0].id;
    els.courseSelect.value = state.courseId;
  }
}

async function refreshLibrary() {
  const courseId = state.courseId;
  const request = ++state.libraryRequest;
  els.entryList.replaceChildren();
  els.library.hidden = true;
  if (!courseId) return;
  const entries = await listCourseEntries(state.backend, courseId);
  if (request !== state.libraryRequest || courseId !== state.courseId) return;
  for (const entry of entries) {
    const li = document.createElement('li');
    li.className = 'entry';
    li.innerHTML = `
      <div class="entry-head">
        <span class="entry-name" title="${esc(entry.fileName)}">${esc(entry.fileName)}</span>
        <button type="button" class="download secondary" data-file="${esc(entry.fileName)}">Get active original</button>
        <button type="button" class="versions-toggle secondary" data-file="${esc(entry.fileName)}" aria-expanded="false">Versions (${entry.versions.length})</button>
      </div>
      <ul class="version-list" hidden></ul>`;
    els.entryList.append(li);
    li.querySelector('.download').addEventListener('click', () => downloadOriginal(entry));
    const toggle = li.querySelector('.versions-toggle');
    toggle.addEventListener('click', () => toggleVersions(li, entry, toggle));
  }
  els.library.hidden = entries.length === 0;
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

async function downloadOriginal({ courseId, fileName }, hash = null) {
  if (courseId !== state.courseId) return;
  clearError();
  try {
    const bytes = hash
      ? await getVersionBytes(state.backend, courseId, fileName, hash)
      : await getActiveBytes(state.backend, courseId, fileName);
    if (courseId === state.courseId) download(bytes, fileName, hash);
  } catch (error) {
    if (courseId === state.courseId) showError(`Could not retrieve original: ${error.message}`);
  }
}

async function toggleVersions(li, entry, toggle) {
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
    if (entry.courseId !== state.courseId || listEl.hidden) return;
    listEl.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    showError(`Could not retrieve versions: ${error.message}`);
    return;
  }
  if (entry.courseId !== state.courseId || listEl.hidden) return;
  listEl.replaceChildren();
  for (const v of versions) {
    const active = v.hash === entry.activeHash;
    const liV = document.createElement('li');
    liV.className = `version${active ? ' active' : ''}`;
    liV.innerHTML = `
      <span class="version-meta">${active ? 'active' : 'kept'} &middot; ${v.hash.slice(0, 12)} &middot; ${fmtBytes(v.size)}</span>
      <button type="button" class="secondary" data-hash="${v.hash}">Get this version</button>`;
    liV.querySelector('button').addEventListener('click', () => downloadOriginal(entry, v.hash));
    listEl.append(liV);
  }
}

function renderPending() {
  els.pendingFiles.replaceChildren();
  if (state.pending.length === 0) {
    els.pendingFiles.hidden = true;
    els.importConfirm.disabled = true;
    return;
  }
  const names = state.pending.map((f) => esc(f.name)).join(', ');
  els.pendingFiles.textContent = `Ready to import ${state.pending.length} file(s): ${names}`;
  els.pendingFiles.hidden = false;
  els.importConfirm.disabled = state.courseId === null || state.importAbort !== null;
}

async function onFileChange() {
  const selectionId = ++state.selectionId;
  clearError();
  state.pending = [];
  renderPending();
  const files = Array.from(els.fileInput.files ?? []);
  if (files.length === 0) return;
  try {
    const pending = await readPendingFiles(files);
    if (selectionId !== state.selectionId) return;
    state.pending = pending;
    renderPending();
  } catch (error) {
    if (selectionId !== state.selectionId) return;
    showError(`Could not read the selected files: ${error.message}`);
  }
}

function setStatus(text) {
  els.importStatus.textContent = text;
}

async function onConfirmImport() {
  if (!state.courseId || state.pending.length === 0 || state.importAbort) return;
  clearError();
  const selectionId = state.selectionId;
  els.importConfirm.disabled = true;
  els.importCancel.hidden = false;
  state.importAbort = new AbortController();
  setStatus(`Importing ${state.pending.length} file(s)\u2026`);
  try {
    const result = await importFiles(state.backend, state.courseId, state.pending, {
      signal: state.importAbort.signal,
    });
    const parts = [`${result.count} file(s) processed`];
    if (result.imported.length) parts.push(`${result.imported.length} new`);
    if (result.reused.length) parts.push(`${result.reused.length} deduped`);
    if (result.candidates.length) parts.push(`${result.candidates.length} candidate version(s) awaiting confirmation`);
    setStatus(parts.join(' \u00b7 '));
    if (selectionId === state.selectionId) {
      els.fileInput.value = '';
      state.pending = [];
      renderPending();
    }
    await refreshLibrary();
    await refreshCandidates();
  } catch (error) {
    setStatus('');
    if (error && error.name === 'ImportCancelled') {
      setStatus('Import cancelled. Nothing was written.');
    } else {
      showError(`Import failed and was rolled back: ${error.message}`);
    }
  } finally {
    state.importAbort = null;
    els.importCancel.hidden = true;
    renderPending();
  }
}

function onCancelImport() {
  if (state.importAbort) state.importAbort.abort();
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
      <button type="button" class="primary" data-file="${esc(c.fileName)}" data-hash="${c.hash}">Use this version (confirm)</button>
      <button type="button" class="secondary" data-file="${esc(c.fileName)}">Keep current active</button>`;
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
    await applyCandidate(state.backend, courseId, fileName, hash, { keepCurrent: !activate });
    if (courseId !== state.courseId) return;
    setStatus(activate
      ? `Active version for "${fileName}" is now ${hash.slice(0, 12)}. Old versions stay retrievable.`
      : `Kept current active version for "${fileName}". The candidate stays retrievable under Versions.`);
    await refreshCandidates();
    if (activate && courseId === state.courseId) await refreshLibrary();
  } catch (error) {
    showError(`Could not save version decision: ${error.message}`);
  }
}

async function onCourseSubmit(ev) {
  ev.preventDefault();
  clearError();
  const name = els.courseName.value;
  if (!name || !name.trim()) return;
  try {
    const { courseId } = await ensureCourse(state.backend, name);
    els.courseName.value = '';
    await refreshCourses();
    state.courseId = courseId;
    els.courseSelect.value = courseId;
    await refreshLibrary();
    await refreshCandidates();
    renderPending();
  } catch (error) {
    showError(`Could not select/create course: ${error.message}`);
  }
}

async function onCourseSelectChange() {
  clearError();
  state.courseId = els.courseSelect.value || null;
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
    state.backend = await createIndexedDBBackend();
    await refreshCourses();
    await refreshLibrary();
    await refreshCandidates();
    els.app.hidden = false;
  } catch (error) {
    showError(`Local storage is unavailable in this browser: ${error.message}`);
  }
}

els.courseForm.addEventListener('submit', onCourseSubmit);
els.courseSelect.addEventListener('change', onCourseSelectChange);
els.fileInput.addEventListener('change', onFileChange);
els.importConfirm.addEventListener('click', onConfirmImport);
els.importCancel.addEventListener('click', onCancelImport);

init();
