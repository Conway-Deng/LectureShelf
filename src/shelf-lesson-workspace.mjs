import { ANALYSIS_SCHEMA, ANALYSIS_RECORD, orderedAnalysisFiles, topicText, allChunks, pruneAnalysisChunks, analysisDraft, analysisRetryPlan, answerLanguage, assistantDraft, generalAssistantDraft, lessonPracticeDraft, practiceFollowupDraft, blankAnalysis, clip, fileIdentity, groupLessons, mergeAnalysis, mainTopics, sendCourseAI, topicIdentity } from './shelf-course-engine.mjs';
import { practiceKey, parsePractice, parseGrade, gradeObjective, isUnansweredPractice, lessonPracticePrompt, practicePrompt, gradePrompt, retryablePracticeResponse, verifiedVariant } from './shelf-practice.mjs';
import { assistantLanguageMatches, isAdministrativeTopic, practiceLanguageMatches, shortPracticeQuote } from './shelf-lesson-contract.mjs';
import { createCourseStore } from './shelf-course-store.mjs';
import { createCourseReview } from './shelf-course-review.mjs';
import { isProductQuestion, productHelp } from './shelf-product-guide.mjs';

const consentText = 'Allow course AI? All extractable text from current and future course materials, plus your questions, will be sent to ILMU. Originals remain on this device. You can pause AI at any time.';
const COURSE_REVIEW = -2;
const emptyChat = () => [];
const isComplete = value => value.total > 0 && value.next === value.total;

export function createLessonWorkspace({ getScope, loadPages, openSource, openOriginal, onProgress, onSelection,
  onFileTopics, onFileUnlocked = () => {}, onKnowledge = () => {}, onError = () => {}, getSplitView = () => false, isPublicAIReady = () => false, onOpenTopic = null, onOpenView = () => {}, onOpenAISettings = null, onReturnToReview = () => {}, storage = createCourseStore(), t, locationText }) {
  const get = id => document.getElementById(id);
  const ids = ['lesson-coach','lesson-title','lesson-intro','lesson-run','lesson-original','lesson-knowledge','lesson-status',
    'lesson-index','lesson-topics','lesson-detail','lesson-chat-form','lesson-chat-question','lesson-chat-submit',
    'lesson-quiz','lesson-quiz-title','lesson-outline','lesson-progress','lesson-outline-start',
    'lesson-auto-stop','lesson-whats-new','lesson-bot','lesson-bot-context','lesson-bot-toggle','lesson-bot-minimize',
    'lesson-bot-expand','lesson-bot-form','lesson-bot-question','lesson-bot-answer','lesson-bot-send','lesson-bot-stop','lesson-bot-status',
    'lesson-ai-access','lesson-ai-invite','lesson-ask-material','lesson-bot-scope','lesson-bot-mode','lesson-bot-disclosure','lesson-course-notice'];
  const nodes = Object.fromEntries(ids.map(id => [id,get(id)]));
  const courseReview = createCourseReview({storage});
  let progressRender = 0, reviewPracticeHost = null, reviewTab = 'topics';
  const courses = new Map(), loading = new Map(), deleted = new Set(), manual = new Map(), failures = new Map(), waiting = new Map();
  const chats = new Map(), consecutiveFailures = new Map();
  let chatScope = 'course', discussion = null;
  let botMode=null, botView=null, composerScope=null;
  let generalChat=[], generalRequest=null, generalWaiting=null;
  const hasCourseText=(scope=getScope())=>Boolean(scope.courseId && scope.map?.courseId===scope.courseId
    && scope.map.files.some(file=>file.status==='indexed'));
  const generalMode=(scope=getScope())=>!hasCourseText(scope)||(botMode??(scope.view==='study'?'course':'general'))==='general';
  let selected = null, activeTopic = null, timer = null;
  const MAX_CONCURRENT = 2;
  const activeJobs = new Map();
  let priorityFileKey = null;
  const courseJobs = id => [...activeJobs.values()].filter(j => j.courseId === id);
  const isFileRunning = file => Boolean(file && activeJobs.has(fileIdentity(file)));
  const isCourseRunning = id => courseJobs(id).length > 0;
  const expandedGroups=new Set(); let practice=null; const practiceBusy=new Map();
  const groups=()=>groupLessons(getScope().map?.files||[],read);
  const groupFor=file=>groups().find(g=>g.materials.some(m=>fileIdentity(m.file)===fileIdentity(file)));
  const groupKey=g=>JSON.stringify([getScope().courseId,g.number]);
  const groupTopics=g=>g.materials.flatMap(({file,info})=>visibleTopics(info).map(topic=>({file,topic})));
  const practiceTopics=g=>groupTopics(g).filter(({topic})=>!isAdministrativeTopic(topic.title)
    && !Object.values(topic.translations??{}).some(translation=>isAdministrativeTopic(translation?.title)));
  const coursePracticeGroup=()=>({
    number:COURSE_REVIEW, title:t('Recent mixed review'),
    materials:groups().flatMap(group=>group.materials).filter(material=>
      material.file.status==='indexed' && practiceTopics({materials:[material]}).length),
  });
  const choose=(file,topic)=>{practice=null;newSelection(file,false);showTopic(topic);renderOutline();};
  const expandedTopics = new Set(), expandedMaterials = new Set(), topicLanguages = new Map();
  const language = () => getScope().language;
  let lastLanguage=language();
  function syncLanguage(){if(lastLanguage!==language()){topicLanguages.clear();lastLanguage=language();}}
  const localTopic = topic => topicText(topic,language());
  const uiKey = (file,topic,area) => JSON.stringify([area,file.courseId,fileIdentity(file),topic ? topicIdentity(topic) : '']);
  const node = (tag, text = '') => { const el = document.createElement(tag); el.textContent = text; return el; };
  const action = (label, run) => { const button = node('button',label); button.type='button'; button.className='secondary'; button.addEventListener('click',run); return button; };
  const activeScope = id => { const scope = getScope(); return scope.courseId === id && scope.map?.courseId === id ? scope : null; };
  const cached = id => courses.get(id);
  const read = file => cached(file.courseId)?.files.get(fileIdentity(file)) ?? blankAnalysis(getScope().language);
  const activeFile = () => { const {courseId,map} = getScope(); return selected?.courseId === courseId ? map?.files.find(f=>fileIdentity(f)===fileIdentity(selected)) ?? null : null; };
  const courseChat = id => cached(id)?.chat ?? [];
  const permitted = id => cached(id)?.permission === 'auto';
  const failKey = file => `${file.courseId}:${fileIdentity(file)}`;
  const failure = file => failures.get(failKey(file));
  const canFocusFile = file => file?.status==='indexed';
  const visibleTopics = lesson => mainTopics(lesson.topics);
  function currentDiscussion() {
    const question=practice?.record?.questions[practice.index];
    return chatScope==='material' && discussion && question?.id===discussion.id && practice.key===discussion.key && currentRef(discussion.ref) ? discussion : null;
  }
  function focusMaterial(topic = null) { botMode='course';discussion=null; if (topic) activeTopic=topic; chatScope='material'; nodes['lesson-bot'].open=true; render(); nodes['lesson-bot-question'].focus?.(); }
  const textStatus = reason => t(({busy:'AI is busy. Retry when the current request finishes.',provider_rate_limit:'ILMU is rate limiting requests. Retry later.',provider_auth:'AI access could not be verified. Check the server access configuration.',invite:'An access code is required for this shared preview.',emergency_budget:'The server emergency budget has been reached.',disabled:'AI is not enabled on this server.',local_session:'Local AI backend is not running. Use npm start with ILMU API configured, or continue reading & searching locally.',missing_secret:'ILMU API key is not configured on this server. Local reading and search remain available.',ledger_unavailable:'AI usage ledger is unavailable on this server.',no_indexed_text:'No indexed text is available for analysis.',no_practice_sources:'No verified core-concept excerpts were found for this practice. Finish analyzing the lesson or choose a different concept.',invalid_response:'AI returned an invalid or unverified result. Retry this part.',timeout:'AI response timed out. Saved analysis is kept.',response_truncated:'The AI response was incomplete. Saved analysis is kept.',provider_context:'The provider could not accept this amount of text.',provider_bad_request:'The provider rejected the request. Check the AI server configuration.',provider_unavailable:'AI provider is temporarily unavailable.',network:'Connection interrupted. Saved analysis is kept.',input_limit:'This material exceeds the request size limit.',storage:'Could not save AI progress. Analysis paused to avoid duplicate work.'})[reason] || 'AI could not finish. Your saved work and originals are available.');
  const notify = id => { if (!deleted.has(id) && getScope().courseId === id) { render(); renderOutline(); renderProgress(); onFileTopics(); } };

  async function hydrate(id) {
    if (!id || deleted.has(id)) return null;
    if (courses.has(id)) return courses.get(id);
    if (loading.has(id)) return loading.get(id);
    const work = (async () => {
      try {
        const rows = await storage.load(id);
        if (deleted.has(id)) return null;
        const data = { files: new Map(), chat: [], permission: null, practices:new Map() };
        for (const row of rows) {
          if (row.type === ANALYSIS_RECORD && row.value?.schema === ANALYSIS_SCHEMA && Array.isArray(row.value.topics) && Array.isArray(row.value.done)) data.files.set(row.id,row.value);
          if (row.type === 'practice-v10') data.practices.set(row.id,row.value);
          if (row.type === 'chat' && Array.isArray(row.value)) data.chat = row.value.map(turn => turn.status === 'pending' ? {...turn,status:'interrupted'} : turn);
          if (row.type === 'permission' && row.id === 'full-text-v6' && row.value === 'auto') data.permission = 'auto';
        }
        courses.set(id,data);
        notify(id);
        return data;
      } catch { waiting.set(id,'storage'); if(getScope().courseId===id) { render(); renderOutline(); } return null; }
      finally { loading.delete(id); }
    })();
    loading.set(id,work);
    return work;
  }
  async function permit(id, automatic = true) {
    const data = await hydrate(id);
    if (!data || deleted.has(id)) throw Error(t('Could not save AI progress. Analysis paused to avoid duplicate work.'));
    await storage.put(id,'permission','full-text-v6','auto');
    data.permission = 'auto'; waiting.delete(id); if (automatic) schedule();
  }
  async function revoke(id) {
    if (!id) return;
    const data = await hydrate(id);
    if (data) data.permission = null;
    manual.delete(id);
    for (const j of courseJobs(id)) j.controller.abort();
    practiceBusy.get(id)?.abort();
    chats.get(id)?.abort();
    try { await storage.remove(id,'permission','full-text-v6'); } catch { onError(t('Could not save AI progress. Analysis paused to avoid duplicate work.')); }
    notify(id);
  }
  async function askConsent() {
    const dialog = get('ai-consent-dialog');
    if (typeof dialog?.showModal !== 'function') return Boolean(globalThis.confirm(t(consentText)));
    const confirmBtn = get('ai-consent-confirm');
    const cancelBtn = get('ai-consent-cancel');
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        confirmBtn?.removeEventListener('click', onConfirm);
        cancelBtn?.removeEventListener('click', onCancel);
        dialog.removeEventListener('close', onClose);
        if (dialog.open) dialog.close();
        resolve(value);
      };
      const onConfirm = () => done(true);
      const onCancel = () => done(false);
      const onClose = () => done(false);
      confirmBtn?.addEventListener('click', onConfirm);
      cancelBtn?.addEventListener('click', onCancel);
      dialog.addEventListener('close', onClose);
      dialog.showModal();
      confirmBtn?.focus?.();
    });
  }
  async function authorize(id) {
    const data = await hydrate(id);
    if (!data) return false;
    if (data.permission === 'auto') return true;
    if (!await askConsent()) return false;
    try { await permit(id,false); return true; } catch { waiting.set(id,'storage'); notify(id); return false; }
  }
  const publicPreview = () => Boolean(globalThis.location?.protocol === 'https:' && !['127.0.0.1','localhost'].includes(globalThis.location.hostname));
  const needsInvite = () => publicPreview() && !invite() && !isPublicAIReady();
  function invite() {
    let value = nodes['lesson-ai-invite'].value.trim();
    if (!value) try { value = sessionStorage.getItem('lectureshelf:preview-access') || ''; } catch {}
    if (value) { try { sessionStorage.setItem('lectureshelf:preview-access',value); } catch {} }
    return publicPreview() ? value : value;
  }
  const currentRef = ref => Boolean(ref && activeScope(ref.courseId)?.map.files.some(f=>f.fileName===ref.fileName && f.hash===ref.hash && f.status==='indexed'));
  function cite(ref, returnToPractice, quote = '') {
    const button = action(`${t('Open source')} · ${ref.fileName} · ${locationText(ref)}`, () => { if(currentRef(ref)) return openSource(ref,()=>currentRef(ref),returnToPractice,quote); });
    button.disabled = !currentRef(ref);
    if (button.disabled) button.textContent += ` · ${t('Source version no longer active')}`;
    return button;
  }
  // Render generated text without injecting HTML. Fenced code, headings,
  // simple bullet paragraphs and bold spans have readable formatting.
  function rich(host, text) {
    const parts = String(text || '').split(/(```[^\n]*\n[\s\S]*?```)/gu);
    for (const part of parts) {
      if (!part.trim()) continue;
      if (part.startsWith('```')) { host.append(node('pre',part.replace(/^```[^\n]*\n/u,'').replace(/```$/u,''))); continue; }
      const lines = part.split(/\n\s*\n/u);
      for (const line of lines) {
        if (!line.trim()) continue;
        const p = node('p');
        const clean = line.replace(/^#{1,6}\s+/gmu,'').replace(/^[-*]\s+/gmu,'• ');
        // Preserve technical backticks in inline code; use text nodes only.
        const inline = clean.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/gu);
        if (inline.length===1) p.textContent = clean;
        else for (const token of inline) { if(!token) continue; const tag=token.startsWith('**')?'strong':token.startsWith('`')?'code':'span'; p.append(node(tag,tag==='strong'?token.slice(2,-2):tag==='code'?token.slice(1,-1):token)); }
        host.append(p);
      }
    }
  }
  function newSelection(file, analyze = true, reader = false) {
    const previous = file && selected?.courseId === file.courseId && fileIdentity(selected) === fileIdentity(file) ? activeTopic : null;
    practice=null; discussion=null; selected = file;
    activeTopic = previous ?? (file && !reader ? visibleTopics(read(file))[0] ?? null : null);
    chatScope = canFocusFile(file) ? 'material' : 'course';
    if(file){const group=groupFor(file);if(group){expandedGroups.clear();expandedGroups.add(groupKey(group));}}
    if (!reader) onKnowledge();
    if (file && analyze && file.status==='indexed' && !isComplete(read(file))) priorityFileKey = fileIdentity(file);
    render(); renderOutline(); onSelection();
    if (analyze) schedule();
  }
  async function resumeLearning(courseId) {
    if (!courseId) return;
    await hydrate(courseId);
    const scope=activeScope(courseId);
    if (!scope) return;
    const ordered=orderedAnalysisFiles(scope.map.files,read).filter(file=>file.status==='indexed');
    let position;
    try { position=JSON.parse(localStorage.getItem('lectureshelf:study-position:'+courseId)||'null'); } catch {}
    const file=position&&ordered.find(entry=>fileIdentity(entry)===position[0]);
    const topic=file&&visibleTopics(read(file)).find(entry=>topicIdentity(entry)===position[1]&&!read(file).done.includes(topicIdentity(entry)));
    if(topic){choose(file,topic);return;}
    for(const candidate of ordered){
      const next=visibleTopics(read(candidate)).find(entry=>!read(candidate).done.includes(topicIdentity(entry)));
      if(next){choose(candidate,next);return;}
    }
    if(ordered.length) newSelection(ordered[0],false);
  }
  function showTopic(topic) { activeTopic=topic; const file=activeFile(); if(file){expandedTopics.add(uiKey(file,topic,'study'));try{localStorage.setItem('lectureshelf:study-position:'+file.courseId,JSON.stringify([fileIdentity(file),topicIdentity(topic)]));}catch{}} onKnowledge(); render(); renderOutline(); }
  function explainTopic(file,topic,lang=language()) {
    newSelection(file,false); activeTopic=topic; focusMaterial(topic);
    const title=topicText(topic,lang).title;
    const question=lang==='zh'?`请用中文深入讲解「${title}」：1）先结合当前课件给出严谨定义与核心原理，2）再结合你的学科知识库补充具体示例或推导步骤、与相近概念的对比以及常见易错点。`:lang==='ms'?`Terangkan dalam bahasa Melayu topik ${title} secara mendalam: 1) terangkan definisi dan prinsip teras berpandukan bahan kuliah ini, 2) gabungkan pengetahuan bidang anda dengan contoh langkah demi langkah, perbandingan dengan konsep berkaitan, dan kesilapan lazim.`:`Explain in English the topic ${title} in depth: 1) ground the formal definition and core mechanism in this course material, and 2) integrate your broader domain knowledge with a concrete worked example or derivation, comparison with related concepts, and common pitfalls.`;
    nodes['lesson-bot-question'].value=question;
    if(!chats.has(file.courseId)) void ask(question);
  }
  function topicCard(file,topic,area) {
    const key=uiKey(file,topic,area), li=node('li'), panel=node('div');
    li.className='v8-topic'; panel.className='v8-topic-content';
    let lang=topicLanguages.get(key) || language();
    const label=topicText(topic,lang);
    const button=action(label.title,()=>{if(area==='study')return;const open=!expandedTopics.has(key); if(open)expandedTopics.add(key);else expandedTopics.delete(key); panel.hidden=!open; button.setAttribute('aria-expanded',String(open));});
    button.className='v8-topic-toggle'; if(area==='study')button.setAttribute('aria-disabled','true'); button.setAttribute('aria-expanded',String(expandedTopics.has(key)));
    panel.hidden=!expandedTopics.has(key);
    const langBar=node('div'), text=node('div');langBar.className='v8-topic-languages';
    const langButtons=[];
    for(const [code,name] of [['en','English'],['zh','中文'],['ms','Bahasa Melayu']]) {
      const b=action(name,()=>{lang=code;topicLanguages.set(key,code);const value=topicText(topic,code);button.textContent=value.title;text.replaceChildren();rich(text,value.explanation);for(const [id,control] of langButtons)control.setAttribute('aria-pressed',String(id===code));});
      b.setAttribute('aria-pressed',String(lang===code));langButtons.push([code,b]);langBar.append(b);
    }
    rich(text,label.explanation);panel.append(langBar,text);
    const actions=node('div');actions.className='lesson-turn-actions';
    if(topic.ref)actions.append(cite(topic.ref,undefined,topic.quote));
    actions.append(action(t('Explain in more detail'),()=>explainTopic(file,topic,lang)));
    const id=topicIdentity(topic);
    actions.append(action(t(read(file).done.includes(id)?'Studied ✓':'Mark this topic as studied'),async()=>{if(!currentRef(topic.ref))return;const current=read(file);if(current.done.includes(id))return;await saveFile(file,{...current,done:[...current.done,id]});notify(file.courseId);onProgress();}));
    panel.append(actions);li.append(button,panel);return li;
  }
  function materialConcepts(file,area) {
    const topics=visibleTopics(read(file)), key=uiKey(file,null,area), host=node('div'), list=node('ul');
    host.className='v8-material-concepts';list.className='v8-topic-list';
    // A collapsed material needs only its count; mount its topic cards on demand.
    let mounted=false;
    const mount=()=>{if(mounted)return;for(const topic of topics)list.append(topicCard(file,topic,area));mounted=true;};
    const toggle=action(`${topics.length} ${t('AI knowledge points')}`,()=>{const open=!expandedMaterials.has(key);if(open){expandedMaterials.add(key);mount();}else expandedMaterials.delete(key);list.hidden=!open;toggle.setAttribute('aria-expanded',String(open));});
    toggle.className='v8-material-toggle';toggle.setAttribute('aria-expanded',String(expandedMaterials.has(key)));list.hidden=!expandedMaterials.has(key);
    if(!list.hidden)mount();host.append(toggle,list);return host;
  }
  function bubble(role,text,heading='') {
    const entry=node('article'); entry.className='lesson-turn'; entry.dataset.role=role;
    const speaker=node('p',t(role==='learner'?'You':'Study assistant')); speaker.className='speaker'; entry.append(speaker);
    if(heading) entry.append(node('h3',heading));
    if(role==='learner') entry.append(node('p',text)); else rich(entry,text);
    return entry;
  }
  function renderChat() {
    const id=getScope().courseId, target=nodes['lesson-bot-answer'];
    const general=generalMode(), history=general?generalChat:courseChat(id);
    const old=target.scrollTop || 0, bottom=(target.scrollHeight||0)-old-(target.clientHeight||0)<90;
    target.replaceChildren();
    if(!history.length) { const intro=bubble('assistant',t(general?'Ask how to use LectureShelf, or ask a general question.':'Ask about any material in this course. Your conversation stays with this course.')); target.append(intro); }
    for(const turn of history) {
      const user=bubble('learner',turn.question);if(turn.material)user.append(node('small',turn.material+(turn.page?' · '+t('Page')+' '+turn.page:'')));target.append(user);
      const error=turn.reason==='response_language'?t('The assistant replied in a different language. Please try again.')
        : turn.reason==='invalid_response'?t('The assistant’s reply could not be verified. Your question is saved.') : textStatus(turn.reason);
      const answer=bubble('assistant',turn.status==='pending'?t('Thinking…'):turn.status==='complete'?turn.answer:turn.status==='interrupted'?t('That reply did not finish. You can ask again.'):error);
      if(turn.status==='complete') {
        const sources=node('div'); sources.className='lesson-turn-actions';
        if(turn.view) sources.append(action(t({import:'Go to Import',courses:'Go to My courses',study:'Go to Study Space',progress:'Go to Progress'}[turn.view]),()=>onOpenView(turn.view)));
        else if(!turn.localHelp&&!turn.sources?.length) sources.append(node('small',t('General explanation · not verified by course excerpts')));
        else for(const {ref,quote} of turn.sources) sources.append(cite(ref,undefined,quote));
        answer.append(sources);
      } else if(turn.status!=='pending') answer.append(action(t('Retry question'),()=>{nodes['lesson-bot-question'].value=turn.question;nodes['lesson-bot-question'].focus?.();}));
      target.append(answer);
    }
    target.scrollTop=bottom?target.scrollHeight:old;
    const promptsHost=get('lesson-bot-prompts');
    if(promptsHost){
      promptsHost.replaceChildren();
      const showPrompts=history.length<2 && (general?!generalRequest:hasCourseText()&&!chats.has(id)&&!currentDiscussion());
      promptsHost.hidden=!showPrompts;
      if(showPrompts){
        const suggestions=general?['How do I import files?','Where is mixed review?','What file formats are supported?']
          :['Summarize the key concepts','Explain with a simple example','Give me a quick practice question'];
        for(const key of suggestions){
          const label=t(key);
          const chip=action(label,()=>{
            nodes['lesson-bot-question'].value=label;
            if(!nodes['lesson-bot-question'].disabled) void askFromBot(label);
            else nodes['lesson-bot-question'].focus?.();
          });
          chip.className='secondary bot-prompt-chip';
          promptsHost.append(chip);
        }
      }
    }
  }
  function render() {
    syncLanguage();
    const scope=getScope(), {courseId,map,view,reader}=scope, file=activeFile(), data=cached(courseId);
    const shown=view==='study' && Boolean(courseId);
    const split=Boolean(reader) && Boolean(getSplitView());
    nodes['lesson-coach'].hidden=!shown||(Boolean(reader)&&!split); nodes['lesson-bot'].hidden=false;
    if(botView!==view){botView=view;botMode=null;}
    const general=generalMode(scope), courseText=hasCourseText(scope);
    const currentComposer=general?'general':courseId;
    if(composerScope!==null&&composerScope!==currentComposer)nodes['lesson-bot-question'].value='';
    composerScope=currentComposer;
    nodes['lesson-bot-toggle'].title=t('AI study assistant. Click to ask a question.');
    nodes['lesson-bot-minimize'].title=t('Minimize assistant');
    if(!canFocusFile(file))chatScope='course';
    const discussionTopic=currentDiscussion();
    const page=discussionTopic?.ref.number??(reader?scope.readerPage:null);
    nodes['lesson-bot-context'].textContent=general?t('General and product help'):(scope.courseName||t('Course'))+(chatScope==='material'&&file?' · '+file.fileName+(page?' · '+locationText({kind:discussionTopic?.ref.kind||scope.readerKind||'pdf-page',number:page}):''):'');
    nodes['lesson-bot-scope'].hidden=general||!canFocusFile(file);
    nodes['lesson-bot-mode'].hidden=!courseText;
    nodes['lesson-bot-mode'].textContent=t(general?'Ask about this course':'Switch to general help');
    nodes['lesson-bot-disclosure'].textContent=t(general?'General chat · question and recent chat sent to ILMU':'Course context · saved on this device');
    nodes['lesson-bot-scope'].textContent=t(chatScope==='material'?'Switch to whole course':'Focus on this material');
    nodes['lesson-ask-material'].hidden=!file;
    nodes['lesson-ask-material'].disabled=!canFocusFile(file)||chats.has(courseId);
    nodes['lesson-ai-access'].hidden=!needsInvite();
    const courseBusy=chats.has(courseId), botBusy=general?Boolean(generalRequest):courseBusy;
    const reason=general?generalWaiting:waiting.get(courseId);
    nodes['lesson-chat-question'].disabled=nodes['lesson-chat-submit'].disabled=!courseText||courseBusy;
    nodes['lesson-bot-question'].disabled=nodes['lesson-bot-send'].disabled=botBusy;
    nodes['lesson-bot-stop'].hidden=!botBusy;
    nodes['lesson-bot-status'].textContent=botBusy?t('Thinking…'):reason?textStatus(reason):'';
    const configReasons=new Set(['invite','local_session','disabled','missing_secret','provider_auth']);
    const lastTurn=(general?generalChat:courseChat(courseId)).at(-1);
    const botSettings=get('lesson-bot-settings');
    if(botSettings)botSettings.hidden=!(configReasons.has(reason)||(lastTurn?.status==='error'&&configReasons.has(lastTurn.reason)));
    nodes['lesson-bot-question'].placeholder=t(general?'Ask about LectureShelf or anything else…':discussionTopic?'For example: I tried solving it this way. Where did I go wrong?':chatScope==='material'?'Ask about this material…':'Ask anything about this course…');
    nodes['lesson-chat-question'].placeholder=t('Ask a follow-up');
    nodes['lesson-topics'].replaceChildren(); nodes['lesson-quiz'].replaceChildren(); nodes['lesson-detail'].replaceChildren();
    const topicTabs=get('lesson-topic-tabs');
    if(topicTabs){topicTabs.replaceChildren();topicTabs.hidden=true;}
    get('v10-legacy-quiz').hidden=true; nodes['lesson-quiz-title'].hidden=true; nodes['lesson-index'].hidden=true; nodes['lesson-run'].hidden=nodes['lesson-original'].hidden=nodes['lesson-knowledge'].hidden=!file;
    const reanalyzeBtn=get('lesson-reanalyze');
    if(reanalyzeBtn)reanalyzeBtn.hidden=true;
    nodes['lesson-knowledge'].disabled=!reader; nodes['lesson-original'].disabled=Boolean(reader);
    nodes['lesson-original'].textContent=t(file?.fileName.toLowerCase().endsWith('.pdf')?'Original PDF':'Original material');
    nodes['lesson-status'].textContent=waiting.has(courseId)?textStatus(waiting.get(courseId)):'';
    const lesson=file?read(file):null;
    if(view==='progress' && reviewPracticeHost)renderMixedReview();
    if(shown && practice && practiceCurrent(practice) && !reader){renderPractice();renderChat();return;}
    if(!file) {
      nodes['lesson-title'].textContent=scope.courseName||t('Study a lesson');
      nodes['lesson-intro'].textContent=t('Your course, organized around what you need to learn.');
      const welcome=node('article'); welcome.className='course-welcome';
      welcome.append(node('h3',t('Course materials overview')),node('p',t('Click any file below to read with source navigation, or press Ctrl+K to search.')));
      if(map?.files.length) {
        const grid=node('div'); grid.className='welcome-materials';
        for(const item of orderedAnalysisFiles(map.files,read)){
          const extMatch=String(item.fileName||'').match(/\.([a-z0-9]+)$/i);
          const ext=extMatch?(extMatch[1].toUpperCase()==='MARKDOWN'?'MD':extMatch[1].toUpperCase()):'FILE';
          const itemInfo=read(item), itemTopics=visibleTopics(itemInfo);
          const itemDone=isComplete(itemInfo), itemBusy=isFileRunning(item), itemFail=Boolean(failure(item));
          const card=action('',()=>{
            if(itemDone && itemTopics.length) newSelection(item,false);
            else if(permitted(courseId) && item.status==='indexed'){ priorityFileKey=fileIdentity(item); newSelection(item,true); }
            else openOriginal(item);
          });
          card.className='secondary welcome-material-card';
          card.dataset.ext=ext;
          const badge=node('span',ext); badge.className='file-badge';
          const pillState=itemDone?'unlocked':itemBusy?'analyzing':itemFail?'retry':(permitted(courseId)&&item.status==='indexed')?'queued':'local';
          const pillText=itemDone?`✓ ${itemTopics.length} ${t('concepts')}`:itemBusy?t('Analyzing…'):itemFail?t('Retry'):(permitted(courseId)&&item.status==='indexed')?t('Queued'):(item.total!=null?`${item.committed}/${item.total} · ${t('Read now')}`:t('Read now'));
          const pill=node('span',pillText); pill.className='material-status-pill'; pill.dataset.state=pillState;
          const title=node('strong',item.fileName);
          const detail=node('small',itemDone?t('Open in Study Space'):item.total!=null?`${item.committed}/${item.total} · ${t('Read now')}`:t('Read now'));
          const top=node('div'); top.className='welcome-card-top';
          top.append(badge,pill);
          card.append(top,title,detail);
          grid.append(card);
        }
        welcome.append(grid);
        const ordered=orderedAnalysisFiles(map.files,read).filter(f=>f.status==='indexed');
        if(!permitted(courseId) && ordered.length){
          const aiCta=node('div'); aiCta.className='welcome-ai-cta';
          const aiText=node('p',t('Turn your indexed slides into verified concepts, two-layer explanations, and targeted practice.'));
          const aiBtn=action(t('Enable AI notes & quizzes'),()=>startAnalysis());
          aiBtn.className='primary';
          aiCta.append(aiText,aiBtn);
          welcome.append(aiCta);
        }
        if(ordered.length) welcome.append(action(t('Continue learning'),()=>resumeLearning(courseId)));
      }
      nodes['lesson-detail'].append(welcome);
    } else {
      nodes['lesson-title'].textContent=lesson.title||file.fileName;
      nodes['lesson-intro'].textContent=file.fileName+(isComplete(lesson)?'': ' · '+t('Analyzing remaining text…'));
      if(lesson.omittedTopics) nodes['lesson-intro'].textContent+=' · '+t('Some unverified notes were omitted.');
      const courseRunning=isCourseRunning(courseId), fileRunning=isFileRunning(file);
      nodes['lesson-run'].hidden=isComplete(lesson)||file.status!=='indexed';
      nodes['lesson-run'].textContent=t(failure(file)?'Retry analysis':lesson.next?'Continue analysis':'Analyze this material');
      nodes['lesson-run'].disabled=fileRunning||file.status!=='indexed';
      if(reanalyzeBtn){
        reanalyzeBtn.hidden=!isComplete(lesson)||file.status!=='indexed'||courseRunning||Boolean(practice);
        reanalyzeBtn.disabled=courseRunning;
      }
      if(failure(file)) nodes['lesson-status'].textContent=textStatus(failure(file));
      if(fileRunning) nodes['lesson-status'].textContent=t(activeJobs.get(fileIdentity(file))?.retrying?'Retrying automatically…':'Understanding material…');
      if(!reader || split) {
        const topics=visibleTopics(lesson);
        nodes['lesson-original'].className=!topics.length?'primary':'secondary';
        activeTopic=topics.find(topic=>activeTopic && topicIdentity(topic)===topicIdentity(activeTopic))??topics[0]??null;
        nodes['lesson-index'].hidden=!topics.length;
        const group=groupFor(file), sequence=group?groupTopics(group):topics.map(topic=>({file,topic}));
        if(topicTabs && sequence.length){
          topicTabs.hidden=false;
          sequence.forEach((entry,idx)=>{
            const isCurrent=activeTopic && fileIdentity(entry.file)===fileIdentity(file) && topicIdentity(entry.topic)===topicIdentity(activeTopic);
            const isStudied=read(entry.file).done.includes(topicIdentity(entry.topic));
            const tab=action(`${idx+1}. ${localTopic(entry.topic).title}${isStudied?' ✓':''}`,()=>{
              if(split && fileIdentity(entry.file)===fileIdentity(file)){
                activeTopic=entry.topic;
                expandedTopics.add(uiKey(file,entry.topic,'study'));
                render();renderOutline();
              } else {
                choose(entry.file,entry.topic);
              }
            });
            tab.className='secondary topic-tab-pill';
            tab.setAttribute('role','tab');
            tab.setAttribute('aria-selected',String(Boolean(isCurrent)));
            tab.dataset.studied=String(Boolean(isStudied));
            topicTabs.append(tab);
          });
          if(group && sequence.length){
            const pracTab=action(`${t('Lesson practice')} →`,()=>openPractice(group));
            pracTab.className='secondary topic-tab-pill topic-tab-practice';
            topicTabs.append(pracTab);
          }
        }
        if(activeTopic){
          const topic=activeTopic; expandedTopics.add(uiKey(file,topic,'study'));
          const card=topicCard(file,topic,'study');nodes['lesson-topics'].append(card);
          const index=sequence.findIndex(x=>fileIdentity(x.file)===fileIdentity(file)&&topicIdentity(x.topic)===topicIdentity(topic));
          const bar=node('div');bar.className='v10-next';
          if(index>0)bar.append(action(t('Previous topic'),()=>choose(sequence[index-1].file,sequence[index-1].topic)));
          const next=action(t(index+1<sequence.length?'Complete & continue':'Complete & practice'),async()=>{if(!currentRef(topic.ref))return;const current=read(file);if(!current.done.includes(topicIdentity(topic)))await saveFile(file,{...current,done:[...current.done,topicIdentity(topic)]});if(!activeScope(file.courseId))return;if(index+1<sequence.length)choose(sequence[index+1].file,sequence[index+1].topic);else if(group)openPractice(group);onProgress();});next.className='primary';bar.append(next);nodes['lesson-detail'].append(bar);
        }
        if(!topics.length){
          if(permitted(courseId) && file.status==='indexed' && !isComplete(lesson) && !failure(file)){
            const shimmer=node('div'); shimmer.className='lesson-analyzing-card';
            const badge=node('span',t(fileRunning?'Analyzing with ILMU AI…':'Queued — prioritized next'));
            badge.className='analyzing-badge';
            const bars=node('div'); bars.className='analyzing-skeleton';
            bars.append(node('span'),node('span'),node('span'));
            const msg=node('p',t('Each material unlocks automatically as soon as it finishes. You can read the original now or study any unlocked material.'));
            const actions=node('div'); actions.className='analyzing-actions';
            const readOrig=action(t(file.fileName.toLowerCase().endsWith('.pdf')?'Read original PDF now':'Read original material now'),()=>openOriginal(file));
            readOrig.className='primary';
            actions.append(readOrig);
            const firstUnlocked=orderedAnalysisFiles(map?.files||[],read).find(f=>fileIdentity(f)!==fileIdentity(file)&&isComplete(read(f))&&visibleTopics(read(f)).length);
            if(firstUnlocked){
              const jump=action(`${t('Study unlocked')}: ${firstUnlocked.fileName} →`,()=>newSelection(firstUnlocked,false));
              actions.append(jump);
            }
            shimmer.append(badge,bars,msg,actions);
            nodes['lesson-detail'].append(shimmer);
          }else{
            nodes['lesson-detail'].append(bubble('assistant',t(file.status==='empty'?'No extractable text. Open the original to study this material.':isComplete(lesson)?'No central learning concepts were identified. Read the original or ask the assistant.':'Read original now, or enable AI to generate structured notes and quizzes.')));
          }
        }
        if(lesson.quiz.length) {
          get('v10-legacy-quiz').hidden=false;
          nodes['lesson-quiz-title'].hidden=false;
          for(const question of lesson.quiz) {
            const item=node('li'),feedback=node('p'), options=node('div');options.className='lesson-quiz-options';feedback.setAttribute('aria-live','polite');item.append(node('p',question.question));
            const saved=lesson.quizAnswers?.[question.question];
            if(saved!==undefined) feedback.textContent=t(saved===question.correct?'Correct.':'Try again.')+' '+question.explanation;
            question.options.forEach((option,index)=>options.append(action(option,async()=>{if(!currentRef(question.ref))return;const current=read(file);await saveFile(file,{...current,quizAnswers:{...current.quizAnswers,[question.question]:index}});feedback.textContent=t(index===question.correct?'Correct.':'Try again.')+' '+question.explanation;for(const button of options.children)button.disabled=index===question.correct;onProgress();})));
            if(saved===question.correct) for(const button of options.children)button.disabled=true;
            item.append(options,feedback,cite(question.ref,undefined,question.quote));nodes['lesson-quiz'].append(item);
          }
        }
      }
    }
    renderChat();
  }
  async function saveFile(file,value) {
    if(deleted.has(file.courseId)) return;
    await storage.put(file.courseId,ANALYSIS_RECORD,fileIdentity(file),value);
    if(!deleted.has(file.courseId)) cached(file.courseId)?.files.set(fileIdentity(file),value);
  }
  async function saveChat(id,value) {
    if(deleted.has(id)) return;
    await storage.put(id,'chat','default',value);
    if(!deleted.has(id)) cached(id).chat=value;
  }
  function renderOutline() {
    syncLanguage();
    const {map,courseId}=getScope(),host=nodes['lesson-outline'];host.replaceChildren();
    const files=map?.courseId===courseId?map.files:[], indexed=files.filter(f=>f.status==='indexed'), finished=indexed.filter(f=>isComplete(read(f))).length;
    const unextractable=files.filter(f=>f.status==='empty').length;
    const summary = !files.length ? '' : `${finished}/${files.length-unextractable} ${t('materials analyzed')}${unextractable?` · ${unextractable} ${t('materials without extractable text')}`:''}${map.coverage?.partial||map.coverage?.unindexed?` · ${t('Local indexing in progress')}`:''}`;
    const jobsHere=courseJobs(courseId), courseRunning=jobsHere.length>0;
    const problem=waiting.has(courseId)?textStatus(waiting.get(courseId)):indexed.some(f=>failure(f))?t('Some materials need a retry. Your progress is saved.'):'';
    const live=courseRunning?` · ${t(jobsHere.some(j=>j.retrying)?'Retrying automatically…':'Understanding material…')}${jobsHere.length===1&&jobsHere[0].fileName?' ('+jobsHere[0].fileName+')':''}`:'';
    const ready=files.length>0 && files.every(f=>f.status==='empty'||f.status==='indexed'&&isComplete(read(f))) && indexed.length>0;
    const notice=nodes['lesson-course-notice'];
    const omitted=indexed.reduce((n,f)=>n+(read(f).omittedTopics||0),0);
    const noticeText=ready?t('Course analysis complete. You can start learning.')+' · '+summary+(omitted?' · '+t('Some unverified notes were omitted.'):''):permitted(courseId)?(summary?`${t('AI course analysis')} · ${summary}${live}${problem?' · '+problem:''}`:t('AI will organize the course once local indexing finishes.')):'';
    if(notice.textContent!==noticeText)notice.textContent=noticeText;
    notice.hidden=!noticeText;
    const progressWrap=get('lesson-course-progress-wrap'), progressBar=get('lesson-course-progress');
    if(progressWrap){
      progressWrap.hidden=!noticeText;
      progressWrap.dataset.state=ready?'ready':courseRunning?'running':'idle';
    }
    if(progressBar){
      const totalAnalyzable=Math.max(1,files.length-unextractable);
      progressBar.max=totalAnalyzable;
      progressBar.value=finished;
      progressBar.hidden=!(permitted(courseId)&&indexed.length>0&&!ready);
    }
    nodes['lesson-auto-stop'].hidden=!permitted(courseId);
    nodes['lesson-outline-start'].hidden=Boolean(permitted(courseId)&&(ready&&!problem||courseRunning));
    nodes['lesson-outline-start'].disabled=!indexed.length||courseRunning;
    nodes['lesson-outline-start'].textContent=t(!permitted(courseId)?'Enable course AI':problem?'Retry incomplete analysis':ready?'Course analysis ready':'Continue course analysis');
    if(permitted(courseId)&&ready&&!problem)nodes['lesson-outline-start'].disabled=true;
    const outlineCta=get('lesson-outline-ai-cta');
    if(outlineCta){
      outlineCta.hidden=Boolean(permitted(courseId)||!indexed.length||courseRunning);
      outlineCta.disabled=!indexed.length||courseRunning;
    }
    const allGroups = groupLessons(files, read);
    if (allGroups.length && expandedGroups.size === 0) expandedGroups.add(groupKey(allGroups[0]));
    for(const group of allGroups) {
      const li=node('li');li.className='lesson-group v10-group';const key=groupKey(group);
      const gTopics=groupTopics(group);
      const gDone=gTopics.filter(({file,topic})=>read(file).done.includes(topicIdentity(topic))).length;
      const heading=action(group.number===null?t('Other materials'):`${t('Lesson {number}').replace('{number}',group.number)}${group.title?' · '+group.title:''}`,()=>{if(expandedGroups.has(key))expandedGroups.delete(key);else {expandedGroups.clear();expandedGroups.add(key);}renderOutline();});
      heading.className='v10-group-toggle';heading.setAttribute('aria-expanded',String(expandedGroups.has(key)));
      if(gTopics.length)heading.dataset.progress=`${gDone}/${gTopics.length}`;
      li.append(heading);
      const materials=node('ul');materials.hidden=!expandedGroups.has(key);
      if(!materials.hidden){for(const {file,info,kind} of group.materials){
        const row=node('li');row.className='v10-tree-material';row.append(node('small',`${kind==='lecture'?t('Lecture'):kind==='lab'?t('Lab'):kind==='exercise'?t('Practice'):t('Material')} · ${info.title||file.fileName}`));
        const topics=visibleTopics(info);
        for(const topic of topics){const studied=info.done.includes(topicIdentity(topic));const button=action(`${studied?'✓':'○'}  ${localTopic(topic).title}`,()=>{choose(file,topic);nodes['lesson-outline'].querySelector?.('.v10-tree-topic[aria-current=true]')?.focus();});button.className='v10-tree-topic';button.setAttribute('aria-current',String(!practice&&activeFile()&&fileIdentity(activeFile())===fileIdentity(file)&&activeTopic&&topicIdentity(activeTopic)===topicIdentity(topic)));row.append(button);}
        if(!topics.length){
          const acts=node('div'); acts.className='v10-tree-material-actions';
          acts.append(action(t('Original material'),()=>openOriginal(file)));
          if(isFileRunning(file)){
            const pill=node('span',t('Analyzing…')); pill.className='outline-status-pill'; pill.dataset.state='analyzing';
            acts.append(pill);
          }else if(permitted(courseId)&&file.status==='indexed'&&!isComplete(info)&&!failure(file)){
            const pri=action(t('Analyze first'),()=>{priorityFileKey=fileIdentity(file);return startAnalysis(file);});
            pri.className='secondary outline-prioritize-btn';
            acts.append(pri);
          }
          row.append(acts);
        }
        materials.append(row);
      }
      if(groupTopics(group).length){const item=node('li');item.append(action(t('Lesson practice'),()=>openPractice(group)));item.className='v10-tree-practice';materials.append(item);}}
      li.append(materials);host.append(li);
    }
    const news=nodes['lesson-whats-new'];news.replaceChildren();
    const recent=indexed.filter(f=>isComplete(read(f))).sort((a,b)=>read(b).updatedAt-read(a).updatedAt).slice(0,3);
    news.hidden=!recent.length;
    if(recent.length){
      news.append(node('h3',t('Recently analyzed')));
      for(const file of recent){
        const item=node('div');
        const aiTitle=(read(file).title||'').trim();
        const baseName=file.fileName.replace(/\.[^.]+$/u,'').trim();
        item.append(action(aiTitle||file.fileName,()=>newSelection(file,false)));
        if(aiTitle && aiTitle.toLowerCase()!==baseName.toLowerCase() && aiTitle.toLowerCase()!==file.fileName.toLowerCase()){
          item.append(node('small',file.fileName));
        }
        news.append(item);
      }
    }
  }
  function openPractice(group){
    const scope=getScope(), key=practiceKey(scope.map.materialRevision,group,language());
    const record=cached(scope.courseId)?.practices.get(key);
    discussion=null;
    practice={courseId:scope.courseId,key,group,focusTopic:null,record:record||null,index:record?.index||0,error:'',errorReason:'',input:null};
    if(group.number===COURSE_REVIEW){render();return;}
    expandedGroups.add(groupKey(group));onKnowledge();render();renderOutline();
  }
  const practiceCurrent=p=>{
    const scope=activeScope(p.courseId);
    if(practice!==p||!scope)return false;
    const inline=p.group.number===COURSE_REVIEW;
    return scope.view===(inline?'progress':'study')
      && practiceKey(scope.map.materialRevision,inline?coursePracticeGroup():p.group,language())===p.key;
  };
  async function storePractice(p,record){
    if(deleted.has(p.courseId)||!practiceCurrent(p))return false;
    await storage.put(p.courseId,'practice-v10',p.key,record);
    if(deleted.has(p.courseId))return false;
    cached(p.courseId)?.practices.set(p.key,record);p.record=record;return true;
  }
  async function requestPractice(p,question,assessment,topic=null,lesson=null){
    const isCurrent=p.isCurrent??(()=>practiceCurrent(p));
    const update=p.isCurrent?()=>{}:render;
    if(!isCurrent()||practiceBusy.has(p.courseId)||!await authorize(p.courseId)||!isCurrent()||practiceBusy.has(p.courseId))return {status:'cancelled'};
    if(needsInvite()){nodes['lesson-bot'].open=true;p.errorReason='invite';p.error=textStatus('invite');update();return {status:'error',reason:'invite'};}
    const controller=new AbortController();practiceBusy.set(p.courseId,controller);p.error='';p.errorReason='';update();
    try{
      const outcome=await locked(`lectureshelf-chat:${p.courseId}`,async()=>{
        const rows=await storage.load(p.courseId);if(!rows.some(r=>r.type==='permission'&&r.id==='full-text-v6'&&r.value==='auto')||!isCurrent()||controller.signal.aborted)return {status:'cancelled'};
        const scope=getScope(), allowed=p.group&&new Set(p.group.materials.map(({file})=>fileIdentity(file)));
        const files=scope.map.files.filter(f=>(!allowed||allowed.has(fileIdentity(f)))&&f.status==='indexed'&&(!topic?.ref||fileIdentity(f)===fileIdentity(topic.ref)));
        const fullPassages=(await Promise.all(files.map(f=>loadPages(f)))).flatMap(x=>x.pages||[]);
        if(!isCurrent()||controller.signal.aborted)return {status:'cancelled'};
        const context={map:{...scope.map,files},courseName:scope.courseName,language:scope.language,question,fullPassages};
        const draft=lesson ? lessonPracticeDraft({...context,...lesson})
          : practiceFollowupDraft({...context,topic,assessment});
        if(!draft)return {status:'error',reason:'no_practice_sources'};
        const timeout=AbortSignal.timeout(55000);
        try{
          return await sendCourseAI(draft,invite(),{signal:AbortSignal.any([controller.signal,timeout])});
        }catch{
          return {status:'error',reason:controller.signal.aborted?'cancelled':timeout.aborted?'timeout':'network'};
        }
      });
      if(outcome===false)return {status:'error',reason:'busy'};
      if(!isCurrent()||controller.signal.aborted)return {status:'cancelled'};
      return outcome||{status:'cancelled'};
    }catch{return {status:'error',reason:controller.signal.aborted?'cancelled':'network'};}finally{practiceBusy.delete(p.courseId);if(isCurrent())update();}
  }
  async function generatePractice(p){
    if(!practiceCurrent(p)||p.generating||practiceBusy.has(p.courseId))return;
    p.generating=true;
    p.error='';p.errorReason='';render();
    try {
      const inline=p.group.number===COURSE_REVIEW;
      const currentGroup=inline?coursePracticeGroup():groups().find(group=>groupKey(group)===groupKey(p.group))??p.group;
      const topics=practiceTopics(currentGroup);
      const focus=p.focusTopic && topics.find(({file,topic})=>fileIdentity(file)===fileIdentity(p.focusTopic.file)
        && topicIdentity(topic)===topicIdentity(p.focusTopic.topic));
      if(p.focusTopic&&!focus){p.errorReason='no_practice_sources';p.error=textStatus(p.errorReason);return;}
      const targetTopics=(focus?[focus]:topics).map(({topic})=>topic);
      const materialKinds=new Map(currentGroup.materials.map(({file,kind})=>[fileIdentity(file),kind]));
      const run=fallback=>{
        const synthesis=inline?' Sample across this course rather than a single lesson. Connect two supplied core concepts when the sources support it.':'';
        return requestPractice(p,lessonPracticePrompt(language(),Boolean(focus),fallback)+synthesis,'lesson-practice',focus?.topic??null,
          {topics:targetTopics,fallback,materialKinds,courseSample:inline?(p.record?(p.record.previous?.length ?? 0)+1:0):null});
      };
      let result=await run(false);
      if(!practiceCurrent(p)||result?.status==='cancelled')return;
      const verifiedQuestions=response=>parsePractice(response)?.filter(q=>currentRef(q.ref)&&practiceLanguageMatches(q,language()));
      let questions=verifiedQuestions(result);
      if(!questions?.length&&(result?.status==='ready'||retryablePracticeResponse(result?.reason))){
        result=await run(true);
        if(!practiceCurrent(p)||result?.status==='cancelled')return;
        questions=verifiedQuestions(result);
      }
      if(!questions?.length){
        p.errorReason=result?.status==='ready'?'invalid_response':result?.reason||'disabled';
        p.error=result?.status==='ready'?t('Could not generate verified questions. Retry.'):textStatus(p.errorReason);
        return;
      }
      const record={id:crypto.randomUUID(),questions,answers:{},index:0,createdAt:Date.now(),previous:p.record?[...(p.record.previous||[]),{...p.record,previous:undefined}]:[]};
      if(await storePractice(p,record)){p.index=0;p.input=null;}
    }catch{p.error=t('Could not save practice.');}
    finally{p.generating=false;if(practiceCurrent(p))render();}
  }
  async function submitPractice(p,q){
    if(!practiceCurrent(p)||p.record.answers[q.id]||p.saving)return;
    const input=p.input, status=gradeObjective(q,input)||(q.kind==='short_answer'&&isUnansweredPractice(input)?'incorrect':null);
    if(q.kind==='short_answer'?!String(input||'').trim():!status)return;
    p.saving=true;
    try{await storePractice(p,{...p.record,answers:{...p.record.answers,[q.id]:{input,status:status||'pending',createdAt:Date.now()}}});p.input=null;}catch{p.error=t('Could not save practice.');}finally{p.saving=false;render();}
    if(q.kind==='short_answer'&&p.record.answers[q.id]?.status==='pending')await scorePractice(p,q);
  }
  async function scorePractice(p,q){
    const a=p.record.answers[q.id];
    if(!practiceCurrent(p)||p.scoring||p.retesting||!a||!['pending','uncertain','ungraded'].includes(a.status))return;
    p.scoring=true;p.error='';p.errorReason='';render();
    try {
      let grade;
      if (isUnansweredPractice(a.input)) grade={status:'incorrect'};
      else {
        const question=gradePrompt(language(),q,a.input);
        const verifiedGrade=result=>{
          const grade=parseGrade(result);
          return grade&&assistantLanguageMatches(grade.feedback,language())?grade:null;
        };
        const result=await followupPractice(p,question,'grade',q,verifiedGrade);
        if(!practiceCurrent(p))return;
        grade=verifiedGrade(result);
        if(!grade?.sources.some(({ref})=>currentRef(ref)&&fileIdentity(ref)===fileIdentity(q.ref)&&ref.kind===q.ref.kind&&ref.number===q.ref.number)){
          p.errorReason=result?.reason||(result?.status==='cancelled'?'cancelled':'invalid_response');
          p.error=t('Scoring could not be verified. Your answer was saved. Retry scoring or continue.');
          grade={status:'ungraded',feedback:undefined,sources:undefined};
        }
      }
      await storePractice(p,{...p.record,answers:{...p.record.answers,[q.id]:{...a,...grade}}});
    } catch {p.error=t('Could not save practice.');}
    finally {p.scoring=false;if(practiceCurrent(p))render();}
  }
  async function followupPractice(p,question,assessment,original,validate=null) {
    const topic={title:original.prompt,ref:original.ref,quote:original.quote};
    let result=await requestPractice(p,question,assessment,topic);
    if((p.isCurrent?p.isCurrent():practiceCurrent(p))&&(retryablePracticeResponse(result?.reason)||(validate&&result?.status==='ready'&&!validate(result)))){
      const reminder=assessment==='variant'?' Use a different example from the original. Return exactly one question in the result array.'
        :' Return one JSON object with result containing status, feedback and sourceId. Keep the status enum in English: correct, partial, incorrect, or uncertain. Use sourceId s1 and localize only the feedback.';
      result=await requestPractice(p,question+reminder,assessment,topic);
    }
    return result;
  }
  async function retest(p, original) {
    if (!practiceCurrent(p) || p.saving || p.scoring || p.retesting || practiceBusy.has(p.courseId)) return;
    if (p.record.questions.some(question=>question.variantOf===original.id)) return;
    p.retesting=true;p.error='';p.errorReason='';render();
    try {
      const question=practicePrompt(language(),original.prompt,original);
      const selectVariant=result=>{
        const variant=verifiedVariant(p.record.questions,original,result);
        return variant&&practiceLanguageMatches(variant,language())?variant:null;
      };
      const result=await followupPractice(p,question,'variant',original,selectVariant);
      if (!practiceCurrent(p) || result?.status === 'cancelled') return;
      if (result?.status !== 'ready') { p.errorReason=result?.reason||'disabled';p.error=textStatus(p.errorReason);return; }
      const variant=selectVariant(result);
      if (!variant || !currentRef(variant.ref)) { p.errorReason='invalid_response';p.error=t('Could not generate a verified variant. Retry.');return; }
      await storePractice(p,{...p.record,questions:[...p.record.questions,variant],index:p.index});
    }catch{p.error=t('Could not save practice.');}finally{p.retesting=false;if(practiceCurrent(p))render();}
  }
  function continueAfterPractice(p) {
    const list=groups();
    const current=list.findIndex(group=>groupKey(group)===groupKey(p.group));
    const next=list.slice(current+1).flatMap(groupTopics)[0];
    if(next)choose(next.file,next.topic);
  }
  function renderPractice(host=nodes['lesson-detail']){
    const p=practice, inline=p.group.number===COURSE_REVIEW, busy=p.generating||p.scoring||p.retesting||practiceBusy.has(p.courseId);
    if(!inline){
      nodes['lesson-title'].textContent=t('Lesson practice');
      nodes['lesson-intro'].textContent=p.group.title||t('Other materials');
      for(const id of ['lesson-run','lesson-original','lesson-knowledge','lesson-ask-material'])nodes[id].hidden=true;
    }
    const panel=node('article');panel.className='v10-practice';host.append(panel);
    if(p.error){
      const box=node('div');box.className='practice-error';box.setAttribute('role','alert');
      box.append(node('p',p.error));
      if(onOpenAISettings && ['network','local_session','disabled','missing_secret','invite','provider_auth'].includes(p.errorReason)){
        const btn=action(t('AI settings'),()=>onOpenAISettings());
        btn.className='secondary';
        box.append(btn);
      }
      panel.append(box);
    }
    const renderScopeBar=()=>{
      if(inline)return;
      const topics=practiceTopics(groups().find(group=>groupKey(group)===groupKey(p.group))??p.group);
      if(topics.length<=1)return;
      const bar=node('div');bar.className='practice-focus-bar';
      const label=node('span',t('Practice scope'));label.className='practice-focus-label';
      bar.append(label);
      const isAll=!p.focusTopic;
      const allBtn=action(t('All core topics'),()=>{p.focusTopic=null;render();});
      allBtn.disabled=busy;allBtn.className='secondary practice-focus-pill';allBtn.setAttribute('aria-pressed',String(isAll));
      bar.append(allBtn);
      for(const entry of topics){
        const activeFocus=Boolean(p.focusTopic&&fileIdentity(p.focusTopic.file)===fileIdentity(entry.file)&&topicIdentity(p.focusTopic.topic)===topicIdentity(entry.topic));
        const pill=action(localTopic(entry.topic).title,()=>{p.focusTopic=entry;render();});
        pill.disabled=busy;pill.className='secondary practice-focus-pill';pill.setAttribute('aria-pressed',String(activeFocus));
        bar.append(pill);
      }
      panel.append(bar);
    };
    if(busy)panel.append(node('p',t('Thinking…')));
    if(practiceBusy.has(p.courseId))panel.append(action(t('Stop'),()=>practiceBusy.get(p.courseId)?.abort()));
    if(!p.record){panel.append(node('h3',t('Test your understanding')),node('p',t(inline?'Each set samples core topics from this course.':'Practice samples the lesson’s core concepts. New examples stay within those concepts.')));renderScopeBar();const start=action(t('Generate practice'),()=>generatePractice(p));start.disabled=busy;start.className='primary';panel.append(start);return;}
    const q=p.record.questions[p.index],a=q&&p.record.answers[q.id];
    if(!q){panel.append(node('h3',t('Practice complete')),node('p',`${Object.values(p.record.answers).filter(a=>a.status==='correct').length}/${p.record.questions.length} ${t('Correct answers')}`));for(const question of p.record.questions){const a=p.record.answers[question.id];const line=action(`${a?.status==='correct'?'✓':'○'} ${question.prompt}`,()=>{p.index=p.record.questions.indexOf(question);render();});panel.append(line);}renderScopeBar();const retry=action(t('New practice'),()=>generatePractice(p));retry.disabled=busy;panel.append(retry);const upcoming=groups().slice(groups().findIndex(group=>groupKey(group)===groupKey(p.group))+1).some(group=>groupTopics(group).length);if(!inline&&upcoming)panel.append(action(t('Continue to next lesson'),()=>continueAfterPractice(p)));return;}
    panel.append(node('small',`${p.index+1} / ${p.record.questions.length}`),node('h3',q.prompt));
    if(!a){
      if(q.kind==='short_answer'){const field=node('textarea');field.rows=4;field.maxLength=900;field.value=p.input||'';field.addEventListener('input',()=>{p.input=field.value;});panel.append(field);}
      else for(const [value,label] of (q.kind==='true_false'?[[true,t('True')],[false,t('False')]]:q.options.map((x,i)=>[i,x]))){const option=action(label,()=>{p.input=value;render();});option.className='secondary v10-option';option.setAttribute('aria-pressed',String(p.input===value));panel.append(option);}
      const submit=action(t('Check answer'),()=>submitPractice(p,q));submit.disabled=busy||p.saving;submit.className='primary';panel.append(submit);
    }else{
      panel.append(node('p',`${t('Your answer')}: ${q.kind==='single_choice'?q.options[a.input]:q.kind==='true_false'?t(a.input?'True':'False'):a.input}`),node('h4',t(({correct:'Correct.',incorrect:'Try again.',partial:'Partially correct',uncertain:'Score uncertain',pending:'Awaiting score',ungraded:'Not graded'})[a.status]||'Awaiting score')));
      if(a.status!=='pending'&&a.status!=='ungraded'){panel.append(node('p',q.kind==='single_choice'?q.options[q.answer]:q.kind==='true_false'?t(q.answer?'True':'False'):q.answer),node('p',a.feedback||q.explanation),cite(q.ref,()=>{if(!activeScope(p.courseId))return;if(inline)onReturnToReview();openPractice(p.group);practice.index=p.index;render();},shortPracticeQuote(q.quote,true)));}
      if(['pending','uncertain','ungraded'].includes(a.status)){const score=action(t('Retry score'),()=>scorePractice(p,q));score.disabled=busy;panel.append(score);}
      if(['incorrect','partial'].includes(a.status)){
        const diagnose=action(t('Discuss my reasoning with AI'),()=>{
          const file=getScope().map.files.find(f=>fileIdentity(f)===fileIdentity(q.ref));
          if(!practiceCurrent(p)||!file||!currentRef(q.ref))return;
          selected=file;botMode='course';chatScope='material';
          discussion={id:q.id,key:p.key,title:q.prompt,ref:q.ref,explanation:shortPracticeQuote(q.quote,true)};
          nodes['lesson-bot'].open=true;render();nodes['lesson-bot-question'].focus?.();
        });
        diagnose.disabled=busy;panel.append(diagnose);
        if(!q.variantOf){
          if(p.record.questions.some(question=>question.variantOf===q.id)){
            const added=node('p',t('A similar question was added to the end.'));added.setAttribute('role','status');panel.append(added);
          }else{
            const variant=action(t('Try a similar question'),()=>retest(p,q));variant.disabled=busy;panel.append(variant);
          }
        }
      }
      const next=action(t('Next question'),async()=>{if(p.saving)return;p.saving=true;try{const following=p.record.questions.findIndex((question,index)=>index>p.index&&!p.record.answers[question.id]);const remaining=p.record.questions.findIndex(question=>!p.record.answers[question.id]);const index=following>=0?following:remaining>=0?remaining:p.record.questions.length;await storePractice(p,{...p.record,index});p.index=index;p.input=null;p.error='';p.errorReason='';}catch{p.error=t('Could not save practice.');}finally{p.saving=false;render();}});next.className='primary';next.disabled=busy||Boolean(p.saving);panel.append(next);
    }
    if(p.index>0){panel.append(action(t('Previous question'),()=>{p.index--;p.input=null;render();}));}
  }
  function renderMixedReview() {
    const {courseId,map,view}=getScope();
    reviewPracticeHost.replaceChildren();
    if(!map||map.courseId!==courseId||view!=='progress')return;
    if(practice?.group.number===COURSE_REVIEW&&practiceCurrent(practice)){
      renderPractice(reviewPracticeHost);
      return;
    }
    const group=coursePracticeGroup();
    if(!group.materials.length)return;
    const key=practiceKey(map.materialRevision,group,language());
    const saved=cached(courseId)?.practices.has(key);
    const start=action(t(saved?'Continue mixed review':'Start mixed review'),async()=>{
      if(!activeScope(courseId)||getScope().view!=='progress')return;
      openPractice(coursePracticeGroup());
      const current=practice;
      if(!current.record)await generatePractice(current);
    });
    start.className='primary';reviewPracticeHost.append(start);
  }

  function renderReviewQuestion(host,map,card,q,isCurrent) {
    const row=node('details');row.append(node('summary',q.prompt));host.append(row);
    const feedback=node('p');feedback.setAttribute('role','status');
    const source=node('details');
    source.append(node('summary',t('Review source excerpt')),node('p',shortPracticeQuote(q.quote,true)),
      node('small',q.ref.fileName+' · '+locationText(q.ref)));
    let input=null, attemptId=crypto.randomUUID();
    const check=action(t('Check answer'),async()=>{
      if(!isCurrent()||check.disabled||input===null||input==='')return;
      check.disabled=true;feedback.textContent='';
      try{
        let grade;
        if(q.kind==='short_answer'&&!isUnansweredPractice(input)){
          feedback.textContent=t('Thinking…');
          const context={courseId:map.courseId,isCurrent};
          const select=result=>{
            const grade=parseGrade(result);
            return grade&&assistantLanguageMatches(grade.feedback,language())?grade:null;
          };
          const result=await followupPractice(context,gradePrompt(language(),q,input),'grade',q,select);
          if(!isCurrent())return;
          grade=select(result);
          if(!grade){
            feedback.textContent=result.reason?textStatus(result.reason):t('Review scoring unavailable. Your answer is still here.');
            return;
          }
        }
        if(!isCurrent()||!currentRef(q.ref))return;
        const {status}=await courseReview.submit(map,{cardId:card.id,questionId:q.id,attemptId,input,grade});
        if(!['correct','incorrect','partial'].includes(status)){feedback.textContent=t('Review scoring unavailable. Your answer is still here.');return;}
        const answer=q.kind==='true_false'?t(q.answer?'True':'False'):q.kind==='single_choice'?q.options[q.answer]:q.answer;
        feedback.textContent=`${t({correct:'Correct.',incorrect:'Try again.',partial:'Partially correct'}[status])} ${t('Reference answer')}: ${answer}. ${grade?.feedback??q.explanation}`;
        attemptId=crypto.randomUUID();
      }catch{feedback.textContent=t('Could not save practice.');}
      finally{check.disabled=false;}
    });
    if(q.kind==='short_answer'){
      const field=node('textarea');field.rows=3;field.maxLength=900;field.setAttribute('aria-label',t('Your answer'));
      field.addEventListener('input',()=>{input=field.value.trim();});row.append(field);
    }else{
      const options=q.kind==='true_false'?[[true,t('True')],[false,t('False')]]:q.options.map((option,index)=>[index,option]);
      const buttons=options.map(([value,label])=>{
        const button=action(label,()=>{if(check.disabled)return;input=value;for(const option of buttons)option.setAttribute('aria-pressed',String(option===button));});
        button.setAttribute('aria-pressed','false');return button;
      });
      row.append(...buttons);
    }
    row.append(check,feedback,source);
    return row;
  }

  function renderReview(host,map,lessons,renderId) {
    const panel=node('div'),controls=node('div');
    controls.className='practice-focus-bar';
    let session=0;
    const viewIsCurrent=()=>progressRender===renderId&&getScope().view==='progress'&&activeScope(map.courseId)?.map.materialRevision===map.materialRevision;
    const tabs=[['topics','Review weak topics'],['questions','Review mistakes and similar questions']];
    const buttons=tabs.map(([key,label])=>action(t(label),()=>{
      reviewTab=key;return populate();
    }));
    for(const button of buttons)button.className='secondary practice-focus-pill';
    controls.append(...buttons);host.append(controls,panel);
    async function populate(){
      const id=++session,lang=language();
      const isCurrent=()=>viewIsCurrent()&&session===id&&language()===lang;
      buttons.forEach((button,index)=>button.setAttribute('aria-pressed',String(tabs[index][0]===reviewTab)));
      panel.replaceChildren(node('p',t('Loading review…')));
      try{
        const {cards,dueCount,nextDueAt,otherLanguageDue,weakSources}=await courseReview.queue(map,{language:lang,includePast:true,limit:Infinity});
        if(!isCurrent())return;
        panel.replaceChildren();
        if(reviewTab==='topics'){
          const topics=lessons.flatMap(([file,info])=>practiceTopics({materials:[{file,info}]}).map(({topic})=>{
            const missed=weakSources.some(({ref,quote})=>fileIdentity(ref)===fileIdentity(topic.ref)&&ref.kind===topic.ref.kind&&ref.number===topic.ref.number
              && (quote===topic.quote||quote?.includes(topic.quote)||topic.quote?.includes(quote)));
            return {file,topic,missed,unread:!info.done.includes(topicIdentity(topic))};
          })).filter(item=>item.missed||item.unread).sort((left,right)=>Number(right.missed)-Number(left.missed));
          if(!topics.length)panel.append(node('p',t('No weak or unstudied topics to review yet.')));
          for(const {file,topic,missed} of topics){
            const text=localTopic(topic);
            const row=node('details');row.append(node('summary',text.title),
              node('small',t(missed?'Linked to a missed answer':'Not marked as studied')),node('small',file.fileName));
            rich(row,text.explanation);
            panel.append(row);
          }
          return;
        }
        panel.append(node('p',dueCount?t('{count} questions due').replace('{count}',dueCount):nextDueAt
          ? `${t('Next review')} · ${new Intl.DateTimeFormat(lang,{dateStyle:'medium'}).format(nextDueAt)}`
          : t('Missed questions will appear here after practice.')));
        if(otherLanguageDue)panel.append(node('p',t('Switch languages to review {count} additional saved questions.').replace('{count}',otherLanguageDue)));
        for(const card of cards){
          const q=card.question;
          const row=renderReviewQuestion(panel,map,card,q,isCurrent);
          const variants=node('div');
          row.append(variants);
          if(card.alternative&&card.alternative.id!==q.id){
            renderReviewQuestion(variants,map,card,card.alternative,isCurrent).open=false;
            continue;
          }
          const feedback=node('p');feedback.setAttribute('role','status');
          const make=action(t('Try a similar question'),async()=>{
            if(make.disabled||!isCurrent())return;
            make.disabled=true;feedback.textContent=t('Thinking…');
            try{
              const context={courseId:map.courseId,isCurrent};
              const select=result=>{
                const candidate=verifiedVariant([q],q,result);
                return candidate&&practiceLanguageMatches(candidate,lang)?candidate:null;
              };
              const result=await followupPractice(context,practicePrompt(lang,q.prompt,q),'variant',q,select);
              if(!isCurrent())return;
              const variant=select(result);
              if(!variant){feedback.textContent=result.reason?textStatus(result.reason):t('Could not generate a verified variant. Retry.');return;}
              const saved=await courseReview.saveVariant(map,{cardId:card.id,language:lang,question:variant});
              if(!isCurrent())return;
              if(!saved){feedback.textContent=t('Could not save practice.');return;}
              variants.replaceChildren();
              renderReviewQuestion(variants,map,card,saved,isCurrent).open=true;
            }catch{feedback.textContent=t('Could not save practice.');}
            finally{make.disabled=false;}
          });
          variants.append(make,feedback);
        }
      } catch {
        if(isCurrent())panel.replaceChildren(node('p',t('Could not load review.')));
      }
    }
    void populate();
  }

  function renderProgress() {
    const renderId=++progressRender;
    const {map,courseId}=getScope(),host=nodes['lesson-progress'];
    reviewPracticeHost=null;
    host.replaceChildren();if(!map||map.courseId!==courseId)return;
    const lessons=map.files.map(file=>{const lesson=read(file);return [file,{...lesson,topics:visibleTopics(lesson)}];}).filter(([,l])=>l.topics.length);
    if(getScope().view==='progress'){
      if(coursePracticeGroup().materials.length){
        const mixed=node('section');mixed.append(node('h3',t('Recent mixed review')));
        reviewPracticeHost=node('div');mixed.append(reviewPracticeHost);host.append(mixed);
        renderMixedReview();
      }
      const review=node('section');review.className='v10-practice';review.append(node('h3',t('Review')));host.append(review);
      renderReview(review,map,lessons,renderId);
    }
    const total=lessons.reduce((sum,[,l])=>sum+l.topics.length,0),done=lessons.reduce((sum,[,l])=>sum+l.topics.filter(k=>l.done.includes(topicIdentity(k))).length,0);
    host.append(node('p',total?t('{count}/{total} AI topics studied.').replace('{count}',done).replace('{total}',total):t('Analyze a material to start tracking your knowledge points.')));
    if(total){const meter=node('progress');meter.value=done;meter.max=total;meter.setAttribute('aria-label',t('AI topic progress'));host.append(meter,node('p',Math.round(100*done/total)+'%'));}
    for(const [file,lesson] of lessons){
      const list=node('ul');list.className='progress-topic-list';
      for(const topic of lesson.topics){
        const studied=lesson.done.includes(topicIdentity(topic));
        const li=node('li');li.dataset.studied=String(studied);
        const btn=action(`${studied?'✓ ':'○ '}${localTopic(topic).title}`,()=>{if(onOpenTopic)onOpenTopic(file,topic);else choose(file,topic);});
        btn.className='secondary progress-topic-btn';
        li.append(btn);
        list.append(li);
      }
      host.append(node('h3',lesson.title||file.fileName),list);
    }
    const currentGroups=groups();
    let hasPracticeRecords=false;
    for(const [key,record] of cached(courseId)?.practices||[]){
      const recordLanguage=JSON.parse(key).at(-1);
      if(recordLanguage!==language())continue;
      const group=currentGroups.find(g=>practiceKey(map.materialRevision,g,recordLanguage)===key);
      if(!group)continue;
      const answers=Object.values(record.answers);
      const verified=answers.filter(a=>['correct','partial','incorrect'].includes(a.status));
      if(!answers.length) continue;
      if(verified.length>0) hasPracticeRecords=true;
      host.append(node('h3',`${t('Lesson practice')} · ${group.title||group.number}`));
      host.append(node('p',t('{correct}/{total} graded answers correct').replace('{correct}',verified.filter(a=>a.status==='correct').length).replace('{total}',verified.length)));
      if(answers.length>verified.length) host.append(node('p',`${answers.length-verified.length} · ${t('Awaiting score')}`));
    }
    const weak=lessons.flatMap(([file,lesson])=>lesson.quiz.filter(q=>lesson.quizAnswers?.[q.question]!==undefined&&lesson.quizAnswers[q.question]!==q.correct).map(q=>({file,q})));
    if(weak.length){host.append(node('h3',t('Review missed questions')));for(const {q} of weak){const row=node('details');row.append(node('summary',q.question),node('p',q.explanation));host.append(row);}}
    const exportBtn=get('progress-export-sheet');
    if(exportBtn)exportBtn.hidden=!(total>0||hasPracticeRecords);
  }
  function buildStudySheet(){
    const scope=getScope(),{map,courseId}=scope;
    if(!courseId||map?.courseId!==courseId)return '';
    const allGroups=groups();
    const lessons=map.files.map(file=>{const lesson=read(file);return [file,{...lesson,topics:visibleTopics(lesson)}];}).filter(([,l])=>l.topics.length);
    const total=lessons.reduce((sum,[,l])=>sum+l.topics.length,0);
    const done=lessons.reduce((sum,[,l])=>sum+l.topics.filter(k=>l.done.includes(topicIdentity(k))).length,0);
    const lines=[`# ${scope.courseName||t('Course')} — Study Sheet`,'',`${done}/${total} AI topics studied.`,''];
    for(const group of allGroups){
      const items=groupTopics(group);
      if(!items.length)continue;
      const gHeading=group.number===null?t('Other materials'):`${t('Lesson {number}').replace('{number}',group.number)}${group.title?' · '+group.title:''}`;
      lines.push(`## ${gHeading}`,'');
      for(const {file,topic} of items){
        const studied=read(file).done.includes(topicIdentity(topic));
        const info=localTopic(topic);
        const explanation=info.explanation||info.summary||'';
        lines.push(`- [${studied?'x':' '}] **${info.title}**`);
        if(explanation)lines.push(`  ${explanation}`);
        if(topic.ref)lines.push(`  Source: ${file.fileName} · ${locationText(topic.ref)}`);
        if(topic.quote)lines.push(`  > ${String(topic.quote).replace(/\s+/g,' ').trim()}`);
        lines.push('');
      }
    }
    const missed=[];
    for(const [key,record] of cached(courseId)?.practices||[]){
      const recordLanguage=JSON.parse(key).at(-1);
      const group=allGroups.find(g=>practiceKey(map.materialRevision,g,recordLanguage)===key);
      if(!group)continue;
      for(const q of record.questions||[]){
        const a=record.answers?.[q.id];
        if(a&&['incorrect','partial'].includes(a.status))missed.push(q);
      }
    }
    if(missed.length){
      lines.push('## Missed Practice Questions','');
      for(const q of missed){
        const expected=q.kind==='single_choice'?q.options[q.answer]:q.kind==='true_false'?t(q.answer?'True':'False'):q.answer;
        lines.push(`- **${q.prompt}**`);
        if(expected!==undefined)lines.push(`  Expected: ${expected}`);
        if(q.explanation)lines.push(`  ${q.explanation}`);
        if(q.ref)lines.push(`  Source: ${q.ref.fileName||''} · ${locationText(q.ref)}`);
        lines.push('');
      }
    }
    return lines.join('\n').trim()+'\n';
  }
  function pickNextFile(courseId, map, consume = false) {
    const eligible = orderedAnalysisFiles(map.files, read).filter(f => f.status === 'indexed' && !isComplete(read(f)) && !failure(f) && !activeJobs.has(fileIdentity(f)));
    if (!eligible.length) return null;
    if (priorityFileKey) {
      const hit = eligible.find(f => fileIdentity(f) === priorityFileKey);
      if (hit) { if (consume) priorityFileKey = null; return hit; }
    }
    return eligible[0];
  }
  function schedule() {
    const {courseId,map}=getScope();
    if(!courseId||map?.courseId!==courseId||deleted.has(courseId))return;
    if(!cached(courseId)){if(!waiting.has(courseId)&&!loading.has(courseId))void hydrate(courseId).then(data=>{if(data)schedule();});return;}
    if(!permitted(courseId)||waiting.has(courseId)||courseJobs(courseId).length>=MAX_CONCURRENT||timer)return;
    if(!pickNextFile(courseId,map,false))return;
    timer=setTimeout(()=>{
      timer=null;
      const scope=getScope();
      if(!scope.courseId||scope.map?.courseId!==scope.courseId||!permitted(scope.courseId)||waiting.has(scope.courseId))return;
      while(courseJobs(scope.courseId).length<MAX_CONCURRENT){
        const nextFile=pickNextFile(scope.courseId,scope.map,true);
        if(!nextFile)break;
        void analyzeFile(nextFile);
      }
    },120);timer.unref?.();
  }
  async function locked(name, run) {
    if(globalThis.navigator?.locks?.request)return navigator.locks.request(name,{ifAvailable:true},lock=>lock?run():false);
    return run();
  }
  function pause(ms,signal) {
    return new Promise(resolve=>{if(signal.aborted)return resolve();const finish=()=>{clearTimeout(handle);signal.removeEventListener('abort',finish);resolve();};const handle=setTimeout(finish,ms);signal.addEventListener('abort',finish,{once:true});});
  }
  async function analyzeFile(file) {
    const scope=getScope(),{courseId,map}=scope;
    if(!file||!courseId||map?.courseId!==courseId||!permitted(courseId)||waiting.has(courseId))return;
    const fKey=fileIdentity(file);
    if(activeJobs.has(fKey)||file.status!=='indexed'||isComplete(read(file)))return;
    if(needsInvite()){waiting.set(courseId,'invite');notify(courseId);return;}
    const controller=new AbortController(),job={courseId,fileKey:fKey,fileName:file.fileName,controller,retrying:false};
    activeJobs.set(fKey,job);notify(courseId);
    try {
      const outcome=await locked(`lectureshelf-analysis:${courseId}:${fKey}`,async()=>{
        // Refresh the exact saved checkpoint under the per-file cross-tab lock.
        const rows=await storage.load(courseId);
        if(deleted.has(courseId)||controller.signal.aborted||!permitted(courseId))return true;
        if(!rows.some(r=>r.type==='permission'&&r.id==='full-text-v6'&&r.value==='auto')) {cached(courseId).permission=null;return true;}
        const disk=rows.find(r=>r.type===ANALYSIS_RECORD&&r.id===fKey)?.value;
        if(disk?.schema===ANALYSIS_SCHEMA)cached(courseId).files.set(fKey,disk);
        const previous=read(file);
        if(isComplete(previous))return true;
        const {record,pages}=await loadPages(file);
        if(record?.status!=='complete'||!Array.isArray(pages)||record.pageCount!==pages.length)throw Error('incomplete_source');
        const rawChunks=allChunks(pages,file),blank=pages.filter(p=>!p.text.trim()).length;
        const chunks=(previous.total&&previous.total===rawChunks.length)?rawChunks:pruneAnalysisChunks(rawChunks);
        if(!chunks.length){failures.set(failKey(file),'invalid_response');return true;}
        if(previous.next>chunks.length||(previous.total&&previous.total!==chunks.length))throw Error('invalid_progress');
        let cap=previous.batchCap||64;
        let draft=analysisDraft(file,map.materialRevision,'en',chunks,previous.next,cap,true);
        if(!draft)throw Error('invalid_request');
        if(controller.signal.aborted||deleted.has(courseId)||!permitted(courseId))return true;
        const request=async current=>{
          const timeout=AbortSignal.timeout(105000);
          try {return await sendCourseAI(current,invite(),{signal:AbortSignal.any([controller.signal,timeout])});}
          catch {return {status:'error',reason:timeout.aborted?'timeout':'network'};}
        };
        let result=await request(draft);
        const retry=result.status!=='ready'&&analysisRetryPlan(result.reason,draft.input.sources.length);
        if(retry&&!controller.signal.aborted&&!deleted.has(courseId)&&permitted(courseId)){
          job.retrying=true;notify(courseId);await pause(retry.delay,controller.signal);
          if(controller.signal.aborted||deleted.has(courseId)||!permitted(courseId))return true;
          const smaller=analysisDraft(file,map.materialRevision,draft.input.language,chunks,previous.next,retry.maxSources,true);
          if(smaller){cap=Math.min(cap,retry.maxSources);draft=smaller;result=await request(draft);}
          job.retrying=false;
        }
        if(controller.signal.aborted||deleted.has(courseId)||!permitted(courseId))return true;
        const current=activeScope(courseId);
        if(current&&!current.map.files.some(f=>fileIdentity(f)===fKey&&f.status==='indexed'))return true;
        if(result.status!=='ready') {
          const reason=result.reason||'disabled';failures.set(failKey(file),reason);
          const count=(consecutiveFailures.get(courseId)||0)+1;consecutiveFailures.set(courseId,count);
          if(count>=2||['provider_auth','provider_rate_limit','provider_bad_request','provider_unavailable','network','invite','disabled','emergency_budget','busy'].includes(reason)){
            waiting.set(courseId,reason);
            for(const j of courseJobs(courseId)) if(j!==job) j.controller.abort();
          }
          return true;
        }
        consecutiveFailures.delete(courseId);
        const wasComplete=isComplete(previous);
        const next=mergeAnalysis({...previous,...read(file),language:draft.input.language,batchCap:cap},result,draft,blank);
        try{await saveFile(file,next);if(!wasComplete&&isComplete(next))onFileUnlocked(file,next);}catch{waiting.set(courseId,'storage');failures.set(failKey(file),'storage');}
        return true;
      });
      if(outcome===false)waiting.set(courseId,'busy');
    } catch(error){if(!controller.signal.aborted&&!deleted.has(courseId))failures.set(failKey(file),error.message==='course_storage_failed'?'storage':'invalid_response');}
    finally {if(activeJobs.get(fKey)===job)activeJobs.delete(fKey);notify(courseId);schedule();}
  }
  async function startAnalysis(file) {
    const id=getScope().courseId;if(!id||!await authorize(id))return;
    const scope=getScope();if(scope.courseId!==id)return;
    waiting.delete(id);consecutiveFailures.delete(id);
    if(file){failures.delete(failKey(file));priorityFileKey=fileIdentity(file);}else{for(const key of failures.keys())if(key.startsWith(`${id}:`))failures.delete(key);}
    if(timer){clearTimeout(timer);timer=null;}notify(id);
    if(file){const p=analyzeFile(file);schedule();return p;}
    if(needsInvite()){waiting.set(id,'invite');notify(id);return;}
    const started=[];
    for(let slot=0;slot<MAX_CONCURRENT && courseJobs(id).length<MAX_CONCURRENT;slot++){
      const nextFile=pickNextFile(id,scope.map,true);
      if(!nextFile)break;
      started.push(analyzeFile(nextFile));
    }
    return started[0];
  }
  async function askFromBot(question) {
    const help=productHelp(question,answerLanguage(question,language()));
    if (!generalMode()&&!help&&!isProductQuestion(question)) return ask(question);
    if(generalRequest)return;
    botMode='general';
    if(!help&&needsInvite()){generalWaiting='invite';render();return;}
    generalWaiting=null;
    const previous=generalChat;
    const turn={id:crypto.randomUUID(),question,status:'pending'};
    nodes['lesson-bot-question'].value='';
    if(help){
      generalChat=[...previous,{...turn,...help,localHelp:true,status:'complete'}].slice(-20);
      render();
      nodes['lesson-bot-question'].focus?.();
      return;
    }
    const controller=new AbortController();
    generalRequest=controller;
    generalChat=[...previous,turn].slice(-20);
    render();
    let completed;
    const preference=language(), deadline=AbortSignal.timeout(55000), signal=AbortSignal.any([controller.signal,deadline]);
    try {
      let result=await sendCourseAI(generalAssistantDraft(question,preference,previous),invite(),{signal});
      if(!signal.aborted&&['invalid_response','response_language','response_truncated'].includes(result.reason)){
        result=await sendCourseAI(generalAssistantDraft(question,preference,previous.slice(-1)),invite(),{signal});
      }
      completed=result.status==='ready'?{...turn,status:'complete',answer:result.answer}:{...turn,status:'error',reason:result.reason||'disabled'};
    }catch{
      completed={...turn,status:'error',reason:deadline.aborted?'timeout':'network'};
    }
    if(generalRequest!==controller)return;
    generalRequest=null;
    generalChat=[...previous,controller.signal.aborted?{...turn,status:'interrupted'}:completed].slice(-20);
    render();
    if(generalMode())nodes['lesson-bot-question'].focus?.();
  }
  async function ask(question) {
    const scope=getScope(),id=scope.courseId,map=scope.map,file=activeFile(),scopeFile=chatScope==='material'&&canFocusFile(file);
    const discussionTopic=currentDiscussion();
    const topic=discussionTopic??(scopeFile&&!scope.reader?activeTopic:null);
    const page=discussionTopic?.ref.number??(scopeFile&&scope.reader?scope.readerPage:null);
    if(!id||map?.courseId!==id||chats.has(id)||!question||!await authorize(id)||getScope().courseId!==id||chats.has(id))return;
    if(needsInvite()){waiting.set(id,'invite');notify(id);return;}
    const controller=new AbortController();chats.set(id,controller);
    // Lock the composer and expose Stop before loading course text from storage.
    render();
    const previous=courseChat(id),knowledge=map.files.flatMap(f=>read(f).topics);
    let fullPassages;
    try { fullPassages=(await Promise.all(map.files.filter(f=>f.status==='indexed'&&(!scopeFile||fileIdentity(f)===fileIdentity(file))).map(f=>loadPages(f)))).flatMap(result=>result.pages||[]); } catch { chats.delete(id); if(getScope().courseId===id){render();nodes['lesson-bot-status'].textContent=t('No indexed text is available for analysis.');} return; }
    if(controller.signal.aborted||getScope().courseId!==id){chats.delete(id);if(getScope().courseId===id)render();return;}
    const context={map,courseName:scope.courseName,language:scope.language,question,history:previous,
      topic:topic?{...topic,...topicText(topic,scope.language)}:null,file:scopeFile?file:null,knowledge,fullPassages,scopeFile,page};
    const draft=assistantDraft(context);
    if(!draft){chats.delete(id);render();nodes['lesson-bot-status'].textContent=t('No indexed text is available for analysis.');return;}
    nodes['lesson-bot-question'].value=nodes['lesson-chat-question'].value='';
    const turn={id:crypto.randomUUID(),question,answer:'',status:'pending',createdAt:Date.now(),sources:[],...(scopeFile&&{material:file.fileName,page})};
    try{
      const outcome=await locked(`lectureshelf-chat:${id}`,async()=>{
        const rows=await storage.load(id);if(deleted.has(id)||controller.signal.aborted||!permitted(id))return true;
        if(!rows.some(r=>r.type==='permission'&&r.id==='full-text-v6'&&r.value==='auto')){cached(id).permission=null;nodes['lesson-bot-question'].value=question;return true;}
        const existing=rows.find(r=>r.type==='chat')?.value??previous;
        const history=existing.map(x=>x.status==='pending'?{...x,status:'interrupted'}:x);
        await saveChat(id,[...history,turn]);notify(id);
        let completed;
        const deadline=AbortSignal.timeout(55000),signal=AbortSignal.any([controller.signal,deadline]);
        try{
          let result=await sendCourseAI(draft,invite(),{signal});
          if(!signal.aborted&&activeScope(id)?.map.materialRevision===map.materialRevision
            && ['invalid_response','response_language','response_truncated'].includes(result.reason)){
            const retry=assistantDraft({...context,compact:true});
            if(retry)result=await sendCourseAI(retry,invite(),{signal});
          }
          completed=result.status==='ready'?{...turn,status:'complete',answer:result.answer,sources:result.sources}:{...turn,status:'error',reason:result.reason||'disabled'};
        }catch{completed={...turn,status:controller.signal.aborted?'interrupted':'error',reason:deadline.aborted?'timeout':'network'};}
        if(controller.signal.aborted)completed={...turn,status:'interrupted'};
        if(!deleted.has(id))await saveChat(id,[...history,completed]);
        return true;
      });
      if(outcome===false){nodes['lesson-bot-question'].value=question;waiting.set(id,'busy');}
    }catch{if(!deleted.has(id)){waiting.set(id,'storage');if(getScope().courseId===id)nodes['lesson-bot-question'].value=question;}}
    finally{chats.delete(id);notify(id);schedule();}
  }
  async function discardCourse(id) {
    practiceBusy.get(id)?.abort();deleted.add(id);try{localStorage.removeItem('lectureshelf:study-position:'+id);}catch{}courses.delete(id);waiting.delete(id);manual.delete(id);for(const j of courseJobs(id))j.controller.abort();chats.get(id)?.abort();
    for(const key of failures.keys())if(key.startsWith(`${id}:`))failures.delete(key);
    try{await storage.deleteCourse(id);}catch{onError(t('Could not remove saved AI data. Close other tabs and try again.'));}
    // Also clear legacy V5 records, without treating sampled outlines as V6 coverage.
    try{const prefix='['+JSON.stringify(id)+',';for(let i=localStorage.length-1;i>=0;i--){const key=localStorage.key(i);if(key?.startsWith('lectureshelf:lesson:1:'+prefix)||key?.startsWith('lectureshelf:outline:1:'+prefix)||key==='lectureshelf:course-ai:1:'+id)localStorage.removeItem(key);}}catch{}
    if(selected?.courseId===id){selected=null;activeTopic=null;render();}
  }
  async function discardMaterial(courseId,fileName) {
    practiceBusy.get(courseId)?.abort();
    const data=await hydrate(courseId);if(!data)return;
    for(const j of courseJobs(courseId)) if(JSON.parse(j.fileKey)[0]===fileName) j.controller.abort();
    try { const rows=await storage.load(courseId); for(const row of rows) if(['file',ANALYSIS_RECORD].includes(row.type)&&JSON.parse(row.id)[0]===fileName){data.files.delete(row.id);await storage.remove(courseId,row.type,row.id);} } catch{onError(t('Could not remove saved AI data. Close other tabs and try again.'));}
  }
  nodes['lesson-ask-material'].addEventListener('click',()=>focusMaterial());
  nodes['lesson-bot-scope'].addEventListener('click',()=>{discussion=null;chatScope=chatScope==='material'?'course':'material';render();nodes['lesson-bot-question'].focus?.();});
  nodes['lesson-run'].addEventListener('click',()=>startAnalysis(activeFile()));
  get('lesson-reanalyze')?.addEventListener?.('click',async()=>{
    const file=activeFile();
    if(!file||isFileRunning(file))return;
    await saveFile(file,blankAnalysis(language()));
    failures.delete(failKey(file));
    activeTopic=null;
    return startAnalysis(file);
  });
  nodes['lesson-outline-start'].addEventListener('click',()=>startAnalysis());
  get('lesson-outline-ai-cta')?.addEventListener?.('click',()=>startAnalysis());
  nodes['lesson-auto-stop'].addEventListener('click',()=>revoke(getScope().courseId));
  nodes['lesson-original'].addEventListener('click',()=>{const file=activeFile();if(file)return openOriginal(file);});
  nodes['lesson-knowledge'].addEventListener('click',()=>{onKnowledge();render();});
  nodes['lesson-bot-minimize'].addEventListener('click',()=>{nodes['lesson-bot'].open=false;nodes['lesson-bot-toggle'].focus?.();});
  nodes['lesson-bot-expand'].addEventListener('click',()=>{const expanded=nodes['lesson-bot'].dataset.expanded!=='true';nodes['lesson-bot'].dataset.expanded=String(expanded);nodes['lesson-bot-expand'].setAttribute('aria-pressed',String(expanded));});
  nodes['lesson-bot-mode'].addEventListener('click',()=>{
    botMode=generalMode()?'course':'general';discussion=null;chatScope='course';
    render();nodes['lesson-bot-question'].focus?.();
  });
  nodes['lesson-bot-stop'].addEventListener('click',()=> (generalMode()?generalRequest:chats.get(getScope().courseId))?.abort());
  nodes['lesson-ai-invite'].addEventListener('change',()=>{invite();waiting.delete(getScope().courseId);schedule();});
  for(const [form,input] of [['lesson-bot-form','lesson-bot-question'],['lesson-chat-form','lesson-chat-question']]){
    nodes[form].addEventListener('submit',event=>{event.preventDefault();const question=clip(nodes[input].value,1200);if(question)return form==='lesson-bot-form'?askFromBot(question):ask(question);});
    nodes[input].addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing&&event.keyCode!==229){event.preventDefault();if(!nodes[input].disabled)nodes[form].requestSubmit?.();}});
  }
  return {clearGeneralChat(){
    generalRequest?.abort();generalRequest=null;generalChat=[];generalWaiting=null;
    nodes['lesson-bot-question'].value='';nodes['lesson-bot'].open=false;render();
  },resumeLearning,select:newSelection,reader(file){newSelection(file,false,true);},reset(){practice=null;discussion=null;selected=null;activeTopic=null;chatScope='course';nodes['lesson-bot'].open=false;render();},render,renderOutline,renderProgress,buildStudySheet,discardCourse,discardMaterial,
    async reloadSavedCourse(id){if(loading.has(id))await loading.get(id);courses.delete(id);await hydrate(id);},
    clearWaiting(id){if(id){waiting.delete(id);consecutiveFailures.delete(id);for(const key of failures.keys())if(key.startsWith(`${id}:`))failures.delete(key);notify(id);schedule();}},
    permit,revoke,schedule,topicsFor:file=>visibleTopics(read(file)),conceptsFor:file=>materialConcepts(file,'files'),selectTopic(file,topic){newSelection(file,false);showTopic(topic);},
    isSelected(fileName,hash){const file=activeFile();return file?.fileName===fileName&&file.hash===hash;},focusAssistant(){nodes['lesson-bot'].open=true;render();nodes['lesson-bot-question'].focus?.();}};
}
