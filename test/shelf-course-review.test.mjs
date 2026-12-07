import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createCourseReview} from '../src/shelf-course-review.mjs';
import {probeCourseAIConnection} from '../src/shelf-course-analysis.mjs';

const DAY = 86400000;
const start = Date.UTC(2026,11,8);
const ref = {courseId:'cs101',fileName:'Lecture 01.pdf',hash:'a'.repeat(64),kind:'pdf-page',number:3};
const map = {courseId:ref.courseId,files:[{...ref,status:'indexed'}]};
const question = {id:'1',kind:'true_false',prompt:'Does Big-O ignore constant factors?',answer:true,ref,quote:'Constant factors do not change Big-O.'};
const alternative = {...question,id:'variant-1',variantOf:'1',prompt:'Do 7n² and n² have the same Big-O?'};
const written = {...question,id:'2',kind:'short_answer',prompt:'Why do the two expressions have the same order?',answer:'Constant factors do not change the growth class.'};

function fixture(practiceRows) {
  const rows = new Map(practiceRows.map(row=>[row.id,row]));
  const storage = {
    async load(courseId) { return [...rows.values()].filter(row=>row.courseId===courseId); },
    async putIfAbsent(courseId,type,id,value) {
      if (!rows.has(id)) rows.set(id,{courseId,type,id,value});
      return rows.get(id).value;
    },
  };
  let now = start;
  return { review:createCourseReview({storage,clock:()=>now}),rows,at(value){now=value;} };
}

function practiceRecord(questions, answers, {courseId=map.courseId, id='run-1', previous=[]}={}) {
  return {courseId,type:'practice-v10',id:`practice-row-${id}`,value:{id,questions,answers,previous}};
}

test('wrong answers from archived runs enter review, keeping their active source and same-source variant',async()=>{
  const old = practiceRecord([question,alternative],{1:{status:'incorrect',createdAt:start-DAY}});
  const recent = practiceRecord([written],{2:{status:'pending',createdAt:start}},{id:'new-run',previous:[old.value,old.value]});
  const other = practiceRecord([question],{1:{status:'incorrect',createdAt:start}},{courseId:'another-course'});
  const {review} = fixture([recent,other]);
  const queue = await review.queue(map);
  assert.equal(queue.dueCount,1);
  assert.equal(queue.cards[0].dueAt,start-DAY);
  assert.deepEqual(queue.cards[0].question.ref,ref);
  assert.deepEqual(queue.cards[0].alternative,alternative);
  const replacement = {...map,files:[{...ref,status:'indexed',hash:'b'.repeat(64)}]};
  assert.deepEqual(await review.queue(replacement),{cards:[],dueCount:0,nextDueAt:null});
  assert.deepEqual(await review.queue(null),{cards:[],dueCount:0,nextDueAt:null});
});

test('due successful recalls grow the interval, early repeats do not, and another miss shortens it',async()=>{
  const {review,at,rows} = fixture([practiceRecord([question,alternative],{1:{status:'incorrect',createdAt:start}})]);
  const [card] = (await review.queue(map)).cards;
  const attempt = (attemptId,input=true,questionId=question.id) => review.submit(map,{cardId:card.id,questionId,attemptId,input});
  assert.deepEqual(await attempt('attempt-1',true,alternative.id),{status:'correct'});
  assert.deepEqual(await attempt('attempt-1',false,alternative.id),{status:'correct'});
  assert.equal((await review.queue(map)).nextDueAt,start+DAY);
  assert.equal([...rows.values()].filter(row=>row.type==='practice-review-attempt-v1').length,1);

  at(start+DAY/2);
  await attempt('attempt-early');
  assert.equal((await review.queue(map)).nextDueAt,start+DAY);
  at(start+DAY);
  await attempt('attempt-2');
  assert.equal((await review.queue(map)).nextDueAt,start+4*DAY);
  at(start+4*DAY);
  await attempt('attempt-3',false);
  assert.equal((await review.queue(map)).nextDueAt,start+5*DAY);
  at(start+5*DAY);
  assert.equal((await review.queue(map)).cards[0].level,0);
  await attempt('attempt-4');
  assert.equal((await review.queue(map)).nextDueAt,start+6*DAY);
});

test('short-answer review advances only for a verified score and keeps raw answers out of review history',async()=>{
  const {review,rows} = fixture([practiceRecord([written],{2:{status:'partial',createdAt:start}})]);
  const [card] = (await review.queue(map)).cards;
  const input = {cardId:card.id,questionId:written.id,attemptId:'attempt-written',input:'Constant coefficients do not change asymptotic order.'};
  assert.deepEqual(await review.submit(map,input),{status:'needs_grade'});
  const grade = {status:'correct',sources:[{ref:{...ref,number:2}}]};
  assert.deepEqual(await review.submit(map,{...input,grade}),{status:'ungraded'});
  assert.equal((await review.queue(map)).dueCount,1);
  assert.deepEqual(await review.submit(map,{...input,grade:{...grade,sources:[{ref}]}}),{status:'correct'});
  assert.equal((await review.queue(map)).nextDueAt,start+DAY);
  const saved = [...rows.values()].find(row=>row.type==='practice-review-attempt-v1').value;
  assert.deepEqual(saved,{cardId:card.id,status:'correct',at:start});
});

test('review returns at most three due cards by default and leaves later cards in the queue',async()=>{
  const questions = Array.from({length:4},(_,i)=>({...question,id:String(i),prompt:`Question ${i}`}));
  const answers = Object.fromEntries(questions.map((q,i)=>[q.id,{status:'incorrect',createdAt:start-i*1000}]));
  const {review} = fixture([practiceRecord(questions,answers)]);
  const queue = await review.queue(map);
  assert.equal(queue.dueCount,4);
  assert.deepEqual(queue.cards.map(card=>card.question.id),['3','2','1']);
});

test('public connection check only reads Worker readiness, with a separate local session path',async()=>{
  const calls = [];
  const fetcher = async (path,options) => {
    calls.push({path,options});
    return path.endsWith('/readiness') ? Response.json({status:'ready'}) : new Response(null,{status:204});
  };
  assert.deepEqual(await probeCourseAIConnection({fetcher,local:false}),{status:'ready'});
  assert.deepEqual(calls.map(call=>call.path),['/api/course-organization/readiness']);
  assert.equal(calls[0].options.body,undefined);
  calls.length=0;
  await probeCourseAIConnection({fetcher,local:true});
  assert.deepEqual(calls.map(call=>call.path),['/api/local-study-session','/api/course-organization/readiness']);
  const noAccess = await probeCourseAIConnection({local:false,fetcher:async()=>Response.json({reason:'invite'},{status:403})});
  assert.deepEqual(noAccess,{status:'disabled',reason:'invite'});
});


test('review localizes existing Example cards and keeps other-language practice available in its saved language',async()=>{
  const missed={1:{status:'incorrect',createdAt:start}};
  const demo=practiceRecord([{...question,prompt:'Does dropping constant coefficients change the Big-O class?',answer:false}],missed,{id:'demo-cs101'});
  const english=practiceRecord([{...question,explanation:'This does not change the growth class.'}],missed);
  english.id=JSON.stringify([1,'revision',1,[],'en']);
  const chinese=practiceRecord([{...question,prompt:'大 O 会忽略常数倍吗？',explanation:'常数倍不会改变渐近增长阶。'}],missed,{id:'zh-run'});
  chinese.id=JSON.stringify([1,'revision',1,[],'zh']);
  const {review}=fixture([demo,english,chinese]);
  const zh=await review.queue(map,{language:'zh'});
  assert.equal(zh.dueCount,2);
  assert.equal(zh.otherLanguageDue,1);
  assert.ok(zh.cards.every(card=>/\p{Script=Han}/u.test(card.question.prompt)));
  const translated=zh.cards.find(card=>card.id.includes('demo-cs101'));
  assert.equal(translated.question.quote,question.quote);
  assert.equal(translated.question.answer,false);
  assert.deepEqual(await review.submit(map,{cardId:translated.id,questionId:'1',attemptId:'demo-attempt',input:false}),{status:'correct'});
  const ms=await review.queue(map,{language:'ms'});
  assert.equal(ms.nextDueAt,start+DAY);
  const en=await review.queue(map,{language:'en'});
  assert.equal(en.dueCount,1);
  assert.equal(en.cards[0].question.prompt,question.prompt);
});


test('inline variants stay bound to the original course, page, language and review schedule',async()=>{
  const miss={1:{status:'incorrect',createdAt:start}};
  const original={...question,explanation:'Constant factors do not change Big-O.'};
  const {review}=fixture([practiceRecord([original],miss)]);
  const prior=(await review.queue(map,{includePast:true,language:'en'})).cards[0];
  const variant={...alternative,explanation:'Constant factors do not change Big-O.'};
  assert.equal(await review.saveVariant(map,{cardId:prior.id,language:'en',question:{...variant,ref:{...ref,number:4}}}),null);
  const saved=await review.saveVariant(map,{cardId:prior.id,language:'en',question:variant});
  assert.equal(saved.prompt,alternative.prompt);
  assert.equal((await review.queue(map,{includePast:true,language:'en'})).cards[0].alternative.id,saved.id);
  assert.equal((await review.queue(map,{includePast:true,language:'en'})).weakSources[0].quote,original.quote);
  assert.deepEqual(await review.submit(map,{cardId:prior.id,questionId:saved.id,attemptId:'variant-attempt',input:true}),{status:'correct'});
  const after=await review.queue(map,{includePast:true,language:'en'});
  assert.equal(after.dueCount,0);
  assert.equal(after.cards[0].question.prompt,original.prompt);
  assert.deepEqual(after.weakSources,[]);
});
