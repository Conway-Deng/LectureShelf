import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parsePractice,parseGrade,gradeObjective,practiceKey,practicePrompt,verifiedVariant} from '../src/shelf-practice.mjs';
const ref={courseId:'course',fileName:'Lab 1.pdf',hash:'a'.repeat(64),kind:'pdf-page',number:2};
const evidence={ref,quote:'P implies Q is false when P is true and Q is false.'};
const question={kind:'single_choice',prompt:'When is P → Q false?',options:['True to false','False to true'],answer:0,explanation:'The first case is false.',quote:evidence.quote};
const result=(q)=>({status:'ready',answer:JSON.stringify(q),sources:[evidence]});
test('practice parser validates answer types, distinct options and exact verified quote',()=>{
 const [q]=parsePractice(result([question]));assert.deepEqual(q.ref,ref);assert.equal(gradeObjective(q,0),'correct');assert.equal(gradeObjective(q,1),'incorrect');assert.equal(gradeObjective(q,9),null);
 for(const bad of [{...question,answer:5},{...question,options:['A','a']},{...question,quote:'invented source'},{...question,kind:'unsupported'}])assert.equal(parsePractice(result([bad])),null);
 assert.equal(parsePractice(result([question,question])),null);assert.equal(parsePractice({...result([question]),sources:[]}),null);
});
test('short answer and boolean require typed answer and rubric; uncertainty is not incorrect',()=>{
 const [q]=parsePractice(result([{...question,kind:'true_false',answer:false}]));assert.equal(gradeObjective(q,false),'correct');assert.equal(gradeObjective(q,'false'),null);
 assert.equal(parsePractice(result([{...question,kind:'short_answer',answer:'Explain',rubric:[]}])),null);
 assert.ok(parsePractice(result([{...question,kind:'short_answer',answer:'Explain',rubric:['First point']}])));
 assert.equal(parseGrade(result({status:'uncertain',feedback:'Not enough evidence'})).status,'uncertain');assert.equal(parseGrade(result({status:'invented',feedback:'x'})),null);
});
test('practice cache separates revision, course language and file version',()=>{
 const group={number:1,materials:[{file:ref}]};const key=practiceKey('r1',group,'en');assert.notEqual(key,practiceKey('r2',group,'en'));assert.notEqual(key,practiceKey('r1',group,'zh'));assert.notEqual(key,practiceKey('r1',{...group,materials:[{file:{...ref,hash:'b'}}]},'en'));
});

test('variant requires a distinct prompt and the same active source location',()=>{
 const [original]=parsePractice(result([question]));
 assert.equal(verifiedVariant([original],original,result([{...question,prompt:'  When is P → Q false?!'}])),null);
 const alternative={...question,prompt:'Which input makes the implication invalid?'};
 assert.equal(verifiedVariant([original],original,result([alternative])).variantOf,original.id);
 assert.equal(verifiedVariant([original],original,{...result([alternative]),sources:[{...evidence,ref:{...ref,number:3}}]}),null);
});

test('assessment adapter binds the compact response and rejects invented or missing evidence',async()=>{
 const {assessmentProviderResult,parseLessonIntent}=await import('../src/shelf-lesson-contract.mjs');
 const input={schema:1,requestId:'original',courseId:'logic',materialRevision:'b'.repeat(64),language:'en',
  study:{operation:'assistant',material:'Logic',topic:'',question:'Grade the submitted answer',assessment:'grade'},
  sources:[{id:'s1',excerpt:evidence.quote}]};
 assert.ok(parseLessonIntent(input.study));assert.equal(parseLessonIntent({...input.study,assessment:'unknown'}),null);
 const value={result:{status:'partial',feedback:'You identified the antecedent.'},evidence:[{sourceId:'s1',quote:evidence.quote}]};
 const checked=assessmentProviderResult(value,input);
 assert.equal(checked.requestId,input.requestId);assert.equal(parseGrade({status:'ready',answer:checked.answer,sources:[evidence]}).status,'partial');
 assert.equal(assessmentProviderResult({...value,evidence:[]},input),null);
 assert.equal(assessmentProviderResult({...value,evidence:[{sourceId:'s1',quote:'invented'}]},input),null);
});

test('assessment adapter recovers unique sourceId, single evidence object and deduplicates >4 citations',async()=>{
 const {assessmentProviderResult}=await import('../src/shelf-lesson-contract.mjs');
 const q1='Every PDF page keeps a stable anchor.';
 const q2='Secondary pages stay independently indexed.';
 const q3='Claims link directly to source references.';
 const q4='Revision notes summarize core theorems.';
 const q5='Lab steps mirror lecture proofs.';
 const input={schema:1,requestId:'req-flex',courseId:'logic',materialRevision:'b'.repeat(64),language:'en',
  study:{operation:'assistant',material:'Logic',topic:'',question:'Generate practice',assessment:'generate'},
  sources:[
   {id:'s1',excerpt:q1},
   {id:'s2',excerpt:q2},
   {id:'s3',excerpt:q3},
   {id:'s4',excerpt:`${q4} ${q5}`},
  ]};
 const singleObj=assessmentProviderResult({
  schema:1,requestId:'req-flex',courseId:'logic',materialRevision:'b'.repeat(64),language:'en',
  result:[{...question,quote:q1}],
  evidence:{sourceId:'wrong-id',quote:`  ${q1}  `},
 },input);
 assert.ok(singleObj);
 assert.deepEqual(singleObj.evidence,[{sourceId:'s1',quote:q1}]);
 const manyEv=assessmentProviderResult({
  result:[{...question,quote:q1}],
  evidence:[
   {sourceId:'s1',quote:q1},
   {sourceId:'s1',quote:q1},
   {sourceId:'s2',quote:q2},
   {sourceId:'s3',quote:q3},
   {sourceId:'s4',quote:q4},
   {sourceId:'s4',quote:q5},
  ],
 },input);
 assert.ok(manyEv);
 assert.equal(manyEv.evidence.length,4);
 assert.equal(assessmentProviderResult({result:[{...question,quote:q1}],evidence:[{sourceId:'s1',quote:q1}],extraField:true},input),null);
});

test('parsePractice trims quotes, coerces string indices, and preserves valid items in multi-item batches',()=>{
 const secondQuestion={...question,prompt:'When does implication hold?',answer:'1',quote:`  ${evidence.quote}  `};
 const parsed=parsePractice(result([{...secondQuestion},{...question,prompt:'Broken question',quote:'invented source'}]));
 assert.ok(parsed);
 assert.equal(parsed.length,1);
 assert.equal(parsed[0].answer,1);
 assert.equal(parsed[0].quote,evidence.quote);
 assert.equal(parsePractice(result([{...question,prompt:'Broken single',quote:'invented source'}])),null);
 assert.equal(parsePractice(result([question,question])),null);
});

test('multi-line PPTX quotes with collapsed newlines recover verbatim span while invented text fails',async()=>{
 const {assessmentProviderResult}=await import('../src/shelf-lesson-contract.mjs');
 const slideExcerpt='This declaration means: \nThere is a new type bool : Type, \nThere are two elements tt ff : bool, \ntt and ff are different elements of bool.';
 const collapsed='There is a new type bool : Type, There are two elements tt ff : bool,';
 const verbatimSlice='There is a new type bool : Type, \nThere are two elements tt ff : bool,';
 const input={schema:1,requestId:'req-pptx',courseId:'lean',materialRevision:'b'.repeat(64),language:'zh',
  study:{operation:'assistant',material:'COMP2067 Lecture 8.pptx',topic:'',question:'Generate practice',assessment:'generate'},
  sources:[{id:'s1',excerpt:slideExcerpt}]};
 const checked=assessmentProviderResult({
  result:[{kind:'true_false',prompt:'bool 类型只包含两个元素吗？',answer:true,explanation:'明确声明。',quote:collapsed}],
  evidence:[{sourceId:'s1',quote:collapsed}],
 },input);
 assert.ok(checked);
 assert.equal(checked.evidence[0].quote,verbatimSlice);
 const parsed=parsePractice({status:'ready',answer:checked.answer,sources:[{ref:{...ref,kind:'pptx-slide',number:4},quote:checked.evidence[0].quote}]});
 assert.ok(parsed);
 assert.equal(parsed[0].quote,verbatimSlice);
 assert.equal(assessmentProviderResult({
  result:[{kind:'true_false',prompt:'Invented',answer:true,explanation:'x',quote:'completely paraphrased claim'}],
  evidence:[{sourceId:'s1',quote:'completely paraphrased claim'}],
 },input),null);
});

test('practice retrieval filters syllabus, install, and lab-rules boilerplate in favor of core technical content',async()=>{
 const {assistantDraft}=await import('../src/shelf-course-engine.mjs');
 const f1={courseId:'lean',fileName:'Lecture 8.pptx',hash:'1'.repeat(64),status:'indexed'};
 const f2={courseId:'lean',fileName:'Lab 8.docx',hash:'2'.repeat(64),status:'indexed'};
 const fullPassages=[
  {ref:{...f1,kind:'pptx-slide',number:1},text:'Synopsis\nThis module is an introduction to formal reasoning and topics covered include logic.'},
  {ref:{...f1,kind:'pptx-slide',number:2},text:'Topics\nPropositional logic\nClassical logic\nPredicate logic'},
  {ref:{...f2,kind:'docx-paragraph',number:1},text:'You are only allowed to use the tactics introduced in the lecture. Make sure to install Lean 3 on Windows or Linux.'},
  {ref:{...f1,kind:'pptx-slide',number:3},text:'Introduction\nIn Lean, bool is defined as an inductive type with elements tt and ff. def band : bool → bool → bool := sorry'},
  {ref:{...f1,kind:'pptx-slide',number:4},text:'Tactic: trivial\nWhen applying the trivial tactic to a goal in Lean, it proves goals by basic simplification rules.'},
 ];
 const draft=assistantDraft({
  map:{courseId:'lean',materialRevision:'3'.repeat(64),files:[f1,f2],studyPath:[]},
  courseName:'COMP2067 Lean',
  language:'zh',
  question:practicePrompt('zh','inductive bool; trivial tactic'),
  knowledge:[{title:'Inductive Bool',explanation:'Defines tt and ff.',ref:fullPassages[3].ref}],
  fullPassages,
  assessment:'generate',
 });
 const selectedNums=draft.input.sources.map(s=>draft.references.get(s.id).number);
 assert.equal(selectedNums[0],3);
 assert.ok(selectedNums.slice(0,2).includes(4));
 const topExcerpts=draft.input.sources.slice(0,2).map(s=>s.excerpt).join('\n');
 assert.doesNotMatch(topExcerpts,/Synopsis|You are only allowed to use/i);
});

test('assistant adapter binds omitted schema, deduplicates and caps >4 citations, and rejects mismatches or invented-only citations',async()=>{
 const {lessonProviderResult}=await import('../src/shelf-lesson-contract.mjs');
 const q1='Every PDF page keeps a stable anchor.';
 const q2='Secondary pages stay independently indexed.';
 const q3='Claims link directly to source references.';
 const q4='Revision notes summarize core theorems.';
 const q5='Lab steps mirror lecture proofs.';
 const input={schema:1,requestId:'req-assist',courseId:'logic',materialRevision:'b'.repeat(64),language:'zh',
  study:{operation:'assistant',material:'Logic',topic:'',question:'Explain'},
  sources:[
   {id:'s1',excerpt:q1},
   {id:'s2',excerpt:q2},
   {id:'s3',excerpt:q3},
   {id:'s4',excerpt:`${q4} ${q5}`},
  ]};
 const accepted=lessonProviderResult({
  requestId:'req-assist',courseId:'logic',materialRevision:'b'.repeat(64),language:'zh',
  answer:'Detailed two-layer answer.',
  evidence:[
   {sourceId:'s1',quote:q1},
   {sourceId:'s1',quote:q1},
   {sourceId:'s2',quote:q2},
   {sourceId:'s3',quote:q3},
   {sourceId:'s4',quote:q4},
   {sourceId:'s4',quote:q5},
  ],
 },input);
 assert.ok(accepted);
 assert.equal(accepted.schema,1);
 assert.equal(accepted.evidence.length,4);
 assert.equal(lessonProviderResult({requestId:'wrong',courseId:'logic',materialRevision:'b'.repeat(64),language:'zh',answer:'x',evidence:[]},input),null);
 assert.equal(lessonProviderResult({requestId:'req-assist',courseId:'logic',materialRevision:'b'.repeat(64),language:'zh',answer:'x',evidence:[{sourceId:'s1',quote:'completely invented'}]},input),null);
});
