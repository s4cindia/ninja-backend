/**
 * PDF Contrast Validator
 *
 * Validates color contrast in PDFs for WCAG compliance.
 * Renders each page to canvas using pdfjs-dist + @napi-rs/canvas, then
 * samples foreground/background pixel colors from text bounding boxes to
 * calculate WCAG contrast ratios.
 *
 * WCAG 1.4.3 (Contrast Minimum) - Level AA: 4.5:1 normal text, 3:1 large text
 */

import { createCanvas } from '@napi-rs/canvas';
import { SOFT_MASK_LOAD_OPTIONS } from '../pdfjs-soft-mask-support';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument } from 'pdf-lib';
import { logger } from '../../../lib/logger';
import { AuditIssue } from '../../audit/base-audit.service';
import { PdfParseResult } from '../pdf-comprehensive-parser.service';
import { pdfConfig } from '../../../config/pdf.config';
import { prepareClipExclusionCheck } from '../contrast-content-stream';
import { measureItemsByStream, type StreamContrast, type StreamItemBox } from '../contrast-stream-measure';
import { decodePageContent } from '../pdf-content-stream-io';
import { findMarkedBackplateBoxes, type PlateBox } from '../contrast-backplate-marker';
import { colorContrastRenderWorkerPool } from '../render-worker-pool.service';

// Same options loadWithPdfjs (pdf-parser.service.ts) uses to build the
// SHARED pdfjsDoc this validator used to render pages from directly --
// renderPageForContrastFromBuffer below builds its OWN fresh pdfjs
// document per page instead (from a single-page-extracted buffer, not
// the whole file), and must match these exactly or page rendering could
// subtly differ (font substitution, eval support) between the two,
// which would show up as a real contrast-measurement regression.
// SOFT_MASK_LOAD_OPTIONS: soft-masked artwork is drawn masked, as in a
// viewer, not as its whole rectangle over the text beside it.
const PDFJS_LOAD_OPTIONS = { useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true, ...SOFT_MASK_LOAD_OPTIONS };

/**
 * RGB color representation
 */
export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

/**
 * Render + text-extraction output for one page, produced by the parallel
 * Stage A render pool (renderPageForContrast) and consumed by the
 * sequential Stage B scoring pass (scorePageContrast). Deliberately
 * contains no cross-page state -- safe to produce out of page order and in
 * parallel with any other page's render result.
 */
interface ContrastPageRenderResult {
  page: PdfParseResult['pages'][0];
  data: Uint8ClampedArray;
  cw: number;
  ch: number;
  textItems: Awaited<ReturnType<pdfjsLib.PDFPageProxy['getTextContent']>>['items'];
  styles: Record<string, { fontFamily?: string }> | undefined;
  artifactTextItemIndices: Set<number>;
  allItemBoxes: Array<{ x: number; y: number; w: number; h: number } | null>;
  viewportTransform: number[];
  /**
   * Raw content-stream text for this page (via decodePageContent), used
   * only for the clip-exclusion check in scorePageContrast -- null when the
   * page's content couldn't be decoded, or trivially unavailable. Decoding
   * failure here must never fail the page's own render/scoring; see its
   * call site in renderPageForContrast.
   */
  contentStream: string | null;
  /**
   * Per text item (in the order of textItems' str items), its lowest
   * contrast by page colours (contrast-stream-measure.ts), or null where
   * that can't be measured. Absent when the page's content or operator list
   * couldn't be read, or the page is rotated.
   */
  streamContrast?: Array<StreamContrast | null>;
}

/**
 * Canvas-pixel rectangles (inclusive x0/y0, exclusive x1/y1) whose pixels
 * the pixel sampler leaves out: the contrast writer's own backplates drawn
 * behind other runs. Pixels carry no marker, so a plate is masked by its
 * rectangle, read from the content stream (contrast-backplate-marker.ts).
 */
export type PixelMask = ReadonlyArray<{ x0: number; y0: number; x1: number; y1: number }>;

function isMasked(mask: PixelMask | undefined, px: number, py: number): boolean {
  if (!mask) return false;
  for (const r of mask) if (px >= r.x0 && px < r.x1 && py >= r.y0 && py < r.y1) return true;
  return false;
}

/**
 * The marked backplates a text item's pixel sampling must leave out: every
 * plate except one covering the item's own glyph interior (its x-height
 * band across its full width), which is the item's own backplate and so
 * its real background. `plates` are page-space boxes; `viewportTransform`
 * maps page space to canvas pixels. Each plate is masked out to whole
 * pixels, its anti-aliased edge included.
 */
export function backplateMaskFor(
  plates: ReadonlyArray<PlateBox>,
  itemBox: { x: number; y: number; w: number; h: number },
  viewportTransform: number[],
): PixelMask | undefined {
  if (plates.length === 0) return undefined;
  const [a, b, c, d, e, f] = viewportTransform;
  const core = { x0: itemBox.x, y0: itemBox.y + 0.45 * itemBox.h, x1: itemBox.x + itemBox.w, y1: itemBox.y + 0.85 * itemBox.h };
  const out: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  for (const [px0, py0, px1, py1] of plates) {
    const pts = [[px0, py0], [px1, py0], [px0, py1], [px1, py1]].map(([x, y]) => [a * x + c * y + e, b * x + d * y + f]);
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const box = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
    const own = box.x0 <= core.x0 + 1 && box.y0 <= core.y0 + 1 && box.x1 >= core.x1 - 1 && box.y1 >= core.y1 - 1;
    if (!own) out.push({ x0: Math.floor(box.x0), y0: Math.floor(box.y0), x1: Math.ceil(box.x1), y1: Math.ceil(box.y1) });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Below this ratio by page colours, text and background are the same colour
 * (allowing for rounding): treated as no detectable ink, not a ratio.
 */
export const SAME_COLOUR_RATIO = 1.05;

/** One text item as scorePageContrast measured it. */
interface MeasuredItem {
  str: string;
  pdfX: number;
  pdfY: number;
  fontSize: number;
  width: number | undefined;
  transform: number[];
  box: { x: number; y: number; w: number; h: number };
  threshold: number;
  isLarge: boolean;
  /** Null when it passes, or nothing could be measured. */
  failure:
    | { ratio: number; foreground: string; background: string; measuredBy: 'pixels' | 'page-colours' }
    | { noInk: string }
    | null;
}


// Render scale — 1.5x gives good resolution without excessive memory
const RENDER_SCALE = 1.5;
// Max issues emitted per page (spatial deduplication also applied)
const MAX_ISSUES_PER_PAGE = 20;
// An item's box is a spatial duplicate of an already-recorded one only when
// their Y-bands overlap by more than this fraction of the shorter box's own
// height. True fragments of one visual line (the case this dedup exists
// for -- a pdf generator splitting one line into several pdfjs text items,
// e.g. per-word color/kerning) share nearly the same baseline and font
// size, so their Y-bands coincide almost completely. Two genuinely distinct,
// vertically-adjacent lines merely touch or abut (their boxes' Y-ranges
// meet at a boundary, if they overlap at all) -- comfortably under this
// threshold, so this correctly treats them as separate.
const DEDUP_Y_OVERLAP_RATIO = 0.5;
// Fraction of the text bounding box's pixels averaged to estimate ink color.
// The box spans the full font-size height (ascender to baseline), but actual
// glyph-ink coverage within it is typically far below that — measured at ~6%
// for regular-weight 14pt text. A wide percentile like the previous 0.3
// dilutes the average with background/anti-aliased pixels: true black 14pt
// text sampled as ~#a3a3a3 (2.5:1) instead of near-black (~21:1), a false
// positive severe enough to misflag ordinary body text as failing contrast.
// 0.05 stays consistently close to the true ink color across regular/bold
// and 9-28pt text tested, without introducing false negatives — genuinely
// low-contrast text (e.g. true #999999) still measures as failing either way.
const DARK_SAMPLE_PERCENTILE = 0.05;

// Guard for sampleDark's adaptive path (below): a region needs at least one
// pixel this much darker than its known background before it's worth
// switching to the narrower percentile at all -- skips it entirely for a
// genuinely flat/textless region, where even the darkest pixel found is
// just background noise, not real ink.
const MIN_INK_CONTRAST_LUM = 0.15;

// Sample size for sampleDark's adaptive path, once MIN_INK_CONTRAST_LUM's
// guard confirms real ink is present. Far narrower than
// DARK_SAMPLE_PERCENTILE: that 5% assumes ink coverage near the ~6%
// body-text baseline it was tuned against, but a single glyph rendered this
// small (an isolated dot-leader period) is *mostly* anti-aliased edge, not
// solid interior -- even the darkest ~2% of its own box, one gap-detection
// pass tried, still averages in a wide ring of that edge and lands nowhere
// near the true ink color. Measured empirically against a real dot-leader
// run rendered pure black: the true center pixel is genuinely (0,0,0), but
// widening the sample even to the darkest 2% (still narrower than 5%)
// pulls the average back down to only ~3.1:1; narrowing further to 0.5%
// reaches 5.3:1, comfortably clearing 4.5:1. Only ever used when it's
// smaller than DARK_SAMPLE_PERCENTILE would give, so normal-density text
// (already correctly handled there) is unaffected.
const ADAPTIVE_DARK_SAMPLE_PERCENTILE = 0.005;

// Max per-channel min/max spread (0-255) for isRegionUniform to call a text
// bbox "no ink present at all" rather than "genuinely rendered, however
// faint." A real glyph, even heavily anti-aliased, differs from its
// surrounding background by far more than this somewhere in its box; a
// region where nothing was drawn on top of a flat fill has zero variance.
// Small but nonzero to tolerate negligible rendering/compression noise.
const ZERO_INK_COLOR_TOLERANCE = 4;

// sampleDark's light-text branch (below) reuses this same percentile,
// mirrored to sample the LIGHTEST pixels instead of darkest -- the "~6% ink
// coverage" reasoning DARK_SAMPLE_PERCENTILE was tuned against applies
// equally to light ink on a dark surface, just inverted. No adaptive/narrow
// variant for sparse light ink (the dot-leader-style problem
// ADAPTIVE_DARK_SAMPLE_PERCENTILE solves) is implemented here -- no evidence
// of that specific combination (sparse light text on a dark background) has
// been found yet; add one if it turns up, rather than solving it now on
// spec.

// Euclidean RGB distance (0-255 per channel) below which sampleDark's dark
// candidate is treated as "the same surface as the sampled background,"
// gating its light-text branch on (see that method's doc comment for why a
// luminance-only proximity check doesn't work here). Calibrated against two
// real data points: a genuine same-surface pair (a light box color sampled
// as both fg and bg, distance ~0-20 including anti-aliasing noise between
// the two samples) vs. a documented, accepted, unrelated case that must NOT
// trigger this (true black text near an unrelated dark artifact/fill,
// distance ~43 -- see color-contrast-verification.test.ts's "KNOWN
// LIMITATION" fixtures). 30 sits with margin on both sides of that gap.
const SAME_SURFACE_COLOR_DISTANCE = 30;

// sampleDark's light-text branch, second guard: luminance tolerance (WCAG
// relative luminance, 0-1 scale) for counting a pixel as "explained by"
// (i.e. close enough to be considered the same rendered color as) one of
// the two candidate colors.
const EXPLAINED_LUM_TOLERANCE = 0.05;

// sampleDark's light-text branch, guard 2's strict-purity path (Path A):
// minimum fraction of a box's pixels that must be explained by just the
// dark+light candidate colors on their own, no row-mixing evidence needed.
// First calibrated (wrongly, as it turned out) against a single synthetic
// data point as an assumed upper bound for the documented "KNOWN
// LIMITATION" case; re-measured against a full live document afterward and
// found real same-surface cases span a much WIDER range (0.66-1.0) that
// directly overlaps the KNOWN LIMITATION fixture's own ~0.79 -- so this
// threshold alone only catches the highest-purity end of real cases (was
// leaving the majority permanently stuck). Left in as-is for that clean
// high-purity subset; MIXED_ROW_FRACTION_THRESHOLD below is the real fix
// for the rest. See sampleDark's own doc comment for the full picture.
const EXPLAINED_FRACTION_THRESHOLD = 0.9;

// Guard 2's row-mixing path (Path B), floor half: a coarse sanity bar
// requiring SOME meaningful two-color purity (well under the real same-
// surface minimum of 0.66) before row-mixing evidence is trusted at all --
// guards against a mostly-noise box passing on a few coincidentally-
// overlapping pixels alone.
const EXPLAINED_FRACTION_FLOOR = 0.6;

// Guard 2's row-mixing path (Path B), the real discriminator half: minimum
// fraction of "light-explained" rows that must ALSO contain a "dark-
// explained" pixel in the SAME row. Real same-surface cases (ink
// interleaved with the box color within every row it touches) measured
// 0.64-1.0 on a live document; the documented "KNOWN LIMITATION" fixture
// (an unrelated dark artifact's own rows vs. separate, non-overlapping
// exposed-background rows elsewhere in the box) measured exactly 0 -- a
// clean, wide gap this sits comfortably inside of on both sides.
const MIXED_ROW_FRACTION_THRESHOLD = 0.5;

// Guard 2's row-mixing path, minimum sample size: mixedRowFraction (above)
// is a fraction over however many rows were classified "light-explained" --
// with very few of them (sparse noise, a stray anti-aliased pixel or two),
// a single coincidental overlap drives the fraction straight to 1.0 on
// essentially no real evidence. Requiring a real multi-row spread first
// matches genuine callout-box text, which spans several pixel rows even at
// small font sizes (e.g. an 8pt glyph at this file's RENDER_SCALE is
// already ~12px tall).
const MIN_LIGHT_ROWS_FOR_MIXING = 5;

// Minimum WCAG relative luminance (0-1) for sampleDark's light candidate to
// be trusted as real light ink, rather than an artifact-covers-the-whole-
// bbox case where the "light" side is actually the real (moderately dark)
// text color -- see that guard's own comment for the failure it prevents.
// Real inverted-box light ink measured at or near pure white (down to
// ~0.92 for an off-white variant); the failure case measured ~0.32.
const LIGHT_CANDIDATE_MIN_LUM = 0.5;

// Second guard for sampleDark's adaptive path: the narrow percentile's
// darkest-N pixels must span at least this fraction of the box's width
// before they're trusted as real ink, rather than a single localized dark
// blob (a stray mark, a bleed from adjacent content, a compression
// artifact) that happens to be darker than genuinely low-contrast text and
// so sorts ahead of it. Real sparse ink (dot-leader periods, scattered
// punctuation) is distributed across the whole run; an artifact's darkest
// pixels are confined to its own small footprint. 0.5 is comfortably below
// what a dot-leader spans (its darkest slice includes pixels from many
// periods across the line) while still rejecting a compact blob.
const MIN_INK_SPREAD_FRACTION = 0.5;

// Used only by sampleBackgroundRobust (fix-verification path, not detection
// above). Above this luminance-variance value, no candidate patch looked
// confidently "flat" (background-like) — e.g. a 50/50 straddle of black
// (lum 0) and white (lum 1) pixels has variance 0.25; real background
// patches, even mildly textured ones, measured well under this in testing.
// Lets color-contrast-verification.ts distinguish "genuinely failed to
// verify" from "couldn't confidently measure the background here at all."
export const FLAT_VARIANCE_THRESHOLD = 0.02;

// A second, higher bar on the same luminance-variance measurement — lets
// pdf-contrast-writer.service.ts's backplate fallback distinguish "mildly
// non-flat" (a subtle gradient, JPEG noise, a nearby element's edge bleeding
// into the sample — safe to auto-cover with a solid rectangle) from "wildly
// non-flat" (a real photo or illustration, where stamping an opaque box
// behind the text is a visible, potentially jarring change that should stay
// a human decision, not an auto-applied one). Tuned against a real 214-issue
// document sample (X2): every genuinely-uncertain case measured
// 0.095-0.144, all confirmed by visual crop inspection to be plain-color
// table cells contaminated by an adjacent border rule, not photos — none
// anywhere near the 0.25 a 50/50 black/white straddle produces (that
// constant's own doc comment). The original 0.08 (4x FLAT_VARIANCE_THRESHOLD)
// excluded every one of them, so this whole tier measured 0 real-world wins.
// 0.15 covers that full measured range with headroom while staying well
// under the photo-level-chaos reference point.
export const BUSY_VARIANCE_THRESHOLD = 0.15;

// sampleBackgroundRobust searches this many "tiers" of increasing distance
// before giving up. Tier 0 is the original tight candidates (~5-10px);
// each further tier steps out roughly one more text-line-height, up to a
// hard cap of 3 line-heights (tier 3) -- a few dozen px at typical body
// text sizes. Bounded deliberately: search far enough to escape a
// recurring page-template element (a running head, section-divider band)
// that's wider/taller than the original tight candidates, but not so far
// that a genuinely different region of the page (another paragraph, an
// image) gets sampled and mistaken for this text's own background.
const MAX_SEARCH_TIERS = 4;

// Cross-page recurrence detection (detection only -- see buildSignature and
// the backgroundSignatureCounts field). Position quantized to this many
// canvas px so minor per-occurrence jitter (different text lengths shifting
// a running head's own reference point slightly) still counts as the same
// recurring element.
const SIGNATURE_POSITION_GRID_PX = 40;
// Color quantized to buckets this wide (0-255 scale) so anti-aliasing/JPEG
// noise between occurrences of the same real element doesn't fragment the
// signature into many near-identical-but-technically-distinct entries.
const SIGNATURE_COLOR_BUCKET = 24;
// A signature must recur on at least this many DISTINCT EARLIER pages
// before a candidate carrying it is excluded as a suspected decorative/
// page-template element rather than genuine background. An absolute count,
// not a fraction of document length -- a genuine recurring template element
// appears at roughly the same rate regardless of how long the document is.
// Starting value, not empirically tuned against a real-document corpus yet.
const SUSPECT_PAGE_THRESHOLD = 3;

// Luminance (0-1) above which a background candidate is exempted from the
// recurrence-suspicion check entirely, regardless of how many prior pages
// share its signature. Root-caused live: a recurring "FIGURE"/"TABLE"
// caption style, styled consistently across dozens of pages, has its
// genuinely correct background -- plain white, at the same margin position
// every time -- excluded as a "suspected recurring decorative element" once
// enough earlier pages shared that exact (position, color) signature. With
// every flat white/near-ink candidate excluded this way (and the nearest
// remaining flat candidate excluded too, for overlapping a neighboring text
// item), the search fell through to its "least-bad" fallback among the only
// candidates left -- a genuine anti-aliasing blend ring (ink diluted toward
// white), fabricating e.g. #8c74b2 as "background" instead of the real
// #ffffff sitting right there, confirmed live via CloudWatch as a permanent
// 1.3-1.4:1 measurement no fix-time color escalation could ever resolve.
// The recurrence check's actual purpose -- catching a genuinely decorative,
// distinctly-colored recurring element (a running head, a section-divider
// band) -- was never meant to flag a page's own plain white background,
// which is EXPECTED to recur constantly (virtually every page in a typical
// document) and is never itself suspicious.
//
// Deliberately NOT symmetric with near-black: unlike white, a solid black
// (or near-black) region recurring across pages is NOT a plausible "this is
// just the ordinary page background" explanation for any real document in
// this codebase's test corpus -- it's much more likely to be a genuinely
// decorative, intentionally-recurring element (a divider band, a themed
// section header), exactly the case this exclusion exists to catch (see
// color-contrast-verification.test.ts's cross-page recurrence fixtures,
// which deliberately use a recurring near-black band and expect it excluded
// -- an exemption here would silently defeat that, already-shipped, already-
// tested behavior). 0.92 is comfortably inside true white and its ordinary
// anti-aliasing noise, while still catching any genuinely colored or even
// lightly-tinted decorative band (which this document's recurring purple
// banners themselves measure nowhere near, at roughly 0.35-0.55 luminance).
const RECURRENCE_EXEMPT_LUMINANCE = 0.92;

/**
 * PDF Contrast Validator
 *
 * Renders pages via pdfjs + @napi-rs/canvas and samples pixel colors to
 * detect text with insufficient contrast against its background.
 */
export class PdfContrastValidator {
  name = 'PdfContrastValidator';
  static readonly IS_IMPLEMENTED = true;

  // Serializes copyPages-based single-page extraction (extractSinglePageBuffer
  // below) against every OTHER concurrent extraction on the SAME pdfLibDoc --
  // same reasoning and pattern as PdfContrastWriterService's own docLocks
  // (item 1 of the 2026-12-02 build sequence, PR #949): copyPages reads
  // pdfLibDoc's shared, mutable context, and this validator's own Stage A
  // deliberately runs contrastRenderConcurrency pages' extractions
  // concurrently. Detection never WRITES to pdfLibDoc (unlike the writer's
  // apply loop), so the risk here is narrower -- concurrent reads of the
  // same context, not a read racing a write -- but pd-lib was never
  // documented as safe for concurrent access at all, and the acceptance
  // bar for this migration (contrast results identical to main) leaves no
  // room for even a rare, hard-to-reproduce corruption. Keyed by doc (a
  // WeakMap, not one instance-wide lock) so unrelated concurrent jobs on
  // this same singleton never block each other.
  private readonly docLocks = new WeakMap<PDFDocument, Promise<void>>();

  private async withDocLock<T>(doc: PDFDocument, fn: () => Promise<T>): Promise<T> {
    const previous = this.docLocks.get(doc) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    this.docLocks.set(doc, next);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Copies ONE page of `pdfLibDoc` into a fresh, throwaway single-page
   * PDFDocument and serializes it (useObjectStreams: false -- this buffer
   * is immediately re-parsed by pdfjs/pd-lib inside the worker and never
   * persisted), for Stage A's render pool to hand to a worker thread
   * instead of the whole shared document. Returns null (never throws) on
   * any failure -- the caller already treats that as "render failed for
   * this page," same as the pre-existing renderPageForContrast's own
   * try/catch did.
   */
  private async extractSinglePageBuffer(pdfLibDoc: PDFDocument, pageNumber: number): Promise<Buffer | null> {
    return this.withDocLock(pdfLibDoc, async () => {
      try {
        const singlePageDoc = await PDFDocument.create();
        const [copiedPage] = await singlePageDoc.copyPages(pdfLibDoc, [pageNumber - 1]);
        singlePageDoc.addPage(copiedPage);
        return Buffer.from(await singlePageDoc.save({ useObjectStreams: false }));
      } catch (err) {
        logger.warn(
          `[PdfContrastValidator] Failed to extract single-page buffer for page ${pageNumber} (non-fatal, treated as unrenderable): ` +
          (err instanceof Error ? err.message : String(err))
        );
        return null;
      }
    });
  }

  async validate(
    parsed: PdfParseResult,
    onProgress?: (completed: number, total: number) => void | Promise<void>
  ): Promise<AuditIssue[]> {
    if (!parsed.parsedPdf) {
      logger.info('[PdfContrastValidator] No parsedPdf — skipping contrast check');
      return [];
    }
    const parsedPdf = parsed.parsedPdf;

    logger.info('[PdfContrastValidator] Starting contrast validation...');
    // Local to THIS validate() call (2026-12-03 follow-up to the #952
    // acceptance finding documented in pdf-contrast-validator-concurrent-
    // documents.test.ts): issueCounter used to be an instance field, reset
    // here but otherwise shared -- two validate() calls racing on the same
    // pdfContrastValidator singleton would pool their recurrence counts
    // together. Not production-reachable (pdf-audit.service.ts always
    // constructs a fresh instance per job), but with #952's render pool now
    // live, making this state genuinely per-call removes the hazard
    // structurally rather than resting on that call-site guarantee.
    // backgroundSignatureCounts -- signature -> number of DISTINCT prior
    // pages it's been seen on (see buildSignature/SUSPECT_PAGE_THRESHOLD
    // above) -- incremented once per page (not per item) in
    // scorePageContrast, after that page's items are fully processed. Read
    // and written ONLY by scorePageContrast (Stage B, below), which runs
    // sequentially in page order for exactly this reason -- see the Stage
    // A/B comment below for why this state can't be touched by the
    // parallel render pool (Stage A).
    const issueCounterState = { value: 0 };
    const backgroundSignatureCounts = new Map<string, number>();

    const issues: AuditIssue[] = [];
    const cap = pdfConfig.maxContrastPages;
    const pages = cap > 0 ? parsed.pages.slice(0, cap) : parsed.pages;

    if (cap > 0 && parsed.pages.length > cap) {
      logger.warn(`[PdfContrastValidator] MAX_CONTRAST_PAGES=${cap} — checking first ${cap} of ${parsed.pages.length} pages`);
    }

    // Real incident (2026-10-19): this loop used to report progress nowhere
    // at all -- on a 2040-page document (X4.pdf) it legitimately took
    // 17+ minutes (page rendering + pixel sampling per page), which looked
    // identical to a hang to pdf-audit.service.ts's own audit-wide staleness
    // timeout (the same class of problem PdfAltTextValidator's own 2026-10-17
    // fix addressed for image-heavy documents -- see that validator's own
    // header comment). Time-based throttle, same reasoning as Alt Text's:
    // per-page latency varies with page complexity, so a fixed page-count
    // throttle could still leave a multi-minute silent gap.
    const PROGRESS_THROTTLE_MS = 30_000;
    let lastProgressAt = Date.now();
    let completed = 0;
    const total = pages.length;
    // Serializes onProgress calls across concurrent Stage A render workers
    // below -- the caller's callback does a read-modify-write of Job.input
    // (same hazard PdfAltTextValidator's own progressChain documents), so
    // two workers finishing close together must never await it at the same
    // time, only ever one after another.
    let progressChain: Promise<void> = Promise.resolve();
    const maybeReportProgress = (): void => {
      if (!onProgress) return;
      const isLast = completed === total;
      if (isLast || Date.now() - lastProgressAt >= PROGRESS_THROTTLE_MS) {
        lastProgressAt = Date.now();
        const completedSnapshot = completed;
        progressChain = progressChain.then(() => onProgress(completedSnapshot, total));
      }
    };

    // Stage A: render each page to canvas + extract its text content, in
    // parallel across a small worker pool pulling from a shared cursor --
    // same pattern as PdfAltTextValidator's own image worker pool. This is
    // the slow part (canvas rasterization via @napi-rs/canvas), responsible
    // for the 17-minute incident above.
    //
    // Stage B (scorePageContrast) stays sequential, strictly in page order,
    // because it reads and writes backgroundSignatureCounts above -- a
    // genuinely cross-page, order-dependent accumulator (see its own
    // declaration comment) that an unordered worker pool would corrupt: it
    // decides whether a repeated background color is excluded as a
    // page-template element based on how many DISTINCT EARLIER pages
    // already carried it, which only means something if pages are folded in
    // in their real document order.
    //
    // Real incident (2026-10-24): an earlier version of this method ran
    // Stage A to full completion (storing every page's raw canvas
    // Uint8ClampedArray in renderResults) before Stage B ever started, so
    // ALL pages' pixel buffers were resident at once -- on a 2040-page
    // document that's gigabytes of raw pixels held simultaneously, which
    // OOM-killed the ECS task (confirmed via CloudWatch MemoryUtilization
    // climbing to a ~97% plateau that never dropped, even after rendering
    // finished). Stage B is now drained incrementally instead: as soon as a
    // contiguous run of pages starting at nextToScore has been rendered,
    // score and immediately discard each one (renderResults[i] = undefined)
    // before moving to the next. This bounds peak memory to roughly
    // workerCount in-flight pages instead of the whole document, while
    // still scoring strictly in page order.
    //
    // drainReady's loop body is fully synchronous (scorePageContrast has no
    // await), so calling it from multiple concurrent renderWorker closures
    // below is race-free -- JS can't preempt a synchronous function body,
    // so only one invocation can ever be mid-loop at a time; whichever
    // closure happens to invoke it drains every page that's currently
    // ready, in order, before any other closure's code can run.
    const renderResults: Array<ContrastPageRenderResult | null | undefined> = new Array(pages.length).fill(undefined);
    let nextToScore = 0;
    const drainReady = (): void => {
      while (nextToScore < pages.length) {
        const rendered = renderResults[nextToScore];
        if (rendered === undefined) break; // not rendered yet -- wait for it
        if (rendered !== null) {
          try {
            issues.push(...this.scorePageContrast(rendered, issueCounterState, backgroundSignatureCounts));
          } catch (err) {
            logger.warn(
              `[PdfContrastValidator] Page ${rendered.page.pageNumber} failed to score (non-fatal): ` +
              (err instanceof Error ? err.message : String(err))
            );
          }
        }
        renderResults[nextToScore] = undefined; // free this page's buffers now that it's been scored
        nextToScore++;
      }
    };
    let nextIndex = 0;
    const renderWorker = async (): Promise<void> => {
      while (true) {
        const i = nextIndex++;
        if (i >= pages.length) return;
        const page = pages[i];
        if (page.content.length === 0) {
          // CodeRabbit finding on an earlier version of this loop, confirmed
          // real: without this call, a document whose pages are ALL
          // empty-content would never call onProgress at all -- not even
          // the guaranteed final call -- reintroducing the exact
          // hang-detection false positive this fix exists to close.
          renderResults[i] = null;
          completed++;
          maybeReportProgress();
          drainReady();
          continue;
        }
        try {
          // Item 4 of the 2026-12-02 build sequence: a single-page buffer,
          // not the whole shared pdfjsDoc/pdfLibDoc, crosses onto a worker
          // thread for the actual render+extract -- see
          // renderPageForContrastFromBuffer's own doc comment. A null
          // buffer (extraction itself failed) is the same "can't render
          // this page" outcome the old direct-render path's own catch
          // handled, so it's treated identically.
          const singlePageBuffer = await this.extractSinglePageBuffer(parsedPdf.pdfLibDoc, page.pageNumber);
          renderResults[i] = singlePageBuffer
            ? await colorContrastRenderWorkerPool.run<ContrastPageRenderResult>('renderPageForContrast', [singlePageBuffer, page])
            : null;
        } catch (err) {
          logger.warn(
            `[PdfContrastValidator] Page ${page.pageNumber} failed to render (non-fatal): ` +
            (err instanceof Error ? err.message : String(err))
          );
          renderResults[i] = null;
        } finally {
          completed++;
          maybeReportProgress();
          drainReady();
        }
      }
    };
    const workerCount = Math.max(1, Math.min(pdfConfig.contrastRenderConcurrency, pages.length));
    await Promise.all(Array.from({ length: workerCount }, () => renderWorker()));
    // Make sure every queued progress write has actually landed before this
    // method returns -- pdf-audit.service.ts's own onValidatorComplete does
    // its own read-modify-write of Job.input right after, and it must never
    // race a still-in-flight progress write above.
    await progressChain;

    logger.info(`[PdfContrastValidator] Found ${issues.length} contrast issue(s)`);
    return issues;
  }

  /**
   * Stage B: per-item contrast scoring for one page's already-rendered
   * data. Called strictly in page order from validate() -- see
   * backgroundSignatureCounts' own doc comment for why this is the one
   * piece of state in this validator that's genuinely cross-page and
   * order-dependent, so it can't be folded into Stage A's parallel render
   * pool above. issueCounterState/backgroundSignatureCounts are owned by
   * the CALLER's validate() invocation (local, not instance fields) --
   * this method only ever mutates the ones it's handed.
   */
  private scorePageContrast(
    rendered: ContrastPageRenderResult,
    issueCounterState: { value: number },
    backgroundSignatureCounts: Map<string, number>
  ): AuditIssue[] {
    const { page, data, cw, ch, textItems, styles, artifactTextItemIndices, allItemBoxes, viewportTransform, contentStream, streamContrast } = rendered;

    const issues: AuditIssue[] = [];
    // Distinct background signatures actually seen on THIS page -- folded
    // into the cross-page backgroundSignatureCounts once, after this page's
    // items are done, so a signature repeated across multiple items on the
    // SAME page counts as one page-occurrence, not several.
    const signaturesSeenThisPage = new Set<string>();
    // One content-stream walk for the whole page (see
    // prepareClipExclusionCheck's own doc comment) -- lets each item below
    // cheaply check whether its own render position is excluded by an
    // active clip, rather than re-tokenizing the stream per item. Disabled
    // (falls back to "never clipped", the pre-existing behavior) when the
    // content couldn't be decoded, or the page is rotated -- this module's
    // CTM tracking is axis-aligned only, same guard pdf-contrast-writer.
    // service.ts's own callers already apply before trusting this file's
    // content-stream correlation.
    const isClippedOut = (contentStream !== null && page.rotation === 0)
      ? prepareClipExclusionCheck(contentStream)
      : (): boolean => false;
    // Backplates the contrast writer drew (contrast-backplate-marker.ts):
    // each item's pixel sampling leaves out every plate but its own.
    const plates = findMarkedBackplateBoxes(contentStream);

    // Every item is measured, and each visual line is reported once, by its
    // worst item. Measuring only the first item of a line (the previous
    // behaviour) left the rest of it unread: a table header whose cells
    // were merged into one "line" was reported by its first cells only, and
    // a later cell that failed just as badly was never flagged.
    const measured: MeasuredItem[] = [];
    let textItemIndex = -1;
    for (const rawItem of textItems) {
      // TextItem (not TextMarkedContent which has no str field)
      if (!('str' in rawItem)) continue;
      textItemIndex++;
      // Already marked /Artifact (e.g. by fixInvisibleTextArtifact) -- no
      // longer real content to a screen reader, so no longer a contrast
      // finding either, regardless of what pdfjs still renders/measures.
      if (artifactTextItemIndices.has(textItemIndex)) continue;
      const item = rawItem as { str: string; transform: number[]; width?: number; height?: number; fontName?: string };

      const str = item.str ?? '';
      if (str.trim().length === 0) continue;

      // item.transform = [a, b, c, d, pdfX, pdfY]
      const pdfX = item.transform[4];
      const pdfY = item.transform[5];
      const fontSize = this.textItemFontSize(item.transform);

      // This run's own content-stream position falls inside an active clip
      // that excludes it -- the renderer paints nothing here regardless of
      // its fill color, so whatever pixels happen to be sampled at this
      // geometric position are unrelated noise, not this run's own ink. See
      // prepareClipExclusionCheck's doc comment for the real incident this
      // closes (a permanently-unfixable false positive no color escalation
      // could ever resolve).
      if (isClippedOut(pdfX, pdfY)) continue;

      // Canvas-space axis-aligned box for this item's glyph run, correct for
      // any rotation (see computeItemCanvasBox's doc comment) -- NOT simply
      // itemWidth-along-canvasX by fontSize-along-canvasY, which only holds
      // for unrotated text.
      const itemBox = this.computeItemCanvasBox(item.transform, item.width ?? 40, fontSize, viewportTransform);
      const canvasX = itemBox.x;
      const itemW = itemBox.w;
      const itemH = itemBox.h;
      const top = itemBox.y;
      if (top < 4 || canvasX < 0 || canvasX + itemW > cw || top + itemH > ch) continue;

      const isBold = this.detectBold(item.fontName ? styles?.[item.fontName]?.fontFamily : undefined);
      const isLarge = this.isLargeText(fontSize, isBold);
      const threshold = isLarge ? 3.0 : 4.5;

      // Measured by page colours (contrast-stream-measure.ts): the colour the
      // text is painted with against the solid fill under it. Exact, so it
      // also covers items too short for pixel sampling, and it flags a
      // failure even where the pixel reading passes (a mixed-colour item
      // read by its darkest ink, say).
      const byColours = streamContrast?.[textItemIndex] ?? null;

      // Pixel sampling is skipped for items under 3 characters: on so few
      // glyphs the reading is mostly anti-aliased edge, and lone
      // punctuation in black body text reads as low as ~1.8:1 (a period)
      // or ~2.9:1 (a hyphen). Those items are measured by page colours
      // only, where that measurement is available.
      let pixel: { ratio: number; text: RgbColor; background: RgbColor } | null = null;
      let noDetectableInk: RgbColor | null = null;
      const mask = backplateMaskFor(plates, itemBox, viewportTransform);
      if (str.trim().length >= 3) {
        // Background: same tiered/flat-variance search sampleBackgroundRobust
        // already does for fix-verification (PR #513/#514) -- a single fixed
        // 5px strip above the text lands squarely inside a solid-fill band on
        // a genuinely static background, corrupting this reading at the
        // source. No expectedBackground hint here (this *is* the first-ever
        // reading). backgroundSignatureCounts (cross-page recurrence so far,
        // from EARLIER pages only) lets this exclude a candidate that's
        // recurred at the same position/color on enough prior pages to look
        // like a page-template element rather than genuine background.
        // otherTextBoxes excludes this item's own entry so a candidate that
        // (correctly) sits just outside our own box is never self-disqualified.
        const otherTextBoxes = allItemBoxes.filter(
          (b, i): b is { x: number; y: number; w: number; h: number } => b !== null && i !== textItemIndex
        );
        const bgSample = this.sampleBackgroundRobust(data, canvasX, top, itemW, itemH, cw, ch, undefined, backgroundSignatureCounts, otherTextBoxes, mask);
        if (bgSample) {
          signaturesSeenThisPage.add(bgSample.signature);
          // Text color: darkest ink-like pixels within the text bbox,
          // adaptive to actual ink density via the already-sampled
          // background (see sampleDark's own doc comment).
          const textColor = this.sampleDark(data, canvasX, top, itemW, itemH, cw, ch, bgSample.color, mask);
          if (textColor) {
            // The ENTIRE box is a single flat color, pixel for pixel (see
            // isRegionUniform): nothing was actually measured. This could be
            // genuinely invisible text or a font that this rendering
            // pipeline draws without ink; flagged for manual review, with no
            // fabricated ratio and no contrastData (so the contrast writer
            // never auto-"fixes" a colour that was never measured).
            if (this.isRegionUniform(data, canvasX, top, itemW, itemH, cw, ch, mask)) {
              noDetectableInk = bgSample.color;
            } else {
              pixel = { ratio: this.calculateContrastRatio(textColor, bgSample.color), text: textColor, background: bgSample.color };
            }
          }
        }
      }

      let failure: MeasuredItem['failure'] = null;
      if (noDetectableInk) {
        // No ink rendered, whatever page colours say: they cannot see paint
        // laid over the text afterwards (an opaque box covering it), which
        // the render can. Manual review, no contrastData, so no automatic
        // fix is attempted (or verified) on text nobody can see.
        failure = { noInk: this.rgbToHex(noDetectableInk) };
      } else if (byColours && byColours.ratio < SAME_COLOUR_RATIO) {
        // Painted in its own background's colour: invisible, perhaps on
        // purpose. Same as no detectable ink: manual review, no
        // contrastData, so no fix ever makes hidden text visible unasked.
        failure = { noInk: byColours.background };
      } else if (byColours && byColours.ratio < threshold) {
        failure = { ratio: byColours.ratio, foreground: byColours.text, background: byColours.background, measuredBy: 'page-colours' };
      } else if (byColours?.complete) {
        // Every run of the item measured by page colours, and all pass: the
        // text's own colour on the solid fill directly under it. That is
        // exact where the pixel reading is not: a backplate drawn behind
        // light text reads to the pixel sampler as dark "ink" on whatever
        // surrounds the plate.
      } else if (pixel && pixel.ratio < threshold) {
        failure = { ratio: pixel.ratio, foreground: this.rgbToHex(pixel.text), background: this.rgbToHex(pixel.background), measuredBy: 'pixels' };
      }

      measured.push({ str, pdfX, pdfY, fontSize, width: item.width, transform: item.transform, box: itemBox, threshold, isLarge, failure });
    }

    // Lines: items whose Y-bands overlap by more than half the shorter
    // box's height (one baseline) and that are horizontally adjacent. Split
    // fragments of one line (a generator splitting a line per word or per
    // style) abut or sit a word space apart; a gap wider than 1.5 em of the
    // text (at most X_ADJACENCY_GAP_PX) separates columns, such as the cells
    // of a table row, which are reported apart. The line's tracked box grows
    // with each item it absorbs, so a long line of many small fragments
    // stays one line. (A fixed 80px grid used to merge distinct adjacent
    // lines; Y-band overlap separates those.)
    const X_ADJACENCY_GAP_PX = 80;
    const lines: Array<{ box: { x: number; y: number; w: number; h: number }; items: MeasuredItem[] }> = [];
    for (const m of measured) {
      const gapLimit = Math.min(X_ADJACENCY_GAP_PX, 1.5 * m.fontSize * RENDER_SCALE);
      const { x, y, w, h } = m.box;
      const line = lines.find(({ box: b }) => {
        const yOverlap = Math.min(y + h, b.y + b.h) - Math.max(y, b.y);
        if (yOverlap <= 0 || yOverlap / Math.min(h, b.h) <= DEDUP_Y_OVERLAP_RATIO) return false;
        const xGap = Math.max(0, Math.max(x, b.x) - Math.min(x + w, b.x + b.w));
        return xGap <= gapLimit;
      });
      if (line) {
        const b = line.box;
        const minX = Math.min(b.x, x);
        const maxX = Math.max(b.x + b.w, x + w);
        const minY = Math.min(b.y, y);
        const maxY = Math.max(b.y + b.h, y + h);
        line.box = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
        line.items.push(m);
      } else {
        lines.push({ box: { ...m.box }, items: [m] });
      }
    }

    for (const line of lines) {
      if (issues.length >= MAX_ISSUES_PER_PAGE) break;
      const failing = line.items.filter((m) => m.failure !== null);
      if (failing.length === 0) continue;
      const measuredFailures = failing.filter((m) => m.failure !== null && 'ratio' in m.failure);
      if (measuredFailures.length === 0) {
        const m = failing[0];
        issues.push({
          id: `contrast-${++issueCounterState.value}`,
          source: 'contrast-validator',
          severity: 'serious',
          code: 'COLOR-CONTRAST',
          message: `Text on page ${page.pageNumber} has no visually distinguishable ink from its background`,
          wcagCriteria: ['1.4.3'],
          location: `Page ${page.pageNumber} at (${Math.round(m.pdfX)}, ${Math.round(m.pdfY)})`,
          category: 'contrast',
          suggestion:
            'Could not visually distinguish this text\'s ink from its background when rendered — verify manually. ' +
            'This may indicate genuinely invisible text (same color as its background) or a font-rendering issue ' +
            'specific to this document. Not a measured contrast ratio.',
          context: `Text: "${m.str.substring(0, 50)}", rendered as a single uniform color (${(m.failure as { noInk: string }).noInk})`,
          pageNumber: page.pageNumber,
          boundingBox: this.computeTextBoundingBox(m.pdfX, m.pdfY, m.width, m.fontSize, page.width, page.height),
          triage: { disposition: 'manual', method: 'heuristic', confidence: 0 },
        });
        continue;
      }

      const ratioOf = (m: MeasuredItem): number => (m.failure as { ratio: number }).ratio;
      const worst = measuredFailures.reduce((a, b) => (ratioOf(b) < ratioOf(a) ? b : a));
      const f = worst.failure as Extract<NonNullable<MeasuredItem['failure']>, { ratio: number }>;
      // The worst item's own box, not one widened over the line: the writer
      // fixes what the box locates and reports success on it, so a widened
      // box could fix a lesser item and close the issue with the worst one
      // still failing. Other failing items on the line surface in the next
      // round's audit, each judged against its own required ratio.
      const boundingBox = this.computeTextBoundingBox(worst.pdfX, worst.pdfY, worst.width, worst.fontSize, page.width, page.height);
      const severity: AuditIssue['severity'] = f.ratio < 3.0 ? 'critical' : 'serious';
      const others = measuredFailures.length - 1;
      issues.push({
        id: `contrast-${++issueCounterState.value}`,
        source: 'contrast-validator',
        severity,
        code: 'COLOR-CONTRAST',
        message: `Text has contrast ratio ${f.ratio.toFixed(2)}:1 (minimum ${worst.threshold}:1 required for ${worst.isLarge ? 'large' : 'normal'} text)`,
        wcagCriteria: ['1.4.3'],
        location: `Page ${page.pageNumber} at (${Math.round(worst.pdfX)}, ${Math.round(worst.pdfY)})`,
        category: 'contrast',
        suggestion:
          'Increase contrast between text and background. Use a color contrast checker to achieve ' +
          '≥4.5:1 for normal text or ≥3:1 for large text (18pt+ or 14pt+ bold).',
        context:
          `Text: "${worst.str.substring(0, 50)}", ` +
          `fg=${f.foreground}, bg=${f.background}, ratio=${f.ratio.toFixed(2)}:1` +
          `${f.measuredBy === 'page-colours' ? ' (by page colours)' : ''}` +
          `${others > 0 ? `; worst of ${others + 1} failing items on this line` : ''}`,
        pageNumber: page.pageNumber,
        // UNSCALED PDF-point coords (not the canvas/RENDER_SCALE values above)
        boundingBox,
        contrastData: {
          foreground: f.foreground,
          background: f.background,
          ratio: Math.round(f.ratio * 100) / 100,
          requiredRatio: worst.threshold,
          isLargeText: worst.isLarge,
          measuredBy: f.measuredBy,
        },
      });
    }
    // Fold this page's distinct background signatures into the persistent,
    // cross-page count -- once per signature, regardless of how many items
    // on this page shared it. Deliberately after this page's own items are
    // fully processed (see the call site above): a signature only excludes
    // a candidate once it's recurred on prior pages, never the current one.
    for (const signature of signaturesSeenThisPage) {
      backgroundSignatureCounts.set(signature, (backgroundSignatureCounts.get(signature) ?? 0) + 1);
    }

    return issues;
  }

  /**
   * Rotation-invariant font size for a pdf.js text item.
   *
   * transform[3] (d) alone is only the true font size for unrotated
   * horizontal text -- root-caused live on a real document: a 90-degree-
   * rotated landscape table column had transform = [0, 8, -8, 0, tx, ty],
   * where the actual font size (8) lives in transform[1]/transform[2]
   * instead, making Math.abs(transform[3]) evaluate to 0. (c, d) is the
   * user-space image of the text-space vertical (ascent) basis vector,
   * whose magnitude equals the font size regardless of rotation angle --
   * Math.hypot(0, 8) and Math.hypot(-8, 0) both correctly give 8.
   */
  // Not private: renderPageForContrastFromBuffer (module-level, exported
  // for the worker thread) reuses this pure helper via the singleton
  // rather than duplicating it.
  textItemFontSize(transform: number[]): number {
    return Math.hypot(transform[2], transform[3]);
  }

  /**
   * The 0-based indices (counting only real TextItem entries, matching
   * this file's own textItemIndex convention) of every text item currently
   * nested inside an /Artifact marked-content tag, from pdfjs's own
   * includeMarkedContent output. Confirmed live: pdfjs reliably exposes
   * the REAL tag name on each begin marker (e.g. `{type:
   * 'beginMarkedContent', tag: 'Artifact'}` or `{type:
   * 'beginMarkedContentProps', tag: 'Figure', id: '...'}`), not merely a
   * synthetic MCID -- no struct-tree cross-referencing needed here.
   */
  // Not private -- same reason as textItemFontSize above.
  findArtifactTextItemIndices(
    items: Array<{ type?: string; tag?: string; str?: string }>,
  ): Set<number> {
    const artifactIndices = new Set<number>();
    const tagStack: string[] = [];
    let index = -1;
    for (const item of items) {
      if (item.type === 'beginMarkedContent' || item.type === 'beginMarkedContentProps') {
        tagStack.push(item.tag ?? '');
      } else if (item.type === 'endMarkedContent') {
        tagStack.pop();
      } else if ('str' in item) {
        index++;
        if (tagStack.includes('Artifact')) artifactIndices.add(index);
      }
    }
    return artifactIndices;
  }

  /**
   * Canvas-space axis-aligned bounding box for a text item's glyph run,
   * correct for any rotation angle -- not just itemWidth-along-canvasX by
   * fontSize-along-canvasY, which silently assumes unrotated horizontal
   * text. Root-caused live: for a 90-degree-rotated table column, that
   * naive box barely overlapped the real (vertically-flowing) glyphs,
   * sampling mostly diluted anti-aliased edge pixels and fabricating a
   * spuriously low contrast ratio despite the real text rendering crisp
   * black-on-white.
   *
   * Builds the run's two user-space edge vectors directly from the item's
   * own transform -- reading direction (a, b) normalized and scaled by
   * itemWidth (pdf.js already reports itemWidth in the same user-space
   * distance units as the transform's translation, not glyph-space units
   * needing a further multiply), and ascent direction (c, d), which (per
   * textItemFontSize above) already has magnitude fontSize in that
   * direction -- then projects the resulting four corners (baseline origin,
   * +reading, +ascent, +both) through the page viewport transform and takes
   * their min/max, rather than assuming the box's edges stay parallel to
   * the canvas axes.
   */
  // Not private -- same reason as textItemFontSize above.
  computeItemCanvasBox(
    transform: number[],
    itemWidth: number,
    fontSize: number,
    viewportTransform: number[]
  ): { x: number; y: number; w: number; h: number } {
    const [a, b, c, d, e, f] = transform;
    const [va, vb, vc, vd, ve, vf] = viewportTransform;

    const readLen = Math.hypot(a, b);
    const [rx, ry] = readLen > 1e-6 ? [(a / readLen) * itemWidth, (b / readLen) * itemWidth] : [itemWidth, 0];
    // (c, d) already has magnitude fontSize in the ascent direction (see
    // textItemFontSize) -- no separate normalize-and-rescale needed.
    const [ax, ay] = fontSize > 1e-6 ? [c, d] : [0, fontSize];

    const corners: Array<[number, number]> = [
      [e, f],
      [e + rx, f + ry],
      [e + ax, f + ay],
      [e + rx + ax, f + ry + ay],
    ];

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [ux, uy] of corners) {
      const cx = va * ux + vc * uy + ve;
      const cy = vb * ux + vd * uy + vf;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;
    }

    return {
      x: Math.round(minX),
      y: Math.round(minY),
      w: Math.max(10, Math.round(maxX - minX)),
      h: Math.max(6, Math.round(maxY - minY)),
    };
  }

  /**
   * Quantizes a background candidate's canvas position and sampled color
   * into a coarse signature string, tolerant of minor rendering jitter
   * between different occurrences of the same real page element (see
   * SIGNATURE_POSITION_GRID_PX / SIGNATURE_COLOR_BUCKET above).
   */
  private buildSignature(x: number, y: number, color: RgbColor): string {
    const qx = Math.round(x / SIGNATURE_POSITION_GRID_PX);
    const qy = Math.round(y / SIGNATURE_POSITION_GRID_PX);
    const qr = Math.round(color.r / SIGNATURE_COLOR_BUCKET);
    const qg = Math.round(color.g / SIGNATURE_COLOR_BUCKET);
    const qb = Math.round(color.b / SIGNATURE_COLOR_BUCKET);
    return `${qx},${qy}|${qr},${qg},${qb}`;
  }

  // ─── Pixel sampling helpers (public — reused by color-contrast-verification.ts
  // to re-sample a region after a fix is applied, using the exact same
  // sampling this validator uses to detect issues in the first place) ────────

  /**
   * True when every pixel in the region is the same color, within a tight
   * tolerance for negligible rendering/compression noise -- i.e. no second
   * color exists anywhere in the box, not just "the two derived summary
   * colors happened to match" (see the noDetectableInk call site's doc
   * comment for why that distinction matters). A genuinely rendered glyph,
   * however faint or heavily anti-aliased, differs from its surrounding
   * background by far more than ZERO_INK_COLOR_TOLERANCE somewhere in its
   * box; a region where nothing was drawn on top of a flat fill has zero
   * variance at all.
   *
   * Also reused by pdf-structure-writer.service.ts's fixInvisibleTextArtifact
   * to verify a relocated run still renders as invisible ink at its new
   * position -- the exact same predicate this validator itself uses to
   * decide "no detectable ink" in the first place, so a "yes, still
   * uniform" answer here is guaranteed consistent with what a real re-audit
   * would find.
   */
  isRegionUniform(
    data: Uint8ClampedArray,
    x: number, y: number, w: number, h: number,
    cw: number, ch: number,
    mask?: PixelMask
  ): boolean {
    let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
    for (let py = Math.max(0, y); py < Math.min(y + h, ch); py++) {
      for (let px = Math.max(0, x); px < Math.min(x + w, cw); px++) {
        if (isMasked(mask, px, py)) continue;
        const i = (py * cw + px) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (r < minR) minR = r; if (r > maxR) maxR = r;
        if (g < minG) minG = g; if (g > maxG) maxG = g;
        if (b < minB) minB = b; if (b > maxB) maxB = b;
      }
    }
    const spread = Math.max(maxR - minR, maxG - minG, maxB - minB);
    return spread <= ZERO_INK_COLOR_TOLERANCE;
  }

  sampleAverage(
    data: Uint8ClampedArray,
    x: number, y: number, w: number, h: number,
    cw: number, ch: number
  ): RgbColor | null {
    let r = 0, g = 0, b = 0, n = 0;
    for (let py = Math.max(0, y); py < Math.min(y + h, ch); py++) {
      for (let px = Math.max(0, x); px < Math.min(x + w, cw); px++) {
        const i = (py * cw + px) * 4;
        r += data[i]; g += data[i + 1]; b += data[i + 2];
        n++;
      }
    }
    return n > 0 ? { r: r / n, g: g / n, b: b / n } : null;
  }

  /**
   * Returns the average color of the darkest ink-like pixels in the text
   * bbox (estimates text ink color). Defaults to the darkest
   * DARK_SAMPLE_PERCENTILE fraction of ALL pixels in the box (see that
   * constant's comment — calibrated against ~6% ink coverage for regular
   * body text).
   *
   * When `backgroundLum` is supplied and there's a pixel meaningfully darker
   * than it (MIN_INK_CONTRAST_LUM) whose darkest-N neighbors (N =
   * ADAPTIVE_DARK_SAMPLE_PERCENTILE) spread across most of the box's width
   * (MIN_INK_SPREAD_FRACTION), this instead uses that far narrower slice.
   * Sparse text — table-of-contents dot leaders, isolated punctuation — can
   * have real ink coverage far below the ~6% baseline DARK_SAMPLE_PERCENTILE
   * assumes; left as a flat percentage of the whole box, the fixed quota is
   * forced to pad out with anti-aliasing/background pixels, dragging the
   * averaged color toward background regardless of the ink's true color. A
   * single glyph this small is *mostly* anti-aliased edge, not solid
   * interior, so even a moderately-narrowed slice still averages in a wide
   * ring of that edge — confirmed empirically (a real dot-leader run
   * rendered pure black): the true center pixel measures as genuine
   * (0,0,0), but a 2% slice still only reaches ~3.1:1, while 0.5% reaches
   * 5.3:1, comfortably clearing 4.5:1.
   *
   * The spread requirement guards the opposite failure: text that's
   * genuinely low-contrast throughout, with one unrelated *localized* dark
   * blob somewhere in its box (a stray mark, a bleed from adjacent content,
   * a compression artifact), must NOT have that blob's own pixels --
   * darker than the real text, so sorting ahead of it -- fill the narrow
   * slice on their own and produce a false pass. A simple count of "how
   * many pixels are dark enough" doesn't catch this: a solid artifact
   * block easily supplies enough pixels by itself. Requiring those
   * darkest-N pixels to span most of the box's *width* does: genuine
   * sparse ink is distributed across the whole run (many periods along a
   * dot leader), while an artifact's darkest pixels are confined to its
   * own small footprint. Only ever SHRINKS the sample relative to the flat
   * percentile, never grows it, so normal-density text — already correctly
   * handled by the percentile — is unaffected.
   *
   * Also handles light-on-dark text (white/light ink on a solid colored
   * callout box -- an inverted color scheme, e.g. a "TABLE 19-4" section
   * label). The logic above always assumes ink is the DARKER color, which
   * is backwards here: the darkest pixels in the box are the surrounding
   * box color itself (present via letter-spacing/inter-glyph gaps), so the
   * old code sampled the box as "text," landing on foreground===background
   * and a false 1:1 ratio -- confirmed live in production as a doomed
   * retry loop (escalating to white, already the real color, then
   * re-measuring 1:1 forever).
   *
   * Only even considered when the dark candidate's own color is suspiciously
   * close to `background` (SAME_SURFACE_COLOR_DISTANCE) -- i.e. sampleDark's
   * darkest-N% just re-found the surface sampleBackgroundRobust already
   * called "background," rather than a genuinely different (if also dark)
   * one. This is the bug's exact, confirmed-live signature (~40% of real
   * cases matched EXACTLY; the rest within anti-aliasing noise of it) --
   * NOT a plain "compare luminance distance and pick the farther one"
   * unconditionally, which was tried first and broke a real, pre-existing,
   * documented case: a small dark artifact/fill sitting near (but not
   * literally on) genuinely low-contrast dark text, where the true ink is
   * already clearly, correctly darker than that artifact, yet a bbox
   * padded out to include untouched white page background would still let
   * an unrelated, irrelevant "farther from background" white patch win
   * outright (color-contrast-verification.test.ts's "KNOWN LIMITATION"
   * fixtures). Gating on same-surface similarity first means the light
   * candidate is only ever consulted when the dark one has already failed
   * to find anything distinct from the sampled background -- exactly the
   * inverted-box case, not this one. WCAG relative luminance's gamma curve
   * compresses dark tones enough that a luminance-only proximity check
   * would conflate the two (true black vs. a dark-gray artifact differ by
   * under 0.01 in luminance despite being clearly different colors), so
   * this compares actual sampled RGB channels instead.
   *
   * A second, independent guard must also pass before the light candidate
   * is used -- same-surface-closeness alone isn't sufficient on its own.
   * It accepts either of two paths: a strict overall two-color purity bar
   * (EXPLAINED_FRACTION_THRESHOLD), or a lower purity floor
   * (EXPLAINED_FRACTION_FLOOR) combined with row-mixing evidence
   * (MIXED_ROW_FRACTION_THRESHOLD) -- see EXPLAINED_FRACTION_THRESHOLD's
   * own comment for why a single fixed purity threshold alone isn't
   * enough, and MIXED_ROW_FRACTION_THRESHOLD's for what row-mixing checks
   * and why it's the more reliable of the two. A third guard
   * (LIGHT_CANDIDATE_MIN_LUM) requires the light candidate to actually be
   * light. Once all pass, picks whichever of dark/light candidate sits
   * farther (by luminance) from the background: real ink, by definition,
   * visually stands out from its surroundings, so the WRONG choice stays
   * close to background while the RIGHT one doesn't. No adaptive/narrow
   * variant for sparse light ink is implemented (see the comment above
   * ADAPTIVE_DARK_SAMPLE_PERCENTILE's definition) -- not yet evidenced.
   */
  sampleDark(
    data: Uint8ClampedArray,
    x: number, y: number, w: number, h: number,
    cw: number, ch: number,
    background?: RgbColor,
    mask?: PixelMask
  ): RgbColor | null {
    const pixels: Array<{ lum: number; r: number; g: number; b: number; px: number; py: number }> = [];

    for (let py = Math.max(0, y); py < Math.min(y + h, ch); py++) {
      for (let px = Math.max(0, x); px < Math.min(x + w, cw); px++) {
        if (isMasked(mask, px, py)) continue;
        const i = (py * cw + px) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        pixels.push({ lum: this.getLuminance(r, g, b), r, g, b, px, py });
      }
    }

    if (pixels.length === 0) return null;
    pixels.sort((a, b) => a.lum - b.lum);
    const percentileTake = Math.max(1, Math.floor(pixels.length * DARK_SAMPLE_PERCENTILE));
    const backgroundLum = background ? this.getLuminance(background.r, background.g, background.b) : undefined;

    let take = percentileTake;
    if (backgroundLum !== undefined && backgroundLum - pixels[0].lum >= MIN_INK_CONTRAST_LUM) {
      const adaptiveTake = Math.max(1, Math.floor(pixels.length * ADAPTIVE_DARK_SAMPLE_PERCENTILE));
      // Guard against a single unrelated dark blob (a stray mark, a bleed
      // from adjacent content, a compression artifact) hijacking the narrow
      // sample: an inkCount-style "are there enough dark pixels" check
      // alone isn't sufficient here -- a solid artifact block easily
      // supplies enough dark pixels on its own, and being darker than the
      // real (but genuinely low-contrast) text, sorts ahead of it, so the
      // narrow slice would still be 100% artifact. What actually
      // distinguishes genuine sparse ink (dot-leader periods, scattered
      // punctuation) from one artifact is spatial spread: real sparse ink
      // is distributed across the *whole* run, not clustered in one small
      // region, so its darkest slice's x-coordinates span most of the
      // box's width. A localized artifact's darkest slice spans only its
      // own small footprint. Only apply the narrow percentile when that
      // span is wide enough -- a text region that's genuinely low-contrast
      // throughout (the false-negative CodeRabbit flagged) falls straight
      // through to the unmodified, well-tested flat percentile instead.
      if (adaptiveTake < percentileTake) {
        const candidate = pixels.slice(0, adaptiveTake);
        let minPx = candidate[0].px, maxPx = candidate[0].px;
        for (const p of candidate) {
          if (p.px < minPx) minPx = p.px;
          if (p.px > maxPx) maxPx = p.px;
        }
        if (maxPx - minPx >= w * MIN_INK_SPREAD_FRACTION) take = adaptiveTake;
      }
    }

    const darkSubset = pixels.slice(0, take);
    const darkCandidate: RgbColor = {
      r: darkSubset.reduce((s, v) => s + v.r, 0) / take,
      g: darkSubset.reduce((s, v) => s + v.g, 0) / take,
      b: darkSubset.reduce((s, v) => s + v.b, 0) / take,
    };
    if (!background) return darkCandidate;

    const sameSurfaceDistance = Math.hypot(
      darkCandidate.r - background.r,
      darkCandidate.g - background.g,
      darkCandidate.b - background.b
    );
    if (sameSurfaceDistance >= SAME_SURFACE_COLOR_DISTANCE) return darkCandidate;

    const lightSubset = pixels.slice(pixels.length - percentileTake);
    const lightCandidate: RgbColor = {
      r: lightSubset.reduce((s, v) => s + v.r, 0) / percentileTake,
      g: lightSubset.reduce((s, v) => s + v.g, 0) / percentileTake,
      b: lightSubset.reduce((s, v) => s + v.b, 0) / percentileTake,
    };

    // Second, independent guard: the box's pixels must be cleanly explained
    // by JUST these two colors (each within EXPLAINED_LUM_TOLERANCE of one
    // of the two candidates), via EITHER of two paths -- not a single fixed
    // threshold. This is what tells a genuine two-surface inverted box
    // (solid box + solid ink) apart from an unrelated dark artifact/fill
    // merely overlapping otherwise-ordinary text: there, the box's OWN
    // darkest-percentile pixels still degenerate to the (wrong) sampled
    // background just the same (same-surface-closeness alone can't tell the
    // two apart), but the real text ink sits at a THIRD, intermediate
    // luminance the two-color model doesn't explain.
    //
    // Path A (EXPLAINED_FRACTION_THRESHOLD, 0.9): a strict overall purity
    // bar, kept from this guard's first version.
    //
    // Path B (MIXED_ROW_FRACTION_THRESHOLD): real same-surface cases pulled
    // from a live document measured explainedFraction as low as 0.66 --
    // well under 0.9 -- while the documented "KNOWN LIMITATION" fixture in
    // color-contrast-verification.test.ts measures ~0.79, sitting BETWEEN
    // real cases' 0.66-0.89 range with no gap a single threshold can
    // exploit (confirmed directly: Path A alone left 149 of 203 real
    // same-surface candidates on a live document permanently stuck, unable
    // to ever clear verification). What DOES separate them is spatial, not
    // just proportional: real ink is interleaved with the box color WITHIN
    // the same rows (every row a glyph touches also shows box-color pixels
    // in the letter gaps/margins), while an unrelated artifact's "explained"
    // pixels split into two spatially SEPARATE row ranges (the artifact's
    // own rows vs. different, unrelated exposed-background rows elsewhere
    // in the box) -- confirmed directly against the KNOWN LIMITATION
    // fixture, which measures exactly 0 rows of overlap, vs. real same-
    // surface cases measuring 0.64-1.0. Gated on a lower purity floor
    // (comfortably under the real 0.66 minimum) AND a minimum light-row
    // count (MIN_LIGHT_ROWS_FOR_MIXING) so a mostly-unexplained, largely-
    // noise box can't pass on a few coincidentally-overlapping pixels
    // alone.
    //
    // Geometric BALANCE between the two candidate populations' relative
    // SIZES was tried before landing on row-mixing and does NOT work: ink
    // coverage varies with font/box choice just as much as an artifact's
    // incidental exposed-background area does, so the two overlapped too
    // much on size alone to discriminate by -- row-mixing instead asks
    // WHERE each color sits, not how much of it there is.
    let explainedCount = 0;
    const darkLum = this.getLuminance(darkCandidate.r, darkCandidate.g, darkCandidate.b);
    const lightLum = this.getLuminance(lightCandidate.r, lightCandidate.g, lightCandidate.b);
    const lightRows = new Set<number>();
    const darkRows = new Set<number>();
    for (const p of pixels) {
      const closeToDark = Math.abs(p.lum - darkLum) <= EXPLAINED_LUM_TOLERANCE;
      const closeToLight = Math.abs(p.lum - lightLum) <= EXPLAINED_LUM_TOLERANCE;
      if (closeToDark || closeToLight) explainedCount++;
      if (closeToDark) darkRows.add(p.py);
      if (closeToLight) lightRows.add(p.py);
    }
    const explainedFraction = explainedCount / pixels.length;
    let mixedRows = 0;
    for (const row of lightRows) if (darkRows.has(row)) mixedRows++;
    const mixedRowFraction = lightRows.size > 0 ? mixedRows / lightRows.size : 0;

    const passesStrictPurity = explainedFraction >= EXPLAINED_FRACTION_THRESHOLD;
    // MIN_LIGHT_ROWS_FOR_MIXING guards mixedRowFraction itself: with very
    // few light-explained rows (sparse noise, a stray anti-aliased pixel or
    // two), even ONE of them coincidentally also containing a dark-
    // explained pixel drives the fraction straight to 1.0 on essentially no
    // real evidence -- CodeRabbit review finding on this PR's first
    // version. Requiring a real multi-row spread before trusting the
    // fraction at all matches genuine callout-box text, which spans
    // several pixel rows even at small font sizes.
    const passesRowMixing =
      explainedFraction >= EXPLAINED_FRACTION_FLOOR &&
      lightRows.size >= MIN_LIGHT_ROWS_FOR_MIXING &&
      mixedRowFraction >= MIXED_ROW_FRACTION_THRESHOLD;
    if (!passesStrictPurity && !passesRowMixing) return darkCandidate;

    // Third guard: the light candidate itself must actually BE light.
    // Without it, a box whose artifact/background fully covers the text's
    // bbox (no true page background left exposed anywhere in it) can still
    // pass the guards above with a clean 2-color split -- just between the
    // artifact and the REAL (moderately dark, genuinely low-contrast) text
    // color, not white ink. That real text color, being the "farther" of
    // the two from the (wrong) background, would otherwise still win --
    // and unlike the light-on-dark bug this method targets, a moderately
    // dark "light candidate" paired with the wrong (also dark) background
    // can compute a misleadingly PASSING ratio, silently dropping a
    // genuinely low-contrast (against the true, unsampled background)
    // finding entirely. Every real inverted-box case measured on a live
    // document had a light candidate at or near pure white (lum 1.0, down
    // to ~0.92 for an off-white variant); 0.5 sits with a comfortable
    // margin below that and above the failure case above (lum ~0.32).
    if (lightLum < LIGHT_CANDIDATE_MIN_LUM) return darkCandidate;

    const bgLum = this.getLuminance(background.r, background.g, background.b);
    const darkDistance = Math.abs(darkLum - bgLum);
    const lightDistance = Math.abs(lightLum - bgLum);
    return lightDistance > darkDistance ? lightCandidate : darkCandidate;
  }

  /**
   * Background estimate used only by fix-verification (color-contrast-
   * verification.ts) — sampleAverage's single fixed strip ("5px directly
   * above the text bbox") assumes each line of text sits in isolation over
   * its background. For densely-packed lines (tables, stacked lists,
   * captions) that strip can land on a rule, cell fill, or the *previous*
   * line's ink instead of true background: itemH is derived purely from
   * font size, with no awareness of actual line spacing.
   *
   * Tries candidate patches near the text across MAX_SEARCH_TIERS tiers of
   * increasing distance. Tier 0 is "directly above" and "to the right",
   * both immediately adjacent to the text (typically the same table
   * cell/row) — unchanged from the original, well-reviewed design. Each
   * further tier steps out roughly one more line-height in three
   * directions (above, below, and right), since a *recurring page-template
   * element* (a running head, a section-divider band) can be wider or
   * taller than a single tight probe reaches — the live document this was
   * built against had a case exactly like that: contamination persisted on
   * dozens of pages, wide/tall enough that neither tier 0 candidate, hint
   * or not, ever found true background.
   *
   * From tier 1 on, "above"/"below" are tried BEFORE "right" within each
   * tier — deliberately, not incidentally. A horizontally wide
   * contaminating element keeps every "right" candidate flat no matter how
   * far right the search goes (moving sideways never exits something
   * that's wide throughout), while "above"/"below" can actually exit it by
   * crossing its usually-much-shorter height. Without this ordering, a
   * still-contaminated tier-1 "right" candidate would out-rank a
   * genuinely-clear tier-2 "above" one purely because tier-then-direction
   * iteration reached it first — a real bug this method shipped with
   * initially (found by testing against the actual recurring-band failure,
   * not just the synthetic fixture that motivated adding the extra tiers).
   *
   * Selection is variance-first (true background is comparatively flat;
   * a patch straddling glyph/rule/fill edges is not) but NOT variance-only
   * — an earlier version of this method picked whichever candidate was
   * flattest across all candidates regardless of position, which let a flat
   * *wrong* surface win (e.g. a uniformly-white previous table row beating
   * a uniformly-dark current cell fill, both variance ~0). When multiple
   * candidates are confidently flat, `expectedBackground` — the caller's
   * prior belief about what this text's background should be, typically
   * the ratio detector's own original reading — breaks the tie in favor of
   * whichever flat candidate actually matches it, rather than trusting
   * flatness alone. Without a hint, the nearest-in-priority flat candidate
   * wins (already the safer choice by position).
   *
   * KNOWN LIMITATION: `expectedBackground` only helps when it's actually
   * trustworthy. For a *static* page element (a permanent fill/rule, as
   * opposed to nearby text, which fixes recolor over the course of a
   * batch), the same narrow strip fools detection identically to fix-time
   * verification -- so the hint can itself already be the wrong (fill's)
   * color, and this method has no way to know that from local pixel data
   * alone. That specific case remains unresolved by this method; see the
   * "KNOWN LIMITATION" test in color-contrast-verification.test.ts. It
   * does not appear to be what the live document above actually hit,
   * though (a static fill fooling detection would bias the caller's
   * moderate/extreme color choice toward white, not black, which is what
   * every one of those real failures used) -- more likely an adjacent
   * line's own fix, applied earlier in the same batch, darkened what a
   * later issue's fix-time verification sees relative to what analysis
   * saw before that batch started. That case this method does handle:
   * text contamination is inherently sparse/high-variance, not flat, so
   * variance-based selection already routes around it, and the hint (a
   * pre-batch reading) additionally out-votes a same-batch drift when
   * multiple candidates do end up looking flat.
   *
   * Returns null only when no candidate patch has any in-bounds pixels.
   *
   * `pageRecurrenceCounts`, when supplied (detection only -- see
   * PdfContrastValidator.validatePageContrast/buildSignature; fix-
   * verification never passes this, so its behavior is entirely unchanged),
   * additionally excludes a flat candidate whose position+color signature
   * has already recurred on SUSPECT_PAGE_THRESHOLD+ earlier pages -- a
   * signal a single-page flatness/hint check can't see at all. Unlike
   * flatness or a position/hint match, recurrence across many pages can't
   * be produced by a legitimate one-off background (a table cell's own
   * fill, say) that just happens to be small and flat -- only a genuinely
   * repeating page element does that, which is exactly the KNOWN
   * LIMITATION case above this fixes.
   *
   * `otherTextBoxes`, when supplied, excludes any candidate that
   * geometrically overlaps another known text item's own bounding box --
   * closes a real gap the flatness/tier search alone can't: a same-block
   * neighboring line set in a uniformly-colored (often equally
   * low-contrast) font reads as perfectly *flat* within its own strip --
   * flatness can't distinguish "flat background" from "flat solid-colored
   * text" -- so tiering further out just finds more of the same
   * paragraph's own ink instead of true background. Confirmed on a real
   * document: two lines of a wrapped title only ~23pt apart, sharing one
   * color, each measured its background as *its own* foreground color
   * (fg === bg, ratio exactly 1) -- permanently unverifiable by any
   * fix-time color escalation, since the "background" reading was never
   * anything but the neighboring (also still-flagged) line's own text.
   */
  sampleBackgroundRobust(
    data: Uint8ClampedArray,
    x: number, top: number, itemW: number, itemH: number,
    cw: number, ch: number,
    expectedBackground?: RgbColor,
    pageRecurrenceCounts?: Map<string, number>,
    otherTextBoxes?: Array<{ x: number; y: number; w: number; h: number }>,
    mask?: PixelMask
  ): { color: RgbColor; variance: number; signature: string } | null {
    // Tier 0 keeps its original two-candidate order (above, then right) --
    // this is the well-reviewed PR #513 behavior for the common case and
    // stays unchanged. From tier 1 on, "above"/"below" are pushed BEFORE
    // "right": a horizontally wide contaminating element (the motivating
    // real case for tiers beyond 0) keeps every "right" candidate flat no
    // matter how far right the search goes, since moving sideways never
    // exits something that's wide throughout — only "above"/"below" can
    // actually exit a band by crossing its (usually much shorter) height.
    // Without this, a still-contaminated-but-flat tier-1 "right" candidate
    // would out-rank a genuinely-clear tier-2 "above" one on array order
    // alone, even though the latter is the correct answer.
    const candidates: Array<{ x: number; y: number; w: number; h: number }> = [
      { x, y: top - 5, w: itemW, h: 5 },             // tier 0 above
      { x: x + itemW + 4, y: top, w: 6, h: itemH },  // tier 0 right
    ];
    for (let tier = 1; tier < MAX_SEARCH_TIERS; tier++) {
      candidates.push({ x, y: top - tier * itemH - 5, w: itemW, h: 5 });                  // above
      candidates.push({ x, y: top + itemH + (tier - 1) * itemH + 5, w: itemW, h: 5 });    // below
      candidates.push({ x: x + itemW + 4 + tier * 10, y: top, w: 6, h: itemH });          // right of the run
    }

    const samples = candidates
      .map(c => {
        const s = this.sampleWithVariance(data, c.x, c.y, c.w, c.h, cw, ch, mask);
        return s ? { ...s, signature: this.buildSignature(c.x, c.y, s.color), box: c } : null;
      })
      .filter((s): s is { color: RgbColor; variance: number; signature: string; box: { x: number; y: number; w: number; h: number } } => s !== null);
    if (samples.length === 0) return null;

    // A candidate whose own color is near-white is exempt from the
    // recurrence check below regardless of its recurrence count -- see
    // RECURRENCE_EXEMPT_LUMINANCE's doc comment for the real, live failure
    // this prevents (a page's own plain white background wrongly excluded
    // as "suspected decorative," leaving only a genuine anti-aliasing blend
    // artifact for the fallback to pick). Deliberately not symmetric with
    // near-black -- see that constant's comment.
    const isNearWhite = (color: RgbColor): boolean =>
      this.getLuminance(color.r, color.g, color.b) >= RECURRENCE_EXEMPT_LUMINANCE;

    const isSuspectRecurring = (s: { color: RgbColor; signature: string }): boolean =>
      !isNearWhite(s.color) && (pageRecurrenceCounts?.get(s.signature) ?? 0) >= SUSPECT_PAGE_THRESHOLD;

    const overlapsOtherText = (box: { x: number; y: number; w: number; h: number }): boolean =>
      !!otherTextBoxes?.some(o =>
        box.x < o.x + o.w && box.x + box.w > o.x && box.y < o.y + o.h && box.y + box.h > o.y
      );

    // Suspect-recurring candidates are excluded from consideration entirely
    // -- not just from the "confidently flat" bucket, but from the "least-
    // bad" fallback pool too. A flat-but-suspect candidate would otherwise
    // still win the least-bad reduce on its (low, but untrustworthy)
    // variance alone, silently defeating the whole exclusion. Only fall
    // back to considering suspect candidates when literally nothing else
    // was sampled at all (every candidate on every tier is suspect) --
    // and even then, force the result to read as uncertain (see below),
    // since we specifically know it isn't trustworthy. A candidate
    // overlapping another known text item's own box gets the identical
    // treatment, for the identical reason: it can look confidently flat
    // (a same-colored neighboring line's own fill) while still being
    // exactly the wrong thing to trust as background.
    const nonSuspect = samples.filter(s => !isSuspectRecurring(s) && !overlapsOtherText(s.box));
    const everyCandidateSuspect = nonSuspect.length === 0;
    const consideredPool = everyCandidateSuspect ? samples : nonSuspect;

    // Every candidate is suspect (recurring and/or overlapping other text)
    // AND the one selected below happens to look flat -- force the result
    // to read as uncertain regardless of which path selects it, rather than
    // silently trusting a reading we specifically know is likely a
    // page-template element or another line's own ink, not real background.
    const markUncertain = (
      s: { color: RgbColor; variance: number; signature: string; box: { x: number; y: number; w: number; h: number } }
    ) => (everyCandidateSuspect ? { ...s, variance: Math.max(s.variance, FLAT_VARIANCE_THRESHOLD + 0.001) } : s);

    const flat = consideredPool.filter(s => s.variance <= FLAT_VARIANCE_THRESHOLD);
    if (flat.length === 0) {
      // Nothing confidently flat (and not suspected-recurring, unless every
      // candidate is) anywhere nearby — return the least-bad reading; the
      // caller still flags this uncertain via the same variance threshold,
      // it just needs *a* color to report a ratio for.
      const leastBad = consideredPool.reduce((a, b) => (b.variance < a.variance ? b : a));
      return markUncertain(leastBad);
    }
    if (!expectedBackground) return markUncertain(flat[0]); // priority order above already favors the safer/nearer candidate

    return markUncertain(flat.reduce((best, s) =>
      this.colorDistanceSq(s.color, expectedBackground) < this.colorDistanceSq(best.color, expectedBackground)
        ? s
        : best
    ));
  }

  private colorDistanceSq(a: RgbColor, b: RgbColor): number {
    return (a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2;
  }

  /** Average color plus luminance variance for one rectangular patch. Null if the patch has no in-bounds pixels. */
  private sampleWithVariance(
    data: Uint8ClampedArray,
    x: number, y: number, w: number, h: number,
    cw: number, ch: number,
    mask?: PixelMask
  ): { color: RgbColor; variance: number } | null {
    const pixels: Array<{ lum: number; r: number; g: number; b: number }> = [];
    for (let py = Math.max(0, y); py < Math.min(y + h, ch); py++) {
      for (let px = Math.max(0, x); px < Math.min(x + w, cw); px++) {
        if (isMasked(mask, px, py)) continue;
        const i = (py * cw + px) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        pixels.push({ lum: this.getLuminance(r, g, b), r, g, b });
      }
    }
    if (pixels.length === 0) return null;

    const meanLum = pixels.reduce((s, p) => s + p.lum, 0) / pixels.length;
    const variance = pixels.reduce((s, p) => s + (p.lum - meanLum) ** 2, 0) / pixels.length;
    return {
      color: {
        r: pixels.reduce((s, p) => s + p.r, 0) / pixels.length,
        g: pixels.reduce((s, p) => s + p.g, 0) / pixels.length,
        b: pixels.reduce((s, p) => s + p.b, 0) / pixels.length,
      },
      variance,
    };
  }

  // ─── Public helpers (used by tests and AI analysis) ───────────────────────

  /**
   * Build a top-left-origin boundingBox (unscaled PDF points) for a text item.
   *
   * pdfjs text-item coordinates (transform[4]/[5]) are PDF user space with a
   * BOTTOM-LEFT origin, where transform[5] is the text baseline. The canonical
   * boundingBox uses a TOP-LEFT origin matching the text/structure extractors
   * (text-extractor.service.ts: y = pageHeight - transform[5], height = fontSize).
   * Deliberately uses PDF points — NOT the canvas/RENDER_SCALE values used for
   * pixel sampling.
   *
   * Returns undefined when the text width or page size is unknown, so the box is
   * only attached when every value is a real number.
   */
  computeTextBoundingBox(
    pdfX: number,
    pdfBaselineY: number,
    itemWidth: number | undefined,
    fontSize: number,
    pageWidth: number,
    pageHeight: number,
  ): AuditIssue['boundingBox'] | undefined {
    if (
      !(typeof itemWidth === 'number' && itemWidth > 0) ||
      !(fontSize > 0) ||
      !(pageWidth > 0) ||
      !(pageHeight > 0)
    ) {
      return undefined;
    }
    return {
      x: pdfX,
      y: pageHeight - pdfBaselineY,
      width: itemWidth,
      height: fontSize,
      pageWidth,
      pageHeight,
    };
  }

  calculateContrastRatio(color1: RgbColor, color2: RgbColor): number {
    const l1 = this.getLuminance(color1.r, color1.g, color1.b);
    const l2 = this.getLuminance(color2.r, color2.g, color2.b);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
  }

  /**
   * Heuristic: pdf.js derives fontFamily from the embedded font's actual PostScript
   * name when it can't map to a generic family, so a genuinely bold-named font often
   * surfaces "Bold" there. Not exhaustive (synthetic/visual bolding without a
   * bold-named font resource won't be caught), but real signal — not always false.
   */
  detectBold(fontFamily: string | undefined): boolean {
    return /bold/i.test(fontFamily ?? '');
  }

  getLuminance(r: number, g: number, b: number): number {
    const [rs, gs, bs] = [r, g, b].map(c => this.srgbToLinear(c));
    return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
  }

  private srgbToLinear(channel8bit: number): number {
    const val = channel8bit / 255;
    return val <= 0.03928 ? val / 12.92 : Math.pow((val + 0.055) / 1.055, 2.4);
  }

  isLargeText(fontSize: number, isBold: boolean): boolean {
    return fontSize >= 18 || (fontSize >= 14 && isBold);
  }

  hexToRgb(hex: string): RgbColor {
    const clean = hex.replace(/^#/, '');
    return {
      r: parseInt(clean.substring(0, 2), 16),
      g: parseInt(clean.substring(2, 4), 16),
      b: parseInt(clean.substring(4, 6), 16),
    };
  }

  rgbToHex(rgb: RgbColor): string {
    const toHex = (n: number) => {
      const hex = Math.round(n).toString(16);
      return hex.length === 1 ? '0' + hex : hex;
    };
    return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`;
  }
}

export const pdfContrastValidator = new PdfContrastValidator();

/**
 * The worker-thread-callable form of Stage A's per-page render+extract
 * (item 4 of the 2026-12-02 build sequence). Takes a single-page-extracted
 * buffer (see PdfContrastValidator.extractSinglePageBuffer) instead of the
 * whole shared pdfjsDoc/pdfLibDoc -- builds its OWN fresh pdfjs AND pd-lib
 * documents from that one small buffer, so it has no shared state with
 * the main thread at all and is safe to call from
 * color-contrast-render.worker.ts. Reuses PdfContrastValidator's own
 * (pure, stateless) findArtifactTextItemIndices/computeItemCanvasBox/
 * textItemFontSize via the already-exported singleton, rather than
 * duplicating them.
 *
 * `page` is the ORIGINAL page's own metadata (pageNumber, content, etc.)
 * -- passed straight through to the returned ContrastPageRenderResult
 * unchanged; only the single-page buffer's own internal page number is
 * always 1 (a single-page extraction has exactly one page).
 */
export async function renderPageForContrastFromBuffer(
  singlePageBuffer: Buffer,
  page: PdfParseResult['pages'][0]
): Promise<ContrastPageRenderResult> {
  let pdfjsDoc: pdfjsLib.PDFDocumentProxy | null = null;
  try {
    pdfjsDoc = await pdfjsLib.getDocument({ data: new Uint8Array(singlePageBuffer), ...PDFJS_LOAD_OPTIONS }).promise;
    const pdfjsPage = await pdfjsDoc.getPage(1);
    try {
      const viewport = pdfjsPage.getViewport({ scale: RENDER_SCALE });

      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const ctx = canvas.getContext('2d');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await pdfjsPage.render({ canvas: canvas as any, canvasContext: ctx as any, viewport }).promise;

      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const { data } = imgData;
      const cw = canvas.width;
      const ch = canvas.height;

      const textContent = await pdfjsPage.getTextContent({ includeMarkedContent: true });
      const styles = textContent.styles as Record<string, { fontFamily?: string }> | undefined;
      const artifactTextItemIndices = pdfContrastValidator.findArtifactTextItemIndices(textContent.items);

      const allItemBoxes: Array<{ x: number; y: number; w: number; h: number } | null> = [];
      {
        let boxItemIndex = -1;
        for (const rawItem of textContent.items) {
          if (!('str' in rawItem)) continue;
          boxItemIndex++;
          if (artifactTextItemIndices.has(boxItemIndex)) { allItemBoxes.push(null); continue; }
          const it = rawItem as { transform: number[]; width?: number };
          const itFontSize = pdfContrastValidator.textItemFontSize(it.transform);
          allItemBoxes.push(pdfContrastValidator.computeItemCanvasBox(it.transform, it.width ?? 40, itFontSize, viewport.transform));
        }
      }

      // Same single buffer, parsed again via pd-lib -- cheap for a
      // one-page document, and keeps this function's only input a single
      // plain Buffer (no second, separately-extracted argument to keep in
      // sync with the pdfjs one above).
      let contentStream: string | null = null;
      try {
        const singlePageLibDoc = await PDFDocument.load(singlePageBuffer);
        contentStream = decodePageContent(singlePageLibDoc, 1);
      } catch {
        contentStream = null; // scorePageContrast's isClippedOut falls back to "never clipped"
      }

      // Contrast by page colours, per text item (contrast-stream-measure.ts).
      // Upright text on an unrotated page only: the stream's run anchors are
      // matched to items axis-aligned. Never fails the page: on any error the
      // pixel measurement alone stands.
      let streamContrast: Array<StreamContrast | null> | undefined;
      if (contentStream !== null && page.rotation === 0) {
        try {
          const ops = await pdfjsPage.getOperatorList();
          const boxes: Array<StreamItemBox | null> = [];
          for (const rawItem of textContent.items) {
            if (!('str' in rawItem)) continue;
            const it = rawItem as { str?: string; transform: number[]; width?: number };
            const t = it.transform;
            const upright = Math.abs(t[1]) < 1e-6 && Math.abs(t[2]) < 1e-6 && t[0] > 0 && t[3] > 0;
            const fs = pdfContrastValidator.textItemFontSize(t);
            boxes.push(upright && typeof it.width === 'number' && it.width > 0 && fs > 0
              ? { x: t[4], baselineY: t[5], width: it.width, height: fs, text: it.str }
              : null);
          }
          streamContrast = measureItemsByStream(
            contentStream,
            { fnArray: Array.from(ops.fnArray), argsArray: ops.argsArray as unknown[] },
            boxes,
          );
        } catch (err) {
          logger.debug(
            `[PdfContrastValidator] Page ${page.pageNumber}: page-colour contrast unavailable (non-fatal): ` +
            (err instanceof Error ? err.message : String(err))
          );
          streamContrast = undefined;
        }
      }

      return {
        page,
        data,
        cw,
        ch,
        textItems: textContent.items,
        styles,
        artifactTextItemIndices,
        allItemBoxes,
        viewportTransform: viewport.transform,
        contentStream,
        streamContrast,
      };
    } finally {
      try {
        await pdfjsPage.cleanup();
      } catch (cleanupErr) {
        logger.debug(
          `[PdfContrastValidator] Page ${page.pageNumber} cleanup failed (non-fatal): ` +
          (cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr))
        );
      }
    }
  } finally {
    if (pdfjsDoc) {
      try {
        await pdfjsDoc.destroy();
      } catch (err) {
        // Same destroySafely discipline as color-contrast-verification.ts
        // -- a destroy() failure must never override the result the try
        // block above already computed.
        logger.warn(
          `[PdfContrastValidator] Page ${page.pageNumber}: pdfjsDoc.destroy() failed (non-fatal, already-computed result is unaffected): ` +
          (err instanceof Error ? err.message : String(err))
        );
      }
    }
  }
}
