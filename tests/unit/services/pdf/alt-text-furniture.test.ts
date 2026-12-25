/**
 * alt-text-furniture.ts: the checks that keep a production slug or a photo
 * credit out of a Figure's alt text, and the math-evidence check in front of
 * the inline-math drafting step. Also dropEmptyFigures treating a slug-only
 * Figure as empty. All text here is invented.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFArray, PDFRef, PDFDict } from 'pdf-lib';
import {
  collapseLetterSpacing,
  looksLikeProductionSlug,
  looksLikePhotoCredit,
  isAltFurniture,
  isHeaderFooterStamp,
  transcriptHasMathEvidence,
} from '../../../../src/services/pdf/alt-text-furniture';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';

const SLUG = 'Q1234/Writer/AB CD.02/556677/final/R3';
const spaced = (s: string) => s.split('').filter((c) => c !== ' ').join(' ');

describe('collapseLetterSpacing', () => {
  it('joins runs of single letters back into words', () => {
    expect(collapseLetterSpacing(spaced('JaneDoe/Studio'))).toBe('JaneDoe / Studio');
  });

  it('leaves ordinary text alone', () => {
    expect(collapseLetterSpacing('Source Tributary Main channel')).toBe('Source Tributary Main channel');
    expect(collapseLetterSpacing('a b c')).toBe('a b c');
  });
});

describe('looksLikeProductionSlug', () => {
  it('matches a slug with a two-word part (the header/footer shape the figure-zone rule missed)', () => {
    expect(looksLikeProductionSlug(SLUG)).toBe(true);
  });

  it('matches the no-space figure-zone shape, and a letter-spaced slug', () => {
    expect(looksLikeProductionSlug('X1234/Smith/A01.01/123456/ab-R2')).toBe(true);
    expect(looksLikeProductionSlug(spaced('X1234/Smith/A01.01/123456'))).toBe(true);
  });

  it('never matches slash-joined labels with no number, a web path, or a sentence', () => {
    expect(looksLikeProductionSlug('Yes/No/Maybe/Unsure')).toBe(false);
    expect(looksLikeProductionSlug('www.example.com/a/b/1')).toBe(false);
    expect(looksLikeProductionSlug('Rivers carry 40 percent of the load to the delta')).toBe(false);
  });

  it('keeps the shared header/footer rule exactly as Seam-C had it (no number needed there)', () => {
    expect(isHeaderFooterStamp('Alpha/Beta/Gamma/Delta')).toBe(true);
    expect(isHeaderFooterStamp('example.com/c/d/e/f')).toBe(false);
  });
});

describe('looksLikePhotoCredit', () => {
  it('matches a credit naming a picture agency, letter-spaced or not', () => {
    expect(looksLikePhotoCredit('Jane Doe/Studio/Shutterstock')).toBe(true);
    expect(looksLikePhotoCredit(spaced('Jane Doe/Studio/Shutterstock'))).toBe(true);
  });

  it('matches the usual credit openings', () => {
    expect(looksLikePhotoCredit('Photo by Sam Lee')).toBe(true);
    expect(looksLikePhotoCredit('Courtesy of the River Museum')).toBe(true);
    expect(looksLikePhotoCredit('© 2020 Example Press')).toBe(true);
  });

  it('never matches labels, or a long passage that happens to name an agency', () => {
    expect(looksLikePhotoCredit('Source Tributary Main channel')).toBe(false);
    expect(looksLikePhotoCredit('Images of the river basin')).toBe(false);
    expect(looksLikePhotoCredit(`${'The delta grows each year as the river drops its load. '.repeat(3)}Shutterstock`)).toBe(false);
  });

  it('isAltFurniture is either one', () => {
    expect(isAltFurniture(SLUG)).toBe(true);
    expect(isAltFurniture('Photo by Sam Lee')).toBe(true);
    expect(isAltFurniture('Source Tributary')).toBe(false);
  });
});

describe('transcriptHasMathEvidence', () => {
  const t = (...lines: string[]) => ['Transcript of an inline mathematical expression:', ...lines].join('\n');

  it('finds a short raised, lowered or smaller-script piece, a symbol, or an operator', () => {
    expect(transcriptHasMathEvidence(t('[main] "P"', '[raised] "XL"'))).toBe(true);
    expect(transcriptHasMathEvidence(t('[main] "X"', '[smaller-script] "i"'))).toBe(true);
    expect(transcriptHasMathEvidence(t('[main] "V" [symbol] "X"'))).toBe(true);
    expect(transcriptHasMathEvidence(t('[main] "y = mx"'))).toBe(true);
  });

  it('finds none in ordinary words set in two type sizes', () => {
    expect(transcriptHasMathEvidence(t('[main] "River basin"', '[smaller-script] "upper and lower reaches"'))).toBe(false);
    expect(transcriptHasMathEvidence(t('[main] "Main channel"', '[lowered] "Tributary"'))).toBe(false);
  });
});

/** One page; one Figure whose /K is `mcids`, with `content` as the page's stream. */
async function docWithFigure(content: string, mcids: number[]) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 600]);
  writePageContent(doc, 1, content);
  const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), K: mcids, Pg: page.ref }));
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [figureRef] }));
  (doc.context.lookup(figureRef) as PDFDict).set(PDFName.of('P'), documentRef);
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef })));
  return { doc, figureRef, documentRef };
}

function inDocumentK(doc: PDFDocument, documentRef: PDFRef, figureRef: PDFRef): boolean {
  const k = (doc.context.lookup(documentRef) as PDFDict).get(PDFName.of('K'));
  return k instanceof PDFArray && k.asArray().some((x) => x instanceof PDFRef && x.objectNumber === figureRef.objectNumber);
}

describe('dropEmptyFigures: a slug-only Figure', () => {
  it('drops a Figure whose only text is a production slug', async () => {
    const content = `/Figure <</MCID 0 >>BDC\nBT\n(${SLUG})Tj\nET\nEMC\n`;
    const { doc, figureRef, documentRef } = await docWithFigure(content, [0]);

    const results = pdfStructureWriterService.dropEmptyFigures(doc);

    expect(results).toHaveLength(1);
    expect(results[0].success).toBe(true);
    expect(inDocumentK(doc, documentRef, figureRef)).toBe(false);
    expect(decodePageContent(doc, 1)).toContain('/Artifact BMC');
  });

  it('keeps a Figure that has labels as well as a slug', async () => {
    const content = `/Figure <</MCID 0 >>BDC\nBT\n(${SLUG})Tj\nET\nEMC\n/Figure <</MCID 1 >>BDC\nBT\n(Source Tributary)Tj\nET\nEMC\n`;
    const { doc, figureRef, documentRef } = await docWithFigure(content, [0, 1]);

    expect(pdfStructureWriterService.dropEmptyFigures(doc)).toHaveLength(0);
    expect(inDocumentK(doc, documentRef, figureRef)).toBe(true);
  });

  it('keeps a Figure whose only text is slash-joined labels with no number', async () => {
    const content = '/Figure <</MCID 0 >>BDC\nBT\n(Yes/No/Maybe/Unsure)Tj\nET\nEMC\n';
    const { doc, figureRef, documentRef } = await docWithFigure(content, [0]);

    expect(pdfStructureWriterService.dropEmptyFigures(doc)).toHaveLength(0);
    expect(inDocumentK(doc, documentRef, figureRef)).toBe(true);
  });
});

describe('figureOwnText / figureLeafMcids', () => {
  it('returns each MCID\'s text as its own piece, and the whole Figure\'s MCIDs', async () => {
    const content = `/Figure <</MCID 0 >>BDC\nBT\n(${SLUG})Tj\nET\nEMC\n/Figure <</MCID 1 >>BDC\nBT\n(Source Tributary)Tj\nET\nEMC\n`;
    const { doc } = await docWithFigure(content, [0, 1]);

    expect(pdfStructureWriterService.figureLeafMcids(doc, 'figure_p1_mc0')).toEqual([0, 1]);
    const own = pdfStructureWriterService.figureOwnText(doc, 'figure_p1_mc0');
    expect(own.pieces).toEqual([SLUG, 'Source Tributary']);
    expect(own.text).toBe(`${SLUG} Source Tributary`);
  });
});
