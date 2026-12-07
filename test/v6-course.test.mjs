import assert from 'node:assert/strict';
import {test} from 'node:test';
import {allChunks,analysisDraft,assistantDraft,answerLanguage,blankAnalysis,mergeAnalysis,groupLessons,sendCourseAI} from '../src/shelf-course-engine.mjs';
import {prepareOrganization} from '../src/shelf-organization-wire.mjs';
import {runOrganization} from '../worker/ilmu-organization.mjs';
const file={courseId:'formal',fileName:'Lecture 01.pdf',hash:'a'.repeat(64),status:'indexed'};
const revision='b'.repeat(64),ref={...file,kind:'pdf-page',number:1};
test('all extractable characters are dispatched in bounded batches, with Unicode preserved',()=>{
 const text='甲😀A'.repeat(4000),chunks=allChunks([{ref,text}],file);assert.equal(chunks.map(x=>x.text).join(''),text);assert.ok(chunks.every(x=>x.text.length<=1500&&x.text.isWellFormed()));
 let cursor=0,seen=[];while(cursor<chunks.length){const d=analysisDraft(file,revision,'zh',chunks,cursor);assert.ok(d);assert.equal(prepareOrganization(d.input).model,'ilmu-glm-5.3');seen.push(...d.input.sources.map(s=>s.excerpt));cursor=d.next;}assert.equal(seen.join(''),text);
});
test('assistant can find evidence outside the representative passages, across course files',()=>{
 const other={...file,fileName:'Lab 02.pdf',hash:'c'.repeat(64)},otherRef={...other,kind:'pdf-page',number:19};
 const map={courseId:file.courseId,materialRevision:revision,files:[file,other],studyPath:[]};
 const draft=assistantDraft({map,courseName:'Formal Reasoning',language:'zh',question:'What is currying?',fullPassages:[{ref,text:'Other unrelated lecture notes.'},{ref:otherRef,text:'Currying transforms functions into nested functions.'}],knowledge:[]});
 assert.equal(draft.input.language,'en');assert.equal(prepareOrganization(draft.input).model,'ilmu-glm-5.3-flash');assert.equal(draft.references.get('s1').number,19);
 assert.equal(answerLanguage('curry是什么意思？','en'),'zh');assert.equal(answerLanguage('What is curry?','zh'),'en');assert.equal(answerLanguage('Please explain this idea 用中文回答','en'),'zh');assert.equal(answerLanguage('Apakah maksud ini?','zh'),'ms');
});
test('persistable progress resumes at next chunk and pairs matching lecture and lab',()=>{
 const chunks=allChunks([{ref,text:'x'.repeat(10000)}],file);const draft=analysisDraft(file,revision,'en',chunks,0,4);const result={status:'ready',title:'Logic',topics:[{title:'Inference',explanation:'Use premises.',ref}],quiz:[],classification:null};const saved=mergeAnalysis(blankAnalysis(),result,draft);assert.equal(saved.next,draft.next);assert.equal(analysisDraft(file,revision,'en',chunks,saved.next).next,chunks.length);const groups=groupLessons([file,{...file,fileName:'Lab 01.pdf'}],()=>saved);assert.equal(groups.length,1);assert.deepEqual(groups[0].materials.map(m=>m.kind),['lecture','lab']);
});
test('strong model adapter validates actual model identity and exact source quotation',async()=>{
 const draft=analysisDraft(file,revision,'en',allChunks([{ref,text:'Logic is reasoning.'}],file));const input=draft.input,prepared=prepareOrganization(input);
 const value={schema:input.schema,requestId:input.requestId,courseId:input.courseId,materialRevision:input.materialRevision,language:input.language,title:'Logic',topics:[{title:'Reasoning',explanation:'Logic is reasoning.',evidence:{sourceId:'s1',quote:'Logic is reasoning.'}}],quiz:[],answer:'',evidence:[]};
 const transport=async()=>Response.json({object:'chat.completion',model:prepared.model,choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(value)}}],usage:{prompt_tokens:20,completion_tokens:20,total_tokens:40}});
 const accepted=await runOrganization(prepared,input,'synthetic-key',transport);assert.equal(accepted.result.title,'Logic');value.topics[0].evidence.quote='invented';assert.equal((await runOrganization(prepared,input,'synthetic-key',transport)).reason,'invalid_response');
});
