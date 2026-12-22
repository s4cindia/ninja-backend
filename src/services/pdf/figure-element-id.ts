/**
 * The element id a Figure's own issues carry, "figure_p{page}_mc{mcid}":
 * the struct-tree figure audit (pdf-figure-structtree.validator.ts) raises a
 * Figure's missing-alt issue under it, and alt-text drafting stores the
 * figure's classification and drafts under that issue's element id. The
 * image extractor gives each image the same id for the Figure it resolves
 * to (ImageInfo.figureElementId), so the alt-text audit can find what was
 * stored for that Figure. One rule for both, here.
 */
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, type PDFDocument } from 'pdf-lib';

/**
 * The Figure's first marked-content reference in its own /K: a bare MCID, or
 * a marked-content reference dict (with its own /Pg, which the caller may
 * use for the page). Undefined when /K holds no MCID at that level.
 */
export function firstFigureMcid(doc: Pick<PDFDocument, 'context'>, figure: PDFDict): { mcid: number; pg?: unknown } | undefined {
  const k = figure.get(PDFName.of('K'));
  const items = k instanceof PDFArray ? k.asArray() : k === undefined ? [] : [k];
  for (const raw of items) {
    const item = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
    if (item instanceof PDFNumber) return { mcid: item.asNumber() };
    if (item instanceof PDFDict) {
      const mcid = item.get(PDFName.of('MCID'));
      if (mcid instanceof PDFNumber) return { mcid: mcid.asNumber(), pg: item.get(PDFName.of('Pg')) };
    }
  }
  return undefined;
}

/** "figure_p{page}_mc{mcid}". */
export function figureElementId(pageNumber: number, mcid: number): string {
  return `figure_p${pageNumber}_mc${mcid}`;
}
