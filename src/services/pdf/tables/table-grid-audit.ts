/**
 * Audit-time grid planning for one-cell tables (TABLE-STRUCT-NO-HEADERS):
 * reads each candidate page once through pdfjs and attaches a plan (or the
 * reason it declined) to the table, for the apply step (table-grid-writer.ts).
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObject, PDFRef } from 'pdf-lib';
import type * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { logger } from '../../../lib/logger';
import { decodePageContent, mcidSpanFingerprints } from '../pdf-content-stream-io';
import { attributeDicts } from '../table-attributes';
import type { StructTable } from '../table-struct-check';
import { extractPageGridGeometry } from './table-grid-geometry';
import { hasFullWidthRuleInBbox, planTableGrid, type Box, type TableGridData } from './table-grid-plan';

const look = (doc: PDFDocument, o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);

/** The table's Layout /BBox (user space), or null. */
export function tableLayoutBBox(doc: PDFDocument, table: PDFDict): Box | null {
  for (const a of attributeDicts(doc, table)) {
    const b = look(doc, a.get(PDFName.of('BBox')));
    if (!(b instanceof PDFArray) || b.size() !== 4) continue;
    const n = b.asArray().map((x) => look(doc, x));
    if (n.every((x) => x instanceof PDFNumber)) {
      const [x0, y0, x1, y1] = n.map((x) => (x as PDFNumber).asNumber());
      return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
    }
  }
  return null;
}

/** Every MCID under a struct element (integers and MCR dictionaries), at any depth. */
export function mcidsUnder(doc: PDFDocument, dict: PDFDict, out = new Set<number>(), depth = 0): Set<number> {
  if (depth > 12) return out;
  const k = look(doc, dict.get(PDFName.of('K')));
  const items = k instanceof PDFArray ? k.asArray() : k === undefined ? [] : [k];
  for (const it of items) {
    const v = look(doc, it);
    if (v instanceof PDFNumber) out.add(v.asNumber());
    else if (v instanceof PDFDict) {
      const m = look(doc, v.get(PDFName.of('MCID')));
      if (m instanceof PDFNumber) out.add(m.asNumber());
      else mcidsUnder(doc, v, out, depth + 1);
    }
  }
  return out;
}

/** A table the grid rule applies to: no TH, and every row in one cell. */
export const isOneCellTable = (t: StructTable): boolean => t.thCount === 0 && t.rows.length === 1 && t.rows[0].length === 1;

/** A one-cell table's planned grid, and whether its bbox holds a full-width rule (table-prose-list-retag.ts). */
export interface TableGridAuditData {
  grid: TableGridData;
  /** undefined when the table has no Layout bbox to check: never checked, so the retag declines. */
  hasFullWidthRule: boolean | undefined;
}

/** Plans each one-cell table's grid; keyed by table object number. Never throws. */
export async function planTableGrids(
  doc: PDFDocument,
  pdfjsDoc: pdfjsLib.PDFDocumentProxy,
  tables: StructTable[],
): Promise<Map<number, TableGridAuditData>> {
  const out = new Map<number, TableGridAuditData>();
  const byPage = new Map<number, StructTable[]>();
  for (const t of tables) {
    if (!isOneCellTable(t) || t.pageNumber === null) continue;
    byPage.set(t.pageNumber, [...(byPage.get(t.pageNumber) ?? []), t]);
  }
  for (const [pageNumber, list] of byPage) {
    let page: pdfjsLib.PDFPageProxy | null = null;
    try {
      page = await pdfjsDoc.getPage(pageNumber);
      const geom = await extractPageGridGeometry(page);
      const content = decodePageContent(doc, pageNumber) ?? '';
      for (const t of list) {
        const bbox = tableLayoutBBox(doc, t.dict);
        const data = planTableGrid(geom, bbox, mcidsUnder(doc, t.dict));
        if (data.mode === 'grid') data.spanFingerprints = mcidSpanFingerprints(content, data.mcids);
        out.set(t.ref.objectNumber, { grid: data, hasFullWidthRule: bbox === null ? undefined : hasFullWidthRuleInBbox(geom, bbox) });
      }
    } catch (err) {
      logger.warn(`[TableGrid] page ${pageNumber}: grid planning failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      page?.cleanup();
    }
  }
  return out;
}
