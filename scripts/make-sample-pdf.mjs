// Generates the fixed T2 PDF sample (3 pages, known per-page text) into
// public/samples/lecture-shelf-sample.pdf. The PDF is intentionally
// hand-built (original code, no third-party generator) so the expected
// page anchors are fully known and stable.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outPath = path.join(root, 'public', 'samples', 'lecture-shelf-sample.pdf');

const PAGES = [
  ['LECTURE SHELF SAMPLE', 'Page one physical page', 'Stable anchor alpha'],
  ['Second page header', 'quadratic funding notes', 'Stable anchor beta'],
  ['Third page summary', 'Stable anchor gamma'],
];

export function buildSamplePdf() {
  const enc = new TextEncoder();
  const objectsById = new Map();
  objectsById.set(1, '<< /Type /Catalog /Pages 2 0 R >>');
  const pageEntries = [];
  let nextId = 4;
  for (const lines of PAGES) {
    pageEntries.push({ pageId: nextId++, contentId: nextId++ });
  }
  const kids = pageEntries.map((p) => `${p.pageId} 0 R`).join(' ');
  objectsById.set(2, `<< /Type /Pages /Count ${PAGES.length} /Kids [${kids}] >>`);
  // /Type1 base-14 fonts resolve from the embedder, not from
  // standard_fonts data; the extractor must stay robust when font
  // loading fails (worker asset degradation case).
  objectsById.set(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pageEntries.forEach((entry, i) => {
    const lines = PAGES[i];
    let content = 'BT /F1 12 Tf 50 750 Td 14 TL\n';
    for (const line of lines) {
      const escaped = line.replace(/([()\\])/g, '\\$1');
      content += `(${escaped}) Tj T*\n`;
    }
    content += 'ET';
    objectsById.set(entry.pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${entry.contentId} 0 R >>`);
    objectsById.set(entry.contentId, { stream: enc.encode(content) });
  });

  const chunks = [];
  let offset = 0;
  const offsets = new Map();
  chunks.push(Buffer.from('%PDF-1.4\n', 'latin1'));
  offset += 9;
  const maxId = Math.max(...objectsById.keys());
  for (const id of [...objectsById.keys()].sort((a, b) => a - b)) {
    const obj = objectsById.get(id);
    offsets.set(id, offset);
    if (obj && obj.stream) {
      const head = `${id} 0 obj\n<< /Length ${obj.stream.length} >>\nstream\n`;
      const headBuf = Buffer.from(head, 'latin1');
      const streamBuf = Buffer.from(obj.stream);
      const tailBuf = Buffer.from('\nendstream\nendobj\n', 'latin1');
      chunks.push(headBuf, streamBuf, tailBuf);
      offset += headBuf.length + streamBuf.length + tailBuf.length;
    } else {
      const buf = Buffer.from(`${id} 0 obj\n${obj}\nendobj\n`, 'latin1');
      chunks.push(buf);
      offset += buf.length;
    }
  }
  const xrefStart = offset;
  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) {
    xref += `${String(offsets.get(id) ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  const tail = `${xref}trailer\n<< /Size ${maxId + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(Buffer.from(tail, 'latin1'));
  return Buffer.concat(chunks);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const bytes = buildSamplePdf();
  fs.writeFileSync(outPath, bytes);
  console.log(`wrote ${outPath} (${bytes.length} bytes)`);
}
