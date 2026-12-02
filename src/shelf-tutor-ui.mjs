import { previewTutor, sendTutor, tutorLocalPreviewAvailable, tutorSourcesAreCurrent } from './shelf-tutor.mjs';
import { studyLocation } from './shelf-study.mjs';

export function setupTutor({ getScope, appendReferenceActions }) {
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
    panel.hidden = !courseId;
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
      const item = add(parent, 'p', `${ref.fileName} · ${studyLocation(ref)} — ${quote}`);
      appendReferenceActions(item, ref, item, isCurrent);
    }
  }

  function render(result, snapshot, isCurrent) {
    const output = outputs[snapshot.operation];
    output.replaceChildren();
    add(output, 'h3', snapshot.operation === 'course_outline' ? 'Course outline' : 'Tutor answer');
    if (snapshot.question) add(output, 'p', snapshot.question);
    if (result?.status === 'complete') add(output, 'p', 'Synthetic mock · Evidence available');
    if (result?.status === 'incomplete') add(output, 'p', 'Synthetic mock · Evidence incomplete');
    if (result?.outline) {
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
      if (result?.status !== 'incomplete') add(output, 'p', 'Mock unavailable.');
      if (!result?.outline && !result?.answer) {
        references(output, snapshot.sources.map(({ id, excerpt }) => ({ sourceId: id, quote: excerpt })), snapshot, isCurrent);
      }
      const link = add(output, 'a', 'Open the local study plan');
      link.href = '#study';
    }
  }

  question.addEventListener('input', () => {
    if (pending) return;
    generation++;
    clearPreview();
    status.textContent = '';
  });

  previewForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const { backend, courseId, extracting } = getScope();
    if (!courseId || pending) return;
    const operation = event.submitter?.value ?? 'tutor_answer';
    const goal = question.value.trim();
    const ticket = ++generation;
    clearPreview();
    if (extracting || (operation === 'tutor_answer' && !goal)) {
      status.textContent = extracting ? 'Wait for extraction to finish.' : 'Enter a question to preview a Tutor answer.';
      return;
    }
    status.textContent = 'Finding local evidence…';
    try {
      const snapshot = await previewTutor(backend, courseId, operation, goal);
      if (ticket !== generation || getScope().courseId !== courseId) return;
      preview = snapshot;
      if (snapshot.question) add(excerpts, 'p', snapshot.question);
      for (const { id, excerpt } of snapshot.sources) {
        const ref = snapshot.refs.get(id);
        add(excerpts, 'p', `${ref.fileName} · ${studyLocation(ref)} — ${excerpt}`);
      }
      status.textContent = snapshot.sources.length ? 'Review the excerpts before sending.' : 'No matching local excerpts were found.';
      sendForm.hidden = false;
    } catch {
      if (ticket === generation) status.textContent = 'Could not read local evidence. Use the local study plan.';
    }
  });

  sendForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const { backend, courseId, extracting } = getScope();
    if (!preview || preview.courseId !== courseId || !invite.value || !consent.checked || pending || extracting) return;
    const snapshot = preview;
    const code = invite.value;
    const ticket = generation;
    const controller = new AbortController();
    pending = controller;
    clearPreview();
    const isCurrent = () => ticket === generation && getScope().courseId === courseId;
    status.textContent = 'Running the local mock…';
    try {
      if (!await tutorSourcesAreCurrent(backend, snapshot) || !isCurrent()) {
        if (isCurrent()) status.textContent = 'Course evidence changed. Preview the current sources again.';
        return;
      }
      const result = await sendTutor(snapshot, code, controller.signal);
      if (!isCurrent()) return;
      if (!await tutorSourcesAreCurrent(backend, snapshot)) {
        if (isCurrent()) status.textContent = 'Course evidence changed. Preview the current sources again.';
        return;
      }
      if (isCurrent()) render(result, snapshot, () => getScope().courseId === courseId);
    } catch {
      if (isCurrent()) render(null, snapshot, isCurrent);
    } finally {
      if (pending === controller) {
        pending = null;
        if (status.textContent === 'Running the local mock…') status.textContent = '';
      }
    }
  });

  const isLoopback = tutorLocalPreviewAvailable();
  previewForm.hidden = !isLoopback;
  get('static-fallback').hidden = isLoopback;
  return reset;
}
