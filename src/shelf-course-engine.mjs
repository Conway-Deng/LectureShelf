import { parseOrganizationRequest } from './shelf-organization-contract.mjs';
import { prepareOrganization, COURSE_AI_BODY_BYTES } from './shelf-organization-wire.mjs';
import { openOrganizationRequest } from './shelf-course-analysis.mjs';
import { GENERAL_ASSISTANT, GENERAL_ASSISTANT_SCOPE, GENERAL_ASSISTANT_REVISION, ANALYSIS_MAX_SOURCES, LESSON_PRACTICE_MAX_SOURCES, isAdministrativeTopic, isSourceBoundAssessment, matchVerbatimSpan, parseLessonResult, shortPracticeQuote } from './shelf-lesson-contract.mjs';
import { classNumber } from './shelf-lesson-client.mjs';

export const fileIdentity = file => JSON.stringify([file.fileName, file.hash]);
export const topicIdentity = topic => JSON.stringify([topic.title.normalize('NFKC').toLowerCase(), topic.ref?.number, topic.ref?.kind]);
export const clip = (value, length) => String(value ?? '').slice(0, length).toWellFormed().trim();
export const ANALYSIS_SCHEMA = 8;
export const ANALYSIS_RECORD = 'file-v8';
export const blankAnalysis = (language = 'en') => ({ schema: ANALYSIS_SCHEMA, language, title: '', topics: [], quiz: [], done: [], next: 0, total: 0, blankLocations: 0, updatedAt: 0, classification: null });

// No sample-only path: every non-whitespace character of every committed
// location is included, in order, without splitting a Unicode surrogate pair.
export function allChunks(pages, file, max = 1500) {
  const chunks = [];
  for (const { ref, text } of pages) {
    if (!ref || ref.courseId !== file.courseId || ref.fileName !== file.fileName || ref.hash !== file.hash) throw new Error('source_scope');
    let buffer = "";
    for (const character of text) {
      if (buffer.length + character.length > max) { if (buffer.trim()) chunks.push({ ref, text: buffer.trim() }); buffer = ""; }
      buffer += character;
    }
    if (buffer.trim()) chunks.push({ ref, text: buffer.trim() });
  }
  return chunks;
}

function draftFromChunks({ courseId, revision, language, study, chunks, cursor = 0, maxSources = study.operation === 'analyze' ? ANALYSIS_MAX_SOURCES : 4 }) {
  const sources = [], references = new Map(), practiceQuotes = new Map();
  const base = { schema: 1, requestId: crypto.randomUUID(), issuedAt: Date.now(), courseId, materialRevision: revision, language, study };
  for (const chunk of chunks.slice(cursor, cursor + maxSources)) {
    if (chunk.ref.courseId !== courseId) throw new Error('source_scope');
    const id = `s${sources.length + 1}`;
    sources.push({ id, courseId, versionHash: chunk.ref.hash, kind: 'other', label: null, excerpt: chunk.text });
    references.set(id, chunk.ref);
    if (chunk.quote) practiceQuotes.set(id,chunk.quote);
  }
  while (sources.length) {
    const input = parseOrganizationRequest({ ...base, sources, consent: { accepted: true, courseId, materialRevision: revision, sourceIds: sources.map(s => s.id) } });
    if (input && prepareOrganization(input) && new TextEncoder().encode(JSON.stringify(input)).length <= COURSE_AI_BODY_BYTES) {
      return { input, references, practiceQuotes, next: cursor + sources.length, total: chunks.length };
    }
    const removed = sources.pop().id;
    references.delete(removed);
    practiceQuotes.delete(removed);
  }
  return null;
}

export function analysisDraft(file, revision, language, chunks, cursor = 0, maxSources = ANALYSIS_MAX_SOURCES, localized = false) {
  return draftFromChunks({ courseId: file.courseId, revision, language, cursor, chunks, maxSources,
    study: { operation: 'analyze', material: clip(file.fileName, 130) || 'Material', topic: '', question: '', ...(localized && {localized:true}) } });
}

export function answerLanguage(question, preference = 'en') {
  const plain = question.replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+/gu, ' ');
  const explicit = plain.match(/(?:answer|reply|respond|explain)\s+(?:me\s+)?in\s+(Chinese|English|Malay|Bahasa Melayu)\b|(?:请\s*用\s*|(?:^|[\s，。；！？：,:])(?:用\s*)?)(中文|英文|英语|马来语|马来文)\s*(?:回答|解释|回复|作答)|(?:jawab|terangkan)\s+dalam\s+(bahasa\s+melayu|bahasa\s+inggeris|bahasa\s+cina)/iu)?.slice(1).find(Boolean);
  if (explicit) return /chinese|中文|cina/iu.test(explicit) ? 'zh' : /malay|melayu|马来/iu.test(explicit) ? 'ms' : 'en';
  const han = (plain.match(/\p{Script=Han}/gu) || []).length;
  const words = plain.match(/[a-z]+/giu) || [];
  if (han >= 2 || (han && words.length < 2)) return 'zh';
  if (words.length) {
    const malay = words.filter(w => /^(?:apa|apakah|bagaimana|mengapa|kenapa|boleh|tolong|jelaskan|terangkan|maksud|yang|dan|untuk|dengan|ialah|adalah|saya|ini|itu|dalam|cara|contoh|berikan|sebutkan)$/iu.test(w)).length;
    const english = words.filter(w => /^(?:what|why|how|please|could|would|does|is|are|the|and|explain|give|show|can|me|this|which|of|to)$/iu.test(w)).length;
    if (malay && english && malay >= 2 && english >= 2) return preference;
    if (malay >= 2 || malay && !english && words.length <= 4) return 'ms';
    if (english || words.length >= 3 || /^(?:hi|hello|thanks|thank you|good morning|good evening)[.!?\s]*$/iu.test(plain)) return 'en';
  }
  return preference;
}

function terms(text) {
  const normalized = text.normalize('NFKC').toLowerCase();
  const latin = normalized.match(/[a-z0-9_]{2,}/gu) || [];
  const ignored = /^(?:the|and|for|this|that|what|how|why|can|you|does|with|from|are|was|explain|about|yang|dan|apa|bagaimana|untuk|ini|itu|dengan)$/u;
  const result = latin.filter(w => !ignored.test(w));
  for (const sequence of normalized.match(/\p{Script=Han}+/gu) || []) {
    const chars = Array.from(sequence);
    if (chars.length === 1) result.push(chars[0]);
    else for (let i = 0; i < chars.length - 1; i++) result.push(chars[i] + chars[i + 1]);
  }
  return [...new Set(result)];
}

function isBoilerplatePassage(text) {
  return /^\s*(?:synopsis|course overview|module overview|topics|outline|agenda|learning outcomes|references|bibliography|reading list|assessment|grading|schedule|timetable|acknowledgements?|contents)\b/iu.test(text)
    || /\b(?:make sure to install|available on windows|you are only allowed to use|replace\s+["']?sorry["']?\s+with your proof|submission deadline|office hours|coursework weight)\b/iu.test(text)
    || /^\s*this module is an introduction\b/iu.test(text);
}

function technicalDensity(text) {
  const hits = text.match(/\b(?:definition|theorem|lemma|proof|tactic|truth table|proposition|implication|conjunction|disjunction|inductive|recursive|function|type|inference|quantifier|predicate|axiom|algorithm|complexity|invariant|syntax|semantics|def|example)\b|:=|∀|∃|→|↔|∧|∨|¬|⊢/giu);
  return Math.min(5, hits ? hits.length : 0);
}

function isPureNoiseChunk(text) {
  const trimmed = String(text ?? '').trim();
  const compact = trimmed.replace(/\s+/gu, '');
  if (compact.length < 28 && !/:=|∀|∃|→|=|O\(/u.test(trimmed)) return true;
  if (trimmed.length < 260 && /^\s*(?:thank\s+you|thanks|any\s+questions\??|questions\??|q\s*&\s*a|end\s+of\s+(?:lecture|slides|module)|references|bibliography|further\s+reading|reading\s+list|table\s+of\s+contents|contents|agenda|lecture\s+outline)\b[\s\S]{0,240}$/iu.test(trimmed)) {
    return technicalDensity(trimmed) === 0;
  }
  if (/^\s*(?:references|bibliography|reading\s+list)\b/iu.test(trimmed) && technicalDensity(trimmed) === 0) return true;
  return false;
}

export function pruneAnalysisChunks(chunks) {
  if (!Array.isArray(chunks) || chunks.length < 4) return chunks;
  const tokenSets = chunks.map(chunk => new Set(terms(chunk.text)));
  const subsumed = new Array(chunks.length).fill(false);
  // Collapse PowerPoint incremental-reveal animations where Slide i is strictly subsumed by Slide i+1.
  for (let i = 0; i < chunks.length - 1; i++) {
    const aRef = chunks[i].ref, bRef = chunks[i + 1].ref;
    if (!aRef || !bRef || aRef.fileName !== bRef.fileName || aRef.number + 1 !== bRef.number) continue;
    const A = tokenSets[i], B = tokenSets[i + 1];
    if (A.size < 4 || B.size < A.size) continue;
    let hits = 0;
    for (const token of A) if (B.has(token)) hits++;
    if (hits / A.size >= 0.88) subsumed[i] = true;
  }
  const notSubsumed = chunks.filter((_, i) => !subsumed[i]);
  const kept = notSubsumed.filter(chunk => !isPureNoiseChunk(chunk.text));
  if (kept.length) return kept;
  if (notSubsumed.length) return notSubsumed;
  return chunks;
}

export function retrieval(map, question, history = [], topic = null, file = null, knowledge = [], fullPassages = null, scopeFile = false, page = null, assessment = null) {
  const isPracticeGen = assessment === 'generate' || assessment === 'variant';
  const practiceQueryText = [topic?.title, topic?.explanation, ...knowledge.flatMap(k => [k.title, ...Object.values(k.translations || {}).map(v => v.title)])].filter(Boolean).join(' ');
  const query = terms(isPracticeGen ? (practiceQueryText || question) : [question, topic?.title, history.at(-1)?.question].filter(Boolean).join(' '));
  const matches = text => query.reduce((score, word) => score + (text.normalize('NFKC').toLowerCase().includes(word) ? 1 + Math.min(4, word.length / 3) : 0), 0);
  const active = new Map((map?.files || []).filter(f => f.status === 'indexed').map(f => [fileIdentity(f), f]));
  const candidates = [];
  const inScope = ref => ref?.courseId === map.courseId && active.has(fileIdentity(ref)) && (!scopeFile || file && fileIdentity(file) === fileIdentity(ref));
  const rankedKnowledge = knowledge.filter(k => k.ref?.courseId === map.courseId && inScope(k.ref))
    .map(k => ({ ...k, rank: matches([k.title,k.explanation,...Object.values(k.translations||{}).flatMap(v=>[v.title,v.explanation])].join(' ')) })).sort((a,b) => b.rank-a.rank);
  const asksMeta = !isPracticeGen && /\b(?:syllabus|synopsis|topics|install|grading|schedule|deadline|rules?|allowed)\b|大纲|目录|安装|评分|规则/iu.test(question);
  for (const entry of fullPassages ? [{steps:[{passages:fullPassages}]}] : map?.studyPath ?? []) {
    const passages = new Map();
    for (const step of entry.steps) for (const passage of step.passages) if (inScope(passage.ref)) passages.set(JSON.stringify(passage.ref), passage);
    for (const chunk of [...passages.values()].flatMap(passage=>allChunks([passage], passage.ref))) {
      const pin = topic?.ref && fileIdentity(topic.ref) === fileIdentity(chunk.ref) && topic.ref.number === chunk.ref.number;
      const citedKnowledge = rankedKnowledge.some(k => k.ref && fileIdentity(k.ref) === fileIdentity(chunk.ref) && k.ref.number === chunk.ref.number);
      const related = rankedKnowledge.some(k => k.rank > 0 && fileIdentity(k.ref) === fileIdentity(chunk.ref) && k.ref.number === chunk.ref.number);
      const boilerplatePenalty = isBoilerplatePassage(chunk.text) ? (isPracticeGen ? 14 : asksMeta ? 0 : 4) : 0;
      const densityBonus = isPracticeGen ? technicalDensity(chunk.text) : 0;
      const score = matches(chunk.text + ' ' + chunk.ref.fileName)
        + (pin ? (isPracticeGen ? 14 : 5) : 0)
        + (isPracticeGen && citedKnowledge ? 8 : 0)
        + (related ? 3 : 0)
        + densityBonus
        - boilerplatePenalty
        + (file && fileIdentity(file) === fileIdentity(chunk.ref) ? (page && chunk.ref.number === page ? 7 : 0.6) : 0);
      candidates.push({ ...chunk, score });
    }
  }
  candidates.sort((a,b) => b.score-a.score);
  const result = [], seen = new Set();
  for (const chunk of candidates) {
    const key = JSON.stringify(chunk.ref);
    if (!seen.has(key)) { result.push(chunk); seen.add(key); }
    if (result.length >= 4) break;
  }
  const focused = topic?.ref && inScope(topic.ref) ? `${topic.title}: ${topic.explanation}` : '';
  return { chunks: result, knowledge: clip([focused,...rankedKnowledge.filter(k => k.rank > 0).slice(0,5).map(k => `${k.title}: ${k.explanation}`)].filter(Boolean).join('\n'), 1600) };
}

export function generalAssistantDraft(question, preference, history=[]) {
  const language=answerLanguage(question,preference);
  const courseId=GENERAL_ASSISTANT_SCOPE, materialRevision=GENERAL_ASSISTANT_REVISION;
  const turns=history.filter(turn=>turn.status==='complete').slice(-4).map(turn=>({
    question:clip(turn.question,300),answer:clip(turn.answer,500),
  }));
  const input=parseOrganizationRequest({
    schema:1,requestId:crypto.randomUUID(),issuedAt:Date.now(),courseId,materialRevision,language,sources:[],
    consent:{accepted:true,courseId,materialRevision,sourceIds:[]},
    study:{operation:GENERAL_ASSISTANT,question:clip(question,1200),...(turns.length&&{history:turns})},
  });
  return input?{input,references:new Map()}:null;
}

export function assistantDraft({ map, courseName, language, question, history = [], topic, file, knowledge, fullPassages, scopeFile = false, page = null, assessment, compact = false }) {
  const result = retrieval(map, question, history, topic, file, knowledge, fullPassages, scopeFile, page, assessment);
  const previous = history.filter(x => x.status === 'complete' && x.answer).slice(compact?-1:-4)
    .map(x => ({ question: clip(x.question,300), answer: clip(x.answer,500) }));
  return draftFromChunks({ courseId: map.courseId, revision: map.materialRevision, language: answerLanguage(question, language), chunks: result.chunks,
    maxSources:compact?2:4,
    study: { operation: 'assistant', material: clip(scopeFile && file ? `${courseName} · ${file.fileName}${page ? ' · location '+page : ''}` : courseName,130) || 'Course', topic: clip(topic?.title,90), question: clip(question,1200),
      ...(assessment && { assessment }), ...(previous.length && { history: previous }), ...(result.knowledge && { knowledge: result.knowledge }) } });
}

function practiceLocation(ref) {
  return JSON.stringify([fileIdentity(ref),ref.kind,ref.number]);
}

function practiceChunk(page, candidate, olderWindow = false) {
  const quote = shortPracticeQuote(matchVerbatimSpan(page.text,candidate),olderWindow);
  if (!quote || isAdministrativeTopic(quote)) return null;
  const match = page.text.indexOf(quote);
  const start = Math.max(0,match-110);
  const text = page.text.slice(start,start+660).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu,'').trim();
  return {ref:page.ref,text,quote};
}

export function practiceFollowupDraft({map,courseName,language,question,fullPassages,topic,assessment}) {
  if (!topic?.ref || topic.ref.courseId!==map.courseId || !map.files.some(file=>file.status==='indexed' && fileIdentity(file)===fileIdentity(topic.ref))) return null;
  const page = fullPassages.find(({ref})=>ref?.courseId===map.courseId && practiceLocation(ref)===practiceLocation(topic.ref));
  const chunk = page && practiceChunk(page,topic.quote,true);
  if (!chunk) return null;
  return draftFromChunks({courseId:map.courseId,revision:map.materialRevision,language,chunks:[chunk],study:{
    operation:'assistant', assessment, material:clip(courseName,130)||'Course', topic:clip(topic.title,90), question:clip(question,1200),
  }});
}

export function lessonPracticeDraft({map, courseName, language, question, topics, fullPassages, materialKinds = new Map(), fallback = false, courseSample = null}) {
  const active = new Set(map.files.filter(file=>file.status==='indexed').map(fileIdentity));
  const pages = new Map(fullPassages.filter(({ref})=>ref?.courseId===map.courseId && active.has(fileIdentity(ref)))
    .map(page=>[practiceLocation(page.ref),page]));
  const byFile = new Map(), seen = new Set();
  for (const topic of topics) {
    if (topic.ref?.courseId !== map.courseId || isAdministrativeTopic(topic.title)
        || Object.values(topic.translations ?? {}).some(value=>isAdministrativeTopic(value?.title))) continue;
    const page = pages.get(practiceLocation(topic.ref));
    if (!page || isAdministrativeTopic(page.text.split(/\r?\n/u,1)[0])) continue;
    const chunk = practiceChunk(page,topic.quote);
    if (!chunk) continue;
    const id = JSON.stringify([practiceLocation(page.ref),chunk.quote]);
    if (seen.has(id)) continue;
    seen.add(id);
    const file = fileIdentity(page.ref);
    if (!byFile.has(file)) byFile.set(file,[]);
    byFile.get(file).push({...chunk,title:topicText(topic,language).title,kind:materialKinds.get(file)});
  }
  // Alternate between Lecture/Lab/Exercise files; sample across each file
  // instead of only taking the earliest slides of a long lecture.
  const limit = fallback ? 6 : LESSON_PRACTICE_MAX_SOURCES;
  let groups = [...byFile.values()];
  const chunks = [];
  if (!groups.length) return null;
  if (courseSample !== null && groups.length > limit) {
    // Spread a bounded request throughout the course and rotate materials on new sets.
    const allGroups = groups;
    const start = courseSample % allGroups.length;
    groups = Array.from({length:limit},(_,index)=>allGroups[(start+Math.floor(index*allGroups.length/limit))%allGroups.length]);
  }
  const fairShare = Math.max(1,Math.floor(limit/groups.length));
  const samples = groups.map(group=>{
    const count = Math.min(group.length,fairShare);
    const start = (courseSample ?? 0) % group.length;
    const offsets = new Set(Array.from({length:count},(_,index)=>
      (start+(count===1?0:Math.round(index*(group.length-1)/(count-1))))%group.length));
    return [...group.filter((_,index)=>offsets.has(index)),...group.filter((_,index)=>!offsets.has(index))];
  });
  for (let offset=0; chunks.length<limit && samples.some(items=>offset<items.length); offset++) {
    for (const items of samples) if (items[offset] && chunks.length<limit) chunks.push(items[offset]);
  }
  const knowledge = chunks.map(({title,kind},index)=>`s${index+1}: ${kind && kind!=='other' ? '['+kind+'] ' : ''}${clip(title,90)}`).join('\n');
  return draftFromChunks({courseId:map.courseId,revision:map.materialRevision,language, chunks,maxSources:limit,study:{
    operation:'assistant',assessment:'lesson-practice',material:clip(courseName,130)||'Course',topic:'',question,knowledge,
  }});
}

export function analysisRetryPlan(reason, count) {
  if (['provider_rate_limit','busy','provider_unavailable','network'].includes(reason)) return {maxSources:count,delay:reason==='provider_rate_limit'?8000:reason==='busy'?4000:2000};
  if (['timeout','response_truncated','provider_context','invalid_response','input_limit'].includes(reason) && count>0) return {maxSources:Math.max(1,Math.floor(count/2)),delay:1000};
  return null;
}
export async function sendCourseAI(draft, invite, options = {}) {
  const response = await openOrganizationRequest(draft.input, invite, options);
  if (response.status !== 'ready') return response;
  const decoded = parseLessonResult(response.value, draft.input);
  if (!decoded) return { status: 'error', reason: 'invalid_response' };
  const mapped = ({ evidence, ...value }) => ({ ...value, quote: evidence.quote, ref: draft.references.get(evidence.sourceId) });
  const assessment = isSourceBoundAssessment(draft.input.study.assessment);
  return { status: 'ready', title: decoded.title, topics: decoded.topics.map(mapped), quiz: decoded.quiz.map(mapped), answer: decoded.answer,
    sources: decoded.evidence.map(e => {
      const anchor = assessment && draft.practiceQuotes?.get(e.sourceId);
      return {quote:anchor && e.quote.includes(anchor) ? anchor : e.quote,ref:draft.references.get(e.sourceId),...(assessment && {sourceId:e.sourceId})};
    }),
    classification: decoded.classification ? mapped(decoded.classification) : null, omittedTopics: decoded.omittedTopics || 0 };
}

function unique(old, fresh, key) {
  const seen = new Set(old.map(key));
  return [...old, ...fresh.filter(x => { const id = key(x); if (seen.has(id)) return false; seen.add(id); return true; })];
}
export function mergeAnalysis(previous, result, draft, blankLocations = 0, now = Date.now()) {
  if (result.status !== 'ready' || draft.next <= previous.next || draft.total < draft.next) throw new Error('invalid_progress');
  const classification = previous.classification && result.classification &&
    (previous.classification.kind !== result.classification.kind || previous.classification.number !== result.classification.number)
    ? null : previous.classification || result.classification;
  return { ...previous, title: previous.title || result.title, topics: unique(previous.topics, result.topics, topicIdentity),
    quiz: unique(previous.quiz, result.quiz, x => x.question.normalize('NFKC').toLowerCase()), classification,
    omittedTopics: (previous.omittedTopics || 0) + (result.omittedTopics || 0),
    next: draft.next, total: draft.total, blankLocations, updatedAt: now };
}

export function topicText(topic, language = 'en') {
  return topic.translations?.[language] ?? {title:topic.title,explanation:topic.explanation};
}

export function orderedAnalysisFiles(files, read) {
  return groupLessons(files, read).flatMap(group => group.materials.map(entry => entry.file));
}

export function mainTopics(topics) {
  return unique([], topics, topic => topic.title.normalize('NFKC').toLowerCase().trim());
}

export function groupLessons(files, read) {
  const groups = new Map();
  for (const file of files) {
    const info = read(file);
    const explicit = classNumber(file.fileName);
    const type = /(?:^|[^a-z])(?:lecture|lec)(?:[^a-z]|$)/iu.test(file.fileName) ? 'lecture' : /(?:^|[^a-z])(?:lab|tutorial|prac)(?:[^a-z]|$)/iu.test(file.fileName) ? 'lab' : /exercise|worksheet|practice/iu.test(file.fileName) ? 'exercise' : 'other';
    const classification = info.classification;
    // Conflicting explicit labels and AI evidence do not create a guessed pair.
    const number = explicit !== null && classification?.number != null && explicit !== classification.number ? null : explicit ?? classification?.number ?? null;
    const kind = type === 'other' ? classification?.kind ?? type : type;
    if (!groups.has(number)) groups.set(number, []);
    groups.get(number).push({ file, info, kind });
  }
  const order = {lecture:0,lab:1,exercise:2,other:3};
  return [...groups].sort(([a],[b]) => (a ?? Infinity)-(b ?? Infinity)).map(([number, materials]) => {
    materials.sort((a,b) => order[a.kind]-order[b.kind] || a.file.fileName.localeCompare(b.file.fileName,undefined,{numeric:true}));
    return { number, title: (materials.find(x => x.kind === 'lecture' && x.info.title) || materials.find(x=>x.info.title))?.info.title || '', materials };
  });
}
