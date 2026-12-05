import assert from 'node:assert/strict';
import test from 'node:test';
import { extractDocument, resolveSourceRef } from '../src/shelf-extract.mjs';
import { applyCandidate, ensureCourse, importFiles, listCourseEntries } from '../src/shelf-import.mjs';
import { createOrganizationPanel, normalizeOrganizationState } from '../src/shelf-organization-ui.mjs';
import { workspaceText } from '../src/shelf-workspace-language.mjs';
import { createBackend } from './backend/node-backend.mjs';

// Minimal DOM shim: only the operations the organization UI module uses.
// No browser, no network, no persistent store.
function element(tag) {
  return {
    tagName: tag,
    children: [],
    hidden: false,
    textContent: '',
    className: '',
    id: '',
    handlers: {},
    parent: null,
    append(...nodes) {
      for (const node of nodes) {
        if (node && typeof node === 'object') {
          node.parent = this;
          this.children.push(node);
        }
      }
    },
    replaceChildren() { this.children.length = 0; },
    setAttribute(name, value) { this[name] = String(value); },
    addEventListener(name, handler) { this.handlers[name] = handler; },
    click() { const handler = this.handlers.click; return handler?.({ currentTarget: this }); },
  };
}

const t = (copy, language) => workspaceText(copy, language);

const ref = (courseId, fileName, hash, number = 2) =>
  ({ courseId, fileName, hash, kind: 'text-line', number });

function panelFixture({
  language = 'en',
  getActiveCourseId = () => 'course-a',
  isActiveFile = (value) => value.fileName === 'notes.md' && value.hash === 'hash-1',
  canOpenSource = () => true,
} = {}) {
  const opened = [];
  const panel = createOrganizationPanel({
    language: () => language,
    t,
    openSource: (value) => opened.push(value),
    isActiveFile,
    canOpenSource,
    getActiveCourseId,
    document: { createElement: element },
  });
  return { panel, opened };
}

const readyState = {
  courseId: 'course-a',
  status: 'ready',
  topics: [
    { title: 'Tidal zones', practice: [{ prompt: 'Explain tidal zones.', ref: ref('course-a', 'notes.md', 'hash-1') }] },
    { title: 'Monitoring', practice: [] },
  ],
  unmatched: [{ fileName: 'extra.docx' }],
};

test('normalization rejects invalid and cross-shaped organization states', () => {
  assert.equal(normalizeOrganizationState(null), null);
  assert.equal(normalizeOrganizationState({}), null);
  assert.equal(normalizeOrganizationState({ courseId: 'a', status: 'unknown' }), null);
  assert.equal(normalizeOrganizationState({ courseId: '', status: 'ready' }), null);
  const normalized = normalizeOrganizationState({
    courseId: 'a', status: 'ready',
    topics: [{ title: 'T', practice: [{ prompt: 'p', ref: ref('a', 'f', 'h') }, { prompt: '', ref: ref('a', 'f', 'h') }, { prompt: 'p', ref: null }] }, { title: '', practice: [] }, 'bad'],
    unmatched: [{ fileName: 'u' }, { fileName: '' }, 'bad'],
  });
  assert.deepEqual(normalized, {
    courseId: 'a', status: 'ready',
    topics: [{ title: 'T', practice: [{ prompt: 'p', ref: ref('a', 'f', 'h') }] }],
    unmatched: [{ fileName: 'u' }],
  });
  assert.equal(normalizeOrganizationState({ courseId: 'a', status: 'disabled' }).topics.length, 0);
});

test('missing, organizing, disabled and error states keep local views intact', () => {
  const { panel } = panelFixture();
  panel.render(null);
  assert.equal(panel.el.hidden, true);
  assert.equal(panel.el.textContent ?? textOf(panel.el), '');

  for (const status of ['organizing', 'disabled', 'error']) {
    panel.render({ courseId: 'course-a', status, topics: [{ title: 'T', practice: [{ prompt: 'p', ref: ref('course-a', 'notes.md', 'hash-1') }] }], unmatched: [{ fileName: 'x' }] });
    assert.equal(panel.el.hidden, false);
    const statusText = findText(panel.el, 'p', (node) => node.className === 'status');
    assert.equal(statusText, {
      organizing: 'Organizing course materials…',
      disabled: 'Organization is unavailable. The local study plan is still available.',
      error: 'Organization failed. The local study plan is still available.',
    }[status], status);
    // Non-ready states must not render topics or unmatched material.
    assert.equal(findAll(panel.el, 'li').length, 0);
  }
});

test('organizing then ready renders proposed topics, practice and explicit source action', async () => {
  const { panel, opened } = panelFixture();
  panel.render({ courseId: 'course-a', status: 'organizing' });
  await panel.render(readyState);
  assert.equal(panel.el.hidden, false);
  const items = findAll(panel.el, 'li');
  // Two topic items plus one practice item plus one unmatched item.
  assert.equal(items.length, 4);
  const texts = textsOf(panel.el);
  assert.ok(texts.includes('Tidal zones'));
  assert.ok(texts.includes('Explain tidal zones.'));
  assert.ok(texts.includes('Monitoring'));
  assert.ok(texts.includes('extra.docx'));
  assert.ok(texts.includes('Unconfirmed'));
  // The unmatched file is only rendered inside the unconfirmed list.
  const unconfirmed = panel.el.children.find(({ className }) => className === 'organization-unmatched');
  assert.ok(unconfirmed);
  assert.deepEqual(textsOf(unconfirmed), ['extra.docx', 'Unconfirmed']);

  const source = findAll(panel.el, 'button').find((node) => node.textContent === 'View source');
  assert.ok(source, 'explicit source action is rendered');
  await source.click();
  assert.equal(opened.length, 1);
  assert.deepEqual(opened[0], ref('course-a', 'notes.md', 'hash-1'));
});

test('stale source callbacks and inactive files are refused', async () => {
  const { panel, opened } = panelFixture();
  await panel.render(readyState);
  const source = findAll(panel.el, 'button').find((node) => node.textContent === 'View source');
  // A newer render replaces the snapshot: old buttons must not act.
  panel.render({ courseId: 'course-a', status: 'disabled' });
  await source.click();
  assert.equal(opened.length, 0);

  const staleState = { ...readyState, topics: [{ title: 'T', practice: [{ prompt: 'p', ref: ref('course-b', 'notes.md', 'hash-1') }] }] };
  await panel.render(staleState);
  assert.equal(findAll(panel.el, 'button').length, 0, 'cross-course ref is not rendered or clickable');
  assert.equal(opened.length, 0, 'cross-course ref is not opened');

  // Inactive or cross-course practice is not rendered at all, so its
  // source action can never be discovered or clicked.
  const inactive = { ...readyState, topics: [{ title: 'T', practice: [
    { prompt: 'p', ref: ref('course-a', 'notes.md', 'hash-removed') },
    { prompt: 'p', ref: ref('course-b', 'notes.md', 'hash-1') },
    { prompt: 'p', ref: ref('course-a', 'notes.md', 'hash-1') },
  ] }] };
  await panel.render(inactive);
  const buttons = findAll(panel.el, 'button');
  assert.equal(buttons.length, 1, 'only the active same-course practice renders a source action');
  await buttons[0].click();
  assert.equal(opened.length, 1, 'the remaining valid ref still opens');
});

test('switching course clears the panel immediately and never shows other course data', async () => {
  let activeCourseId = 'course-a';
  const { panel } = panelFixture({ getActiveCourseId: () => activeCourseId });
  await panel.render(readyState);
  assert.equal(panel.el.hidden, false);
  activeCourseId = 'course-b';
  panel.render(readyState);
  assert.equal(panel.el.hidden, true, 'cross-course state is not displayed');
  assert.equal(findAll(panel.el, 'li').length, 0, 'stale course content is cleared');
  activeCourseId = 'course-a';
  panel.render({ ...readyState, courseId: 'course-b' });
  assert.equal(panel.el.hidden, true, 'state from another course is refused');
  assert.equal(findAll(panel.el, 'li').length, 0);
});

test('core labels are localized to MS and ZH and fall back to English', async () => {
  for (const language of ['en', 'ms', 'zh']) {
    const { panel } = panelFixture({ language });
    await panel.render(readyState);
    const texts = textsOf(panel.el);
    const label = t('Organization preview', language);
    const topicsLabel = t('Proposed topics', language);
    const practiceLabel = t('Unconfirmed', language);
    const sourceLabel = t('View source', language);
    assert.ok(texts.includes(label), `${language} heading`);
    assert.ok(texts.includes(topicsLabel), `${language} topics label`);
    assert.ok(texts.includes(practiceLabel), `${language} unconfirmed label`);
    const source = findAll(panel.el, 'button').find((node) => node.textContent === sourceLabel);
    assert.ok(source, `${language} source action`);
    panel.render({ courseId: 'course-a', status: 'organizing' });
    const statusText = findText(panel.el, 'p', (node) => node.className === 'status');
    assert.equal(statusText, t('Organizing course materials…', language));
  }
  assert.equal(t('Organization preview', 'fr'), 'Organization preview');
});

test('practice requires a committed location on the active version', async () => {
  const backend = await createBackend();
  const { courseId } = await ensureCourse(backend, 'Tidal zones');
  const fileName = 'notes.txt';
  const encoder = new TextEncoder();
  const { imported: [{ hash }] } = await importFiles(backend, courseId, [
    { name: fileName, bytes: encoder.encode('One committed line.') },
  ]);
  await extractDocument(backend, courseId, fileName, hash);
  const line = ref(courseId, fileName, hash, 1);
  const { panel, opened } = panelFixture({
    getActiveCourseId: () => courseId,
    isActiveFile: (value) => value.fileName === fileName && value.hash === hash,
    async canOpenSource(value) {
      if (!await resolveSourceRef(backend, value)) return false;
      const entries = await listCourseEntries(backend, courseId);
      return entries.some((entry) => entry.fileName === value.fileName && entry.activeHash === value.hash);
    },
  });
  const input = { courseId, status: 'ready', topics: [{ title: 'Tides', practice: [
    { prompt: 'Valid line 1', ref: line },
    { prompt: 'Missing line 99', ref: { ...line, number: 99 } },
    { prompt: 'Wrong PDF kind', ref: { ...line, kind: 'pdf-page' } },
  ] }] };
  await panel.render(input);
  assert.deepEqual(textsOf(panel.el), ['Organization preview', 'Proposed topics', 'Tides', 'Valid line 1', 'View source']);
  const [source] = findAll(panel.el, 'button');
  await source.click();
  assert.deepEqual(opened, [line]);

  const { candidates: [{ hash: replacement }] } = await importFiles(backend, courseId, [
    { name: fileName, bytes: encoder.encode('A replacement.') },
  ]);
  await applyCandidate(backend, courseId, fileName, replacement);
  assert.equal((await resolveSourceRef(backend, line)).text, 'One committed line.');
  // The prior button and course map still exist until the next render.
  await source.click();
  assert.deepEqual(opened, [line]);
  await panel.render(input);
  assert.deepEqual(textsOf(panel.el), ['Organization preview', 'Proposed topics', 'Tides']);
});

test('late source checks cannot populate a replaced panel or open a stale reference', async () => {
  let check = Promise.withResolvers();
  const { panel, opened } = panelFixture({ canOpenSource: () => check.promise });
  const firstRender = panel.render(readyState);
  assert.equal(findAll(panel.el, 'button').length, 0);
  await panel.render({ courseId: 'course-b', status: 'ready' });
  check.resolve(true);
  await firstRender;
  assert.equal(panel.el.hidden, true);
  assert.equal(findAll(panel.el, 'li').length, 0);

  await panel.render(readyState);
  const [source] = findAll(panel.el, 'button');
  check = Promise.withResolvers();
  const click = source.click();
  await panel.render({ courseId: 'course-a', status: 'disabled' });
  check.resolve(true);
  await click;
  assert.deepEqual(opened, []);
});

function findAll(root, tag) {
  const out = [];
  const walk = (node) => {
    if (node?.tagName === tag) out.push(node);
    for (const child of node?.children ?? []) walk(child);
  };
  walk(root);
  return out;
}

function textsOf(node) {
  const out = [];
  const walk = (current) => {
    if (!current) return;
    if (typeof current.textContent === 'string' && current.textContent && !current.children.length) out.push(current.textContent);
    for (const child of current.children ?? []) walk(child);
  };
  walk(node);
  return out;
}

function findText(root, tag, predicate) {
  const match = findAll(root, tag).find(predicate);
  return match?.textContent ?? '';
}

function textOf(node) {
  return textsOf(node).join('|');
}
