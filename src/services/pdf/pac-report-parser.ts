/**
 * Reads the counts table out of a PAC 2026 report PDF.
 *
 * PAC exports one report per standard. Both share one layout: a
 * "CHECKPOINT / PASSED / WARNED / FAILED" header row, then one row per
 * checkpoint with a number (or "-" for none) under each count column,
 * with unnumbered group headings in between. The "Standard" field says
 * which report it is: "PDF/UA-1" (11 PDF/UA categories) or "WCAG 2.x"
 * (one row per WCAG guideline, 1.1 to 4.1).
 *
 * Everything is read by position: each number belongs to the count column
 * whose header it sits under. Anything that does not fit (no header, an
 * unknown or repeated row, a row without exactly one value per column, a
 * missing row) makes the report unreadable. Unreadable never becomes
 * zeros: a zero count would read as a pass.
 */

import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
// Sets pdfjs's GlobalWorkerOptions.workerSrc, as every pdfjs user here relies on.
import './pdf-parser.service';
import { PAC_CATEGORY_KEYS, type PacCategoryCount, type PacCategoryKey } from '../../schemas/pac-categories.schemas';
import { PAC_WCAG_GUIDELINES, type PacWcagGuidelineCount } from '../../schemas/pac-wcag.schemas';

export interface PacTextItem {
  str: string;
  /** Left edge and baseline, PDF user space. */
  x: number;
  y: number;
  width: number;
  page: number;
}

export type PacReportKind = 'pdfua' | 'wcag';

export type PacReportParse =
  | { status: 'parsed'; kind: 'pdfua'; standard: string; categories: PacCategoryCount[] }
  | { status: 'parsed'; kind: 'wcag'; standard: string; guidelines: PacWcagGuidelineCount[] }
  /** `kind` is set when the report type could be told even though its counts could not be read. */
  | { status: 'unreadable'; reason: PacUnreadableReason; kind?: PacReportKind; standard?: string };

export type PacUnreadableReason =
  | 'not-a-pdf'
  | 'too-large'
  | 'pdf-error'
  | 'unknown-standard'
  | 'no-counts-table'
  | 'row-values'
  | 'unknown-row'
  | 'repeated-row'
  | 'missing-rows';

/** Shown to the operator for each reason; the report itself is never quoted back. */
export const PAC_UNREADABLE_MESSAGES: Record<PacUnreadableReason, string> = {
  'not-a-pdf': 'The file is not a PDF. Upload the PDF report PAC exports.',
  'too-large': 'The file is far larger than a PAC report, so it was not read.',
  'pdf-error': 'The file could not be opened as a PDF.',
  'unknown-standard': 'The report does not say which standard it checked (PDF/UA or WCAG).',
  'no-counts-table': 'No PASSED / WARNED / FAILED table was found.',
  'row-values': 'A row of the counts table does not have one value per column.',
  'unknown-row': 'The counts table has a row this report type does not have.',
  'repeated-row': 'The counts table lists a row twice.',
  'missing-rows': 'The counts table is missing rows this report type always has.',
};

const PDFUA_LABELS: Record<string, PacCategoryKey> = {
  'pdf syntax': 'pdf_syntax',
  fonts: 'fonts',
  content: 'content',
  'embedded files': 'embedded_files',
  'natural language': 'natural_language',
  'structure elements': 'structure_elements',
  'structure tree': 'structure_tree',
  'role mapping': 'role_mapping',
  'alternative descriptions': 'alternative_descriptions',
  metadata: 'metadata',
  'document settings': 'document_settings',
};

const COLUMNS = ['passed', 'warned', 'failed'] as const;
type Column = (typeof COLUMNS)[number];

const ROW_TOLERANCE = 2;
/** A count: "-" (none), plain digits, or digits with thousands separators. */
const COUNT_RE = /^(?:-|\d+|\d{1,3}(?:[,.\u00a0\u202f ]\d{3})+)$/;
const PDFUA_STANDARD_RE = /^PDF\/UA-\d$/i;
const WCAG_STANDARD_RE = /^WCAG \d\.\d$/i;
const WCAG_ID_RE = /^(\d\.\d{1,2})$/;
/** A section heading after the table, e.g. the "about" block: all capitals, no counts. */
const SECTION_HEADING_RE = /^[A-Z][A-Z ]{3,}$/;
const MAX_PAGES = 10;

interface Row {
  page: number;
  y: number;
  items: PacTextItem[];
}

function rowsOf(items: PacTextItem[]): Row[] {
  const rows: Row[] = [];
  const sorted = items
    .filter((i) => i.str.trim() !== '')
    .sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x);
  for (const it of sorted) {
    const row = rows.find((r) => r.page === it.page && Math.abs(r.y - it.y) <= ROW_TOLERANCE);
    if (row) row.items.push(it);
    else rows.push({ page: it.page, y: it.y, items: [it] });
  }
  for (const r of rows) r.items.sort((a, b) => a.x - b.x);
  return rows;
}

const centre = (i: PacTextItem): number => i.x + i.width / 2;
const countValue = (s: string): number => (s === '-' ? 0 : Number(s.replace(/[^\d]/g, '')));

function detectStandard(items: PacTextItem[]): { kind: PacReportKind; standard: string } | null {
  const found = new Map<PacReportKind, string>();
  for (const i of items) {
    const s = i.str.trim();
    if (PDFUA_STANDARD_RE.test(s)) found.set('pdfua', s);
    else if (WCAG_STANDARD_RE.test(s)) found.set('wcag', s);
  }
  if (found.size !== 1) return null;
  const [[kind, standard]] = [...found];
  return { kind, standard };
}

/** Rows of label + one count per column, below each page's header row. */
function tableRows(rows: Row[]): Array<{ label: string; counts: Record<Column, number> }> | PacUnreadableReason {
  const out: Array<{ label: string; counts: Record<Column, number> }> = [];
  let headers = 0;
  for (const page of [...new Set(rows.map((r) => r.page))]) {
    const pageRows = rows.filter((r) => r.page === page);
    const hi = pageRows.findIndex((r) => COLUMNS.every((c) => r.items.some((i) => i.str.trim().toLowerCase() === c)));
    if (hi === -1) continue;
    headers++;
    const header = pageRows[hi];
    const colCentre = Object.fromEntries(
      COLUMNS.map((c) => [c, centre(header.items.find((i) => i.str.trim().toLowerCase() === c)!)]),
    ) as Record<Column, number>;
    const gaps = [colCentre.warned - colCentre.passed, colCentre.failed - colCentre.warned];
    const reach = 0.75 * Math.min(...gaps);
    const firstColumnEdge = colCentre.passed - reach;

    for (const row of pageRows.slice(hi + 1)) {
      const labelItems = row.items.filter((i) => centre(i) < firstColumnEdge);
      const valueItems = row.items.filter((i) => centre(i) >= firstColumnEdge);
      const label = labelItems.map((i) => i.str.trim()).join(' ').replace(/\s+/g, ' ');
      if (valueItems.length === 0) {
        if (SECTION_HEADING_RE.test(label)) break;
        continue; // a group heading inside the table
      }
      const counts: Partial<Record<Column, number>> = {};
      for (const v of valueItems) {
        const s = v.str.trim();
        if (!COUNT_RE.test(s)) return 'row-values';
        let best: Column | null = null;
        for (const c of COLUMNS) {
          if (Math.abs(centre(v) - colCentre[c]) <= reach && (!best || Math.abs(centre(v) - colCentre[c]) < Math.abs(centre(v) - colCentre[best]))) best = c;
        }
        if (!best || counts[best] !== undefined) return 'row-values';
        counts[best] = countValue(s);
      }
      if (COLUMNS.some((c) => counts[c] === undefined) || !label) return 'row-values';
      out.push({ label, counts: counts as Record<Column, number> });
    }
  }
  return headers === 0 ? 'no-counts-table' : out;
}

/** Parses text items already extracted from a PAC report. Pure; see readPacReport for a PDF. */
export function parsePacReportItems(items: PacTextItem[]): PacReportParse {
  const std = detectStandard(items);
  if (!std) return { status: 'unreadable', reason: 'unknown-standard' };
  const fail = (reason: PacUnreadableReason): PacReportParse => ({ status: 'unreadable', reason, ...std });

  const rows = tableRows(rowsOf(items));
  if (typeof rows === 'string') return fail(rows);

  if (std.kind === 'pdfua') {
    const byKey = new Map<PacCategoryKey, PacCategoryCount>();
    for (const r of rows) {
      const key = PDFUA_LABELS[r.label.toLowerCase()];
      if (!key) return fail('unknown-row');
      if (byKey.has(key)) return fail('repeated-row');
      byKey.set(key, { key, ...r.counts });
    }
    if (byKey.size !== PAC_CATEGORY_KEYS.length) return fail('missing-rows');
    return { status: 'parsed', kind: 'pdfua', standard: std.standard, categories: PAC_CATEGORY_KEYS.map((k) => byKey.get(k)!) };
  }

  const expected = PAC_WCAG_GUIDELINES.filter((g) => !(g.id === '2.5' && /2\.0$/.test(std.standard)));
  const byId = new Map<string, PacWcagGuidelineCount>();
  for (const r of rows) {
    const id = WCAG_ID_RE.exec(r.label.split(' ')[0])?.[1];
    if (!id || !expected.some((g) => g.id === id)) return fail('unknown-row');
    if (byId.has(id)) return fail('repeated-row');
    byId.set(id, { id, ...r.counts });
  }
  if (byId.size !== expected.length) return fail('missing-rows');
  return { status: 'parsed', kind: 'wcag', standard: std.standard, guidelines: expected.map((g) => byId.get(g.id)!) };
}

/** Reads a PAC report PDF's text and parses it. Never throws: a file it cannot read is 'unreadable'. */
export async function readPacReport(bytes: Uint8Array): Promise<PacReportParse> {
  if (Buffer.from(bytes.subarray(0, 1024)).indexOf('%PDF-') === -1) return { status: 'unreadable', reason: 'not-a-pdf' };
  let doc: pdfjsLib.PDFDocumentProxy | null = null;
  try {
    doc = await pdfjsLib.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false }).promise;
    const items: PacTextItem[] = [];
    for (let n = 1; n <= Math.min(doc.numPages, MAX_PAGES); n++) {
      const page = await doc.getPage(n);
      try {
        const content = await page.getTextContent();
        for (const it of content.items) {
          if (!('str' in it)) continue;
          items.push({ str: it.str, x: it.transform[4], y: it.transform[5], width: it.width, page: n });
        }
      } finally {
        page.cleanup();
      }
    }
    return parsePacReportItems(items);
  } catch {
    return { status: 'unreadable', reason: 'pdf-error' };
  } finally {
    if (doc) await doc.destroy().catch(() => {});
  }
}

/** Sums of a parsed report's columns. */
export function pacTotals(rows: Array<{ passed: number; warned: number; failed: number }>): { pass: number; warned: number; fail: number } {
  return rows.reduce((t, r) => ({ pass: t.pass + r.passed, warned: t.warned + r.warned, fail: t.fail + r.failed }), { pass: 0, warned: 0, fail: 0 });
}
