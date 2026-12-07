// V10: independent practice records; no mutation of saved course analysis.
import { matchVerbatimSpan } from './shelf-lesson-contract.mjs';
export const practiceKey = (revision, group, language) => JSON.stringify([1,revision,group.number,group.materials.map(({file})=>[file.fileName,file.hash]),language]);
const str = (x,n) => typeof x==='string' && x.trim().length>0 && x.length<=n;
function decode(answer) { try { return JSON.parse(answer.trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'')); } catch { return null; } }
export function parsePractice(result) {
  if (result?.status !== 'ready' || !result.sources?.length) return null;
  const data = decode(result.answer);
  if (!Array.isArray(data) || data.length < 1 || data.length > 5) return null;
  const seenPrompts = new Set();
  for (const item of data) {
    if (typeof item?.prompt === 'string' && item.prompt.trim()) {
      const normalized = item.prompt.trim().toLowerCase();
      if (seenPrompts.has(normalized)) return null;
      seenPrompts.add(normalized);
    }
  }
  const questions = [];
  const parseItem = (q, index) => {
    const linkedSource = typeof q?.sourceId === 'string' ? result.sources.find(source => source.sourceId === q.sourceId) : null;
    if (q?.sourceId && !linkedSource?.ref) return null;
    const rawQuote = linkedSource?.quote ?? (typeof q?.quote === 'string' ? q.quote.trim() : '');
    if (!q || !str(q.prompt, 700) || !str(q.explanation, 900) || !str(rawQuote, 1200)) return null;
    let evidence = linkedSource ?? result.sources.find(s => typeof s?.quote === 'string' && s.quote.includes(rawQuote));
    let quote = rawQuote;
    if (!evidence?.ref) {
      for (const s of result.sources) {
        if (typeof s?.quote !== 'string' || !s?.ref) continue;
        const recovered = matchVerbatimSpan(s.quote, rawQuote);
        if (recovered) { evidence = s; quote = recovered; break; }
      }
    }
    if (!evidence?.ref) return null;
    let answer = q.answer;
    if (q.kind === 'single_choice') {
      answer = typeof q.answer === 'string' && /^\d+$/u.test(q.answer.trim()) ? Number(q.answer.trim()) : q.answer;
      if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 5
          || !q.options.every(x => str(x, 300))
          || new Set(q.options.map(x => x.trim().toLowerCase())).size !== q.options.length
          || !Number.isInteger(answer) || answer < 0 || answer >= q.options.length) return null;
    } else if (q.kind === 'true_false') {
      if (typeof answer !== 'boolean') return null;
    } else if (q.kind === 'short_answer') {
      if (!Array.isArray(q.rubric) || !q.rubric.length || q.rubric.length > 6
          || !q.rubric.every(x => str(x, 350)) || !str(answer, 900)) return null;
    } else {
      return null;
    }
    return {
      id: String(index + 1), kind: q.kind, prompt: q.prompt, options: q.options,
      answer, rubric: q.rubric, explanation: q.explanation, ref: evidence.ref, quote,
    };
  };
  for (const q of data) {
    const item = parseItem(q, questions.length);
    if (!item) {
      if (data.length === 1) return null;
      continue;
    }
    questions.push(item);
  }
  return questions.length ? questions : null;
}
export function parseGrade(result){
  if(result?.status!=='ready'||!result.sources?.length)return null;
  const g=decode(result.answer);if(!g||!['correct','partial','incorrect','uncertain'].includes(g.status)||!str(g.feedback,1600))return null;
  return {status:g.status,feedback:g.feedback,sources:result.sources};
}
export function gradeObjective(q, answer){
  if(q.kind==='single_choice' && Number.isInteger(answer)&&answer>=0&&answer<q.options.length||q.kind==='true_false'&&typeof answer==='boolean')return answer===q.answer?'correct':'incorrect';
  return null;
}

export function isUnansweredPractice(input) {
  const text = String(input ?? '').normalize('NFKC').toLowerCase().replace(/['’]/gu,'').replace(/[.!?。！？\s]+/gu,' ').trim();
  return /^(?:i (?:dont|do not) know|i(?: am|m) not sure|no idea|no answer|idk|不知道|我不知道|不懂|我不懂|不会|我不会|不确定|我不确定|(?:saya )?(?:tidak|tak) (?:tahu|pasti))$/u.test(text);
}

const short = (value, limit) => String(value ?? '').slice(0, limit).toWellFormed().trim();
const languageName = language => ({ zh: 'Chinese', ms: 'Malay' })[language] || 'English';
export function lessonPracticePrompt(language, focused, fallback = false) {
  return `Reply in ${languageName(language)}. Generate ${fallback ? 2 : 3} concise questions. ${focused ? 'Stay within the selected concept.' : 'Sample different lesson concepts, including a lab or application concept if supplied.'} Choose among single_choice, true_false and short_answer. Test understanding or application of the core material.`;
}

export function practicePrompt(language, titles, variant) {
  if (variant) return `Reply in ${languageName(language)}. Write one new technical question testing the concept of the original question with a different scenario or values. The source ID is s1. Original question: ${short(variant.prompt,350)}. Original explanation: ${short(variant.explanation,300)}`;
  const instruction = 'Generate 3 substantive technical questions (using single_choice, true_false, and short_answer) testing core definitions, reasoning, proof/tactic choices, code/formula evaluation, or edge cases.';
  return `Reply in ${languageName(language)}. ${instruction} FORBID administrative/syllabus questions (never ask about topic lists, software versions/installation, or allowed-tactics/lab rules). Write clean, self-contained technical stems with plausible misconception distractors. Ground citations in the supplied excerpts (and broader domain precision where helpful). The result field is a JSON array. Each item is {kind,prompt,options,answer,rubric,explanation,quote}. For single_choice, answer is a zero-based index; for true_false, a boolean; for short_answer, a reference answer string and rubric array. Each quote must be an exact substring of a top-level evidence quote. Include top-level evidence. Avoid duplicate prompts. Core concepts: ${short(titles, 280)}`;
}

export function gradePrompt(language, question, answer) {
  return `Reply in ${languageName(language)}. Grade the student response against the rubric and source s1. Question: ${short(question.prompt,250)}. Reference answer: ${short(question.answer,185)}. Rubric: ${short(question.rubric.join('; '),260)}. Student response: ${short(answer,390)}`;
}

export const retryablePracticeResponse = reason => ['invalid_response','response_truncated','provider_context','input_limit'].includes(reason);

export function verifiedVariant(questions, original, result) {
  const items = parsePractice(result);
  if (items?.length !== 1) return null;
  const [item] = items;
  const sameSource = item.ref.courseId === original.ref.courseId && item.ref.fileName === original.ref.fileName
    && item.ref.hash === original.ref.hash && item.ref.kind === original.ref.kind && item.ref.number === original.ref.number;
  const normalized = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  return sameSource && !questions.some(question => normalized(question.prompt) === normalized(item.prompt))
    ? { ...item, id: 'variant-' + original.id, variantOf: original.id } : null;
}
