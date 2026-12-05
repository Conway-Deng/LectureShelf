/*
Organization preview panel (V5-03A, front-end only).
Renders an injected, in-memory organization state for the current course.
No network, no persistent store, no Worker or backend contract changes.
V5-03 may pass an organization state with this shape:

{
  courseId: string,
  status: 'organizing' | 'disabled' | 'error' | 'ready',
  topics: [{ title: string, practice: [{ prompt: string, ref: { courseId, fileName, hash, kind, number } }] }],
  unmatched: [{ fileName: string }],
}

refs must use the local reference shape (courseId, fileName, hash, kind,
number) so sources can be opened with the local reference resolver.
*/

import { workspaceText } from './shelf-workspace-language.mjs';

export const ORGANIZATION_STATUSES = ['organizing', 'disabled', 'error', 'ready'];

export function normalizeOrganizationState(input) {
  if (!input || typeof input !== 'object') return null;
  const { courseId, status } = input;
  if (typeof courseId !== 'string' || !courseId) return null;
  if (!ORGANIZATION_STATUSES.includes(status)) return null;
  const state = { courseId, status, topics: [], unmatched: [] };
  if (Array.isArray(input.topics)) {
    for (const topic of input.topics) {
      if (!topic || typeof topic !== 'object' || typeof topic.title !== 'string' || !topic.title) continue;
      const practices = [];
      if (Array.isArray(topic.practice)) {
        for (const item of topic.practice) {
          if (!item || typeof item !== 'object' || typeof item.prompt !== 'string' || !item.prompt) continue;
          const ref = normalizeRef(item.ref);
          if (ref) practices.push({ prompt: item.prompt, ref });
        }
      }
      state.topics.push({ title: topic.title, practice: practices });
    }
  }
  if (Array.isArray(input.unmatched)) {
    for (const item of input.unmatched) {
      if (!item || typeof item !== 'object' || typeof item.fileName !== 'string' || !item.fileName) continue;
      state.unmatched.push({ fileName: item.fileName });
    }
  }
  return state;
}

function normalizeRef(ref) {
  if (!ref || typeof ref !== 'object') return null;
  const { courseId, fileName, hash, kind, number } = ref;
  if (typeof courseId !== 'string' || typeof fileName !== 'string' || typeof hash !== 'string') return null;
  if (typeof kind !== 'string' || typeof number !== 'number' || !Number.isInteger(number) || number < 1) return null;
  if (!courseId || !fileName || !hash || !kind) return null;
  return { courseId, fileName, hash, kind, number };
}

const statusCopy = {
  organizing: 'Organizing course materials…',
  disabled: 'Organization is unavailable. The local study plan is still available.',
  error: 'Organization failed. The local study plan is still available.',
};

/*
Creates the organization preview panel for one course.
deps:
  language: 'en' | 'ms' | 'zh'
  t(copy, language): translate copy
  openSource(ref, isCurrent): open the referenced source in the current course
  isActiveFile(ref): the ref still matches an active file in courseMap
  canOpenSource(ref): asynchronously verify a committed location on the active version
  getActiveCourseId(): the currently selected course
Returns { render(input), el }. Each render clears previous content immediately.
Await render(input) for a ready state's source checks to finish.
*/
export function createOrganizationPanel({
  language = () => 'en',
  t = (copy, languageValue) => workspaceText(copy, languageValue),
  openSource,
  isActiveFile,
  canOpenSource,
  getActiveCourseId,
  document = globalThis.document,
}) {
  const root = document.createElement('section');
  root.id = 'organization-preview';
  root.className = 'organization-preview';
  root.hidden = true;
  const heading = document.createElement('h3');
  const status = document.createElement('p');
  status.className = 'status';
  status.setAttribute('role', 'status');
  const topicsHeading = document.createElement('h4');
  const topicList = document.createElement('ol');
  topicList.className = 'organization-topics';
  const unconfirmedHeading = document.createElement('h4');
  const unconfirmedList = document.createElement('ul');
  unconfirmedList.className = 'organization-unmatched';
  root.append(heading, status, topicsHeading, topicList, unconfirmedHeading, unconfirmedList);
  let snapshot = null;

  function text(node, copy) {
    node.textContent = t(copy, language());
  }

  async function verifySource(ref, isCurrent) {
    if (!isCurrent()) return false;
    try {
      return Boolean(await canOpenSource?.(ref)) && isCurrent();
    } catch {
      return false;
    }
  }

  async function render(input) {
    const normalized = normalizeOrganizationState(input);
    topicList.replaceChildren();
    unconfirmedList.replaceChildren();
    snapshot = null;
    if (!normalized || (getActiveCourseId && normalized.courseId !== getActiveCourseId())) {
      root.hidden = true;
      topicsHeading.textContent = '';
      unconfirmedHeading.textContent = '';
      status.textContent = '';
      heading.textContent = '';
      return;
    }
    snapshot = normalized;
    root.hidden = false;
    text(heading, 'Organization preview');
    if (normalized.status !== 'ready') {
      text(status, statusCopy[normalized.status]);
      topicsHeading.textContent = '';
      unconfirmedHeading.textContent = '';
      return;
    }
    const isCurrent = () => snapshot === normalized
      && (!getActiveCourseId || getActiveCourseId() === normalized.courseId);
    const isCurrentSource = (ref) => isCurrent() && ref.courseId === normalized.courseId
      && (!isActiveFile || isActiveFile(ref));
    status.textContent = '';
    topicsHeading.textContent = '';
    unconfirmedHeading.textContent = '';
    const topics = await Promise.all(normalized.topics.map(async ({ title, practice }) => {
      const verified = await Promise.all(practice.map(({ ref }) => verifySource(ref, () => isCurrentSource(ref))));
      return { title, practice: practice.filter((_, index) => verified[index]) };
    }));
    if (!isCurrent()) return;
    text(topicsHeading, 'Proposed topics');
    for (const topic of topics) {
      const practices = topic.practice.filter(({ ref }) => isCurrentSource(ref));
      const item = document.createElement('li');
      const title = document.createElement('p');
      title.textContent = topic.title;
      item.append(title);
      if (practices.length) {
        const practice = document.createElement('ol');
        for (const { prompt, ref } of practices) {
          const step = document.createElement('li');
          const question = document.createElement('p');
          question.textContent = prompt;
          step.append(question);
          const actions = document.createElement('div');
          actions.className = 'organization-actions';
          const source = document.createElement('button');
          source.type = 'button';
          source.className = 'secondary';
          text(source, 'View source');
          const isSourceCurrent = () => isCurrentSource(ref);
          source.addEventListener('click', async () => {
            if (await verifySource(ref, isSourceCurrent) && isSourceCurrent()) {
              return openSource?.(ref, isSourceCurrent);
            }
          });
          actions.append(source);
          step.append(actions);
          practice.append(step);
        }
        item.append(practice);
      }
      topicList.append(item);
    }
    topicsHeading.hidden = normalized.topics.length === 0;
    if (normalized.unmatched.length) {
      text(unconfirmedHeading, 'Unconfirmed material');
      for (const { fileName } of normalized.unmatched) {
        const item = document.createElement('li');
        const label = document.createElement('span');
        label.textContent = fileName;
        const badge = document.createElement('em');
        text(badge, 'Unconfirmed');
        item.append(label, ' ', badge);
        unconfirmedList.append(item);
      }
    } else {
      unconfirmedHeading.textContent = '';
    }
    unconfirmedHeading.hidden = normalized.unmatched.length === 0;
    unconfirmedList.hidden = normalized.unmatched.length === 0;
  }

  return { el: root, render };
}
