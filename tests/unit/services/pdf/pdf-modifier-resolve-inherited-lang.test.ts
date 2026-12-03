import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFString, PDFDict, PDFArray, PDFRef, decodePDFRawStream, PDFRawStream } from 'pdf-lib';
import { pdfModifierService } from '../../../../src/services/pdf/pdf-modifier.service';
import { buildStructTreeFromZones } from '../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import type { OrderableZone } from '../../../../src/services/zone-extractor/seam-c/reading-order';

// 1×1 PNG (base64 → bytes without Buffer, which isn't in the test tsconfig scope)
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC'),
  (c) => c.charCodeAt(0),
);

/** Builds one tagged Figure (via the same struct-tree-builder the real pdf-modifier-alt-mcid tests use) and returns its real imageId + resolved StructElem dict + ref. */
async function buildTaggedFigureDoc(): Promise<{ doc: PDFDocument; imageId: string; figureRef: PDFRef }> {
  const src = await PDFDocument.create();
  const srcPage = src.addPage([400, 600]);
  const img = await src.embedPng(PNG);
  srcPage.drawImage(img, { x: 100, y: 400, width: 200, height: 100 }); // center (200,450) device
  const doc = await PDFDocument.load(await src.save());

  const zones: OrderableZone[] = [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 120 }, zoneType: 'figure' }];
  const built = buildStructTreeFromZones(doc, zones);
  expect(built.elements).toBeGreaterThan(0);

  const page = doc.getPage(0);
  const streamObj = doc.context.lookup(page.node.get(PDFName.of('Contents')));
  const bytes = streamObj instanceof PDFRawStream
    ? decodePDFRawStream(streamObj).decode()
    : (streamObj as unknown as { decode(): Uint8Array }).decode();
  let contentStr = '';
  for (let i = 0; i < bytes.length; i++) contentStr += String.fromCharCode(bytes[i]);
  const xobj = contentStr.match(/\/([\w.#+-]+)\s+Do\b/)?.[1];
  expect(xobj).toBeTruthy();
  const imageId = `img_p1_0_${xobj}`;

  // Find the real Figure's own ref, same traversal pdf-modifier.service.ts's
  // own findFigureByImageMcid/findFigureByObjr use -- walk the struct tree
  // and take the first /Figure found (only one exists in this fixture).
  const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
  let figureRef: PDFRef | null = null;
  const walk = (node: unknown, ref: PDFRef | null): void => {
    if (figureRef || !(node instanceof PDFDict)) return;
    if (node.get(PDFName.of('S'))?.toString() === '/Figure' && ref) {
      figureRef = ref;
      return;
    }
    const k = node.get(PDFName.of('K'));
    const kids = k instanceof PDFArray ? k.asArray() : [k];
    for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid), kid);
  };
  walk(root, null);
  expect(figureRef).not.toBeNull();

  return { doc, imageId, figureRef: figureRef! };
}

describe('pdfModifierService.resolveInheritedLang', () => {
  it('returns undefined when neither the Figure nor any ancestor declares /Lang', async () => {
    const { doc, imageId } = await buildTaggedFigureDoc();
    expect(pdfModifierService.resolveInheritedLang(doc, imageId)).toBeUndefined();
  });

  it("returns the Figure's own /Lang when it declares one directly", async () => {
    const { doc, imageId, figureRef } = await buildTaggedFigureDoc();
    const figureDict = doc.context.lookup(figureRef) as PDFDict;
    figureDict.set(PDFName.of('Lang'), PDFString.of('de-DE'));

    expect(pdfModifierService.resolveInheritedLang(doc, imageId)).toBe('de-DE');
  });

  it("climbs to an ancestor's /Lang when the Figure itself has none", async () => {
    const { doc, imageId, figureRef } = await buildTaggedFigureDoc();
    const figureDict = doc.context.lookup(figureRef) as PDFDict;
    const parentRef = figureDict.get(PDFName.of('P'));
    expect(parentRef).toBeInstanceOf(PDFRef);
    const parentDict = doc.context.lookup(parentRef as PDFRef) as PDFDict;
    parentDict.set(PDFName.of('Lang'), PDFString.of('fr-FR'));

    expect(pdfModifierService.resolveInheritedLang(doc, imageId)).toBe('fr-FR');
  });

  it("prefers the Figure's own /Lang over a conflicting ancestor's -- nearest wins", async () => {
    const { doc, imageId, figureRef } = await buildTaggedFigureDoc();
    const figureDict = doc.context.lookup(figureRef) as PDFDict;
    figureDict.set(PDFName.of('Lang'), PDFString.of('ja-JP'));
    const parentRef = figureDict.get(PDFName.of('P'));
    const parentDict = doc.context.lookup(parentRef as PDFRef) as PDFDict;
    parentDict.set(PDFName.of('Lang'), PDFString.of('fr-FR'));

    expect(pdfModifierService.resolveInheritedLang(doc, imageId)).toBe('ja-JP');
  });

  it('returns undefined for an imageId that resolves to no Figure at all', async () => {
    const { doc } = await buildTaggedFigureDoc();
    expect(pdfModifierService.resolveInheritedLang(doc, 'img_p1_0_NoSuchXObject')).toBeUndefined();
  });
});
