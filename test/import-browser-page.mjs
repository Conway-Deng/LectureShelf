import {
  applyCandidate, ensureCourse, getActiveBytes, getVersionBytes, importFiles, listCourses, listPendingCandidates,
} from '/assets/shelf-import.mjs';
import { createIndexedDBBackend } from '/assets/shelf-indexeddb.mjs';
import { blobKeyFor, sha256Hex } from '/assets/shelf-core.mjs';

const passed = [];

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitFor(description, condition) {
  for (let i = 0; i < 250; i++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function testVersionListVisibility() {
  const frame = document.querySelector('iframe');
  const page = () => frame.contentDocument;
  const el = (id) => page().getElementById(id);
  await waitFor('app initialization', () => el('app')?.hidden === false);
  const win = frame.contentWindow;
  const courseName = 'Version list visibility test';
  el('course-name').value = courseName;
  el('course-form').requestSubmit();
  await waitFor('course creation', () => el('course-select').selectedOptions[0]?.textContent === courseName);
  const files = new win.DataTransfer();
  files.items.add(new win.File(['first'], 'visible.txt'));
  files.items.add(new win.File(['second'], 'visible.txt'));
  el('file-input').files = files.files;
  el('file-input').dispatchEvent(new win.Event('change'));
  const confirm = el('import-confirm');
  await waitFor('selection ready', () => !confirm.disabled);
  confirm.dispatchEvent(new win.Event('click'));
  await waitFor('import to finish', () => el('entry-list').textContent.includes('visible.txt'));
  await waitFor('candidate to appear', () => !el('candidates').hidden);
  const oldRow = [...el('entry-list').children].find((li) => li.textContent.includes('visible.txt'));
  check(oldRow, 'No entry row was rendered before the candidate was confirmed');
  el('candidate-list').querySelector('button.primary').click();
  await waitFor('the entry row to be re-rendered', () => {
    const row = [...el('entry-list').children].find((li) => li.textContent.includes('visible.txt'));
    return Boolean(row) && row !== oldRow && row.isConnected && !oldRow.isConnected;
  });
  check(el('candidates').hidden, 'The candidate panel stayed visible after confirmation');
  const entry = [...el('entry-list').children].find((li) => li.textContent.includes('visible.txt'));
  const toggle = entry.querySelector('.versions-toggle');
  const listEl = entry.querySelector('.version-list');
  const style = () => win.getComputedStyle(listEl);
  check(style().display === 'none' && toggle.getAttribute('aria-expanded') === 'false', 'A collapsed version list is rendered');
  toggle.click();
  await waitFor('versions to load', () => listEl.children.length > 0);
  check(style().display !== 'none' && toggle.getAttribute('aria-expanded') === 'true', 'An expanded version list is not rendered');
  const oldVersion = [...listEl.children].find((li) => li.classList.contains('version') && !li.classList.contains('active'));
  check(oldVersion, 'No non-active version row was rendered');
  const versionButton = oldVersion.querySelector('button');
  const expected = new TextEncoder().encode('first');
  const createObjectURL = win.URL.createObjectURL;
  let captured;
  try {
    win.URL.createObjectURL = (blob) => {
      captured = blob;
      return createObjectURL.call(win.URL, blob);
    };
    versionButton.click();
    await waitFor('the old version download blob to be captured', () => captured !== undefined);
    const bytes = new Uint8Array(await captured.arrayBuffer());
    check(bytes.length === expected.length && bytes.every((byte, i) => byte === expected[i]),
      'The old version download did not produce the original "first" bytes');
  } finally {
    win.URL.createObjectURL = createObjectURL;
  }
  toggle.click();
  await waitFor('list to collapse', () => listEl.hidden);
  check(style().display === 'none' && toggle.getAttribute('aria-expanded') === 'false', 'A recollapsed version list is still rendered');
}

async function testLatestSelection() {
  const frame = document.querySelector('iframe');
  const page = () => frame.contentDocument;
  const el = (id) => page().getElementById(id);
  await waitFor('app initialization', () => el('app')?.hidden === false);
  const win = frame.contentWindow;
  el('course-name').value = 'Selection test';
  el('course-form').requestSubmit();
  await waitFor('course creation', () => el('course-select').selectedOptions[0]?.textContent === 'Selection test');

  let finishSlowRead;
  const readFile = win.File.prototype.arrayBuffer;
  win.File.prototype.arrayBuffer = function () {
    if (this.name === 'slow.txt') {
      return new Promise((resolve) => { finishSlowRead = () => resolve(readFile.call(this)); });
    }
    return readFile.call(this);
  };
  function select(name) {
    const files = new win.DataTransfer();
    files.items.add(new win.File([name], name));
    el('file-input').files = files.files;
    el('file-input').dispatchEvent(new win.Event('change'));
  }
  const confirm = el('import-confirm');
  select('old.txt');
  await waitFor('first selection to be ready', () => !confirm.disabled);
  select('slow.txt');
  check(confirm.disabled && el('pending-files').hidden, 'A replacement read left the earlier selection ready');
  confirm.dispatchEvent(new win.Event('click'));
  select('latest.txt');
  await waitFor('latest selection to be ready', () => !confirm.disabled);
  finishSlowRead();
  await new Promise((resolve) => setTimeout(resolve, 30));
  check(el('pending-files').textContent.includes('latest.txt'), 'A late read replaced the latest selection');
  confirm.click();
  await waitFor('latest selection to be imported', () => el('entry-list').textContent.includes('latest.txt'));
  check(el('entry-list').children.length === 1, 'A stale selection was imported');
}

async function snapshot(backend) {
  const stores = ['courses', 'entries', 'versions', 'blobs'];
  const tx = backend.transaction(stores);
  const records = await Promise.all(stores.map((store) => tx.getAll(store)));
  await tx.done;
  return JSON.stringify(records);
}

async function testIndexedDBRecovery() {
  const options = { dbName: 'import-recovery' };
  let backend = await createIndexedDBBackend(options);
  async function reopen() {
    backend.close();
    backend = await createIndexedDBBackend(options);
  }
  const { courseId: a } = await ensureCourse(backend, 'A');
  const { courseId: b } = await ensureCourse(backend, 'B');
  const file = (data, name = 'notes.txt') => ({ name, bytes: Uint8Array.from(data) });
  const first = file([0, 255, 17]);
  const shared = file([33, 0, 180]);
  const dismissed = file([12, 0, 16]);
  const other = file([65, 250]);
  const sharedHash = await sha256Hex(shared.bytes);
  const dismissedHash = await sha256Hex(dismissed.bytes);
  const firstHash = await sha256Hex(first.bytes);
  const before = await importFiles(backend, a, [first, first, file(first.bytes, 'copy.txt'), shared, dismissed]);
  await importFiles(backend, b, [other, shared]);
  check(before.reused.length === 1, 'The repeated version was not deduplicated');
  await reopen();
  const courses = await listCourses(backend);
  check(courses.map((course) => course.id).join() === [a, b].join(), 'Course identities changed after reopen');
  const reopened = JSON.parse(await snapshot(backend));
  check(reopened[3].length === 5, 'Originals were not deduplicated within each course');
  const pending = async (course) => (await listPendingCandidates(backend, course)).map(({ hash }) => hash);
  check((await pending(a)).join() === [sharedHash, dismissedHash].join(), 'A candidate queue changed after reopen');
  check((await pending(b)).join() === sharedHash, 'B candidate queue changed after reopen');
  const sameBytes = (actual, expected) => actual.length === expected.length && actual.every((byte, i) => byte === expected[i]);
  check(sameBytes(await getActiveBytes(backend, a, first.name), first.bytes), 'A active original changed after reopen');
  await applyCandidate(backend, a, first.name, dismissedHash, { keepCurrent: true });
  await applyCandidate(backend, a, first.name, sharedHash);
  await reopen();
  check((await pending(a)).length === 0, 'A resolved candidate reappeared');
  check((await pending(b)).join() === sharedHash, 'A decision altered the B candidate queue');
  check(sameBytes(await getActiveBytes(backend, a, first.name), shared.bytes), 'A active pointer did not persist');
  check(sameBytes(await getActiveBytes(backend, b, first.name), other.bytes), 'A decision altered the B active pointer');
  check(sameBytes(await getVersionBytes(backend, a, first.name, firstHash), first.bytes), 'The previous active original was lost');
  check(sameBytes(await getVersionBytes(backend, a, first.name, dismissedHash), dismissed.bytes), 'A dismissed original was lost');
  check(sameBytes(await getVersionBytes(backend, a, 'copy.txt', firstHash), first.bytes), 'The deduplicated copy lost its original');
  check(sameBytes(await getVersionBytes(backend, b, shared.name, sharedHash), shared.bytes), 'B pending version lost its original');

  const prior = await snapshot(backend);
  const put = IDBObjectStore.prototype.put;
  let writesSucceeded = 0;
  let transactionAborted = false;
  IDBObjectStore.prototype.put = function (value, key) {
    if (writesSucceeded === 5) {
      this.transaction.addEventListener('abort', () => { transactionAborted = true; }, { capture: true });
      return this.add(value, blobKeyFor(a, firstHash));
    }
    const request = put.call(this, value, key);
    request.addEventListener('success', () => { writesSucceeded++; });
    return request;
  };
  let failure;
  try {
    await importFiles(backend, a, [file([99], 'new.txt'), file([100])]);
  } catch (cause) {
    failure = cause;
  } finally {
    IDBObjectStore.prototype.put = put;
  }
  check(failure?.name === 'ConstraintError' && writesSucceeded === 5, 'The real request did not fail after five successful writes');
  check(transactionAborted, 'The import failed before the transaction fired abort');
  await reopen();
  check(await snapshot(backend) === prior, 'A failed batch altered the store after reopen');
  backend.close();
}

let error;
try {
  await testVersionListVisibility();
  passed.push('Version list hides visually when collapsed and old bytes are intact');
  await testLatestSelection();
  passed.push('Latest file selection controls batch confirmation');
  await testIndexedDBRecovery();
  passed.push('Native IndexedDB recovery, course scope and failed transaction');
} catch (cause) {
  error = cause.stack;
}
await fetch('/result', { method: 'POST', body: JSON.stringify({ passed, error }) });
