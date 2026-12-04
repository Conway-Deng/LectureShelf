import { openOoxml, walkOoxmlXml } from './shelf-ooxml.mjs';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const STRICT_WORD = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
const MATH = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/math',
  'http://purl.oclc.org/ooxml/officeDocument/math']);
const standaloneMath = (frame) => MATH.has(frame.namespace)
  && (frame.local === 'oMathPara' || frame.local === 'oMath');
const word = (frame) => frame?.namespace === WORD || frame?.namespace === STRICT_WORD;
const invalid = () => new Error('Invalid Word document structure.');
const attribute = (frame, name) => frame.attribute(frame.namespace, name);
const containers = new Set(['tbl', 'tr', 'tc', 'r', 'hyperlink', 'sdt', 'sdtContent',
  'customXml', 'smartTag', 'fldSimple', 'ins', 'moveTo', 'dir', 'bdo']);

function outline(value) {
  return /^[0-9]$/.test(value ?? '') ? Number(value) + 1 : undefined;
}

function namedHeading(value) {
  const match = /^heading\s*([1-9])$/i.exec(value ?? '');
  return match ? Number(match[1]) : undefined;
}

async function readStyles(xml, signal) {
  const styles = new Map();
  if (xml === null) return styles;
  await walkOoxmlXml(xml, {
    signal,
    start(frame, parent) {
      if (!parent && (!word(frame) || frame.local !== 'styles')) throw invalid();
      if (!word(frame)) return;
      if (!parent) return 'styles';
      if (parent.state === 'styles' && frame.local === 'style' && attribute(frame, 'type') === 'paragraph') {
        const id = attribute(frame, 'styleId');
        if (!id || styles.has(id)) throw invalid();
        const style = {};
        styles.set(id, style);
        return style;
      }
      const style = parent.state;
      if (!style || typeof style !== 'object') return;
      if (parent.local === 'style') {
        if (frame.local === 'basedOn') style.base = attribute(frame, 'val');
        if (frame.local === 'name') style.name = attribute(frame, 'val');
        if (frame.local === 'pPr') return style;
      }
      if (parent.local === 'pPr' && frame.local === 'outlineLvl') style.level = outline(attribute(frame, 'val'));
    },
  });
  return styles;
}

function styleHeading(id, styles) {
  const seen = new Set();
  while (id && !seen.has(id) && seen.size < 64) {
    seen.add(id);
    const style = styles.get(id);
    const level = style?.level ?? namedHeading(style?.name) ?? namedHeading(id);
    if (level !== undefined) return level;
    id = style?.base;
  }
}

export async function extractDocxParagraphs(bytes, { signal } = {}) {
  const archive = openOoxml(bytes, { signal });
  const xml = await archive.readTextPart('word/document.xml');
  if (xml === null) throw new Error('The Word document body is missing.');
  const styles = await readStyles(await archive.readTextPart('word/styles.xml'), signal);
  const paragraphs = [];
  let hasBody = false;
  let hasText = false;
  await walkOoxmlXml(xml, {
    signal,
    start(frame, parent) {
      if (!parent) {
        if (!word(frame) || frame.local !== 'document') throw invalid();
        return { document: true };
      }
      const context = parent.state;
      if (!context) return;
      const { local } = frame;
      if (context.document) {
        if (word(frame) && local === 'body') {
          if (hasBody) throw invalid();
          hasBody = true;
          return {};
        }
        if (standaloneMath(frame)) return { paragraph: { chunks: [] }, owner: true };
        return;
      }
      const paragraph = context.paragraph;
      if (context.properties) {
        if (word(frame) && local === 'pStyle') paragraph.style = attribute(frame, 'val');
        if (word(frame) && local === 'outlineLvl') paragraph.level = outline(attribute(frame, 'val'));
        return;
      }
      if (context.capture) return;
      if (!paragraph && standaloneMath(frame)) return { paragraph: { chunks: [] }, owner: true };
      if (word(frame)) {
        if (local === 'p' && !paragraph) return { paragraph: { chunks: [] }, owner: true };
        if (local === 'pPr' && parent.state.owner) return { paragraph, properties: true };
        if (paragraph && local === 't') return { paragraph, capture: true };
        if (paragraph && (local === 'tab' || local === 'ptab')) paragraph.chunks.push('\t');
        if (paragraph && (local === 'br' || local === 'cr')) paragraph.chunks.push('\n');
        if (containers.has(local)) return { paragraph };
      }
      if (paragraph && MATH.has(frame.namespace)) return { paragraph, capture: local === 't' };
    },
    text(value, frame) {
      if (frame.state?.capture) frame.state.paragraph.chunks.push(value);
    },
    end(frame) {
      if (!frame.state?.owner) return;
      if (paragraphs.length >= 10000) throw new Error('Word document exceeds the paragraph limit.');
      const { chunks, level, style } = frame.state.paragraph;
      const text = chunks.join('');
      const headingLevel = level ?? styleHeading(style, styles);
      paragraphs.push(headingLevel && headingLevel <= 9 ? { text, headingLevel } : { text });
      if (text.trim()) hasText = true;
    },
  });
  if (!hasBody) throw invalid();
  if (!hasText) throw new Error('No extractable text found in this Word document.');
  return paragraphs;
}
