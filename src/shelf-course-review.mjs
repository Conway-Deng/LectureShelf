import { createCourseStore } from './shelf-course-store.mjs';
import { localizedDemoQuestion } from './shelf-demo-progress.mjs';
import { practiceLanguageMatches } from './shelf-lesson-contract.mjs';
import { gradeObjective, isUnansweredPractice } from './shelf-practice.mjs';

const PRACTICE_RECORD = 'practice-v10';
const REVIEW_VARIANT = 'practice-review-variant-v1';
const REVIEW_ATTEMPT = 'practice-review-attempt-v1';
const DAY = 24 * 60 * 60 * 1000;
const INTERVALS = [1, 3, 7, 14, 30];
const SCORED = new Set(['correct', 'partial', 'incorrect']);
const versionKey = ({fileName, hash}) => JSON.stringify([fileName, hash]);
const sameSource = (left, right) => left && right && left.courseId === right.courseId
  && versionKey(left) === versionKey(right) && left.kind === right.kind && left.number === right.number;

function recordCards(map, rows, now) {
  const indexed = new Set(map.files.filter(file => file.status === 'indexed').map(versionKey));
  const cards = new Map();
  for (const row of rows) {
    if (row.courseId !== map.courseId || row.type !== PRACTICE_RECORD || !row.value) continue;
    const previous = Array.isArray(row.value.previous) ? row.value.previous : [];
    for (const run of [...previous, row.value]) {
      if (!run?.id || !Array.isArray(run.questions)) continue;
      const questions = new Map(run.questions.filter(question=>question?.id).map(question => [question.id, question]));
      for (const question of questions.values()) {
        const original = question.variantOf ? questions.get(question.variantOf) : question;
        const ref = original?.ref;
        if (!sameSource(ref,question.ref) || ref.courseId !== map.courseId || !indexed.has(versionKey(ref))) continue;
        const id = JSON.stringify([run.id, original.id]);
        const card = cards.get(id) ?? { id, practiceKey: row.id, question: original, alternative: null, variants: new Map(), events: new Map() };
        if (question.variantOf) card.alternative ??= question;
        const answer = run.answers?.[question.id];
        if (SCORED.has(answer?.status) && Number.isFinite(answer.createdAt) && answer.createdAt <= now) {
          card.events.set(`practice:${question.id}`, { at: answer.createdAt, status: answer.status });
        }
        cards.set(id, card);
      }
    }
  }
  for (const row of rows) {
    if (row.courseId !== map.courseId) continue;
    const event = row.value;
    const card = cards.get(event?.cardId);
    if (!card) continue;
    if (row.type===REVIEW_ATTEMPT && SCORED.has(event.status) && Number.isFinite(event.at) && event.at<=now) {
      card.events.set(`review:${row.id}`,event);
    }
    if (row.type===REVIEW_VARIANT && ['en','zh','ms'].includes(event.language) &&
        sameSource(card.question.ref,event.question?.ref) && practiceLanguageMatches(event.question,event.language)) {
      card.variants.set(event.language,event.question);
    }
  }
  return cards;
}

function scheduledCard(card) {
  let dueAt = null;
  let level = 0;
  let lastResult;
  const history = [...card.events.values()].sort((left, right) => left.at - right.at);
  for (const event of history) {
    if (event.status !== 'correct') {
      // A newly missed question is available immediately. A later mistake shortens its interval.
      const nextDay = event.at + DAY;
      dueAt = dueAt === null ? event.at : dueAt > event.at ? Math.min(dueAt,nextDay) : nextDay;
      level = 0;
      lastResult = event.status;
    } else if (dueAt !== null && event.at >= dueAt) {
      dueAt = event.at + INTERVALS[level] * DAY;
      level = Math.min(level + 1, INTERVALS.length - 1);
      lastResult = 'correct';
    }
  }
  if (dueAt === null) return null;
  return { id: card.id, practiceKey: card.practiceKey, question: card.question, alternative: card.alternative, variants:card.variants, dueAt, level, lastResult };
}

function scoreReview(question, input, grade) {
  if (question.kind !== 'short_answer') {
    const status = gradeObjective(question, input);
    return status ? { status } : { status: 'invalid_answer' };
  }
  if (typeof input !== 'string' || !input.trim() || input.length > 900) return { status: 'invalid_answer' };
  if (isUnansweredPractice(input)) return { status: 'incorrect' };
  if (!grade) return { status: 'needs_grade' };
  if (!SCORED.has(grade.status) || !Array.isArray(grade.sources) || !grade.sources.some(source => sameSource(question.ref,source?.ref))) {
    return { status: 'ungraded' };
  }
  return { status: grade.status };
}

// The existing IndexedDB is authoritative. A call records only the outcome and time,
// and never invokes the model or writes credentials, source text or student answers.
export function createCourseReview({ storage = createCourseStore(), clock = Date.now } = {}) {
  async function snapshot(map, at) {
    const rows = await storage.load(map.courseId);
    return { rows, cards: recordCards(map, rows, at) };
  }
  return {
    async queue(map, { limit = 3, language, includePast = false } = {}) {
      if (!map?.courseId || !Array.isArray(map.files)) return { cards: [], dueCount: 0, nextDueAt: null };
      const now = clock();
      const { cards } = await snapshot(map,now);
      const ordered = [...cards.values()].map(scheduledCard).filter(Boolean)
        .sort((left,right) => left.dueAt - right.dueAt || left.id.localeCompare(right.id));
      const localized = language ? ordered.flatMap(({variants,...card})=>{
        const savedVariant=variants.get(language);
        const demo = card.id === JSON.stringify([`demo-${map.courseId}`,card.question.id]);
        if (demo) {
          const question=localizedDemoQuestion(card.question,language);
          return question?[{...card,question,alternative:savedVariant??null}]:[];
        }
        let savedLanguage;
        try { const key=JSON.parse(card.practiceKey); if(Array.isArray(key))savedLanguage=key.at(-1); } catch {}
        const matches = item=>item && practiceLanguageMatches(item,language);
        if ((savedLanguage && savedLanguage!==language)||(!matches(card.question)&&!matches(card.alternative))) return [];
        return [{...card,question:matches(card.question)?card.question:card.alternative,
          alternative:savedVariant??(matches(card.alternative)?card.alternative:null)}];
      }) : ordered.map(({variants,...card})=>card);
      const due = localized.filter(card => card.dueAt <= now);
      const otherLanguageDue = ordered.filter(card=>card.dueAt<=now).length-due.length;
      return {cards:(includePast?localized:due).slice(0,limit),dueCount:due.length,nextDueAt:localized[due.length]?.dueAt??null,
        ...(language&&{otherLanguageDue}),
        ...(includePast&&{weakSources:ordered.filter(card=>card.dueAt<=now&&card.lastResult!=='correct')
          .map(card=>({ref:card.question.ref,quote:card.question.quote}))})};
    },

    async saveVariant(map,{cardId,language,question}) {
      if (!['en','zh','ms'].includes(language) || !question || !practiceLanguageMatches(question,language)) return null;
      const {cards}=await snapshot(map,clock());
      const card=cards.get(cardId);
      if (!card||!scheduledCard(card)||!sameSource(card.question.ref,question.ref)||question.prompt===card.question.prompt) return null;
      const value={cardId,language,question:{...question,id:`review-variant-${language}`}};
      const stored=await storage.putIfAbsent(map.courseId,REVIEW_VARIANT,JSON.stringify([cardId,language]),value);
      return stored.question;
    },

    async submit(map, { cardId, questionId, attemptId, input, grade }) {
      if (typeof attemptId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/u.test(attemptId)) return { status: 'invalid_attempt' };
      if (!map?.courseId || !Array.isArray(map.files)) return { status: 'unavailable' };
      const at = clock();
      const { cards, rows } = await snapshot(map,at);
      const id = JSON.stringify([cardId, attemptId]);
      const prior = rows.find(row => row.type === REVIEW_ATTEMPT && row.id === id)?.value;
      if (prior) return { status: prior.status };
      const card = cards.get(cardId);
      if (!card || !scheduledCard(card)) return { status: 'unavailable' };
      const question = [card.question,card.alternative,...card.variants.values()].find(item => item?.id === questionId);
      if (!question) return { status: 'unavailable' };
      const outcome = scoreReview(question,input,grade);
      if (!SCORED.has(outcome.status)) return outcome;
      const saved = await storage.putIfAbsent(map.courseId,REVIEW_ATTEMPT,id,{cardId,at,status:outcome.status});
      return { status: saved.status };
    },
  };
}
