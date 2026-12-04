import { crc32, deflateRawSync } from 'node:zlib';

const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const math = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRel = 'http://schemas.openxmlformats.org/package/2006/relationships';
const contentTypes = 'http://schemas.openxmlformats.org/package/2006/content-types';
export const wordCode = 'theorem demo (P : Prop) : P → P := by\n\t  intro h\n  exact h';
export const wordBody = `
  <d:p><d:pPr><d:pStyle d:val="CourseTitle"/></d:pPr><d:r><d:t>Natural deduction</d:t></d:r></d:p>
  <d:p><d:r><d:t>Proofs use ∀, ∃ &amp; ⊢.</d:t></d:r></d:p>
  <d:p/>
  <d:p><d:pPr><d:outlineLvl d:val="1"/></d:pPr><d:r><d:t>Implication</d:t></d:r></d:p>
  <d:p><d:r><d:t>theorem demo (P : Prop) : P → P := by</d:t><d:br/><d:tab/>
    <d:t xml:space="preserve">  intro h</d:t><d:cr/><d:t xml:space="preserve">  exact h</d:t></d:r></d:p>
  <d:tbl><d:tr><d:tc><d:p><m:oMath><m:r><m:t>α ∧ β</m:t></m:r></m:oMath>
    <d:hyperlink r:id="outside"><d:r><d:t xml:space="preserve"> &lt;script&gt; 😀</d:t></d:r></d:hyperlink>
    <d:r><d:object><d:p><d:r><d:t>Embedded content</d:t></d:r></d:p></d:object></d:r>
    <d:del><d:r><d:delText>Deleted content</d:delText></d:r></d:del>
  </d:p></d:tc><d:tc><d:p><d:r><d:t>Second table cell</d:t></d:r></d:p></d:tc></d:tr></d:tbl>`;

export function wordXml(body = wordBody) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <d:document xmlns:d="${word}" xmlns:m="${math}" xmlns:r="${rel}"><d:body>${body}</d:body></d:document>`;
}

export function syntheticDocx({ method = 8, descriptor, document = wordXml() } = {}) {
  return zipParts([
    ['[Content_Types].xml', `<Types xmlns="${contentTypes}">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
      </Types>`],
    ['_rels/.rels', `<Relationships xmlns="${packageRel}">
      <Relationship Id="office" Type="${rel}/officeDocument" Target="word/document.xml"/></Relationships>`],
    ['word/document.xml', document, { descriptor }],
    ['word/styles.xml', `<d:styles xmlns:d="${word}">
      <d:style d:type="paragraph" d:styleId="CourseTitle"><d:basedOn d:val="CustomTop"/></d:style>
      <d:style d:type="paragraph" d:styleId="CustomTop"><d:pPr><d:outlineLvl d:val="0"/></d:pPr></d:style>
      </d:styles>`],
    ['word/_rels/document.xml.rels', `<Relationships xmlns="${packageRel}">
      <Relationship Id="style" Type="${rel}/styles" Target="styles.xml"/>
      <Relationship Id="outside" Type="${rel}/hyperlink" TargetMode="External" Target="https://example.invalid/"/>
      </Relationships>`],
  ], method);
}

export function zipParts(parts, method = 8) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [path, content, options = {}] of parts) {
    const name = Buffer.from(path);
    const plain = Buffer.from(content);
    const packed = method === 8 ? deflateRawSync(plain) : plain;
    const size = options.size ?? plain.length;
    const crc = options.crc ?? crc32(plain);
    const flags = 0x800 | (options.descriptor ? 8 : 0) | (options.flags ?? 0);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    if (!options.descriptor) {
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(packed.length, 18);
      local.writeUInt32LE(size, 22);
    }
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    const tail = Buffer.alloc(options.descriptor === 'signed' ? 16 : options.descriptor ? 12 : 0);
    if (tail.length) {
      const field = tail.length - 12;
      if (field) tail.writeUInt32LE(0x08074b50);
      tail.writeUInt32LE(options.badDescriptor ? (crc ^ 1) >>> 0 : crc, field);
      tail.writeUInt32LE(packed.length, field + 4);
      tail.writeUInt32LE(size, field + 8);
    }
    locals.push(local, packed, tail);
    const entry = Buffer.alloc(46 + name.length);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(flags, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(size, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    name.copy(entry, 46);
    central.push(entry);
    offset += local.length + packed.length + tail.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(central.reduce((size, entry) => size + entry.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, ...central, end]));
}
