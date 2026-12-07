import { MAX_EXCERPT, MAX_SOURCES, TUTOR_LANGUAGES } from './shelf-tutor-contract.mjs';
import { ANALYSIS_MAX_SOURCES, GENERAL_ASSISTANT, GENERAL_ASSISTANT_SCOPE, GENERAL_ASSISTANT_REVISION, LESSON_PRACTICE_MAX_SOURCES, isCourseAI, parseLessonIntent } from './shelf-lesson-contract.mjs';

export const ORGANIZATION_API = '/api/course-organization';
export const ORGANIZATION_READINESS_API = ORGANIZATION_API + '/readiness';
export const ORGANIZATION_CONSENT_API = ORGANIZATION_API + '/consent';
export const ORGANIZATION_GRANT_HEADER = 'X-Organization-Grant';

const kinds = ['lecture', 'lab', 'exercise', 'other'];
const hash = /^[a-f0-9]{64}$/u;
const sourceId = /^s(?:[1-4]|_[a-f0-9]{64})$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const binding = ['schema', 'requestId', 'courseId', 'materialRevision', 'language'];
const uncertaintyReasons = [
  'insufficient_title_evidence', 'insufficient_topic_evidence', 'insufficient_link_evidence',
  'uncertain_topic_order', 'incomplete_coverage',
];

function fields(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

function boundedText(value, limit) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit
    && value.isWellFormed() && value.trim() === value;
}

function containsSourceLabel({ kind, label, excerpt }) {
  if (!boundedText(label, 60) || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} _-]*$/u.test(label)) return false;
  if (kind === 'lab' || kind === 'exercise') {
    // An activity label asserts ownership of the document. Accept only a
    // standalone identity excerpt. Mixed prose can still be sent with label null.
    const statement = excerpt.replace(/[.。]$/u, '');
    return [label, `This ${kind} is called ${label}`, `This ${kind} is titled ${label}`].includes(statement);
  }
  const beginning = String.raw`(?:^|[\r\n]+|[.!?。！？]\s+)`;
  const headingOrSubject = String.raw`(?=$|[\r\n:：]|\.(?![\p{L}\p{N}])|[ \t]+(?:covers|merangkumi|prepares students for|prepares learners for|menyediakan pelajar untuk)\s|为|為|涵盖|涵蓋)`;
  return new RegExp(beginning + String.raw`[ \t]*` + label + headingOrSubject, 'u').test(excerpt);
}

export function hasOrganizationConsent(value) {
  const consent = value?.consent;
  return fields(consent, ['accepted', 'courseId', 'materialRevision', 'sourceIds'])
    && consent.accepted === true && consent.courseId === value.courseId
    && consent.materialRevision === value.materialRevision && Array.isArray(consent.sourceIds)
    && Array.isArray(value.sources) && consent.sourceIds.length === value.sources.length
    && value.sources.every((source, index) => source?.id === consent.sourceIds[index]);
}

export function parseOrganizationRequest(value) {
  const withStudy = value && Object.hasOwn(value, 'study');
  const study = withStudy ? parseLessonIntent(value.study) : null;
  const general = study?.operation === GENERAL_ASSISTANT;
  const sourceLimit = study?.operation === 'analyze' ? ANALYSIS_MAX_SOURCES : study?.assessment === 'lesson-practice' ? LESSON_PRACTICE_MAX_SOURCES : MAX_SOURCES;
  if (!fields(value, [...binding, 'issuedAt', 'sources', 'consent', ...(withStudy ? ['study'] : [])])
      || (withStudy && !study) || value.schema !== 1
      || !matches(value.requestId, uuid) || !Number.isSafeInteger(value.issuedAt)
      || !matches(value.courseId, /^[a-zA-Z0-9_-]{1,80}$/u) || !matches(value.materialRevision, hash)
      || !TUTOR_LANGUAGES.includes(value.language) || !Array.isArray(value.sources)
      || (general ? value.sources.length!==0 || value.courseId!==GENERAL_ASSISTANT_SCOPE || value.materialRevision!==GENERAL_ASSISTANT_REVISION
        : !value.sources.length || value.sources.length > sourceLimit)
      || !hasOrganizationConsent(value)) return null;

  const sources = [];
  for (const source of value.sources) {
    if (!fields(source, ['id', 'courseId', 'versionHash', 'kind', 'label', 'excerpt'])
        || !(matches(source.id, sourceId) || (sourceLimit > MAX_SOURCES && /^s[1-9][0-9]?$/u.test(source.id) && Number(source.id.slice(1)) <= sourceLimit)) || sources.some(({ id }) => id === source.id)
        || source.courseId !== value.courseId || !matches(source.versionHash, hash)
        || !kinds.includes(source.kind) || !boundedText(source.excerpt, isCourseAI(study) ? 1800 : MAX_EXCERPT)
        || (source.label !== null && !containsSourceLabel(source))) return null;
    const { id, courseId, versionHash, kind, label, excerpt } = source;
    sources.push({ id, courseId, versionHash, kind, label, excerpt });
  }
  const { schema, requestId, issuedAt, courseId, materialRevision, language } = value;
  return {
    schema, requestId, issuedAt, courseId, materialRevision, language, sources,
    consent: { accepted: true, courseId, materialRevision, sourceIds: sources.map(({ id }) => id) },
    ...(study && { study }),
  };
}

function evidenceSource(evidence, sources) {
  if (!fields(evidence, ['sourceId', 'quote']) || !boundedText(evidence.quote, MAX_EXCERPT)) return null;
  const source = sources.get(evidence.sourceId);
  return source?.excerpt.includes(evidence.quote) ? source : null;
}

const exclusion = /\b(?:[a-z]+n['’]t|not|never|excluded?|excludes|excluding|exclusions?|out of scope|outside (?:of )?(?:(?:the|this|our) )?(?:scope|syllabus|curriculum|course)|beyond (?:(?:the|this|our) )?(?:scope|syllabus|curriculum)|reject(?:ed|s|ing)?|omits?|omitted|invalid|incorrect|unrelated|independent of|withdrawn|cancel(?:l)?ed|bukan|tidak|kecuali)\b(?!-)|并非|並非|不是|排除|不(?:涵盖|涵蓋|包括|包含|涉及)/iu;
const exclusionList = /^(?:excluded|rejected|omitted|exclusions?|out of scope|invalid|incorrect)\b|^(?:(?:course )?titles?|topics?)\s+(?:(?:explicitly )?(?:excluded|omitted|rejected)|not (?:covered|included))\b|^(?:排除|不包括|不包含)/iu;
const includedSection = /^(?:course overview|(?:included|accepted|confirmed|covered) (?:course titles|titles|topics))$/iu;

function* evidenceLines(excerpt, segmenter) {
  // Preserve section boundaries across blank lines and nested headings.
  let excludedDepth = null;
  for (const { segment } of segmenter.segment(excerpt)) {
    const line = segment.trim();
    const markdown = /^(#{1,6})\s+/u.exec(line);
    const heading = line.slice(markdown?.[0].length ?? 0);
    const depth = markdown?.[1].length ?? 7;
    const section = markdown || /[:：]$/u.test(heading);
    const introduction = /\b(?:following|below|these|list(?:ed|s)?|syllabus|curriculum|titles?|topics?|pairings?|links?|matches|subjects?|chapters?)\b/iu.test(heading);
    // Veto agreement on the next entry under an unfamiliar bare heading.
    const unknownHeading = !includedSection.test(heading.replace(/[:：]$/u, ''))
      && (markdown || /^[\p{L}\p{M}][\p{L}\p{M}’' -]{0,75}[:：]$/u.test(heading));
    const suggestionHeading = /^(?:course title|topic|tajuk kursus|topik|课程名称|課程名稱|主题|主題)[:：]$/iu.test(heading);
    if (excludedDepth === null || depth <= excludedDepth) {
      if (((section || exclusionList.test(heading) || introduction) && exclusion.test(heading))
          || (unknownHeading && !suggestionHeading)) excludedDepth = depth;
      else if (includedSection.test(heading.replace(/[:：]$/u, ''))) excludedDepth = null;
    }
    yield { line, excluded: excludedDepth !== null };
  }
}

function includedQuote(evidence, sources, segmenter) {
  const source = evidenceSource(evidence, sources);
  if (!source) return false;
  const matches = [...evidenceLines(source.excerpt, segmenter)].filter(({ line }) => line === evidence.quote);
  return matches.length > 0 && matches.every(({ excluded }) => !excluded);
}

function hasContradiction(sources, segmenter, matches) {
  for (const { excerpt } of sources.values()) {
    for (const { line, excluded } of evidenceLines(excerpt, segmenter)) {
      if ((excluded || exclusion.test(line)) && matches(line)) return true;
    }
  }
  return false;
}

const titlePrefixes = [
  'Course title: ', 'This course is titled ', 'This course is called ',
  'Tajuk kursus: ', 'Kursus ini bertajuk ', '课程名称：', '課程名稱：',
];

export function resolveDeclaredTitle(text, sources) {
  if (!boundedText(text, 100)) return null;
  const matches = sources.filter(({ excerpt }) => titlePrefixes.some(prefix =>
    excerpt.replace(/[.。]$/u, '') === prefix + text));
  if (matches.length !== 1) return null;
  return { text, evidence: { sourceId: matches[0].id, quote: matches[0].excerpt } };
}

function normalizedWords(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

const foreignScope = /\b(?:another|other|different|separate) (?:course|class|module|syllabus|curriculum)\b|\bkursus (?:lain|berbeza)\b|(?:另一|其他|别的|別的)(?:(?:门|門)课|課程|课程)/iu;
const relationship = /\b(?:pairs?|pairings?|associations?|match(?:es)?|links?|padanan|relationships?|relations?|connections?|correspondence)\b|配对|配對|关系|關係|关联|關聯/iu;
const namedConfirmation = /^(?:the )?(\p{L}+) (?:between|of) (.+) (?:is|was|has been) (?:explicitly )?confirmed\.?$/iu;

function validSuggestion(value, sources, segmenter, kind) {
  if (!fields(value, ['text', 'evidence']) || !boundedText(value.text, kind === 'title' ? 100 : 80)
      || !/\p{L}/u.test(value.text) || /[\p{Cc}\p{Cf}<>]/u.test(value.text)
      || exclusion.test(value.text) || !includedQuote(value.evidence, sources, segmenter)) return false;

  const { text, evidence } = value;
  if (hasContradiction(sources, segmenter, line => line.toLowerCase().includes(text.toLowerCase()))) return false;
  const statement = evidence.quote.replace(/[.。]$/u, '');
  // A title identifies the current course only in a standalone course-title declaration.
  if (kind === 'title') {
    if (sources.get(evidence.sourceId).excerpt !== evidence.quote
        || !titlePrefixes.some(prefix => statement === prefix + text)) return false;
    return [...sources.values()].every(({ excerpt }) => {
      const declaration = excerpt.replace(/[.。]$/u, '');
      const prefix = titlePrefixes.find(candidate => declaration.startsWith(candidate));
      if (prefix) return declaration.slice(prefix.length) === text;
      // A mention in surrounding prose can assign this title to a different course.
      return !normalizedWords(declaration).includes(normalizedWords(text));
    });
  }

  const supportsTopic = (line, label) => {
    const content = line.replace(/[.。]$/u, '');
    return content === text || [
      'Topic: ', 'This course covers ', 'Topik: ', 'Kursus ini merangkumi ', '主题：', '主題：',
      ...(label ? [label + ' covers ', label + ' merangkumi ', label + '涵盖', label + '涵蓋'] : []),
    ].some(prefix => content === prefix + text);
  };
  const citedSource = sources.get(evidence.sourceId);
  // A second sentence can assign the cited topic elsewhere using only a pronoun.
  if (!supportsTopic(evidence.quote, citedSource.label) || foreignScope.test(normalizedWords(citedSource.excerpt))) return false;
  // A citation can be exact yet contradicted by another sentence in the approved set.
  // Confirm attribution only when each mention also states it affirmatively.
  const subject = normalizedWords(text);
  if (!subject) return false;
  const unspaced = /\p{Script=Han}/u.test(subject);
  return [...sources.values()].every(({ excerpt, label }) =>
    [...evidenceLines(excerpt, segmenter)].every(({ line }) => {
      const words = normalizedWords(line);
      const mentions = unspaced ? words.includes(subject) : (' ' + words + ' ').includes(' ' + subject + ' ');
      return !mentions || supportsTopic(line, label);
    }));
}

// Confirm only explicit, directional sentences. Ambiguous prose belongs in uncertainty.
function supportsLink(link, sources, segmenter, topics) {
  if (!fields(link, ['lectureSourceId', 'activitySourceId', 'evidence'])) return false;
  const lecture = sources.get(link.lectureSourceId);
  const activity = sources.get(link.activitySourceId);
  if (lecture?.kind !== 'lecture' || !containsSourceLabel(lecture) || !['lab', 'exercise'].includes(activity?.kind)
      || !containsSourceLabel(activity) || lecture.versionHash === activity.versionHash
      || lecture.label.toLowerCase() === activity.label.toLowerCase()
      || [...sources.values()].some((source) => source !== lecture && source !== activity
        && [lecture.label.toLowerCase(), activity.label.toLowerCase()].includes(source.label?.toLowerCase()))
      || ![lecture.id, activity.id].includes(link.evidence?.sourceId)
      || !includedQuote(link.evidence, sources, segmenter)) return false;
  if (hasContradiction(sources, segmenter, line => {
    const words = line.toLowerCase();
    return relationship.test(words)
      || (words.includes(lecture.label.toLowerCase()) && words.includes(activity.label.toLowerCase()));
  })) return false;
  const { quote } = link.evidence;
  const sentences = [
    `${lecture.label} prepares students for ${activity.label}.`,
    `${lecture.label} prepares learners for ${activity.label}.`,
    `${lecture.label} menyediakan pelajar untuk ${activity.label}.`,
    `${lecture.label}为${activity.label}做准备。`,
    `${lecture.label}為${activity.label}做準備。`,
  ];
  if (link.evidence.sourceId !== lecture.id || !sentences.includes(quote)) return false;
  const identity = normalizedWords(lecture.label);
  const activityIdentity = normalizedWords(activity.label);
  const pairNames = [
    identity + ' and ' + activityIdentity, identity + ' with ' + activityIdentity,
    activityIdentity + ' and ' + identity, activityIdentity + ' with ' + identity,
  ];
  // The activity is already a standalone identity declaration. In other sources
  // accept only recognized evidence lines, never an unclassified qualifier.
  for (const source of sources.values()) {
    if (source === activity) continue;
    for (const { line, excluded } of evidenceLines(source.excerpt, segmenter)) {
      if (!line) continue;
      if (excluded) return false;
      if (source === lecture && (line === quote
          || (/^[\p{L}\p{M}\p{N} :：_-]+[.。]?$/u.test(line) && normalizedWords(line) === identity))) continue;
      if (line === source.excerpt && /^[^.!?。！？\r\n]+[.。]?$/u.test(line)
          && titlePrefixes.some(prefix => line.startsWith(prefix))) continue;
      // A topic citation cannot convert a relationship claim into neutral context.
      if (source === lecture && !relationship.test(normalizedWords(line))
          && topics.some(({ evidence }) => evidence.sourceId === source.id && evidence.quote === line)) continue;
      const confirmed = namedConfirmation.exec(line);
      if (!confirmed || !relationship.test(confirmed[1])
          || !pairNames.includes(normalizedWords(confirmed[2]))) return false;
    }
  }
  return true;
}

export function parseOrganizationResult(value, input) {
  if (!fields(value, [...binding, 'suggestedTitle', 'topics', 'links', 'uncertainty'])
      || binding.some((key) => value[key] !== input[key])) return null;
  const sources = new Map(input.sources.map((source) => [source.id, source]));
  const segmenter = new Intl.Segmenter(input.language, { granularity: 'sentence' });
  const { suggestedTitle, topics, links, uncertainty } = value;
  if ((suggestedTitle !== null && !validSuggestion(suggestedTitle, sources, segmenter, 'title'))
      || !Array.isArray(topics) || topics.length > 6
      || !topics.every((topic) => validSuggestion(topic, sources, segmenter, 'topic'))
      || new Set(topics.map(({ text }) => text.toLowerCase())).size !== topics.length
      || !Array.isArray(links) || links.length > 4
      || !Array.isArray(uncertainty) || !uncertainty.every((reason) => uncertaintyReasons.includes(reason))
      || new Set(uncertainty).size !== uncertainty.length
      || (suggestedTitle === null && !uncertainty.includes('insufficient_title_evidence'))
      || (!topics.length && !uncertainty.includes('insufficient_topic_evidence'))) return null;

  if (!links.every((link) => supportsLink(link, sources, segmenter, topics))
      || new Set(links.map(({ lectureSourceId, activitySourceId }) =>
        `${lectureSourceId}:${activitySourceId}`)).size !== links.length) return null;
  const kindsPresent = input.sources.map(({ kind }) => kind);
  const hasActivity = kindsPresent.includes('lab') || kindsPresent.includes('exercise');
  if (!links.length && kindsPresent.includes('lecture') && hasActivity
      && !uncertainty.includes('insufficient_link_evidence')) return null;
  return value;
}
