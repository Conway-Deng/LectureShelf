import assert from 'node:assert/strict';
import {test} from 'node:test';
import {analysisDraft,allChunks,blankAnalysis,mergeAnalysis,topicText,topicIdentity,orderedAnalysisFiles,ANALYSIS_SCHEMA,ANALYSIS_RECORD,sendCourseAI} from '../src/shelf-course-engine.mjs';
import {compactAnalysisResult,parseLessonResult,parseLessonIntent} from '../src/shelf-lesson-contract.mjs';
import {prepareOrganization,FLASH_MODEL} from '../src/shelf-organization-wire.mjs';
import {runOrganization} from '../worker/ilmu-organization.mjs';
const file={courseId:'logic',fileName:'Lecture 01.pdf',hash:'a'.repeat(64),status:'indexed'};
const ref={...file,kind:'pdf-page',number:1};
const text='A proposition is either true or false.';
const translations={en:{title:'Propositions',explanation:'A proposition is true or false.'},zh:{title:'命题',explanation:'命题具有真或假的真值。'},ms:{title:'Proposisi',explanation:'Proposisi mempunyai nilai benar atau salah.'}};
const draft=()=>analysisDraft(file,'b'.repeat(64),'en',allChunks([{ref,text}],file),0,64,true);
const response={title:'Logic',topics:[{translations,evidence:{sourceId:'s1',quote:text}}]};
test('single analysis request requires all three localized notes and retains exact citation',async()=>{
 const d=draft(), input=d.input;assert.equal(input.study.localized,true);assert.equal(input.sources.length,1);
 const prepared=prepareOrganization(input,{analysisModel:FLASH_MODEL});assert.equal(prepared.model,FLASH_MODEL);assert.match(JSON.parse(prepared.body).messages[0].content,/English, Simplified Chinese and Bahasa Melayu/);
 const r=compactAnalysisResult(response,input);assert.deepEqual(r.topics[0].translations,translations);assert.ok(parseLessonResult(r,input));assert.equal(r.topics[0].title,'Propositions');
 assert.equal(compactAnalysisResult({...response,topics:[{translations:{en:translations.en,zh:translations.zh},evidence:response.topics[0].evidence}]},input),null);
 assert.equal(compactAnalysisResult({...response,topics:[{translations,evidence:{sourceId:'s1',quote:'invented'}}]},input),null);
 assert.equal(parseLessonIntent({...input.study,operation:'assistant',question:'why'}),null);
 const transport=async()=>Response.json({object:'chat.completion',model:FLASH_MODEL,choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(response)}}]});
 const result=await runOrganization(prepared,input,'test-key',transport);assert.deepEqual(result.result.topics[0].translations,translations);
 const mapped={...result.result.topics[0],ref};delete mapped.evidence;
 const saved=mergeAnalysis(blankAnalysis(),{status:'ready',title:'Logic',topics:[mapped],quiz:[],classification:null},d);
 assert.equal(saved.schema,ANALYSIS_SCHEMA);assert.equal(ANALYSIS_RECORD,'file-v8');assert.equal(saved.next,saved.total);assert.equal(topicText(saved.topics[0],'zh').title,'命题');assert.equal(topicText(saved.topics[0],'ms').title,'Proposisi');assert.equal(topicIdentity(saved.topics[0]),topicIdentity(mapped));
});
test('lesson queue uses teacher numbering, lecture precedes lab and unclassified material is last',()=>{
 const files=['Lab 11.pdf','Lab 01.pdf','Lecture 02.pdf','References.pdf','Lecture 11.pdf','Lecture 01.pdf','Lab 02.pdf'].map(fileName=>({...file,fileName}));
 assert.deepEqual(orderedAnalysisFiles(files,()=>blankAnalysis()).map(x=>x.fileName),['Lecture 01.pdf','Lab 01.pdf','Lecture 02.pdf','Lab 02.pdf','Lecture 11.pdf','Lab 11.pdf','References.pdf']);
});
