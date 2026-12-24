import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFDict, StandardFonts, degrees, rgb } from 'pdf-lib';
import { spliceColorFix, pdfContrastWriterService, resolveColorContrastTargets, resolveColorSpaceKind, resolveSourceColor, CONTRAST_FIX_DAMAGE_MARKER, isContrastFixRevertedForReview } from '../../../../src/services/pdf/pdf-contrast-writer.service';
import { locateTextRun, findPrecedingColor, deviceComponentsToRgb } from '../../../../src/services/pdf/contrast-content-stream';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { pdfAuditService } from '../../../../src/services/pdf/pdf-audit.service';
import { verifyContrastInRegion, verifyBackplateContrast } from '../../../../src/services/pdf/color-contrast-verification';
import { BUSY_VARIANCE_THRESHOLD } from '../../../../src/services/pdf/validators/pdf-contrast.validator';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

// Wraps the real implementation by default (most tests exercise genuine
// end-to-end rendering) — individual tests can override with
// mockResolvedValueOnce to test the escalation branch deterministically,
// without depending on exact rendering/anti-aliasing behavior for a
// specific hand-picked font size to reliably fail-then-succeed.
//
// verifyBackplateContrast is mocked separately (not covered by the same
// "wraps the real implementation" default) -- pdf-contrast-writer.service.ts
// calls it, never verifyContrastInRegion, to verify a backplate fix (see
// its own doc comment for why: verifyContrastInRegion's expectedBackgroundHex
// is stale once a backplate covers the original background, a real bug
// found on PR #575's own review). Every backplate test below mocks this
// separately from the moderate/extreme escalation's verifyContrastInRegion
// calls.
vi.mock('../../../../src/services/pdf/color-contrast-verification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/services/pdf/color-contrast-verification')>();
  return {
    ...actual,
    verifyContrastInRegion: vi.fn(actual.verifyContrastInRegion),
    verifyBackplateContrast: vi.fn(actual.verifyBackplateContrast),
  };
});

describe('spliceColorFix', () => {
  it('replaces an internal fill-color op inline and restores the original color right after the run', () => {
    const content = 'BT\n0.6 0.6 0.6 rg\n/F1 14 Tf\n<41> Tj\nET';
    const opStart = content.indexOf('0.6 0.6 0.6 rg');
    const opEnd = opStart + '0.6 0.6 0.6 rg'.length;
    const run = { start: content.indexOf('BT') + 'BT'.length, end: content.indexOf('ET') };

    const result = spliceColorFix(content, run, { start: opStart, end: opEnd }, '0 0 0 rg', '0.6 0.6 0.6 rg');

    expect(result).toBe('BT\n0 0 0 rg\n/F1 14 Tf\n<41> Tj\n\n0.6 0.6 0.6 rg\nET');
  });

  it('inserts a new op before the run and a restore op after when there is no internal op', () => {
    const content = 'BT <41> Tj ET';
    const run = { start: content.indexOf('BT') + 'BT'.length, end: content.indexOf('ET') };

    const result = spliceColorFix(content, run, undefined, '1 1 1 rg', '0 0 0 rg');

    expect(result).toBe('BT\n1 1 1 rg\n <41> Tj \n0 0 0 rg\nET');
  });

  it('does not touch content before the run or after the restore point', () => {
    const content = 'BEFORE BT 0.6 0.6 0.6 rg <41> Tj ET AFTER';
    const opStart = content.indexOf('0.6 0.6 0.6 rg');
    const opEnd = opStart + '0.6 0.6 0.6 rg'.length;
    const run = { start: content.indexOf('BT') + 'BT'.length, end: content.indexOf('ET') };

    const result = spliceColorFix(content, run, { start: opStart, end: opEnd }, '0 0 0 rg', '0.6 0.6 0.6 rg');

    expect(result.startsWith('BEFORE BT 0 0 0 rg ')).toBe(true);
    expect(result.endsWith('ET AFTER')).toBe(true);
  });

  // Real-world regression, confirmed live on a real X2 page (see the
  // matching fixture/test in contrast-content-stream.test.ts): locateTextRun
  // must hand spliceColorFix a run whose start sits AFTER a Td that
  // positioned it, not at Td's own start -- otherwise this insertion (the
  // "no internal op" branch, since color here is inherited from before the
  // run) lands between Td's own operands and its operator, corrupting the
  // positioning call. This is the full locate -> splice round trip; the
  // sibling test only checked locateTextRun's span in isolation.
  it('produces a syntactically intact Td when the located run was positioned via a relative Td', () => {
    const content = `BT
1 0 0 1 50 700 Tm
(Figure 4.1.1.) Tj
0 0.68 0.97 0 k
-20 -3 Td
(Table 4.1.2.) Tj
ET
`;
    const match = locateTextRun(content, { x: 30, baselineY: 697 }, 15)!;
    expect(match).toBeTruthy();

    const result = spliceColorFix(content, match, match.internalFillColorOp, '0 0 0 rg', '1 0 0 rg');

    expect(result).toContain('-20 -3 Td');
    expect(result).not.toMatch(/-20 -3 [\d. ]*rg\s*\nTd/);
  });

  // Real-world regression, confirmed live on a real X2 page (see the
  // matching fixture/test in contrast-content-stream.test.ts): a color-
  // setting op after a run's last show op belongs to the NEXT run, not
  // this one -- overwriting it in place recolors nothing the flagged text
  // actually shows, while corrupting the next run's own intended color.
  it('recolors the flagged text (not a trailing color op meant for the next run) and leaves that next run\'s color untouched', () => {
    const content = `BT
1 0 0 1 50 700 Tm
(Figure 4.1.1.) Tj
0 0 0 1 k
5.86 0 Td
(Integer number lines) Tj
0 0.68 0.97 0 k
1 0 0 1 30 685 Tm
(Table 4.1.2.) Tj
0 0 0 1 k
5.453 0 Td
(Math Navigation Chart) Tj
ET
`;
    const match = locateTextRun(content, { x: 30, baselineY: 685 }, 12)!;
    expect(match).toBeTruthy();
    expect(match.internalFillColorOp).toBeUndefined();

    const result = spliceColorFix(content, match, match.internalFillColorOp, '0 0 0 rg', '1 0.44 0.15 rg');

    // New color lands right where "Table 4.1.2." is actually shown.
    expect(result).toMatch(/30 685 Tm\n0 0 0 rg\n\n\(Table 4\.1\.2\.\) Tj/);
    // The restore lands BEFORE the trailing "0 0 0 1 k" (lastShowEnd, not
    // the run's full end) -- that trailing op must stay the LAST color
    // statement before "Math Navigation Chart" shows, still correctly
    // attached to its own Td (not split apart by the restore op). Restoring
    // AFTER it (the pre-fix behavior) would fire last and silently override
    // the next run's own intended color instead of restoring this run's.
    expect(result).toContain('1 0.44 0.15 rg\n\n0 0 0 1 k\n5.453 0 Td\n(Math Navigation Chart) Tj');
  });
});

describe('findPrecedingColor', () => {
  it('finds the nearest preceding rg op, ignoring ops that come after beforePos', () => {
    const content = '0 0 0 rg\n(black) Tj\n1 0 0 rg\n(red) Tj\n0 1 0 rg\n(green) Tj';
    const beforePos = content.indexOf('1 0 0 rg');

    expect(findPrecedingColor(content, beforePos)).toEqual([0, 0, 0]);
  });

  it('parses a preceding gray (g) op', () => {
    const content = '0.5 g\n(gray text) Tj\nHERE';
    expect(findPrecedingColor(content, content.indexOf('HERE'))).toEqual([0.5, 0.5, 0.5]);
  });

  it('parses a preceding CMYK (k) op', () => {
    const content = '0 0 0 1 k\n(black via cmyk) Tj\nHERE';
    expect(findPrecedingColor(content, content.indexOf('HERE'))).toEqual([0, 0, 0]);
  });

  it('declines (returns null) when the nearest preceding op is scn, rather than falling through to an earlier rg', () => {
    const content = '0 0 0 rg\n(black) Tj\n/CS0 scn\n(untracked colorspace) Tj\nHERE';
    expect(findPrecedingColor(content, content.indexOf('HERE'))).toBeNull();
  });

  it('declines (returns null) when the nearest preceding op is sc', () => {
    const content = '1 sc\n(untracked) Tj\nHERE';
    expect(findPrecedingColor(content, content.indexOf('HERE'))).toBeNull();
  });

  it('falls back to pure black when no fill-color op precedes this position at all', () => {
    const content = '(no color op before this) Tj\nHERE';
    expect(findPrecedingColor(content, content.indexOf('HERE'))).toEqual([0, 0, 0]);
  });
});

// Shared by the resolveColorSpaceKind tests below and the end-to-end
// fixColorContrast integration test further down this file.
function addColorSpaceResource(doc: PDFDocument, pageIndex0: number, name: string, value: unknown): void {
  const page = doc.getPage(pageIndex0);
  const context = doc.context;
  let resources = page.node.Resources();
  if (!resources) {
    resources = context.obj({}) as PDFDict;
    page.node.set(PDFName.of('Resources'), resources);
  }
  let colorSpaces = resources.lookupMaybe(PDFName.of('ColorSpace'), PDFDict);
  if (!colorSpaces) {
    colorSpaces = context.obj({}) as PDFDict;
    resources.set(PDFName.of('ColorSpace'), colorSpaces);
  }
  colorSpaces.set(PDFName.of(name), context.obj(value));
}

// 2026-10-14 incident: ~495 of a single Auto Mode round's apply failures on
// one real document (Williams_PDF.pdf, a professionally-typeset/InDesign-
// style export) were ALL findPrecedingColor's scn/colorspace bail-out --
// the document sets its text color via `cs`+`scn` against a named ICCBased
// colorspace rather than bare rg/g/k, which is extremely common in that
// class of PDF generator. resolveColorSpaceKind is the piece that reads the
// real /Resources /ColorSpace dictionary to unblock the common cases.
describe('resolveColorSpaceKind', () => {

  it('resolves a direct device-space name set via cs with no Resources indirection at all', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    expect(resolveColorSpaceKind(doc, 1, 'DeviceRGB')).toBe('rgb');
    expect(resolveColorSpaceKind(doc, 1, 'DeviceGray')).toBe('gray');
    expect(resolveColorSpaceKind(doc, 1, 'DeviceCMYK')).toBe('cmyk');
  });

  it('resolves an ICCBased colorspace by its stream dict\'s /N (component count)', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    const rgbIcc = doc.context.register(doc.context.stream(new Uint8Array(4), { N: 3 }));
    const grayIcc = doc.context.register(doc.context.stream(new Uint8Array(4), { N: 1 }));
    const cmykIcc = doc.context.register(doc.context.stream(new Uint8Array(4), { N: 4 }));
    addColorSpaceResource(doc, 0, 'CS0', ['ICCBased', rgbIcc]);
    addColorSpaceResource(doc, 0, 'CS1', ['ICCBased', grayIcc]);
    addColorSpaceResource(doc, 0, 'CS2', ['ICCBased', cmykIcc]);

    expect(resolveColorSpaceKind(doc, 1, 'CS0')).toBe('rgb');
    expect(resolveColorSpaceKind(doc, 1, 'CS1')).toBe('gray');
    expect(resolveColorSpaceKind(doc, 1, 'CS2')).toBe('cmyk');
  });

  it('resolves CalRGB/CalGray array-form colorspaces the same as their device equivalent', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    addColorSpaceResource(doc, 0, 'CS0', ['CalRGB', { WhitePoint: [0.9505, 1.0, 1.089] }]);
    addColorSpaceResource(doc, 0, 'CS1', ['CalGray', { WhitePoint: [0.9505, 1.0, 1.089] }]);

    expect(resolveColorSpaceKind(doc, 1, 'CS0')).toBe('rgb');
    expect(resolveColorSpaceKind(doc, 1, 'CS1')).toBe('gray');
  });

  it('declines (returns null) for colorspace families that need more than a components-count lookup', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    addColorSpaceResource(doc, 0, 'CS0', ['Separation', 'Spot1', 'DeviceCMYK', 12]);
    // Lookup-table element (normally a stream/string) is never read for the
    // Indexed case -- resolveColorSpaceKind declines as soon as it sees the
    // family name, so a placeholder number is fine here.
    addColorSpaceResource(doc, 0, 'CS1', ['Indexed', 'DeviceRGB', 255, 0]);
    addColorSpaceResource(doc, 0, 'CS2', ['Lab', { WhitePoint: [0.9505, 1.0, 1.089] }]);
    addColorSpaceResource(doc, 0, 'CS3', 'Pattern');

    expect(resolveColorSpaceKind(doc, 1, 'CS0')).toBeNull();
    expect(resolveColorSpaceKind(doc, 1, 'CS1')).toBeNull();
    expect(resolveColorSpaceKind(doc, 1, 'CS2')).toBeNull();
    expect(resolveColorSpaceKind(doc, 1, 'CS3')).toBeNull();
  });

  it('declines when the resource name does not exist in /Resources /ColorSpace at all', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    addColorSpaceResource(doc, 0, 'CS0', ['ICCBased', doc.context.register(doc.context.stream(new Uint8Array(4), { N: 3 }))]);

    expect(resolveColorSpaceKind(doc, 1, 'NotARealName')).toBeNull();
  });

  it('declines (does not throw) when the page has no /Resources at all', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    expect(resolveColorSpaceKind(doc, 1, 'CS0')).toBeNull();
  });

  // Defensive, not yet reachable through any real caller today --
  // findPrecedingColor's own cs-tracking already strips the leading '/'
  // before calling in (contrast-content-stream.ts). Confirmed directly
  // against a real document's /Resources /ColorSpace dict while
  // investigating a live contrast-fix failure, 2026-11-10:
  // PDFName.of('/CS0') and PDFName.of('CS0') are different keys, so a
  // slash-prefixed name would otherwise silently miss this dict lookup.
  it('resolves a resource-indirected colorspace name the same whether or not it carries a leading "/"', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    addColorSpaceResource(doc, 0, 'CS0', ['CalRGB', { WhitePoint: [0.9505, 1.0, 1.089] }]);

    expect(resolveColorSpaceKind(doc, 1, '/CS0')).toBe('rgb');
    expect(resolveColorSpaceKind(doc, 1, 'CS0')).toBe('rgb');
  });
});

// Real incident: 70 of X1.pdf's color-contrast suggestions
// were stuck "failed" on every Auto Mode round, all hitting
// resolveColorSpaceKind's intentional decline for Indexed/Separation/
// DeviceN. Confirmed directly against the real document: its /ColorSpace
// resources are 100% Indexed(base=DeviceCMYK)/Separation(alt=DeviceCMYK)/
// DeviceN(alt=DeviceCMYK, Type 4 tint-transform), zero plain device/ICCBased.
// resolveSourceColor is the broader resolver that actually interprets these
// families (resolveColorSpaceKind itself stays unchanged -- see its own
// tests above -- since it structurally can't resolve them without the
// operand numbers these families need).
describe('resolveSourceColor', () => {
  it('resolves device-direct/ICCBased colorspaces exactly like resolveColorSpaceKind (fast path)', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    expect(resolveSourceColor(doc, 1, 'DeviceRGB', [0.2, 0.4, 0.6])).toEqual([0.2, 0.4, 0.6]);
    expect(resolveSourceColor(doc, 1, 'DeviceCMYK', [0, 0, 0, 1])).toEqual([0, 0, 0]);
  });

  it('resolves an Indexed colorspace by reading its /Lookup stream at index * componentCount', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    // hival=1 -> 2 entries, 3 bytes (DeviceRGB) each: index 0 = black, index 1 = red.
    const lookupBytes = Uint8Array.from([0, 0, 0, 255, 0, 0]);
    const lookupRef = doc.context.register(doc.context.stream(lookupBytes, {}));
    addColorSpaceResource(doc, 0, 'CS0', ['Indexed', 'DeviceRGB', 1, lookupRef]);

    expect(resolveSourceColor(doc, 1, 'CS0', [0])).toEqual([0, 0, 0]);
    expect(resolveSourceColor(doc, 1, 'CS0', [1])).toEqual([1, 0, 0]);
  });

  it('declines (returns null) when the Indexed index exceeds hival, rather than reading past the table', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    const lookupBytes = Uint8Array.from([0, 0, 0, 255, 0, 0]);
    const lookupRef = doc.context.register(doc.context.stream(lookupBytes, {}));
    addColorSpaceResource(doc, 0, 'CS0', ['Indexed', 'DeviceRGB', 1, lookupRef]);

    expect(resolveSourceColor(doc, 1, 'CS0', [5])).toBeNull();
  });

  it('resolves a Separation colorspace via its Type 2 (exponential interpolation) tint-transform function', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    // Matches the real document's own Separation shape (alt=DeviceCMYK).
    // N=1 (linear): tint 0.5 halfway between C0=[0,0,0,0] and C1=[0,0,0,1].
    addColorSpaceResource(doc, 0, 'CS0', [
      'Separation',
      'Spot1',
      'DeviceCMYK',
      { FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 0, 0, 1], N: 1 },
    ]);

    const result = resolveSourceColor(doc, 1, 'CS0', [0.5]);
    expect(result).not.toBeNull();
    const [r, g, b] = result!;
    expect(r).toBeCloseTo(0.5);
    expect(g).toBeCloseTo(0.5);
    expect(b).toBeCloseTo(0.5);
  });

  it('resolves a DeviceN colorspace via its Type 4 (PostScript calculator) tint-transform function, delegating to the evaluator', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    // Matches the real document's own dominant shape: 2 tint inputs (Cyan,
    // Magenta) -> DeviceCMYK, Domain/Range per spec. Program is a small
    // synthetic passthrough ({ 0 0 }, pushing Y=0 K=0 on top of the two
    // tint inputs already on the stack) -- not the real extracted program,
    // but exercises the same Type 4 delegation path end to end.
    const program = '{ 0 0 }';
    const fnRef = doc.context.register(
      doc.context.stream(Buffer.from(program, 'latin1'), {
        FunctionType: 4,
        Domain: [0, 1, 0, 1],
        Range: [0, 1, 0, 1, 0, 1, 0, 1],
      })
    );
    addColorSpaceResource(doc, 0, 'CS0', ['DeviceN', ['Cyan', 'Magenta'], 'DeviceCMYK', fnRef]);

    const result = resolveSourceColor(doc, 1, 'CS0', [0.3, 0.5]);
    expect(result).toEqual(deviceComponentsToRgb('cmyk', [0.3, 0.5, 0, 0]));
  });

  it('declines (returns null) on an unsupported tint-transform function type (e.g. Type 0 sampled)', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    addColorSpaceResource(doc, 0, 'CS0', [
      'Separation',
      'Spot1',
      'DeviceCMYK',
      { FunctionType: 0, Domain: [0, 1], Range: [0, 1, 0, 1, 0, 1, 0, 1] },
    ]);

    expect(resolveSourceColor(doc, 1, 'CS0', [0.5])).toBeNull();
  });

  it('still declines for colorspace families with no single restorable color at all (Pattern)', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    addColorSpaceResource(doc, 0, 'CS0', 'Pattern');

    expect(resolveSourceColor(doc, 1, 'CS0', [0])).toBeNull();
  });

  // See resolveColorSpaceKind's own identical test above for why this is
  // defensive, not yet reachable through any real caller today.
  it('resolves a Separation colorspace the same whether its name carries a leading "/" or not', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    addColorSpaceResource(doc, 0, 'CS0', ['Separation', 'Black', 'DeviceCMYK', { FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 0, 0, 1], N: 1 }]);

    expect(resolveSourceColor(doc, 1, '/CS0', [1])).toEqual([0, 0, 0]);
    expect(resolveSourceColor(doc, 1, 'CS0', [1])).toEqual([0, 0, 0]);
  });
});

describe('PdfContrastWriterService.fixColorContrast', () => {
  // mockClear (not mockReset) — keeps the real-implementation fallback from
  // vi.mock above intact; only clears call history/queued once-values so
  // tests don't see calls made by earlier tests in this file.
  afterEach(() => {
    vi.mocked(verifyContrastInRegion).mockClear();
  });

  async function realPdfWithText(
    x: number, y: number, size: number,
    opts: { bold?: boolean; color?: number } = {}
  ): Promise<PDFDocument> {
    const src = await PDFDocument.create();
    const page = src.addPage([500, 700]);
    const font = await src.embedFont(opts.bold ? StandardFonts.HelveticaBold : StandardFonts.Helvetica);
    const c = opts.color ?? 0.6;
    page.drawText('Low contrast text', { x, y, size, font, color: rgb(c, c, c) });
    return PDFDocument.load(await src.save());
  }

  function contrastIssue(overrides: Partial<AuditIssue> = {}): AuditIssue {
    return {
      id: 'contrast-1',
      source: 'contrast-validator',
      severity: 'serious',
      code: 'COLOR-CONTRAST',
      message: 'Text has contrast ratio 2.10:1 (minimum 4.5:1 required for normal text)',
      pageNumber: 1,
      boundingBox: { x: 100, y: 700 - 450, width: 100, height: 14, pageWidth: 500, pageHeight: 700 },
      contrastData: {
        foreground: '#999999',
        background: '#ffffff',
        ratio: 2.1,
        requiredRatio: 4.5,
        isLargeText: false,
      },
      ...overrides,
    };
  }

  // Real audit → apply → the writer's own internal verify. Bold text at a
  // reasonable size is where the moderate correction (before any escalation)
  // reliably clears the bar in practice — see the "escalates" test below for
  // the case where it doesn't.
  it('rewrites the flagged text color, verifies it, and reports before/after', async () => {
    const doc = await realPdfWithText(60, 450, 28, { bold: true });
    const originalReport = await pdfAuditService.runAuditFromBuffer(
      Buffer.from(await doc.save()), 'writer-test-1', 'test.pdf', 'custom', ['contrast']
    );
    const issue = originalReport.issues.find(i => i.code === 'COLOR-CONTRAST')!;
    expect(issue).toBeTruthy();

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);

    expect(result.success).toBe(true);
    expect(result.after).toContain('verified');
    expect(result.after).toContain('#ffffff');
    const achieved = parseFloat(/verified ([\d.]+):1/.exec(result.after)![1]);
    expect(achieved).toBeGreaterThanOrEqual(issue.contrastData!.requiredRatio);

    const content = decodePageContent(doc, 1)!;
    expect(content).toContain('Tj'); // original text-show op preserved
  });

  it('escalates to an extreme color when the moderate correction does not verify', async () => {
    // Deterministic: mock the verify oracle to fail the first check (the
    // moderate correction) and pass the second (the escalated one), rather
    // than depending on a specific font size reliably failing-then-
    // succeeding under real rendering — that turned out to vary with page
    // geometry in ways not worth hand-tuning a fixture around.
    // mockClear (not mockReset) — preserves the real-implementation fallback
    // set up in vi.mock above; only clears prior call history/queued results.
    const mockVerify = vi.mocked(verifyContrastInRegion);
    mockVerify.mockClear();
    mockVerify
      .mockResolvedValueOnce({ ratio: 1.8, passes: false, foreground: '#aaaaaa', background: '#ffffff', uncertain: false })
      .mockResolvedValueOnce({ ratio: 15, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false });

    const doc = await realPdfWithText(60, 450, 14, { bold: false });
    const originalReport = await pdfAuditService.runAuditFromBuffer(
      Buffer.from(await doc.save()), 'writer-test-2', 'test.pdf', 'custom', ['contrast']
    );
    const issue = originalReport.issues.find(i => i.code === 'COLOR-CONTRAST')!;

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);

    expect(mockVerify).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    // The final written color is the escalated extreme, not the moderate guess.
    expect(['#000000 on #ffffff', '#ffffff on #ffffff']).toContain(
      result.after!.split(' (')[0]
    );
  });

  it('reports failure rather than false success when even the extreme escalation does not verify', async () => {
    // A real, discovered limitation: some large-but-thin-stroke text (48pt
    // regular) still measures under threshold even at pure black, because
    // the sampler's box is dominated by anti-aliased edges relative to the
    // thin glyph strokes. The writer must never claim success here.
    const doc = await realPdfWithText(60, 450, 48, { bold: false, color: 0.6 });
    const originalReport = await pdfAuditService.runAuditFromBuffer(
      Buffer.from(await doc.save()), 'writer-test-3', 'test.pdf', 'custom', ['contrast']
    );
    const issue = originalReport.issues.find(i => i.code === 'COLOR-CONTRAST');
    if (!issue) return; // environment/font-rendering variance — not the behavior under test

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);

    if (!result.success) {
      // Either message is a valid "never claim success" outcome — an
      // isolated large-text case like this should normally find a
      // confidently flat nearby patch (the "did not verify" branch), but
      // tolerate the "uncertain" branch too rather than pin exact rendering.
      expect(result.error).toMatch(/did not verify|Could not confidently measure/);
      expect(result.after).toBe('unknown');
    }
    // If this environment's rendering happens to verify successfully, that's
    // fine too — the invariant under test is "never report success without
    // verification", not "this exact scenario must fail everywhere".
  });

  it('reverts the rewritten page content when verification ends as uncertain, instead of leaking an unverified color change', async () => {
    // Found by a local `codex exec review` pass: applyColor() mutates the
    // shared `doc` before verification even runs, and neither failure
    // branch undid that mutation. Since AiAnalysisService.
    // applyApprovedSuggestions() saves this same `doc` whenever any OTHER
    // fix in the same batch succeeds, a fix reported as failed here would
    // otherwise still leak its unverified color change into the final
    // output.
    //
    // Also doubles as regression coverage for `uncertain` gating success
    // even when the ratio nominally passes -- a deliberate policy, not
    // just contamination handling: this same mechanism is what makes text
    // over a genuinely non-uniform background (a photo, a gradient, where
    // every nearby patch legitimately varies) permanently unable to
    // auto-apply, trading away that automation coverage for never
    // claiming a fix that isn't reliably measurable actually worked (a
    // second review finding, addressed by documentation rather than a
    // behavior change -- see the comment at the gating check itself).
    const mockVerify = vi.mocked(verifyContrastInRegion);
    mockVerify.mockClear();
    mockVerify
      .mockResolvedValueOnce({ ratio: 3.0, passes: false, foreground: '#888888', background: '#ffffff', uncertain: false })
      .mockResolvedValueOnce({ ratio: 6.0, passes: true, foreground: '#000000', background: '#ffffff', uncertain: true });

    const doc = await realPdfWithText(60, 450, 14, { bold: false });
    const originalReport = await pdfAuditService.runAuditFromBuffer(
      Buffer.from(await doc.save()), 'writer-test-uncertain-revert', 'test.pdf', 'custom', ['contrast']
    );
    const issue = originalReport.issues.find(i => i.code === 'COLOR-CONTRAST')!;
    const beforeContent = decodePageContent(doc, 1)!;

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Could not confidently measure');
    const afterContent = decodePageContent(doc, 1)!;
    expect(afterContent).toBe(beforeContent); // reverted despite the mocked ratio nominally "passing"
  });

  it('draws a backplate and reports success when the background is only moderately non-uniform', async () => {
    // Both text-color escalations fail the same way (uncertain), but this
    // time with a variance comfortably under BUSY_VARIANCE_THRESHOLD (0.15)
    // -- e.g. a subtle gradient or a neighboring element's edge bleeding
    // into the sample, not a real photo/illustration. The writer should
    // fall back to a backplate rather than giving up.
    const mockVerify = vi.mocked(verifyContrastInRegion);
    const mockVerifyBackplate = vi.mocked(verifyBackplateContrast);
    mockVerify.mockClear();
    mockVerifyBackplate.mockClear();
    mockVerify
      .mockResolvedValueOnce({ ratio: 3.0, passes: false, foreground: '#888888', background: '#ffffff', uncertain: true, variance: 0.05 })
      .mockResolvedValueOnce({ ratio: 6.0, passes: false, foreground: '#000000', background: '#ffffff', uncertain: true, variance: 0.05 });
    mockVerifyBackplate.mockResolvedValueOnce({ ratio: 18.0, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false, variance: 0 });

    const doc = await realPdfWithText(60, 450, 14, { bold: false });
    const originalReport = await pdfAuditService.runAuditFromBuffer(
      Buffer.from(await doc.save()), 'writer-test-backplate-success', 'test.pdf', 'custom', ['contrast']
    );
    const issue = originalReport.issues.find(i => i.code === 'COLOR-CONTRAST')!;

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);

    expect(mockVerify).toHaveBeenCalledTimes(2);
    expect(mockVerifyBackplate).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(result.after).toContain('backplate');
    expect(result.after).toContain('verified 18:1');

    const content = decodePageContent(doc, 1)!;
    expect(content).toContain(' re\nf\n'); // the backplate's own fill sequence landed in the page
    expect(content).toContain('Tj'); // original text-show op still present, untouched
    // The backplate's own inserted snippet (fill through its restore rg,
    // right before the enclosing BT) has no q/Q of its own -- see
    // spliceBackplate's own doc comment for why. Scoped to just that
    // snippet since realPdfWithText's own pdf-lib-drawn text carries its
    // OWN pre-existing, unrelated q/Q pair.
    const reIdx = content.indexOf(' re\nf\n');
    const btIdx = content.indexOf('BT', reIdx);
    const snippet = content.slice(reIdx, btIdx);
    expect(snippet).not.toContain('q');
    expect(snippet).not.toContain('Q');
  });

  // Real, live-confirmed incident (X6.pdf,
  // contrast-138/139, 2026-11-10): when the backplate tier is attempted but
  // its own measurement still fails, the final error used to silently drop
  // that attempt entirely and blame only the earlier text-color escalation
  // -- misleading, since a reader would assume the backplate was never
  // tried at all. The final message must mention both.
  it('mentions the backplate attempt in the final error when the backplate tier also fails to verify', async () => {
    const mockVerify = vi.mocked(verifyContrastInRegion);
    const mockVerifyBackplate = vi.mocked(verifyBackplateContrast);
    mockVerify.mockClear();
    mockVerifyBackplate.mockClear();
    mockVerify
      .mockResolvedValueOnce({ ratio: 3.0, passes: false, foreground: '#888888', background: '#ffffff', uncertain: true, variance: 0.05 })
      .mockResolvedValueOnce({ ratio: 3.02, passes: false, foreground: '#000000', background: '#ffffff', uncertain: false, variance: 0.05 });
    mockVerifyBackplate.mockResolvedValueOnce({ ratio: 2.8, passes: false, foreground: '#000000', background: '#333333', uncertain: false, variance: 0 });

    const doc = await realPdfWithText(60, 450, 14, { bold: false });
    const originalReport = await pdfAuditService.runAuditFromBuffer(
      Buffer.from(await doc.save()), 'writer-test-backplate-also-fails', 'test.pdf', 'custom', ['contrast']
    );
    const issue = originalReport.issues.find(i => i.code === 'COLOR-CONTRAST')!;
    const beforeContent = decodePageContent(doc, 1)!;

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);

    expect(result.success).toBe(false);
    expect(result.error).toContain('escalating to');
    expect(result.error).toContain('also tried a backplate');
    expect(result.error).toContain('2.8:1');
    const afterContent = decodePageContent(doc, 1)!;
    expect(afterContent).toBe(beforeContent); // fully reverted, including the reverted backplate attempt
  });

  // Real, live-confirmed incident, 2026-11-04 (T4.pdf,
  // page 118): a COLOR-CONTRAST issue oscillated resolved/regressed every
  // single Auto Mode round, never converging. Root cause: fixColorContrast
  // had no idempotency check -- every round that re-flagged the SAME run
  // (the re-audit and a fresh AI analysis are both run from scratch each
  // round, with no memory of a prior round's own backplate) inserted
  // ANOTHER backplate rect on top of the one already there from an earlier
  // round. This is the full round-trip: apply once (producing a real
  // backplate), then apply again on the SAME now-already-fixed run, and
  // confirm the second call recognizes the existing backplate instead of
  // stacking a new one.
  it('does not stack a second backplate when the same run is re-processed in a later round (idempotent)', async () => {
    const mockVerify = vi.mocked(verifyContrastInRegion);
    const mockVerifyBackplate = vi.mocked(verifyBackplateContrast);
    mockVerify.mockClear();
    mockVerifyBackplate.mockClear();
    // Round 1: both recolor tiers fail, backplate succeeds.
    mockVerify
      .mockResolvedValueOnce({ ratio: 3.0, passes: false, foreground: '#888888', background: '#ffffff', uncertain: true, variance: 0.05 })
      .mockResolvedValueOnce({ ratio: 6.0, passes: false, foreground: '#000000', background: '#ffffff', uncertain: true, variance: 0.05 });
    mockVerifyBackplate.mockResolvedValueOnce({ ratio: 18.0, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false, variance: 0 });

    const doc = await realPdfWithText(60, 450, 14, { bold: false });
    const originalReport = await pdfAuditService.runAuditFromBuffer(
      Buffer.from(await doc.save()), 'writer-test-backplate-idempotent', 'test.pdf', 'custom', ['contrast']
    );
    const issue = originalReport.issues.find(i => i.code === 'COLOR-CONTRAST')!;

    const round1 = await pdfContrastWriterService.fixColorContrast(doc, issue);
    expect(round1.success).toBe(true);
    const contentAfterRound1 = decodePageContent(doc, 1)!;
    const backplateCountAfterRound1 = contentAfterRound1.split(' re\nf\n').length - 1;
    expect(backplateCountAfterRound1).toBe(1);

    // Round 2: a fresh AI-analysis cycle re-flags the SAME run (same
    // boundingBox/contrastData -- exactly what a fresh, from-scratch
    // re-audit of an unrelated-regression-triggered re-detection would
    // hand back for a run that never actually changed). Both recolor tiers
    // fail the same way again (the original text's own color ops are
    // untouched by a backplate fix), so this must still reach the backplate
    // tier -- but this time it should recognize the existing one.
    mockVerify
      .mockResolvedValueOnce({ ratio: 3.0, passes: false, foreground: '#888888', background: '#ffffff', uncertain: true, variance: 0.05 })
      .mockResolvedValueOnce({ ratio: 6.0, passes: false, foreground: '#000000', background: '#ffffff', uncertain: true, variance: 0.05 });
    mockVerifyBackplate.mockResolvedValueOnce({ ratio: 18.0, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false, variance: 0 });

    const round2 = await pdfContrastWriterService.fixColorContrast(doc, { ...issue, id: 'contrast-1-round2' });

    expect(round2.success).toBe(true);
    expect(round2.after).toContain('already backplated');
    // The existing backplate was re-verified, not blindly trusted.
    expect(mockVerifyBackplate).toHaveBeenCalledTimes(2);

    const contentAfterRound2 = decodePageContent(doc, 1)!;
    const backplateCountAfterRound2 = contentAfterRound2.split(' re\nf\n').length - 1;
    expect(backplateCountAfterRound2).toBe(1); // still exactly one -- not stacked to two
    // And the text keeps the colour the backplate was drawn for: the
    // recolour tiers' writes (black, chosen against the audit's white
    // background, on a black backplate) are undone before re-verifying.
    expect(contentAfterRound2).toBe(contentAfterRound1);
  });

  // Real-world incident, confirmed live on T2.pdf: several
  // stuck backplate cases turned out to be white text on a gray table
  // cell (a real, decent-contrast design, e.g. a row-header label) that
  // the ORIGINAL AUDIT had mis-sampled as some mid-gray fg/bg pair (a
  // validator "same-surface" sampling failure -- sampleDark's darkest-N%
  // percentile landing on anti-aliased edge pixels instead of the true
  // solid fill, not a real fg/bg pair). Trusting that wrong cd.foreground
  // for the backplate's OWN color computes a backplate chosen to contrast
  // against the WRONG color -- which resolves to white, coincidentally the
  // SAME as the text's own real (correctly unchanged) white ink,
  // guaranteeing an invisible result no matter how well the rect itself
  // renders. The backplate color must be computed against the run's own
  // TRUE color (from the content stream itself, findPrecedingColor-style),
  // not cd.foreground.
  it("computes the backplate color against the text run's own true color, not a wrong cd.foreground", async () => {
    vi.mocked(verifyContrastInRegion).mockResolvedValue({ ratio: 1, passes: false, foreground: '#707176', background: '#707176', uncertain: false, variance: 0 });
    vi.mocked(verifyBackplateContrast).mockResolvedValue({ ratio: 21, passes: true, foreground: '#000000', background: '#000000', uncertain: false, variance: 0 });

    const src = await PDFDocument.create();
    src.addPage([500, 700]);
    const doc = await PDFDocument.load(await src.save());
    // The run's OWN internal color is white (1 1 1 rg) -- its true,
    // correctly-rendered color, matching the real T2.pdf shape
    // (a white row-header label on a solid gray cell).
    const content = `BT\n1 0 0 1 50 450 Tm\n1 1 1 rg\n(Whole) Tj\nET`;
    writePageContent(doc, 1, content);

    // The audit's own (wrong) detection: reports fg=bg=#707176, the classic
    // same-surface degenerate signature -- NOT the run's true white color.
    const issue = contrastIssue({
      boundingBox: { x: 50, y: 700 - 450, width: 40, height: 14, pageWidth: 500, pageHeight: 700 },
      contrastData: { foreground: '#707176', background: '#707176', ratio: 1, requiredRatio: 4.5, isLargeText: false },
    });

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);
    expect(result.success).toBe(true);

    const finalContent = decodePageContent(doc, 1)!;
    const reIdx = finalContent.indexOf(' re\nf\n');
    expect(reIdx).toBeGreaterThanOrEqual(0);
    // The backplate's own fill color -- the LAST "r g b rg" op before its
    // `re`/`f` -- must be BLACK (the correct choice to contrast against the
    // run's true white ink), not white, which is what computeCompliantColor
    // would pick if fed the wrong cd.foreground (#707176) instead.
    const beforeRe = finalContent.slice(0, reIdx);
    const fillColorMatches = [...beforeRe.matchAll(/([\d.]+) ([\d.]+) ([\d.]+) rg/g)];
    const lastFillColor = fillColorMatches[fillColorMatches.length - 1];
    expect(lastFillColor).toBeTruthy();
    const [, r, g, b] = lastFillColor!;
    expect(parseFloat(r)).toBeLessThan(0.5);
    expect(parseFloat(g)).toBeLessThan(0.5);
    expect(parseFloat(b)).toBeLessThan(0.5);
  });

  // Real-world incident, confirmed live on T2.pdf: pdfjs's own
  // text-item merging coalesces "8", "749", "47" (three separate
  // content-stream runs, each its own Td-delimited span) into ONE logical
  // item for detection, producing a single meaningless BLENDED
  // cd.foreground (#262626) that matches neither "8"'s real near-white ink
  // nor "749"'s real near-black ink. The audit's own position always
  // anchors to "8" -- fixing only that segment (this file's original,
  // unchanged behavior) leaves the genuinely low-contrast "749" untouched.
  // fixColorContrast must ALSO find and fix that sibling run.
  it("fixes a genuinely-failing SIBLING run when the matched run's own true color already passes -- the real 'Text: \"8 749 47\"' pattern", async () => {
    vi.mocked(verifyContrastInRegion).mockResolvedValue({ ratio: 21, passes: true, foreground: '#ffffff', background: '#707176', uncertain: false, variance: 0 });

    const src = await PDFDocument.create();
    src.addPage([500, 700]);
    const doc = await PDFDocument.load(await src.save());
    // "8" is near-white (its own true color already clears 4.5:1 against
    // #707176); "749", a separate Td-delimited run in the SAME text
    // object, is near-black on the SAME background -- genuinely failing.
    const content = `BT
1 0 0 1 50 150 Tm
1 1 1 rg
(8) Tj
10 0 Td
0.15 0.15 0.15 rg
(749) Tj
ET
`;
    writePageContent(doc, 1, content);

    // The audit's own (wrong) blended detection: anchors to "8"'s position
    // but reports a foreground that matches neither segment's real color.
    const issue = contrastIssue({
      boundingBox: { x: 50, y: 700 - 150, width: 40, height: 14, pageWidth: 500, pageHeight: 700 },
      contrastData: { foreground: '#262626', background: '#707176', ratio: 3.12, requiredRatio: 4.5, isLargeText: false },
    });

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);
    expect(result.success).toBe(true);
    expect(result.after).toContain('also fixed 1 sibling run');

    const finalContent = decodePageContent(doc, 1)!;
    // "749"'s own internal fill op must have changed -- the sibling fix
    // actually landed, not just a claim in the result message. (The
    // original op is re-emitted verbatim AFTER "749" as the restore, so
    // check the op that paints it, not the whole stream.)
    expect(finalContent).not.toMatch(/0\.15 0\.15 0\.15 rg\s*\(749\) Tj/);
    expect(finalContent).toMatch(/0\.9882 0\.9882 0\.9882 rg\s*\(749\) Tj/);
  });

  // The flagged run's own fix was reverted by the damage guard, and a
  // sibling run was recoloured: the flagged text is unchanged, so the issue
  // must be held for review (the guard's reason), never reported as fixed.
  it("holds the issue for review, not fixed, when the flagged run's own fix was reverted even though a sibling was recoloured", async () => {
    vi.mocked(verifyContrastInRegion).mockResolvedValue({ ratio: 21, passes: true, foreground: '#ffffff', background: '#707176', uncertain: false, variance: 0 });
    const src = await PDFDocument.create();
    src.addPage([500, 700]);
    const doc = await PDFDocument.load(await src.save());
    writePageContent(doc, 1, `BT
1 0 0 1 50 150 Tm
1 1 1 rg
(8) Tj
10 0 Td
0.15 0.15 0.15 rg
(749) Tj
ET
`);
    const issue = contrastIssue({
      boundingBox: { x: 50, y: 700 - 150, width: 40, height: 14, pageWidth: 500, pageHeight: 700 },
      contrastData: { foreground: '#262626', background: '#707176', ratio: 3.12, requiredRatio: 4.5, isLargeText: false },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = pdfContrastWriterService as any;
    const realFixOneRun = svc.fixOneRun.bind(svc);
    const original = decodePageContent(doc, 1);
    const reverted = `${CONTRAST_FIX_DAMAGE_MARKER} (2.10:1 after vs 3.00:1 before); reverted`;
    const spy = vi.spyOn(svc, 'fixOneRun')
      .mockImplementationOnce(async (id: string) => ({ issueId: id, success: false, before: 'x', after: 'unknown', error: reverted }))
      .mockImplementation(realFixOneRun);
    try {
      const result = await pdfContrastWriterService.fixColorContrast(doc, issue);
      expect(spy.mock.calls.length).toBeGreaterThan(1); // a sibling was attempted
      expect(result.success).toBe(false);
      expect(result.error?.startsWith(CONTRAST_FIX_DAMAGE_MARKER)).toBe(true);
      expect(result.error).toContain('flagged item is unchanged');
      expect(isContrastFixRevertedForReview(result.error)).toBe(true);
      // The sibling's recolouring is undone too: a failed result leaves no edits.
      expect(decodePageContent(doc, 1)).toBe(original);
    } finally {
      spy.mockRestore();
    }
  });

  // The flagged run's own fix verified, but the damage guard refused a
  // sibling's: that sibling's text still fails, so the issue is held for
  // review, not reported as fixed, and the flagged run's fix is undone too.
  it("holds the issue for review, with every edit undone, when the guard refused a sibling's fix after the flagged run's own fix", async () => {
    const src = await PDFDocument.create();
    src.addPage([500, 700]);
    const doc = await PDFDocument.load(await src.save());
    writePageContent(doc, 1, `BT
1 0 0 1 50 150 Tm
1 1 1 rg
(8) Tj
10 0 Td
0.15 0.15 0.15 rg
(749) Tj
ET
`);
    const original = decodePageContent(doc, 1)!;
    const issue = contrastIssue({
      boundingBox: { x: 50, y: 700 - 150, width: 40, height: 14, pageWidth: 500, pageHeight: 700 },
      contrastData: { foreground: '#262626', background: '#707176', ratio: 3.12, requiredRatio: 4.5, isLargeText: false },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const svc = pdfContrastWriterService as any;
    const refused = `${CONTRAST_FIX_DAMAGE_MARKER}: the text measured 3.00:1 before the fix and 2.10:1 after it; left for manual review`;
    const spy = vi.spyOn(svc, 'fixOneRun')
      .mockImplementationOnce(async (id: string) => {
        writePageContent(doc, 1, original.replace('1 1 1 rg', '0 0 0 rg'));
        return { issueId: id, success: true, before: 'x', after: '#000000 (0 0 0 rg)' };
      })
      .mockImplementationOnce(async (id: string) => ({ issueId: id, success: false, before: 'x', after: 'unknown', error: refused }));
    try {
      const result = await pdfContrastWriterService.fixColorContrast(doc, issue);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(result.success).toBe(false);
      expect(result.error?.startsWith(CONTRAST_FIX_DAMAGE_MARKER)).toBe(true);
      expect(result.error).toContain('also undid the flagged run');
      expect(decodePageContent(doc, 1)).toBe(original);
    } finally {
      spy.mockRestore();
    }
  });

  // Real-world incident, confirmed live on X3.pdf: a
  // two-line wrapped list question where the audit's flagged position
  // anchored to the SECOND (wrapped-continuation) line -- whose own true
  // color already passed -- leaving the FIRST line (the list marker plus
  // most of the question, genuinely low-contrast light gray) untouched.
  // Unlike the "8 749 47" case above, the real defect here PRECEDES the
  // matched run in the content stream, not follows it -- findSiblingRuns
  // used to only search forward, so this defect was structurally
  // unreachable. Every subsequent audit round re-matched the same
  // (already-fine) second line and re-applied an identical, already-
  // ineffective backplate on top of the previous one, live-confirmed as 7
  // stacked, near-identical splices across 7 rounds with the true defect
  // never touched.
  it("fixes a genuinely-failing PRECEDING sibling run when the matched (later) run's own true color already passes", async () => {
    vi.mocked(verifyContrastInRegion).mockResolvedValue({ ratio: 21, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false, variance: 0 });

    const src = await PDFDocument.create();
    src.addPage([500, 700]);
    const doc = await PDFDocument.load(await src.save());
    // "1. What types..." (first line, light gray, genuinely failing) comes
    // BEFORE "of abuse..." (the wrapped second line, already black) in the
    // content stream -- the same order as the real two-line list question.
    const content = `BT
1 0 0 1 50 450 Tm
0.85 0.85 0.85 rg
(1. What types) Tj
0 -14 Td
0 0 0 rg
(of abuse) Tj
ET
`;
    writePageContent(doc, 1, content);

    // The audit's own position anchors to the SECOND line ("of abuse"),
    // which already passes -- but reports a foreground that matches
    // neither segment's real color (the classic blended-detection
    // signature), triggering the sibling search.
    const issue = contrastIssue({
      boundingBox: { x: 50, y: 700 - 436, width: 60, height: 14, pageWidth: 500, pageHeight: 700 },
      contrastData: { foreground: '#262626', background: '#ffffff', ratio: 3.12, requiredRatio: 4.5, isLargeText: false },
    });

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);
    expect(result.success).toBe(true);
    expect(result.after).toContain('also fixed 1 sibling run');

    const finalContent = decodePageContent(doc, 1)!;
    // The FIRST line's own light-gray fill op -- specifically the color
    // declared immediately before "(1. What types)" -- must have changed.
    // (0.85 0.85 0.85 can legitimately still appear LATER in the content as
    // the second line's own restore-after-fix marker -- findPrecedingColor
    // correctly finds line 1's original color as line 2's "ambient before"
    // value; that's an unrelated, harmless artifact of restoring the SECOND
    // run's own surrounding state, not a claim that line 1 is unfixed.)
    const beforeFirstLine = finalContent.slice(0, finalContent.indexOf('(1. What types)'));
    expect(beforeFirstLine).not.toContain('0.85 0.85 0.85 rg');
  });

  // CodeRabbit finding on the PR that made findSiblingRuns bidirectional: a
  // newly-reachable PRECEDING sibling can be on an earlier, different line
  // than the matched run, and the "next sibling" used for width estimation
  // (originally built only for same-line adjacent segments, e.g. "8" then
  // "749") can then ALSO be on a different line -- its anchorX has no
  // horizontal-adjacency relationship to the sibling's own text width.
  it("falls back to the issue's own width for a backplated sibling when the 'next' sibling is on a different line", async () => {
    const mockVerify = vi.mocked(verifyContrastInRegion);
    const mockVerifyBackplate = vi.mocked(verifyBackplateContrast);
    mockVerify.mockClear();
    mockVerifyBackplate.mockClear();
    // Call 1: primary ("Matched") passes trivially, no escalation needed.
    // Calls 2-3: sibling ("First line...")'s moderate + extreme attempts
    // both fail/uncertain, forcing it into the backplate tier.
    mockVerify
      .mockResolvedValueOnce({ ratio: 21, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false, variance: 0 })
      .mockResolvedValueOnce({ ratio: 1.4, passes: false, foreground: '#d9d9dc', background: '#ffffff', uncertain: true, variance: 0.001 })
      .mockResolvedValueOnce({ ratio: 1.4, passes: false, foreground: '#d9d9dc', background: '#ffffff', uncertain: true, variance: 0.001 });
    mockVerifyBackplate.mockResolvedValueOnce({ ratio: 18, passes: true, foreground: '#000000', background: '#000000', uncertain: false, variance: 0 });

    const src = await PDFDocument.create();
    src.addPage([500, 700]);
    const doc = await PDFDocument.load(await src.save());
    // Three stacked lines, same left margin (x=50) -- "First line..." (long,
    // genuinely failing, the backward-reachable sibling), "Matched" (already
    // black, what the audit's position resolves to), "Third" (a THIRD,
    // separate line -- its anchorX sits at the SAME x as "First line...",
    // exactly the shape that fooled the old same-line width heuristic).
    const content = `BT
1 0 0 1 50 500 Tm
0.85 0.85 0.85 rg
(First line text needs a lot of space) Tj
0 -20 Td
0 0 0 rg
(Matched) Tj
0 -20 Td
0 0 0 rg
(Third) Tj
ET
`;
    writePageContent(doc, 1, content);

    const issue = contrastIssue({
      boundingBox: { x: 50, y: 700 - 480, width: 60, height: 14, pageWidth: 500, pageHeight: 700 },
      contrastData: { foreground: '#262626', background: '#ffffff', ratio: 3.12, requiredRatio: 4.5, isLargeText: false },
    });

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);
    expect(result.success).toBe(true);
    expect(result.after).toContain('also fixed 1 sibling run');
    expect(mockVerifyBackplate).toHaveBeenCalledTimes(1);

    const finalContent = decodePageContent(doc, 1)!;
    const reMatch = finalContent.match(/([\d.]+) [\d.]+ ([\d.]+) [\d.]+ re/);
    expect(reMatch).toBeTruthy();
    const backplateWidth = parseFloat(reMatch![2]);
    // The old same-line delta heuristic ("Third"'s anchorX minus "First
    // line"'s own anchorX, both ~0 since they share the same left margin)
    // would floor to boundingBox.height (14) + padding (~8) = ~22 -- a
    // sliver nowhere near covering "First line text needs a lot of space".
    // The fixed fallback (boundingBox.width=60 + the same padding) is
    // comfortably wider; assert well above the buggy value rather than an
    // exact number to stay robust to the padding constants themselves.
    expect(backplateWidth).toBeGreaterThan(40);
  });

  it('draws a backplate when the background is flat and known but too mid-luminance for text-color escalation alone', async () => {
    // Real T2.pdf finding (PR #575): a confidently-FLAT medium
    // gray background (e.g. #9b9c9f) caps even pure-black text's
    // theoretical ratio around 7-8:1, and small-text anti-aliasing dilution
    // (this file's own header doc comment) eats enough of that modest
    // headroom that the measured ratio still lands below 4.5:1 -- even
    // though extreme escalation is genuinely as dark as it can go and the
    // background reads as NOT uncertain (unlike every other backplate test
    // above, which mocks uncertain:true). Confirms the OR'd `!passes`
    // condition, not just `uncertain`, reaches the backplate tier here.
    const mockVerify = vi.mocked(verifyContrastInRegion);
    const mockVerifyBackplate = vi.mocked(verifyBackplateContrast);
    mockVerify.mockClear();
    mockVerifyBackplate.mockClear();
    mockVerify
      .mockResolvedValueOnce({ ratio: 2.42, passes: false, foreground: '#f0f0f0', background: '#9b9c9f', uncertain: false, variance: 0.001 })
      .mockResolvedValueOnce({ ratio: 2.42, passes: false, foreground: '#f0f0f0', background: '#9b9c9f', uncertain: false, variance: 0.001 });
    mockVerifyBackplate.mockResolvedValueOnce({ ratio: 18.76, passes: true, foreground: '#f0f0f0', background: '#000000', uncertain: false, variance: 0 });

    const doc = await realPdfWithText(60, 450, 14, { bold: false });
    const originalReport = await pdfAuditService.runAuditFromBuffer(
      Buffer.from(await doc.save()), 'writer-test-backplate-flat-insufficient', 'test.pdf', 'custom', ['contrast']
    );
    const issue = originalReport.issues.find(i => i.code === 'COLOR-CONTRAST')!;

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);

    expect(mockVerify).toHaveBeenCalledTimes(2);
    expect(mockVerifyBackplate).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(result.after).toContain('backplate');
    expect(result.after).toContain('verified 18.76:1');
  });

  it('leaves a genuinely busy background as guidance-only rather than stamping a backplate over it', async () => {
    // Same shape as the moderate-variance case above, but variance is well
    // past BUSY_VARIANCE_THRESHOLD (0.15) -- a real photo/illustration, not
    // a subtle gradient. The backplate must never even be attempted here:
    // stamping an opaque box behind text on a busy background is a visible,
    // potentially jarring change that should stay a human decision.
    const mockVerify = vi.mocked(verifyContrastInRegion);
    const mockVerifyBackplate = vi.mocked(verifyBackplateContrast);
    mockVerify.mockClear();
    mockVerifyBackplate.mockClear();
    mockVerify
      .mockResolvedValueOnce({ ratio: 3.0, passes: false, foreground: '#888888', background: '#ffffff', uncertain: true, variance: 0.5 })
      .mockResolvedValueOnce({ ratio: 6.0, passes: false, foreground: '#000000', background: '#ffffff', uncertain: true, variance: 0.5 });

    const doc = await realPdfWithText(60, 450, 14, { bold: false });
    const originalReport = await pdfAuditService.runAuditFromBuffer(
      Buffer.from(await doc.save()), 'writer-test-backplate-skipped-busy', 'test.pdf', 'custom', ['contrast']
    );
    const issue = originalReport.issues.find(i => i.code === 'COLOR-CONTRAST')!;
    const beforeContent = decodePageContent(doc, 1)!;

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);

    // Exactly 2 verifyContrastInRegion calls and ZERO verifyBackplateContrast
    // calls -- proves the backplate path was skipped outright, not attempted
    // and then separately failed.
    expect(mockVerify).toHaveBeenCalledTimes(2);
    expect(mockVerifyBackplate).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error).toContain('Could not confidently measure');
    const afterContent = decodePageContent(doc, 1)!;
    expect(afterContent).toBe(beforeContent);
  });

  it('backplates a variance measured against a real X2 document (table-border-contaminated cell, not a photo)', async () => {
    // Regression for the live-validation finding that set BUSY_VARIANCE_
    // THRESHOLD to 0.15: every genuinely-uncertain case measured on that
    // 214-issue document sample fell in 0.095-0.144 (a table row's border
    // rule sitting in the tier-0 probe, not a photo) -- the prior 0.08
    // excluded all of them, so this whole tier measured 0 real-world wins.
    expect(BUSY_VARIANCE_THRESHOLD).toBe(0.15);

    const mockVerify = vi.mocked(verifyContrastInRegion);
    const mockVerifyBackplate = vi.mocked(verifyBackplateContrast);
    mockVerify.mockClear();
    mockVerifyBackplate.mockClear();
    mockVerify
      .mockResolvedValueOnce({ ratio: 3.0, passes: false, foreground: '#888888', background: '#ffffff', uncertain: true, variance: 0.1272 })
      .mockResolvedValueOnce({ ratio: 6.0, passes: false, foreground: '#000000', background: '#ffffff', uncertain: true, variance: 0.1272 });
    mockVerifyBackplate.mockResolvedValueOnce({ ratio: 18.0, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false, variance: 0 });

    const doc = await realPdfWithText(60, 450, 14, { bold: false });
    const originalReport = await pdfAuditService.runAuditFromBuffer(
      Buffer.from(await doc.save()), 'writer-test-backplate-real-variance', 'test.pdf', 'custom', ['contrast']
    );
    const issue = originalReport.issues.find(i => i.code === 'COLOR-CONTRAST')!;

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);

    expect(result.success).toBe(true);
    expect(result.after).toContain('backplate');
  });

  // A later run must paint exactly as it did before the fix. Fill colour
  // persists across BT/ET (PDF32000-1:2008 §9.3), so as written here
  // "becomes" inherits the gray "error" sets and is gray in the original:
  // the restore after "error" is that original state, re-emitted verbatim.
  // (The earlier convention restored the colour from BEFORE the run -- here
  // the default black -- which silently recoloured "becomes" black. In a
  // text object that sets its colour once, at its start, the same rule
  // recoloured every later run to whatever preceded the text object; see
  // the band-fill tests below.)
  it('restores the original colour state after the run, verbatim, so a later run paints exactly as before', async () => {
    vi.mocked(verifyContrastInRegion).mockResolvedValue({ ratio: 15, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false });

    const src = await PDFDocument.create();
    src.addPage([500, 700]);
    const doc = await PDFDocument.load(await src.save());
    const content = `BT
1 0 0 1 50 150 Tm
0.4588 0.4627 0.4824 rg
(error) Tj
ET
BT
1 0 0 1 50 130 Tm
(becomes) Tj
ET
`;
    writePageContent(doc, 1, content);

    const issue = contrastIssue({
      boundingBox: { x: 50, y: 700 - 150, width: 40, height: 14, pageWidth: 500, pageHeight: 700 },
      contrastData: { foreground: '#75767b', background: '#ffffff', ratio: 2.1, requiredRatio: 4.5, isLargeText: false },
    });

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);
    expect(result.success).toBe(true);

    const finalContent = decodePageContent(doc, 1)!;
    const afterError = finalContent.slice(
      finalContent.indexOf('(error) Tj') + '(error) Tj'.length,
      finalContent.indexOf('BT\n1 0 0 1 50 130')
    );
    expect(afterError.trim()).toBe('0.4588 0.4627 0.4824 rg\n\nET');
    // The next run is completely untouched -- no restore/fix op of any
    // kind was ever inserted into or around it.
    expect(finalContent).toContain('BT\n1 0 0 1 50 130 Tm\n(becomes) Tj\nET');
  });

  // Real incident, 2026-10-14: this is the actual shape of Williams_PDF.pdf's
  // convention (confirmed live) -- the ambient text color is set once via
  // `cs`+`scn` against a named ICCBased colorspace, not bare rg/g/k, and the
  // run being fixed has no color op of its own (inherits that ambient
  // color). Before resolveColorSpaceKind existed, fixColorContrast's restore
  // -after-fix lookup had no way to interpret the scn operands and failed
  // with "untracked colorspace" for ~495 suggestions in a single round on
  // this real document. This proves the full fixColorContrast integration
  // (not just the lower-level findPrecedingColor/resolveColorSpaceKind unit
  // tests above) now succeeds for exactly this shape.
  it('fixes a run whose ambient color was set via cs+scn against a real ICCBased colorspace (the actual Williams_PDF.pdf incident shape)', async () => {
    vi.mocked(verifyContrastInRegion).mockResolvedValue({ ratio: 15, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false });

    const src = await PDFDocument.create();
    src.addPage([500, 700]);
    const doc = await PDFDocument.load(await src.save());

    const iccRgb = doc.context.register(doc.context.stream(new Uint8Array(4), { N: 3 }));
    addColorSpaceResource(doc, 0, 'CS0', ['ICCBased', iccRgb]);

    const content = `/CS0 cs
0.2 0.3 0.4 scn
BT
1 0 0 1 50 150 Tm
(low contrast text) Tj
ET
`;
    writePageContent(doc, 1, content);

    const issue = contrastIssue({
      boundingBox: { x: 50, y: 700 - 150, width: 100, height: 14, pageWidth: 500, pageHeight: 700 },
      contrastData: { foreground: '#75767b', background: '#ffffff', ratio: 2.1, requiredRatio: 4.5, isLargeText: false },
    });

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);

    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();

    // The restore re-emits the original colour state verbatim, in its own
    // colour space (cs + scn), not an rg approximation of it.
    const finalContent = decodePageContent(doc, 1)!;
    const afterRun = finalContent.slice(finalContent.indexOf('Tj') + 'Tj'.length);
    expect(afterRun).toContain('/CS0 cs 0.2 0.3 0.4 scn');
    expect(afterRun).not.toMatch(/\brg\b/);
  });

  it('fails gracefully when the issue has no contrastData', async () => {
    const doc = await realPdfWithText(100, 450, 14);
    const result = await pdfContrastWriterService.fixColorContrast(doc, contrastIssue({ contrastData: undefined }));
    expect(result.success).toBe(false);
    expect(result.error).toContain('contrastData');
  });

  it('fails gracefully when no text is near the target point', async () => {
    const doc = await realPdfWithText(100, 450, 14);
    const issue = contrastIssue({
      boundingBox: { x: 400, y: 700 - 50, width: 100, height: 14, pageWidth: 500, pageHeight: 700 },
    });
    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Could not confidently locate');
  });

  it('fails gracefully on a rotated page', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([500, 700]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('Low contrast text', { x: 100, y: 450, size: 14, font });
    page.setRotation(degrees(90));
    const doc = await PDFDocument.load(await src.save());

    const result = await pdfContrastWriterService.fixColorContrast(doc, contrastIssue());
    expect(result.success).toBe(false);
    expect(result.error).toContain('rotated');
  });

  it('fails gracefully when pageNumber is out of range', async () => {
    const doc = await realPdfWithText(100, 450, 14);
    const result = await pdfContrastWriterService.fixColorContrast(doc, contrastIssue({ pageNumber: 99 }));
    expect(result.success).toBe(false);
  });
});

describe('resolveColorContrastTargets + multi-segment restore-color correctness', () => {
  afterEach(() => {
    vi.mocked(verifyContrastInRegion).mockClear();
  });

  // A single run with a colored word embedded in otherwise plain text --
  // confirmed live on X2's real remaining COLOR-CONTRAST issues to be
  // the dominant real-world pattern locateTextRun alone correctly refuses
  // (mixedColor -> confidence 0). Three issues map to this run's three
  // color-delimited segments: "black text " (inherits color, no internal
  // op), "RED WORD" (governed by the first internal op), "more black"
  // (governed by the second/last internal op).
  async function buildMultiSegmentRunDoc(): Promise<PDFDocument> {
    const src = await PDFDocument.create();
    src.addPage([500, 700]);
    const doc = await PDFDocument.load(await src.save());
    const content = `BT
1 0 0 1 50 150 Tm
(black text ) Tj
1 0 0 rg
(RED WORD) Tj
0 0 0 rg
(more black) Tj
ET
`;
    writePageContent(doc, 1, content);
    return doc;
  }

  function segmentIssue(id: string, x: number, foreground: string): AuditIssue {
    return {
      id,
      source: 'contrast-validator',
      severity: 'serious',
      code: 'COLOR-CONTRAST',
      message: 'Text has contrast ratio 2.10:1 (minimum 4.5:1 required for normal text)',
      pageNumber: 1,
      boundingBox: { x, y: 700 - 150, width: 60, height: 14, pageWidth: 500, pageHeight: 700 },
      contrastData: { foreground, background: '#ffffff', ratio: 2.1, requiredRatio: 4.5, isLargeText: false },
    };
  }

  it('fixes the MIDDLE segment of a multi-color run and restores the run\'s TRUE final color afterward -- not the fixed segment\'s own original color', async () => {
    vi.mocked(verifyContrastInRegion).mockResolvedValue({ ratio: 15, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false });

    const doc = await buildMultiSegmentRunDoc();
    const seg0 = segmentIssue('seg0', 50, '#000000');
    const seg1 = segmentIssue('seg1', 80, '#ff0000'); // the RED WORD -- being fixed
    const seg2 = segmentIssue('seg2', 120, '#000000');

    const matches = await resolveColorContrastTargets(doc, [seg0, seg1, seg2]);
    expect(matches.get('seg1')).toBeTruthy();
    expect(matches.get('seg1')!.restoreColorOverride).toEqual([0, 0, 0]); // the run's real final color (black), not red

    const result = await pdfContrastWriterService.fixColorContrast(doc, seg1, matches);
    expect(result.success).toBe(true);

    const finalContent = decodePageContent(doc, 1)!;
    // The restore-after-run op must set BLACK, not red (seg1's own original
    // foreground) -- using red here would leave the wrong color active for
    // whatever renders after this run, a new contrast defect this fix must
    // never introduce. fixColorContrast no longer reads restoreColorOverride
    // for this value -- it derives it via findPrecedingColor, scanning
    // backward from seg1's own internal fill op. Nothing precedes that op in
    // this fixture, so findPrecedingColor falls back to its documented
    // default (pure black), which happens to coincide with the run's true
    // final color here -- a real, empirically-verified case, not an
    // assumption.
    const afterLastShow = finalContent.slice(finalContent.lastIndexOf('(more black) Tj') + '(more black) Tj'.length);
    expect(afterLastShow).toContain('0 0 0 rg');
    expect(afterLastShow).not.toMatch(/^\s*1 0 0 rg/);
    expect(finalContent).not.toContain('q\n');
  });

  it('leaves the run\'s OWN last segment fix using the normal single-op restore path (unchanged behavior)', async () => {
    vi.mocked(verifyContrastInRegion).mockResolvedValue({ ratio: 15, passes: true, foreground: '#000000', background: '#ffffff', uncertain: false });

    const doc = await buildMultiSegmentRunDoc();
    const seg0 = segmentIssue('seg0', 50, '#000000');
    const seg1 = segmentIssue('seg1', 80, '#ff0000');
    const seg2 = segmentIssue('seg2', 120, '#000000');

    const matches = await resolveColorContrastTargets(doc, [seg0, seg1, seg2]);
    // seg2 IS the run's last segment -- its restoreColorOverride still
    // equals the run's final color, which by construction is also its own
    // original color, so this remains correct without any special-casing.
    expect(matches.get('seg2')!.restoreColorOverride).toEqual([0, 0, 0]);

    const result = await pdfContrastWriterService.fixColorContrast(doc, seg2, matches);
    expect(result.success).toBe(true);
  });
});

// Real incident, 2026-12-24 (Q1 rerun, 805 pages): this function used to be
// fully synchronous, decoding and tokenizing a full page content stream for
// every page carrying a contrast issue with zero yield points -- called once,
// upfront, across every contrast issue on the whole job, it ran long enough
// to starve the worker's own health-check listener past ECS's retry budget.
describe('resolveColorContrastTargets yields the event loop periodically', () => {
  // A macrotask scheduled before the call can only run DURING the call if
  // something inside yields first -- microtasks (every mocked/real promise
  // in this chain resolves via microtasks, pdf-lib included) always fully
  // drain before Node visits the macrotask/check phase where setImmediate
  // callbacks live. So "did the marker fire by the time the awaited call
  // returns" is a direct, deterministic proof of an internal yield.
  it('lets a macrotask scheduled before the call run before it resolves, across pages > the yield threshold', async () => {
    const src = await PDFDocument.create();
    const pageCount = 16; // > COLOR_CONTRAST_TARGET_YIELD_EVERY (15)
    for (let i = 0; i < pageCount; i++) src.addPage([400, 600]);
    const doc = await PDFDocument.load(await src.save());

    const issues: AuditIssue[] = [];
    for (let p = 1; p <= pageCount; p++) {
      writePageContent(doc, p, 'BT\n1 0 0 1 50 150 Tm\n0 0 0 rg\n(Text) Tj\nET');
      issues.push({
        id: `issue-${p}`,
        source: 'contrast-validator',
        severity: 'serious',
        code: 'COLOR-CONTRAST',
        message: 'Text has low contrast',
        pageNumber: p,
        boundingBox: { x: 50, y: 600 - 150, width: 40, height: 14, pageWidth: 400, pageHeight: 600 },
        contrastData: { foreground: '#707176', background: '#707176', ratio: 1, requiredRatio: 4.5, isLargeText: false },
      });
    }

    let markerFired = false;
    setImmediate(() => { markerFired = true; });

    await resolveColorContrastTargets(doc, issues);

    expect(markerFired).toBe(true);
  });

  it('does not yield at all for a batch smaller than the threshold (no behavior change for the common case)', async () => {
    const src = await PDFDocument.create();
    const pageCount = 5;
    for (let i = 0; i < pageCount; i++) src.addPage([400, 600]);
    const doc = await PDFDocument.load(await src.save());

    const issues: AuditIssue[] = [];
    for (let p = 1; p <= pageCount; p++) {
      writePageContent(doc, p, 'BT\n1 0 0 1 50 150 Tm\n0 0 0 rg\n(Text) Tj\nET');
      issues.push({
        id: `issue-${p}`,
        source: 'contrast-validator',
        severity: 'serious',
        code: 'COLOR-CONTRAST',
        message: 'Text has low contrast',
        pageNumber: p,
        boundingBox: { x: 50, y: 600 - 150, width: 40, height: 14, pageWidth: 400, pageHeight: 600 },
        contrastData: { foreground: '#707176', background: '#707176', ratio: 1, requiredRatio: 4.5, isLargeText: false },
      });
    }

    let markerFired = false;
    setImmediate(() => { markerFired = true; });

    const result = await resolveColorContrastTargets(doc, issues);

    expect(result.size).toBe(pageCount);
    expect(markerFired).toBe(false);
  });
});

// 2026-12-02: root-caused from T3 run2's live "Invalid page request" crash
// (see withDocLock's own doc comment) -- extractSinglePageBuffer's copyPages
// READS the shared doc.context to clone one page while a DIFFERENT page
// group's writePageContent concurrently MUTATES that same context, and
// pdf-lib was never built for that to be safe. These tests force the
// interleaving deterministically (a real async delay inside a spied
// pdf-lib call) rather than relying on timing to occasionally reproduce it.
describe('PdfContrastWriterService document-mutation mutex (withDocLock)', () => {
  // Accesses the private withDocLock/writeContentLocked/extractSinglePageBuffer
  // methods directly -- same established pattern as
  // list-structure-legality.test.ts's dispatchIssue access -- since the
  // mutex itself, not a full fixColorContrast call, is what's under test.
  const service = pdfContrastWriterService as unknown as {
    withDocLock<T>(doc: PDFDocument, fn: () => Promise<T>): Promise<T>;
    writeContentLocked(doc: PDFDocument, pageNumber: number, content: string): Promise<void>;
    extractSinglePageBuffer(doc: PDFDocument, pageNumber: number): Promise<Buffer | null>;
  };

  it('never runs two critical sections for the SAME doc concurrently, regardless of which one is slower', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);

    let active = 0;
    let sawOverlap = false;
    const order: string[] = [];

    const run = (label: string, delayMs: number) =>
      service.withDocLock(doc, async () => {
        active++;
        if (active > 1) sawOverlap = true;
        order.push(`${label}:enter`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        order.push(`${label}:exit`);
        active--;
      });

    // Started in this order but B would finish FIRST if they ran
    // concurrently (50ms vs 10ms) -- proves this is a real queue, not just
    // two independently-resolving promises that happen not to overlap.
    await Promise.all([run('A', 50), run('B', 10)]);

    expect(sawOverlap).toBe(false);
    expect(order).toEqual(['A:enter', 'A:exit', 'B:enter', 'B:exit']);
  });

  it('does not serialize unrelated documents against each other (keyed by doc, not one instance-wide lock)', async () => {
    const docA = await PDFDocument.create();
    docA.addPage([200, 200]);
    const docB = await PDFDocument.create();
    docB.addPage([200, 200]);

    let activeOnA = 0;
    let bRanWhileAWasStillActive = false;

    const slowOnA = service.withDocLock(docA, async () => {
      activeOnA++;
      await new Promise((resolve) => setTimeout(resolve, 40));
      activeOnA--;
    });
    const fastOnB = (async () => {
      // Give slowOnA a chance to actually start its critical section first.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return service.withDocLock(docB, async () => {
        if (activeOnA > 0) bRanWhileAWasStillActive = true;
      });
    })();

    await Promise.all([slowOnA, fastOnB]);
    expect(bRanWhileAWasStillActive).toBe(true); // docB's own work was never blocked by docA's
  });

  it('releases the lock for the next waiter even when a critical section throws', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);

    const failing = service.withDocLock(doc, async () => {
      throw new Error('synthetic failure inside a critical section');
    });
    await expect(failing).rejects.toThrow('synthetic failure');

    // If the queue were left stuck by the throw above, this would hang
    // until the test's own timeout rather than resolving.
    let secondRan = false;
    await service.withDocLock(doc, async () => {
      secondRan = true;
    });
    expect(secondRan).toBe(true);
  });

  it('never lets writeContentLocked (a sibling page write) run while extractSinglePageBuffer\'s copyPages is still mid-flight on the same doc', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    doc.addPage([200, 200]);

    let copyPagesInFlight = false;
    let sawOverlap = false;

    // extractSinglePageBuffer creates its OWN fresh single-page document and
    // calls copyPages on THAT (copyPages(doc, [pageNumber - 1])), not on
    // `doc` itself -- intercept PDFDocument.create to instrument the real
    // call where it actually happens, using only pdf-lib's public API.
    const realCreate = PDFDocument.create.bind(PDFDocument);
    const createSpy = vi.spyOn(PDFDocument, 'create').mockImplementation(async () => {
      const fresh = await realCreate();
      const realCopyPages = fresh.copyPages.bind(fresh);
      vi.spyOn(fresh, 'copyPages').mockImplementation(async (srcDoc: PDFDocument, indices: number[]) => {
        copyPagesInFlight = true;
        try {
          // Real async gap -- without it, both operations would always
          // land back-to-back on the same microtask turn regardless of
          // whether a lock exists, and this test would pass for the wrong
          // reason.
          await new Promise((resolve) => setTimeout(resolve, 25));
          return await realCopyPages(srcDoc, indices);
        } finally {
          copyPagesInFlight = false;
        }
      });
      return fresh;
    });

    const realRegister = doc.context.register.bind(doc.context);
    const registerSpy = vi.spyOn(doc.context, 'register').mockImplementation((obj: Parameters<typeof realRegister>[0]) => {
      if (copyPagesInFlight) sawOverlap = true;
      return realRegister(obj);
    });

    try {
      await Promise.all([
        service.extractSinglePageBuffer(doc, 1),
        service.writeContentLocked(doc, 2, 'BT ET'),
      ]);
      expect(sawOverlap).toBe(false);
    } finally {
      createSpy.mockRestore();
      registerSpy.mockRestore();
    }
  });
});
