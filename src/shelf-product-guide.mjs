export const PRODUCT_GUIDE = {
  import: {
    en: 'Open Import and choose files, drag them into the drop area, or use Choose folder if available. Use Change to select an existing course or rename the suggested new one. Choose Import only or Import and organize with AI.',
    zh: '打开「导入」，选择文件或拖入上传区。浏览器支持时也可以选择文件夹。点「更改」可选已有课程或修改建议的课程名。最后选择「仅导入」或「导入并用 AI 整理」。',
    ms: 'Buka Import dan pilih fail atau seret fail ke ruang import. Gunakan Pilih folder jika tersedia. Klik Ubah untuk memilih kursus sedia ada atau menamakan kursus baharu. Pilih import sahaja atau import dan susun dengan AI.',
    view: 'import',
  },
  formats: {
    en: 'LectureShelf accepts PDF, DOCX, PPTX, TXT, Markdown and Lean (.lean). Convert older .doc or .ppt files to PDF, DOCX or PPTX. A scanned PDF can be opened, but AI needs extractable text.',
    zh: '支持 PDF、DOCX、PPTX、TXT、Markdown 和 Lean（.lean）。旧版 .doc 或 .ppt 请先转换。扫描版 PDF 可以打开，但 AI 分析需要可提取的文本。',
    ms: 'LectureShelf menerima PDF, DOCX, PPTX, TXT, Markdown dan Lean (.lean). Tukarkan fail .doc atau .ppt lama terlebih dahulu. PDF imbasan boleh dibuka, tetapi AI memerlukan teks yang boleh diekstrak.',
    view: 'import',
  },
  courses: {
    en: 'Open My courses. Each course card has actions to rename or delete the course. Open the course card to continue studying or add more materials to the same course.',
    zh: '打开「我的课程」。课程卡片有改名和删除操作。打开对应的课程卡片即可继续学习，也可以给同一门课添加更多资料。',
    ms: 'Buka Kursus saya. Setiap kad kursus mempunyai pilihan untuk menamakan semula atau memadam kursus. Buka kad kursus untuk menyambung pembelajaran atau menambah bahan.',
    view: 'courses',
  },
  study: {
    en: 'Open a course, then go to Study Space. Choose an item in the course tree to read its concepts. Use Open source to see the original and Ctrl+K to search course materials.',
    zh: '打开一门课，再进入「学习空间」。从左侧课程目录选择知识点，点「打开原文」回到课件，也可以用 Ctrl+K 搜索课程资料。',
    ms: 'Buka kursus dan pergi ke Ruang belajar. Pilih konsep dalam pokok kursus. Gunakan Buka sumber untuk melihat bahan asal atau tekan Ctrl+K untuk mencari bahan kursus.',
    view: 'study',
  },
  review: {
    en: 'Open Progress for the current course. Recent mixed review draws from the course’s core topics. The Review section shows missed questions when they are due. You can generate and answer a mixed set right in Progress.',
    zh: '进入当前课程的「学习进度」。在「近期综合复习」可以直接出题和作答，题目从本课程的核心知识点中抽选。「复习」区会显示到期的错题。',
    ms: 'Buka Kemajuan bagi kursus semasa. Ulang kaji gabungan mengambil soalan daripada topik teras kursus. Bahagian Ulang kaji memaparkan soalan yang perlu diulang, dan latihan gabungan boleh dijawab terus di Kemajuan.',
    view: 'progress',
  },
  privacy: {
    en: 'Original files stay in this browser. Course AI uses material text only after course permission. General chat sends your question and a short recent general chat history to ILMU, without course materials. General chat is kept for the current session.',
    zh: '原始文件保留在此浏览器。课程 AI 在你授权后才会读取课件文字。一般问答只把你输入的问题和少量近期的一般对话发送给 ILMU，不附带课程资料。一般对话仅在本次会话保留。',
    ms: 'Fail asal kekal dalam pelayar ini. AI kursus menggunakan teks bahan selepas anda memberikan kebenaran. Sembang umum hanya menghantar soalan dan sedikit sejarah sembang umum terkini kepada ILMU, tanpa bahan kursus. Sembang umum disimpan untuk sesi ini sahaja.',
  },
};

// Exact help shortcuts work offline. Other phrasings go to the handbook-aware model.
const shortcuts = [
  [/^(?:how (?:do|can) i (?:import|upload)(?: (?:a |my )?(?:file|files|materials|course materials|folder|pdf))?|怎么导入(?:课件|资料|文件|文件夹)?|如何导入(?:课件|资料|文件|文件夹)?|bagaimana (?:saya )?(?:hendak )?mengimport(?: (?:fail|bahan))?)$/iu,'import'],
  [/^(?:what file (?:types|formats) are supported|支持(?:哪些|什么)文件(?:类型|格式)?|apakah format fail yang disokong)$/iu,'formats'],
  [/^(?:how do i rename or delete a course|怎么(?:改名或删除课程|给课程改名|删除课程)|bagaimana saya menamakan semula atau memadam kursus)$/iu,'courses'],
  [/^(?:how do i use study space|怎么使用学习空间|bagaimana saya menggunakan ruang belajar)$/iu,'study'],
  [/^(?:where (?:is|do i find) (?:the )?(?:mixed review|review)|复习在哪里|综合复习在哪里|di manakah ulang kaji)$/iu,'review'],
  [/^(?:where are my files stored|我的文件存在哪里|di manakah fail saya disimpan)$/iu,'privacy'],
];

export function productHelp(question, language) {
  const normalized=question.trim().replace(/[?!。？！.]+$/u,'').trim();
  const key=shortcuts.find(([pattern])=>pattern.test(normalized))?.[1];
  if (!key) return null;
  const entry=PRODUCT_GUIDE[key];
  return {answer:entry[language]??entry.en,view:entry.view};
}


// Recognize explicit requests about the app even from the course assistant.
export function isProductQuestion(question) {
  return /\bLectureShelf\b|(?:这个软件|这个应用|这个网站|本软件|本应用|本平台).{0,18}(?:用|导入|查看|查找|找|删除|改名|复习)|(?:如何|怎样|怎么).{0,16}(?:导入|上传).{0,10}(?:课件|资料|文件|文件夹|课程)|\b(?:this (?:app|website)|aplikasi ini|laman ini)\b/iu.test(question);
}
