/**
 * PDF Table Text Outside Cells Validator (QC D-24)
 *
 * One manual-review issue per tagged table whose area holds text owned by a
 * structure element outside the table (see table-text-outside-cells.ts for
 * the rule and its exclusions). A table rebuild leaves cell text it could
 * not locate with the original element; a reviewer moves it into the cells.
 *
 * Moderate, no Matterhorn checkpoint claimed: it informs the reviewer and
 * is not by itself a PDF/UA failure.
 */
import type * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { AuditIssue } from '../../audit/base-audit.service';
import { ParsedPDF } from '../pdf-parser.service';
import { findTableTextOutsideCells, pagesWithTableContent, type PageTextRun } from '../table-text-outside-cells';
import { logger } from '../../../lib/logger';

export const TABLE_TEXT_OUTSIDE_CELLS_CODE = 'TABLE-TEXT-OUTSIDE-CELLS';
const MAX_SAMPLES_IN_MESSAGE = 8;

interface PdfjsTextItem { str?: string; transform?: number[]; width?: number; height?: number; type?: string; id?: string; tag?: string }

/** Positioned text runs of one page with their innermost MCID. */
export async function readPageTextRuns(pdfjsDoc: pdfjsLib.PDFDocumentProxy, pageNumber: number): Promise<PageTextRun[]> {
  const page = await pdfjsDoc.getPage(pageNumber);
  try {
    const content = await page.getTextContent({ includeMarkedContent: true });
    const runs: PageTextRun[] = [];
    const stack: Array<{ mcid: number | null; artifact: boolean }> = [];
    let artifactDepth = 0;
    for (const it of content.items as PdfjsTextItem[]) {
      if (it.type === 'beginMarkedContentProps' || it.type === 'beginMarkedContent') {
        const m = it.id ? /_mc(\d+)$/.exec(it.id) : null;
        const artifact = it.tag === 'Artifact';
        if (artifact) artifactDepth++;
        stack.push({ mcid: m ? Number(m[1]) : null, artifact });
        continue;
      }
      if (it.type === 'endMarkedContent') { if (stack.pop()?.artifact) artifactDepth--; continue; }
      // Text inside an Artifact sequence is not real content, whatever encloses it.
      if (artifactDepth > 0) continue;
      if (!it.str || !it.transform) continue;
      const [a, b, c, d, e, f] = it.transform;
      if (Math.abs(b) > 0.01 || Math.abs(c) > 0.01) continue; // rotated text: no reliable box
      const h = Math.hypot(c, d) || Math.hypot(a, b);
      let mcid: number | null = null;
      for (let k = stack.length - 1; k >= 0; k--) if (stack[k].mcid !== null) { mcid = stack[k].mcid; break; }
      runs.push({ text: it.str, x0: e, y0: f, x1: e + (it.width ?? 0), y1: f + h, mcid });
    }
    return runs;
  } finally {
    page.cleanup();
  }
}

class PdfTableTextOutsideCellsValidator {
  async validate(parsedPdf: ParsedPDF): Promise<{ issues: AuditIssue[]; metadata: { tablesAffected: number; runs: number } }> {
    const doc = parsedPdf.pdfLibDoc;
    const runsByPage = new Map<number, PageTextRun[]>();
    for (const page of pagesWithTableContent(doc)) runsByPage.set(page, await readPageTextRuns(parsedPdf.pdfjsDoc, page));
    const findings = findTableTextOutsideCells(doc, runsByPage);
    let counter = 0;
    const issues: AuditIssue[] = findings.map(f => {
      const pages = [...new Set(f.runs.map(r => r.page))];
      const samples = f.runs.slice(0, MAX_SAMPLES_IN_MESSAGE).map(r => `"${r.sample}" (page ${r.page})`).join(', ');
      return {
        id: `table-text-outside-cells-${++counter}`,
        source: 'pdf-table-text-outside-cells',
        severity: 'moderate',
        code: TABLE_TEXT_OUTSIDE_CELLS_CODE,
        message:
          `A table (${f.elementId}) on page ${pages.join(', ')} has ${f.runs.length} text run(s) inside its area that belong to a structure ` +
          `element outside the table: ${samples}${f.runs.length > MAX_SAMPLES_IN_MESSAGE ? ', ...' : ''}. Assistive technology ` +
          `reads them outside the table, so the cells they belong to read incomplete. When the outside text is the rest of a ` +
          `sentence, the table's area may have absorbed body text, so check the table's extent.`,
        wcagCriteria: ['1.3.1'],
        location: `Page ${pages[0]}`,
        suggestion: 'Manual review: move each listed run into the table cell it belongs to (or confirm it is not table content).',
        category: 'table',
        element: f.elementId,
        pageNumber: pages[0],
      };
    });
    const runs = findings.reduce((n, f) => n + f.runs.length, 0);
    logger.info(`[PdfTableTextOutsideCellsValidator] ${runs} run(s) outside cells in ${findings.length} table(s)`);
    return { issues, metadata: { tablesAffected: findings.length, runs } };
  }
}

export const pdfTableTextOutsideCellsValidator = new PdfTableTextOutsideCellsValidator();
