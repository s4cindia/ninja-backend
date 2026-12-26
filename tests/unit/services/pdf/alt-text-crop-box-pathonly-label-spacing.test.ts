/**
 * Four alt-text drafting fixes, AI mocked throughout, all text invented:
 * - an image's crop box comes from all four corners of its transform, so a
 *   mirrored, flipped or rotated image is boxed where it is drawn, and the
 *   walk is token-based (an operator name inside a string is not read);
 * - a Figure drawn only with paths (no image, no text, including inside a
 *   Form it draws) whose box lies over another element's photo or text is
 *   never drafted from a crop: it goes to a person; one standing alone (a
 *   logo, a drawing) is drafted as before;
 * - text grounded in a Figure's own content is joined the way it reads:
 *   labels on separate lines stay separate words, kerned words stay whole;
 * - a photo credit whose spacing is broken inside its words is still a credit.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFRef } from 'pdf-lib';
import { locateImageXObjectPlacements, locateTaggedPlacements } from '../../../../src/services/pdf/mcid-bounding-box';
import { blankInlineImageData } from '../../../../src/services/pdf/marked-content-balance';
import { imageExtractorService } from '../../../../src/services/pdf/image-extractor.service';
import {
  joinShownText,
  extractMcidReadableText,
  extractMcidText,
  writePageContent,
} from '../../../../src/services/pdf/pdf-content-stream-io';
import { mcidOwnContentKinds, isPathOnly, type OwnContentLookup } from '../../../../src/services/pdf/figure-own-content';
import { looksLikePhotoCredit, isAltFurniture } from '../../../../src/services/pdf/alt-text-furniture';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import {
  aiAnalysisService,
  PATH_ONLY_FIGURE_GUIDANCE,
} from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

const svc = aiAnalysisService as any;
const extractor = imageExtractorService as any;

afterEach(() => vi.restoreAllMocks());

const isIm = (name: string) => name.startsWith('Im');
/** To the nearest whole point. */
const pt = (n: number) => Number(n.toFixed(0));
const box = (content: string) => locateImageXObjectPlacements(content, isIm).map((p) => [p.name, pt(p.minX), pt(p.minY), pt(p.maxX), pt(p.maxY)]);

describe('locateImageXObjectPlacements: the box an image really covers', () => {
  it('boxes an upright image from its translation and scale', () => {
    expect(box('q 100 0 0 50 20 30 cm /Im0 Do Q')).toEqual([['Im0', 20, 30, 120, 80]]);
  });

  it('boxes a mirrored image to the left of its translation, not one width to the right', () => {
    expect(box('q -250 0 0 250 264 300 cm /Im0 Do Q')).toEqual([['Im0', 14, 300, 264, 550]]);
  });

  it('boxes an image flipped top to bottom below its translation', () => {
    expect(box('q 100 0 0 -50 20 80 cm /Im0 Do Q')).toEqual([['Im0', 20, 30, 120, 80]]);
  });

  it('boxes an image rotated a quarter turn', () => {
    expect(box('q 0 100 -50 0 80 30 cm /Im0 Do Q')).toEqual([['Im0', 30, 30, 80, 130]]);
  });

  it('composes nested transforms, and q/Q restore them', () => {
    expect(box('q 1 0 0 1 100 100 cm q 2 0 0 2 0 0 cm q 10 0 0 10 0 0 cm /Im0 Do Q Q Q q 10 0 0 10 0 0 cm /Im1 Do Q')).toEqual([
      ['Im0', 100, 100, 120, 120],
      ['Im1', 0, 0, 10, 10],
    ]);
  });

  it('never reads "Do" or "cm" inside a string, and skips an inline image\'s data', () => {
    const content = 'BT (/Im0 Do) Tj (9 0 0 9 0 0 cm) Tj ET BI /W 1 /H 1 ID x/Im0 Do EI q 10 0 0 10 5 5 cm /Im1 Do Q';
    expect(box(content)).toEqual([['Im1', 5, 5, 15, 15]]);
  });

  it('lists only names the caller calls images (a Form is not one)', () => {
    expect(box('q 100 0 0 100 0 0 cm /Fm0 Do Q')).toEqual([]);
  });
});

describe('an inline image\'s binary data never swallows the operators after it', () => {
  it('blanks only the data, to spaces of the same length, NUL before EI included', () => {
    const content = 'q BI /W 1 /H 1 /BPC 8 /CS /G ID (<%\x00EI Q';
    const blanked = blankInlineImageData(content);
    expect(blanked).toHaveLength(content.length);
    expect(blanked).toBe('q BI /W 1 /H 1 /BPC 8 /CS /G ID     EI Q');
    expect(blankInlineImageData('BT (ID) Tj ET')).toBe('BT (ID) Tj ET');
  });

  it('finds an image placed after a one-pixel inline image whose data is an unmatched "("', () => {
    expect(box('BI /W 1 /H 1 /BPC 8 /CS /G ID ( EI q 100 0 0 50 20 30 cm /Im0 Do Q')).toEqual([['Im0', 20, 30, 120, 80]]);
  });

  it('finds it when the data ends with NUL before EI', () => {
    expect(box('BI /W 1 /H 1 /BPC 8 /CS /G ID (\x00EI q 100 0 0 50 20 30 cm /Im0 Do Q')).toEqual([['Im0', 20, 30, 120, 80]]);
  });

  it('the own-content scan still sees the drawing and text after such an image', () => {
    const content =
      '/Figure <</MCID 0 >>BDC\nBI /W 1 /H 1 /BPC 8 /CS /G ID <%( EI\nEMC\n' +
      '/Figure <</MCID 1 >>BDC\n10 10 m 90 10 l 90 90 l f\nEMC\n' +
      '/Figure <</MCID 2 >>BDC\nBT (Inlet) Tj ET\nEMC\n';
    const noForms: OwnContentLookup = () => null;
    expect(mcidOwnContentKinds(content, new Set([0]), noForms).raster).toBe(true);
    expect(isPathOnly(mcidOwnContentKinds(content, new Set([1]), noForms))).toBe(true);
    expect(mcidOwnContentKinds(content, new Set([2]), noForms).text).toBe(true);
  });

  it('the readable-text joiner and the tagged-placement walker read past it too', () => {
    const content = 'BI /W 1 /H 1 /BPC 8 /CS /G ID (\x00EI /P <</MCID 3 >>BDC BT 1 0 0 1 40 60 Tm (Outlet) Tj ET EMC';
    expect(joinShownText(content, (raw) => raw.slice(1, -1)).trim()).toBe('Outlet');
    expect(locateTaggedPlacements(content, isIm).map((p) => [p.kind, p.mcid, pt(p.minX), pt(p.minY)])).toEqual([['image', null, 0, 0], ['text', 3, 40, 60]]);
  });
});

describe('image extractor: a mirrored image\'s position (top-left origin)', () => {
  it('places a mirrored photo where it is drawn, so its crop shows the photo', () => {
    const [p] = extractor.extractImagePlacementsFromContent('q -250 0 0 250 264 300 cm /Im0 Do Q', 800, new Set(['Im0']));
    expect([p.x, p.y, p.width, p.height].map(pt)).toEqual([14, 250, 250, 250]);
  });

  it('keeps an upright image\'s position as before', () => {
    const [p] = extractor.extractImagePlacementsFromContent('q 100 0 0 50 20 30 cm /Im0 Do Q', 800, new Set(['Im0']));
    expect([p.x, p.y, p.width, p.height].map(pt)).toEqual([20, 720, 100, 50]);
  });

  it('keeps occurrence order for an image placed twice', () => {
    const list = extractor.extractImagePlacementsFromContent('q 10 0 0 10 0 0 cm /Im0 Do Q q 10 0 0 10 50 0 cm /Im0 Do Q', 800, new Set(['Im0']));
    expect(list.map((p: any) => pt(p.x))).toEqual([0, 50]);
  });
});

const literal = (raw: string, kind: 's' | 'h') =>
  kind === 's' ? raw.slice(1, -1) : String.fromCharCode(...(raw.slice(1, -1).match(/../g) ?? []).map((h) => parseInt(h, 16)));
const join = (content: string) => joinShownText(content, literal);

describe('joinShownText: labels on separate lines stay separate words', () => {
  it('a column of labels each moved down a line (Td with a vertical move)', () => {
    const content = 'BT /F1 1 Tf 8 0 0 8 320 270 Tm (Upper ridge)Tj -0.125 -3.524 Td [(Mid)10 (dle slope)]TJ 0.125 -10.558 Td [(Valley floor)]TJ 0 8.121 Td [(River)]TJ ET';
    expect(join(content)).toBe('Upper ridge Middle slope Valley floor River');
  });

  it('labels placed by moving back left and up or down', () => {
    const content = 'BT /F1 1 Tf 8 0 0 8 246 614 Tm [(Growth)]TJ -0.375 -1.375 Td [(Rest)]TJ 7.06 10.449 Td (North)Tj -11.615 0 Td [(South)]TJ 11.93 -12.14 Td (East)Tj ET';
    expect(join(content)).toBe('Growth Rest North South East');
  });

  it('single-letter panel labels far apart on one line, and kerned labels on new lines', () => {
    const content = 'BT /F1 1 Tf 9 0 0 9 247 401 Tm [(Sum)20 (mit)]TJ 0.545 5.823 Td (Ridge)Tj ET BT 9 0 0 9 83 383 Tm (a)Tj 29.477 0 Td (b)Tj ET';
    expect(join(content)).toBe('Summit Ridge a b');
  });

  it('a new text object, a text matrix or a next-line operator starts a new word', () => {
    expect(join('BT (Inlet)Tj ET BT (Outlet)Tj ET')).toBe('Inlet Outlet');
    expect(join('BT (Inlet)Tj 1 0 0 1 300 200 Tm (Outlet)Tj ET')).toBe('Inlet Outlet');
    expect(join("BT 12 TL (Inlet)Tj T* (Outlet)Tj (Sluice)' ET")).toBe('Inlet Outlet Sluice');
  });

  it('never doubles a space already in the text', () => {
    expect(join('BT (Inlet )Tj 0 -12 Td (Outlet)Tj ET')).toBe('Inlet Outlet');
  });

  it('reads hex strings too', () => {
    expect(join('BT <496E6C6574>Tj 0 -12 Td <4F75746C6574>Tj ET')).toBe('Inlet Outlet');
  });
});

describe('joinShownText: tightly kerned words stay whole', () => {
  it('joins the pieces of a kerned word in one TJ array', () => {
    expect(join('BT [(Wa)-30 (ter)15 (shed)]TJ ET')).toBe('Watershed');
  });

  it('joins a word split by a short forward move no wider than its first part', () => {
    expect(join('BT /F1 10 Tf (Hel)Tj 15.2 0 Td (lo)Tj ET')).toBe('Hello');
  });

  it('spaces a TJ kern wide enough to be a word gap', () => {
    expect(join('BT [(River)-400 (Delta)]TJ ET')).toBe('River Delta');
  });

  it('keeps a sub- or superscript with its word: a small rise or drop with no forward jump', () => {
    expect(join('BT /F1 9 Tf (H)Tj 6 -2 Td (2)Tj 4 2 Td (O)Tj ET')).toBe('H2O');
  });

  it('spaces a forward move clearly wider than the run before it', () => {
    expect(join('BT /F1 10 Tf (Gate)Tj 40 0 Td (Lock)Tj ET')).toBe('Gate Lock');
  });
});

describe('extractMcidReadableText', () => {
  const content =
    '/Figure <</MCID 8 >>BDC\nBT /F1 1 Tf 8 0 0 8 320 270 Tm (Upper ridge)Tj 0 -3.5 Td (Middle slope)Tj ' +
    '/Artifact BMC (Page 4)Tj EMC 0 -3.5 Td (River)Tj ET\nEMC\n';

  it('joins the MCID\'s own text the way it reads, leaving out a nested Artifact', () => {
    expect(extractMcidReadableText(content, 8)).toBe('Upper ridge Middle slope River');
  });

  it('leaves the shared extractMcidText as the raw concatenation its other callers compare', () => {
    expect(extractMcidText(content, 8)).toBe('Upper ridgeMiddle slopeRiver');
  });
});

const image: OwnContentLookup = (name) => (name.startsWith('Im') ? { kind: 'image' } : null);
const kinds = (content: string, lookup: OwnContentLookup = image, mcids = [0]) => mcidOwnContentKinds(content, new Set(mcids), lookup);

describe('mcidOwnContentKinds / isPathOnly', () => {
  it('a Figure of strokes and filled shapes only is path-only', () => {
    const k = kinds('/Figure <</MCID 0 >>BDC\n0 0 m 10 10 l S 5 5 20 20 re f\nEMC\n');
    expect(k).toEqual({ raster: false, text: false, drawing: true, unknown: false });
    expect(isPathOnly(k)).toBe(true);
  });

  it('a Figure that draws an image, or a Form holding one, is not', () => {
    expect(isPathOnly(kinds('/Figure <</MCID 0 >>BDC\n0 0 m 10 10 l S q 50 0 0 50 0 0 cm /Im0 Do Q\nEMC\n'))).toBe(false);
    const withForm: OwnContentLookup = (name) =>
      name === 'Fm0' ? { kind: 'form', content: '0 0 m 9 9 l S q 9 0 0 9 0 0 cm /Im1 Do Q', lookup: image } : image(name);
    const k = kinds('/Figure <</MCID 0 >>BDC\n/Fm0 Do\nEMC\n', withForm);
    expect(k.raster).toBe(true);
    expect(isPathOnly(k)).toBe(false);
  });

  it('a Figure with text of its own, here or inside a Form, is not', () => {
    expect(isPathOnly(kinds('/Figure <</MCID 0 >>BDC\n0 0 m 9 9 l S BT (Inlet)Tj ET\nEMC\n'))).toBe(false);
    const textForm: OwnContentLookup = (name) => (name === 'Fm0' ? { kind: 'form', content: '0 0 9 9 re f BT [(In)20 (let)]TJ ET', lookup: image } : null);
    expect(kinds('/Figure <</MCID 0 >>BDC\n/Fm0 Do\nEMC\n', textForm).text).toBe(true);
  });

  it('a Form of paths only is a drawing', () => {
    const pathForm: OwnContentLookup = (name) => (name === 'Fm0' ? { kind: 'form', content: '0 0 m 9 9 l S', lookup: image } : null);
    expect(isPathOnly(kinds('/Figure <</MCID 0 >>BDC\n/Fm0 Do\nEMC\n', pathForm))).toBe(true);
  });

  it('gives no verdict when a Form can\'t be read, or nests into itself', () => {
    expect(isPathOnly(kinds('/Figure <</MCID 0 >>BDC\n0 0 m 9 9 l S /Fm9 Do\nEMC\n'))).toBe(false);
    const loop: OwnContentLookup = (name) => (name === 'Fm0' ? { kind: 'form', content: '0 0 m 9 9 l S /Fm0 Do', lookup: loop } : null);
    const k = kinds('/Figure <</MCID 0 >>BDC\n/Fm0 Do\nEMC\n', loop);
    expect(k.unknown).toBe(true);
    expect(isPathOnly(k)).toBe(false);
  });

  it('counts only the Figure\'s own content: text in a nested Artifact, or in another MCID, is not its own', () => {
    const content =
      '/Figure <</MCID 0 >>BDC\n0 0 m 9 9 l S /Artifact BMC BT (Page 4)Tj ET EMC\nEMC\n/P <</MCID 1 >>BDC\nBT (Inlet)Tj ET\nEMC\n';
    expect(isPathOnly(kinds(content))).toBe(true);
  });

  it('counts what a nested group marker with no MCID of its own holds (a layout tool\'s layer)', () => {
    const k = kinds('/Figure <</MCID 0 >>BDC\nq 0 0 100 100 re W n /Layer BMC 10 10 m 90 10 l 90 90 l f EMC Q\nEMC\n');
    expect(k.drawing).toBe(true);
    expect(isPathOnly(k)).toBe(true);
    const nestedChild = kinds('/Figure <</MCID 0 >>BDC\n10 10 m 90 10 l s /Layer BMC /Span <</MCID 1 >>BDC BT (Inlet) Tj ET EMC EMC\nEMC\n');
    expect(nestedChild.text).toBe(false);
    expect(nestedChild.drawing).toBe(true);
  });

  it('an empty string shown is not text, and an operator name inside a string is not an operator', () => {
    expect(isPathOnly(kinds('/Figure <</MCID 0 >>BDC\n0 0 m 9 9 l S BT ()Tj ET\nEMC\n'))).toBe(true);
    expect(kinds('/Figure <</MCID 0 >>BDC\nBT (/Im0 Do) Tj ET\nEMC\n').raster).toBe(false);
  });
});

describe('figureOwnContentKinds on a real document', () => {
  async function docWith(content: string, xobjects: Record<string, { subtype: 'Image' } | { subtype: 'Form'; content: string }>) {
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 800]);
    for (const [name, x] of Object.entries(xobjects)) {
      const ref = x.subtype === 'Image'
        ? doc.context.register(doc.context.flateStream(new Uint8Array(100), { Type: 'XObject', Subtype: 'Image', Width: 10, Height: 10, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }))
        : doc.context.register(doc.context.flateStream(new TextEncoder().encode(x.content), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 100] }));
      page.node.setXObject(PDFName.of(name), ref);
    }
    writePageContent(doc, 1, content);
    const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), K: 0, Pg: page.ref }));
    const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [figureRef] }));
    (doc.context.lookup(figureRef) as PDFDict).set(PDFName.of('P'), documentRef);
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef })));
    return doc;
  }

  it('finds a frame of paths path-only, and an image inside a Form not', async () => {
    const frame = await docWith('/Figure <</MCID 0 >>BDC\n10 10 m 300 10 l 300 300 l 10 300 l s\nEMC\n', {});
    expect(isPathOnly(pdfStructureWriterService.figureOwnContentKinds(frame, 'figure_p1_mc0'))).toBe(true);

    const placed = await docWith('/Figure <</MCID 0 >>BDC\n/Fm0 Do\nEMC\n', { Fm0: { subtype: 'Form', content: 'q 90 0 0 90 0 0 cm /Im0 Do Q' }, Im0: { subtype: 'Image' } });
    const k = pdfStructureWriterService.figureOwnContentKinds(placed, 'figure_p1_mc0');
    expect(k?.raster).toBe(true);
    expect(isPathOnly(k)).toBe(false);
  });

  it('gives no verdict for a Figure with content on another page', async () => {
    const doc = await docWith('/Figure <</MCID 0 >>BDC\n10 10 m 300 10 l s\nEMC\n', {});
    const other = doc.addPage([600, 800]);
    const documentDict = doc.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict).lookup(PDFName.of('K'), PDFDict);
    const figure = (documentDict.lookup(PDFName.of('K')) as any).lookup(0, PDFDict) as PDFDict;
    figure.set(PDFName.of('K'), doc.context.obj([0, doc.context.obj({ Type: PDFName.of('MCR'), MCID: 1, Pg: other.ref })]));
    expect(pdfStructureWriterService.figureOwnContentKinds(doc, 'figure_p1_mc0')).toBeNull();
  });

  it('reads past a named property list that carries no MCID (a layout tool\'s placed-graphic marker), but not one that may', async () => {
    const content = '/Figure <</MCID 0 >>BDC\n/Marker /Pr0 BDC 10 10 m 300 10 l 300 300 l 10 300 l s EMC\nEMC\n';
    const withProperties = async (list: Record<string, unknown> | null) => {
      const doc = await docWith(content, {});
      if (list) {
        const resources = doc.getPage(0).node.Resources()!;
        resources.set(PDFName.of('Properties'), doc.context.obj({ Pr0: doc.context.obj(list as never) }));
      }
      return pdfStructureWriterService.figureOwnContentKinds(doc, 'figure_p1_mc0');
    };
    expect(isPathOnly(await withProperties({ Kind: PDFName.of('Placed') }))).toBe(true);
    expect(await withProperties({ MCID: 4 })).toBeNull();
    expect(await withProperties(null)).toBeNull();
  });
});


/** One page, Image XObjects named in `images`, `content` as its stream, and a Figure over `figureK`. */
async function pageDoc(content: string, figureK: number[], images: string[] = []) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  for (const name of images) {
    const ref = doc.context.register(doc.context.flateStream(new Uint8Array(100), { Type: 'XObject', Subtype: 'Image', Width: 10, Height: 10, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
    page.node.setXObject(PDFName.of(name), ref);
  }
  writePageContent(doc, 1, content);
  const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), K: figureK, Pg: page.ref }));
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [figureRef] }));
  (doc.context.lookup(figureRef) as PDFDict).set(PDFName.of('P'), documentRef);
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef })));
  return doc;
}

const FRAME = '/Figure <</MCID 0 >>BDC\n10 10 m 300 10 l 300 300 l 10 300 l s\nEMC\n';
const PHOTO_UNDER = '/Figure <</MCID 1 >>BDC\nq 270 0 0 270 20 20 cm /Im0 Do Q\nEMC\n';
const TEXT_UNDER = '/P <</MCID 1 >>BDC\nBT /F1 10 Tf 1 0 0 1 50 250 Tm (Inlet channel)Tj 0 -20 Td (Outlet channel)Tj 0 -20 Td (Sluice gate)Tj ET\nEMC\n';
const CAPTION_FAR = '/P <</MCID 1 >>BDC\nBT /F1 10 Tf 1 0 0 1 50 700 Tm (River basin overview)Tj ET\nEMC\n';

describe('locateTaggedPlacements', () => {
  it('records images by their corners and text runs by their start, with the MCID and Artifact around each', () => {
    const list = locateTaggedPlacements(
      '/P <</MCID 3 >>BDC BT 2 0 0 2 100 200 Tm (Inlet)Tj 0 -10 Td (Outlet)Tj ET EMC /Artifact BMC BT 1 0 0 1 5 5 Tm (4)Tj ET EMC /Figure <</MCID 4 >>BDC q -50 0 0 50 80 20 cm /Im0 Do Q EMC',
      isIm,
    );
    expect(list.map((p) => [p.kind, p.mcid, p.artifact, pt(p.minX), pt(p.minY)])).toEqual([
      ['text', 3, false, 100, 200],
      ['text', 3, false, 100, 180],
      ['text', null, true, 5, 5],
      ['image', 4, false, 30, 20],
    ]);
  });
});

describe('figureCoversOtherTaggedContent', () => {
  it('a frame over another element\'s photo, or behind its text, covers other content', async () => {
    expect(pdfStructureWriterService.figureCoversOtherTaggedContent(await pageDoc(FRAME + PHOTO_UNDER, [0], ['Im0']), 'figure_p1_mc0')).toBe(true);
    expect(pdfStructureWriterService.figureCoversOtherTaggedContent(await pageDoc(FRAME + TEXT_UNDER, [0]), 'figure_p1_mc0')).toBe(true);
  });

  it('a logo standing alone, with a caption elsewhere, does not', async () => {
    expect(pdfStructureWriterService.figureCoversOtherTaggedContent(await pageDoc(FRAME + CAPTION_FAR, [0]), 'figure_p1_mc0')).toBe(false);
  });

  it('text in an Artifact (a page number) under the shape is not another element\'s', async () => {
    const artifactText = '/Artifact BMC\nBT 1 0 0 1 50 250 Tm (12)Tj 0 -20 Td (13)Tj ET\nEMC\n';
    expect(pdfStructureWriterService.figureCoversOtherTaggedContent(await pageDoc(FRAME + artifactText, [0]), 'figure_p1_mc0')).toBe(false);
  });

  it('one stray run of another element\'s text, or a photo only touching the edge, is under the threshold', async () => {
    const oneRun = '/P <</MCID 1 >>BDC\nBT 1 0 0 1 50 250 Tm (Inlet)Tj ET\nEMC\n';
    expect(pdfStructureWriterService.figureCoversOtherTaggedContent(await pageDoc(FRAME + oneRun, [0]), 'figure_p1_mc0')).toBe(false);
    const edgePhoto = '/Figure <</MCID 1 >>BDC\nq 200 0 0 200 295 100 cm /Im0 Do Q\nEMC\n';
    expect(pdfStructureWriterService.figureCoversOtherTaggedContent(await pageDoc(FRAME + edgePhoto, [0], ['Im0']), 'figure_p1_mc0')).toBe(false);
  });
});

const CONFIG: AiRemediationConfig = {
  tableFixMode: 'apply-to-pdf',
  altTextMode: 'apply-to-pdf',
  listMode: 'auto-resolve-decorative',
  languageMode: 'apply-to-pdf',
  colorContrastMode: 'guidance-only',
  linkTextMode: 'guidance-only',
  formFieldMode: 'guidance-only',
  bookmarkMode: 'guidance-only',
  confidenceThreshold: 0.75,
  autoApplyHighConfidence: false,
};

describe('dispatchIssue: a path-only Figure over other content goes to a person; one standing alone is drafted', () => {
  const issue = (code = 'MATTERHORN-13-001'): AuditIssue =>
    ({ id: 'pdf-figure-structtree-1', source: 'pdf-figure-structtree', severity: 'critical', code, message: 'm', category: 'alt-text', pageNumber: 1, element: 'figure_p1_mc0', boundingBox: { x: 10, y: 500, width: 290, height: 290 } }) as AuditIssue;
  const run = async (doc: PDFDocument, code?: string) => {
    const parsed = { parsedPdf: { pdfLibDoc: doc }, pages: [{}] } as unknown as PdfParseResult;
    return svc.dispatchIssue(issue(code), parsed, CONFIG, new Map(), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'original.pdf', async () => undefined);
  };
  const drafted = { suggestionType: 'alt-text', value: 'A circular seal with a leaf in its centre', confidence: 0.9, rationale: 'r', model: 'gemini-flash', applyMode: 'apply-to-pdf' };
  const draftingMocks = () => {
    vi.spyOn(svc, 'figureImageFor').mockResolvedValue({ id: 'page_render_p1', pageNumber: 1, base64: 'ZmFrZQ==', mimeType: 'image/png' });
    return vi.spyOn(svc, 'analyzeAltText').mockResolvedValue(drafted);
  };

  it('a frame over a photo: declined, a review item never applied or made decorative, with no crop drafted', async () => {
    const analyze = vi.spyOn(svc, 'analyzeAltText');
    const crop = vi.spyOn(svc, 'figureImageFor');

    const res = await run(await pageDoc(FRAME + PHOTO_UNDER, [0], ['Im0']));

    expect(res.suggestionType).toBe('alt-text');
    expect(res.value).toBeUndefined();
    expect(res.applyMode).toBe('guidance-only');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance).toBe(PATH_ONLY_FIGURE_GUIDANCE);
    expect(analyze).not.toHaveBeenCalled();
    expect(crop).not.toHaveBeenCalled();
  });

  it('a box behind another element\'s text: declined too', async () => {
    const res = await run(await pageDoc(FRAME + TEXT_UNDER, [0]));
    expect(res.guidance).toBe(PATH_ONLY_FIGURE_GUIDANCE);
    expect(res.applyMode).toBe('guidance-only');
  });

  it('the improvement step declines a frame over a photo the same way', async () => {
    const improve = vi.spyOn(svc, 'analyzeAltTextImprovement');

    const res = await run(await pageDoc(FRAME + PHOTO_UNDER, [0], ['Im0']), 'ALT-TEXT-QUALITY');

    expect(res.suggestionType).toBe('alt-text-improvement');
    expect(res.applyMode).toBe('guidance-only');
    expect(res.guidance).toBe(PATH_ONLY_FIGURE_GUIDANCE);
    expect(improve).not.toHaveBeenCalled();
  });

  it('a logo standing alone is drafted from its crop as before', async () => {
    const analyze = draftingMocks();

    const res = await run(await pageDoc(FRAME + CAPTION_FAR, [0]));

    expect(analyze).toHaveBeenCalledTimes(1);
    expect(res.value).toBe(drafted.value);
  });

  it('a drawing with its own labels inside is drafted (it is not path-only), in one MCID or another of its own', async () => {
    const analyze = draftingMocks();
    const labelled = '/Figure <</MCID 0 >>BDC\n10 10 m 300 10 l 300 300 l 10 300 l s BT 1 0 0 1 50 250 Tm (Inlet)Tj 0 -20 Td (Outlet)Tj ET\nEMC\n';
    await run(await pageDoc(labelled, [0]));
    const ownLabelsMcid = FRAME + TEXT_UNDER.replace('/P <</MCID 1', '/Figure <</MCID 1');
    await run(await pageDoc(ownLabelsMcid, [0, 1]));
    expect(analyze).toHaveBeenCalledTimes(2);
  });
});

describe('looksLikePhotoCredit: spacing broken inside words', () => {
  it('reads a credit whose words come back split at random', () => {
    expect(looksLikePhotoCredit('Jane R oe/i St oc kphot o/Get t y Images')).toBe(true);
    expect(looksLikePhotoCredit('Lee Ch an/Shut ter st ock')).toBe(true);
    expect(isAltFurniture('Jane R oe/i St oc kphot o/Get t y Images')).toBe(true);
  });

  it('still needs the agency set off as a credit sets it', () => {
    expect(looksLikePhotoCredit('Reu ters head quarters')).toBe(false);
    expect(looksLikePhotoCredit('Visit us / get ty images archive tour')).toBe(false);
  });

  it('an ordinary label that squeezes to an agency\'s name is not a credit; one at the start of a credit still is', () => {
    expect(looksLikePhotoCredit('Master file')).toBe(false);
    expect(looksLikePhotoCredit('Super stock')).toBe(false);
    expect(looksLikePhotoCredit('Get ty Images/Jane Roe')).toBe(true);
  });
});

describe('review fixes: content the first walk missed or misread', () => {
  it('numbers a placement as the Figure resolver does, even after a string holding "/Im0 Do"', () => {
    const content = '/P <</MCID 0 >>BDC BT (/Im0 Do) Tj ET EMC /Figure <</MCID 1 >>BDC q 50 0 0 50 10 10 cm /Im0 Do Q EMC';
    const placements = (imageExtractorService as any).extractImagePlacementsFromContent(content, 800, new Set(['Im0']));
    expect(placements).toHaveLength(1);
    expect(placements[0].occurrence).toBe(1);
  });

  it('leaves comments out: a text operand, an Artifact tag and a dict before BDC are read through them', () => {
    expect(join('BT (River) % note\n Tj 0 -12 Td (Delta) Tj ET')).toBe('River Delta');
    expect(mcidOwnContentKinds('/Figure <</MCID 0 >>BDC\n10 10 m 90 10 l S BT (Inlet) %label\n Tj ET\nEMC\n', new Set([0]), () => null).text).toBe(true);
    expect(mcidOwnContentKinds('/Figure <</MCID 0 >> % c\n BDC\n10 10 m 90 10 l S\nEMC\n', new Set([0]), () => null).drawing).toBe(true);
    const runs = locateTaggedPlacements('/P <</MCID 1 >>BDC /Artifact % marker\n BMC BT 1 0 0 1 50 50 Tm (4) Tj ET EMC EMC', isIm);
    expect(runs.map((p) => [p.mcid, p.artifact])).toEqual([[1, true]]);
  });

  it('sizes an MCID\'s text by the font set before its BDC, so a subscript stays with its word', () => {
    const content = 'BT /F1 9 Tf\n/Figure <</MCID 8 >>BDC\n(H)Tj 6 -2 Td (2)Tj 4 2 Td (O)Tj\nEMC ET';
    expect(extractMcidReadableText(content, 8)).toBe('H2O');
    const start = content.indexOf('(H)');
    expect(joinShownText(content, (raw) => raw.slice(1, -1), { range: { start, end: content.indexOf('EMC') } })).toBe('H2O');
  });

  it('places another element\'s inline image, and a photo placed through a Form, as images', () => {
    const list = locateTaggedPlacements(
      '/Figure <</MCID 1 >>BDC q 270 0 0 270 20 20 cm BI /W 1 /H 1 /BPC 8 /CS /G ID ( EI Q EMC /Figure <</MCID 2 >>BDC q 1 0 0 1 20 20 cm /Fm0 Do Q EMC',
      isIm,
      { formImage: (name) => (name === 'Fm0' ? { bbox: [0, 0, 100, 50], matrix: [2, 0, 0, 2, 0, 0] } : null) },
    );
    expect(list.map((p) => [p.kind, p.mcid, pt(p.minX), pt(p.minY), pt(p.maxX), pt(p.maxY)])).toEqual([
      ['image', 1, 20, 20, 290, 290],
      ['image', 2, 20, 20, 220, 120],
    ]);
  });

  it('a frame over another element\'s inline image, or over a photo placed through a Form, covers it; a Form of paths does not', async () => {
    const inline = '/Figure <</MCID 1 >>BDC\nq 270 0 0 270 20 20 cm BI /W 1 /H 1 /BPC 8 /CS /G ID ( EI Q\nEMC\n';
    expect(pdfStructureWriterService.figureCoversOtherTaggedContent(await pageDoc(FRAME + inline, [0]), 'figure_p1_mc0')).toBe(true);

    const withForm = async (formContent: string) => {
      const doc = await pageDoc(FRAME + '/Figure <</MCID 1 >>BDC\nq 1 0 0 1 20 20 cm /Fm0 Do Q\nEMC\n', [0], ['Im0']);
      const form = doc.context.register(doc.context.flateStream(new TextEncoder().encode(formContent), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 270, 270] }));
      doc.getPage(0).node.setXObject(PDFName.of('Fm0'), form);
      return pdfStructureWriterService.figureCoversOtherTaggedContent(doc, 'figure_p1_mc0');
    };
    expect(await withForm('q 270 0 0 270 0 0 cm /Im0 Do Q')).toBe(true);
    expect(await withForm('0 0 m 270 0 l 270 270 l f')).toBe(false);
  });

  it('gives no verdict on a page whose content did not all decode', async () => {
    const doc = await pageDoc(FRAME + PHOTO_UNDER, [0], ['Im0']);
    const page = doc.getPage(0).node;
    page.set(PDFName.of('Contents'), doc.context.obj([page.get(PDFName.of('Contents'))!, PDFRef.of(99999, 0)]));
    expect(pdfStructureWriterService.figureOwnContentKinds(doc, 'figure_p1_mc0')).toBeNull();
    expect(pdfStructureWriterService.figureCoversOtherTaggedContent(doc, 'figure_p1_mc0')).toBeNull();
  });
});

describe('figureOwnText: a credit split into kerned pieces stays whole', () => {
  it('joins the pieces, so the furniture check reads the credit', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 800]);
    writePageContent(
      doc,
      1,
      '/Figure <</MCID 0 >>BDC\nq 200 0 0 200 50 50 cm /Im0 Do Q\nEMC\n/Figure <</MCID 1 >>BDC\nBT [(Jane R)20 (oe/i)-10 (St)15 (oc)20 (kphot)10 (o/Get)30 (t)25 (y Images)]TJ ET\nEMC\n'
    );
    const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), K: [0, 1], Pg: page.ref }));
    const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [figureRef] }));
    (doc.context.lookup(figureRef) as PDFDict).set(PDFName.of('P'), documentRef);
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef })));

    const own = pdfStructureWriterService.figureOwnText(doc, 'figure_p1_mc0');

    expect(own.pieces).toEqual(['Jane Roe/iStockphoto/Getty Images']);
    expect(own.pieces.every((p) => isAltFurniture(p))).toBe(true);
  });
});
