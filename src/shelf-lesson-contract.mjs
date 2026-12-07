const validText = (value, max) => typeof value === 'string' && value.length > 0
  && value.length <= max && value === value.trim() && value.isWellFormed();

function only(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function isKnowledgeTitle(value) {
  return validText(value, 90)
    && !/^(?:(?:paragraph|slide|page|line|section|topic|chapter|perenggan|slaid|halaman|baris|bahagian|topik|bab)[\s.:#-]*\d+|第?[\s\d一二三四五六七八九十]+[段页頁行张張节節课課章]|(?:段落|幻灯片|投影片|知识点|知識點|章节|章節)\s*\d+)[.!。]?$/iu.test(value);
}

export const ANALYSIS_MAX_SOURCES = 64;
export const ANALYSIS_BODY_BYTES = 128 * 1024;
export const isCourseAI = value => ['analyze', 'assistant'].includes(value?.operation);
export const isAsk = value => ['ask', 'assistant'].includes(value?.operation);

export function parseLessonIntent(value) {
  if (isCourseAI(value)) {
    const hasHistory = Object.hasOwn(value, 'history'), hasKnowledge = Object.hasOwn(value, 'knowledge'), localized = Object.hasOwn(value, 'localized'), assessment = Object.hasOwn(value, 'assessment');
    if (!only(value, ['operation', 'material', 'topic', 'question', ...(hasHistory ? ['history'] : []), ...(hasKnowledge ? ['knowledge'] : []), ...(localized ? ['localized'] : []), ...(assessment ? ['assessment'] : [])])
      || !validText(value.material, 130)) return null;
    if (value.operation === 'analyze') return !assessment && !hasHistory && !hasKnowledge && (!localized || value.localized === true) && value.topic === '' && value.question === '' ? value : null;
    if (localized || (assessment && (!['generate','variant','grade'].includes(value.assessment) || hasHistory))) return null;
    if (value.topic !== '' && !validText(value.topic, 90) || !validText(value.question, 1200)) return null;
    if (hasHistory && (!Array.isArray(value.history) || value.history.length > 4 || !value.history.every(turn =>
      only(turn, ['question', 'answer']) && validText(turn.question, 300) && validText(turn.answer, 500)))) return null;
    if (hasKnowledge && !validText(value.knowledge, 1600)) return null;
    return value;
  }
  const hasHistory = value && Object.hasOwn(value, 'history');
  if (!only(value, ['operation', 'material', 'topic', 'question', ...(hasHistory ? ['history'] : [])]) || !validText(value.material, 130)) return null;
  if (hasHistory && (value.operation !== 'ask' || !Array.isArray(value.history) || value.history.length > 2 || !value.history.every(turn =>
    only(turn, ['question', 'answer']) && validText(turn.question, 120) && validText(turn.answer, 160)))) return null;
  if (['lesson', 'course'].includes(value.operation) && value.topic === '' && value.question === '') return value;
  if (value.operation === 'ask' && (value.topic === '' || validText(value.topic, 90)) && validText(value.question, 300)) return value;
  return null;
}

export function validTranslations(value) {
  return only(value, ['en','zh','ms']) && ['en','zh','ms'].every(lang => only(value[lang], ['title','explanation']) && isKnowledgeTitle(value[lang].title) && validText(value[lang].explanation, 700));
}

export function parseLessonResult(value, input) {
  const bindings = ['schema', 'requestId', 'courseId', 'materialRevision', 'language'];
  const result = ['title', 'topics', 'quiz', 'answer', 'evidence'];
  const classified = input.study.operation === 'analyze' && value && Object.hasOwn(value, 'classification');
  if (classified) result.push('classification');
  if (input.study.operation === 'analyze' && Object.hasOwn(value || {}, 'omittedTopics')) {
    if (!Number.isSafeInteger(value.omittedTopics) || value.omittedTopics < 1 || value.omittedTopics > 64) return null;
    result.push('omittedTopics');
  }
  if (!only(value, [...bindings, ...result]) || bindings.some(field => value[field] !== input[field])) return null;
  const excerpts = new Map(input.sources.map(({ id, excerpt }) => [id, excerpt]));
  const cited = (citation) => only(citation, ['sourceId', 'quote']) && validText(citation.quote, isCourseAI(input.study) ? 1200 : 400)
    && excerpts.get(citation.sourceId)?.includes(citation.quote);
  if (!Array.isArray(value.topics) || !Array.isArray(value.quiz) || !Array.isArray(value.evidence)) return null;
  if (isAsk(input.study)) {
    return value.title === '' && !value.topics.length && !value.quiz.length && validText(value.answer, input.study.operation === 'assistant' ? 5000 : 1000)
      && value.evidence.length <= (isCourseAI(input.study) ? 4 : 3) && value.evidence.every(cited) ? value : null;
  }
  if (!validText(value.title, 110) || value.answer !== '' || value.evidence.length > 4 || !value.evidence.every(cited)
      || value.topics.length > (isCourseAI(input.study) ? 12 : 5) || value.quiz.length > (input.study.operation === 'course' ? 0 : 3)) return null;
  if (classified) {
    const c = value.classification;
    if (c !== null && (!only(c, ['kind', 'number', 'evidence']) || !['lecture','lab','exercise','other'].includes(c.kind)
      || (c.number !== null && (!Number.isInteger(c.number) || c.number < 1 || c.number > 999)) || !cited(c.evidence))) return null;
  }
  const titles = new Set();
  for (const topic of value.topics) {
    if (!only(topic, ['title', 'explanation', 'evidence', ...(input.study.localized ? ['translations'] : [])]) || (input.study.localized && (!validTranslations(topic.translations) || topic.title !== topic.translations.en.title || topic.explanation !== topic.translations.en.explanation)) || !isKnowledgeTitle(topic.title)
        || !validText(topic.explanation, isCourseAI(input.study) ? 1600 : 520) || !cited(topic.evidence)) return null;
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

export function matchVerbatimSpan(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string') return null;
  const trimmed = needle.trim();
  if (!trimmed) return null;
  if (haystack.includes(trimmed)) return trimmed.length <= 1200 ? trimmed : null;
  const normNeedle = trimmed.replace(/\s+/gu, ' ');
  if (!normNeedle) return null;
  const norm = [], starts = [], ends = [];
  for (let i = 0; i < haystack.length; i++) {
    const ch = haystack[i];
    if (/\s/u.test(ch)) {
      if (norm.length && norm.at(-1) !== ' ') {
        norm.push(' ');
        starts.push(i);
        ends.push(i);
      } else if (norm.length) {
        ends[ends.length - 1] = i;
      }
    } else {
      norm.push(ch);
      starts.push(i);
      ends.push(i);
    }
  }
  if (norm.at(-1) === ' ') { norm.pop(); starts.pop(); ends.pop(); }
  const normHaystack = norm.join('');
  const pos = normHaystack.indexOf(normNeedle);
  if (pos < 0) return null;
  const recovered = haystack.slice(starts[pos], ends[pos + normNeedle.length - 1] + 1);
  return recovered.length > 0 && recovered.length <= 1200 && haystack.includes(recovered) ? recovered : null;
}

function resolveSourceCitation(sources, sourceId, quote) {
  if (!validText(typeof quote === 'string' ? quote.trim() : '', 1200)) return null;
  const exactSource = sources.find(s => s.id === sourceId);
  if (exactSource) {
    const matched = matchVerbatimSpan(exactSource.excerpt, quote);
    if (matched) return { sourceId: exactSource.id, quote: matched };
  }
  const matches = [];
  for (const s of sources) {
    const matched = matchVerbatimSpan(s.excerpt, quote);
    if (matched) matches.push({ sourceId: s.id, quote: matched });
  }
  return matches.length === 1 ? matches[0] : null;
}

// Compact provider output avoids forcing the model to reproduce internal IDs.
// Binding is performed only by the trusted adapter for this exact request.
export function compactAnalysisResult(value, input) {
  if (input.study.operation !== 'analyze' || !only(value, ['title','topics', ...(Object.hasOwn(value || {},'classification') ? ['classification'] : [])]) || !validText(value.title,110)
      || !Array.isArray(value.topics) || value.topics.length > 24) return null;
  const topics = [], seen = new Set();
  let omittedTopics = 0;
  for (const item of value.topics) {
    if (input.study.localized && !validTranslations(item?.translations)) return null;
    const title = input.study.localized ? item.translations.en.title : item?.title;
    const explanation = input.study.localized ? item.translations.en.explanation : item?.explanation;
    const evidence = Array.isArray(item?.evidence) && item.evidence.length === 1 ? item.evidence[0] : item?.evidence;
    if (!isKnowledgeTitle(title) || !validText(explanation,1600)) { omittedTopics++; continue; }
    const resolved = resolveSourceCitation(input.sources, evidence?.sourceId, evidence?.quote);
    if (!resolved) { omittedTopics++; continue; }
    const key = title.normalize('NFKC').toLowerCase();
    if (seen.has(key)) continue;
    if (topics.length === 12) { omittedTopics++; continue; }
    seen.add(key);
    topics.push({title,explanation,...(input.study.localized && {translations:item.translations}),evidence:resolved});
  }
  if (value.topics.length && !topics.length) return null;
  const {schema,requestId,courseId,materialRevision,language}=input;
  const result={schema,requestId,courseId,materialRevision,language,title:value.title,topics,quiz:[],answer:'',evidence:[],...(omittedTopics && {omittedTopics})};
  // Classification is optional; an unsupported classification must not discard valid notes.
  if (value.classification && parseLessonResult({...result,classification:value.classification},input)) result.classification=value.classification;
  return parseLessonResult(result,input);
}

export function lessonProviderResult(value, input) {
  if (!value || Array.isArray(value) || typeof value !== 'object') return null;
  const { study: echoedIntent, lessons: redundantList, ...content } = value;
  if (echoedIntent !== undefined && (!parseLessonIntent(echoedIntent)
      || Object.keys(input.study).some(key => JSON.stringify(input.study[key]) !== JSON.stringify(echoedIntent[key])))) return null;
  if (redundantList !== undefined && input.study.operation !== 'course') return null;
  // Outline requests cannot publish exercises. Some Flash responses include
  // them anyway; the outline still has to pass the original citation checks.
  if (input.study.operation === 'course' && Array.isArray(content.quiz)) content.quiz = [];
  const repairCitation = (citation) => {
    if (!citation || Array.isArray(citation) || typeof citation !== 'object') return citation;
    const excerpt = input.sources.find(s => s.id === citation.sourceId)?.excerpt;
    const matched = excerpt ? matchVerbatimSpan(excerpt, citation.quote) : null;
    return matched ? { ...citation, quote: matched } : citation;
  };
  const unwrapEvidence = (item) => {
    const normalized = Array.isArray(item?.evidence) && item.evidence.length === 1
      ? { ...item, evidence: item.evidence[0] } : item;
    return normalized?.evidence ? { ...normalized, evidence: repairCitation(normalized.evidence) } : normalized;
  };
  if (Array.isArray(content.evidence)) content.evidence = content.evidence.map(repairCitation);
  for (const key of ['topics', 'quiz']) if (Array.isArray(content[key])) content[key] = content[key].map(unwrapEvidence);
  if (Array.isArray(content.topics)) content.topics = content.topics.filter(item => !validText(item?.title, 90) || isKnowledgeTitle(item.title));
  if (input.study.operation === 'assistant') {
    for (const k of ['schema', 'requestId', 'courseId', 'materialRevision', 'language']) {
      if (Object.hasOwn(content, k)) {
        if (content[k] !== input[k]) return null;
      } else {
        content[k] = input[k];
      }
    }
    if (!Object.hasOwn(content, 'title')) content.title = '';
    if (!Object.hasOwn(content, 'topics')) content.topics = [];
    if (!Object.hasOwn(content, 'quiz')) content.quiz = [];
    const rawEvidence = Array.isArray(content.evidence) ? content.evidence
      : (content.evidence && typeof content.evidence === 'object' ? [content.evidence] : []);
    const verified = [];
    const seen = new Set();
    for (const item of rawEvidence) {
      if (!item || Array.isArray(item) || typeof item !== 'object') continue;
      const resolved = resolveSourceCitation(input.sources, item.sourceId, item.quote);
      if (!resolved) continue;
      const key = `${resolved.sourceId}\0${resolved.quote}`;
      if (!seen.has(key) && verified.length < 4) {
        seen.add(key);
        verified.push(resolved);
      }
    }
    if (rawEvidence.length > 0 && verified.length === 0) return null;
    content.evidence = verified;
  }
  return parseLessonResult(content, input);
}

export function assessmentProviderResult(value, input) {
  const mode = input.study.assessment;
  if (!mode || !value || Array.isArray(value) || typeof value !== 'object') return null;
  const bindings = ['schema', 'requestId', 'courseId', 'materialRevision', 'language'];
  const allowed = new Set(['result', 'evidence', ...bindings]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return null;
    if (bindings.includes(key) && value[key] !== input[key]) return null;
  }
  const rawEvidence = Array.isArray(value.evidence) ? value.evidence
    : (value.evidence && typeof value.evidence === 'object' ? [value.evidence] : null);
  if (!rawEvidence?.length) return null;
  const verifiedEvidence = [];
  const seen = new Set();
  for (const item of rawEvidence) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const resolved = resolveSourceCitation(input.sources, item.sourceId, item.quote);
    if (!resolved) return null;
    const id = `${resolved.sourceId}\0${resolved.quote}`;
    if (!seen.has(id) && verifiedEvidence.length < 4) {
      seen.add(id);
      verifiedEvidence.push(resolved);
    }
  }
  if (!verifiedEvidence.length) return null;
  if (mode === 'grade') {
    if (!only(value.result,['status','feedback']) || !['correct','partial','incorrect','uncertain'].includes(value.result.status)
      || !validText(value.result.feedback,1600)) return null;
  } else if (!Array.isArray(value.result) || !value.result.length || value.result.length > (mode==='variant'?1:5)) return null;
  const {schema,requestId,courseId,materialRevision,language}=input;
  return parseLessonResult({schema,requestId,courseId,materialRevision,language,title:'',topics:[],quiz:[],
    answer:JSON.stringify(value.result),evidence:verifiedEvidence},input);
}
