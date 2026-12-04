import { openOoxml, walkOoxmlXml } from './shelf-ooxml.mjs';

const presentation = new Set(['http://schemas.openxmlformats.org/presentationml/2006/main',
  'http://purl.oclc.org/ooxml/presentationml/main']);
const drawing = new Set(['http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main']);
const officeRelationships = ['http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships'];
const slideTypes = new Set(officeRelationships.map((namespace) => `${namespace}/slide`));
const packageRelationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const slideContainers = new Set(['cSld', 'spTree', 'grpSp', 'sp', 'txBody', 'graphicFrame']);
const drawingContainers = new Set(['graphic', 'graphicData', 'tbl', 'tr', 'tc', 'txBody']);
const invalid = () => new Error('Invalid PowerPoint presentation structure.');
const invalidRelationship = () => new Error('Invalid or unsafe PowerPoint slide relationship.');

async function readSlideIds(xml, signal) {
  const ids = new Set();
  let hasSlideList = false;
  await walkOoxmlXml(xml, {
    signal,
    start(frame, parent) {
      if (!parent) {
        if (!presentation.has(frame.namespace) || frame.local !== 'presentation') throw invalid();
        return 'presentation';
      }
      if (!presentation.has(frame.namespace)) return;
      if (parent.state === 'presentation' && frame.local === 'sldIdLst') {
        if (hasSlideList) throw invalid();
        hasSlideList = true;
        return 'slide list';
      }
      if (parent.state === 'slide list' && frame.local === 'sldId') {
        const matches = officeRelationships.map((namespace) => frame.attribute(namespace, 'id'))
          .filter((value) => value !== undefined);
        const [id] = matches;
        if (matches.length !== 1 || !id?.trim() || ids.has(id)) throw invalidRelationship();
        if (ids.size >= 2048) throw new Error('PowerPoint presentation exceeds the slide limit.');
        ids.add(id);
      }
    },
  });
  return ids;
}

function slidePath(target) {
  if (!target || /[\\:?#\s\u0000-\u001f\u007f\ufeff]/u.test(target)
      || /%(?![\da-f]{2})|%(?:[01][\da-f]|25|2e|2f|5c|7f)/i.test(target)) throw invalidRelationship();
  const path = target.startsWith('/') ? [] : ['ppt'];
  const segments = target.replace(/^\//, '').split('/');
  if (['.', '..'].includes(segments.at(-1))) throw invalidRelationship();
  for (const segment of segments) {
    if (!segment) throw invalidRelationship();
    if (segment === '.') continue;
    if (segment === '..') {
      if (!path.length) throw invalidRelationship();
      path.pop();
    } else {
      path.push(segment);
    }
  }
  return path.join('/');
}

async function readSlideTargets(xml, ids, signal) {
  const targets = new Map();
  const claimedParts = new Set();
  await walkOoxmlXml(xml, {
    signal,
    start(frame, parent) {
      const { local, namespace } = frame;
      if (!parent) {
        if (namespace !== packageRelationships || local !== 'Relationships') throw invalidRelationship();
        return true;
      }
      if (!parent.state || namespace !== packageRelationships || local !== 'Relationship') return;
      const id = frame.attribute('', 'Id');
      if (!ids.has(id)) return;
      const mode = frame.attribute('', 'TargetMode');
      if (targets.has(id) || (mode !== undefined && mode !== 'Internal')
          || !slideTypes.has(frame.attribute('', 'Type'))) throw invalidRelationship();
      const part = slidePath(frame.attribute('', 'Target'));
      const identity = part.toLowerCase();
      if (claimedParts.has(identity)) throw invalidRelationship();
      claimedParts.add(identity);
      targets.set(id, part);
    },
  });
  if (targets.size !== ids.size) throw invalidRelationship();
  return targets;
}

async function readSlideText(xml, signal) {
  const paragraphs = [];
  await walkOoxmlXml(xml, {
    signal,
    start(frame, parent) {
      const { local, namespace } = frame;
      if (!parent) {
        if (!presentation.has(namespace) || local !== 'sld') throw invalid();
        return { container: true };
      }
      if (!parent.state) return;
      if (parent.state.container) {
        if (drawing.has(namespace) && local === 'p' && parent.local === 'txBody') {
          return { paragraph: [] };
        }
        if ((presentation.has(namespace) && slideContainers.has(local))
          || (drawing.has(namespace) && drawingContainers.has(local))) return parent.state;
      }
      if (!drawing.has(namespace)) return;
      if (parent.state.paragraph) {
        if (local === 'br') parent.state.paragraph.push('\n');
        if (local === 'r' || local === 'fld') return { run: parent.state.paragraph };
      }
      if (parent.state.run && local === 't') return { text: parent.state.run };
    },
    text(value, frame) {
      frame.state?.text?.push(value);
    },
    end(frame) {
      if (frame.state?.paragraph) paragraphs.push(frame.state.paragraph.join(''));
    },
  });
  return paragraphs.join('\n');
}

export async function extractPptxSlides(bytes, { signal } = {}) {
  const archive = openOoxml(bytes, { signal });
  const presentationXml = await archive.readTextPart('ppt/presentation.xml');
  if (presentationXml === null) throw invalid();
  const ids = await readSlideIds(presentationXml, signal);
  if (!ids.size) return [];
  const relationships = await archive.readTextPart('ppt/_rels/presentation.xml.rels');
  if (relationships === null) throw invalidRelationship();
  const targets = await readSlideTargets(relationships, ids, signal);
  const slides = [];
  for (const id of ids) {
    const xml = await archive.readTextPart(targets.get(id));
    const text = xml === null ? '' : await readSlideText(xml, signal);
    slides.push({ text: text.trim() ? text : '' });
  }
  return slides;
}
