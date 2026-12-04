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
  const outputFor = (operation) => get(operation === 'course_outline' ? 'outline' : 'answer');
  const headings = { course_outline: 'Course outline', lesson_summary: 'Lesson summary preview',
    worked_example: 'Example preview', tutor_answer: 'Tutor preview' };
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
    get('outline').replaceChildren();
    get('answer').replaceChildren();
    renderMockChapters(null);
    panel.hidden = !courseId;
    panel.open = !globalThis.matchMedia?.('(max-width: 70rem)').matches;
  }

  function changeContext() {
    generation++;
    pending?.abort();
    pending = null;
    clearPreview();
    status.textContent = '';
    get('answer').replaceChildren();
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
    const output = outputFor(snapshot.operation);
    output.replaceChildren();
    add(output, 'h3', t(headings[snapshot.operation]));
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
      if (result?.status !== 'incomplete') add(output, 'p', t(result?.reason === 'outline_used'
        ? 'A mock outline was already requested for this material revision.' : 'Mock unavailable.'));
      if (!result?.outline && !result?.answer) {
        references(output, snapshot.sources.map(({ id, excerpt }) => ({ sourceId: id, quote: excerpt })), snapshot, isCurrent);
      }
      const link = add(output, 'a', t('Open the local study plan'));
      link.href = '#study';
      link.addEventListener('click', openPractice);
    }
  }

  question.addEventListener('input', changeContext);

  function scopeIsCurrent(scope, ticket) {
    const current = getScope();
    return generation === ticket && !current.extracting && scope.backend === current.backend
      && scope.courseId === current.courseId && scope.language === current.language
      && scope.materialRevision === current.materialRevision && scope.selection === current.selection;
  }

  previewForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const scope = getScope();
    const { backend, courseId, extracting, contextReady, selection } = scope;
    if (!courseId || pending) return;
    const operation = event.submitter?.value ?? 'tutor_answer';
    const goal = question.value.trim();
    const ticket = ++generation;
    clearPreview();
    if (extracting || (operation === 'tutor_answer' && !goal)) {
      status.textContent = t(extracting ? 'Wait for extraction to finish.' : 'Enter a question to preview a Tutor answer.');
      return;
    }
    if (!selection && ['lesson_summary', 'worked_example'].includes(operation)) return;
    status.textContent = t('Finding local evidence…');
    try {
      if (operation !== 'course_outline' && contextReady) await contextReady;
      if (!scopeIsCurrent(scope, ticket)) return;
      const { selectedRef } = getScope();
      const snapshot = await previewTutor(backend, courseId, operation, goal, { ...scope, selectedRef });
      if (!scopeIsCurrent(scope, ticket)) return;
      const isCourseCurrent = () => getScope().courseId === courseId;
      if (snapshot && (!snapshot.outlineReady || !snapshot.sources.length)) {
        status.textContent = t(snapshot.outlineReady ? 'No matching local excerpts were found.' : 'Finish extracting the active course files to preview an outline.');
        render({ status: 'incomplete' }, snapshot, isCourseCurrent);
        return;
      }
      const currentSources = snapshot && await tutorSourcesAreCurrent(backend, snapshot);
      if (!scopeIsCurrent(scope, ticket)) return;
      if (!currentSources) {
        status.textContent = t('Course evidence changed. Preview the current sources again.');
        return;
      }
      preview = { snapshot, scope };
      if (snapshot.question) add(excerpts, 'p', snapshot.question);
      for (const { id, excerpt } of snapshot.sources) {
        const ref = snapshot.refs.get(id);
        add(excerpts, 'p', `${ref.fileName} · ${locationText(ref)} — ${excerpt}`);
      }
      status.textContent = t('Review the excerpts before sending.');
      sendForm.hidden = false;
    } catch {
      if (ticket === generation) status.textContent = t('Could not read local evidence. Use the local study plan.');
    }
  });

  sendForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!preview || !invite.value || !consent.checked || pending || !scopeIsCurrent(preview.scope, generation)) return;
    const { snapshot, scope } = preview;
    const { backend, courseId } = scope;
    const code = invite.value;
    const ticket = generation;
    const controller = new AbortController();
    pending = controller;
    clearPreview();
    const isCurrent = () => scopeIsCurrent(scope, ticket);
    const loading = t('Running the local mock…');
    status.textContent = loading;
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
      if (isCurrent()) render(result, snapshot, () => getScope().courseId === courseId);
    } catch {
      if (isCurrent()) status.textContent = t('Could not read local evidence. Use the local study plan.');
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
