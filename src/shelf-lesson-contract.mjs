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
export const LESSON_PRACTICE_MAX_SOURCES = 12;
export const isSourceBoundAssessment = assessment => ['lesson-practice','variant','grade'].includes(assessment);

const quoteSentences = new Intl.Segmenter('en', {granularity:'sentence'});
const quoteWords = new Intl.Segmenter('en', {granularity:'word'});

export function shortPracticeQuote(value, olderWindow = false) {
  const text = typeof value === 'string' ? value.trim() : '';
  const limit = 180;
  if (text.length <= limit) return text;
  const sentences = Array.from(quoteSentences.segment(text), item=>item.segment.trim());
  const lines = text.split(/\r?\n/u).map(line=>line.trim());
  const complete = (olderWindow ? [...sentences.slice(1,-1),...lines.slice(1,-1)] : [...sentences,...lines])
    .find(part=>part.length>=24 && part.length<=limit && /\p{L}/u.test(part) && !isAdministrativeTopic(part));
  if (complete) return complete;
  const words = quoteWords.segment(text);
  const start = olderWindow ? (words.containing(0)?.segment.length ?? 0) : 0;
  const boundary = words.containing(start+limit);
  return text.slice(start,boundary?.index ?? text.length).trim();
}

export function isAdministrativeTopic(text) {
  return /^\s*(?:\d+[.)]\s*|[•#-]+\s*)?(?:references?|bibliography|further reading|recommended readings?|reading list|course outline|syllabus|agenda|table of contents|acknowledg(?:e)?ments?|grading policy|submission deadlines?|software installation|rujukan|bibliografi|senarai bacaan|bacaan tambahan|penghargaan|参考文献|参考资料|参考书目|推荐阅读|阅读书目|延伸阅读|课程大纲|目录|感谢|致谢|评分标准|提交截止|软件安装)(?=$|[\s:：.(（]|[\p{Script=Han}])/iu.test(text ?? '');
}

function isAdministrativeQuestion(text) {
  return /\b(?:syllabus|bibliograph(?:y|ic)|reading list|office hours|submission deadline|grading policy|recommended (?:text)?books?|assigned reading|software (?:version|installation))\b|参考文献|参考书目|参考书(?:是|籍|名)|推荐(?:读物|书籍|教材|阅读)|(?:哪个|哪本|哪一本)(?:参考)?(?:书籍|书|教材)|(?:提交|作业)截止|课程大纲|安装(?:什么|哪个|哪种|哪个版本)|\b(?:bibliografi|senarai bacaan|bacaan wajib|buku (?:teks )?(?:rujukan|disyorkan)|tarikh akhir|waktu pejabat)\b/iu.test(text);
}
export const ANALYSIS_BODY_BYTES = 128 * 1024;
export const GENERAL_ASSISTANT = 'assistant-general';
export const GENERAL_ASSISTANT_SCOPE = 'lectureshelf-general';
export const GENERAL_ASSISTANT_REVISION = '0'.repeat(64);
export const isCourseAI = value => ['analyze', 'assistant', GENERAL_ASSISTANT].includes(value?.operation);
export const isAsk = value => ['ask', 'assistant', GENERAL_ASSISTANT].includes(value?.operation);

export function parseLessonIntent(value) {
  if (value?.operation === GENERAL_ASSISTANT) {
    const hasHistory=Object.hasOwn(value,'history');
    if (!only(value,['operation','question',...(hasHistory?['history']:[])]) || !validText(value.question,1200)) return null;
    if (hasHistory && (!Array.isArray(value.history) || value.history.length>4 || !value.history.every(turn=>
      only(turn,['question','answer']) && validText(turn.question,300) && validText(turn.answer,500)))) return null;
    return value;
  }
  if (isCourseAI(value)) {
    const hasHistory = Object.hasOwn(value, 'history'), hasKnowledge = Object.hasOwn(value, 'knowledge'), localized = Object.hasOwn(value, 'localized'), assessment = Object.hasOwn(value, 'assessment');
    if (!only(value, ['operation', 'material', 'topic', 'question', ...(hasHistory ? ['history'] : []), ...(hasKnowledge ? ['knowledge'] : []), ...(localized ? ['localized'] : []), ...(assessment ? ['assessment'] : [])])
      || !validText(value.material, 130)) return null;
    if (value.operation === 'analyze') return !assessment && !hasHistory && !hasKnowledge && (!localized || value.localized === true) && value.topic === '' && value.question === '' ? value : null;
    if (localized || (assessment && (!['generate','variant','grade','lesson-practice'].includes(value.assessment) || hasHistory))) return null;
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
    return value.title === '' && !value.topics.length && !value.quiz.length && validText(value.answer, isCourseAI(input.study) ? 5000 : 1000)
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

function assistantSourceQuote(excerpt, question, answer) {
  const terms = text=>new Set(text.normalize('NFKC').toLowerCase().match(/[a-z][a-z0-9_]{2,}|\p{Script=Han}{2}/gu)??[]);
  const questionTerms=terms(question), answerTerms=terms(answer);
  const lines=excerpt.match(/[^\r\n]+(?:\r?\n|$)/gu)??[];
  const continued=lines.slice(0,-1).flatMap((line,i)=>!/[.!?。！？]$/u.test(line.trim())&&/[.!?。！？]$/u.test(lines[i+1].trim())?[line+lines[i+1]]:[]);
  const candidates=[...Array.from(quoteSentences.segment(excerpt),item=>item.segment),...lines,...continued]
    .map(text=>text.trim()).filter(text=>text.length>=24 && text.length<=180 && excerpt.includes(text)
      && !isAdministrativeTopic(text) && !/^(?:[\w-]+\s*\|\s*)?(?:lecture|lab|lesson|exercise)\s+\d+\b/iu.test(text));
  let quote=shortPracticeQuote(excerpt),best=0;
  for(const candidate of candidates){
    const score=[...terms(candidate)].reduce((sum,term)=>sum+(questionTerms.has(term)?1:0)+(answerTerms.has(term)?3:0),0);
    if(score>best || (score>0 && score===best && candidate.length<quote.length)){quote=candidate;best=score;}
  }
  return quote;
}

export function lessonProviderResult(value, input) {
  if (!value || Array.isArray(value) || typeof value !== 'object') return null;
  if (input.study.operation===GENERAL_ASSISTANT) {
    if (!only(value,['answer']) || typeof value.answer!=='string') return null;
    const {schema,requestId,courseId,materialRevision,language}=input;
    return parseLessonResult({schema,requestId,courseId,materialRevision,language,title:'',topics:[],quiz:[],answer:value.answer.trim(),evidence:[]},input);
  }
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
    if (Object.hasOwn(content,'sourceIds')) {
      const ids = typeof content.sourceIds === 'string' ? [content.sourceIds] : content.sourceIds;
      if (!validText(content.answer,5000)||!Array.isArray(ids) || ids.length > 12 || !ids.every(id=>typeof id==='string')) return null;
      const wanted = new Set(ids.map(id=>id.trim()));
      const citations = input.sources.filter(source=>wanted.has(source.id)).slice(0,4)
        .map(source=>({sourceId:source.id,quote:assistantSourceQuote(source.excerpt,input.study.question,content.answer)})).filter(citation=>citation.quote);
      if (ids.length && !citations.length) return null;
      content.evidence = citations;
      delete content.sourceIds;
      return parseLessonResult(content,input);
    }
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

export function assistantLanguageMatches(answer, language) {
  const prose = answer.replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+/gu,' ');
  const han = (prose.match(/\p{Script=Han}/gu) ?? []).length;
  const words = prose.match(/\p{Script=Latin}+/gu) ?? [];
  const english = new Set(words.map(word=>word.toLowerCase()).filter(word=>/^(?:the|this|because|when|why|which|you|are|can|is|with|and|it|yes|no|correct|incorrect|depends|true|false)$/u.test(word))).size;
  const malay = new Set(words.map(word=>word.toLowerCase()).filter(word=>/^(?:ialah|adalah|kerana|apabila|bahawa|yang|untuk|dengan|boleh|anda|dan|ini|itu|tidak)$/u.test(word))).size;
  if (language === 'zh') return han >= Math.max(2,Math.ceil(words.length/8)) || (words.length<5 && english===0 && malay===0);
  if (han>=4 && han>=words.length) return false;
  return language==='ms' ? english<4 || malay>0 : malay<4 || english>0;
}

export function practiceLanguageMatches(question, language) {
  const { prompt, explanation, options, kind, answer, rubric } = question;
  if (![prompt,explanation].every(text=>typeof text==='string'&&assistantLanguageMatches(text,language))) return false;
  const fields = kind==='short_answer' ? [answer,...(rubric ?? [])] : options ?? [];
  return fields.every(text=>typeof text==='string'&&assistantLanguageMatches(text,language));
}

function assessmentEnvelope(value, input) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || !Object.hasOwn(value,'result')) return false;
  const bindings = ['schema', 'requestId', 'courseId', 'materialRevision', 'language'];
  const allowed = new Set(['result', 'evidence', ...bindings]);
  return Object.keys(value).every(key=>allowed.has(key) && (!bindings.includes(key) || value[key]===input[key]));
}

export function assessmentProviderResult(value, input) {
  const mode = input.study.assessment;
  if (mode === 'variant' && value && !Object.hasOwn(value,'result') && Object.hasOwn(value,'kind')) {
    const {kind,prompt,explanation,answer,sourceId,options,rubric,short_rubric,shortRubric,quote,...metadata}=value;
    value={...metadata,result:{kind,prompt,explanation,answer,sourceId,options,rubric,short_rubric,shortRubric,quote}};
  }
  if (!mode || !assessmentEnvelope(value,input)) return null;
  if (mode === 'lesson-practice' || mode === 'variant') return bindLessonPractice(value,input);
  if (mode === 'grade' && (Object.hasOwn(value.result ?? {},'sourceId') || !Object.hasOwn(value,'evidence'))) {
    const {status,feedback:rawFeedback,sourceId} = value.result ?? {};
    const feedback = typeof rawFeedback === 'string' ? rawFeedback.trim() : '';
    const source = approvedAssessmentSource(input,sourceId);
    if (!['correct','partial','incorrect','uncertain'].includes(status) || !validText(feedback,1600) || !source) return null;
    return boundAssessmentResult(input,{status,feedback},[{sourceId:source.id,quote:source.excerpt}]);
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
  } else if (!Array.isArray(value.result) || !value.result.length || value.result.length > 5) return null;
  return boundAssessmentResult(input,value.result,verifiedEvidence);
}

function approvedAssessmentSource(input,id) {
  return id === undefined && input.sources.length === 1 ? input.sources[0] : input.sources.find(source=>source.id===id);
}

function boundAssessmentResult(input,result,evidence) {
  const {schema,requestId,courseId,materialRevision,language}=input;
  return parseLessonResult({schema,requestId,courseId,materialRevision,language,title:'',topics:[],quiz:[],
    answer:JSON.stringify(result),evidence},input);
}

// The model chooses an allowed ID; the server supplies the original quotation.
function bindLessonPractice(value, input) {
  const variant = input.study.assessment === 'variant';
  const candidates = Array.isArray(value.result) ? value.result
    : variant && value.result && typeof value.result === 'object' ? [value.result] : null;
  if (!candidates || (!variant && candidates.length > 5)) return null;
  const evidence = new Map(), prompts = new Set(), result = [];
  for (const q of candidates.slice(0,5)) {
    const source = q && (variant || Object.hasOwn(q,'sourceId')) && approvedAssessmentSource(input,q.sourceId);
    const quote = source?.excerpt;
    const prompt = typeof q?.prompt === 'string' ? q.prompt.trim() : '';
    const explanation = typeof q?.explanation === 'string' ? q.explanation.trim() : '';
    const key = prompt.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    if (!validText(quote,1200) || isAdministrativeTopic(quote) || !validText(prompt,700) || !validText(explanation,900)
        || isAdministrativeQuestion(prompt) || !key || prompts.has(key)) continue;
    const question = {kind:q.kind,prompt,explanation,sourceId:source.id};
    if (q.kind === 'single_choice') {
      const answer = typeof q.answer === 'string' && /^\d+$/u.test(q.answer.trim()) ? Number(q.answer) : q.answer;
      if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 5
          || !q.options.every(option => validText(option,300))
          || new Set(q.options.map(option => option.normalize('NFKC').toLowerCase())).size !== q.options.length
          || !Number.isInteger(answer) || answer < 0 || answer >= q.options.length) continue;
      question.options = q.options;
      question.answer = answer;
    } else if (q.kind === 'true_false') {
      const booleanText = variant && typeof q.answer === 'string' ? q.answer.trim().toLowerCase() : '';
      const answer = booleanText === 'true' ? true : booleanText === 'false' ? false : q.answer;
      if (typeof answer !== 'boolean') continue;
      question.answer = answer;
    } else if (q.kind === 'short_answer') {
      // When a variant carries only a concise reference answer, grade against that answer.
      const fallbackRubric = variant && validText(q.answer,350) ? [q.answer] : undefined;
      const rawRubric = q.rubric ?? q.short_rubric ?? (variant ? q.shortRubric ?? fallbackRubric : undefined);
      const rubric = typeof rawRubric === 'string' ? [rawRubric.trim()] : rawRubric;
      if (!validText(q.answer,900) || !Array.isArray(rubric) || !rubric.length || rubric.length > 6
          || !rubric.every(point=>validText(point,350))) continue;
      question.answer = q.answer;
      question.rubric = rubric;
    } else continue;
    // Keep the synthesis fields bounded. Quotes travel once in evidence, not in the answer.
    const answer = JSON.stringify([...result,question]);
    if (answer.length > 5000 || (evidence.size === 4 && !evidence.has(source.id))) continue;
    prompts.add(key);
    evidence.set(source.id,{sourceId:source.id,quote});
    result.push(question);
  }
  if (!result.length) return null;
  return boundAssessmentResult(input,result,[...evidence.values()]);
}
