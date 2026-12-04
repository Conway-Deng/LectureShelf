import { zipParts } from './synthetic-docx.mjs';

const presentationNs = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const drawingNs = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const officeRelationships = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRelationships = 'http://schemas.openxmlformats.org/package/2006/relationships';
const syntheticPixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQc60AAAGQAOx9kNnHAAAAAElFTkSuQmCC', 'base64');

export const logicSlide = 'Quantifier inference\n∀ x, P x → P x\n  exact h\nProof obligation';
export const leanSource = 'theorem quantifierIdentity (P : Prop) : P → P := by\n\t  intro h\n  exact h\n';

export function slideXml(body) {
  return `<deck:sld xmlns:deck="${presentationNs}" xmlns:d="${drawingNs}"><deck:cSld><deck:spTree>
    ${body}</deck:spTree></deck:cSld></deck:sld>`;
}

export function slideShape(paragraphs) {
  return `<deck:sp><deck:txBody><d:bodyPr/><d:lstStyle/>${paragraphs}</deck:txBody></deck:sp>`;
}

export function slideRelationship(id, target, mode = '', type = `${officeRelationships}/slide`) {
  return `<Relationship Id="${id}" Type="${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`;
}

const proof = slideXml(`<deck:grpSp>${slideShape(`<d:p><d:r><d:t>Quantifier</d:t></d:r><d:r><d:t> inference</d:t></d:r></d:p>
  <d:p><d:r><d:t>&#x2200; x, P x → P x</d:t></d:r><d:br/><d:r><d:t>  exact h</d:t></d:r></d:p>`)}</deck:grpSp>
  <deck:graphicFrame><d:graphic><d:graphicData><d:tbl><d:tr><d:tc><d:txBody>
  <d:p><d:r><d:t>Proof obligation</d:t></d:r></d:p></d:txBody></d:tc></d:tr></d:tbl></d:graphicData></d:graphic></deck:graphicFrame>`);

export const imageSlide = slideXml(`<deck:pic><deck:nvPicPr><deck:cNvPr id="2" name="Reasoning diagram"
  descr="Caption metadata stays in the original"/><deck:cNvPicPr/><deck:nvPr/></deck:nvPicPr>
  <deck:blipFill><d:blip xmlns:ref="${officeRelationships}" ref:embed="image1"/><d:stretch><d:fillRect/></d:stretch></deck:blipFill>
  <deck:spPr><d:xfrm><d:off x="0" y="0"/><d:ext cx="10000" cy="10000"/></d:xfrm></deck:spPr></deck:pic>`);

export function syntheticPptx({
  method = 8,
  ids = ['missing', 'diagram', 'logic', 'summary'],
  relationships = [slideRelationship('summary', '/ppt/slides/slide1.xml', 'Internal'),
    slideRelationship('diagram', 'slides/slide2.xml'), slideRelationship('logic', 'slides/./slide9.xml'),
    slideRelationship('missing', 'slides/slide8.xml')],
  parts = [['ppt/slides/slide1.xml', slideXml(slideShape('<d:p><d:r><d:t>Inference summary</d:t></d:r></d:p>'))],
    ['ppt/slides/slide2.xml', imageSlide], ['ppt/slides/slide9.xml', proof]],
} = {}) {
  return zipParts([
    ...parts,
    ['ppt/media/image1.png', syntheticPixel],
    ['ppt/slides/_rels/slide2.xml.rels', `<Relationships xmlns="${packageRelationships}">
      <Relationship Id="image1" Type="${officeRelationships}/image" Target="../media/image1.png"/></Relationships>`],
    ['[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="png" ContentType="image/png"/>
      <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
      ${parts.map(([part]) => `<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join('')}
      </Types>`],
    ['_rels/.rels', `<Relationships xmlns="${packageRelationships}"><Relationship Id="presentation"
      Type="${officeRelationships}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`],
    ['ppt/presentation.xml', `<deck:presentation xmlns:deck="${presentationNs}" xmlns:ref="${officeRelationships}">
      <deck:sldIdLst>${ids.map((id, index) => `<deck:sldId id="${256 + index}" ref:id="${id}"/>`).join('')}</deck:sldIdLst>
      </deck:presentation>`],
    ['ppt/_rels/presentation.xml.rels', `<Relationships xmlns="${packageRelationships}">${relationships.join('')}</Relationships>`],
  ], method);
}
