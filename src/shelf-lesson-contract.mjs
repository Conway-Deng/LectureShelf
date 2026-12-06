const validText = (value, max) => typeof value === 'string' && value.length > 0
  && value.length <= max && value === value.trim() && value.isWellFormed();

function only(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function parseLessonIntent(value) {
  if (!only(value, ['operation', 'material', 'topic', 'question']) || !validText(value.material, 130)) return null;
  if (['lesson', 'course'].includes(value.operation) && value.topic === '' && value.question === '') return value;
  if (value.operation === 'ask' && (value.topic === '' || validText(value.topic, 90)) && validText(value.question, 300)) return value;
  return null;
}

export function parseLessonResult(value, input) {
  const bindings = ['schema', 'requestId', 'courseId', 'materialRevision', 'language'];
  const result = ['title', 'topics', 'quiz', 'answer', 'evidence'];
  if (!only(value, [...bindings, ...result]) || bindings.some(field => value[field] !== input[field])) return null;
  const excerpts = new Map(input.sources.map(({ id, excerpt }) => [id, excerpt]));
  const cited = (citation) => only(citation, ['sourceId', 'quote']) && validText(citation.quote, 400)
    && excerpts.get(citation.sourceId)?.includes(citation.quote);
  if (!Array.isArray(value.topics) || !Array.isArray(value.quiz) || !Array.isArray(value.evidence)) return null;
  if (input.study.operation === 'ask') {
    return value.title === '' && !value.topics.length && !value.quiz.length && validText(value.answer, 1000)
      && value.evidence.length <= 3 && value.evidence.every(cited) ? value : null;
  }
  if (!validText(value.title, 110) || value.answer !== '' || value.evidence.length > 4 || !value.evidence.every(cited)
      || value.topics.length > 5 || value.quiz.length > (input.study.operation === 'course' ? 0 : 3)) return null;
  const titles = new Set();
  for (const topic of value.topics) {
    if (!only(topic, ['title', 'explanation', 'evidence']) || !validText(topic.title, 90)
        || !validText(topic.explanation, 520) || !cited(topic.evidence)) return null;
    const title = topic.title.normalize('NFKC').toLowerCase();
    if (titles.has(title)) return null;
    titles.add(title);
  }
  for (const question of value.quiz) {
    if (!only(question, ['question', 'options', 'correct', 'explanation', 'evidence'])
        || !validText(question.question, 240) || !Array.isArray(question.options) || question.options.length !== 3
        || !question.options.every(option => validText(option, 140)) || new Set(question.options).size !== 3
        || !Number.isInteger(question.correct) || question.correct < 0 || question.correct >= question.options.length
        || !validText(question.explanation, 360) || !cited(question.evidence)) return null;
  }
  return value;
}

export function lessonProviderResult(value, input) {
  if (!value || Array.isArray(value) || typeof value !== 'object') return null;
  const { study: echoedIntent, lessons: redundantList, ...content } = value;
  if (echoedIntent !== undefined && (!parseLessonIntent(echoedIntent)
      || Object.keys(input.study).some(key => input.study[key] !== echoedIntent[key]))) return null;
  if (redundantList !== undefined && input.study.operation !== 'course') return null;
  // Outline requests cannot publish exercises. Some Flash responses include
  // them anyway; the outline still has to pass the original citation checks.
  if (input.study.operation === 'course' && Array.isArray(content.quiz)) content.quiz = [];
  const unwrapEvidence = (item) => Array.isArray(item?.evidence) && item.evidence.length === 1
    ? { ...item, evidence: item.evidence[0] } : item;
  for (const key of ['topics', 'quiz']) if (Array.isArray(content[key])) content[key] = content[key].map(unwrapEvidence);
  return parseLessonResult(content, input);
}
