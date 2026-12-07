import assert from 'node:assert/strict';
import { test } from 'node:test';
import {allChunks,analysisDraft,analysisRetryPlan,assistantDraft,blankAnalysis,mergeAnalysis,mainTopics} from '../src/shelf-course-engine.mjs';
import {prepareOrganization,FLASH_MODEL,ANALYSIS_MODEL,COURSE_AI_BODY_BYTES} from '../src/shelf-organization-wire.mjs';
import {parseOrganizationRequest} from '../src/shelf-organization-contract.mjs';
import {compactAnalysisResult,parseLessonResult} from '../src/shelf-lesson-contract.mjs';
import {runOrganization} from '../worker/ilmu-organization.mjs';
const file={courseId:'formal',fileName:'Lecture 01.pdf',hash:'a'.repeat(64),status:'indexed'};
const revision='b'.repeat(64), page=(number,text,f=file)=>({ref:{...f,kind:'pdf-page',number},text});
const input=()=>analysisDraft(file,revision,'en',allChunks([page(1,'A proposition is true or false.'),page(2,'Conjunction requires both propositions.')],file)).input;
test('22 illustrative 20-page materials need 22 initial requests instead of 110, and every source is retained',()=>{
 let old=0,now=0;
 for(let n=0;n<22;n++){
  const f={...file,fileName:`Lecture ${n+1}.pdf`};const pages=Array.from({length:20},(_,i)=>page(i+1,`Page ${i+1}: `+'logic content '.repeat(38),f));const chunks=allChunks(pages,f);old+=Math.ceil(chunks.length/4);
  const draft=analysisDraft(f,revision,'en',chunks);assert.equal(draft.next,chunks.length);assert.equal(draft.input.sources.length,20);assert.equal(draft.references.get('s20').number,20);assert.deepEqual(draft.input.sources.map(s=>s.excerpt),chunks.map(c=>c.text));now++;
 }
 assert.equal(old,110);assert.equal(now,22);
});
test('large Unicode inputs fit bounded requests, resume old cursor, preserve entire content and never send completed work',()=>{
 const chunks=allChunks(Array.from({length:80},(_,i)=>page(i+1,'甲😀A'.repeat(1000))),file);let cursor=4,seen=[];
 while(cursor<chunks.length){const draft=analysisDraft(file,revision,'zh',chunks,cursor);assert.ok(draft);assert.ok(draft.input.sources.length<=64);assert.ok(new TextEncoder().encode(JSON.stringify(draft.input)).length<=COURSE_AI_BODY_BYTES);assert.ok(prepareOrganization(draft.input));seen.push(...draft.input.sources.map(s=>s.excerpt));cursor=draft.next;}
 assert.deepEqual(seen,chunks.slice(4).map(c=>c.text));assert.equal(analysisDraft(file,revision,'zh',chunks,cursor),null);
});
test('large analysis is scoped, assistant cannot expand its source limit',()=>{
 const draft=analysisDraft(file,revision,'en',allChunks(Array.from({length:20},(_,i)=>page(i+1,`Text ${i}`)),file));
 assert.ok(parseOrganizationRequest(draft.input));assert.equal(parseOrganizationRequest({...draft.input,study:{operation:'assistant',material:'Course',topic:'',question:'Explain'}}),null);
 assert.equal(prepareOrganization(draft.input).model,ANALYSIS_MODEL);assert.equal(prepareOrganization(draft.input,{analysisModel:FLASH_MODEL}).model,FLASH_MODEL);
 const prompt=JSON.parse(prepareOrganization(draft.input).body).messages[0].content;assert.match(prompt,/No quizzes/);assert.match(prompt,/bibliographies/);
});
test('compact output binds trusted request, repairs only unique exact quotes and labels omitted notes',()=>{
 const request=input(); const good={title:'Logic',topics:[{title:'Propositions',explanation:'True or false.',evidence:{sourceId:'s2',quote:'A proposition is true or false.'}},{title:'Invented',explanation:'Bad note.',evidence:{sourceId:'s2',quote:'not present'}}]};
 const result=compactAnalysisResult(good,request);assert.equal(result.requestId,request.requestId);assert.equal(result.topics[0].evidence.sourceId,'s1');assert.equal(result.omittedTopics,1);assert.deepEqual(result.quiz,[]);assert.ok(parseLessonResult(result,request));assert.equal(compactAnalysisResult({...good,topics:[good.topics[1]]},request),null);assert.equal(compactAnalysisResult({...good,requestId:'fake'},request),null);
 const empty=compactAnalysisResult({title:'References',topics:[]},request);assert.ok(empty);assert.equal(empty.topics.length,0);
});
test('compact fenced JSON through provider adapter, no incorrect citations and explicit truncation',async()=>{
 const request=input(),prepared=prepareOrganization(request);const value={title:'Logic',topics:[{title:'Truth values',explanation:'True or false.',evidence:{sourceId:'s1',quote:'A proposition is true or false.'}}]};
 const transport=(finish='stop',model=prepared.model)=>async()=>Response.json({object:'chat.completion',model,choices:[{index:0,finish_reason:finish,message:{role:'assistant',content:'```json\n'+JSON.stringify(value)+'\n```'}}]});
 assert.equal((await runOrganization(prepared,request,'test-key',transport())).result.topics.length,1);assert.equal((await runOrganization(prepared,request,'test-key',transport('length'))).reason,'response_truncated');assert.equal((await runOrganization(prepared,request,'test-key',transport('stop','wrong'))).reason,'invalid_response');
});
test('retry policy is finite at caller, shrinks on bad output, does not retry auth or budget',()=>{
 assert.deepEqual(analysisRetryPlan('timeout',64),{maxSources:32,delay:1000});assert.deepEqual(analysisRetryPlan('provider_rate_limit',12),{maxSources:12,delay:8000});assert.equal(analysisRetryPlan('provider_auth',10),null);assert.equal(analysisRetryPlan('emergency_budget',10),null);assert.equal(analysisRetryPlan('provider_bad_request',10),null);
});
test('current material context excludes other material; current page wins for a contextual question; course scope restores other material',()=>{
 const other={...file,fileName:'Lab 02.pdf',hash:'c'.repeat(64)},map={courseId:file.courseId,materialRevision:revision,files:[file,other],studyPath:[]};
 const fullPassages=[page(1,'General text.'),page(7,'This is an example of implication.'),page(3,'Currying transforms a function.',other)];const common={map,courseName:'Formal Reasoning',language:'en',fullPassages,question:'Explain this',file};
 const current=assistantDraft({...common,scopeFile:true,page:7});assert.equal(current.references.get('s1').number,7);assert.ok([...current.references.values()].every(r=>r.fileName===file.fileName));
 const all=assistantDraft({...common,question:'What is currying?',scopeFile:false});assert.equal(all.references.get('s1').fileName,other.fileName);assert.equal(prepareOrganization(current.input).model,FLASH_MODEL);
});
test('progress preserves old notes and records omitted unverified topics, visible duplicate titles collapse without deleting stored records',()=>{
 const draft=analysisDraft(file,revision,'en',allChunks([page(1,'Logic.')],file));const topic={title:'Logic',explanation:'Reasoning.',ref:page(1,'Logic.').ref};const old={...blankAnalysis(),topics:[topic]};const result={status:'ready',title:'Lecture',topics:[{...topic,ref:page(2,'Logic.').ref}],quiz:[],omittedTopics:1,classification:null};const saved=mergeAnalysis(old,result,draft);assert.equal(saved.omittedTopics,1);assert.equal(saved.topics.length,2);assert.equal(mainTopics(saved.topics).length,1);
});
