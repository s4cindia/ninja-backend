/**
 * The contrast writer on text that sits on a band fill, where the text
 * object sets its fill colour once, at its start, and shows several runs.
 *
 * Bug pattern (synthetic, modelled on a real table header): a band is drawn
 * with `k`, then one text object sets white with `0 0 0 0 k` and shows
 * several runs. Fixing the first run used to restore, after it, the colour
 * in effect BEFORE the run -- the band's own fill colour -- as `rg`, so
 * every later run in the header turned band-coloured and vanished.
 */
import { describe, it, expect, vi } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { pdfContrastWriterService, isContrastDetectionFalsePositive } from '../../../../src/services/pdf/pdf-contrast-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import {
  fillColorStateOpsAt,
  fillColorKeysAtPaintOps,
  fillColorsUnchangedOutside,
} from '../../../../src/services/pdf/contrast-content-stream';
import {
  findSolidBackgroundUnder,
  operatorListOf,
  pdfjsRenderedFillRgb,
} from '../../../../src/services/pdf/contrast-solid-background';

// Wraps the real operatorListOf so a test can count the writer's calls.
vi.mock('../../../../src/services/pdf/contrast-solid-background', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/services/pdf/contrast-solid-background')>();
  return { ...actual, operatorListOf: vi.fn(actual.operatorListOf) };
});
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const PAGE_W = 500;
const PAGE_H = 700;

/** A one-page PDF with Helvetica registered as a page font; returns the doc and the font's resource name. */
async function pageWithFont(): Promise<{ doc: PDFDocument; font: string }> {
  const src = await PDFDocument.create();
  const page = src.addPage([PAGE_W, PAGE_H]);
  const font = await src.embedFont(StandardFonts.Helvetica);
  page.drawText('x', { x: 0, y: 0, size: 1, font });
  const doc = await PDFDocument.load(await src.save());
  const fonts = doc.getPage(0).node.Resources()!.lookup(PDFName.of('Font'), PDFDict);
  return { doc, font: fonts.keys()[0].asString() };
}

function addSeparationBlack(doc: PDFDocument, name: string): void {
  const resources = doc.getPage(0).node.Resources()!;
  let cs = resources.lookupMaybe(PDFName.of('ColorSpace'), PDFDict);
  if (!cs) {
    cs = doc.context.obj({}) as PDFDict;
    resources.set(PDFName.of('ColorSpace'), cs);
  }
  const tint = doc.context.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 0, 0, 1], N: 1 });
  cs.set(PDFName.of(name), doc.context.obj([PDFName.of('Separation'), PDFName.of('Black'), PDFName.of('DeviceCMYK'), tint]) as PDFArray);
}

/**
 * The header pattern: a K-only band, then ONE text object that sets white
 * once and shows three runs across the band.
 */
function headerContent(font: string, bandK = 0.4, bandInQ = true): string {
  const band = `0 0 0 ${bandK} k
40 590 420 30 re
f`;
  return `${bandInQ ? `q\n${band}\nQ` : band}
BT
0 0 0 0 k
${font} 10 Tf
1 0 0 1 60 600 Tm
(Alpha) Tj
120 0 Td
(Beta) Tj
120 0 Td
(Gamma) Tj
ET
`;
}

function issueFor(x: number, baselineY: number, width: number, fg: string, bg: string): AuditIssue {
  return {
    id: 'contrast-1',
    source: 'contrast-validator',
    severity: 'serious',
    code: 'COLOR-CONTRAST',
    message: 'Text has contrast ratio 2.40:1 (minimum 4.5:1 required for normal text)',
    pageNumber: 1,
    boundingBox: { x, y: PAGE_H - baselineY, width, height: 10, pageWidth: PAGE_W, pageHeight: PAGE_H },
    contrastData: { foreground: fg, background: bg, ratio: 2.4, requiredRatio: 4.5, isLargeText: false },
  };
}

/** Fill-colour key of the paint op that shows `text` (`(text) Tj`). */
function keyOfShow(content: string, text: string): string {
  const at = content.indexOf(`(${text}) Tj`) + `(${text}) `.length;
  const hit = fillColorKeysAtPaintOps(content).find((k) => k.start === at);
  if (!hit) throw new Error(`no paint op for ${text}`);
  return hit.key;
}

describe('contrast writer: several runs on a band fill, colour set once at the text object start', () => {
  // Band inside q/Q (the colour before the text object is the default
  // black) and band outside it (the colour before is the band's own).
  it.each([
    ['inside q/Q', true],
    ['not in q/Q', false],
  ])('fixing the first run leaves every later run in its original colour (white), band %s', async (_label, bandInQ) => {
    const { doc, font } = await pageWithFont();
    const original = headerContent(font, 0.4, bandInQ);
    writePageContent(doc, 1, original);

    await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 26, '#ffffff', '#a7a9ac'));
    const after = decodePageContent(doc, 1)!;

    // The later runs paint exactly as before: white (0 0 0 0 k).
    expect(keyOfShow(after, 'Beta')).toBe(keyOfShow(original, 'Beta'));
    expect(keyOfShow(after, 'Gamma')).toBe(keyOfShow(original, 'Gamma'));
    expect(keyOfShow(after, 'Beta')).toBe('rgb:1.000,1.000,1.000');
    // The restore is the original op, verbatim -- never an rg of the band colour.
    expect(after).toMatch(/\(Alpha\) Tj\s*0 0 0 0 k\s/);
    expect(after).not.toMatch(/0\.6 0\.6 0\.6 rg/);
  });

  it('writes the fix in the text\'s own colour space (k) and does not add a backplate over the band', async () => {
    const { doc, font } = await pageWithFont();
    const original = headerContent(font);
    writePageContent(doc, 1, original);

    const result = await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 26, '#ffffff', '#a7a9ac'));
    const after = decodePageContent(doc, 1)!;

    expect(result.success).toBe(true);
    // Alpha is recoloured by a k op (CMYK, like the source), and it is dark enough.
    const alphaOp = /([\d.]+ [\d.]+ [\d.]+ [\d.]+ k)\s*\S+ 10 Tf\s*1 0 0 1 60 600 Tm\s*\(Alpha\) Tj/.exec(after);
    expect(alphaOp).not.toBeNull();
    expect(alphaOp![1]).not.toBe('0 0 0 0 k');
    // Exactly one filled rectangle: the band. No backplate.
    expect(after.match(/\bre\s+f\b/g)).toHaveLength(1);
    expect(result.after).toContain('solid fill');
  });

  it('restores a Separation (cs + scn) text colour verbatim in its own colour space', async () => {
    const { doc, font } = await pageWithFont();
    addSeparationBlack(doc, 'CS0');
    // Light Separation tint text on the band, set once, several runs.
    const original = headerContent(font).replace('0 0 0 0 k', '/CS0 cs 0.1 scn');
    writePageContent(doc, 1, original);

    await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 26, '#e6e7e8', '#a7a9ac'));
    const after = decodePageContent(doc, 1)!;

    expect(after).toMatch(/\(Alpha\) Tj\s*\/CS0 cs 0\.1 scn\s/);
    expect(fillColorStateOpsAt(after, after.indexOf('(Beta) Tj'))).toBe('/CS0 cs 0.1 scn');
    expect(fillColorStateOpsAt(after, after.indexOf('(Gamma) Tj'))).toBe('/CS0 cs 0.1 scn');
  });
});

describe('contrast writer: flagged text that already passes on a solid fill', () => {
  it('holds it for a visual check with the ratio and both colours, and changes nothing', async () => {
    const { doc, font } = await pageWithFont();
    // Dark text on a light band: passes by the fill colours, whatever the
    // pixel sampler reported.
    const original = headerContent(font, 0.1).replace('0 0 0 0 k', '0 0 0 1 k');
    writePageContent(doc, 1, original);

    const result = await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 26, '#8a8a8a', '#e6e7e8'));

    expect(result.success).toBe(false);
    expect(result.declined).toBe(true);
    expect(isContrastDetectionFalsePositive(result.error)).toBe(true);
    expect(result.error).toMatch(/^Ninja's colour computation says this passes; audit disagrees\. Check visually\. Text #[0-9a-f]{6} on solid fill #[0-9a-f]{6} is \d+\.\d\d:1 by fill colours \(required 4\.5:1; audit measured #8a8a8a on #e6e7e8\)/);
    expect(decodePageContent(doc, 1)).toBe(original);
  });
});

describe('contrast writer: operator-list cache', () => {
  it("reads a page's operator list once for several fixes on that page in one document", async () => {
    const { doc, font } = await pageWithFont();
    writePageContent(doc, 1, headerContent(font));
    vi.mocked(operatorListOf).mockClear();

    await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 26, '#ffffff', '#a7a9ac'));
    await pdfContrastWriterService.fixColorContrast(doc, { ...issueFor(300, 600, 32, '#ffffff', '#a7a9ac'), id: 'contrast-2' });

    // pdfjsRenderedFillRgb calls operatorListOf inside its own module (not
    // through this mock), so every call counted here is the writer's own.
    expect(vi.mocked(operatorListOf)).toHaveBeenCalledTimes(1);
  });
});

describe('contrast writer: the false-positive decision uses the colour pdfjs renders', () => {
  it('does not decline Separation text whose naive CMYK estimate passes but whose rendered colour fails', async () => {
    const { doc, font } = await pageWithFont();
    addSeparationBlack(doc, 'CS0');
    // An 80% Separation Black: the naive (1 - k) estimate is #333333, which
    // would pass against the band; pdfjs renders it much lighter, and fails.
    const original = headerContent(font).replace('0 0 0 0 k', '/CS0 cs 0.8 scn');
    writePageContent(doc, 1, original);

    const result = await pdfContrastWriterService.fixColorContrast(doc, issueFor(60, 600, 26, '#595b61', '#a7a9ac'));

    expect(isContrastDetectionFalsePositive(result.error)).toBe(false);
    expect(decodePageContent(doc, 1)).not.toBe(original);
  });

  it('re-reads the operator list when the run itself was recoloured since it was cached', async () => {
    const { doc, font } = await pageWithFont();
    // One run only, so no sibling run joins in.
    writePageContent(doc, 1, headerContent(font).replace(/120 0 Td\n\(Beta\) Tj\n120 0 Td\n\(Gamma\) Tj\n/, ''));
    expect(decodePageContent(doc, 1)).not.toContain('Beta');
    vi.mocked(operatorListOf).mockClear();
    const issue = issueFor(60, 600, 26, '#ffffff', '#a7a9ac');

    const first = await pdfContrastWriterService.fixColorContrast(doc, issue);
    expect(first.success).toBe(true);
    // The same issue again: the run is now dark. A stale cached read would
    // still see white and "fix" it again; the fresh read sees it passes.
    const second = await pdfContrastWriterService.fixColorContrast(doc, issue);

    expect(isContrastDetectionFalsePositive(second.error)).toBe(true);
    expect(vi.mocked(operatorListOf)).toHaveBeenCalledTimes(2);
  });
});

describe('fillColorStateOpsAt', () => {
  it('returns the op that set the colour, verbatim, in its own colour space', () => {
    const c = '0 0 0 0.4 k 0 0 10 10 re f BT 0 0 0 0 k (a) Tj (b) Tj ET';
    expect(fillColorStateOpsAt(c, c.indexOf('(b)'))).toBe('0 0 0 0 k');
    expect(fillColorStateOpsAt(c, c.indexOf('BT'))).toBe('0 0 0 0.4 k');
  });

  it('keeps cs with its scn, and resets the colour on a new cs', () => {
    const c = '/CS0 cs 0.5 scn (a) Tj /CS1 cs (b) Tj';
    expect(fillColorStateOpsAt(c, c.indexOf('(a)'))).toBe('/CS0 cs 0.5 scn');
    expect(fillColorStateOpsAt(c, c.indexOf('(b)'))).toBe('/CS1 cs');
  });

  it('pops the colour at Q, and returns 0 g when no colour was ever set', () => {
    const c = 'q 1 0 0 rg 0 0 1 1 re f Q (a) Tj';
    expect(fillColorStateOpsAt(c, c.indexOf('(a)'))).toBe('0 g');
    expect(fillColorStateOpsAt('0.5 g q 1 g Q (a) Tj', 18)).toBe('0.5 g');
  });
});

describe('restoring sc/scn set in a space g/rg/k selected implicitly', () => {
  // `0.5 sc` after `0.8 g` is grey 0.5 in DeviceGray. After a fix written
  // in rg, a bare `0.5 sc` restore would run in DeviceRGB.
  const c = '0.8 g BT 0.5 sc (a) Tj 20 0 Td (b) Tj ET';

  it('restores the colour space with the colour', () => {
    expect(fillColorStateOpsAt(c, c.indexOf('(b)'))).toBe('/DeviceGray cs 0.5 sc');
  });

  it('the splice guard compares the resolved colour, so a bare sc restore after rg is rejected', () => {
    const a = c.indexOf('(a)');
    const bare = c.replace('0.5 sc (a) Tj', '1 1 1 rg (a) Tj\n0.5 sc\n');
    expect(fillColorsUnchangedOutside(c, bare, c.indexOf('0.5 sc'), a + 6)).toEqual({ ok: false, changed: 1 });
    const complete = c.replace('0.5 sc (a) Tj', '1 1 1 rg (a) Tj\n/DeviceGray cs 0.5 sc\n');
    expect(fillColorsUnchangedOutside(c, complete, c.indexOf('0.5 sc'), a + 6)).toEqual({ ok: true });
  });

  it('keys an unresolved colour by its space and components, not the operator text', () => {
    const keys = fillColorKeysAtPaintOps('/CS0 cs 0.5 scn (a) Tj /CS1 cs 0.5 scn (b) Tj');
    expect(keys[0].key).not.toBe(keys[1].key);
  });
});

describe('fillColorsUnchangedOutside (splice guard)', () => {
  const before = 'BT 0 0 0 0 k (a) Tj (b) Tj ET';

  it('accepts a splice that only changes the target run', () => {
    const a = before.indexOf('(a)');
    const after = before.replace('0 0 0 0 k (a) Tj', '0 0 0 1 k (a) Tj\n0 0 0 0 k\n');
    expect(fillColorsUnchangedOutside(before, after, before.indexOf('0 0 0 0 k'), a + 6)).toEqual({ ok: true });
  });

  it('rejects a splice that recolours a run outside the target (the old band-colour restore)', () => {
    const a = before.indexOf('(a)');
    const after = before.replace('0 0 0 0 k (a) Tj', '0 0 0 1 k (a) Tj\n0.6 0.6 0.6 rg\n');
    expect(fillColorsUnchangedOutside(before, after, before.indexOf('0 0 0 0 k'), a + 6)).toEqual({ ok: false, changed: 1 });
  });

  it('rejects a splice that adds or drops a paint operator', () => {
    expect(fillColorsUnchangedOutside(before, `${before} (c) Tj`, 0, 1).ok).toBe(false);
  });

  it('compares resolved colours, so the same colour written another way is not a change', () => {
    expect(fillColorsUnchangedOutside('1 g (a) Tj', '1 1 1 rg (a) Tj', 0, 0)).toEqual({ ok: true });
  });
});

describe('solid background under text', () => {
  it('finds the band fill colour under the text, and white with no fill', async () => {
    const { doc, font } = await pageWithFont();
    writePageContent(doc, 1, headerContent(font, 0.4));
    const buf = Buffer.from(await doc.save());
    const box = { x: 60, y: PAGE_H - 600, width: 26, height: 10, pageHeight: PAGE_H };

    const band = await findSolidBackgroundUnder(buf, box);
    expect(band?.fromFill).toBe(true);
    const rendered = await pdfjsRenderedFillRgb('0 0 0 0.4 k');
    expect(band!.rgb).toEqual(rendered);

    const off = await findSolidBackgroundUnder(buf, { ...box, y: PAGE_H - 300 });
    expect(off).toEqual({ rgb: [1, 1, 1], fromFill: false });
  });

  it('is unknown when the fill only partly covers the text, or the page uses transparency', async () => {
    const { doc, font } = await pageWithFont();
    writePageContent(doc, 1, headerContent(font).replace('40 590 420 30 re', '40 590 30 30 re'));
    const box = { x: 60, y: PAGE_H - 600, width: 26, height: 10, pageHeight: PAGE_H };
    expect(await findSolidBackgroundUnder(Buffer.from(await doc.save()), box)).toBeNull();


    // Constant alpha anywhere on the page: refuse outright.
    const { doc: doc2, font: font2 } = await pageWithFont();
    const res = doc2.getPage(0).node.Resources()!;
    res.set(PDFName.of('ExtGState'), doc2.context.obj({ GS0: { Type: 'ExtGState', ca: 0.5 } }));
    writePageContent(doc2, 1, `/GS0 gs\n${headerContent(font2)}`);
    expect(await findSolidBackgroundUnder(Buffer.from(await doc2.save()), box)).toBeNull();
  });

  it('renders 100% K as pdfjs does (not pure black)', async () => {
    const rgb = await pdfjsRenderedFillRgb('0 0 0 1 k');
    expect(rgb).not.toBeNull();
    expect(Math.max(...rgb!)).toBeGreaterThan(0);
  });
});
