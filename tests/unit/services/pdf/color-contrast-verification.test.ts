import { describe, it, expect, vi } from 'vitest';
import { PDFDocument, PDFName, StandardFonts, rgb } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { verifyContrastInRegion, verifyBackplateContrast, verifyContrastInRegionImpl, verifyBackplateContrastImpl } from '../../../../src/services/pdf/color-contrast-verification';
import { pdfAuditService } from '../../../../src/services/pdf/pdf-audit.service';

// Toggled true only inside the destroySafely tests below; false (the
// default) for every other test in this file, which must keep exercising
// the REAL pdfjs-dist getDocument/destroy exactly as before. A plain
// vi.spyOn on the pdfjs-dist namespace doesn't work here -- "Cannot
// redefine property: getDocument" (ESM module namespaces aren't
// configurable) -- so this mocks the module itself, delegating to the
// real implementation except for this one toggle.
let destroyShouldReject = false;
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pdfjs-dist/legacy/build/pdf.mjs')>();
  return {
    ...actual,
    getDocument: (...args: Parameters<typeof actual.getDocument>) => {
      const task = actual.getDocument(...args);
      if (!destroyShouldReject) return task;
      // A new plain object, not a mutation of `task` itself -- its
      // `promise` property is a real pdfjs-dist internal (assigned once in
      // its own constructor), not necessarily writable from outside, and
      // verifyContrastInRegion/verifyBackplateContrast only ever read
      // `.promise` off whatever getDocument returns, so this is a
      // complete substitute for their purposes.
      const wrappedPromise = task.promise.then((doc: PDFDocumentProxy) => {
        const realDestroy = doc.destroy.bind(doc);
        doc.destroy = () => {
          // Real cleanup still runs (nothing leaks in this test run) --
          // only the PROMISE this call's caller sees must reject, matching
          // how a genuine destroy() failure would surface.
          void realDestroy().catch(() => {});
          return Promise.reject(new Error('synthetic destroy() failure'));
        };
        return doc;
      });
      return { ...task, promise: wrappedPromise };
    },
  };
});

async function buildPdf(color: number): Promise<Buffer> {
  const src = await PDFDocument.create();
  const page = src.addPage([400, 600]);
  const font = await src.embedFont(StandardFonts.Helvetica);
  page.drawText('Low contrast text', { x: 100, y: 450, size: 14, font, color: rgb(color, color, color) });
  return Buffer.from(await src.save());
}

// Top-left-origin, unscaled PDF points — the same convention
// PdfContrastValidator.computeTextBoundingBox produces.
const BOUNDING_BOX = { x: 100, y: 150, width: 106, height: 14 };

/**
 * Pages with a dark 10 pt band just above grey text ("Low contrast text",
 * 14 pt Helvetica at 100,450), the text in render mode `tr` (0 fill, 2
 * fill and stroke in the same grey).
 */
async function staticFillPdf(pages: number, tr: 0 | 2): Promise<Buffer> {
  const src = await PDFDocument.create();
  const font = await src.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) src.addPage([400, 600]);
  const doc = await PDFDocument.load(await src.save());
  for (let i = 1; i <= pages; i++) {
    doc.getPage(i - 1).node.setFontDictionary(PDFName.of('F1'), font.ref); // refs survive save/load
    writePageContent(doc, i,
      '0.1 0.1 0.1 rg 95 460 200 10 re f\n' +
      `BT /F1 14 Tf ${tr} Tr 0.6 0.6 0.6 rg 0.6 0.6 0.6 RG 1 0 0 1 100 450 Tm (Low contrast text) Tj ET`);
  }
  return Buffer.from(await doc.save());
}

describe('verifyContrastInRegion', () => {
  it('reproduces the same measurement PdfContrastValidator itself would make', async () => {
    const buffer = await buildPdf(0.6); // deliberately low contrast
    const result = await verifyContrastInRegion(buffer, 1, BOUNDING_BOX, 4.5);

    expect(result).toBeTruthy();
    expect(result!.passes).toBe(false);
    expect(result!.background).toBe('#ffffff');
  });

  it('reports passes:true for genuinely high-contrast text', async () => {
    const buffer = await buildPdf(0); // true black
    const result = await verifyContrastInRegion(buffer, 1, BOUNDING_BOX, 4.5);

    expect(result).toBeTruthy();
    expect(result!.passes).toBe(true);
    expect(result!.ratio).toBeGreaterThanOrEqual(4.5);
  });

  it('returns null for an out-of-range page rather than throwing', async () => {
    const buffer = await buildPdf(0);
    const result = await verifyContrastInRegion(buffer, 99, BOUNDING_BOX, 4.5);
    expect(result).toBeNull();
  });

  it('respects the requiredRatio threshold passed in', async () => {
    const buffer = await buildPdf(0.6);
    // Same measured ratio, different thresholds — large-text (3:1) may pass
    // where normal-text (4.5:1) does not, for a genuinely borderline case.
    const strict = await verifyContrastInRegion(buffer, 1, BOUNDING_BOX, 4.5);
    const lenient = await verifyContrastInRegion(buffer, 1, BOUNDING_BOX, 1.0);
    expect(strict!.passes).toBe(false);
    expect(lenient!.passes).toBe(true);
    expect(strict!.ratio).toBe(lenient!.ratio); // same measurement, different bar
  });

  it('given an accurate background hint, correctly verifies true-black text with a table-style fill just above it', async () => {
    // Isolates the tie-break algorithm itself: reproduces the exact
    // failing magnitude seen live (ratio ~1.2:1, comfortably failing
    // 4.5:1) from a dark fill positioned where a table cell's shading or
    // border commonly sits, directly above (and, in this geometry,
    // slightly overlapping) a row of cell text — then shows that GIVEN an
    // accurate hint for what the true background actually is, the
    // algorithm correctly prefers it over the flatter-but-wrong fill.
    //
    // The hint used here ('#ffffff') is deliberately accurate — this test
    // is NOT a claim that pdf-contrast-writer.service.ts's real hint
    // (`cd.background`, the issue's own originally-detected background)
    // would be this accurate for this exact fixture. See the next test:
    // for a *static* fill like this one, detection uses the same narrow
    // strip and gets fooled identically, so the real hint would actually
    // be the fill's own color, not the true white. This test exists to
    // prove the tie-break logic itself works correctly when it does have
    // a trustworthy hint (the case the real production bug matches: see
    // the third test below).
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    page.drawRectangle({ x: 95, y: 460, width: 200, height: 10, color: rgb(0.1, 0.1, 0.1) });
    page.drawText('Low contrast text', { x: 100, y: 450, size: 14, color: rgb(0, 0, 0) }); // true black
    const buffer = Buffer.from(await src.save());

    const result = await verifyContrastInRegion(buffer, 1, BOUNDING_BOX, 4.5, '#ffffff');

    expect(result).toBeTruthy();
    expect(result!.uncertain).toBe(false);
    expect(result!.passes).toBe(true);
    expect(result!.ratio).toBeGreaterThan(15); // true black on true white, not contaminated by the fill above
  });

  it('given an accurate hint reaching beyond tier 1, escapes a band wide/tall enough to swallow tiers 0 AND 1', async () => {
    // Re-running the earlier (tier-0/1-only) fix against a real document
    // showed the actual failures didn't go away: ~40-50 apply-to-pdf
    // color-contrast fixes still failed per round, at the same ~1.1-1.9:1
    // magnitude as before that fix shipped. This band is sized to cover
    // the text's own row (contaminating the "right of run" candidates at
    // every tier -- a wide element is never escaped by moving sideways)
    // and the space above it through tier 1, leaving tier 2 clear -- the
    // class of contamination the wider search exists to reach past.
    //
    // The hint here ('#ffffff') is, like the first test in this file,
    // deliberately accurate -- proving the algorithm correctly uses tier 2+
    // when it has a trustworthy hint to check candidates against. See the
    // KNOWN LIMITATION test directly below for why this fixture's *real*
    // hint (from actually running detection against it) is not, in fact,
    // trustworthy -- the honest, load-bearing finding of this round.
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    page.drawRectangle({ x: 90, y: 450, width: 310, height: 35, color: rgb(0.1, 0.1, 0.1) });
    page.drawText('Low contrast text', { x: 100, y: 450, size: 14, color: rgb(0, 0, 0) }); // true black
    const buffer = Buffer.from(await src.save());

    const result = await verifyContrastInRegion(buffer, 1, BOUNDING_BOX, 4.5, '#ffffff');

    expect(result).toBeTruthy();
    expect(result!.uncertain).toBe(false);
    expect(result!.passes).toBe(true);
    expect(result!.ratio).toBeGreaterThan(15); // found true white at tier 2+, not the band
  });

  it('KNOWN LIMITATION: the same wide band also fools detection, so its real hint cannot rescue it either -- widening the search alone does not fix this class of failure', async () => {
    // The load-bearing finding from this round: a band wide/tall enough
    // to swallow tiers 0-1 is, for the same reason as the narrower static
    // fill documented above, ALSO wide enough to swallow detection's own
    // tier-0-only strip -- confirmed here by running the real pipeline and
    // getting contrastData.background === the band's own color, not white.
    // Widening fix-time's search doesn't help when the hint it's handed is
    // itself already wrong: the hint-based tie-break correctly prefers
    // whichever flat candidate matches the (wrong) hint, which is the band
    // itself, at any tier.
    //
    // This matters beyond just this fixture: it means the "recurring wide
    // page-template element" hypothesis -- offered as the likely
    // explanation for the live document's continued failures after the
    // narrower hint fix shipped -- does NOT actually predict those
    // failures resolving here either, once checked rigorously (both this
    // fixture and the earlier static-fill one collapse into the same
    // detection-is-equally-fooled limitation the moment a *static* element
    // is involved). The real mechanism behind those live failures remains
    // unconfirmed; this widened search is left in as a genuine, tested
    // improvement for cases where the hint IS trustworthy and reaches
    // beyond tier 1 (see the test above), not as a claimed fix for the
    // specific live document.
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    page.drawRectangle({ x: 90, y: 450, width: 310, height: 35, color: rgb(0.1, 0.1, 0.1) });
    page.drawText('Low contrast text', { x: 100, y: 450, size: 14, color: rgb(0.6, 0.6, 0.6) });
    const buffer = Buffer.from(await src.save());

    const report = await pdfAuditService.runAuditFromBuffer(buffer, 'known-limitation-wide-band', 'test.pdf', 'custom', ['contrast']);
    const issue = report.issues.find(i => i.code === 'COLOR-CONTRAST')!;
    expect(issue.contrastData!.background).not.toBe('#ffffff'); // detection itself was fooled by the band

    const result = await verifyContrastInRegion(buffer, 1, issue.boundingBox!, 4.5, issue.contrastData!.background);

    expect(result).toBeTruthy();
    expect(result!.passes).toBe(false); // the fix (if attempted) would still fail here -- a known, accepted gap
  });

  it('without a background hint, a same-band flat-but-wrong surface (the fill itself) can still win', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    page.drawRectangle({ x: 95, y: 460, width: 200, height: 10, color: rgb(0.1, 0.1, 0.1) });
    page.drawText('Low contrast text', { x: 100, y: 450, size: 14, color: rgb(0, 0, 0) });
    const buffer = Buffer.from(await src.save());

    const result = await verifyContrastInRegion(buffer, 1, BOUNDING_BOX, 4.5); // no hint

    expect(result).toBeTruthy();
    expect(result!.uncertain).toBe(false); // the fill itself is flat, so this isn't flagged uncertain
    expect(result!.passes).toBe(false); // but it's the wrong surface, so the ratio is wrong too
  });

  it('regression: extraExcludeRects fixes the exact contamination the previous test shows happens without it -- an earlier color-contrast-fix\'s own backplate on this page must not contaminate a later issue\'s verification (confirmed live: 6 real failures on one document, all "did not verify even after escalating to #000000" with suspiciously low measured ratios)', async () => {
    // Identical fixture to the test immediately above -- a dark rect
    // directly over the text, standing in for an EARLIER color-contrast-
    // fix's own successful backplate on this same page/batch.
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    page.drawRectangle({ x: 95, y: 460, width: 200, height: 10, color: rgb(0.1, 0.1, 0.1) });
    page.drawText('Low contrast text', { x: 100, y: 450, size: 14, color: rgb(0, 0, 0) });
    const buffer = Buffer.from(await src.save());

    // Without exclusion: contaminated by the rect, same wrong result as above.
    const contaminated = await verifyContrastInRegion(buffer, 1, BOUNDING_BOX, 4.5);
    expect(contaminated!.passes).toBe(false);

    // The rect's own top-left-origin PDF-point footprint (page is 600pt
    // tall; pdf-lib's drawRectangle y=460 is the BOTTOM-LEFT-origin bottom
    // edge, so the top-left-origin top edge is 600 - (460 + 10) = 130).
    const backplateRect = { x: 95, y: 600 - (460 + 10), width: 200, height: 10 };
    const excluded = await verifyContrastInRegion(buffer, 1, BOUNDING_BOX, 4.5, undefined, [backplateRect]);

    expect(excluded).toBeTruthy();
    expect(excluded!.uncertain).toBe(false);
    expect(excluded!.passes).toBe(true);
    expect(excluded!.ratio).toBeGreaterThan(15); // true black on the real white page background, not the rect
  });

  it('KNOWN LIMITATION: a static fill that also fools detection defeats the hint too, since the hint comes from that same fooled detection', async () => {
    // Found via an independent `codex exec review` pass on this PR: the
    // hint is only as good as `cd.background`, which for a *static* page
    // element (unlike text, which fixes recolor over the course of a
    // batch) is measured by the SAME unchanged narrow strip at detection
    // time as at fix time. If a fill/rule sits where that strip samples,
    // detection reads the fill's color too -- confirmed here by running
    // the real detection pipeline against this exact fixture and getting
    // back contrastData.background === the fill's own color, not white.
    // Passing that (equally-wrong) hint to verification just reinforces
    // the same wrong surface instead of correcting it.
    //
    // This is deliberately left unresolved by this PR rather than
    // papered over: fixing it would need distinguishing "a small isolated
    // fill" from "the actual page background" using more than a few fixed
    // sample points (e.g. the fill's spatial extent), which is a real
    // detection-side feature, not a verification-side patch, and this PR
    // is deliberately scoped to verification only (see file header).
    //
    // It does NOT appear to be the mechanism behind the real production
    // failures this PR was written to fix, though: every one of those
    // logged `computeCompliantColor` choosing BLACK, which only happens
    // when the analysis-time background reads as light -- a static dark
    // fill fooling detection here would instead have made it choose
    // WHITE. The real mechanism is more likely dynamic (an adjacent
    // line's fix, applied earlier in the same batch, darkening what a
    // later issue's fix-time verification sees relative to what analysis
    // saw before that batch started) -- text contamination is inherently
    // sparse/high-variance rather than flat, so it's already handled by
    // variance-based candidate selection without needing the hint to be
    // perfectly accurate.
    //
    // Text drawn in fill mode on a solid page is now also measured by page
    // colours (contrast-stream-measure.ts), which this fill cannot fool (see
    // the next test). The text here is drawn fill-and-stroke (Tr 2), which
    // page colours do not measure, so this still exercises the pixel path.
    const buffer = await staticFillPdf(1, 2);

    const report = await pdfAuditService.runAuditFromBuffer(buffer, 'known-limitation-static-fill', 'test.pdf', 'custom', ['contrast']);
    const issue = report.issues.find(i => i.code === 'COLOR-CONTRAST')!;
    expect(issue.contrastData!.background).not.toBe('#ffffff'); // detection itself was fooled by the fill

    const result = await verifyContrastInRegion(buffer, 1, issue.boundingBox!, 4.5, issue.contrastData!.background);

    expect(result).toBeTruthy();
    expect(result!.passes).toBe(false); // the fix (if attempted) would still fail here -- a known, accepted gap
  });

  it('is not fooled by the static fill when the text is measured by page colours', async () => {
    const report = await pdfAuditService.runAuditFromBuffer(await staticFillPdf(1, 0), 'static-fill-page-colours', 'test.pdf', 'custom', ['contrast']);
    const issue = report.issues.find(i => i.code === 'COLOR-CONTRAST')!;
    expect(issue.contrastData!.background).toBe('#ffffff');
    expect(issue.contrastData!.foreground).toBe('#999999');
    expect(issue.contrastData!.measuredBy).toBe('page-colours');
  });
});

describe('verifyBackplateContrast', () => {
  // Codex P1 finding on PR #575, confirmed live on T2.pdf:
  // verifyContrastInRegion (used before this function existed) reported a
  // BLACK backplate behind original LIGHT text (#f0f0f0) as "verified" by
  // reading the backplate's own fill as "foreground" against some unrelated
  // nearby patch as "background" -- never actually measuring whether the
  // original text is visible against the new backplate at all. Root cause:
  // expectedBackgroundHex there is the OLD background, which no longer
  // exists anywhere in the region once the backplate covers it.
  // verifyBackplateContrast fixes this by using the KNOWN (just-written)
  // backplate color directly instead of re-searching for one.

  it('correctly measures light text against a dark backplate (the exact scenario that was broken)', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    // A dark backplate rectangle, THEN light text drawn on top of it --
    // painting order matches spliceBackplate's real insertion point (before
    // the enclosing text object).
    page.drawRectangle({ x: 95, y: 440, width: 200, height: 25, color: rgb(0, 0, 0) });
    page.drawText('Light text on dark plate', { x: 100, y: 450, size: 14, color: rgb(0.94, 0.94, 0.94) }); // #f0f0f0-ish
    const buffer = Buffer.from(await src.save());

    const result = await verifyBackplateContrast(buffer, 1, BOUNDING_BOX, 4.5, '#000000');

    expect(result).toBeTruthy();
    // Must report the LIGHT TEXT as foreground and the BLACK PLATE as
    // background -- not the reverse (the bug: plate misread as "ink").
    expect(result!.background).toBe('#000000');
    const fgRgb = parseInt(result!.foreground.slice(1), 16);
    expect(fgRgb).toBeGreaterThan(0x808080); // genuinely light, not the plate's own black
    expect(result!.passes).toBe(true);
    expect(result!.ratio).toBeGreaterThan(10); // near-white on true black -- large, correct margin
  });

  it('correctly measures dark text against a light backplate', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    page.drawRectangle({ x: 95, y: 440, width: 200, height: 25, color: rgb(1, 1, 1) });
    page.drawText('Dark text on light plate', { x: 100, y: 450, size: 14, color: rgb(0.44, 0.44, 0.46) }); // ~#707176
    const buffer = Buffer.from(await src.save());

    const result = await verifyBackplateContrast(buffer, 1, BOUNDING_BOX, 4.5, '#ffffff');

    expect(result).toBeTruthy();
    expect(result!.background).toBe('#ffffff');
    const fgRgb = parseInt(result!.foreground.slice(1), 16);
    expect(fgRgb).toBeLessThan(0x808080); // genuinely dark, not the plate's own white
    expect(result!.passes).toBe(true);
  });

  it('never reports uncertain -- the backplate background is known exactly, not sampled', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    page.drawRectangle({ x: 95, y: 440, width: 200, height: 25, color: rgb(0, 0, 0) });
    page.drawText('Text', { x: 100, y: 450, size: 14, color: rgb(0.94, 0.94, 0.94) });
    const buffer = Buffer.from(await src.save());

    const result = await verifyBackplateContrast(buffer, 1, BOUNDING_BOX, 4.5, '#000000');

    expect(result).toBeTruthy();
    expect(result!.uncertain).toBe(false);
    expect(result!.variance).toBe(0);
  });

  it('returns null for an out-of-range page rather than throwing', async () => {
    const src = await PDFDocument.create();
    src.addPage([400, 600]);
    const buffer = Buffer.from(await src.save());

    const result = await verifyBackplateContrast(buffer, 99, BOUNDING_BOX, 4.5, '#000000');
    expect(result).toBeNull();
  });
});

describe('PdfContrastValidator cross-page recurrence detection', () => {
  it('resolves the KNOWN LIMITATION static-fill scenario once it recurs across enough pages, but not before', async () => {
    // Same fixture as the "static fill" KNOWN LIMITATION test above (a
    // small solid band directly above low-contrast text) -- repeated
    // across multiple pages, simulating the real running-head/section-
    // divider case this detection is meant to catch. Pages 1-3 establish
    // recurrence (SUSPECT_PAGE_THRESHOLD=3) and are expected to STILL show
    // the wrong background -- same, accepted, single-occurrence limitation
    // as before.
    //
    // Empirically confirmed (this exact fixture, band directly touching the
    // text's own bounding box) also corrupts the FOREGROUND sample the same
    // way -- sampleDark's "darkest 5% of the text bbox" picks up the band's
    // own (darker) pixels where it overlaps, same pre-existing property the
    // original single-page KNOWN LIMITATION test has too (it just never
    // asserts on foreground/ratio, only background). So on pages 1-3 both
    // fg and bg read as the band's own color (#1a1a1a), ratio 1:1 -- still
    // correctly flagged as failing.
    //
    // From page 4 on, the band's signature has recurred on 3 distinct prior
    // pages and gets excluded, resolving BACKGROUND to the true white --
    // but foreground is untouched by this fix (sampleDark's own overlap
    // quirk is unrelated code) and stays at the band's near-black color.
    // Near-black text on a now-correctly-white background comfortably
    // PASSES contrast (~18:1), so page 4 correctly reports NO contrast
    // issue at all for this text -- a different, but equally valid, way to
    // observe the fix taking effect (detection now computes a materially
    // different, correct outcome for page 4 vs. pages 1-3).
    //
    // Drawn fill-and-stroke (Tr 2), so page colours do not measure it and
    // this exercises the pixel sampler's recurrence check, as before.
    const buffer = await staticFillPdf(4, 2);

    const report = await pdfAuditService.runAuditFromBuffer(buffer, 'recurrence-multipage', 'test.pdf', 'custom', ['contrast']);
    const issuesByPage = new Map<number, typeof report.issues[number]>();
    for (const issue of report.issues) {
      if (issue.code === 'COLOR-CONTRAST' && issue.pageNumber) issuesByPage.set(issue.pageNumber, issue);
    }

    // Pages 1-3: recurrence not yet established -- same pre-existing
    // limitation as the single-page KNOWN LIMITATION test.
    for (let pageNum = 1; pageNum <= 3; pageNum++) {
      const issue = issuesByPage.get(pageNum);
      expect(issue).toBeTruthy();
      expect(issue!.contrastData!.background).not.toBe('#ffffff');
    }
    // Page 4: the band has now recurred on 3 distinct prior pages --
    // excluded, correctly resolving to no issue at all (see comment above).
    expect(issuesByPage.has(4)).toBe(false);
  });
});

// 2026-12-02: a throw from pdfjsDoc.destroy() inside a `finally` block
// supersedes whatever the try/catch above it was about to return -- a
// genuine success, OR the catch's own `return null` -- turning a
// cleanup-only failure into this whole function silently REJECTING
// instead of resolving. Found during the T3 run2 "Invalid page request"
// investigation: every getPage call in this file already has its own
// try/catch, so a reject reaching the page-grouped Promise.all in
// ai-analysis.service.ts has to be coming from somewhere a try/catch
// doesn't cover -- a finally block's own throw is exactly that shape.
// Call the *Impl functions directly, NOT the public verifyContrastInRegion/
// verifyBackplateContrast -- those now dispatch to a real worker_threads
// Worker (render-worker-pool.service.ts, item 4 of the 2026-12-02 build
// sequence), which loads its own unmocked pdfjs-dist in a separate V8
// isolate; this file's vi.mock('pdfjs-dist/legacy/build/pdf.mjs', ...)
// above only ever affects THIS test process's own module registry, so it
// can no longer reach a call that actually runs inside the worker. The
// *Impl functions are the real logic the worker itself calls, in-process,
// so they're the right target for testing destroySafely's behavior itself.
describe('destroy() cannot override this module\'s own result (destroySafely)', () => {
  it('verifyContrastInRegionImpl still resolves with its real (successful) result when destroy() rejects', async () => {
    destroyShouldReject = true;
    try {
      const src = await PDFDocument.create();
      const page = src.addPage([400, 600]);
      const font = await src.embedFont(StandardFonts.Helvetica);
      page.drawText('Low contrast text', { x: 100, y: 450, size: 14, font, color: rgb(0, 0, 0) }); // true black
      const buffer = Buffer.from(await src.save());

      const result = await verifyContrastInRegionImpl(buffer, 1, { x: 100, y: 150, width: 106, height: 14 }, 4.5);

      expect(result).toBeTruthy();
      expect(result!.passes).toBe(true);
    } finally {
      destroyShouldReject = false;
    }
  });

  it('verifyContrastInRegionImpl still resolves null (not a rejection) when the body ALSO fails and destroy() rejects', async () => {
    destroyShouldReject = true;
    try {
      const src = await PDFDocument.create();
      src.addPage([400, 600]);
      const buffer = Buffer.from(await src.save());

      // Page 99 doesn't exist -- pdfjsDoc.getPage(99) throws inside the try,
      // the catch returns null, and destroy() STILL runs (and rejects) in
      // the finally right after -- exactly the combination that would
      // previously replace `null` with an unhandled rejection.
      const result = await verifyContrastInRegionImpl(buffer, 99, { x: 100, y: 150, width: 106, height: 14 }, 4.5);

      expect(result).toBeNull();
    } finally {
      destroyShouldReject = false;
    }
  });

  it('verifyBackplateContrastImpl still resolves with its real result when destroy() rejects', async () => {
    destroyShouldReject = true;
    try {
      const src = await PDFDocument.create();
      const page = src.addPage([400, 600]);
      const font = await src.embedFont(StandardFonts.Helvetica);
      page.drawText('Text', { x: 100, y: 450, size: 14, font, color: rgb(1, 1, 1) }); // white on known-black backplate
      const buffer = Buffer.from(await src.save());

      const result = await verifyBackplateContrastImpl(buffer, 1, { x: 100, y: 150, width: 106, height: 14 }, 4.5, '#000000');

      expect(result).toBeTruthy();
      expect(result!.passes).toBe(true);
    } finally {
      destroyShouldReject = false;
    }
  });
});
