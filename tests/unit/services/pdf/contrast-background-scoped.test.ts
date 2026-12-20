/**
 * The solid fill directly under a text run: transparency elsewhere on the
 * page does not hide it, and paint over the text, or the text itself drawn
 * with transparency, gives no reading. Synthetic pages only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, StandardFonts } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import {
  glyphCoreBox,
  operatorListOf,
  solidBackgroundFromOperatorList,
  textShowOpIndices,
} from '../../../../src/services/pdf/contrast-solid-background';
import { measureItemsByStream } from '../../../../src/services/pdf/contrast-stream-measure';
import { pdfAuditService } from '../../../../src/services/pdf/pdf-audit.service';

const SIZE = 300;

/** A page with Helvetica /F1, /Half (ca 0.5) and /Mult (Multiply) graphics states. */
async function pdf(content: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([SIZE, SIZE]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.node.setFontDictionary(PDFName.of('F1'), font.ref);
  const ctx = doc.context;
  (page.node.Resources() as PDFDict).set(PDFName.of('ExtGState'), ctx.obj({
    Half: ctx.obj({ Type: 'ExtGState', ca: 0.5 }),
    Mult: ctx.obj({ Type: 'ExtGState', BM: 'Multiply' }),
  }));
  writePageContent(doc, 1, content);
  return Buffer.from(await doc.save());
}

async function page(content: string) {
  const ops = await operatorListOf(await pdf(content));
  if (!ops) throw new Error('no operator list');
  return { content, ops };
}

// "Header" at x 50, baseline 200, 10 pt (about 32 pt wide), on a grey band.
const ITEM = { x: 50, baselineY: 200, width: 32, height: 10 };
const CORE = glyphCoreBox({ x: ITEM.x, y: SIZE - ITEM.baselineY, width: ITEM.width, height: ITEM.height, pageHeight: SIZE });
const BAND = '0.2 0.2 0.2 rg 40 190 120 25 re f';
const TEXT = 'BT /F1 10 Tf 1 1 1 rg 1 0 0 1 50 200 Tm (Header) Tj ET';
const FADED_ELSEWHERE = 'q /Half gs 0.9 0 0 rg 10 10 60 60 re f Q';

/** The background of the page's only text show, scoped to that show. */
async function scoped(content: string) {
  const { ops } = await page(content);
  const [show] = textShowOpIndices(ops);
  return solidBackgroundFromOperatorList(ops, CORE, { first: show, last: show });
}

describe('solidBackgroundFromOperatorList scoped to a text run', () => {
  it('finds the band under the text when transparency is used elsewhere on the page', async () => {
    const content = [FADED_ELSEWHERE, BAND, TEXT].join('\n');
    const bg = await scoped(content);
    expect(bg?.fromFill).toBe(true);
    expect(bg!.rgb[0]).toBeCloseTo(0.2, 1);
    // Unscoped, any transparency on the page still gives no reading.
    expect(solidBackgroundFromOperatorList((await page(content)).ops, CORE)).toBeNull();
  });

  it('finds the band when a blend mode is used elsewhere', async () => {
    expect((await scoped(['q /Mult gs 0 0 1 rg 200 10 60 60 re f Q', BAND, TEXT].join('\n')))?.fromFill).toBe(true);
  });

  it('gives no reading when a transparent fill under the text is the last paint there', async () => {
    expect(await scoped([BAND, 'q /Half gs 0 0 1 rg 40 190 120 25 re f Q', TEXT].join('\n'))).toBeNull();
  });

  it('reads an opaque fill laid over an earlier transparent one', async () => {
    const bg = await scoped(['q /Half gs 0 0 1 rg 40 190 120 25 re f Q', BAND, TEXT].join('\n'));
    expect(bg!.rgb[0]).toBeCloseTo(0.2, 1);
  });

  it('gives no reading when the text is drawn with transparency', async () => {
    expect(await scoped([BAND, 'q /Half gs', TEXT, 'Q'].join('\n'))).toBeNull();
  });

  it('gives no reading when something is painted over the text afterwards', async () => {
    expect(await scoped([BAND, TEXT, '0.2 0.2 0.2 rg 45 195 40 10 re f'].join('\n'))).toBeNull();
  });

  it('ignores paint after the text that does not reach it', async () => {
    expect((await scoped([BAND, TEXT, '0 0 1 rg 200 10 40 40 re f'].join('\n')))?.fromFill).toBe(true);
  });
});

describe('measureItemsByStream: transparency elsewhere, and completeness', () => {
  it('measures text on a solid band on a page that uses transparency elsewhere', async () => {
    const { content, ops } = await page([FADED_ELSEWHERE, BAND, TEXT].join('\n'));
    const [m] = measureItemsByStream(content, ops, [ITEM]);
    expect(m?.background).toBe('#333333');
    expect(m?.complete).toBe(true);
  });

  it('is not complete when a run of the item cannot be measured', async () => {
    // "He" in fill mode, "ader" stroked (Tr 1): only "He" is measured.
    const { content, ops } = await page([
      BAND,
      'BT /F1 10 Tf 1 1 1 rg 1 0 0 1 50 200 Tm (He) Tj ET',
      'BT /F1 10 Tf 1 Tr 1 1 1 rg 1 0 0 1 62 200 Tm (ader) Tj ET',
    ].join('\n'));
    const [m] = measureItemsByStream(content, ops, [ITEM]);
    expect(m?.text).toBe('#ffffff');
    expect(m?.complete).toBe(false);
  });

  it('is not complete when the item starts part-way into the measured text', async () => {
    // The item's box starts 10 pt left of the only run in it.
    const { content, ops } = await page([BAND, 'BT /F1 10 Tf 1 1 1 rg 1 0 0 1 60 200 Tm (Header) Tj ET'].join('\n'));
    const [m] = measureItemsByStream(content, ops, [{ ...ITEM, width: 42 }]);
    expect(m?.complete).toBe(false);
  });
});

describe('PdfContrastValidator: text on a backplate', () => {
  async function contrastIssues(content: string) {
    const report = await pdfAuditService.runAuditFromBuffer(await pdf(content), 'scoped-bg-test', 'test.pdf', 'custom', ['contrast']);
    return report.issues.filter((i) => i.code === 'COLOR-CONTRAST');
  }

  it('passes white text on a black plate drawn tight behind it on a green panel', async () => {
    // The plate is about the text's own size: the pixel sampler reads the
    // plate as the ink and the green around it as the background.
    expect(await contrastIssues([
      '0.35 0.5 0.15 rg 20 150 260 100 re f',
      '0 0 0 rg 48 197 92 12 re f',
      'BT /F1 9 Tf 1 1 1 rg 1 0 0 1 50 200 Tm (White on a plate) Tj ET',
    ].join('\n'))).toEqual([]);
  });

  it('still flags light grey text on a white plate drawn on a dark panel', async () => {
    const issues = await contrastIssues([
      '0.1 0.1 0.1 rg 20 150 260 100 re f',
      '1 1 1 rg 48 197 92 12 re f',
      'BT /F1 9 Tf 0.8 0.8 0.8 rg 1 0 0 1 50 200 Tm (Grey on a plate) Tj ET',
    ].join('\n'));
    expect(issues).toHaveLength(1);
    expect(issues[0].contrastData?.measuredBy).toBe('page-colours');
    expect(issues[0].contrastData?.background).toBe('#ffffff');
  });
});
