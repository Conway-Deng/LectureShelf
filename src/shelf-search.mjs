// Lecture Shelf search (T3).
//
// Course/version filtering strictly precedes ranking. The only text a
// search can ever rank is committed extraction text of the exact
// (courseId, fileName, hash) triples selected before ranking: the active
// hash of every entry of the course, or validated older versions.
// Cross-course docs, other versions of the same file, and uncommitted
// pages can never reach the ranker because they are filtered out of the
// corpus before any scoring.

import { listCourseEntries, listVersions, validateBackend } from './shelf-import.mjs';
import { listExtractedPages } from './shelf-extract.mjs';
import { versionKeyFor } from './shelf-core.mjs';

const MAX_SNIPPET = 140;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{L}\p{N}\p{M}]/u;
const QUERY_SYMBOL = /[^\p{L}\p{N}\p{M}\s]/u;

function validateCourseId(courseId) {
  if (typeof courseId !== 'string' || courseId.trim() === '' || courseId.length > 255) {
    throw new TypeError('courseId is required');
  }
  return courseId;
}

function validateQuery(query) {
  if (typeof query !== 'string' || query.trim() === '') {
    throw new TypeError('query must be a non-empty string');
  }
  return query;
}

const isHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

export function refId(ref) {
  return JSON.stringify([ref.courseId, ref.fileName, ref.hash, ref.kind, ref.number]);
}

export function createSearchRequests() {
  let revision = 0;
  return {
    invalidate() { revision += 1; },
    start() {
      const request = ++revision;
      return () => request === revision;
    },
  };
}

// selectTargets(): the only place a search decides what is in scope.
// - route 'active' (default): one target per course entry, its
//   activeHash only.
// - route 'active+older': adds every kept version of every entry.
// - route { pinned: [{ fileName, hash }] }: only those exact triples,
//   each validated against listVersions(), never silently widened to
//   the active version.
export async function selectTargets(backend, courseId, { route = 'active' } = {}) {
  validateBackend(backend);
  validateCourseId(courseId);
  const entries = await listCourseEntries(backend, courseId);
  const targets = [];
  if (route === 'active' || route === 'active+older') {
    for (const entry of entries) {
      if (!isHash(entry.activeHash)) continue;
      targets.push({ courseId: entry.courseId, fileName: entry.fileName, hash: entry.activeHash });
    }
    if (route === 'active') return { entries, targets };
  }
  if (route !== 'active+older' && !Array.isArray(route?.pinned)) {
    throw new TypeError('unknown search route');
  }
  for (const entry of entries) {
    const { fileName, activeHash } = entry;
    const requested = route === 'active+older'
      ? (entry.versions ?? []).filter((hash) => hash !== activeHash)
      : route.pinned.filter((pin) => pin?.fileName === fileName).map((pin) => pin.hash);
    const hashes = new Set(requested.filter(isHash));
    if (hashes.size === 0) continue;
    for (const version of await listVersions(backend, courseId, fileName)) {
      const { hash } = version;
      if (version.courseId === courseId && version.fileName === fileName
          && version.key === versionKeyFor(courseId, fileName, hash) && hashes.delete(hash)) {
        targets.push({ courseId, fileName, hash });
      }
    }
  }
  return { entries, targets };
}

export async function loadCommittedPages(backend, courseId, targets, { withCoverage = false } = {}) {
  validateBackend(backend);
  validateCourseId(courseId);
  const docs = [];
  const coverage = [];
  for (const target of targets) {
    if (target.courseId !== courseId || !isHash(target.hash)) continue;
    const { record, pages } = await listExtractedPages(backend, courseId, target.fileName, target.hash);
    if (withCoverage) {
      const hasText = pages.some(({ text }) => text.trim());
      const complete = record?.status === 'complete' && record.pageCount === pages.length;
      coverage.push({
        ...target,
        status: !record ? 'unindexed' : !complete ? 'partial' : hasText ? 'indexed' : 'empty',
        committed: pages.length,
        total: record?.pageCount ?? null,
      });
    }
    for (const page of pages) {
      if (!page.text) continue;
      const { ref, text, headingLevel } = page;
      docs.push({ id: refId(ref), ref, text, ...(headingLevel && { headingLevel }) });
    }
  }
  return withCoverage ? { docs, coverage } : docs;
}

// literalMatches(): exact substring search over the scoped corpus,
// original characters preserved (no tokenization, folding or
// normalization). Every hit literally contains the whole query.
export function literalMatches(docs, query) {
  const needle = String(query);
  const hits = [];
  for (const doc of docs) {
    const at = doc.text.indexOf(needle);
    if (at === -1) continue;
    hits.push({ doc, score: 1, terms: [needle], exact: true });
  }
  return hits;
}

function snippetFor(text, query) {
  const at = text.indexOf(query);
  if (at === -1) return text.slice(0, MAX_SNIPPET);
  const start = Math.max(0, at - 40);
  return text.slice(start, Math.min(text.length, start + MAX_SNIPPET));
}

function reasonFor(hit) {
  const terms = hit.terms.map((t) => JSON.stringify(t)).join(', ');
  return `${hit.exact ? 'literal' : 'index'}(${terms})`;
}

function rank(docs, query, enhanced = []) {
  const rows = [...literalMatches(docs, query), ...enhanced];
  rows.sort((a, b) => (b.exact - a.exact) || (b.score - a.score) || a.doc.id.localeCompare(b.doc.id));
  return rows.map((hit) => ({
    ref: hit.doc.ref,
    snippet: snippetFor(hit.doc.text, query),
    reason: reasonFor(hit),
  }));
}

// search(): literal baseline over the pre-filtered corpus. Exact
// matches rank first; nothing outside (course, fileName, hash) scope
// can appear.
export async function search(backend, courseId, query, options = {}) {
  validateBackend(backend);
  validateCourseId(courseId);
  validateQuery(query);
  const { targets } = await selectTargets(backend, courseId, { route: options.route ?? 'active' });
  const docs = await loadCommittedPages(backend, courseId, targets);
  return rank(docs, query);
}

async function loadMiniSearch() {
  const vendor = 'vendor/minisearch@7.2.0/index.js';
  const path = import.meta.url.startsWith('file:') ? `../public/${vendor}` : `../${vendor}`;
  return (await import(path)).default;
}

export async function enhancedSearch(backend, courseId, query, options = {}) {
  validateBackend(backend);
  validateCourseId(courseId);
  validateQuery(query);
  const { targets } = await selectTargets(backend, courseId, { route: options.route ?? 'active' });
  const docs = await loadCommittedPages(backend, courseId, targets);
  if (docs.length === 0) return [];
  // Code and logic operators carry meaning in their original order.
  if (QUERY_SYMBOL.test(query)) return rank(docs, query);
  try {
    const index = options.index ?? buildIndex(docs, options.MiniSearchCtor ?? await loadMiniSearch());
    const indexed = new Map(docs.map((doc) => [doc.id, doc]));
    const enhanced = [];
    for (const result of index.search(query, { ...options.indexOptions, tokenize })) {
      const doc = indexed.get(result.id);
      if (!doc || doc.text.includes(query)) continue;
      indexed.delete(result.id);
      enhanced.push({ doc, score: result.score, terms: (result.terms ?? []).map(String), exact: false });
    }
    return rank(docs, query, enhanced);
  } catch {
    return rank(docs, query);
  }
}

// Rebuild the in-memory index from the current committed snapshot.
export function buildIndex(docs, MiniSearchCtor) {
  if (typeof MiniSearchCtor !== 'function') {
    throw new TypeError('MiniSearch constructor required');
  }
  const index = new MiniSearchCtor({
    idField: 'id',
    fields: ['text'],
    tokenize,
    searchOptions: {
      prefix: (term) => /^[a-z]{3,}$/i.test(term),
      fuzzy: (term) => /^[a-z]{5,}$/i.test(term) ? 1 : false,
    },
  });
  index.addAll(docs.map((d) => ({ id: d.id, text: d.text })));
  return index;
}

export { MAX_SNIPPET };

// Keep original text for display and use CJK bigrams and folded word tokens in the index.
export function tokenize(input) {
  const text = String(input);
  const tokens = [];
  let buffer = '';
  const flush = () => {
    if (buffer) {
      tokens.push(buffer.toLowerCase());
      buffer = '';
    }
  };
  const chars = [...text];
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i];
    if (CJK.test(c)) {
      flush();
      const next = chars[i + 1];
      if (next && CJK.test(next)) tokens.push(c + next);
      else tokens.push(c);
    } else if (WORD.test(c)) {
      buffer += c;
    } else {
      flush();
    }
  }
  flush();
  return tokens;
}




