import {ANALYSIS_RECORD,allChunks,blankAnalysis,fileIdentity,groupLessons,topicIdentity} from './shelf-course-engine.mjs';
import {practiceKey} from './shelf-practice.mjs';
import {matchVerbatimSpan} from './shelf-lesson-contract.mjs';

const DAY=86400000;
const RECORD='demo-progress-v1';
const TOPICS=[
  [/Big-O/i,[['Dominant growth and Big-O',/dominant|grows fastest|simplifies to/i],['Hash-table lookup',/hash table|hash map/i]]],
  [/Two-Sum/i,[['Check the complement before insertion',/before inserting|before insertion/i],['Hash-map time complexity',/time.*O\(n\)|hash map pass/i]]],
  [/Binary Search/i,[['Binary search on sorted data',/sorted|halve/i],['Recursive base case',/base case/i]]],
  [/Truth Tables/i,[['Conjunction and disjunction',/requires both|inclusive/i],['Conditionals and contrapositives',/false only when|contrapositive swaps/i]]],
  [/Arguments and Counterexamples/i,[['Counterexamples and validity',/counterexample and establishes|is valid when/i],['Modus ponens',/This reasoning is called modus ponens/i]]],
];
const CHECKS = new Map([
  ['Dominant growth and Big-O',['Does dropping constant coefficients change the Big-O class?',false]],
  ['Hash-table lookup',['Must a hash-table lookup always finish in constant time?',false]],
  ['Check the complement before insertion',['Can inserting before checking the complement pair an array element with itself?',true]],
  ['Hash-map time complexity',['Is the average running time of the one-pass Two-Sum hash-map algorithm linear?',true]],
  ['Conjunction and disjunction',['When both propositions are true, is inclusive OR also true?',true]],
  ['Conditionals and contrapositives',['Can a material conditional be false when its antecedent is false?',false]],
  ['Counterexamples and validity',['Is a row with a false premise enough to disprove an argument?',false]],
  ['Modus ponens',['From P and P implies Q, can we conclude Q?',true]],
]);

// Only public Example assets enter here. Every prepared note links to a committed original page.
export async function seedDemoProgress({storage,map,loadPages,prepared={},language='en',reset=false,now=Date.now()}) {
  const rows=await storage.load(map.courseId);
  const marker=rows.find(row=>row.type===RECORD);
  if(marker&&!reset)return false;
  const saved=new Map(rows.filter(row=>row.type===ANALYSIS_RECORD).map(row=>[row.id,row.value]));
  const examples=new Map();
  for(const file of map.files){
    const definitions=TOPICS.find(([pattern])=>pattern.test(file.fileName))?.[1];
    if(file.status!=='indexed'||!definitions)continue;
    const {pages}=await loadPages(file);
    const chunks=allChunks(pages,file);
    const topics=[];
    for(const [title,pattern] of definitions){
      for(const page of pages){
        const quote=page.text.split(/\r?\n/u).map(line=>line.trim()).find(line=>line.length>=23&&pattern.test(line));
        if(!quote)continue;
        topics.push({title,explanation:quote,ref:page.ref,quote});break;
      }
    }
    if(!topics.length||!chunks.length)continue;
    examples.set(fileIdentity(file),topics);
    if(reset||!saved.has(fileIdentity(file))){
      const verified=(prepared[file.hash]??[]).flatMap(({page,quote,...note})=>{
        const source=pages.find(({ref})=>ref.number===page);
        const exact=source&&matchVerbatimSpan(source.text,quote);
        return exact?[{...note,quote:exact,ref:source.ref}]:[];
      });
      const notes=verified.length?verified:topics;
      const record={...blankAnalysis('en'),title:file.fileName.replace(/\.pdf$/iu,''),topics:notes,done:[topicIdentity(notes[0])],next:chunks.length,total:chunks.length,updatedAt:now};
      await storage.put(map.courseId,ANALYSIS_RECORD,fileIdentity(file),record);
      saved.set(fileIdentity(file),record);
    }
  }
  if(!examples.size)return false;
  if(reset){
    for(const row of rows){
      if(row.type==='practice-review-attempt-v1' || row.type==='practice-v10') await storage.remove(map.courseId,row.type,row.id);
    }
  }
  const group=groupLessons(map.files,file=>saved.get(fileIdentity(file))??blankAnalysis()).find(item=>item.materials.some(({file})=>examples.has(fileIdentity(file))));
  if(group){
    const topics=group.materials.flatMap(({file})=>examples.get(fileIdentity(file))??[]);
    const questions=topics.filter(({title})=>CHECKS.has(title)).slice(0,3).map(({title,ref,quote},index)=>{
      const [prompt,answer]=CHECKS.get(title);
      return {id:String(index+1),kind:'true_false',prompt,answer,explanation:quote,ref,quote};
    });
    const id=practiceKey(map.materialRevision,group,language);
    if(questions.length&&(reset||!rows.some(row=>row.type==='practice-v10'&&row.id===id))){
      const answers=Object.fromEntries(questions.map((q,index)=>[q.id,{input:index===1?q.answer:!q.answer,status:index===1?'correct':'incorrect',createdAt:now-(index+1)*DAY}]));
      await storage.put(map.courseId,'practice-v10',id,{id:`demo-${map.courseId}`,questions,answers,index:0,createdAt:now-4*DAY,previous:[]});
    }
  }
  await storage.put(map.courseId,RECORD,'default',{seededAt:now});
  return true;
}
