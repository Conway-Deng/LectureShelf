import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createLocalTutorServer } from '../server/local-tutor.mjs';
import { lessonDraft, requestLesson, classNumber } from '../src/shelf-lesson-client.mjs';
import { prepareOrganization } from '../src/shelf-organization-wire.mjs';

const file = { courseId: 'original_logic', fileName: 'Lecture 1.pptx', hash: 'a'.repeat(64) };
const phrase = 'A conjunction is true only if both operands are true.';
const pages = [{ ref: { ...file, kind: 'pptx-slide', number: 2 }, text: phrase }];
const base = { file, revision: 'b'.repeat(64), language: 'en', pages };

test('a material lesson and its contextual assistant use the protected organization route', async (t) => {
  const invite = crypto.randomUUID();
  const sent = [];
  const server = createLocalTutorServer({ invite, databasePath: ':memory:', organizationTransport(_url, request) {
    const provider = JSON.parse(JSON.parse(request.body).messages[1].content);
    sent.push(provider);
    const { schema, requestId, courseId, materialRevision, language } = provider;
    const evidence = { sourceId: 's1', quote: phrase };
    const content = { schema, requestId, courseId, materialRevision, language, title: '', topics: [], quiz: [], answer: '', evidence: [] };
    if (provider.study.operation === 'ask') {
      content.answer = 'Both operands need to be true.';
      content.evidence = [evidence];
    } else if (provider.study.operation === 'course') {
      content.title = 'Logic outline';
      content.study = provider.study;
      content.lessons = ['Redundant provider heading'];
      content.topics = [{ title: 'Conjunctions', explanation: 'Read about both operands.', evidence: [evidence] }];
      content.evidence = [evidence];
    } else {
      content.title = 'Conjunctions';
      content.topics = [{ title: 'When a conjunction is true', explanation: 'Check the two operands independently.', evidence }];
      content.quiz = [{ question: 'Which operands must be true?', options: ['Both', 'Only one', 'Neither'], correct: 0,
        explanation: 'The excerpt requires both operands.', evidence }];
    }
    return Response.json({ object: 'chat.completion', model: 'ilmu-glm-5.3-flash', choices: [{ index: 0,
      finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(content) } }],
    usage: { prompt_tokens: 80, completion_tokens: 100, total_tokens: 180 } });
  } });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const fetcher = (path, request) => fetch(origin + path, { ...request, headers: { ...request.headers, Origin: origin } });
  const result = await requestLesson(lessonDraft(base), invite, { fetcher });
  assert.equal(result.title, 'Conjunctions');
  assert.equal(result.topics[0].ref.number, 2);
  assert.equal(result.quiz[0].correct, 0);
  const answer = await requestLesson(lessonDraft({ ...base, question: 'Why both?', topic: result.topics[0].title }), invite, { fetcher });
  assert.equal(answer.answer, 'Both operands need to be true.');
  assert.equal(answer.sources[0].ref.fileName, file.fileName);
  assert.equal(sent[1].study.topic, result.topics[0].title);
  assert.equal(sent[1].study.question, 'Why both?');
  const outline = await requestLesson(lessonDraft({ ...base, operation: 'course' }), invite, { fetcher });
  assert.equal(outline.topics[0].ref.fileName, file.fileName);
  assert.equal(outline.title, 'Logic outline');
});

test('lesson batches are bounded, preserve source positions and keep true class order labels', () => {
  const multiple = Array.from({ length: 9 }, (_, number) => ({ ref: { ...pages[0].ref, number }, text: '真'.repeat(400) }));
  const batch = lessonDraft({ ...base, pages: multiple });
  assert.equal(batch.total, 27);
  assert.ok(batch.next > 0 && batch.next <= 4);
  assert.ok(prepareOrganization(batch.input));
  const rest = lessonDraft({ ...base, pages: multiple, cursor: batch.next });
  assert.equal(rest.references.get('s1').number, Math.floor(batch.next / 3));
  assert.equal(classNumber('COMP2067 Lecture 10 (Kweh).pptx'), 10);
  assert.equal(classNumber('COMP2067 Lab 1 (Kweh).docx'), 1);
  assert.equal(classNumber('Supplementary notes.docx'), null);
});
