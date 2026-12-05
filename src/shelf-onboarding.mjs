import { workspaceText } from './shelf-workspace-language.mjs';

const copies = {
  en: {
    help: 'Quick tour', skip: 'Skip', back: 'Back', next: 'Next', done: 'Done',
    steps: [
      ['Add your first materials', 'Drop lecture slides, lab sheets or notes into Import. Check where they will go and confirm to start indexing.'],
      ['See how a course is organized', 'Add materials from My courses to start a course, or add them inside an existing course. AI organization is available when configured and you allow it.'],
      ['Choose how to study', '{Teacher materials} keeps the original files together. {Topics} groups study concepts and links back to the material.'],
      ['Try a practice question', 'Open a topic and choose {Quiz me}. Save your answer, check its sources, and see what is left in Progress.'],
    ],
  },
  ms: {
    help: 'Panduan ringkas', skip: 'Langkau', back: 'Kembali', next: 'Seterusnya', done: 'Selesai',
    steps: [
      ['Tambah bahan pertama', 'Seret slaid, latihan makmal atau nota ke ruang Import. Semak kursus sasaran dan sahkan untuk mula mengindeks.'],
      ['Lihat cara kursus disusun', 'Tambah bahan dari Kursus saya untuk memulakan kursus, atau tambahkannya dalam kursus sedia ada. Susunan AI memerlukan tetapan dan izin anda.'],
      ['Pilih cara belajar', '{Teacher materials} menghimpunkan fail asal. {Topics} menyusun konsep dan pautan kepada bahan sumber.'],
      ['Cuba soalan latihan', 'Buka topik dan pilih {Quiz me}. Simpan jawapan, semak sumbernya dan lihat baki dalam Kemajuan.'],
    ],
  },
  zh: {
    help: '快速引导', skip: '跳过', back: '上一步', next: '下一步', done: '完成',
    steps: [
      ['添加第一批课件', '把讲义、实验或笔记拖到导入页，核对所属课程后，确认并开始索引。'],
      ['看看课程如何整理', '从「我的课程」添加会新建课程，也可以在已有课程里继续添加。启用 AI 整理后，可在导入时选择是否授权。'],
      ['选择学习视图', '「{Teacher materials}」保留原始资料。「{Topics}」按概念组织内容，并提供原文链接。'],
      ['做一道练习', '打开一个知识点，点「{Quiz me}」。保存答案、对照原文，再在「学习进度」查看下一步。'],
    ],
  },
};

const targets = [
  ['nav-import'],
  ['import-drop', 'nav-courses'],
  ['study-files', 'study-topics', 'nav-study'],
  // Practice lives in the Topics view, so anchor the final step to the visible
  // study space controls instead of the unrelated local study plan card.
  ['study-files', 'study-topics', 'nav-study'],
];
const seenKey = 'lectureshelf:course-tour:v1';

function inViewport(node, doc) {
  if (!node?.getClientRects().length) return false;
  const rect = node.getBoundingClientRect();
  return rect.bottom > 0 && rect.right > 0 && rect.top < doc.documentElement.clientHeight
    && rect.left < doc.documentElement.clientWidth;
}

export function installCourseTour(doc = document, storage) {
  const $ = id => doc.getElementById(id);
  const dialog = $('course-tour');
  if (typeof dialog?.showModal !== 'function') return;
  const help = $('course-tour-help'), language = $('workspace-language');
  const title = $('course-tour-title'), body = $('course-tour-body');
  const count = $('course-tour-count'), progress = $('course-tour-progress');
  const back = $('course-tour-back'), next = $('course-tour-next'), skip = $('course-tour-skip');
  let page = 0;
  let highlighted = [];
  let seen = false;
  try { seen = (storage ?? localStorage).getItem(seenKey) === 'yes'; } catch {}

  function render() {
    const text = copies[language.value] ?? copies.en;
    help.textContent = text.help;
    skip.textContent = text.skip;
    back.textContent = text.back;
    back.hidden = page === 0;
    next.textContent = page === targets.length - 1 ? text.done : text.next;
    const [heading, description] = text.steps[page];
    title.textContent = heading;
    const locale = language.value;
    const names = Object.fromEntries(['Teacher materials', 'Topics', 'Quiz me'].map(key => [key, workspaceText(key, locale)]));
    body.textContent = description.replace(/\{([^{}]+)\}/gu, (_, key) => names[key] ?? key);
    count.textContent = (page + 1) + ' / ' + targets.length;
    progress.value = page + 1;
    highlighted.forEach(node => node.classList.remove('tour-target'));
    const visible = dialog.open ? targets[page].map($).filter(node => inViewport(node, doc)) : [];
    const studySwitch = [2, 3].includes(page)
    ? visible.filter(node => node === $('study-files') || node === $('study-topics')) : [];
    highlighted = studySwitch.length ? studySwitch : visible.slice(0, 1);
    highlighted.forEach(node => node.classList.add('tour-target'));
  }

  function markSeen() {
    seen = true;
    try { (storage ?? localStorage).setItem(seenKey, 'yes'); } catch {}
  }

  function open() {
    if (dialog.open) return;
    page = 0;
    dialog.showModal();
    render();
    title.focus();
  }

  help.hidden = false;
  help.addEventListener('click', open);
  language.addEventListener('change', render);
  skip.addEventListener('click', () => dialog.close());
  back.addEventListener('click', () => { page--; render(); title.focus(); });
  next.addEventListener('click', () => {
    if (page === targets.length - 1) { dialog.close(); return; }
    page++;
    render();
    title.focus();
  });
  dialog.addEventListener('close', () => {
    markSeen();
    highlighted.forEach(node => node.classList.remove('tour-target'));
    help.focus();
  });
  render();

  const app = $('app');
  if (!seen && app?.hidden && typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(() => {
      if (app.hidden) return;
      observer.disconnect();
      if (!seen) open();
    });
    observer.observe(app, { attributes: true, attributeFilter: ['hidden'] });
  } else if (!seen && app && !app.hidden) open();
}

if (typeof document !== 'undefined') installCourseTour();
