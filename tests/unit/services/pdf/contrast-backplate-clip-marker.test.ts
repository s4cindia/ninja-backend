/**
 * A backplate the contrast writer draws behind one run must not make the
 * text around it fail: it is clipped to the line spacing (never into another
 * line's or run's box), and it is drawn inside a sequence marked as a Ninja
 * backplate (an Artifact outside tagged content, a plain NinjaBackplate
 * sequence inside it), which the contrast check leaves out both when it
 * measures by page colours and when it samples pixels. Synthetic pages only.
 */
import { describe, it, expect, vi } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, PDFName, PDFDict, StandardFonts } from 'pdf-lib';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { textItemsOf } from '../../../../src/services/pdf/contrast-solid-background';
import { locateEnclosingTextObject } from '../../../../src/services/pdf/contrast-content-stream';
import {
  backplateCoversRun,
  computeBackplateRect,
  dedupeStackedBackplates,
  findPrecedingBackplate,
  spliceBackplate,
  type BackplateRect,
} from '../../../../src/services/pdf/pdf-contrast-backplate';
import { pdfAuditService } from '../../../../src/services/pdf/pdf-audit.service';
import { pdfContrastWriterService } from '../../../../src/services/pdf/pdf-contrast-writer.service';
import { verifyContrastInRegion, verifyBackplateContrast } from '../../../../src/services/pdf/color-contrast-verification';

// Pass-through by default; one writer test below steers the recolour tiers
// to fail (uncertain) so the writer reaches its backplate tier, the same way
// pdf-contrast-writer.test.ts's backplate tests do.
vi.mock('../../../../src/services/pdf/color-contrast-verification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/services/pdf/color-contrast-verification')>();
  return {
    ...actual,
    verifyContrastInRegion: vi.fn(actual.verifyContrastInRegion),
    verifyBackplateContrast: vi.fn(actual.verifyBackplateContrast),
  };
});

const SIZE = 300;
const GREEN = '0.1 0.42 0.23';

/** A one-page PDF with Helvetica /F1 and, when asked, a flat green image /Im1. */
async function pdf(content: string, withImage = false): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([SIZE, SIZE]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.node.setFontDictionary(PDFName.of('F1'), font.ref);
  if (withImage) {
    const canvas = createCanvas(4, 4);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'rgb(26, 107, 59)';
    ctx.fillRect(0, 0, 4, 4);
    const image = await doc.embedPng(canvas.toBuffer('image/png'));
    (page.node.Resources() as PDFDict).set(PDFName.of('XObject'), doc.context.obj({ Im1: image.ref }));
  }
  writePageContent(doc, 1, content);
  return Buffer.from(await doc.save());
}

async function contrastIssues(content: string, withImage = false) {
  const report = await pdfAuditService.runAuditFromBuffer(await pdf(content, withImage), 'backplate-clip-test', 'test.pdf', 'custom', ['contrast']);
  return report.issues.filter((i) => i.code === 'COLOR-CONTRAST');
}

/** A black backplate behind the run whose text starts with `marker`, drawn the way the writer draws it. */
function withPlate(content: string, marker: string, rect: BackplateRect): string {
  const enclosing = locateEnclosingTextObject(content, content.indexOf(marker));
  if (!enclosing) throw new Error('no enclosing text object');
  const spliced = spliceBackplate(content, enclosing, rect, [0, 0, 0]);
  if (!spliced) throw new Error('splice failed');
  return spliced;
}

const overlaps = (r: BackplateRect, b: { x: number; baselineY: number; width: number; height: number }): boolean =>
  r.x < b.x + b.width - 0.01 && r.x + r.width > b.x + 0.01 && r.y < b.baselineY + b.height - 0.01 && r.y + r.height > b.baselineY + 0.01;

describe('backplate on tight leading', () => {
  // 11 pt white text on 13 pt lines over a green panel; the middle line is
  // in a pale green that fails on the panel and gets a black backplate.
  const content = [
    `${GREEN} rg 20 120 260 100 re f`,
    'BT /F1 11 Tf 1 1 1 rg 1 0 0 1 40 180 Tm (alpha beta gamma) Tj ET',
    'BT /F1 11 Tf 0.6 0.75 0.65 rg 1 0 0 1 40 167 Tm (delta epsilon) Tj ET',
    'BT /F1 11 Tf 1 1 1 rg 1 0 0 1 40 154 Tm (zeta eta theta) Tj ET',
  ].join('\n');

  async function plate() {
    const items = await textItemsOf(await pdf(content));
    if (!items) throw new Error('no text items');
    const middle = items.find((it) => Math.abs(it.baselineY - 167) < 0.5)!;
    const box = { x: middle.x, y: SIZE - middle.baselineY, width: middle.width, height: middle.height, pageHeight: SIZE };
    return { items, middle, rect: computeBackplateRect(box, items) };
  }

  it('stops the plate at the line above, keeps the line below\'s glyphs clear, and keeps the run covered', async () => {
    const { items, middle, rect } = await plate();
    const above = items.filter((it) => it.baselineY > middle.baselineY + 1);
    const below = items.filter((it) => it.baselineY < middle.baselineY - 1);
    for (const other of above) expect(overlaps(rect, other)).toBe(false);
    // The line below: only the run's own descender padding reaches into its
    // box, never the body of its glyphs (above ~0.55 of the font size).
    for (const other of below) expect(rect.y).toBeGreaterThanOrEqual(other.baselineY + 0.55 * other.height);
    expect(rect.x).toBeLessThanOrEqual(middle.x);
    expect(rect.x + rect.width).toBeGreaterThanOrEqual(middle.x + middle.width);
    expect(rect.y).toBeLessThanOrEqual(middle.baselineY - 0.3 * middle.height + 0.01);
    expect(rect.y + rect.height).toBeGreaterThanOrEqual(middle.baselineY + middle.height);
  });

  it('keeps the run\'s descenders covered when the line below is set at the font size', () => {
    // 11 pt on 11 pt: the line below's box reaches right up to the run's baseline.
    const run = { x: 40, baselineY: 167, width: 60, height: 11 };
    const below = { x: 40, baselineY: 156, width: 60, height: 11 };
    const rect = computeBackplateRect({ x: run.x, y: SIZE - run.baselineY, width: run.width, height: run.height, pageHeight: SIZE }, [run, below]);
    expect(rect.y).toBeLessThanOrEqual(run.baselineY - 0.3 * run.height + 0.01);
  });

  it('leaves the neighbouring lines passing once the plate is drawn', async () => {
    const { rect } = await plate();
    expect(await contrastIssues(withPlate(content, '(delta', rect))).toEqual([]);
  });
});

describe('backplate with the line below drawn first (11 pt on 11 pt)', () => {
  const run = { x: 40, baselineY: 167, width: 60, height: 11 };
  const runBox = { x: run.x, y: SIZE - run.baselineY, width: run.width, height: run.height, pageHeight: SIZE };
  const below = { x: 40, baselineY: 156, width: 60, height: 11 };

  it('stops the plate at the earlier line\'s top, so its ascenders stay visible, and reports the run not covered', () => {
    const rect = computeBackplateRect(runBox, [run, { ...below, drawnBefore: true }]);
    expect(rect.y).toBeGreaterThanOrEqual(below.baselineY + below.height - 0.01);
    expect(backplateCoversRun(rect, runBox)).toBe(false);
    // Drawn after the plate instead, the line below is painted over it: the descenders stay covered.
    expect(backplateCoversRun(computeBackplateRect(runBox, [run, below]), runBox)).toBe(true);
  });

  it('does not report the run fixed by a backplate that would leave its descenders uncovered', async () => {
    const doc = await PDFDocument.load(await pdf([
      'BT /F1 11 Tf 0 0 0 rg 1 0 0 1 40 156 Tm (zeta eta theta) Tj ET',
      'BT /F1 11 Tf 0.62 0.62 0.62 rg 1 0 0 1 40 167 Tm (gypsy quay) Tj ET',
    ].join('\n')));
    const report = await pdfAuditService.runAuditFromBuffer(Buffer.from(await doc.save()), 'backplate-descender-test', 'test.pdf', 'custom', ['contrast']);
    const issue = report.issues.find((i) => i.code === 'COLOR-CONTRAST' && i.context?.includes('gypsy'));
    expect(issue).toBeDefined();
    const before = decodePageContent(doc, 1);

    vi.mocked(verifyContrastInRegion).mockClear();
    vi.mocked(verifyBackplateContrast).mockClear();
    vi.mocked(verifyContrastInRegion)
      .mockResolvedValueOnce({ ratio: 3.0, passes: false, foreground: '#9e9e9e', background: '#ffffff', uncertain: true, variance: 0.05 })
      .mockResolvedValueOnce({ ratio: 6.0, passes: false, foreground: '#000000', background: '#ffffff', uncertain: true, variance: 0.05 });
    vi.mocked(verifyBackplateContrast).mockResolvedValueOnce({ ratio: 18.0, passes: true, foreground: '#9e9e9e', background: '#000000', uncertain: false, variance: 0 });

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue!);

    expect(result.success).toBe(false);
    expect(result.error).toContain('did not draw a backplate');
    expect(vi.mocked(verifyBackplateContrast)).not.toHaveBeenCalled();
    expect(decodePageContent(doc, 1)).toBe(before);
  });
});

describe('a neighbouring run overlapping a backplate', () => {
  // "alpha" in pale green on a black plate whose padding reaches into the
  // white run "beta gamma" beside it on the same line (a plate drawn before
  // plates were clipped, or one the clip cannot keep clear).
  const text = [
    'BT /F1 11 Tf 0.6 0.75 0.65 rg 1 0 0 1 40 178 Tm (alpha) Tj ET',
    'BT /F1 11 Tf 1 1 1 rg 1 0 0 1 72 178 Tm (beta gamma) Tj ET',
  ].join('\n');
  const plateRect: BackplateRect = { x: 38, y: 174.7, width: 47, height: 19 };

  it('is not flagged when measured by page colours (solid panel under it)', async () => {
    const content = withPlate([`${GREEN} rg 20 120 260 100 re f`, text].join('\n'), '(alpha', plateRect);
    expect(await contrastIssues(content)).toEqual([]);
  });

  it('is not flagged when the runs are tagged content (the plate in a plain NinjaBackplate sequence)', async () => {
    const tagged = text.split('\n').map((line, i) => `/P <</MCID ${i}>> BDC\n${line}\nEMC`).join('\n');
    const content = withPlate([`${GREEN} rg 20 120 260 100 re f`, tagged].join('\n'), '(alpha', plateRect);
    expect(content).toContain('/NinjaBackplate BMC');
    expect(await contrastIssues(content)).toEqual([]);
  });

  it('is not flagged when only pixels can measure it (an image under it): the plate is masked out', async () => {
    const content = withPlate(['q 260 0 0 100 20 120 cm /Im1 Do Q', text].join('\n'), '(alpha', plateRect);
    expect(await contrastIssues(content, true)).toEqual([]);
  });

  it('still flags the plated run itself when its plate does not give it enough contrast', async () => {
    // Dark green text on the black plate: its own plate is its background, never masked.
    const content = withPlate(
      [`${GREEN} rg 20 120 260 100 re f`, text.replace('0.6 0.75 0.65 rg', '0.05 0.2 0.1 rg')].join('\n'),
      '(alpha',
      plateRect,
    );
    const issues = await contrastIssues(content);
    expect(issues).toHaveLength(1);
    expect(issues[0].context).toContain('alpha');
  });
});

describe('the backplate marker', () => {
  const content = 'BT /F1 11 Tf 0 0 0 rg 1 0 0 1 40 178 Tm (alpha) Tj ET';
  const rect: BackplateRect = { x: 38, y: 174.7, width: 40, height: 19 };

  it('draws the plate inside an Artifact marked as a Ninja backplate, with its bounding box', () => {
    const spliced = withPlate(content, '(alpha', rect);
    expect(spliced).toMatch(/\/Artifact <<\/Type \/Background \/BBox \[38 174\.7 78 193\.7\] \/NinjaBackplate true>> BDC\n/);
    expect(spliced.match(/\bBDC\b/g)).toHaveLength(1);
    expect(spliced.match(/\bEMC\b/g)).toHaveLength(1);
    expect(spliced.indexOf('EMC')).toBeLessThan(spliced.indexOf('BT'));
  });

  it('inside a tagged sequence, draws a plain NinjaBackplate sequence instead, never an Artifact in tagged content', () => {
    const spliced = withPlate(`/P <</MCID 0>> BDC\n${content}\nEMC`, '(alpha', rect);
    expect(spliced).toContain('/NinjaBackplate BMC\n');
    expect(spliced).not.toContain('/Artifact');
    expect(spliced.indexOf('/NinjaBackplate BMC')).toBeGreaterThan(spliced.indexOf('/P <</MCID 0>> BDC'));
    expect(spliced.match(/\bEMC\b/g)).toHaveLength(2);
  });

  it('is found again before its text, so a later round re-verifies it instead of stacking another', () => {
    const spliced = withPlate(content, '(alpha', rect);
    const enclosing = locateEnclosingTextObject(spliced, spliced.indexOf('(alpha'))!;
    expect(findPrecedingBackplate(spliced, enclosing.btStart, rect)?.rect).toEqual(rect);
  });

  it('removes a stacked marked plate whole, in either form, leaving its marked-content operators balanced', () => {
    for (const page of [content, `/P <</MCID 0>> BDC\n${content}\nEMC`]) {
      const once = withPlate(page, '(alpha', rect);
      const twice = withPlate(once, '(alpha', rect);
      const result = dedupeStackedBackplates(twice);
      expect(result.removedCount).toBe(1);
      expect(result.content).toBe(once);
    }
  });
});
