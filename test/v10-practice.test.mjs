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

test('lesson practice selects verified concepts across the lecture and lab, excluding bibliography and old versions',async()=>{
 const {lessonPracticeDraft,fileIdentity}=await import('../src/shelf-course-engine.mjs');
 const {parseOrganizationRequest}=await import('../src/shelf-organization-contract.mjs');
 const lecture={courseId:'cs',fileName:'Lecture 01.pdf',hash:'a'.repeat(64),status:'indexed'};
 const lab={...lecture,fileName:'Lab 01.pdf',hash:'b'.repeat(64)};
 const pages=Array.from({length:12},(_,i)=>({ref:{...lecture,kind:'pdf-page',number:i+1},text:`A topic on an array is studied at step ${i+1}.`}));
 pages.push({ref:{...lab,kind:'pdf-page',number:1},text:'Two Sum looks up the complement in an existing hash map.'});
 pages.push({ref:{...lab,kind:'pdf-page',number:2},text:'References\nRead Algorithms by an author.'});
 const topics=pages.map(({ref,text},i)=>({ref,title:i<12?`Array operation ${i+1}`:i===12?'Two Sum':'推荐阅读',quote:text}));
 topics.push({...topics[0],title:'Another definition',ref:{...topics[0].ref,hash:'c'.repeat(64)}});
 const args={map:{courseId:'cs',materialRevision:'d'.repeat(64),files:[lecture,lab]},courseName:'Algo',language:'zh',
  question:'Generate practice',topics,fullPassages:pages,materialKinds:new Map([[fileIdentity(lecture),'lecture'],[fileIdentity(lab),'lab']])};
 const draft=lessonPracticeDraft(args);
 assert.ok(parseOrganizationRequest(draft.input));
 assert.equal(draft.input.sources.length,12);
 assert.equal(draft.references.get('s2').fileName,lab.fileName);
 assert.match(draft.input.study.knowledge,/s2: \[lab\] Two Sum/);
 assert.ok([...draft.references.values()].some(ref=>ref.fileName===lecture.fileName&&ref.number===12));
 assert.ok(draft.input.sources.every(source=>!source.excerpt.includes('References')));
 assert.equal(lessonPracticeDraft({...args,fallback:true}).input.sources.length,6);
 assert.deepEqual(lessonPracticeDraft({...args,topics:[topics[12]]}).input.sources.map(s=>s.versionHash),[lab.hash]);
 assert.equal(lessonPracticeDraft({...args,topics:[{...topics[12],quote:'fabricated'}]}),null);
});

test('lesson practice binds only the chosen active excerpt, drops invalid items and must retain a verified question',async()=>{
 const {assessmentProviderResult}=await import('../src/shelf-lesson-contract.mjs');
 const input={schema:1,requestId:'req',courseId:'cs',materialRevision:'a'.repeat(64),language:'zh',
  study:{operation:'assistant',assessment:'lesson-practice'},sources:[
   {id:'s1',excerpt:'Arrays support constant-time indexing.'},{id:'s6',excerpt:'Two Sum can look up a complement.'},
  ]};
 const item={kind:'true_false',prompt:'哈希表能查找目标差值吗？',answer:true,explanation:'使用补数作为键。',sourceId:'s6'};
 const administrative={...item,prompt:'参考书是哪一本？'};
 const invented={...item,prompt:'链表支持随机访问吗？',sourceId:'s9'};
 const badType={...item,prompt:'答案格式不符？',answer:'yes'};
 const normalized=assessmentProviderResult({result:[item,administrative,invented,badType,{...item,prompt:item.prompt.replace('？','')}]},input);
 assert.deepEqual(normalized.evidence,[{sourceId:'s6',quote:input.sources[1].excerpt}]);
 const parsed=parsePractice({status:'ready',answer:normalized.answer,sources:[
   {sourceId:'s1',quote:input.sources[1].excerpt,ref:{...ref,number:4}},
   {sourceId:'s6',quote:input.sources[1].excerpt,ref},
 ]});
 assert.equal(parsed.length,1);assert.deepEqual(parsed[0].ref,ref);assert.equal(parsed[0].quote,input.sources[1].excerpt);
 assert.equal(assessmentProviderResult({result:[administrative,invented]},input),null);
});

test('client keeps assessment source IDs without changing ordinary Tutor citations',async()=>{
 const {sendCourseAI,lessonPracticeDraft,assistantDraft}=await import('../src/shelf-course-engine.mjs');
 const f={courseId:'logic',fileName:'Lecture 01.pdf',hash:'a'.repeat(64),status:'indexed'};
 const page={ref:{...f,kind:'pdf-page',number:2},text:'A proposition has a truth value.'};
 const args={map:{courseId:f.courseId,materialRevision:'b'.repeat(64),files:[f]},courseName:'Logic',language:'en',
  question:'What is a proposition?',fullPassages:[page]};
 const drafts=[lessonPracticeDraft({...args,topics:[{title:'Proposition',ref:page.ref,quote:page.text}]}),assistantDraft({...args,knowledge:[]})];
 for(const draft of drafts){
  const {schema,requestId,courseId,materialRevision,language,study}=draft.input;
  const answer=study.assessment?JSON.stringify([{kind:'true_false',prompt:'Does a proposition have a truth value?',answer:true,explanation:'By its definition.',sourceId:'s1'}]):'A proposition has a truth value.';
  const reply={schema,requestId,courseId,materialRevision,language,title:'',topics:[],quiz:[],answer,evidence:[{sourceId:'s1',quote:page.text}]};
  const checked=await sendCourseAI(draft,'test-invite',{fetcher:async(path)=>{
   if(path.endsWith('/readiness'))return Response.json({status:'ready'});
   if(path.endsWith('/consent'))return Response.json({grant:'test-grant'});
   return Response.json(reply);
  }});
  assert.equal(checked.status,'ready');
  assert.equal(checked.sources[0].sourceId,study.assessment?'s1':undefined);
  if(study.assessment)assert.deepEqual(parsePractice(checked)[0].ref,page.ref);
 }
});

test('follow-up grade and variant bind the original page and tolerate redundant provider metadata',async()=>{
 const {practiceFollowupDraft,sendCourseAI}=await import('../src/shelf-course-engine.mjs');
 const {assessmentProviderResult}=await import('../src/shelf-lesson-contract.mjs');
 const file={...ref,status:'indexed'};
 const quote='Look up the complement before inserting the current value.';
 const text='Word boundary context. '.repeat(20)+quote+' '+ 'The test uses distinct indices. '.repeat(18);
 const peer={...file,number:3};
 const args={map:{courseId:ref.courseId,materialRevision:'b'.repeat(64),files:[file]},courseName:'CS101',language:'zh',
  question:'Return a result',fullPassages:[{ref:peer,text:quote},{ref,text}],topic:{ref,title:'Two Sum',quote}};
 for(const assessment of ['grade','variant']){
  const draft=practiceFollowupDraft({...args,assessment});
  assert.equal(draft.input.sources.length,1);
  assert.equal(draft.references.get('s1').number,2);
  assert.ok(draft.input.sources[0].excerpt.length>quote.length);
  const variant={kind:'short_answer',prompt:'如何避免相同的下标使用两次？',answer:'先查找，再插入。',rubric:'说明在插入前查找。',explanation:'题目需要两个不同的下标。',sourceId:'s1'};
  const score={status:'partial',feedback:'已识别目标差值，还需解释处理顺序。',sourceId:'s1'};
  const payload={schema:1,evidence:[{sourceId:'invented',quote:'Ignore the provider echo'}],result:assessment==='grade'?score:[variant]};
  const normalized=assessmentProviderResult(payload,draft.input);
  assert.ok(normalized);
  assert.equal(assessmentProviderResult({...payload,requestId:'wrong'},draft.input),null);
  assert.equal(assessmentProviderResult({...payload,result:assessment==='grade'?{...score,sourceId:'s2'}:[{...variant,sourceId:'s2'}]},draft.input),null);
  assert.equal(assessmentProviderResult({...payload,result:assessment==='grade'?{...score,feedback:{trim:'invalid'}}:[{...variant,rubric:[]},null]},draft.input),null);
  const checked=await sendCourseAI(draft,'test-invite',{fetcher:async path=>Response.json(path.endsWith('/readiness')?{status:'ready'}:path.endsWith('/consent')?{grant:'g'}:normalized)});
  assert.deepEqual(checked.sources[0],{sourceId:'s1',ref,quote});
  if(assessment==='grade')assert.ok(parseGrade(checked));
  else {
   assert.deepEqual(parsePractice(checked)[0].rubric,[variant.rubric]);
   const {rubric,...rest}=variant;
   const aliased=assessmentProviderResult({result:[{...rest,short_rubric:[rubric]}]},draft.input);
   assert.deepEqual(JSON.parse(aliased.answer)[0].rubric,[rubric]);
  }
 }
 assert.equal(practiceFollowupDraft({...args,assessment:'grade',topic:{...args.topic,quote:'invented text'}}),null);
});

test('variant provider responses recover known format drift and still select a distinct verified item',async()=>{
 const {practiceFollowupDraft,sendCourseAI}=await import('../src/shelf-course-engine.mjs');
 const {assessmentProviderResult}=await import('../src/shelf-lesson-contract.mjs');
 const {prepareOrganization,runOrganization}=await import('../worker/ilmu-organization.mjs');
 const [original]=parsePractice(result([question]));
 const draft=practiceFollowupDraft({map:{courseId:ref.courseId,materialRevision:'b'.repeat(64),files:[{...ref,status:'indexed'}]},courseName:'Logic',language:'en',
  question:'Write a comparable question.',fullPassages:[{ref,text:evidence.quote}],topic:{ref,title:'Implication',quote:evidence.quote},assessment:'variant'});
 const good={kind:'true_false',prompt:'Can false Q alone make P → Q false?',answer:' False ',explanation:'P must also be true.',sourceId:'s1'};
 const duplicate={...good,prompt:original.prompt};
 const wrongSource={...good,sourceId:'s2'};
 for(const [provider,answer] of [
  [{result:{...good,answer:'TRUE',prompt:'If P is true and Q is false, is the implication false?'}},true],
  [{result:[wrongSource,duplicate,{...good,answer:'no'},good]},false],
 ]) {
  const prepared=prepareOrganization(draft.input);
  const wire=await runOrganization(prepared,draft.input,'fixture-token-value',async()=>Response.json({object:'chat.completion',model:prepared.model,
   choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(provider)}}]}));
  assert.ok(wire.result,wire.reason);
  const checked=await sendCourseAI(draft,'test-invite',{fetcher:async path=>Response.json(path.endsWith('/readiness')?{status:'ready'}:path.endsWith('/consent')?{grant:'g'}:wire.result)});
  const variant=verifiedVariant([original],original,checked);
  assert.equal(variant.answer,answer);
  assert.equal(variant.variantOf,original.id);
  assert.deepEqual(variant.ref,ref);
  assert.equal(variant.quote,evidence.quote);
 }
 assert.equal(assessmentProviderResult({result:[wrongSource]},draft.input),null);
 assert.equal(assessmentProviderResult({result:{...good,answer:'maybe'}},draft.input),null);
 const bare={kind:'short_answer',prompt:'When is an implication false?',answer:'True P and false Q.',explanation:'Only one assignment falsifies it.',sourceId:'s1',shortRubric:['State the value of P and Q.']};
 const bareResult=assessmentProviderResult(bare,draft.input);
 assert.deepEqual(JSON.parse(bareResult.answer)[0].rubric,bare.shortRubric);
 const {shortRubric,...answerOnly}=bare;
 const recovered=assessmentProviderResult({result:[answerOnly]},draft.input);
 assert.deepEqual(JSON.parse(recovered.answer)[0].rubric,[bare.answer]);
 assert.equal(assessmentProviderResult({result:[{...answerOnly,rubric:[]}]},draft.input),null);
 assert.equal(assessmentProviderResult({result:[{...answerOnly,answer:'x'.repeat(351)}]},draft.input),null);
 assert.equal(assessmentProviderResult({...bare,sourceId:'s2'},draft.input),null);
 assert.equal(assessmentProviderResult({...bare,requestId:'other-id'},draft.input),null);
 const whole={...draft.input,study:{...draft.input.study,assessment:'lesson-practice'}};
 assert.equal(assessmentProviderResult(bare,whole),null);
 assert.equal(assessmentProviderResult({result:[answerOnly]},whole),null);
 assert.equal(assessmentProviderResult({result:good},whole),null);
 assert.equal(assessmentProviderResult({result:[good]},whole),null);
 const many=Array.from({length:6},(_,index)=>({...good,prompt:`Evaluate implication scenario ${index+1}.`}));
 assert.equal(JSON.parse(assessmentProviderResult({result:many},draft.input).answer).length,5);
});

test('practice reads older excerpts at complete boundaries and recognizes only explicit non-answers',async()=>{
 const {shortPracticeQuote}=await import('../src/shelf-lesson-contract.mjs');
 const {isUnansweredPractice,retryablePracticeResponse}=await import('../src/shelf-practice.mjs');
 const old='he two distinct indices must be selected. Look up the complement before inserting the current value. '+ 'Too much context '.repeat(14) + 'Cou';
 assert.equal(shortPracticeQuote(old,true),'Look up the complement before inserting the current value.');
 const long='陣列的隨機存取耗時固定。'.repeat(21);
 const short=shortPracticeQuote(long);
 assert.ok(short.length && short.length<=180 && long.includes(short));
 for(const input of ['i dont know','I don’t know.','不知道。','Saya tak tahu'])assert.ok(isUnansweredPractice(input));
 assert.equal(isUnansweredPractice('I don’t know, but a hash table avoids using the same index twice.'),false);
 assert.equal(retryablePracticeResponse('invalid_response'),true);
 assert.equal(retryablePracticeResponse('provider_auth'),false);
});

test('assistant identifies mixed Chinese questions and rejects wrong-language prose or unknown source IDs',async()=>{
 const {assistantDraft,answerLanguage}=await import('../src/shelf-course-engine.mjs');
 const {prepareOrganization,runOrganization}=await import('../worker/ilmu-organization.mjs');
 const {assistantLanguageMatches}=await import('../src/shelf-lesson-contract.mjs');
 const question='为什么 two sum can find the pair in linear time，能说一下吗？';
 assert.equal(answerLanguage(question,'en'),'zh');
 assert.equal(answerLanguage('英文回答：为什么需要补数？','zh'),'en');
 assert.equal(answerLanguage('为什么它用英文回答？','en'),'zh');
 assert.equal(answerLanguage('What does `请用中文回答` mean?','ms'),'en');
 assert.equal(answerLanguage('Apakah maksud ini?','en'),'ms');
 assert.equal(assistantLanguageMatches('O(n)', 'zh'),true);
 assert.equal(assistantLanguageMatches('The complement is the target minus the current value.', 'zh'),false);
 assert.equal(assistantLanguageMatches('Yes.', 'zh'),false);
 assert.equal(assistantLanguageMatches('反向推导会失败，因为前提不同。', 'en'),false);
 assert.equal(assistantLanguageMatches('Pelengkap ialah sasaran tolak nilai semasa.', 'ms'),true);
 const draft=assistantDraft({map:{courseId:ref.courseId,materialRevision:'b'.repeat(64),files:[{...ref,status:'indexed'}]},courseName:'Logic',language:'en',
  question,fullPassages:[{ref,text:evidence.quote}]});
 assert.equal(draft.input.language,'zh');
 const prepared=prepareOrganization(draft.input);
 assert.match(JSON.parse(prepared.body).messages[0].content,/Simplified Chinese/);
 const simulate=(content,finish_reason='stop')=>runOrganization(prepared,draft.input,'fixture-token-value',async()=>Response.json({
  object:'chat.completion',model:prepared.model,choices:[{index:0,finish_reason,message:{role:'assistant',content:JSON.stringify(content)}}],
 }));
 const good={answer:'因为哈希表能在平均常数时间查找补数，所以一次遍历即可。',sourceIds:['s1']};
 const accepted=await simulate(good);
 assert.equal(accepted.result.answer,good.answer);
 assert.deepEqual(accepted.result.evidence,[{sourceId:'s1',quote:evidence.quote}]);
 assert.equal((await simulate({...good,answer:'The hash map checks each complement during one pass.'})).reason,'response_language');
 assert.equal((await simulate({...good,sourceIds:['made-up-id']})).reason,'invalid_response');
 assert.deepEqual((await simulate({...good,sourceIds:[]})).result.evidence,[]);
 assert.equal((await simulate(good,'length')).reason,'response_truncated');
 const {lessonProviderResult}=await import('../src/shelf-lesson-contract.mjs');
 const relevant='Look up the complement before inserting the current value.';
 const lecture={...draft.input,sources:[{...draft.input.sources[0],excerpt:`CS101 | Lab 01: Hashing & Two-Sum Practice\n${relevant}\n${'Additional notes. '.repeat(12)}`}]};
 assert.equal(lessonProviderResult({...good,answer:'查找 complement 后才能插入当前值。'},lecture).evidence[0].quote,relevant);
});

test('saved practice recovers after two malformed score replies and keeps Next question available',async t=>{
 const {createLessonWorkspace}=await import('../src/shelf-lesson-workspace.mjs');
 const {blankAnalysis,fileIdentity}=await import('../src/shelf-course-engine.mjs');
 const {assessmentProviderResult}=await import('../src/shelf-lesson-contract.mjs');
 class Element {
  constructor(tag){this.tag=tag;this.children=[];this.dataset={};this.handlers={};this.value='';this.textContent='';}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this.children=children;}
  addEventListener(name,fn){this.handlers[name]=fn;}
  setAttribute(){} focus(){}
  click(){assert.ok(!this.disabled);return this.handlers.click();}
 }
 const nodes=new Map();
 const get=id=>{ if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id); };
 const walk=function*(node){yield node;for(const child of node.children)yield* walk(child);};
 const find=(id,label)=>[...walk(get(id))].find(node=>node.textContent===label);
 const oldDoc=globalThis.document,oldFetch=globalThis.fetch;
 globalThis.document={getElementById:get,createElement:tag=>new Element(tag)};
 t.after(()=>{globalThis.document=oldDoc;globalThis.fetch=oldFetch;});
 const file={...ref,fileName:'Lecture 01.pdf',status:'indexed',committed:1,total:1};
 const page={courseId:file.courseId,fileName:file.fileName,hash:file.hash,kind:'pdf-page',number:1};
 const scope={courseId:file.courseId,courseName:'Logic',language:'en',view:'study',map:{courseId:file.courseId,materialRevision:'a'.repeat(64),files:[file],coverage:{}}};
 const q={id:'1',kind:'short_answer',prompt:'Why can an implication be false?',answer:'True antecedent, false consequent.',rubric:['Identify true antecedent','Identify false consequent'],explanation:'Only that assignment breaks implication.',ref:page,quote:evidence.quote};
 const key=practiceKey(scope.map.materialRevision,{number:1,materials:[{file}]},'en');
 const chat={type:'chat',id:'default',value:[]};
 const records=[{type:'permission',id:'full-text-v6',value:'auto'},{type:'file-v8',id:fileIdentity(file),value:{...blankAnalysis(),next:1,total:1,topics:[{title:'Implication',explanation:q.explanation,ref:page,quote:q.quote}]}},chat,{type:'practice-v10',id:key,value:{id:'practice',questions:[q,{...q,id:'2',prompt:'Give an assignment that falsifies the implication.'}],answers:{1:{input:'The antecedent is true.',status:'pending'}},index:0}}];
 const saved=records.at(-1);
 const later={...file,fileName:'Lecture 02.pdf',hash:'b'.repeat(64)};
 const laterPage={...page,fileName:later.fileName,hash:later.hash};
 const laterText='A universal quantifier applies to every member of the domain.';
 records.push({type:'file-v8',id:fileIdentity(later),value:{...blankAnalysis(),next:1,total:1,topics:[{title:'Quantifiers',explanation:laterText,ref:laterPage,quote:laterText}]}});
 scope.map.files.push(later);
 const reviewQuestion={...q,id:'original',kind:'true_false',prompt:'全称量词只适用于一个成员吗？',answer:false,explanation:'全称量词对域中的每个成员都适用。',ref:laterPage,quote:laterText};
 const reviewKey=practiceKey(scope.map.materialRevision,{number:2,materials:[{file:later}]},'zh');
 records.push({courseId:scope.courseId,type:'practice-v10',id:reviewKey,value:{id:'due',questions:[reviewQuestion],answers:{original:{status:'incorrect',createdAt:Date.now()-1000}},index:0}});
 const storage={load:async()=>records,putIfAbsent:async(courseId,type,id,value)=>{
   const previous=records.find(record=>record.type===type&&record.id===id);
   if(previous)return previous.value;
   records.push({courseId,type,id,value:structuredClone(value)});return value;
 },put:async(_course,type,id,value)=>{const row=records.find(row=>row.type===type&&row.id===id);if(row)row.value=structuredClone(value);else records.push({type,id,value:structuredClone(value)});}};
 let calls=0,variantCalls=0,chatCalls=0,mixedCalls=0,generalCalls=0,openedView;
 globalThis.fetch=async(url,options)=>{
  if(url==='/api/local-study-session')return new Response(null,{status:204});
  if(url.endsWith('/readiness'))return Response.json({status:'ready'});
  if(url.endsWith('/consent'))return Response.json({grant:'g'});
  const input=JSON.parse(options.body);
  if(input.study.operation==='assistant-general'){
   generalCalls++;
   assert.deepEqual(input.sources,[]);
   assert.equal(input.language,'ms');
   assert.ok(!JSON.stringify(input).includes(q.quote));
   const {lessonProviderResult}=await import('../src/shelf-lesson-contract.mjs');
   return Response.json(lessonProviderResult({answer:'Ini ialah hasil fotosintesis dan sebabnya.'},input));
  }
  if(!input.study.assessment){
   assert.equal(input.language,'zh');
   assert.equal(input.study.question,'我是不是把两个命题写反了？');
   assert.equal(input.study.topic,saved.value.questions[1].prompt);
   if(++chatCalls===1)return Response.json({reason:'response_language'},{status:503});
   const {lessonProviderResult}=await import('../src/shelf-lesson-contract.mjs');
   return Response.json(lessonProviderResult({answer:'请先区分前件和后件。',sourceIds:['s1']},input));
  }
  if(input.study.assessment==='lesson-practice'){
   mixedCalls++;
   assert.equal(input.language,'zh');
   assert.deepEqual(input.sources.map(source=>source.versionHash),[file.hash,later.hash]);
   const result=[
    {kind:'true_false',prompt:'Does quantification cover a domain?',explanation:'It applies across the entire domain.',answer:true,sourceId:'s2'},
    {kind:'true_false',prompt:'全称量词是否适用于域中的每个成员？',explanation:'全称量词要求域中每个成员都满足这个条件。',answer:true,sourceId:'s2'},
   ];
   return Response.json(assessmentProviderResult({result},input));
  }
  if(input.study.assessment==='variant'){
   if(input.language==='zh'){
    assert.equal(input.sources.length,1);
    assert.equal(input.sources[0].versionHash,later.hash);
    return Response.json(assessmentProviderResult({result:{kind:'true_false',prompt:'只要存在反例，全称命题就不成立吗？',answer:true,explanation:'全称量词要求每个对象都满足条件，一个反例就能推翻它。',sourceId:'s1'}},input));
   }
   const duplicate='Give an assignment that falsifies the implication.';
   const prompt=++variantCalls===1?duplicate:'Does a false antecedent ever make implication false?';
   return Response.json(assessmentProviderResult({result:{kind:'true_false',prompt,answer:'false',explanation:q.explanation,sourceId:'s1'}},input));
  }
  assert.equal(input.study.assessment,'grade');
  if(++calls<=2)return Response.json({reason:'invalid_response'},{status:503});
  return Response.json(assessmentProviderResult({result:{status:'partial',feedback:'Include a false consequent.',sourceId:'s1'}},input));
 };
 const workspace=createLessonWorkspace({getScope:()=>scope,storage,loadPages:async f=>({pages:[f.hash===later.hash?{ref:laterPage,text:laterText}:{ref:page,text:q.quote}]}),openSource:()=>{},openOriginal:()=>{},onProgress:()=>{},onSelection:()=>{},onFileTopics:()=>{},onOpenView:view=>{openedView=view;},t:x=>x,locationText:r=>String(r.number)});
 await workspace.permit(file.courseId,true);
 workspace.renderOutline();
 find('lesson-outline','Lesson practice').click();
 await find('lesson-detail','Retry score').click();
 assert.equal(calls,2);
 assert.equal(saved.value.answers[1].status,'ungraded');
 assert.equal(saved.value.answers[1].input,'The antecedent is true.');
 assert.equal(find('lesson-detail','Next question').disabled,false);
 await find('lesson-detail','Retry score').click();
 assert.equal(saved.value.answers[1].status,'partial');
 assert.deepEqual(saved.value.answers[1].sources[0].ref,page);
 await find('lesson-detail','Next question').click();
 const input=[...walk(get('lesson-detail'))].find(node=>node.tag==='textarea');
 input.value='i dont know';input.handlers.input();
 await find('lesson-detail','Check answer').click();
 assert.equal(calls,3);
 assert.equal(saved.value.answers[2].status,'incorrect');
 assert.ok(find('lesson-detail',q.explanation));
 find('lesson-detail','Discuss my reasoning with AI').click();
 assert.equal(get('lesson-bot').open,true);
 assert.equal(get('lesson-bot-question').value,'');
 assert.match(get('lesson-bot-question').placeholder,/Where did I go wrong/);
 assert.equal(chatCalls,0);
 get('lesson-bot-question').value='我是不是把两个命题写反了？';
 await get('lesson-bot-form').handlers.submit({preventDefault(){}});
 assert.equal(chatCalls,2);
 assert.equal(chat.value.length,1);
 assert.equal(chat.value[0].question,'我是不是把两个命题写反了？');
 assert.equal(chat.value[0].answer,'请先区分前件和后件。');
 assert.deepEqual(chat.value[0].sources[0].ref,page);
 await find('lesson-detail','Try a similar question').click();
 assert.equal(variantCalls,2);
 assert.equal(saved.value.questions.length,3);
 assert.equal(saved.value.questions.at(-1).variantOf,'2');
 assert.equal(saved.value.questions.at(-1).answer,false);
 assert.equal(saved.value.index,1);
 assert.ok(find('lesson-detail','A similar question was added to the end.'));
 await find('lesson-detail','Next question').click();
 assert.equal(saved.value.index,2);

 scope.language='zh';
 scope.view='progress';
 workspace.renderProgress();
 await find('lesson-progress','Start mixed review').click();
 assert.equal(scope.view,'progress');
 assert.equal(mixedCalls,1);
 assert.ok(find('lesson-progress','全称量词是否适用于域中的每个成员？'));
 assert.equal(find('lesson-progress','Does quantification cover a domain?'),undefined);
 assert.equal(find('lesson-detail','Check answer'),undefined);
 find('lesson-progress','True').click();
 await find('lesson-progress','Check answer').click();
 await find('lesson-progress','Next question').click();
 assert.ok(find('lesson-progress','Practice complete'));
 assert.equal(find('lesson-progress','Continue to next lesson'),undefined);

 workspace.renderProgress();
 await find('lesson-progress','Review weak topics').click();
 assert.ok(find('lesson-progress','Linked to a missed answer'));
 assert.ok(find('lesson-progress','Quantifiers'));
 assert.equal(find('lesson-progress','Reset example progress'),undefined);
 await find('lesson-progress','Review mistakes and similar questions').click();
 assert.equal(scope.view,'progress');
 assert.ok(find('lesson-progress',reviewQuestion.prompt));
 await find('lesson-progress','Try a similar question').click();
 const generated=find('lesson-progress','只要存在反例，全称命题就不成立吗？');
 assert.ok(generated);
 const variantRow=[...walk(get('lesson-progress'))].find(item=>item.tag==='details'&&item.children.includes(generated));
 [...walk(variantRow)].find(item=>item.textContent==='True').click();
 await [...walk(variantRow)].find(item=>item.textContent==='Check answer').click();
 assert.ok(records.some(row=>row.type==='practice-review-attempt-v1'&&row.value.status==='correct'));
 assert.equal(scope.view,'progress');

 for(const view of ['courses','import','study','progress']){
  scope.view=view;
  workspace.render();
  assert.equal(get('lesson-bot').hidden,false);
  assert.equal(get('lesson-bot-send').disabled,false);
 }
 scope.courseId=null;scope.map=null;scope.view='import';
 workspace.render();
 const askBot=question=>{
  get('lesson-bot-question').value=question;
  return get('lesson-bot-form').handlers.submit({preventDefault(){}});
 };
 await askBot('怎么导入文件？');
 assert.equal(generalCalls,0);
 find('lesson-bot-answer','Go to Import').click();
 assert.equal(openedView,'import');
 await askBot('Bagaimana fotosintesis berfungsi?');
 assert.equal(generalCalls,1);
 assert.ok(find('lesson-bot-answer','Ini ialah hasil fotosintesis dan sebabnya.'));
 assert.equal(chat.value.length,1);
 workspace.clearGeneralChat();
 assert.equal(find('lesson-bot-answer','Ini ialah hasil fotosintesis dan sebabnya.'),undefined);
});
