/**
 * The document title from the title page (QC Theme D, F-01), on synthetic
 * front matter built with pdf-lib and read back through pdfjs.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  readTitlePageTitle,
  chooseTitle,
  groupLines,
  toTextRuns,
} from '../../../../src/services/pdf/title-page-text';

type Text = { text: string; size: number; y: number; x?: number };

async function buildPdf(pages: Text[][]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const texts of pages) {
    const page = doc.addPage([432, 648]);
    for (const t of texts) page.drawText(t.text, { x: t.x ?? 48, y: t.y, size: t.size, font });
  }
  return Buffer.from(await doc.save());
}

/** Body text filling a page: enough 10pt lines to set the body median. */
function bodyPage(lines = 30): Text[] {
  return Array.from({ length: lines }, (_, i) => ({ text: `Body line ${i + 1} of ordinary prose.`, size: 10, y: 600 - i * 18 }));
}

const HALF_TITLE: Text[] = [{ text: 'A Field Guide to Rivers', size: 20, y: 450 }];
const TITLE_PAGE: Text[] = [
  { text: 'A Field Guide', size: 28, y: 480 },
  { text: 'to Rivers', size: 28, y: 448 },
  { text: 'Crossings, Currents and Floods', size: 16, y: 412 },
  { text: 'by A. Author', size: 12, y: 300 },
  { text: 'Example Press', size: 10, y: 80 },
];
const COPYRIGHT: Text[] = [
  { text: 'Copyright 2026 Example Press. All rights reserved.', size: 8, y: 200 },
  { text: 'ISBN 978-0-306-40615-7', size: 8, y: 186 },
];
const CONTENTS: Text[] = [{ text: 'Contents', size: 24, y: 560 }, { text: 'Chapter 1 Sources 1', size: 11, y: 520 }];

describe('readTitlePageTitle', () => {
  it('reads a wrapped title and its subtitle from the title page after a half-title', async () => {
    const buf = await buildPdf([[], HALF_TITLE, TITLE_PAGE, COPYRIGHT, CONTENTS, bodyPage()]);
    expect(await readTitlePageTitle(buf, 'synthetic.pdf')).toBe('A Field Guide to Rivers: Crossings, Currents and Floods');
  });

  it('uses the half-title when it is the only title page', async () => {
    const buf = await buildPdf([HALF_TITLE, COPYRIGHT, bodyPage(), bodyPage()]);
    expect(await readTitlePageTitle(buf, 'synthetic.pdf')).toBe('A Field Guide to Rivers');
  });

  it('never appends the author line', async () => {
    const titleOnly: Text[] = [{ text: 'River Ecology', size: 30, y: 460 }, { text: 'by A. Author', size: 14, y: 420 }];
    const buf = await buildPdf([titleOnly, bodyPage()]);
    expect(await readTitlePageTitle(buf, 'synthetic.pdf')).toBe('River Ecology');
  });

  it('declines when nothing in the front matter stands out from the body text', async () => {
    const buf = await buildPdf([bodyPage(), bodyPage()]);
    expect(await readTitlePageTitle(buf, 'synthetic.pdf')).toBeNull();
  });

  it('stops at the Contents page: large text after it is not the title', async () => {
    const buf = await buildPdf([COPYRIGHT, CONTENTS, [{ text: 'Chapter One', size: 30, y: 500 }], bodyPage()]);
    expect(await readTitlePageTitle(buf, 'synthetic.pdf')).toBeNull();
  });

  it('rejects large text that is a file name', async () => {
    const buf = await buildPdf([[{ text: 'Book_123456_draft', size: 30, y: 460 }], bodyPage()]);
    expect(await readTitlePageTitle(buf, 'synthetic.pdf')).toBeNull();
  });

  it('returns null for bytes that are not a PDF', async () => {
    expect(await readTitlePageTitle(Buffer.from('not a pdf'), 'broken.pdf')).toBeNull();
  });
});

describe('title shapes seen on real front matter', () => {
  const bodyLines = Array.from({ length: 12 }, (_, i) => ({ text: 'body text', y: 200 - i * 12, size: 10 }));

  it('reads a subtitle set well below the title (about 2.6 title lines down)', () => {
    const page = [
      { text: 'A Field Guide to Rivers', y: 503, size: 22 },
      { text: 'Crossings, Currents', y: 445, size: 16 },
      { text: 'and Floods', y: 425, size: 16 },
      { text: 'A. Author, PhD', y: 371, size: 14 },
      ...bodyLines,
    ];
    expect(chooseTitle([page])?.title).toBe('A Field Guide to Rivers: Crossings, Currents and Floods');
  });

  it('keeps a two-line title set in two sizes as one title, then adds the subtitle', () => {
    const page = [
      { text: 'Coastal', y: 375, size: 63.8 },
      { text: 'Wetlands', y: 315, size: 50 },
      { text: 'A Survey Manual', y: 251, size: 30 },
      ...bodyLines,
    ];
    expect(chooseTitle([page])?.title).toBe('Coastal Wetlands: A Survey Manual');
  });

  it('never takes a large credit line as a continuation of the title', () => {
    const page = [{ text: 'River Ecology', y: 500, size: 30 }, { text: 'by A. Author', y: 460, size: 24 }, ...bodyLines];
    expect(chooseTitle([page])?.title).toBe('River Ecology');
  });

  it('keeps a wrapped title line that starts with "with"', () => {
    const page = [{ text: 'Walking', y: 500, size: 30 }, { text: 'with Rivers', y: 466, size: 30 }, ...bodyLines];
    expect(chooseTitle([page])?.title).toBe('Walking with Rivers');
  });

  it('appends an edition line with a comma', () => {
    const page = [{ text: 'River Surveys', y: 500, size: 40 }, { text: 'Third Edition', y: 450, size: 20 }, ...bodyLines];
    expect(chooseTitle([page])?.title).toBe('River Surveys, Third Edition');
  });

  it('reads overprinted text once', () => {
    const item = (str: string, x: number, width: number) => ({ str, transform: [100, 0, 0, 100, x, 548], width });
    const lines = groupLines(toTextRuns([item('Blue', 98, 190), item('Blue River', 98, 416), item('River', 316, 199)]));
    expect(lines.map((l) => l.text)).toEqual(['Blue River']);
  });
});

describe('line grouping', () => {
  const item = (str: string, x: number, y: number, size: number, width: number, hasEOL = false) =>
    ({ str, transform: [size, 0, 0, size, x, y], width, hasEOL });

  it('keeps a space between words drawn as separate runs, and none inside a split word', () => {
    const lines = groupLines(toTextRuns([
      item('Upper', 10, 100, 12, 30),
      item('Tributaries', 45, 100, 12, 80), // 5pt gap: a word space
      item('Confl', 10, 80, 12, 36),
      item('uence', 46, 80, 12, 30), // touching: one word
    ]));
    expect(lines.map((l) => l.text)).toEqual(['Upper Tributaries', 'Confluence']);
  });

  it('mends a hyphen at the end of a wrapped title line', () => {
    const pages = [[
      { text: 'Rivers and Water-', y: 500, size: 30 },
      { text: 'sheds', y: 470, size: 30 },
      ...Array.from({ length: 10 }, (_, i) => ({ text: 'body', y: 300 - i * 12, size: 10 })),
    ]];
    expect(chooseTitle(pages)?.title).toBe('Rivers and Watersheds');
  });
});
