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

const CHECK_TRANSLATIONS = new Map([
  ['Dominant growth and Big-O',[
    ['去掉常数系数会改变大 O 的增长阶吗？','大 O 描述渐近增长速度，常数系数不会改变增长阶。'],
    ['Adakah membuang pekali malar mengubah kelas Big-O?','Big-O menerangkan kadar pertumbuhan asimptotik. Pekali malar tidak mengubah kelasnya.'],
  ]],
  ['Hash-table lookup',[
    ['哈希表查找总能在常数时间内完成吗？','在分布良好的情况下，哈希查找的期望时间通常是常数。冲突可能使最坏情况更慢。'],
    ['Adakah carian jadual hash sentiasa selesai dalam masa malar?','Dengan taburan hash yang baik, jangkaan masa carian biasanya malar. Perlanggaran boleh menjadikan kes terburuk lebih perlahan.'],
  ]],
  ['Check the complement before insertion',[
    ['先插入当前元素，再查找补数，有可能把该元素与自身配对吗？','如果目标值恰好是当前元素的两倍，先插入就可能误用同一个索引。'],
    ['Bolehkah memasukkan unsur sebelum mencari pelengkap menyebabkan unsur itu dipadankan dengan dirinya sendiri?','Jika sasaran ialah dua kali nilai unsur semasa, memasukkannya dahulu boleh menyebabkan indeks yang sama digunakan dua kali.'],
  ]],
  ['Hash-map time complexity',[
    ['单趟哈希表解法解决两数之和时，平均运行时间是线性的吗？','遍历一次数组，每次做期望常数时间的查找和插入，因此平均时间复杂度是 O(n)。'],
    ['Adakah masa purata algoritma Two-Sum satu laluan dengan peta hash linear?','Algoritma mengimbas tatasusunan sekali dan setiap carian serta sisipan mengambil jangkaan masa malar. Masa puratanya ialah O(n).'],
  ]],
  ['Conjunction and disjunction',[
    ['两个命题都为真时，包容性析取（或）也为真吗？','包容性析取只要求至少一个命题为真，所以两个命题都为真时它也为真。'],
    ['Jika kedua-dua proposisi benar, adakah OR inklusif juga benar?','OR inklusif benar apabila sekurang-kurangnya satu proposisi benar, termasuk apabila kedua-duanya benar.'],
  ]],
  ['Conditionals and contrapositives',[
    ['前件为假时，实质蕴含可能为假吗？','实质蕴含只有在前件为真、后件为假时才为假。'],
    ['Bolehkah implikasi material bernilai palsu apabila antesedennya palsu?','Implikasi material hanya palsu apabila antesedennya benar dan konsekuennya palsu.'],
  ]],
  ['Counterexamples and validity',[
    ['真值表中一行有假前提，就足以证明论证无效吗？','反例必须让所有前提为真，同时让结论为假。'],
    ['Adakah satu baris dengan premis palsu cukup untuk menunjukkan hujah tidak sah?','Contoh balas mesti menjadikan semua premis benar dan kesimpulan palsu.'],
  ]],
  ['Modus ponens',[
    ['已知 P 为真且 P 蕴含 Q，能推出 Q 吗？','可以。肯定前件式允许从 P 和 P → Q 推出 Q。'],
    ['Daripada P dan P mengimplikasikan Q, bolehkah kita menyimpulkan Q?','Ya. Modus ponens membolehkan kita menyimpulkan Q daripada P dan P → Q.'],
  ]],
]);

export function localizedDemoQuestion(question, language) {
  if (language==='en') return question;
  const title=[...CHECKS].find(([, [prompt]])=>prompt===question.prompt)?.[0];
  const fields=CHECK_TRANSLATIONS.get(title)?.[language==='zh'?0:1];
  if (!fields) return null;
  const [prompt,explanation]=fields;
  return {...question,prompt,explanation};
}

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
