import { previewTutor, sendTutor, tutorLocalPreviewAvailable, tutorSourcesAreCurrent } from './shelf-tutor.mjs';

export function setupTutor({ getScope, appendReferenceActions, locationText, renderMockChapters, t }) {
  const get = (id) => document.getElementById(`tutor-${id}`);
  const panel = get('panel');
  const previewForm = get('preview-form');
  const sendForm = get('send-form');
  const question = get('question');
  const invite = get('invite');
  const consent = get('consent');
  const status = get('status');
  const excerpts = get('excerpts');
  const outputs = { course_outline: get('outline'), tutor_answer: get('answer') };
  let preview;
  let pending;
  let generation = 0;

  function clearPreview() {
    preview = null;
    invite.value = '';
    consent.checked = false;
    sendForm.hidden = true;
    excerpts.replaceChildren();
  }

  function reset(courseId) {
    generation++;
    pending?.abort();
    pending = null;
    clearPreview();
    question.value = '';
    status.textContent = '';
    for (const output of Object.values(outputs)) output.replaceChildren();
    renderMockChapters(null);
    panel.hidden = !courseId;
    panel.open = !globalThis.matchMedia?.('(max-width: 70rem)').matches;
  }

  function changeContext({ keepAnswer = false } = {}) {
    generation++;
    pending?.abort();
    pending = null;
    clearPreview();
    status.textContent = '';
    if (!keepAnswer) outputs.tutor_answer.replaceChildren();
  }

  function openPractice() {
    document.getElementById('study-practice').open = true;
  }

  function focusQuestion() {
    panel.open = true;
    const target = previewForm.hidden ? panel.querySelector('summary') : question;
    target?.focus?.();
  }

  function add(parent, tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    parent.append(node);
    return node;
  }

  function references(parent, citations, snapshot, isCurrent) {
    for (const { sourceId, quote } of citations) {
      const ref = snapshot.refs.get(sourceId);
      if (!ref) continue;
      const item = add(parent, 'p', `${ref.fileName} · ${locationText(ref)} — ${quote}`);
      appendReferenceActions(item, ref, item, isCurrent);
    }
  }

  function render(result, snapshot, isCurrent) {
    const output = outputs[snapshot.operation];
    output.replaceChildren();
    add(output, 'h3', t(snapshot.operation === 'course_outline' ? 'Course outline' : 'Tutor preview'));
    if (snapshot.question) add(output, 'p', snapshot.question);
    if (result?.status === 'complete') add(output, 'p', t('Synthetic mock · Evidence available'));
    if (result?.status === 'incomplete') add(output, 'p', t('Synthetic mock · Evidence incomplete'));
    if (snapshot.operation === 'course_outline') renderMockChapters(result?.outline, snapshot);
    if (result?.outline) {
      add(output, 'p', t('The outline uses a sample of the indexed material.'));
      for (const { title, concepts, citations } of result.outline) {
        add(output, 'h4', title);
        add(output, 'p', concepts.join(' · '));
        references(output, citations, snapshot, isCurrent);
      }
    }
    if (result?.answer) {
      add(output, 'p', result.answer.text);
      references(output, result.answer.citations, snapshot, isCurrent);
    }
    if (!result || result.status !== 'complete') {
      if (result?.status !== 'incomplete') add(output, 'p', t('Mock unavailable.'));
      if (!result?.outline && !result?.answer) {
        references(output, snapshot.sources.map(({ id, excerpt }) => ({ sourceId: id, quote: excerpt })), snapshot, isCurrent);
      }
      const link = add(output, 'a', t('Open the local study plan'));
      link.href = '#study';
      link.addEventListener('click', openPractice);
    }
  }

  question.addEventListener('input', changeContext);

  previewForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const { backend, courseId, extracting, language, contextReady } = getScope();
    if (!courseId || pending) return;
    const operation = event.submitter?.value ?? 'tutor_answer';
    const goal = question.value.trim();
    const ticket = ++generation;
    clearPreview();
    if (extracting || (operation === 'tutor_answer' && !goal)) {
      status.textContent = t(extracting ? 'Wait for extraction to finish.' : 'Enter a question to preview a Tutor answer.');
      return;
    }
    status.textContent = t('Finding local evidence…');
    try {
      if (operation === 'tutor_answer' && contextReady) {
        await contextReady;
        if (ticket !== generation || getScope().courseId !== courseId) return;
      }
      const { selectedRef } = getScope();
      const snapshot = await previewTutor(backend, courseId, operation, goal, { language, selectedRef });
      if (ticket !== generation || getScope().courseId !== courseId) return;
      preview = snapshot;
      if (snapshot.question) add(excerpts, 'p', snapshot.question);
      for (const { id, excerpt } of snapshot.sources) {
        const ref = snapshot.refs.get(id);
        add(excerpts, 'p', `${ref.fileName} · ${locationText(ref)} — ${excerpt}`);
      }
      status.textContent = t(snapshot.sources.length ? 'Review the excerpts before sending.' : 'No matching local excerpts were found.');
      sendForm.hidden = false;
    } catch {
      if (ticket === generation) status.textContent = t('Could not read local evidence. Use the local study plan.');
    }
  });

  sendForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const { backend, courseId, extracting } = getScope();
    if (!preview || preview.courseId !== courseId || preview.language !== getScope().language
        || !invite.value || !consent.checked || pending || extracting) return;
    const snapshot = preview;
    const code = invite.value;
    const ticket = generation;
    const controller = new AbortController();
    pending = controller;
    clearPreview();
    const isCurrent = () => ticket === generation && getScope().courseId === courseId;
    const loading = t('Running the local mock…');
    status.textContent = loading;
    let usableSources = false;
    try {
      if (!await tutorSourcesAreCurrent(backend, snapshot) || !isCurrent()) {
        if (isCurrent()) status.textContent = t('Course evidence changed. Preview the current sources again.');
        return;
      }
      const result = await sendTutor(snapshot, code, controller.signal).catch(() => null);
      if (!isCurrent()) return;
      if (!await tutorSourcesAreCurrent(backend, snapshot)) {
        if (isCurrent()) status.textContent = t('Course evidence changed. Preview the current sources again.');
        return;
      }
      usableSources = true;
      if (isCurrent()) render(result, snapshot, () => getScope().courseId === courseId);
    } catch {
      if (isCurrent()) render(null, usableSources ? snapshot : { ...snapshot, sources: [] }, isCurrent);
    } finally {
      if (pending === controller) {
        pending = null;
        if (status.textContent === loading) status.textContent = '';
      }
    }
  });

  const isLoopback = tutorLocalPreviewAvailable();
  previewForm.hidden = !isLoopback;
  get('mock-label').hidden = !isLoopback;
  get('static-fallback').hidden = isLoopback;
  get('fallback-link').addEventListener('click', openPractice);
  return { reset, changeContext, focusQuestion };
}
