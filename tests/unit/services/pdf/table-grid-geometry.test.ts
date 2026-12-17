/**
 * extractPageGridGeometry, through the real pdfjs operator list: synthetic
 * pdf-lib pages only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { extractPageGridGeometry, subpathBoxes } from '../../../../src/services/pdf/tables/table-grid-geometry';
import { hasFullWidthRuleInBbox } from '../../../../src/services/pdf/tables/table-grid-plan';
import type { Box, PageGridGeometry } from '../../../../src/services/pdf/tables/table-grid-plan';

/** Page geometry for one page of content; `form` is available to the page as /Fm1. */
async function geometryOf(content: string, form?: string): Promise<PageGridGeometry> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  writePageContent(doc, 1, content);
  if (form !== undefined) {
    const formRef = doc.context.register(doc.context.flateStream(form, {
      Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 612, 792],
    }));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Fm1: formRef } }));
  }
  const parsed = await pdfParserService.parseBuffer(Buffer.from(await doc.save()), 'geometry.pdf');
  try {
    const pdfjsPage = await parsed.pdfjsDoc!.getPage(1);
    try {
      return await extractPageGridGeometry(pdfjsPage);
    } finally {
      pdfjsPage.cleanup();
    }
  } finally {
    await pdfParserService.close(parsed);
  }
}

const near = (boxes: Box[], want: Box): boolean => boxes.some((b) => b.every((v, i) => Math.abs(v - want[i]) < 0.01));

describe('extractPageGridGeometry', () => {
  it('measures each rectangle of a multi-rectangle path separately', async () => {
    const geom = await geometryOf('0.5 0.5 0.5 rg\n45 700 510 1 re\n45 680 510 1 re\n45 660 510 1 re\nf');
    expect(near(geom.segs, [45, 700, 555, 701])).toBe(true);
    expect(near(geom.segs, [45, 680, 555, 681])).toBe(true);
    expect(near(geom.segs, [45, 660, 555, 661])).toBe(true);
    // Not one 41 pt tall box read as shading.
    expect(geom.fills).toHaveLength(0);
  });

  it('measures a gently curved rule by the curve itself, not its control points, so it still counts as a rule', async () => {
    // Control points 3 pt above the ends; the curve itself rises 2.25 pt.
    const geom = await geometryOf('0 G 0.5 w\n45 700 m 215 703 385 703 555 700 c\nS');
    expect(near(geom.segs, [45, 700, 555, 702.25])).toBe(true);
    expect(hasFullWidthRuleInBbox(geom, [40, 600, 560, 720])).toBe(true);
  });

  it('measures each line of a multi-line stroked path separately', async () => {
    const geom = await geometryOf('0 G 0.5 w\n45 700 m 555 700 l\n45 680 m 555 680 l\nS');
    expect(near(geom.segs, [45, 700, 555, 700])).toBe(true);
    expect(near(geom.segs, [45, 680, 555, 680])).toBe(true);
  });

  it('measures each bar of a multi-rectangle fill separately as a band', async () => {
    const geom = await geometryOf('0.5 0.5 0.5 rg\n45 700 510 5 re\n45 650 510 5 re\nf');
    expect(near(geom.bands ?? [], [45, 700, 555, 705])).toBe(true);
    expect(near(geom.bands ?? [], [45, 650, 555, 655])).toBe(true);
  });

  it('restores the fill colour on Q, so a dark bar after a white fill inside q...Q is kept', async () => {
    const geom = await geometryOf('q\n1 1 1 rg\n0 0 612 792 re f\nQ\n45 707 510 5 re f');
    expect(near(geom.bands ?? [], [45, 707, 555, 712])).toBe(true);
  });

  it('restores the fill colour after a Form XObject that sets a white fill', async () => {
    const geom = await geometryOf('/Fm1 Do\n45 707 510 5 re f', '1 1 1 rg\n0 0 10 10 re f');
    expect(near(geom.bands ?? [], [45, 707, 555, 712])).toBe(true);
  });

  it('still drops a white bar (page background, not a rule)', async () => {
    const geom = await geometryOf('1 1 1 rg\n45 707 510 5 re f');
    expect(near(geom.bands ?? [], [45, 707, 555, 712])).toBe(false);
  });

  it('does not read a hole cut in an even-odd fill as a bar or a rule', async () => {
    const geom = await geometryOf('0.5 0.5 0.5 rg\n0 0 612 792 re\n45 707 510 5 re\n45 650 510 1 re\nf*');
    expect(near(geom.bands ?? [], [45, 707, 555, 712])).toBe(false);
    expect(near(geom.segs, [45, 650, 555, 651])).toBe(false);
    expect(hasFullWidthRuleInBbox(geom, [45, 640, 555, 720])).toBe(false);
  });

  it('keeps the stroke of an inner subpath when the path is also stroked', async () => {
    const geom = await geometryOf('0.5 0.5 0.5 rg 0 G\n0 0 612 792 re\n45 650 510 1 re\nB*');
    expect(near(geom.segs, [45, 650, 555, 651])).toBe(true);
  });

  it('still reads separate, non-nested bars in one fill path', async () => {
    const geom = await geometryOf('0.5 0.5 0.5 rg\n45 707 510 5 re\n45 650 510 5 re\nf*');
    expect(near(geom.bands ?? [], [45, 707, 555, 712])).toBe(true);
    expect(near(geom.bands ?? [], [45, 650, 555, 655])).toBe(true);
  });
  it('measures each subpath under a non-identity CTM (translate and scale)', async () => {
    // Scale 2 then translate (10, 20): each 255 x 0.5 bar becomes 510 x 1 in page space.
    const geom = await geometryOf('q 1 0 0 1 10 20 cm 2 0 0 2 0 0 cm\n0.5 0.5 0.5 rg\n20 340 255 0.5 re\n20 330 255 0.5 re\nf Q');
    expect(near(geom.segs, [50, 700, 560, 701])).toBe(true);
    expect(near(geom.segs, [50, 680, 560, 681])).toBe(true);
    expect(geom.fills).toHaveLength(0);
  });

  it('skips the hole check above 200 subpaths, keeping every bar', async () => {
    // An outer rectangle plus 200 bars inside it: 201 subpaths, over the cap.
    const bars = Array.from({ length: 200 }, (_, i) => `45 ${100 + i * 3} 510 1 re`).join('\n');
    const geom = await geometryOf(`0.5 0.5 0.5 rg\n0 0 612 792 re\n${bars}\nf`);
    expect(near(geom.segs, [45, 100, 555, 101])).toBe(true);
  });
});

describe('subpathBoxes', () => {
  const id: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  const args = (data: ArrayLike<number> | null, minMax: ArrayLike<number> | null): unknown[] => [0, [data], minMax];

  it('falls back to the minMax box when the path data is missing or empty', () => {
    expect(subpathBoxes(id, args(null, [10, 20, 30, 40]))).toEqual([[10, 20, 30, 40]]);
    expect(subpathBoxes(id, args(new Float32Array(0), [10, 20, 30, 40]))).toEqual([[10, 20, 30, 40]]);
  });

  it('falls back to the minMax box for an unknown op or a truncated op', () => {
    expect(subpathBoxes(id, args([9, 0, 0], [10, 20, 30, 40]))).toEqual([[10, 20, 30, 40]]);
    // A lineTo with only one coordinate.
    expect(subpathBoxes(id, args([0, 0, 0, 1, 5], [10, 20, 30, 40]))).toEqual([[10, 20, 30, 40]]);
  });

  it('returns nothing when the path data is unusable and there is no minMax', () => {
    expect(subpathBoxes(id, args(null, null))).toEqual([]);
    expect(subpathBoxes(id, null)).toEqual([]);
  });

  it('bounds a cubic or quadratic curve by its extremes, not its control points', () => {
    // Cubic: moveTo (45,700), curveTo (215,703) (385,703) (555,700): peak 702.25 at t = 0.5.
    const [cubic] = subpathBoxes(id, args([0, 45, 700, 2, 215, 703, 385, 703, 555, 700], null));
    cubic.forEach((v, i) => expect(v).toBeCloseTo([45, 700, 555, 702.25][i], 6));
    // Quadratic: moveTo (0,0), quadraticCurveTo (50,100) (100,0): peak 50 at t = 0.5.
    const [quad] = subpathBoxes(id, args([0, 0, 0, 3, 50, 100, 100, 0], null));
    quad.forEach((v, i) => expect(v).toBeCloseTo([0, 0, 100, 50][i], 6));
    // Under a CTM that swaps x and y, the extreme moves to x.
    const [swapped] = subpathBoxes([0, 1, 1, 0, 0, 0], args([0, 0, 0, 3, 50, 100, 100, 0], null));
    swapped.forEach((v, i) => expect(v).toBeCloseTo([0, 0, 50, 100][i], 6));
  });

  it('drops a moveTo with no following segment', () => {
    // moveTo (0,0); moveTo (10,10) lineTo (20,10); moveTo (50,50) with nothing after it.
    expect(subpathBoxes(id, args([0, 0, 0, 0, 10, 10, 1, 20, 10, 0, 50, 50], null))).toEqual([[10, 10, 20, 10]]);
  });
});
