/**
 * pac-report-parser on synthetic PAC-style reports: text items laid out
 * like PAC 2026's report table (header row, count columns, right-aligned
 * numbers, group headings), and real PDFs drawn with pdf-lib in the same
 * layout and read back through pdfjs. All values are made up.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { parsePacReportItems, readPacReport, pacTotals, type PacTextItem } from '../../../../src/services/pdf/pac-report-parser';

const CHAR_W = 5;
const COL = { passed: 330, warned: 400, failed: 490 }; // header left edges
const HEADER_W = { passed: 30, warned: 32, failed: 28 };

type Counts = [string, string, string];
type Line = { group: string } | { label: string; counts: Counts };

const PDFUA_ROWS: Line[] = [
  { group: 'Basic Requirements' },
  { label: 'PDF Syntax', counts: ['1200', '-', '-'] },
  { label: 'Fonts', counts: ['15', '-', '-'] },
  { label: 'Content', counts: ['45000', '-', '2'] },
  { label: 'Embedded Files', counts: ['-', '-', '-'] },
  { label: 'Natural language', counts: ['900', '3', '-'] },
  { group: 'Logical structure' },
  { label: 'Structure elements', counts: ['120', '-', '-'] },
  { label: 'Structure tree', counts: ['800', '-', '-'] },
  { label: 'Role mapping', counts: ['700', '-', '1'] },
  { label: 'Alternative Descriptions', counts: ['30', '-', '-'] },
  { group: 'Metadata and Settings' },
  { label: 'Metadata', counts: ['4', '-', '-'] },
  { label: 'Document settings', counts: ['9', '-', '-'] },
];

const WCAG_IDS = ['1.1', '1.2', '1.3', '1.4', '2.1', '2.2', '2.3', '2.4', '2.5', '3.1', '3.2', '3.3', '4.1'];
const WCAG_ROWS: Line[] = WCAG_IDS.map((id, i) => ({ label: `${id} Guideline ${i + 1}`, counts: [String(10 * (i + 1)), '-', id === '1.4' ? '7' : '-'] as Counts }));

/** Text items for a report: header block, the Standard field, the table, an "about" block. */
function reportItems(standard: string, lines: Line[], opts: { header?: boolean } = {}): PacTextItem[] {
  const items: PacTextItem[] = [];
  const put = (str: string, x: number, y: number) => items.push({ str, x, y, width: str.length * CHAR_W, page: 1 });
  /** Right-aligned under a header, as PAC prints counts. */
  const putRight = (str: string, col: keyof typeof COL, y: number) => put(str, COL[col] + HEADER_W[col] + 4 - str.length * CHAR_W, y);
  put('PAC Test Report', 74, 786);
  put('Title', 215, 720);
  put('Synthetic Test Document', 215, 700);
  put('Date/Time', 74, 500);
  put('Standard', 286, 500);
  put('2026-01-01 10:00', 74, 485);
  put(standard, 286, 485);
  let y = 456;
  if (opts.header !== false) {
    put('CHECKPOINT', 74, y);
    put('PASSED', COL.passed, y);
    put('WARNED', COL.warned, y);
    put('FAILED', COL.failed, y);
  }
  for (const l of lines) {
    y -= 16;
    if ('group' in l) { put(l.group, 74, y); continue; }
    put(l.label, 74, y);
    putRight(l.counts[0], 'passed', y);
    putRight(l.counts[1], 'warned', y);
    putRight(l.counts[2], 'failed', y);
  }
  put('ABOUT PAC', 74, y - 40);
  put('Version:', 74, y - 60);
  put('26.0.0.0', 113, y - 60);
  return items;
}

describe('parsePacReportItems', () => {
  it('reads all 11 PDF/UA categories by column, with "-" as 0', () => {
    const r = parsePacReportItems(reportItems('PDF/UA-1', PDFUA_ROWS));
    expect(r.status).toBe('parsed');
    if (r.status !== 'parsed' || r.kind !== 'pdfua') throw new Error('expected a PDF/UA parse');
    expect(r.standard).toBe('PDF/UA-1');
    expect(r.categories).toHaveLength(11);
    expect(r.categories.find((c) => c.key === 'content')).toEqual({ key: 'content', passed: 45000, warned: 0, failed: 2 });
    expect(r.categories.find((c) => c.key === 'embedded_files')).toEqual({ key: 'embedded_files', passed: 0, warned: 0, failed: 0 });
    expect(r.categories.find((c) => c.key === 'natural_language')).toEqual({ key: 'natural_language', passed: 900, warned: 3, failed: 0 });
    expect(pacTotals(r.categories)).toEqual({ pass: 48778, warned: 3, fail: 3 });
  });

  it('reads the WCAG report as guideline rows', () => {
    const r = parsePacReportItems(reportItems('WCAG 2.2', WCAG_ROWS));
    if (r.status !== 'parsed' || r.kind !== 'wcag') throw new Error('expected a WCAG parse');
    expect(r.guidelines.map((g) => g.id)).toEqual(WCAG_IDS);
    expect(r.guidelines.find((g) => g.id === '1.4')).toEqual({ id: '1.4', passed: 40, warned: 0, failed: 7 });
    expect(pacTotals(r.guidelines).fail).toBe(7);
  });

  it('a WCAG 2.0 report has no guideline 2.5', () => {
    const rows = WCAG_ROWS.filter((l) => !('label' in l) || !l.label.startsWith('2.5'));
    const r = parsePacReportItems(reportItems('WCAG 2.0', rows));
    expect(r).toMatchObject({ status: 'parsed', kind: 'wcag' });
  });

  it('reads counts with thousands separators', () => {
    const rows = PDFUA_ROWS.map((l) => ('label' in l && l.label === 'Content' ? { ...l, counts: ['45,000', '-', '2'] as Counts } : l));
    const r = parsePacReportItems(reportItems('PDF/UA-1', rows));
    if (r.status !== 'parsed' || r.kind !== 'pdfua') throw new Error('expected a PDF/UA parse');
    expect(r.categories.find((c) => c.key === 'content')!.passed).toBe(45000);
  });

  describe('unreadable, never zeros', () => {
    const unreadable = (items: PacTextItem[]) => parsePacReportItems(items);

    it('no Standard field', () => {
      expect(unreadable(reportItems('Some other standard', PDFUA_ROWS))).toEqual({ status: 'unreadable', reason: 'unknown-standard' });
    });

    it('both standards named', () => {
      const items = reportItems('PDF/UA-1', PDFUA_ROWS);
      items.push({ str: 'WCAG 2.2', x: 400, y: 485, width: 40, page: 1 });
      expect(unreadable(items)).toMatchObject({ status: 'unreadable', reason: 'unknown-standard' });
    });

    it('no PASSED / WARNED / FAILED header', () => {
      expect(unreadable(reportItems('PDF/UA-1', PDFUA_ROWS, { header: false }))).toMatchObject({ status: 'unreadable', reason: 'no-counts-table', kind: 'pdfua' });
    });

    it('a missing category', () => {
      const rows = PDFUA_ROWS.filter((l) => !('label' in l) || l.label !== 'Fonts');
      expect(unreadable(reportItems('PDF/UA-1', rows))).toMatchObject({ status: 'unreadable', reason: 'missing-rows' });
    });

    it('a repeated category', () => {
      expect(unreadable(reportItems('PDF/UA-1', [...PDFUA_ROWS, { label: 'Fonts', counts: ['1', '-', '-'] }]))).toMatchObject({ reason: 'repeated-row' });
    });

    it('an unknown row', () => {
      expect(unreadable(reportItems('PDF/UA-1', [...PDFUA_ROWS, { label: 'Something new', counts: ['1', '-', '-'] }]))).toMatchObject({ reason: 'unknown-row' });
    });

    it('a row missing a value', () => {
      const items = reportItems('PDF/UA-1', PDFUA_ROWS);
      const content = items.find((i) => i.str === 'Content')!;
      const failedCell = items.findIndex((i) => i.y === content.y && i.x > COL.failed - 10);
      items.splice(failedCell, 1);
      expect(unreadable(items)).toMatchObject({ reason: 'row-values' });
    });

    it('a value that is not a count', () => {
      const rows = PDFUA_ROWS.map((l) => ('label' in l && l.label === 'Fonts' ? { ...l, counts: ['n/a', '-', '-'] as Counts } : l));
      expect(unreadable(reportItems('PDF/UA-1', rows))).toMatchObject({ reason: 'row-values' });
    });

    it('a WCAG row that is not a guideline', () => {
      expect(unreadable(reportItems('WCAG 2.2', [...WCAG_ROWS, { label: '5.1 Not a guideline', counts: ['1', '-', '-'] }]))).toMatchObject({ reason: 'unknown-row', kind: 'wcag' });
    });
  });
});

/** A one-page PDF drawn with pdf-lib in the report layout, counts right-aligned. */
async function reportPdf(standard: string, lines: Line[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  const size = 9;
  const draw = (s: string, x: number, y: number) => page.drawText(s, { x, y, size, font });
  const right = (s: string, col: keyof typeof COL, y: number) => {
    const headerRight = COL[col] + font.widthOfTextAtSize(col.toUpperCase(), size);
    draw(s, headerRight + 4 - font.widthOfTextAtSize(s, size), y);
  };
  draw('PAC Test Report', 74, 786);
  draw('Standard', 286, 500);
  draw(standard, 286, 485);
  draw('CHECKPOINT', 74, 456);
  draw('PASSED', COL.passed, 456);
  draw('WARNED', COL.warned, 456);
  draw('FAILED', COL.failed, 456);
  let y = 456;
  for (const l of lines) {
    y -= 16;
    if ('group' in l) { draw(l.group, 74, y); continue; }
    draw(l.label, 74, y);
    right(l.counts[0], 'passed', y);
    right(l.counts[1], 'warned', y);
    right(l.counts[2], 'failed', y);
  }
  draw('ABOUT PAC', 74, y - 40);
  return doc.save();
}

describe('readPacReport', () => {
  it('reads a PDF/UA report PDF', async () => {
    const r = await readPacReport(await reportPdf('PDF/UA-1', PDFUA_ROWS));
    if (r.status !== 'parsed' || r.kind !== 'pdfua') throw new Error(`expected a PDF/UA parse, got ${JSON.stringify(r)}`);
    expect(pacTotals(r.categories)).toEqual({ pass: 48778, warned: 3, fail: 3 });
  });

  it('reads a WCAG report PDF as WCAG', async () => {
    const r = await readPacReport(await reportPdf('WCAG 2.2', WCAG_ROWS));
    expect(r).toMatchObject({ status: 'parsed', kind: 'wcag', standard: 'WCAG 2.2' });
  });

  it('a file that is not a PDF is unreadable', async () => {
    expect(await readPacReport(new TextEncoder().encode('plain text, not a PDF'))).toEqual({ status: 'unreadable', reason: 'not-a-pdf' });
  });

  it('a broken PDF is unreadable', async () => {
    expect(await readPacReport(new TextEncoder().encode('%PDF-1.7\nnot really a pdf'))).toMatchObject({ status: 'unreadable', reason: 'pdf-error' });
  });

  it('a PDF with no counts table is unreadable', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    doc.addPage([595, 842]).drawText('Standard PDF/UA-1 and nothing else', { x: 74, y: 700, size: 9, font });
    expect(await readPacReport(await doc.save())).toMatchObject({ status: 'unreadable' });
  });
});
