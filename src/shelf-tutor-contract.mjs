export const TUTOR_API = '/api/tutor';
export const TUTOR_SCHEMA = 1;
export const TUTOR_LANGUAGE = 'en';
export const TUTOR_LANGUAGES = ['en', 'ms', 'zh'];
export const MAX_SOURCES = 4;
export const MAX_EXCERPT = 400;
export const MAX_QUESTION = 400;
export const MAX_BODY_BYTES = 8192;
export const REQUEST_WINDOW_MS = 10 * 60_000;

const operations = ['course_outline', 'lesson_summary', 'worked_example', 'tutor_answer'];
const reasons = ['provider_unavailable', 'invalid_response', 'unknown_usage',
  'quota', 'request_in_progress', 'request_used', 'request_conflict', 'outline_used'];
const sourceId = /^s(?:[1-4]|_[a-f0-9]{64})$/u;
const digestId = /^[a-f0-9]{64}$/u;
const scopedId = /^[a-zA-Z0-9_-]{1,80}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

function fields(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function boundedText(value, max) {
  return typeof value === 'string' && value.length <= max && value.isWellFormed()
    && value.trim().length > 0;
}

export function parseTutorRequest(value) {
  const operation = value?.operation;
  const keys = ['schema', 'requestId', 'issuedAt', 'operation', 'courseId', 'language', 'sources', 'consent'];
  if (operation === 'tutor_answer') keys.push('question');
  if (operation === 'course_outline') keys.push('materialRevision');
  if (!fields(value, keys) || !operations.includes(operation) || value.schema !== TUTOR_SCHEMA
      || typeof value.requestId !== 'string' || !uuid.test(value.requestId)
      || !Number.isSafeInteger(value.issuedAt) || !TUTOR_LANGUAGES.includes(value.language)
      || typeof value.courseId !== 'string' || !scopedId.test(value.courseId)
      || (operation === 'course_outline' && (typeof value.materialRevision !== 'string'
        || !digestId.test(value.materialRevision)))
      || (operation === 'tutor_answer' && !boundedText(value.question, MAX_QUESTION))
      || !Array.isArray(value.sources) || value.sources.length > MAX_SOURCES) return null;

  const sources = [];
  for (const source of value.sources) {
    if (!fields(source, ['id', 'courseId', 'versionHash', 'excerpt'])
        || typeof source.id !== 'string' || !sourceId.test(source.id)
        || source.courseId !== value.courseId || sources.some(({ id }) => id === source.id)
        || typeof source.versionHash !== 'string' || !digestId.test(source.versionHash)
        || !boundedText(source.excerpt, MAX_EXCERPT)) return null;
    const { id, courseId, versionHash, excerpt } = source;
    sources.push({ id, courseId, versionHash, excerpt });
  }
  const consent = value.consent;
  if (!fields(consent, ['accepted', 'courseId', 'sourceIds']) || consent.accepted !== true
      || consent.courseId !== value.courseId || !Array.isArray(consent.sourceIds)
      || consent.sourceIds.length !== sources.length
      || sources.some(({ id }, index) => consent.sourceIds[index] !== id)) return null;

  const { schema, requestId, issuedAt, courseId, language } = value;
  const input = {
    schema, requestId, issuedAt, operation, courseId, language, sources,
    consent: { accepted: true, courseId, sourceIds: sources.map(({ id }) => id) },
  };
  if (operation === 'tutor_answer') input.question = value.question;
  if (operation === 'course_outline') input.materialRevision = value.materialRevision;
  return input;
}

// Reserved for a separately authorized external-source workflow. The caller must
// get an explicit public query from the user, outside the course Tutor request.
/** @typedef {{ query: string, consent: { accepted: true, purpose: 'external_search' } }} ExternalSourceRequest */
/** @typedef {{ url: string, quote: string }} ExternalSourceEvidence */
export function parseExternalSourceRequest(value) {
  if (!fields(value, ['query', 'consent']) || !boundedText(value.query, MAX_QUESTION)
      || !fields(value.consent, ['accepted', 'purpose']) || value.consent.accepted !== true
      || value.consent.purpose !== 'external_search') return null;
  return value;
}

function validCitations(citations, input) {
  if (!Array.isArray(citations) || !citations.length || citations.length > MAX_SOURCES) return false;
  const cited = new Set();
  for (const citation of citations) {
    if (!fields(citation, ['sourceId', 'quote']) || !boundedText(citation.quote, MAX_EXCERPT)
        || cited.has(citation.sourceId)) return false;
    const source = input.sources.find(({ id, courseId }) => id === citation.sourceId && courseId === input.courseId);
    if (!source || (input.operation === 'course_outline'
      ? !source.excerpt.includes(citation.quote) : source.excerpt !== citation.quote)) return false;
    cited.add(citation.sourceId);
  }
  return true;
}

const evidenceLead = {
  en: 'Related course passage (answer unverified):',
  ms: 'Petikan kursus berkaitan (jawapan belum disahkan):',
  zh: '相关课程原文（答案未验证）：',
};

export function tutorEvidenceAnswer(language, quote) {
  return `${evidenceLead[language]} “${quote}”`;
}

const causalQuestion = /(?:\b(?:why|mengapa|kenapa|for what reason)\b|为什么|为何|何以)/iu;
const englishVerb = 'protect|guard|prevent|control|contain|support|require|use|cause|include|encrypt|decrypt|authenticate';
const chineseVerb = '保护|防止|防护|使用|包含|导致|支持|控制|需要|加密|解密|验证|巩固';
const malayVerb = 'melindungi|mencegah|mengawal|mengandungi|menyokong|memerlukan|menggunakan|menyebabkan|menyulitkan|menyahsulit|mengesahkan';
const uncertainEvidence = /\b(?:unverified|unconfirmed|unsubstantiated|unproven|rumou?red|allegedly|speculation|hearsay|reportedly|belum disahkan|tidak disahkan|khabar angin|dakwaan)\b|未经证实|未經證實|未经验证|尚未证实|传闻|傳聞|据称|據稱/u;
const forms = {
  en: [
    new RegExp('^(?:what|who)\\s+(?:does|do|did|can|could|may|might|should|would|will)\\s+(.+?)\\s+('
      + englishVerb + ')(\\s+from)?$', 'iu'),
    new RegExp('^(?:what|who)\\s+(' + englishVerb + ')(?:s|ed|d)?\\s+(.+)$', 'iu'),
  ],
  zh: [
    new RegExp('^(.+?)(?:能|会|可以)?(' + chineseVerb + ')(?:什么|谁)$', 'u'),
    new RegExp('^(?:什么|谁)(?:能|会|可以)?(' + chineseVerb + ')(.+)$', 'u'),
  ],
  ms: [
    new RegExp('^(.+?)\\s+(' + malayVerb + ')\\s+(?:apa|siapa)$', 'iu'),
    new RegExp('^(?:apa|apakah|siapa)(?:\\s+yang)?\\s+(' + malayVerb + ')\\s+(.+)$', 'iu'),
  ],
};

function requestedRelation(question, language) {
  const normalized = question.trim().replace(/[?.!？！。]+$/u, '').trim();
  const [objectPattern, subjectPattern] = forms[language] ?? forms.en;
  const object = normalized.match(objectPattern);
  if (object) return { known: object[1], side: 'subject', verb: object[2].toLowerCase(), needsFrom: Boolean(object[3]) };
  const subject = normalized.match(subjectPattern);
  if (subject) return { known: subject[2], side: 'object', verb: subject[1].toLowerCase() };
  return null;
}

function comparableRole(value, language) {
  const phrase = value.trim().toLowerCase().replace(/[.!?。！？]+$/u, '').trim();
  if (language === 'zh') return phrase.replace(/\s+/gu, '');
  const withoutArticle = language === 'en' ? phrase.replace(/^(?:a|an|the)\s+/u, '') : phrase;
  return withoutArticle.replace(/\s+/gu, ' ');
}

function supportsRelation(sentence, { known, side, verb, needsFrom }, language) {
  const pattern = language === 'zh' ? verb : '\\b' + verb + (language === 'en' ? '(?:s|ed|d)?' : '') + '\\b';
  const predicate = new RegExp(pattern, 'iu').exec(sentence);
  if (!predicate) return false;
  const subject = sentence.slice(0, predicate.index);
  const tail = sentence.slice(predicate.index + predicate[0].length).trim();
  const [object, from] = language === 'en' ? tail.split(/\s+from\s+/iu, 2) : [tail];
  if (!subject.trim() || !object.trim() || (needsFrom && !from?.trim())) return false;
  return comparableRole(known, language) === comparableRole(side === 'subject' ? subject : object, language);
}

function isAffirmative(sentence, language) {
  if (language === 'ms' && /\b(?:tidak|bukan|jangan|tiada|belum|tanpa|mustahil)\b/iu.test(sentence)) return false;
  if (language === 'zh' && /不|没有|並非|并非|未曾|無法|无法|從未|从未|否认|否認|错误|錯誤|假如/u.test(sentence)) return false;
  return !/\b(?:no|not|never|neither|cannot|false|untrue|incorrect|wrong|den(?:y|ies|ied|ying)|without|if|unless)\b|\b[a-z]+n['’]t\b|\brather than\b/iu.test(sentence);
}

export function tutorEvidenceQuote(text, question, language) {
  // A quote-only demonstration cannot establish causality from keyword overlap.
  if (causalQuestion.test(question) || uncertainEvidence.test(text.toLowerCase())) return '';
  const relation = requestedRelation(question, language);
  const topic = question.trim().replace(/[?.!？！。]+$/u, '').trim();
  const definition = language === 'en' ? /^what (?:is|are) (.+)$/iu.exec(topic) ?? /^explain (?!how\b)([a-z][a-z -]*)$/iu.exec(topic)
    : language === 'ms' ? /^apakah (?!yang\b)(.+)$/iu.exec(topic)
    : /^(?:什么是|何谓)(.+)$/u.exec(topic);
  const how = language === 'zh' ? /^(.+?)如何(巩固)(.+)$/u.exec(topic) : null;
  if (!relation && !definition && !how) return '';
  for (const part of text.split(/(?<=[.!?])\s+|(?<=[。！？])\s*/u)) {
    const sentence = part.trim();
    if (/[?？]$/u.test(sentence) || !isAffirmative(sentence, language)) continue;
    if (relation) {
      if (supportsRelation(sentence, relation, language)) return sentence;
      continue;
    }
    if (how) {
      const subject = comparableRole(how[1], language);
      if (subject && comparableRole(sentence, language) === subject + '能' + how[2] + comparableRole(how[3], language)) return sentence;
    }
    if (definition) {
      const term = comparableRole(definition[1], language);
      const candidate = comparableRole(sentence, language);
      if (term && (candidate.startsWith(term + ' ') || candidate.endsWith(' about ' + term) || candidate === term || (language === 'zh' && candidate.startsWith(term + '是')))) return sentence;
    }
  }
  return '';
}

export function parseTutorResult(value, input) {
  const field = input.operation === 'course_outline' ? 'outline' : 'answer';
  const keys = ['schema', 'mode', 'operation', 'courseId', 'language', 'status', field];
  if (value?.status === 'unavailable') keys.push('reason');
  if (!fields(value, keys) || value.schema !== TUTOR_SCHEMA || value.mode !== 'synthetic_mock'
      || value.operation !== input.operation || value.courseId !== input.courseId
      || value.language !== input.language) return null;

  const content = value[field];
  if (value.status === 'unavailable') {
    return content === null && reasons.includes(value.reason) ? value : null;
  }
  if (value.status === 'incomplete' && content === null) return value;
  if (!['complete', 'incomplete'].includes(value.status)) return null;
  if (field === 'answer') {
    // A synthetic passage can be relevant without answering the question.
    return value.status === 'incomplete' && fields(content, ['text', 'citations']) && boundedText(content.text, 800)
      && validCitations(content.citations, input) && content.citations.length === 1
      && (input.operation !== 'tutor_answer'
        || tutorEvidenceQuote(content.citations[0].quote, input.question, input.language))
      && content.text === tutorEvidenceAnswer(input.language, content.citations[0].quote) ? value : null;
  }
  const valid = Array.isArray(content) && content.length > 0 && content.length <= MAX_SOURCES
    && content.every((chapter) => fields(chapter, ['title', 'concepts', 'citations'])
      && boundedText(chapter.title, 120) && Array.isArray(chapter.concepts)
      && chapter.concepts.length > 0 && chapter.concepts.length <= 4
      && chapter.concepts.every((concept) => boundedText(concept, 100))
      && validCitations(chapter.citations, input)
      && [chapter.title, ...chapter.concepts].every((label) =>
        chapter.citations.some(({ quote }) => quote.includes(label))));
  return valid ? value : null;
}

export function tutorResult(input, status, content, reason) {
  const { operation, courseId, language } = input;
  const field = operation === 'course_outline' ? 'outline' : 'answer';
  const result = { schema: TUTOR_SCHEMA, mode: 'synthetic_mock', operation, courseId, language, status, [field]: content };
  if (status === 'unavailable') result.reason = reason;
  return result;
}
