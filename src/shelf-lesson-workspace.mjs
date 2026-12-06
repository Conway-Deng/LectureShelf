import { classNumber, courseLessonPages, lessonDraft, requestLesson } from './shelf-lesson-client.mjs';

const emptyLesson = () => ({ title: '', topics: [], quiz: [], next: 0, total: 0, done: [] });
const topicKey = title => title.normalize('NFKC').trim().toLowerCase();
const storagePrefix = 'lectureshelf:lesson:1:';

function mergeBy(previous, additions, identify) {
  const seen = new Set(previous.map(identify));
  return [...previous, ...additions.filter(value => {
    const key = identify(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  })];
}

export function createLessonWorkspace({ getScope, loadPages, openSource, openOriginal, onProgress, onSelection, t, locationText }) {
  const get = id => document.getElementById(id);
  const nodes = Object.fromEntries(['lesson-coach', 'lesson-title', 'lesson-intro', 'lesson-run', 'lesson-original', 'lesson-status',
    'lesson-topics', 'lesson-detail', 'lesson-quiz', 'lesson-quiz-title', 'lesson-outline', 'lesson-progress',
    'lesson-outline-start', 'lesson-outline-status',
    'lesson-bot', 'lesson-bot-context', 'lesson-bot-access', 'lesson-bot-form', 'lesson-bot-question', 'lesson-bot-answer']
    .map(id => [id, get(id)]));
  const memory = new Map();
  const outlines = new Map();
  const outlining = new Set();
  let selected = null, activeTopic = null, version = 0, pending = false, askPending = false, notice = '';

  const node = (tag, text = '') => {
    const element = document.createElement(tag);
    element.textContent = text;
    return element;
  };
  const action = (label, run) => {
    const button = node('button', label);
    button.type = 'button';
    button.className = 'secondary';
    button.addEventListener('click', run);
    return button;
  };

  const activeFile = () => {
    const scope = getScope();
    if (!selected || selected.courseId !== scope.courseId || !scope.map) return null;
    return scope.map.files.find(file => file.fileName === selected.fileName && file.hash === selected.hash) ?? null;
  };
  const keyFor = (file, language = getScope().language) => storagePrefix + JSON.stringify([file.courseId, file.hash, file.fileName, language]);
  function read(file) {
    const key = keyFor(file);
    if (!memory.has(key)) {
      let data;
      try { data = JSON.parse(globalThis.localStorage?.getItem(key) ?? 'null'); } catch { /* Local storage is optional. */ }
      const snapshot = data && Array.isArray(data.topics) && Array.isArray(data.quiz) && Array.isArray(data.done)
        && Number.isInteger(data.next) && Number.isInteger(data.total) ? data : emptyLesson();
      memory.set(key, snapshot);
    }
    return memory.get(key);
  }
  function save(file, value) {
    const key = keyFor(file);
    memory.set(key, value);
    try { globalThis.localStorage?.setItem(key, JSON.stringify(value)); } catch { /* Keep the live session usable. */ }
  }

  function current(capture) {
    const file = activeFile();
    return file && capture.version === version && keyFor(file) === capture.key;
  }
  function newSelection(file) {
    version++;
    selected = file;
    activeTopic = null;
    pending = askPending = false;
    notice = '';
    nodes['lesson-bot-question'].value = '';
    nodes['lesson-bot-answer'].replaceChildren();
    render();
    onSelection();
  }

  function showTopic(item) {
    activeTopic = item;
    nodes['lesson-bot-answer'].replaceChildren();
    render();
  }

  function cite(ref, capture) {
    return action(`${t('Open source')} · ${locationText(ref)}`, () => {
      if (current(capture)) return openSource(ref, () => current(capture));
    });
  }

  function render() {
    const { view } = getScope();
    const file = activeFile();
    const shown = view === 'study';
    nodes['lesson-coach'].hidden = !shown;
    nodes['lesson-bot'].hidden = !shown;
    nodes['lesson-run'].hidden = nodes['lesson-original'].hidden = !file;
    nodes['lesson-topics'].replaceChildren();
    nodes['lesson-detail'].replaceChildren();
    nodes['lesson-quiz'].replaceChildren();
    nodes['lesson-quiz-title'].hidden = true;
    nodes['lesson-bot-question'].disabled = !file || askPending;
    nodes['lesson-status'].textContent = notice;
    if (!file) {
      nodes['lesson-title'].textContent = t('Study a lesson');
      nodes['lesson-intro'].textContent = t('Choose a material or lesson from the left.');
      nodes['lesson-bot-context'].textContent = t('Choose a lesson first so I can answer using its sources.');
      return;
    }
    const lesson = read(file);
    const capture = { version, key: keyFor(file) };
    nodes['lesson-title'].textContent = lesson.title || file.fileName;
    nodes['lesson-intro'].textContent = lesson.next
      ? t('{count}/{total} source locations analyzed in parts.').replace('{count}', lesson.next).replace('{total}', lesson.total)
      : t('Generate explanations and a short quiz from this material.');
    nodes['lesson-run'].textContent = t(lesson.next ? 'Analyze next part' : 'Analyze this material');
    nodes['lesson-run'].disabled = pending || (lesson.total > 0 && lesson.next >= lesson.total);
    nodes['lesson-run'].hidden = !pending && lesson.total > 0 && lesson.next >= lesson.total;
    nodes['lesson-bot-context'].textContent = activeTopic?.title || file.fileName;
    for (const topic of lesson.topics) {
      const item = node('li');
      const button = action(topic.title, () => showTopic(topic));
      button.setAttribute('aria-pressed', String(topic === activeTopic));
      item.append(button);
      nodes['lesson-topics'].append(item);
    }
    if (activeTopic && lesson.topics.includes(activeTopic)) {
      const topic = activeTopic;
      const id = topicKey(topic.title);
      const studied = lesson.done.includes(id);
      nodes['lesson-detail'].append(node('h3', topic.title), node('p', topic.explanation), cite(topic.ref, capture),
        action(t(studied ? 'Studied ✓' : 'Mark this topic as studied'), () => {
          if (!current(capture) || read(file).done.includes(id)) return;
          save(file, { ...read(file), done: [...read(file).done, id] });
          render();
          onProgress();
        }));
    }
    if (lesson.quiz.length) {
      nodes['lesson-quiz-title'].hidden = false;
      for (const question of lesson.quiz) {
        const item = node('li');
        const feedback = node('p');
        feedback.setAttribute('aria-live', 'polite');
        item.append(node('p', question.question));
        const options = node('div');
        options.className = 'lesson-quiz-options';
        question.options.forEach((option, index) => options.append(action(option, () => {
          if (!current(capture)) return;
          feedback.textContent = t(index === question.correct ? 'Correct.' : 'Try again.') + ' ' + question.explanation;
          for (const button of options.children) button.disabled = index === question.correct;
        })));
        item.append(options, feedback, cite(question.ref, capture));
        nodes['lesson-quiz'].append(item);
      }
    }
  }

  function approve(draft, question = '') {
    const excerpts = draft.input.sources.map(({ id, excerpt }) => {
      const ref = draft.references.get(id);
      return `${ref.fileName} · ${locationText(ref)}\n${excerpt}`;
    });
    return globalThis.confirm(t('Send these selected excerpts to ILMU?') + '\n\n'
      + (question ? `${t('Your question')}\n${question}\n\n` : '') + excerpts.join('\n\n'));
  }

  async function run({ question = '' } = {}) {
    const asking = Boolean(question);
    const file = activeFile();
    if (!file || pending || askPending) return;
    const { language, map } = getScope();
    const topic = activeTopic;
    const capture = { version, key: keyFor(file) };
    const invite = nodes['lesson-bot-access'].value.trim();
    if (!invite) {
      notice = t('Open the study assistant and enter the local access code once.');
      nodes['lesson-bot'].open = true;
      nodes['lesson-bot-access'].focus?.();
      render();
      return;
    }
    const previous = read(file);
    if (asking) askPending = true;
    else pending = true;
    notice = '';
    render();
    try {
      let { pages } = await loadPages(file);
      if (!current(capture) || (asking && topic !== activeTopic)) return;
      if (asking && topic) {
        const selectedPage = pages.find(({ ref }) => ref.number === topic.ref.number && ref.kind === topic.ref.kind);
        if (selectedPage) {
          const offset = selectedPage.text.indexOf(topic.quote);
          const start = Math.max(0, offset - Math.floor((180 - topic.quote.length) / 2));
          const pinned = offset < 0 ? selectedPage : { ...selectedPage, text: selectedPage.text.slice(start, Math.max(start + 180, offset + topic.quote.length)).toWellFormed() };
          pages = [pinned, ...pages.filter(page => page !== selectedPage)];
        }
      }
      const draft = lessonDraft({ file, revision: map.materialRevision, language,
        pages, cursor: asking ? 0 : previous.next, topic: asking ? topic?.title ?? '' : '', question });
      if (!draft) {
        notice = t('No indexed text is available for analysis.');
        return;
      }
      if (!approve(draft, question)) return;
      notice = t('Reading the approved excerpts…');
      render();
      const result = await requestLesson(draft, invite, { signal: AbortSignal.timeout(18000) });
      if (!current(capture) || (asking && topic !== activeTopic)) return;
      if (result.status !== 'ready') {
        notice = t(result.reason === 'quota' ? 'The analysis limit has been reached. Your progress is saved.' : 'AI could not finish. The original is still available.');
        return;
      }
      notice = '';
      if (asking) {
        const answer = nodes['lesson-bot-answer'];
        answer.replaceChildren();
        answer.append(node('p', question), node('p', result.answer || t('I could not verify an answer from these excerpts.')));
        for (const { ref } of result.sources) answer.append(cite(ref, capture));
        nodes['lesson-bot-question'].value = '';
      } else {
        const topics = mergeBy(previous.topics, result.topics, item => topicKey(item.title));
        const quiz = mergeBy(previous.quiz, result.quiz, item => item.question);
        save(file, { ...previous, title: previous.title || result.title, topics, quiz, next: draft.next, total: draft.total });
        activeTopic ??= topics[0] ?? null;
        onProgress();
        renderOutline();
      }
    } catch {
      if (current(capture)) notice = t('AI could not finish. The original is still available.');
    } finally {
      if (current(capture)) {
        askPending = pending = false;
        render();
      }
    }
  }

  function renderOutline() {
    const list = nodes['lesson-outline'];
    list.replaceChildren();
    const { map, courseId } = getScope();
    const key = outlineKey();
    const outline = outlines.get(key);
    nodes['lesson-outline-start'].disabled = !key || outlining.has(key) || (outline?.next > 0 && outline.next >= outline.total);
    nodes['lesson-outline-start'].textContent = t(outline?.next ? 'Analyze next outline section' : 'Generate AI outline');
    if (outlining.has(key)) nodes['lesson-outline-status'].textContent = t('Reading the approved excerpts…');
    else if (outline) nodes['lesson-outline-status'].textContent = outline.notice
      || t('{count}/{total} materials sampled.').replace('{count}', outline.next).replace('{total}', outline.total);
    else nodes['lesson-outline-status'].textContent = '';
    if (map?.courseId !== courseId) return;
    const groups = new Map();
    for (const file of map?.files ?? []) {
      const number = classNumber(file.fileName);
      if (!groups.has(number)) groups.set(number, []);
      groups.get(number).push(file);
    }
    for (const [number, files] of [...groups].sort(([a], [b]) => (a ?? Infinity) - (b ?? Infinity))) {
      const group = node('li');
      group.append(node('h3', number === null ? t('Other materials') : t('Lesson {number}').replace('{number}', number)));
      const materials = node('ul');
      for (const file of files) {
        const lesson = read(file);
        const item = node('li');
        const suggestion = outline?.topics.find(({ ref }) => ref.fileName === file.fileName);
        item.append(action(lesson.title || suggestion?.title || file.fileName, () => newSelection(file)));
        if (suggestion && !lesson.title) item.append(node('p', suggestion.explanation));
        if (lesson.topics.length) {
          const topics = node('ul');
          for (const topic of lesson.topics) {
            const row = node('li');
            row.append(action(topic.title, () => { newSelection(file); showTopic(topic); }));
            topics.append(row);
          }
          item.append(topics);
        }
        materials.append(item);
      }
      group.append(materials);
      list.append(group);
    }
  }

  function outlineKey() {
    const { map, courseId, language } = getScope();
    return map?.courseId === courseId && map.materialRevision ? JSON.stringify([courseId, map.materialRevision, language]) : null;
  }

  async function analyzeOutline() {
    const key = outlineKey();
    if (!key || outlining.has(key)) return;
    const scope = getScope();
    const invite = nodes['lesson-bot-access'].value.trim();
    if (!invite) {
      nodes['lesson-bot'].open = true;
      nodes['lesson-bot-access'].focus?.();
      nodes['lesson-outline-status'].textContent = t('Open the study assistant and enter the local access code once.');
      return;
    }
    const previous = outlines.get(key) ?? { topics: [], next: 0, total: 0, notice: '' };
    const pages = courseLessonPages(scope.map);
    const draft = lessonDraft({ file: { courseId: scope.courseId, fileName: scope.courseName || 'Course' },
      revision: scope.map.materialRevision, language: scope.language, pages, cursor: previous.next, operation: 'course' });
    if (!draft || !approve(draft)) return;
    outlining.add(key);
    renderOutline();
    try {
      const result = await requestLesson(draft, invite, { signal: AbortSignal.timeout(18000) });
      if (result.status !== 'ready') throw Error('Outline unavailable');
      outlines.set(key, { topics: mergeBy(previous.topics, result.topics, topic => topic.ref.fileName + topic.title),
        next: draft.next, total: draft.total, notice: '' });
    } catch {
      outlines.set(key, { ...previous, notice: t('AI could not finish. The original is still available.') });
    } finally {
      outlining.delete(key);
      if (outlineKey() === key) renderOutline();
    }
  }

  function renderProgress() {
    const { map, courseId } = getScope();
    const host = nodes['lesson-progress'];
    host.replaceChildren();
    if (map?.courseId !== courseId) return;
    const lessons = (map?.files ?? []).map(file => [file, read(file)]).filter(([, lesson]) => lesson.topics.length);
    const total = lessons.reduce((sum, [, lesson]) => sum + lesson.topics.length, 0);
    const completed = lessons.reduce((sum, [, lesson]) => sum + lesson.topics.filter(({ title }) => lesson.done.includes(topicKey(title))).length, 0);
    host.append(node('p', total ? t('{count}/{total} AI topics studied.').replace('{count}', completed).replace('{total}', total)
      : t('Analyze a material to start tracking your knowledge points.')));
    if (total) {
      const meter = node('progress');
      meter.value = completed;
      meter.max = total;
      meter.setAttribute('aria-label', t('AI topic progress'));
      host.append(meter, node('p', Math.round(100 * completed / total) + '%'));
    }
    for (const [file, lesson] of lessons) {
      const list = node('ul');
      for (const topic of lesson.topics) list.append(node('li', `${lesson.done.includes(topicKey(topic.title)) ? '✓ ' : ''}${topic.title}`));
      host.append(node('h3', lesson.title || file.fileName), list);
    }
  }

  function discardCourse(courseId) {
    const prefix = '[' + JSON.stringify(courseId) + ',';
    for (const key of memory.keys()) if (key.startsWith(storagePrefix + prefix)) memory.delete(key);
    for (const key of outlines.keys()) if (key.startsWith(prefix)) outlines.delete(key);
    try {
      const storage = globalThis.localStorage;
      for (let index = (storage?.length ?? 0) - 1; index >= 0; index--) {
        const key = storage.key(index);
        if (key?.startsWith(storagePrefix + prefix)) storage.removeItem(key);
      }
    } catch { /* Storage access is optional. */ }
    if (selected?.courseId === courseId) newSelection(null);
  }

  nodes['lesson-run'].addEventListener('click', () => run());
  nodes['lesson-outline-start'].addEventListener('click', analyzeOutline);
  nodes['lesson-original'].addEventListener('click', () => { const file = activeFile(); if (file) return openOriginal(file); });
  nodes['lesson-bot-form'].addEventListener('submit', event => {
    event.preventDefault();
    const question = nodes['lesson-bot-question'].value.trim().slice(0, 300).toWellFormed().trim();
    if (question) return run({ question });
  });
  return { select: newSelection, reset: () => newSelection(null), render, renderOutline, renderProgress, discardCourse,
    isSelected(fileName, hash) { const file = activeFile(); return file?.fileName === fileName && file.hash === hash; },
    focusAssistant() { nodes['lesson-bot'].open = true; nodes['lesson-bot-question'].focus?.(); } };
}
