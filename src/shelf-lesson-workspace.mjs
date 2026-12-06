import { classNumber, courseLessonPages, lessonDraft, requestLesson } from './shelf-lesson-client.mjs';

const emptyLesson = () => ({ title: '', topics: [], quiz: [], next: 0, total: 0, done: [] });
const topicKey = title => title.normalize('NFKC').trim().toLowerCase();
const storagePrefix = 'lectureshelf:lesson:1:';
const outlinePrefix = 'lectureshelf:outline:1:';
const permissionPrefix = 'lectureshelf:course-ai:1:';

function mergeBy(previous, additions, identify) {
  const seen = new Set(previous.map(identify));
  return [...previous, ...additions.filter(value => {
    const key = identify(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  })];
}

export function createLessonWorkspace({ getScope, loadPages, openSource, openOriginal, onProgress, onSelection,
  onFileTopics, t, locationText }) {
  const get = id => document.getElementById(id);
  const nodes = Object.fromEntries(['lesson-coach', 'lesson-title', 'lesson-intro', 'lesson-run', 'lesson-original', 'lesson-status',
    'lesson-topics', 'lesson-detail', 'lesson-quiz', 'lesson-quiz-title', 'lesson-outline', 'lesson-progress',
    'lesson-outline-start', 'lesson-outline-status', 'lesson-auto-status', 'lesson-auto-stop',
    'lesson-bot', 'lesson-bot-context', 'lesson-bot-toggle', 'lesson-bot-minimize', 'lesson-bot-form', 'lesson-bot-question', 'lesson-bot-answer']
    .map(id => [id, get(id)]));
  const memory = new Map();
  const outlines = new Map();
  const outlining = new Set();
  const permissions = new Map();
  const deferred = new Map();
  let timer = null, timerKey = null;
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

  function permission(courseId) {
    if (permissions.has(courseId)) return permissions.get(courseId);
    try { return globalThis.localStorage?.getItem(permissionPrefix + courseId); }
    catch { return null; }
  }

  const permitted = courseId => ['manual', 'auto'].includes(permission(courseId));
  function permit(courseId, automatic = false) {
    const mode = automatic || permission(courseId) === 'auto' ? 'auto' : 'manual';
    permissions.set(courseId, mode);
    try { globalThis.localStorage?.setItem(permissionPrefix + courseId, mode); } catch { /* Keep permission for this session. */ }
  }

  function authorize(courseId) {
    if (permitted(courseId)) return true;
    if (!globalThis.confirm(t('Allow AI for this course? Selected text and your questions will be sent to ILMU. You can turn it off.'))) return false;
    permit(courseId);
    return true;
  }

  function revoke(courseId) {
    permissions.delete(courseId);
    try { globalThis.localStorage?.removeItem(permissionPrefix + courseId); } catch { /* Permission was session-only. */ }
  }

  function getOutline(key) {
    if (!key) return null;
    if (!outlines.has(key)) {
      let cached;
      try { cached = JSON.parse(globalThis.localStorage?.getItem(outlinePrefix + key) ?? 'null'); } catch { /* Use the current session. */ }
      if (cached && Array.isArray(cached.topics) && Number.isInteger(cached.next) && Number.isInteger(cached.total)) outlines.set(key, cached);
    }
    return outlines.get(key);
  }

  function saveOutline(key, outline) {
    outlines.set(key, outline);
    try { globalThis.localStorage?.setItem(outlinePrefix + key, JSON.stringify({ ...outline, notice: '' })); } catch { /* Keep the current session. */ }
  }

  function current(capture) {
    const file = activeFile();
    return file && capture.version === version && keyFor(file) === capture.key;
  }
  function newSelection(file, analyze = true) {
    version++;
    selected = file;
    activeTopic = null;
    pending = askPending = false;
    notice = '';
    nodes['lesson-bot-question'].value = '';
    nodes['lesson-bot-answer'].replaceChildren();
    render();
    onSelection();
    if (analyze && file?.status === 'indexed' && permission(file.courseId) === 'auto' && !read(file).next
        && !outlining.has(outlineKey())) return run();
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
    nodes['lesson-bot-toggle'].title = t('AI study assistant. Click to ask a question.');
    nodes['lesson-bot-minimize'].title = t('Minimize assistant');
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

  async function run({ question = '' } = {}) {
    const asking = Boolean(question);
    const file = activeFile();
    if (!file || pending || askPending) return;
    const { language, map } = getScope();
    const topic = activeTopic;
    const capture = { version, key: keyFor(file) };
    if (!authorize(file.courseId)) return;
    const previous = read(file);
    if (asking) askPending = true;
    else pending = true;
    notice = '';
    render();
    try {
      let { pages } = await loadPages(file);
      if (!current(capture) || !permitted(file.courseId) || (asking && topic !== activeTopic)) return;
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
      notice = t('Reading the approved excerpts…');
      render();
      const result = await requestLesson(draft, '', { signal: AbortSignal.timeout(18000) });
      if (!current(capture) || !permitted(file.courseId) || (asking && topic !== activeTopic)) return;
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
        save(file, { ...previous, title: previous.next ? previous.title : result.title, topics, quiz, next: draft.next, total: draft.total });
        activeTopic ??= topics[0] ?? null;
        onProgress();
        onFileTopics();
        renderOutline();
      }
    } catch {
      if (current(capture)) notice = t('AI could not finish. The original is still available.');
    } finally {
      if (current(capture)) {
        askPending = pending = false;
        render();
        schedule();
      }
    }
  }

  function renderOutline() {
    const list = nodes['lesson-outline'];
    list.replaceChildren();
    const { map, courseId } = getScope();
    const key = outlineKey();
    const outline = getOutline(key);
    const allowed = permission(courseId) === 'auto';
    nodes['lesson-auto-stop'].hidden = !allowed;
    nodes['lesson-outline-start'].disabled = !key || outlining.has(key) || (outline?.next > 0 && outline.next >= outline.total);
    nodes['lesson-outline-start'].textContent = t(outline?.next ? 'Analyze next outline section' : 'Generate AI outline');
    if (outlining.has(key)) nodes['lesson-outline-status'].textContent = t('Reading the approved excerpts…');
    else if (outline) nodes['lesson-outline-status'].textContent = outline.notice
      || t('{count}/{total} materials sampled.').replace('{count}', outline.next).replace('{total}', outline.total);
    else nodes['lesson-outline-status'].textContent = '';
    nodes['lesson-auto-status'].textContent = outlining.has(key) || outline ? nodes['lesson-outline-status'].textContent
      : allowed ? t('AI will organize the course once local indexing finishes.') : '';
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
            row.append(action(topic.title, () => { newSelection(file, false); showTopic(topic); }));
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

  function schedule() {
    const { map, courseId } = getScope();
    const key = outlineKey();
    if (timer && timerKey !== key) { clearTimeout(timer); timer = null; }
    if (!key || timer || pending || askPending || outlining.has(key) || permission(courseId) !== 'auto'
        || map.coverage?.partial || map.coverage?.unindexed) return;
    const outline = getOutline(key);
    if (outline && ((outline.total && outline.next >= outline.total) || deferred.get(key)?.blocked)) return;
    const delay = deferred.get(key)?.until ? Math.max(1500, deferred.get(key).until - Date.now()) : 1500;
    timerKey = key;
    timer = setTimeout(() => { timer = null; if (outlineKey() === key && permission(courseId) === 'auto') void analyzeOutline(true); }, delay);
    timer.unref?.();
  }

  async function analyzeOutline(automatic = false) {
    const key = outlineKey();
    if (!key || outlining.has(key) || pending || askPending) return schedule();
    const scope = getScope();
    if (automatic ? permission(scope.courseId) !== 'auto' : !authorize(scope.courseId)) return;
    if (!automatic) { permit(scope.courseId, true); deferred.delete(key); }
    const previous = getOutline(key) ?? { topics: [], next: 0, total: 0, notice: '' };
    const pages = courseLessonPages(scope.map);
    const draft = lessonDraft({ file: { courseId: scope.courseId, fileName: scope.courseName || 'Course' },
      revision: scope.map.materialRevision, language: scope.language, pages, cursor: previous.next, operation: 'course' });
    if (!draft) {
      saveOutline(key, { ...previous, total: pages.length, notice: t('No indexed text is available for analysis.') });
      renderOutline();
      return;
    }
    outlining.add(key);
    renderOutline();
    try {
      const result = await requestLesson(draft, '', { signal: AbortSignal.timeout(18000) });
      if (!permitted(scope.courseId) || outlineKey() !== key) return;
      if (result.status !== 'ready') {
        if (result.reason === 'quota' && !deferred.has(key)) {
          deferred.set(key, { until: Date.now() + 65_000 });
          saveOutline(key, { ...previous, notice: t('AI is waiting for the next analysis window. Materials are still available.') });
          return;
        }
        throw Error('Outline unavailable');
      }
      deferred.delete(key);
      saveOutline(key, { topics: mergeBy(previous.topics, result.topics, topic => topic.ref.fileName + topic.title),
        next: draft.next, total: draft.total, notice: '' });
      for (const file of scope.map.files) {
        const mapped = result.topics.filter(({ ref }) => ref.fileName === file.fileName && ref.hash === file.hash);
        if (!mapped.length) continue;
        const lesson = read(file);
        save(file, { ...lesson, topics: mergeBy(lesson.topics, mapped, item => topicKey(item.title)) });
        if (activeFile()?.hash === file.hash) activeTopic ??= read(file).topics[0];
      }
      onFileTopics();
      onProgress();
      render();
    } catch {
      deferred.set(key, { blocked: true });
      saveOutline(key, { ...previous, notice: t('AI paused this course. Select Generate AI outline to continue.') });
    } finally {
      outlining.delete(key);
      if (outlineKey() === key) renderOutline();
      schedule();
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
    revoke(courseId);
    const prefix = '[' + JSON.stringify(courseId) + ',';
    for (const key of memory.keys()) if (key.startsWith(storagePrefix + prefix)) memory.delete(key);
    for (const key of outlines.keys()) if (key.startsWith(prefix)) outlines.delete(key);
    try {
      const storage = globalThis.localStorage;
      for (let index = (storage?.length ?? 0) - 1; index >= 0; index--) {
        const key = storage.key(index);
        if (key?.startsWith(storagePrefix + prefix) || key?.startsWith(outlinePrefix + prefix)) storage.removeItem(key);
      }
    } catch { /* Storage access is optional. */ }
    if (selected?.courseId === courseId) newSelection(null);
  }

  nodes['lesson-run'].addEventListener('click', () => run());
  nodes['lesson-outline-start'].addEventListener('click', () => analyzeOutline());
  nodes['lesson-auto-stop'].addEventListener('click', () => { revoke(getScope().courseId); renderOutline(); });
  nodes['lesson-bot-minimize'].addEventListener('click', () => {
    nodes['lesson-bot'].open = false;
    nodes['lesson-bot-toggle'].focus?.();
  });
  nodes['lesson-original'].addEventListener('click', () => { const file = activeFile(); if (file) return openOriginal(file); });
  nodes['lesson-bot-form'].addEventListener('submit', event => {
    event.preventDefault();
    const question = nodes['lesson-bot-question'].value.trim().slice(0, 300).toWellFormed().trim();
    if (question) return run({ question });
  });
  return { select: newSelection, reset: () => newSelection(null), render, renderOutline, renderProgress, discardCourse,
    permit, schedule, topicsFor: file => read(file).topics, selectTopic(file, topic) { newSelection(file, false); showTopic(topic); },
    isSelected(fileName, hash) { const file = activeFile(); return file?.fileName === fileName && file.hash === hash; },
    focusAssistant() { nodes['lesson-bot'].open = true; nodes['lesson-bot-question'].focus?.(); } };
}
