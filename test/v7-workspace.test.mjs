import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLessonWorkspace} from '../src/shelf-lesson-workspace.mjs';
class Element {
 constructor(){this.children=[];this.dataset={};this.handlers={};this.value='';this.textContent='';this.hidden=false;this.open=false;}
 append(...children){this.children.push(...children)}
 replaceChildren(...children){this.children=children}
 addEventListener(name,fn){this.handlers[name]=fn}
 setAttribute(){} focus(){} click(){return this.handlers.click?.()}
}
const until=async check=>{for(let i=0;i<120;i++){if(check())return;await new Promise(r=>setTimeout(r,25));}throw Error('UI did not reach expected state');};
test('automatic material analysis, completion notice, incremental append, original reader and one course conversation across scopes',async t=>{
 const nodes=new Map(),get=id=>{if(!nodes.has(id))nodes.set(id,new Element());return nodes.get(id);};
 const oldDoc=globalThis.document,oldFetch=globalThis.fetch;globalThis.document={getElementById:get,createElement:()=>new Element()};t.after(()=>{globalThis.document=oldDoc;globalThis.fetch=oldFetch;});
 const records=new Map(),id='course',file={courseId:id,fileName:'Lecture 01.pdf',hash:'a'.repeat(64),status:'indexed'},other={...file,fileName:'Lab 01.pdf',hash:'b'.repeat(64)};
 const scope={courseId:id,courseName:'Formal Reasoning',language:'en',view:'study',map:{courseId:id,materialRevision:'c'.repeat(64),files:[file],coverage:{},studyPath:[]},reader:null};
 const storage={load:async c=>[...records.values()].filter(r=>r.courseId===c),put:async(c,type,key,value)=>{records.set(JSON.stringify([c,type,key]),{courseId:c,type,id:key,value:structuredClone(value)});},remove:async(c,type,key)=>records.delete(JSON.stringify([c,type,key]))};
 // V7 single-language records stay archived but are not used as V8 coverage.
 await storage.put(id,'file',JSON.stringify([file.fileName,file.hash]),{schema:6,topics:[{title:'Old note'}],done:[],next:2,total:2});
 const seen=[];globalThis.fetch=async(url,options)=>{
  if(url==='/api/local-study-session')return new Response(null,{status:204});
  if(url.endsWith('/readiness'))return Response.json({status:'ready'});
  if(url.endsWith('/consent'))return Response.json({grant:'test-grant'});
  const input=JSON.parse(options.body);seen.push(input);const {schema,requestId,courseId,materialRevision,language}=input;const evidence={sourceId:input.sources[0].id,quote:input.sources[0].excerpt};const asking=input.study.operation==='assistant';
  return Response.json({schema,requestId,courseId,materialRevision,language,title:asking?'':'Logic',topics:asking?[]:[{title:'Propositions',explanation:'A concise concept.',translations:{en:{title:'Propositions',explanation:'A concise concept.'},zh:{title:'命题',explanation:'一个简明概念。'},ms:{title:'Proposisi',explanation:'Konsep ringkas.'}},evidence}],quiz:[],answer:asking?'Here is an explanation.':'',evidence:asking?[evidence]:[]});
 };
 let workspace;workspace=createLessonWorkspace({getScope:()=>scope,storage,loadPages:async f=>({record:{status:'complete',pageCount:2},pages:[{ref:{...f,kind:'pdf-page',number:1},text:'First concept.'},{ref:{...f,kind:'pdf-page',number:2},text:'Second concept.'}]}),openSource:()=>{},openOriginal:f=>{scope.reader={fileName:f.fileName};scope.readerPage=2;scope.readerKind='pdf-page';workspace.reader(f);},onProgress:()=>{},onSelection:()=>{},onFileTopics:()=>{},onKnowledge:()=>{scope.reader=null;},t:x=>x,locationText:r=>'Page '+r.number});
 await workspace.permit(id,true);await until(()=>get('lesson-course-notice').textContent.includes('Course analysis complete'));
 assert.equal(seen.filter(x=>x.study.operation==='analyze').length,1);assert.equal(seen[0].sources.length,2);
 assert.equal(seen[0].study.localized,true);assert.ok((await storage.load(id)).some(x=>x.type==='file'&&x.value.schema===6));assert.ok((await storage.load(id)).some(x=>x.type==='file-v8'&&x.value.schema===8));
 const resume=get('lesson-detail').children[0].children.at(-1);assert.equal(resume.textContent,'Continue learning');resume.click();await until(()=>Boolean(get('lesson-topics').children[0]));assert.equal(get('lesson-topics').children[0].children[1].hidden,false);assert.equal(seen.length,1);
 const material=workspace.conceptsFor(file), count=material.children[0], list=material.children[1];assert.equal(list.hidden,true);assert.equal(list.children.length,0);count.click();assert.equal(list.hidden,false);const card=list.children[0];card.children[0].click();assert.equal(card.children[1].hidden,false);const languageBar=card.children[1].children[0];languageBar.children[1].click();assert.equal(card.children[0].textContent,'命题');assert.equal(card.children[1].children[1].children[0].textContent,'一个简明概念。');assert.equal(seen.length,1);const reopened=workspace.conceptsFor(file);assert.equal(reopened.children[1].hidden,false);assert.equal(reopened.children[1].children[0].children[1].hidden,false);assert.equal(reopened.children[1].children[0].children[0].textContent,'命题');
 scope.map={...scope.map,materialRevision:'d'.repeat(64),files:[file,other]};workspace.schedule();await until(()=>seen.filter(x=>x.study.operation==='analyze').length===2&&get('lesson-course-notice').textContent.includes('Course analysis complete'));
 assert.equal(seen[1].sources[0].versionHash,other.hash);workspace.select(file,false);get('lesson-original').click();assert.match(get('lesson-bot-context').textContent,/Lecture 01.pdf · Page 2/);get('lesson-ask-material').click();assert.equal(get('lesson-bot').open,true);
 get('lesson-bot-question').value='Explain this';await get('lesson-bot-form').handlers.submit({preventDefault(){}});assert.equal(seen[2].study.operation,'assistant');assert.ok(seen[2].sources.every(s=>s.versionHash===file.hash));
 get('lesson-bot-scope').click();get('lesson-bot-question').value='Compare the entire course';await get('lesson-bot-form').handlers.submit({preventDefault(){}});assert.ok(seen[3].study.history.length);assert.ok(seen[3].sources.some(s=>s.versionHash===other.hash));assert.equal((await storage.load(id)).find(x=>x.type==='chat').value.length,2);
 const detailed=workspace.conceptsFor(file).children[1].children[0];const controls=detailed.children[1].children[2];controls.children[1].click();await until(()=>seen.length===5);await until(()=>!get('lesson-bot-question').disabled);assert.equal(seen[4].study.operation,'assistant');assert.equal(seen[4].language,'zh');assert.match(seen[4].study.question,/命题/);assert.ok(seen[4].sources.every(s=>s.versionHash===file.hash));assert.match(seen[4].study.knowledge,/Propositions/);assert.equal((await storage.load(id)).find(x=>x.type==='chat').value.length,3);
});
