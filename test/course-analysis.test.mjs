import assert from 'node:assert/strict';
import { test } from 'node:test';
import { courseAnalysisDraft, requestCourseAnalysis } from '../src/shelf-course-analysis.mjs';
import { prepareOrganization } from '../src/shelf-organization-wire.mjs';
import { ORGANIZATION_API, ORGANIZATION_CONSENT_API, ORGANIZATION_GRANT_HEADER, ORGANIZATION_READINESS_API } from '../src/shelf-organization-contract.mjs';

const courseId = 'formal_reasoning';
const hash = 'c'.repeat(64);
const ref = { courseId, fileName: 'Lecture 1.pptx', hash, number: 3, kind: 'pptx-slide' };
const quote = 'Topic: Proof by induction.';
const map = { courseId, materialRevision: 'a'.repeat(64), files: [{ ...ref, status: 'indexed' }],
  studyPath: [{ fileName: ref.fileName, steps: [{ passages: [{ ref, text: quote }] }] }] };

test('course analysis sends the same approved excerpts once and maps validated topics to the original slide', async () => {
  const draft = courseAnalysisDraft(map, 'en');
  assert.equal(draft.references.get('s1'), ref);
  assert.equal(draft.sources[0].excerpt, quote);
  const calls = [];
  const grant = crypto.randomUUID();
  const result = await requestCourseAnalysis(draft, crypto.randomUUID(), { async fetcher(path, request) {
    calls.push([path, request]);
    if (path === ORGANIZATION_READINESS_API) return Response.json({ status: 'ready' });
    if (path === ORGANIZATION_CONSENT_API) return Response.json({ grant });
    const { schema, requestId, courseId, materialRevision, language } = JSON.parse(request.body);
    return Response.json({ schema, requestId, courseId, materialRevision, language, suggestedTitle: null,
      topics: [{ text: 'Proof by induction', evidence: { sourceId: 's1', quote } }],
      links: [], uncertainty: ['insufficient_title_evidence'] });
  } });
  assert.deepEqual(calls.map(([path]) => path), [ORGANIZATION_READINESS_API, ORGANIZATION_CONSENT_API, ORGANIZATION_API]);
  assert.equal(calls[0][1].body, undefined);
  assert.equal(calls[1][1].body, calls[2][1].body);
  assert.equal(calls[2][1].headers[ORGANIZATION_GRANT_HEADER], grant);
  assert.deepEqual(result.topics, [{ title: 'Proof by induction', ref }]);
});

test('large English and Chinese excerpts fit the same provider budget before consent', () => {
  for (const [content, language] of [['A'.repeat(400), 'en'], ['逻'.repeat(400), 'zh']]) {
    const files = [1, 2, 3, 4].map(number => ({ ...ref, fileName: number + '.pptx', status: 'indexed' }));
    const largeMap = { ...map, files, studyPath: files.map(({ fileName }) => ({ fileName,
      steps: [{ passages: [{ text: content, ref: { ...ref, fileName } }] }] })) };
    const draft = courseAnalysisDraft(largeMap, language);
    assert.ok(draft.sources.length > 0);
    assert.ok(prepareOrganization(draft));
    assert.ok(draft.sources.some(({ excerpt }) => excerpt.length < content.length));
  }
});

test('an unavailable route sends no material and partial versions are omitted', async () => {
  assert.equal(courseAnalysisDraft({ ...map, files: [{ ...ref, status: 'partial' }] }, 'en'), null);
  let requests = 0;
  const result = await requestCourseAnalysis(courseAnalysisDraft(map, 'en'), crypto.randomUUID(), { async fetcher(_path, request) {
    ++requests;
    assert.equal(request.body, undefined);
    return new Response(null, { status: 503 });
  } });
  assert.equal(requests, 1);
  assert.deepEqual(result, { status: 'disabled' });
});
