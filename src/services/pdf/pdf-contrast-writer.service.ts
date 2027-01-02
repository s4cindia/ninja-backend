/**
 * PDF Contrast Writer Service
 *
 * Phase B2 of the color-contrast automation plan (B0: color-correction math,
 * B1: content-stream text-run correlation — both already shipped). This is
 * the actual write: recolors the located text run's fill color.
 *
 * A `BT…ET` text object commonly holds many runs (one per line of a
 * paragraph, each preceded by its own `Td`/`T*`/`Tm`). Phase B1 correlates
 * against the individual run, not the whole object — so a run's span often
 * sits *inside* a text object rather than spanning it. That rules out
 * wrapping the run in `q/<color>/Q`: `q`/`Q` are not legal inside `BT…ET`
 * (PDF32000-1:2008 Annex A) at all, whole-object or not. Instead this always
 * does the same two things, regardless of whether the run carries its own
 * color op:
 *
 * 1. **Apply** — if Phase B1 found exactly one internal fill-color op within
 *    the run's own span (the common case — a dedicated op right before the
 *    run's show op), replace that operator's value directly. Otherwise
 *    (color inherited from outside the run) insert a new fill-color op right
 *    before the run's start.
 * 2. **Restore** — right after the run's last show op, re-emit the
 *    ORIGINAL fill-colour state at that point, verbatim and in its own
 *    colour space (`fillColorStateOpsAt`: e.g. `0 0 0 0 k`, or `/CS0 cs 1
 *    scn`). Fill-colour state persists across positioning ops and text
 *    objects, so every later paint operator then sees exactly the colour it
 *    saw before the fix. Restoring a colour derived from BEFORE the run is
 *    wrong whenever the run's own span holds the op later runs inherit (a
 *    text object that sets its colour once, at its start): that recoloured
 *    every later run to whatever preceded the text object, typically the
 *    band fill drawn just before it.
 *
 * Every splice passes a guard first (`fillColorsUnchangedOutside`): no paint
 * operator outside the run may change its effective fill colour, or the
 * splice is rejected and nothing is written.
 *
 * (Two or more internal fill ops within the run's own span is genuinely
 * ambiguous — Phase B1 already refuses to match in that case.)
 *
 * The fix colour is written in the text's own colour space where that space
 * can express it (`formatFillColorOp`: `k` for CMYK text, `g` for neutral
 * gray), else `rg`; the extreme escalation is always pure black or white in
 * `rg`, exact in every viewer.
 *
 * Text on a solid, opaque, non-white fill (a table header band, a shaded
 * cell; `findSolidBackgroundUnder`) is fixed by text colour only, judged on
 * the fill colours, never with a backplate (`fixOnSolidFill`).
 *
 * Verifies its own work rather than trusting the theoretical WCAG math: a
 * real audit→apply→re-audit round trip showed that for small/thin text,
 * PdfContrastValidator's pixel sampling reads noticeably lighter than the
 * true fill color (anti-aliased edge pixels dominate the sample), enough
 * that a mathematically-correct moderate correction can still measure as
 * failing. So after writing, this re-renders the region (color-contrast-
 * verification.ts, using the exact same sampling the validator uses to
 * detect issues) and checks the real measured ratio. If it doesn't verify,
 * escalates once to the extreme (pure black or white — confirmed to measure
 * correctly regardless of font size) and re-verifies; only reports success
 * once independently confirmed, fails cleanly if even the extreme doesn't
 * verify.
 *
 * Every failure mode bails to `success: false` rather than guessing — this
 * is the first content-stream *write* in the codebase (everything else
 * writes structure-tree tags or metadata), so this stays conservative.
 */

import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRawStream, PDFNumber, PDFString, PDFHexString } from 'pdf-lib';
import { AuditIssue } from '../audit/base-audit.service';
import { logger } from '../../lib/logger';
import { decodePageContent, writePageContent } from './pdf-content-stream-io';
import { locateTextRun, locateTextRunsForPage, locateEnclosingTextObject, findPrecedingColor, findSiblingRuns, deviceComponentsToRgb, fillColorStateOpsAt, fillColorOpKindAt, fillColorsUnchangedOutside, textShowOpStarts, findRunsInItemBox, findRunsInItemBoxes, textRenderModesInRange, textMatricesOverRun, findLabelLines, mergeLabelSpan, LABEL_MAX_LINES, type LabelLine, type TextRunMatch, type PageContrastTarget, type DeviceColorKind } from './contrast-content-stream';
import { computeCompliantColor, contrastRatioOfHex } from './color-contrast-correction';
import { findSolidBackgroundInOperatorList, operatorListOf, pdfjsRenderedFillRgb, textShowFillColors, textItemsOf, type PageOperatorList, type PageTextItem } from './contrast-solid-background';
import { verifyContrastInRegion, verifyBackplateContrast, measureAgainstSurroundings, type SurroundingsMeasurement } from './color-contrast-verification';
import { computeBackplateRect, spliceBackplate, findPrecedingBackplate, backplateCoversRun, backplateRefusal, type BackplateNeighbour } from './pdf-contrast-backplate';
import { BUSY_VARIANCE_THRESHOLD } from './validators/pdf-contrast.validator';
import { decodeStreamBytes } from './image-extractor.service';
import { evaluatePostScriptFunction } from './postscript-function-evaluator';
import type { FixResult } from './pdf-structure-writer.service';

// Independent safety gate — enforced here regardless of what a caller (the
// AI-analysis pipeline, Phase B3) checks before even offering this as a
// suggestion. Matches the confidence bar Phase B3 is planned to require for
// apply-to-pdf eligibility, but this module doesn't trust callers to have
// applied it correctly. Exported so any OTHER writer that also calls
// locateTextRun and mutates the matched span (e.g.
// pdf-structure-writer.service.ts's fixInvisibleTextArtifact) enforces the
// exact same bar, rather than risking a duplicated, silently-drifting copy.
export const MIN_APPLY_CONFIDENCE = 0.80;

// 21:1 is the theoretical maximum WCAG contrast ratio (pure black vs pure
// white) — no fg/bg pair can reach it via a moderate lightness adjustment,
// so passing it as the target forces computeCompliantColor's own black/white
// fallback path. Reused here rather than re-deriving "which extreme is
// better against this background" independently.
// Exported so pdf-contrast-backplate.ts can request the same theoretical-
// maximum ratio when computing a backplate color against the original text
// foreground — same rationale as this constant's own use below (forces
// computeCompliantColor's black/white fallback path).
export const EXTREME_TARGET_RATIO = 21;

// Exported for pdf-contrast-backplate.ts — single source of truth for the
// hex -> unit-RGB conversion the `rg` operator needs.
export function hexToUnitRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '');
  const round4 = (n: number) => Math.round(n * 10000) / 10000;
  return [
    round4(parseInt(clean.substring(0, 2), 16) / 255),
    round4(parseInt(clean.substring(2, 4), 16) / 255),
    round4(parseInt(clean.substring(4, 6), 16) / 255),
  ];
}

// Inverse of hexToUnitRgb — needed to feed originalRgb (the text run's own
// TRUE color, from findPrecedingColor) into computeCompliantColor, which
// takes hex strings. See the backplate color computation below for why
// this must be the run's real color, not cd.foreground.
function unitRgbToHex([r, g, b]: [number, number, number]): string {
  const toByte = (n: number) => Math.max(0, Math.min(255, Math.round(n * 255))).toString(16).padStart(2, '0');
  return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

// A run's own TRUE displayed color, deriving from what's actually in the
// content stream rather than any caller-supplied estimate — same priority
// order as the backplate tier's own trueTextRgb computation (see
// fixOneRun's own doc comment): restoreColorOverride (already-correct
// "true final color" for a multi-op run, when the caller's own batch
// resolution populated it) > this run's single internal fill op, evaluated
// just PAST it so findPrecedingColor picks it up as current > the ambient
// color in effect before the run starts, when it sets no color of its own.
export function trueColorOfRun(content: string, run: TextRunMatch): [number, number, number] | null {
  if (run.restoreColorOverride) return run.restoreColorOverride;
  if (run.internalFillColorOp) return findPrecedingColor(content, run.internalFillColorOp.end);
  return findPrecedingColor(content, run.start);
}

// True when `trueColor` genuinely fails to clear `cd.requiredRatio` against
// `cd.background` — i.e. there's a REAL defect here, not just what the
// audit's own (possibly wrong) cd.foreground estimate claims. Reuses
// computeCompliantColor's own "already compliant" signal (direction:
// 'none' when the color already clears the target with its own safety
// margin) rather than re-deriving contrast-ratio math a second time.
export function genuinelyFailsContrast(
  trueColor: [number, number, number],
  cd: NonNullable<AuditIssue['contrastData']>
): boolean {
  return computeCompliantColor(unitRgbToHex(trueColor), cd.background, cd.requiredRatio).direction !== 'none';
}

function colorDistance(a: [number, number, number], b: [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

// Same distance metric and threshold pdf-contrast.validator.ts's own
// sampleDark uses to decide a sampled foreground is too close to the
// background to trust (SAME_SURFACE_COLOR_DISTANCE = 30, on a 0-255 byte
// scale) -- reused here, converted to this file's 0-1 unit-RGB scale, as
// the bar for "the audit's own cd.foreground doesn't actually match what's
// really in the matched run." That's a real, structural signal this run's
// detection was unreliable (the same same-surface sampling failure, or
// pdfjs's own item-level color blending across multiple content-stream
// segments), not a coincidence -- see findSiblingRuns' own doc comment.
const DETECTION_MISMATCH_THRESHOLD = 30 / 255;

// Headroom over the required ratio when a fix on a solid fill is judged on
// fill colours (fixOnSolidFill): other viewers convert CMYK a little
// differently from pdfjs.
const SOLID_FILL_RATIO_MARGIN = 0.1;

// fixOnSolidFill's rendered check: how much closer to the fix colour the
// flagged text's sample must get after the write (unit RGB distance).
const SAMPLE_MOVE_MIN = 4 / 255;

/**
 * Prefix of the reason recorded when text the audit flagged already meets
 * the required ratio against the solid fill it sits on, by the fill colours
 * themselves: probably a detection false positive (the pixel sampler read
 * small text lighter than it is). Nothing is changed, and the issue is not
 * closed: the apply loop leaves it for manual review with this reason (the
 * ratio and both colours), counted apart from other declines, so no error in
 * the colour computation can make a real failure disappear.
 */
export const CONTRAST_DETECTION_FALSE_POSITIVE_MARKER = "Ninja's colour computation says this passes; audit disagrees. Check visually.";
/** A text region's darkest-ink colour as sampled from a render. */
interface TextInkSample { rgb: [number, number, number]; foreground: string; ratio: number }

export const isContrastDetectionFalsePositive = (reason: string | undefined): boolean =>
  reason?.startsWith(CONTRAST_DETECTION_FALSE_POSITIVE_MARKER) ?? false;

/**
 * Prefix of the reason recorded when a fix was written but made the text
 * contrast LESS with what is actually around it on the rendered page
 * (fixOneRun's damage guard), so it was reverted. The audit's background
 * estimate can be wrong -- dark body text next to a photo, with the photo
 * read as its background -- and a fix computed against it lightens text
 * that sits on white. The issue stays open for manual review.
 */
export const CONTRAST_FIX_DAMAGE_MARKER = 'Contrast fix reverted, it lowered contrast against the text\'s real surroundings';

/**
 * Reason prefix when a label drawn in several pieces (fixLabel) was not
 * recoloured: its pieces could not be joined into one span, or a piece did
 * not verify on its own after the fix (which is then reverted). Nothing is
 * left recoloured in part, and the issue is held for manual review, like a
 * damage-guard revert.
 */
export const CONTRAST_LABEL_REVIEW_MARKER = 'Contrast fix held for review: the label\'s text pieces could not all be recoloured and verified together';

/**
 * Whether the damage guard reverted the flagged text's own fix (the reason
 * carries CONTRAST_FIX_DAMAGE_MARKER anywhere, as it does when it is passed
 * up from one run of a multi-run item), or a multi-piece label was held
 * (CONTRAST_LABEL_REVIEW_MARKER). The issue is then held for manual review,
 * never reported as fixed, even if neighbouring runs were recoloured.
 */
export const isContrastFixRevertedForReview = (reason: string | undefined): boolean =>
  !!reason && (reason.includes(CONTRAST_FIX_DAMAGE_MARKER) || reason.includes(CONTRAST_LABEL_REVIEW_MARKER));

/**
 * Prefix of the reason when the fix was written but the check after it could
 * not be made (the render failed) though the one before it could: the fix is
 * reverted rather than kept unchecked, and the issue stays open for manual
 * review.
 */
export const CONTRAST_FIX_UNCHECKED_MARKER = 'Contrast fix reverted, its result could not be checked against the text\'s real surroundings';

// How much lower (absolute, or relative to the before value, whichever is
// larger) the after-fix measurement against the real surroundings may be
// before the damage guard treats it as worse: absorbs rendering noise.
const DAMAGE_RATIO_TOLERANCE_ABS = 0.1;
const DAMAGE_RATIO_TOLERANCE_REL = 0.05;

/**
 * Per-page pdfjs operator lists for the solid-fill check, cached for the
 * life of one PDFDocument (one apply round loads its own), with the page
 * content they were read from. For backgrounds an entry stays valid across
 * the round: contrast fixes change only text colours (the splice guard
 * rejects anything else) and other fixers only add marked-content or
 * structure, never fills; the one exception, a backplate this writer
 * draws, drops the page's entry. For a text run's own colour the entry is
 * used only while that run's colour state is unchanged since it was read
 * (renderedTextColor re-reads otherwise).
 */
interface PageOperatorEntry { ops: PageOperatorList | null; content: string | null }
const pageOperatorListCache = new WeakMap<PDFDocument, Map<number, PageOperatorEntry>>();
// Each page's pdfjs text items, for clipping a backplate to the text around
// it (computeBackplateRect). Fixes recolour text and add backplates, which
// move no text, so an entry stays valid for the document's lifetime.
const pageTextItemCache = new WeakMap<PDFDocument, Map<number, PageTextItem[] | null>>();

/**
 * Pure string splice implementing the class doc comment's apply+restore
 * strategy for one run. `run` is the run's own [start,end) span;
 * `internalOp`, when present, is Phase B1's located fill-color op within
 * that span (undefined when the run has none of its own). `newColorOp` is
 * the fix colour as operator text (formatFillColorOp); `restoreOps` is the
 * operator text re-emitted right after the run -- the original colour state
 * at that point (fillColorStateOpsAt), verbatim. Splices are applied
 * right-to-left (restore first, then apply) so the apply-side offsets stay
 * valid regardless of the restore insertion's length.
 *
 * `q`/`Q` bracketing was tried here and reverted (Codex + this file's own
 * class doc comment both independently caught it): `q`/`Q` are not legal
 * inside a `BT…ET` text object at all, whole-object or not (PDF32000-1:2008
 * Annex A) -- pdfjs-dist tolerates it silently, which is exactly why a
 * pdfjs-based re-audit didn't catch the spec violation, but a stricter
 * reader or validator could reject or ignore the malformed stream. An
 * explicit restore colour op (this function's original, and current,
 * design) is legal inside BT/ET; the REAL bug this was chasing was never
 * the mechanism, it was the VALUE -- see findPrecedingColor.
 *
 * The restore lands at `run.lastShowEnd` (falling back to `run.end` when
 * absent, e.g. a hand-built `run` in a unit test with no trailing content
 * to distinguish) rather than `run.end` itself: `end` can extend past the
 * run's own last show op to include trailing graphics-state setup for
 * whatever the NEXT run shows (a run only closes on a positioning op, not
 * on "no more shows follow"). Restoring at `end` would fire AFTER that
 * setup and silently override the next run's own intended color instead of
 * restoring this run's — CodeRabbit finding on PR #544, confirmed live: a
 * caption immediately followed by a color change for the next (unrelated)
 * line hit exactly this.
 */
export function spliceColorFix(
  content: string,
  run: { start: number; end: number; lastShowEnd?: number },
  internalOp: { start: number; end: number } | undefined,
  newColorOp: string,
  restoreOps: string
): string {
  const restoreAt = run.lastShowEnd ?? run.end;

  // Leading/trailing \n on every inserted snippet — unlike an operator-span
  // replacement (which reuses whitespace already surrounding the original
  // token), an insertion lands between two tokens that may not have any
  // separator of their own (e.g. right after `BT`), so it must bring both.
  let out = content.slice(0, restoreAt) + `\n${restoreOps}\n` + content.slice(restoreAt);

  out = internalOp
    ? out.slice(0, internalOp.start) + newColorOp + out.slice(internalOp.end)
    : out.slice(0, run.start) + `\n${newColorOp}\n` + out.slice(run.start);

  return out;
}

/**
 * A fill-colour operator for `hex`, in the colour space the original text
 * used where that space can express it exactly: `k` for CMYK text (K-only
 * for a neutral colour), `g` for gray text with a neutral fix colour, else
 * `rg`. Anything else (sc/scn in a Separation, DeviceN, ICC or Indexed
 * space, or no colour op at all) gets `rg`.
 */
export function formatFillColorOp(hex: string, originalOpKind: string | null): string {
  const [r, g, b] = hexToUnitRgb(hex);
  const r4 = (n: number): number => Math.round(n * 10000) / 10000;
  const neutral = Math.abs(r - g) < 1e-4 && Math.abs(g - b) < 1e-4;
  if (originalOpKind === 'k') {
    const k = 1 - Math.max(r, g, b);
    if (k >= 1 - 1e-6) return '0 0 0 1 k';
    const c = neutral ? 0 : (1 - r - k) / (1 - k);
    const m = neutral ? 0 : (1 - g - k) / (1 - k);
    const y = neutral ? 0 : (1 - b - k) / (1 - k);
    return `${r4(c)} ${r4(m)} ${r4(y)} ${r4(k)} k`;
  }
  if (originalOpKind === 'g' && neutral) return `${r4(r)} g`;
  return `${r4(r)} ${r4(g)} ${r4(b)} rg`;
}

/**
 * Resolves color-contrast-fix correlation for a WHOLE batch of issues at
 * once, grouped by page, using locateTextRunsForPage instead of one
 * independent locateTextRun call per issue. This is what actually unlocks
 * the two harder real patterns locateTextRunsForPage handles (a single run
 * with a colored word embedded in otherwise plain text; several separate
 * single-color runs sitting close together) -- both require seeing every
 * issue on a page TOGETHER to structurally confirm an ordinal pairing, so
 * calling fixColorContrast one issue at a time (as applyApprovedSuggestions
 * used to) can never engage that mechanism at all.
 *
 * Skips (leaves absent from the returned map, matching fixColorContrast's
 * own existing per-issue gates so its fallback path re-derives the exact
 * same "unknown"/rotated-page/no-content error) any issue missing
 * pageNumber/boundingBox/contrastData, or on a page whose content stream
 * can't be decoded or that's rotated (locateTextRunsForPage's axis-aligned
 * assumption).
 */
// Real incident, 2026-12-24 (Q1 rerun, 805 pages): this loop decodes and
// fully tokenizes a page's content stream, then runs text-run geometry
// matching, for every page carrying a contrast issue -- all synchronously,
// with no yield point. Called once, upfront, across every contrast issue
// on the whole job (ai-analysis.service.ts), it ran long enough back-to-
// back to starve the worker's own health-check listener (same event loop,
// same process) past ECS's retry budget and get the task replaced -- exit
// code 0, not OOM. Yielding every COLOR_CONTRAST_TARGET_YIELD_EVERY pages
// bounds how much of that work can run as one unbroken stretch, same
// setImmediate idiom already used in ai-analysis.service.ts's apply-phase
// loop (its own 2026-11-28 incident, same root cause, different phase).
const COLOR_CONTRAST_TARGET_YIELD_EVERY = 15;

export async function resolveColorContrastTargets(doc: PDFDocument, issues: AuditIssue[]): Promise<Map<string, TextRunMatch | null>> {
  const result = new Map<string, TextRunMatch | null>();
  const byPage = new Map<number, AuditIssue[]>();
  for (const issue of issues) {
    if (!issue.contrastData || !issue.pageNumber || !issue.boundingBox) continue;
    const list = byPage.get(issue.pageNumber) ?? [];
    list.push(issue);
    byPage.set(issue.pageNumber, list);
  }

  let pagesProcessed = 0;
  for (const [pageNumber, pageIssues] of byPage) {
    let rotation = 0;
    try {
      rotation = doc.getPage(pageNumber - 1).getRotation().angle;
    } catch {
      continue;
    }
    if (rotation !== 0) continue;

    const content = decodePageContent(doc, pageNumber);
    if (content === null) continue;

    const targets: PageContrastTarget[] = pageIssues.map(issue => ({
      id: issue.id,
      x: issue.boundingBox!.x,
      baselineY: issue.boundingBox!.pageHeight - issue.boundingBox!.y,
    }));
    const pageResult = locateTextRunsForPage(content, targets);
    for (const [id, match] of pageResult) result.set(id, match);

    pagesProcessed++;
    if (pagesProcessed % COLOR_CONTRAST_TARGET_YIELD_EVERY === 0) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  return result;
}

// Device-space names that take the same 1/3/4-operand meaning as g/rg/k
// whether reached directly via `cs` or indirected through a CalGray/CalRGB
// wrapper -- the PDF spec defines CalGray/CalRGB as colorimetric refinements
// of DeviceGray/DeviceRGB with an identical operand count/range, so treating
// them as their device equivalent for a best-effort restore (not a
// colorimetrically exact one) is correct, not an approximation like the
// ICCBased case below.
const DEVICE_COLORSPACE_KIND: Record<string, DeviceColorKind> = {
  DeviceGray: 'gray',
  CalGray: 'gray',
  DeviceRGB: 'rgb',
  CalRGB: 'rgb',
  DeviceCMYK: 'cmyk',
};

/**
 * Resolves a /ColorSpace resource name (as set by a content-stream `cs`
 * operator) to the device-color family an sc/scn operand list under it
 * should be interpreted as -- sc/scn's own operand count and meaning depend
 * entirely on the active colorspace (PDF32000-1:2008 §8.6.8), unlike g/rg/k
 * which are self-describing by operator name alone.
 *
 * Real incident, 2026-10-14: ~495 of a single Auto Mode round's apply
 * failures on one document were ALL this exact "untracked colorspace"
 * bail-out in findPrecedingColor. A professionally-typeset PDF (InDesign/
 * Distiller output, which Williams_PDF.pdf is) routinely wraps even plain
 * black body text in a named ICCBased colorspace rather than emitting bare
 * DeviceGray/RGB/CMYK directly, so every `cs`-then-`scn` fill in the whole
 * document was previously unresolvable.
 *
 * Only resolves the cases this module can interpret without a full color-
 * management engine: a direct device-space name (or CalGray/CalRGB, see
 * DEVICE_COLORSPACE_KIND above), or an ICCBased colorspace -- resolved by
 * its stream dict's /N (component count: 1/3/4), the same "ignore the
 * actual ICC profile transform, treat the raw components as the
 * corresponding device space" approximation every practical PDF tool uses
 * for this purpose. This is the real-world case the incident above needed.
 *
 * Deliberately declines (returns null) for every colorspace family that
 * needs more than a components-count lookup to resolve correctly --
 * Indexed (needs the lookup table), Separation/DeviceN (needs evaluating the
 * tint-transform function -- a spot color's tint value is NOT the same
 * thing as a gray level), Lab (needs an L*a*b*->RGB conversion), and Pattern
 * (has no single restorable color at all) -- same "bail rather than guess"
 * discipline as the rest of this file, not a TODO. Also declines (via the
 * outer try/catch) on any malformed/unexpected PDF structure -- pdf-lib's
 * own lookup()/lookupMaybe() throw on a type mismatch rather than returning
 * null, which this treats the same as "can't resolve" rather than letting
 * it propagate and fail the whole apply step.
 */
export function resolveColorSpaceKind(doc: PDFDocument, pageNumber: number, csName: string): DeviceColorKind | null {
  const direct = DEVICE_COLORSPACE_KIND[csName];
  if (direct) return direct;

  try {
    const page = doc.getPage(pageNumber - 1);
    const resources = page.node.Resources();
    if (!resources) return null;
    const colorSpaces = resources.lookup(PDFName.of('ColorSpace'), PDFDict);
    // Every current caller already strips a leading '/' before reaching
    // here (findPrecedingColor's own cs-tracking does `lastOperand.v.slice(1)`
    // -- see contrast-content-stream.ts), so this never fires today. Kept
    // defensive rather than assumed: PDFName.of('/CS0') and PDFName.of('CS0')
    // are NOT the same key, so a future caller passing the raw, slash-
    // prefixed token value would otherwise silently miss every lookup here
    // and in resolveSourceColor below -- confirmed directly against a real
    // document's /Resources /ColorSpace dict while investigating
    // X6.pdf's contrast-139, 2026-11-10.
    const entry = colorSpaces.lookup(PDFName.of(csName.replace(/^\//, '')));

    // decodeText(), not asString()/toString() -- asString() returns the raw
    // encoded form INCLUDING the leading '/' (e.g. "/ICCBased"), which would
    // never match DEVICE_COLORSPACE_KIND's bare keys or the 'ICCBased'
    // literal below.
    if (entry instanceof PDFName) {
      return DEVICE_COLORSPACE_KIND[entry.decodeText()] ?? null;
    }
    if (!(entry instanceof PDFArray) || entry.size() === 0) return null;

    const family = entry.lookup(0, PDFName).decodeText();
    if (family === 'ICCBased') {
      const stream = entry.lookup(1, PDFRawStream);
      const n = stream.dict.lookup(PDFName.of('N'), PDFNumber).asNumber();
      if (n === 1) return 'gray';
      if (n === 3) return 'rgb';
      if (n === 4) return 'cmyk';
      return null;
    }
    return DEVICE_COLORSPACE_KIND[family] ?? null;
  } catch {
    return null;
  }
}

function componentCountForKind(kind: DeviceColorKind): number {
  return kind === 'gray' ? 1 : kind === 'rgb' ? 3 : 4;
}

/**
 * Resolves an INLINE colorspace value -- a bare /Name or a [/Family ...]
 * array embedded directly in a PDF object (not referenced by a Resources
 * key) -- to a device kind. Used for Indexed's own /Base entry and
 * Separation/DeviceN's own alternate-space entry, both of which the spec
 * embeds this way rather than as a Resources lookup, unlike the `cs`-set
 * active colorspace resolveColorSpaceKind itself resolves. Shares
 * DEVICE_COLORSPACE_KIND/ICCBased-N-lookup logic with resolveColorSpaceKind,
 * just without the Resources-dictionary indirection step.
 */
function resolveInlineColorSpaceKind(raw: unknown): DeviceColorKind | null {
  try {
    if (raw instanceof PDFName) {
      return DEVICE_COLORSPACE_KIND[raw.decodeText()] ?? null;
    }
    if (!(raw instanceof PDFArray) || raw.size() === 0) return null;
    const family = raw.lookup(0, PDFName).decodeText();
    if (family === 'ICCBased') {
      const stream = raw.lookup(1, PDFRawStream);
      const n = stream.dict.lookup(PDFName.of('N'), PDFNumber).asNumber();
      if (n === 1) return 'gray';
      if (n === 3) return 'rgb';
      if (n === 4) return 'cmyk';
      return null;
    }
    return DEVICE_COLORSPACE_KIND[family] ?? null;
  } catch {
    return null;
  }
}

/** A PDF /Lookup entry for Indexed is a stream OR a (hex) string -- both legal per spec. */
function decodeLookupBytes(obj: unknown): Uint8Array | null {
  try {
    if (obj instanceof PDFString || obj instanceof PDFHexString) {
      return Uint8Array.from(obj.asBytes());
    }
    if (obj instanceof PDFRawStream) {
      return decodeStreamBytes(obj);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * `nums` is a single lookup index (an Indexed colorspace's sc/scn always
 * takes exactly one operand, PDF32000-1:2008 §8.6.6.3). Reads the base
 * colorspace's own component count worth of bytes out of /Lookup at
 * `index * componentCount`, converts them from 0-255 to unit range, and
 * resolves through deviceComponentsToRgb the same way a device-direct scn
 * would. Declines on an out-of-range index, an unresolvable /Base, or a
 * /Lookup shorter than the index requires -- same bail-rather-than-guess
 * discipline as everything else here.
 */
function resolveIndexedColor(entry: PDFArray, nums: number[]): [number, number, number] | null {
  if (nums.length !== 1) return null;
  const index = Math.round(nums[0]);
  if (index < 0) return null;
  try {
    const baseKind = resolveInlineColorSpaceKind(entry.lookup(1));
    if (!baseKind) return null;
    const hival = entry.lookup(2, PDFNumber).asNumber();
    if (index > hival) return null;
    const bytes = decodeLookupBytes(entry.lookup(3));
    if (!bytes) return null;
    const componentCount = componentCountForKind(baseKind);
    const offset = index * componentCount;
    if (offset + componentCount > bytes.length) return null;
    const components = Array.from(bytes.slice(offset, offset + componentCount)).map(b => b / 255);
    return deviceComponentsToRgb(baseKind, components);
  } catch {
    return null;
  }
}

function pdfNumberArray(dict: PDFDict, key: string): number[] | null {
  try {
    const arr = dict.lookup(PDFName.of(key), PDFArray);
    return Array.from({ length: arr.size() }, (_, i) => arr.lookup(i, PDFNumber).asNumber());
  } catch {
    return null;
  }
}

/**
 * `nums` is the Separation (always 1) or DeviceN (1+) tint value(s) from
 * the content stream's own scn operands. Resolves the tint-transform
 * function's /FunctionType: Type 2 (exponential interpolation) is
 * evaluated directly per PDF32000-1:2008 §7.10.3's own formula -- no
 * interpreter needed. Type 4 (PostScript calculator) delegates to
 * postscript-function-evaluator.ts, confirmed via live incident tracing to
 * be the dominant real-world case (X1.pdf: 377 DeviceN
 * colorspaces, every one of them Type 4). Type 0 (sampled) and Type 3
 * (stitching) are declined -- not observed in any real document yet,
 * explicitly deferred rather than guessed at.
 */
function resolveSeparationOrDeviceNColor(entry: PDFArray, nums: number[]): [number, number, number] | null {
  try {
    const altKind = resolveInlineColorSpaceKind(entry.lookup(2));
    if (!altKind) return null;

    const fnObj = entry.lookup(3);
    const fnDict = fnObj instanceof PDFRawStream ? fnObj.dict : (fnObj as PDFDict);
    const fnType = fnDict.lookup(PDFName.of('FunctionType'), PDFNumber).asNumber();
    const domain = pdfNumberArray(fnDict, 'Domain');
    if (!domain || domain.length !== nums.length * 2) return null;

    let outputs: number[] | null;
    if (fnType === 2) {
      if (nums.length !== 1) return null; // Type 2 is defined as single-input only.
      const exponent = fnDict.lookup(PDFName.of('N'), PDFNumber).asNumber();
      const c0 = pdfNumberArray(fnDict, 'C0') ?? [0];
      const c1 = pdfNumberArray(fnDict, 'C1') ?? [1];
      const x = Math.pow(nums[0], exponent);
      outputs = c0.map((c0v, i) => c0v + x * ((c1[i] ?? 1) - c0v));
    } else if (fnType === 4) {
      if (!(fnObj instanceof PDFRawStream)) return null;
      const bytes = decodeStreamBytes(fnObj);
      if (!bytes) return null;
      const range = pdfNumberArray(fnDict, 'Range');
      if (!range) return null;
      outputs = evaluatePostScriptFunction(Buffer.from(bytes).toString('latin1'), nums, domain, range);
    } else {
      return null;
    }

    if (!outputs || outputs.length !== componentCountForKind(altKind)) return null;
    return deviceComponentsToRgb(altKind, outputs);
  } catch {
    return null;
  }
}

/**
 * The full source-color resolver: device-direct/ICCBased colorspaces
 * resolve via resolveColorSpaceKind exactly as before (fast path, most
 * common case); Indexed/Separation/DeviceN -- previously an unconditional
 * decline -- now resolve through the real colorspace math above. This is
 * what findPrecedingColor's own injected resolver callback should be
 * everywhere in this file (and pdf-structure-writer.service.ts, which reads
 * ambient color the same way) -- resolveColorSpaceKind alone is kept too,
 * unmodified, since it's independently useful (and tested) as a pure
 * "classify this colorspace" step that doesn't need the operand values.
 */
export function resolveSourceColor(
  doc: PDFDocument,
  pageNumber: number,
  csName: string,
  nums: number[]
): [number, number, number] | null {
  const kind = resolveColorSpaceKind(doc, pageNumber, csName);
  if (kind) return deviceComponentsToRgb(kind, nums);

  try {
    const page = doc.getPage(pageNumber - 1);
    const resources = page.node.Resources();
    if (!resources) return null;
    const colorSpaces = resources.lookup(PDFName.of('ColorSpace'), PDFDict);
    // See resolveColorSpaceKind's own identical comment above.
    const entry = colorSpaces.lookup(PDFName.of(csName.replace(/^\//, '')));
    if (!(entry instanceof PDFArray) || entry.size() === 0) return null;
    const family = entry.lookup(0, PDFName).decodeText();

    if (family === 'Indexed') return resolveIndexedColor(entry, nums);
    if (family === 'Separation' || family === 'DeviceN') return resolveSeparationOrDeviceNColor(entry, nums);
    return null;
  } catch {
    return null;
  }
}

type ItemBox = NonNullable<AuditIssue['boundingBox']>;

/** One line of a label fixLabel recoloured: its baseline, horizontal extent, each piece's box, and the backplate drawn, if any. */
interface FixedLabelLine { baselineY: number; x0: number; x1: number; pieces: ItemBox[]; backplateHex: string | null }
interface FixedLabel { lines: FixedLabelLine[] }

export class PdfContrastWriterService {
  // Serializes the two pdf-lib operations that touch a document's own
  // SHARED, MUTABLE `doc.context` object registry -- extractSinglePageBuffer's
  // `copyPages` (reads/traverses it to clone one page) and writePageContent's
  // `context.register`/`page.node.set` (mutates it) -- against every other
  // such operation on the SAME `doc`, when applyPageConcurrency runs several
  // DIFFERENT pages' color-contrast-fix concurrently (ai-analysis.service.ts).
  // Root-caused 2026-12-01 (T3 run2's "Invalid page request" crash):
  // extractSinglePageBuffer's own doc comment already reasoned that a fresh
  // single-page copy has no state shared with `doc` -- true for the COPY's
  // own result, but copyPages still has to READ `doc.context` to produce it,
  // and pdf-lib was never built for that read to be safe while a SIBLING
  // page's writePageContent concurrently registers a new object in that same
  // context (page groups are disjoint in which /Contents stream they rewrite,
  // but not in the shared context each one is registered into). A `doc`
  // mid-mutation when copyPages starts walking it can hand back a malformed
  // single-page buffer -- consistent with pdfjs then computing pagesNumber
  // as something other than 1 for what should always be a valid one-page
  // document, which is exactly the "Invalid page request" bounds check
  // (pdf.mjs's WorkerTransport#getPage) this investigation traced the crash
  // to. Keyed by `doc` (a WeakMap, not one instance-wide lock) so unrelated
  // jobs processed concurrently by this same singleton service never block
  // each other -- only operations on the SAME shared document ever queue.
  // Deliberately does NOT cover verify()'s own pdfjs render/pixel-sampling
  // (color-contrast-verification.ts): that runs against an already-extracted,
  // standalone buffer with no remaining connection to `doc`, so it stays
  // fully parallel across pages -- only the brief copy-or-write step itself
  // is serialized, per the explicit choice to avoid a full-document snapshot
  // per page group (too slow/memory-heavy on a large document).
  private readonly docLocks = new WeakMap<PDFDocument, Promise<void>>();

  /**
   * Runs `fn` after every PRIOR `withDocLock` call for this same `doc` has
   * finished (successfully or not) and before any LATER one starts -- see
   * `docLocks`'s own doc comment for why this exists. A throwing `fn` is
   * still awaited to completion and its rejection still propagates to this
   * call's own caller as normal; the queue itself is never left stuck by it
   * (the `finally` below always releases the next waiter).
   */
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

  /** writePageContent, serialized against this doc's own copyPages calls (see docLocks). */
  private async writeContentLocked(doc: PDFDocument, pageNumber: number, content: string): Promise<void> {
    await this.withDocLock(doc, async () => {
      writePageContent(doc, pageNumber, content);
    });
  }

  /**
   * Rewrites the flagged text's fill color in the PDF content stream so it
   * clears the required WCAG contrast ratio, then verifies the real
   * rendered result and escalates to an extreme color if the first attempt
   * doesn't actually verify (see class doc comment). Recomputes correlation
   * fresh against `doc` (doesn't trust byte offsets computed at analysis
   * time against a possibly-different buffer) — cheap, and safer to reason
   * about.
   *
   * @param preResolvedMatches - see resolveColorContrastTargets's own doc
   *   comment: when a caller batches this across multiple color-contrast
   *   issues (applyApprovedSuggestions always does), the page-level
   *   ordinal-pairing mechanism can only engage when every issue on a page
   *   is resolved TOGETHER, not one at a time. Falls back to the original
   *   single-issue locateTextRun call when omitted (single-suggestion
   *   apply endpoint, no batch to precompute from).
   * @param backplateExclusionRects - a caller-owned, per-page array (top-
   *   left-origin PDF points) this method APPENDS to whenever its own
   *   backplate tier succeeds, and reads from on every call to exclude
   *   earlier-in-this-batch backplates from this issue's own verification
   *   sampling. Pass the SAME array reference across every same-page issue
   *   in a batch (see ai-analysis.service.ts's color-contrast-fix dispatch)
   *   -- omit only for a genuinely single, unbatched apply, where no sibling
   *   backplate could exist yet. See verifyContrastInRegion's own
   *   extraExcludeRects doc comment for the real, live-reproduced failure
   *   this prevents.
   */
  async fixColorContrast(
    doc: PDFDocument,
    issue: AuditIssue,
    preResolvedMatches?: Map<string, TextRunMatch | null>,
    backplateExclusionRects?: Array<{ x: number; y: number; width: number; height: number }>,
  ): Promise<FixResult> {
    return this.fixContrastIssue(doc, issue, preResolvedMatches, backplateExclusionRects, false);
  }

  /** fixColorContrast; with `skipLabel`, without fixLabel (its fallback to the single-run path). */
  private async fixContrastIssue(
    doc: PDFDocument,
    issue: AuditIssue,
    preResolvedMatches: Map<string, TextRunMatch | null> | undefined,
    backplateExclusionRects: Array<{ x: number; y: number; width: number; height: number }> | undefined,
    skipLabel: boolean,
  ): Promise<FixResult> {
    const cd = issue.contrastData;
    if (!cd) {
      // The suggestion-generation gate (ai-analysis.service.ts) never
      // offers color-contrast-fix for an issue without contrastData in the
      // first place, so reaching this with no contrastData means the
      // CACHED suggestion's issueId/fingerprint has since been reassigned,
      // by an intervening re-audit, to a genuinely different finding that
      // this time has none -- a stale suggestion, not a new defect. Worded
      // to match the apply-failure classifier's "likely_resolved" pattern
      // (apply-failure-classification.ts's "no longer matches" rule)
      // rather than its generic "needs investigation" catch-all, since
      // the real, actionable takeaway is "re-run AI Analysis", not "go
      // read the code".
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue has no contrastData -- the finding this issue id now resolves to no longer matches what this suggestion was generated from (a re-audit likely reassigned it to a different finding); re-running AI Analysis will generate a fresh suggestion for what is actually here now' };
    }
    if (!issue.pageNumber || !issue.boundingBox) {
      return { issueId: issue.id, success: false, before: 'unknown', after: 'unknown', error: 'Issue is missing pageNumber or boundingBox' };
    }
    const pageNumber = issue.pageNumber;
    const boundingBox = issue.boundingBox;

    const before = `${cd.foreground} on ${cd.background} (${cd.ratio}:1)`;

    let rotation = 0;
    try {
      rotation = doc.getPage(pageNumber - 1).getRotation().angle;
    } catch {
      return { issueId: issue.id, success: false, before, after: 'unknown', error: `Page ${pageNumber} not found` };
    }
    if (rotation !== 0) {
      return { issueId: issue.id, success: false, before, after: 'unknown', error: 'Cannot correlate on a rotated page (axis-aligned assumption)' };
    }

    const content = decodePageContent(doc, pageNumber);
    if (content === null) {
      return { issueId: issue.id, success: false, before, after: 'unknown', error: 'Could not decode page content stream' };
    }

    // A line of a label an earlier fix in this batch recoloured whole
    // (fixLabel): reported from its own pieces, never fixed again.
    const fixedLine = this.fixedLabelLineAt(doc, pageNumber, boundingBox);
    if (fixedLine) return this.reportFixedLabelLine(issue.id, doc, pageNumber, fixedLine, cd, before, backplateExclusionRects);

    const target = { x: boundingBox.x, baselineY: boundingBox.pageHeight - boundingBox.y };
    const match = preResolvedMatches
      ? (preResolvedMatches.get(issue.id) ?? null)
      : locateTextRun(content, target);

    if (!match || match.ambiguous || match.confidence < MIN_APPLY_CONFIDENCE) {
      const reason = match
        ? `confidence ${match.confidence}${match.ambiguous ? ', ambiguous' : ''}`
        : 'no candidate within tolerance';
      return {
        issueId: issue.id,
        success: false,
        before,
        after: 'unknown',
        error: `Could not confidently locate the flagged text in the content stream (${reason})`,
      };
    }

    // An item on a solid fill that the stream draws as several runs: judged
    // and fixed as a whole (fixItemRunsOnSolidFill).
    const itemResult = await this.fixItemRunsOnSolidFill(issue.id, doc, pageNumber, content, match, boundingBox, cd, before, backplateExclusionRects);
    if (itemResult) return itemResult;

    // A label drawn in several pieces (split within a line, or over several
    // lines) over a background that is not one solid fill: recoloured whole
    // or not at all (fixLabel).
    const labelResult = skipLabel
      ? null
      : await this.fixLabel(
        issue.id, doc, pageNumber, content, match, boundingBox, cd, before, backplateExclusionRects,
        () => this.fixContrastIssue(doc, issue, preResolvedMatches, backplateExclusionRects, true),
      );
    if (labelResult) return labelResult;

    // Try the existing, unchanged single-run escalation (moderate ->
    // extreme -> backplate) against the audit-matched position FIRST --
    // fixOneRun below is byte-for-byte the same logic this file always
    // had. Every existing success path, including the backplate tier's
    // own trueTextRgb-based color computation (PR #596), stays completely
    // unchanged and gets zero exposure to the sibling logic below.
    const exclusionsAtStart = backplateExclusionRects?.length ?? 0;
    const primaryResult = await this.fixOneRun(issue.id, doc, pageNumber, match, boundingBox, cd, before, backplateExclusionRects);

    // A run located by POSITION isn't always the one that's actually
    // low-contrast. pdfjs's own text-item merging coalesces adjacent
    // same-line Tj/TJ calls into ONE logical item for detection purposes,
    // regardless of internal content-stream color-operator boundaries
    // between them -- confirmed live on T2.pdf: a "8 749 47"
    // table cell (near-white "8" then genuinely low-contrast black
    // "749"/"47") is one pdfjs item, and the validator's own pixel
    // sampling across that whole item's bbox produces one meaningless
    // BLENDED cd.foreground (#262626, matching neither segment's real
    // color). The audit's own target position always anchors to the FIRST
    // segment, which locateTextRun then correctly, unambiguously finds as
    // its OWN narrow run (a Td between "8" and "749" already ends the run
    // right there, by this module's own run-boundary rules) -- but that
    // segment usually isn't the one with the real defect.
    //
    // Whether to ALSO check sibling runs for that kind of hidden defect:
    // only when cd.foreground doesn't actually match what's really in the
    // matched run (trueColorOfRun, evaluated against the ORIGINAL,
    // pre-fix content -- not primaryResult's own possibly-mutated state).
    // That mismatch is the real, structural signal detection was
    // unreliable for this run. When it DOES match, primaryResult above --
    // success or failure -- is already trustworthy on its own terms;
    // skip the extra decode/find/check work for the overwhelming majority
    // of runs where detection was accurate, rather than adding risk or
    // cost for no benefit.
    const matchTrueColor = trueColorOfRun(content, match);
    const detectionUnreliableForThisRun =
      matchTrueColor !== null &&
      colorDistance(matchTrueColor, hexToUnitRgb(cd.foreground)) >= DETECTION_MISMATCH_THRESHOLD;

    // Temporary diagnostic (2026-11-07): only fires when the primary,
    // position-matched run already failed verification -- i.e. exactly the
    // case this file's own sibling-check mechanism exists to rescue.
    // Real incident: issue contrast-1 on T1
    // page 155 ("Po" + "ssible solutions" merged into one pdfjs item, the
    // matched run landing on the already-black "Po" prefix) failed outright
    // with no indication of whether this check ever ran or why it didn't
    // reach the genuinely-failing sibling. Remove once that's confirmed one
    // way or the other.
    if (!primaryResult.success) {
      logger.info(
        `[ContrastWriter][DIAG] issue=${issue.id} page=${pageNumber} primary match failed ` +
        `(${primaryResult.error}) -- matchStart=${match.start} matchSlice=${JSON.stringify(content.slice(match.start, Math.min(match.end, match.start + 40)))} ` +
        `matchTrueColor=${JSON.stringify(matchTrueColor)} ` +
        `cd.foreground=${cd.foreground} cd.background=${cd.background} cd.requiredRatio=${cd.requiredRatio} ` +
        `detectionUnreliableForThisRun=${detectionUnreliableForThisRun}`
      );
    }

    if (!detectionUnreliableForThisRun) {
      return primaryResult;
    }

    // Detection looks unreliable for this run -- check siblings in the
    // same text object for a genuine, independently-verifiable defect the
    // audit's own blending hid, in ADDITION to (never instead of)
    // primaryResult above. Re-resolves siblings FRESH before each fix
    // attempt (never a single precomputed list) so a successful fix's own
    // byte-offset shift never leaves a later attempt using stale
    // positions -- the same discipline pagesRewrittenSincePreResolve
    // enforces at the batch level (PR #563), applied here within a single
    // issue's own multi-segment fix. A sibling already fixed in a prior
    // iteration naturally stops appearing as "genuinely failing" on the
    // next re-scan (its true color changed), so no separate already-fixed
    // tracking is needed either.
    const fixedDescriptions: string[] = [];
    let refusedSiblingError: string | undefined;
    const MAX_SIBLING_FIX_ATTEMPTS = 8;
    for (let attempt = 0; attempt < MAX_SIBLING_FIX_ATTEMPTS; attempt++) {
      const freshContent = decodePageContent(doc, pageNumber);
      if (freshContent === null) break;
      const siblings = findSiblingRuns(freshContent, match, MAX_SIBLING_FIX_ATTEMPTS);
      const nextFailingIndex = siblings.findIndex(sibling => {
        const trueColor = trueColorOfRun(freshContent, sibling);
        return trueColor !== null && genuinelyFailsContrast(trueColor, cd);
      });
      logger.info(
        `[ContrastWriter][DIAG] issue=${issue.id} page=${pageNumber} sibling attempt ${attempt}: ` +
        `candidates=${JSON.stringify(siblings.map(s => ({
          start: s.start,
          slice: freshContent.slice(s.start, Math.min(s.end, s.start + 30)),
          trueColor: trueColorOfRun(freshContent, s),
        })))} nextFailingIndex=${nextFailingIndex}`
      );
      if (nextFailingIndex === -1) break;

      const sibling = siblings[nextFailingIndex];
      // Width bounded by the NEXT sibling's own anchor when one exists --
      // a real, data-derived width from this run's own siblings, not a
      // guess. Floors at boundingBox.height (never thinner than the text
      // is tall) and falls back to the original issue's own width when
      // this is the last/only sibling in range.
      //
      // Only trusted when that next sibling is on the SAME LINE (baseline
      // Y within half a line-height) -- CodeRabbit finding on this PR:
      // findSiblingRuns can now return a PRECEDING sibling on an earlier,
      // different line (e.g. the first line of a wrapped list question,
      // reached via the new backward search), and the "next" entry after
      // it in the returned list can then be on a DIFFERENT line too (or
      // even the original matched run itself, on a different row
      // entirely). Its anchorX has no horizontal-adjacency relationship
      // to `sibling`'s own text width in that case -- using the delta
      // anyway produces a near-zero/nonsense width, backplating only a
      // sliver of a full line of text and leaving the rest exposed. This
      // heuristic is only valid for the same-line case it was built for
      // (adjacent segments like "8" then "749").
      const nextSibling = siblings[nextFailingIndex + 1];
      const sameLine =
        nextSibling !== undefined &&
        sibling.anchorY !== undefined &&
        nextSibling.anchorY !== undefined &&
        Math.abs(nextSibling.anchorY! - sibling.anchorY!) < boundingBox.height / 2;
      const estimatedWidth =
        sameLine && sibling.anchorX !== undefined
          ? Math.max(nextSibling.anchorX! - sibling.anchorX, boundingBox.height)
          : boundingBox.width;
      const siblingBoundingBox = {
        x: sibling.anchorX!,
        y: boundingBox.pageHeight - sibling.anchorY!,
        width: estimatedWidth,
        height: boundingBox.height,
        pageWidth: boundingBox.pageWidth,
        pageHeight: boundingBox.pageHeight,
      };
      const result = await this.fixOneRun(issue.id, doc, pageNumber, sibling, siblingBoundingBox, cd, before, backplateExclusionRects);
      logger.info(
        `[ContrastWriter][DIAG] issue=${issue.id} page=${pageNumber} sibling fix attempt ${attempt} ` +
        `(slice=${JSON.stringify(freshContent.slice(sibling.start, Math.min(sibling.end, sibling.start + 40)))}): ` +
        `success=${result.success}${result.success ? ` after=${result.after}` : ` error=${result.error}`}`
      );
      if (!result.success) {
        refusedSiblingError = result.error;
        break; // this sibling's true color won't change by retrying — stop rather than looping
      }
      fixedDescriptions.push(result.after);
    }

    // The damage guard reverted (or could not check) the flagged run's own
    // fix or a sibling's: that text is unchanged, so the issue is held for
    // review, never reported as fixed. Whatever else this issue changed is
    // rolled back too, so a failed result never leaves edits on the page
    // (callers re-resolve a page's runs only after a successful fix).
    const isHeld = (reason: string | undefined): boolean =>
      isContrastFixRevertedForReview(reason) || (reason?.startsWith(CONTRAST_FIX_UNCHECKED_MARKER) ?? false);
    const heldReason = isHeld(primaryResult.error) ? primaryResult.error : isHeld(refusedSiblingError) ? refusedSiblingError : undefined;
    if (heldReason !== undefined && (primaryResult.success || fixedDescriptions.length > 0)) {
      await this.writeContentLocked(doc, pageNumber, content);
      pageOperatorListCache.get(doc)?.delete(pageNumber);
      if (backplateExclusionRects) backplateExclusionRects.length = exclusionsAtStart;
      const changed = [
        ...(primaryResult.success ? [`the flagged run (${primaryResult.after})`] : []),
        ...(fixedDescriptions.length > 0 ? [`${fixedDescriptions.length} sibling run(s): ${fixedDescriptions.join('; ')}`] : []),
      ];
      return {
        issueId: issue.id,
        success: false,
        before,
        after: 'unknown',
        error: `${heldReason}; the flagged item is unchanged: also undid ${changed.join(' and ')}`,
      };
    }

    if (fixedDescriptions.length === 0) {
      // Nothing extra found or fixed -- primaryResult stands, completely
      // unchanged, whether it succeeded or failed.
      return primaryResult;
    }

    if (primaryResult.success) {
      return {
        issueId: issue.id,
        success: true,
        before,
        after: `${primaryResult.after}; also fixed ${fixedDescriptions.length} sibling run(s) the audit's own ` +
          `item-level color blending hid: ${fixedDescriptions.join('; ')}`,
      };
    }
    return {
      issueId: issue.id,
      success: true,
      before,
      after: `fixed ${fixedDescriptions.length} sibling run(s) the audit's own item-level color blending hid ` +
        `(the originally-flagged position's own fix did not independently verify: ${primaryResult.error}): ` +
        `${fixedDescriptions.join('; ')}`,
    };
  }

  /**
   * Applies the existing moderate → extreme → backplate escalation to ONE
   * specific run + boundingBox pair. Extracted unchanged from what used to
   * be fixColorContrast's own single-run body (this module's original,
   * well-tested behavior) so it's callable both for the primary
   * position-matched run (the common case, unchanged) and for a sibling
   * run findSiblingRuns finds (see fixColorContrast's own doc comment for
   * why that's sometimes the REAL fix target instead).
   */
  /**
   * Serializes ONLY page `pageNumber` of `doc` (via pdf-lib's own
   * copyPages, into a fresh throwaway single-page PDFDocument) instead of
   * the whole document, for verify()/the backplate verification below to
   * render and sample.
   *
   * Why this exists: `doc.save()` on the real, shared, whole document was
   * the original implementation here -- but pdf-lib's save() always
   * `flush()`es first (awaiting embedAll() for fonts/images/embedded
   * pages/files/javaScripts) and then walks the FULL `doc.context` via a
   * chunked, `objectsPerTick`-yielding writer (useObjectStreams defaults
   * to true). Both have genuine internal await points, so two concurrent
   * contrast fixes on DIFFERENT pages -- safe on their own terms, since
   * applyColor()/writePageContent() only ever touch their own page's
   * `/Contents` -- could have their own doc.save() calls genuinely
   * interleave mid-serialization of the SAME shared `doc.context`. That is
   * the same general fragility class as the real ObjStm-corruption
   * incident this codebase already root-caused once (a pdf-lib save/load
   * round-trip silently dropping objects on a parse failure) -- a
   * different trigger, but not a risk worth taking on reasoning alone
   * against a library with that history. A fresh single-page copy has no
   * state shared with `doc` or with any other page's own concurrent
   * verification call, so this is unconditionally safe under concurrency,
   * and (as a secondary benefit) far cheaper to serialize than the whole
   * document on every escalation attempt. `useObjectStreams: false` here
   * too -- this buffer is immediately re-parsed by pdfjs and then
   * discarded, never persisted or reloaded by pdf-lib itself, so there's
   * no reason to pay for object-stream compression on a one-page throwaway.
   *
   * Returns null (never throws) on any copy/save failure, matching this
   * file's own "every failure mode bails to success: false" governing
   * principle (see this file's header comment) -- the caller already
   * treats a null verification result as "could not verify."
   */
  private async extractSinglePageBuffer(doc: PDFDocument, pageNumber: number): Promise<Buffer | null> {
    // copyPages reads `doc.context` -- see docLocks's own doc comment for
    // why that has to be serialized against writeContentLocked's writes on
    // THIS SAME doc, even though the two pages involved are different.
    return this.withDocLock(doc, async () => {
      try {
        const singlePageDoc = await PDFDocument.create();
        const [copiedPage] = await singlePageDoc.copyPages(doc, [pageNumber - 1]);
        singlePageDoc.addPage(copiedPage);
        return Buffer.from(await singlePageDoc.save({ useObjectStreams: false }));
      } catch (err) {
        logger.warn(
          `[ContrastWriter] Failed to extract single-page buffer for page ${pageNumber} (non-fatal, treated as unverifiable): ` +
          (err instanceof Error ? err.message : String(err))
        );
        return null;
      }
    });
  }

  /**
   * The backplate rectangle for a run, clipped to the page's other text
   * (computeBackplateRect) so it never reaches into another line or run.
   * The same rectangle at every call for the same run, so a plate drawn in
   * an earlier round is recognised by position. Unclipped on a rotated page,
   * where the text items' positions are not in page space, or when the
   * page's text cannot be read.
   *
   * `btStart` is where the plate would be inserted in `content`: text whose
   * first run starts before it is drawn before the plate, which must never
   * paint over it (BackplateNeighbour.drawnBefore).
   */
  private async backplateRectFor(
    doc: PDFDocument, pageNumber: number, boundingBox: NonNullable<AuditIssue['boundingBox']>,
    content: string, btStart: number | undefined,
  ): Promise<ReturnType<typeof computeBackplateRect>> {
    let byPage = pageTextItemCache.get(doc);
    if (!byPage) {
      byPage = new Map();
      pageTextItemCache.set(doc, byPage);
    }
    let items = byPage.get(pageNumber);
    if (items === undefined) {
      const rotation = doc.getPage(pageNumber - 1).getRotation().angle;
      const buffer = rotation % 360 === 0 ? await this.extractSinglePageBuffer(doc, pageNumber) : null;
      items = buffer ? await textItemsOf(buffer) : null;
      byPage.set(pageNumber, items);
    }
    if (!items) return computeBackplateRect(boundingBox);
    let neighbours: BackplateNeighbour[] = items;
    if (btStart !== undefined) {
      const runs = findRunsInItemBoxes(content, items);
      neighbours = items.map((it, k) => ({ ...it, drawnBefore: runs[k].some((r) => r.start < btStart) }));
    }
    return computeBackplateRect(boundingBox, neighbours);
  }

  /** The page's pdfjs operator list and the content it was read from, cached per document (pageOperatorListCache). */
  private async pageOperatorEntry(doc: PDFDocument, pageNumber: number, refresh = false): Promise<PageOperatorEntry> {
    let byPage = pageOperatorListCache.get(doc);
    if (!byPage) {
      byPage = new Map();
      pageOperatorListCache.set(doc, byPage);
    }
    const cached = byPage.get(pageNumber);
    if (cached && !refresh) return cached;
    const content = decodePageContent(doc, pageNumber);
    const buffer = await this.extractSinglePageBuffer(doc, pageNumber);
    const entry: PageOperatorEntry = { ops: buffer ? await operatorListOf(buffer) : null, content };
    byPage.set(pageNumber, entry);
    return entry;
  }

  /**
   * The colour pdfjs actually renders the run in [runStart, runEnd) of
   * `content` with, read from the page's operator list (textShowFillColors):
   * exact for every colour space, using the page's own resources. Null when
   * it cannot be read reliably -- the run shows no text, the stream's and
   * pdfjs's text-show counts differ, the run's shows are not all one colour,
   * or a fill is a pattern. Uses the cached operator list while the run's
   * colour state is unchanged since it was read; re-reads it otherwise.
   */
  private async renderedTextColor(
    doc: PDFDocument, pageNumber: number, content: string, runStart: number, runEnd: number,
  ): Promise<[number, number, number] | null> {
    const shows = textShowOpStarts(content);
    const inRun = shows.map((pos, i) => ({ pos, i })).filter(({ pos }) => pos >= runStart && pos < runEnd);
    if (inRun.length === 0) return null;
    const stateUnchanged = (entry: PageOperatorEntry): boolean => {
      if (entry.content === null) return false;
      const then = textShowOpStarts(entry.content);
      return then.length === shows.length
        && inRun.every(({ pos, i }) => fillColorStateOpsAt(entry.content!, then[i]) === fillColorStateOpsAt(content, pos));
    };
    let entry = await this.pageOperatorEntry(doc, pageNumber);
    if (!stateUnchanged(entry)) entry = await this.pageOperatorEntry(doc, pageNumber, true);
    if (!entry.ops || !stateUnchanged(entry)) return null;
    const colors = textShowFillColors(entry.ops);
    if (colors.length !== shows.length) return null;
    const first = colors[inRun[0].i];
    if (!first) return null;
    const same = inRun.every(({ i }) => {
      const c = colors[i];
      return c !== null && Math.max(Math.abs(c[0] - first[0]), Math.abs(c[1] - first[1]), Math.abs(c[2] - first[2])) <= 1 / 255;
    });
    return same ? first : null;
  }

  /**
   * Fixes a run that sits on a solid, opaque, non-white fill
   * (findSolidBackgroundUnder) by changing its text colour only. Candidates,
   * in order: the smallest compliant change, then the extreme, both in the
   * text's own colour space, then pure black or white in rg. A candidate is
   * accepted on the colour pdfjs actually renders for it against the fill's
   * colour (exact, not subject to anti-aliasing), plus a rendered check that
   * the flagged text really changed to it (guards against recolouring the
   * wrong run). Never a backplate.
   */
  private async fixOnSolidFill(
    issueId: string,
    doc: PDFDocument,
    pageNumber: number,
    content: string,
    boundingBox: NonNullable<AuditIssue['boundingBox']>,
    cd: NonNullable<AuditIssue['contrastData']>,
    before: string,
    fillRgb: [number, number, number],
    renderedTextRgb: [number, number, number] | null,
    textRgb: [number, number, number] | null,
    originalOpKind: string | null,
    applyColorOp: (colorOp: string) => Promise<string | null>,
    backplateExclusionRects?: Array<{ x: number; y: number; width: number; height: number }>,
    beforeInk?: TextInkSample | null,
  ): Promise<FixResult> {
    const fillHex = unitRgbToHex(fillRgb);
    const originalText = textRgb ?? hexToUnitRgb(cd.foreground);
    const textHex = unitRgbToHex(originalText);

    // Judged on fill colours, the text may already pass (the pixel sample
    // read small text lighter than it is): a detection false positive.
    // Nothing changes, and it is not reported as fixed. Only on the colour
    // pdfjs really renders the run with (renderedTextRgb): an estimate from
    // the content stream (a naive CMYK conversion, say) could wrongly clear
    // real failing text, so without it the normal fix path runs.
    if (renderedTextRgb) {
      const currentRatio = contrastRatioOfHex(unitRgbToHex(renderedTextRgb), fillHex);
      if (currentRatio >= cd.requiredRatio + SOLID_FILL_RATIO_MARGIN) {
        return {
          issueId,
          success: false,
          declined: true,
          before,
          after: 'unchanged',
          error: `${CONTRAST_DETECTION_FALSE_POSITIVE_MARKER} Text ${unitRgbToHex(renderedTextRgb)} on solid fill ${fillHex} is ` +
            `${currentRatio.toFixed(2)}:1 by fill colours (required ${cd.requiredRatio}:1; audit measured ${cd.foreground} on ${cd.background})`,
        };
      }
    }
    const moderate = computeCompliantColor(textHex, fillHex, cd.requiredRatio).color;
    const extreme = computeCompliantColor(textHex, fillHex, EXTREME_TARGET_RATIO).color;
    const candidates = [...new Set([
      formatFillColorOp(moderate, originalOpKind),
      formatFillColorOp(extreme, originalOpKind),
      formatFillColorOp(extreme, 'rg'),
    ])];

    // The flagged text's sampled colour before the write: the rendered check
    // below asks whether it MOVED toward the fix colour, which holds even
    // when the fix colour is close to the original (a mid-tone moderate fix)
    // and anti-aliasing keeps either sample off its exact colour.
    // When the caller sampled it already (beforeInk, fixItemRunsOnSolidFill:
    // before any run of the item was written), that sample is the baseline.
    const sampleText = (): Promise<TextInkSample | null> =>
      this.sampleTextInk(doc, pageNumber, boundingBox, cd.requiredRatio, fillHex, backplateExclusionRects);
    let beforeSample: TextInkSample | null | undefined = beforeInk;

    for (const colorOp of candidates) {
      const rendered = await pdfjsRenderedFillRgb(colorOp);
      if (!rendered) continue;
      const ratio = contrastRatioOfHex(unitRgbToHex(rendered), fillHex);
      if (ratio < cd.requiredRatio + SOLID_FILL_RATIO_MARGIN) continue;

      if (beforeSample === undefined) beforeSample = await sampleText();
      const guardError = await applyColorOp(colorOp);
      if (guardError) return { issueId, success: false, before, after: 'unknown', error: guardError };

      const sample = await sampleText();
      const sampled = sample?.rgb ?? null;
      const moved = sampled !== null && (beforeSample
        ? colorDistance(sampled, rendered) + SAMPLE_MOVE_MIN < colorDistance(beforeSample.rgb, rendered)
        : colorDistance(sampled, rendered) < colorDistance(sampled, originalText));
      if (!moved) {
        await this.writeContentLocked(doc, pageNumber, content);
        return {
          issueId,
          success: false,
          before,
          after: 'unknown',
          error: `Wrote ${colorOp} for text on a solid fill (${fillHex}), but the flagged text did not render in that colour ` +
            `(sampled ${sample?.foreground ?? 'nothing'}, before ${beforeSample?.foreground ?? 'nothing'}) -- the located run may not be the flagged text; reverted`,
        };
      }
      logger.info(
        `[ContrastWriter] fixColorContrast (solid fill ${fillHex}): ${textHex} -> ${colorOp} on page ${pageNumber} ` +
        `(${ratio.toFixed(2)}:1 by fill colours; sampled ${sample!.ratio}:1)`
      );
      return {
        issueId,
        success: true,
        before,
        after: `${unitRgbToHex(rendered)} (${colorOp}) on solid fill ${fillHex} (${ratio.toFixed(2)}:1 by fill colours, verified)`,
      };
    }

    return {
      issueId,
      success: false,
      before,
      after: 'unknown',
      error: `No text colour reaches ${cd.requiredRatio}:1 against this solid fill (${fillHex}); left unchanged (no backplate over a fill)`,
    };
  }

  /**
   * A flagged item on a solid, non-white fill whose text the content stream
   * draws as several runs (findRunsInItemBox): a header label drawn word
   * piece by word piece, one pdfjs item, one audit issue. Each run is judged
   * on the colour pdfjs renders it with against the fill. When every run
   * passes, nothing changes and the issue is left for a visual check
   * (CONTRAST_DETECTION_FALSE_POSITIVE_MARKER);
   * otherwise every failing run is fixed (text colour only, fixOneRun), and
   * if any of them cannot be, all are reverted, so the line is never left
   * partly recoloured. Judging only the run at the item's left edge closed
   * real failures: once an earlier fix had recoloured that first piece, the
   * rest of the label, still failing, was declined as already passing.
   * Returns null when this does not apply (no fill, or the item is just the
   * matched run).
   */
  /** The darkest-ink colour sampled in `box` on the page as it stands now, against fill `fillHex`. */
  private async sampleTextInk(
    doc: PDFDocument, pageNumber: number, box: NonNullable<AuditIssue['boundingBox']>, requiredRatio: number, fillHex: string,
    backplateExclusionRects?: Array<{ x: number; y: number; width: number; height: number }>,
  ): Promise<TextInkSample | null> {
    const buffer = await this.extractSinglePageBuffer(doc, pageNumber);
    const sample = buffer
      ? await verifyContrastInRegion(buffer, 1, box, requiredRatio, fillHex, backplateExclusionRects)
      : null;
    return sample ? { rgb: hexToUnitRgb(sample.foreground), foreground: sample.foreground, ratio: sample.ratio } : null;
  }

  private async fixItemRunsOnSolidFill(
    issueId: string,
    doc: PDFDocument,
    pageNumber: number,
    content: string,
    match: TextRunMatch,
    boundingBox: NonNullable<AuditIssue['boundingBox']>,
    cd: NonNullable<AuditIssue['contrastData']>,
    before: string,
    backplateExclusionRects?: Array<{ x: number; y: number; width: number; height: number }>,
  ): Promise<FixResult | null> {
    const runs = findRunsInItemBox(content, {
      x: boundingBox.x,
      baselineY: boundingBox.pageHeight - boundingBox.y,
      width: boundingBox.width,
      height: boundingBox.height,
    });
    if (runs.length === 0 || (runs.length === 1 && runs[0].start === match.start)) return null;
    // A backplate this writer drew earlier is re-verified by fixOneRun's own tier.
    const enclosing = locateEnclosingTextObject(content, match.start);
    if (enclosing && findPrecedingBackplate(content, enclosing.btStart, await this.backplateRectFor(doc, pageNumber, boundingBox, content, enclosing.btStart))) return null;
    const ops = (await this.pageOperatorEntry(doc, pageNumber)).ops;
    const solid = ops ? findSolidBackgroundInOperatorList(ops, boundingBox) : null;
    if (!solid || !solid.fromFill || solid.rgb.every((v) => v >= 0.98)) return null;
    const fillHex = unitRgbToHex(solid.rgb);

    // Each run's own box: from its anchor to the next run's, left to right,
    // or to the item's right edge.
    const byX = runs.map((_, i) => i).sort((a, b) => runs[a].anchorX! - runs[b].anchorX!);
    const boxes = new Array<NonNullable<AuditIssue['boundingBox']>>(runs.length);
    byX.forEach((runIndex, k) => {
      const x = runs[runIndex].anchorX!;
      const end = k + 1 < byX.length ? runs[byX[k + 1]].anchorX! : boundingBox.x + boundingBox.width;
      boxes[runIndex] = { ...boundingBox, x, width: Math.max(end - x, 1) };
    });

    const judged: Array<{ run: TextRunMatch; box: NonNullable<AuditIssue['boundingBox']>; rgb: [number, number, number] | null; ratio: number | null; passes: boolean }> = [];
    for (let i = 0; i < runs.length; i++) {
      const run = runs[i];
      const fillMode = textRenderModesInRange(content, run.start, run.lastShowEnd).every((m) => m === 0);
      const rgb = fillMode ? await this.renderedTextColor(doc, pageNumber, content, run.start, run.lastShowEnd) : null;
      const ratio = rgb ? contrastRatioOfHex(unitRgbToHex(rgb), fillHex) : null;
      judged.push({ run, box: boxes[i], rgb, ratio, passes: ratio !== null && ratio >= cd.requiredRatio + SOLID_FILL_RATIO_MARGIN });
    }

    if (judged.every((j) => j.passes)) {
      const lowestRun = judged.reduce((a, b) => (b.ratio! < a.ratio! ? b : a));
      const lowest = lowestRun.ratio!;
      const lowestHex = unitRgbToHex(lowestRun.rgb!);
      return {
        issueId,
        success: false,
        declined: true,
        before,
        after: 'unchanged',
        error: `${CONTRAST_DETECTION_FALSE_POSITIVE_MARKER} All ${runs.length} text runs of the flagged item on solid fill ${fillHex} ` +
          `pass by fill colours (lowest ${lowest.toFixed(2)}:1 for text ${lowestHex}, required ${cd.requiredRatio}:1; audit measured ${cd.foreground} on ${cd.background})`,
      };
    }

    // Last run first: a splice moves only what follows it, so the offsets of
    // the runs still to fix stay valid.
    const failing = judged.filter((j) => !j.passes);
    // Each run's ink sampled once, before any run of the item is written: a
    // tiny kerned run's box also catches its neighbours' glyphs, and once
    // those are recoloured, a sample taken just before its own write already
    // reads the new colour, so the rendered check saw no change and reverted
    // the whole item.
    const beforeInk = new Map<TextRunMatch, TextInkSample | null>();
    for (const { run, box } of failing) {
      beforeInk.set(run, await this.sampleTextInk(doc, pageNumber, box, cd.requiredRatio, fillHex, backplateExclusionRects));
    }
    const fixed: string[] = [];
    // Rolling back restores the page as it was before the loop: its content,
    // and the backplate exclusions its runs registered (a backplate one run
    // drew is gone again, so later verifications must not skip its area).
    const exclusionCount = backplateExclusionRects?.length ?? 0;
    const rollBack = async (): Promise<void> => {
      await this.writeContentLocked(doc, pageNumber, content);
      pageOperatorListCache.get(doc)?.delete(pageNumber);
      if (backplateExclusionRects) backplateExclusionRects.length = exclusionCount;
    };
    for (const { run, box } of [...failing].reverse()) {
      let result: FixResult;
      try {
        result = await this.fixOneRun(issueId, doc, pageNumber, run, box, cd, before, backplateExclusionRects, beforeInk.get(run));
      } catch (err) {
        await rollBack();
        throw err;
      }
      if (!result.success) {
        await rollBack();
        return {
          issueId,
          success: false,
          before,
          after: 'unknown',
          error: `Could not fix every failing text run of the flagged item on solid fill ${fillHex} ` +
            `(${failing.length} of ${runs.length} fail): ${result.error}; reverted all of them, so the line is not left partly recoloured`,
        };
      }
      fixed.unshift(result.after);
    }
    const passing = runs.length - failing.length;
    return {
      issueId,
      success: true,
      before,
      after: `recoloured ${failing.length} of ${runs.length} text runs of the flagged item on solid fill ${fillHex}` +
        `${passing > 0 ? ` (${passing} already passed)` : ''}: ${fixed.join('; ')}`,
    };
  }

  /**
   * Labels fixLabel recoloured whole, per document and page: their lines and
   * each piece's box, so a later issue on another line of the same label is
   * reported from its own pieces (reportFixedLabelLine), not fixed again.
   */
  private readonly fixedLabels = new WeakMap<PDFDocument, Map<number, FixedLabel[]>>();

  /** The line of a label fixLabel already recoloured that `box` sits on, if any. */
  private fixedLabelLineAt(doc: PDFDocument, pageNumber: number, box: ItemBox): FixedLabelLine | null {
    const baselineY = box.pageHeight - box.y;
    const tol = Math.max(1, box.height * 0.25);
    for (const label of this.fixedLabels.get(doc)?.get(pageNumber) ?? []) {
      for (const line of label.lines) {
        if (Math.abs(line.baselineY - baselineY) <= tol && line.x0 < box.x + box.width && line.x1 > box.x) return line;
      }
    }
    return null;
  }

  /**
   * Measures each piece on its own after a label fix: the text in the
   * piece's own box against its background (the backplate's colour when the
   * fix drew one), never the darkest ink across the whole label, where one
   * recoloured piece would make every other piece look fixed. Returns the
   * pieces that do not verify, and the lowest ratio measured.
   */
  private async checkPieces(
    doc: PDFDocument, pageNumber: number, pieces: ItemBox[], cd: NonNullable<AuditIssue['contrastData']>,
    backplateHex: string | null, backplateExclusionRects?: Array<{ x: number; y: number; width: number; height: number }>,
  ): Promise<{ failing: number; lowest: number | null }> {
    const buffer = await this.extractSinglePageBuffer(doc, pageNumber);
    if (!buffer) return { failing: pieces.length, lowest: null };
    let failing = 0;
    let lowest: number | null = null;
    for (const piece of pieces) {
      const v = backplateHex
        ? await verifyBackplateContrast(buffer, 1, piece, cd.requiredRatio, backplateHex)
        : await verifyContrastInRegion(buffer, 1, piece, cd.requiredRatio, cd.background, backplateExclusionRects);
      if (v) lowest = lowest === null ? v.ratio : Math.min(lowest, v.ratio);
      if (!v || !v.passes || v.uncertain) failing++;
    }
    return { failing, lowest };
  }

  /**
   * An issue on a line of a label that fixLabel recoloured earlier in this
   * batch: nothing is written again (recomputing a fix from the audit's
   * colours could lighten text already made compliant). The line is
   * reported fixed only if each of its pieces verifies on its own; otherwise
   * it is held for manual review.
   */
  private async reportFixedLabelLine(
    issueId: string, doc: PDFDocument, pageNumber: number, line: FixedLabelLine,
    cd: NonNullable<AuditIssue['contrastData']>, before: string,
    backplateExclusionRects?: Array<{ x: number; y: number; width: number; height: number }>,
  ): Promise<FixResult> {
    const { failing, lowest } = await this.checkPieces(doc, pageNumber, line.pieces, cd, line.backplateHex, backplateExclusionRects);
    if (failing > 0) {
      return {
        issueId, success: false, before, after: 'unknown',
        error: `${CONTRAST_LABEL_REVIEW_MARKER}: this line was recoloured with its label by an earlier fix, but ${failing} of ` +
          `${line.pieces.length} piece(s) do not verify on their own; left for manual review`,
      };
    }
    return {
      issueId, success: true, before,
      after: `recoloured with its label by an earlier fix; each of ${line.pieces.length} piece(s) verified on its own (lowest ${lowest}:1)`,
    };
  }

  /**
   * A flagged label drawn in several pieces -- split by Td within a line, or
   * over several lines -- in one text object over a background that is not
   * one solid drawn fill (an image, say): recoloured as a whole, every piece
   * the same colour, or not at all. Fixing only the run at the item's
   * position left the rest of the word in its failing colour, and the check
   * after the fix, the darkest ink across the box, then passed the whole
   * label on that one piece.
   *
   * The label is the flagged line's pieces of the flagged colour
   * (findLabelLines), plus each neighbouring line that meets findLabelLines'
   * structural rules and also fails contrast on its own, measured in its own
   * box: a line that already passes is never recoloured. The pieces become
   * one span (mergeLabelSpan) fixed by fixOneRun, so every tier, the splice
   * guard and the damage guard act on the whole label. Then each piece is
   * checked on its own (checkPieces); if any does not verify, everything is
   * reverted and the issue is held for manual review. Pieces that cannot be
   * joined into one span are held the same way, with nothing written.
   *
   * Returns null when this does not apply: a single piece on a single line,
   * or text on a solid, non-white fill (fixItemRunsOnSolidFill and the
   * solid-fill path handle those, unchanged).
   */
  private async fixLabel(
    issueId: string,
    doc: PDFDocument,
    pageNumber: number,
    content: string,
    match: TextRunMatch,
    boundingBox: ItemBox,
    cd: NonNullable<AuditIssue['contrastData']>,
    before: string,
    backplateExclusionRects: Array<{ x: number; y: number; width: number; height: number }> | undefined,
    singleRunPath: () => Promise<FixResult>,
  ): Promise<FixResult | null> {
    const pageHeight = boundingBox.pageHeight;
    const label = findLabelLines(content, match.start, {
      x: boundingBox.x, baselineY: pageHeight - boundingBox.y, width: boundingBox.width, height: boundingBox.height,
    });
    if (!label || (label.flagged.runs.length < 2 && label.before.length + label.after.length === 0)) return null;
    const ops = (await this.pageOperatorEntry(doc, pageNumber)).ops;
    const solid = ops ? findSolidBackgroundInOperatorList(ops, boundingBox) : null;
    if (solid && solid.fromFill && !solid.rgb.every((v) => v >= 0.98)) return null;

    const held = (detail: string): FixResult => ({
      issueId, success: false, before, after: 'unknown', error: `${CONTRAST_LABEL_REVIEW_MARKER}: ${detail}; left for manual review`,
    });
    if (!label.flaggedMergeable) {
      return held(`the flagged line's ${label.flagged.runs.length} pieces cannot be recoloured as one span (another colour or a colour change between them); nothing was changed`);
    }

    const buffer = await this.extractSinglePageBuffer(doc, pageNumber);
    if (!buffer && label.before.length + label.after.length > 0) {
      // Without a render the other lines cannot be measured, and fixing the
      // flagged line alone could leave the rest of the label failing.
      return held('the page could not be rendered to measure the label\'s other lines; nothing was changed');
    }
    const items = buffer ? await textItemsOf(buffer) : null;
    // A neighbouring line's box, from the pdfjs items on its baseline that
    // start among its pieces: their real extent, which the stream alone does not give.
    const lineBox = (line: LabelLine): ItemBox | null => {
      const xs = line.runs.map((r) => r.anchorX!);
      const lo = Math.min(...xs);
      const hi = Math.max(...xs);
      const tol = Math.max(1, boundingBox.height * 0.25);
      const on = (items ?? []).filter((it) => Math.abs(it.baselineY - line.baselineY) <= tol && it.x >= lo - 2 && it.x <= hi + 2);
      if (on.length === 0) return null;
      const x = Math.min(lo, ...on.map((it) => it.x));
      const right = Math.max(...on.map((it: PageTextItem) => it.x + it.width));
      const height = Math.max(...on.map((it) => it.height));
      return { ...boundingBox, x, y: pageHeight - line.baselineY, width: right - x, height };
    };

    // Neighbours join only while they fail on their own, nearest first, up to the line limit.
    const joined: { before: Array<{ line: LabelLine; box: ItemBox }>; after: Array<{ line: LabelLine; box: ItemBox }> } = { before: [], after: [] };
    for (const dir of ['before', 'after'] as const) {
      for (const line of label[dir]) {
        if (joined.before.length + joined.after.length >= LABEL_MAX_LINES - 1 || !buffer) break;
        const box = lineBox(line);
        if (!box) break;
        const own = await verifyContrastInRegion(buffer, 1, box, cd.requiredRatio, cd.background, backplateExclusionRects);
        if (!own || own.passes || own.uncertain) break;
        joined[dir].push({ line, box });
      }
    }
    if (label.flagged.runs.length < 2 && joined.before.length + joined.after.length === 0) return null;

    const lines = [...[...joined.before].reverse(), { line: label.flagged, box: boundingBox }, ...joined.after];
    const firstRun = lines[0].line.runs[0];
    const lastLine = lines[lines.length - 1].line;
    const span = mergeLabelSpan(content, firstRun, lastLine.runs[lastLine.runs.length - 1]);
    if (!span) {
      return held(`the label's ${lines.length} line(s) cannot be recoloured as one span (a colour change between its pieces); nothing was changed`);
    }

    // The whole label's box, and each piece's own: from its anchor to the
    // next run's on the same line, the last one to the line's right edge.
    // The flagged line's runs of another colour (left as they are) bound the
    // pieces beside them and are measured too: the issue covers them as well.
    let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
    const fixedLines: FixedLabelLine[] = [];
    for (const { line, box } of lines) {
      left = Math.min(left, box.x);
      right = Math.max(right, box.x + box.width);
      bottom = Math.min(bottom, pageHeight - box.y);
      top = Math.max(top, pageHeight - box.y + box.height);
      const others = line === label.flagged ? label.flaggedOthers : [];
      const xs = [...line.runs.map((r) => r.anchorX!), ...others].sort((a, b) => a - b);
      const lineRight = box.x + box.width;
      const pieces = xs.map((x, k) => ({ ...box, x, width: Math.max((k + 1 < xs.length ? xs[k + 1] : lineRight) - x, 1) }));
      fixedLines.push({ baselineY: line.baselineY, x0: box.x, x1: lineRight, pieces, backplateHex: null });
    }
    const labelBox: ItemBox = { ...boundingBox, x: left, y: pageHeight - bottom, width: right - left, height: top - bottom };
    const pieces = fixedLines.flatMap((l) => l.pieces);

    const exclusionsAtStart = backplateExclusionRects?.length ?? 0;
    const revert = async (): Promise<void> => {
      await this.writeContentLocked(doc, pageNumber, content);
      pageOperatorListCache.get(doc)?.delete(pageNumber);
      if (backplateExclusionRects) backplateExclusionRects.length = exclusionsAtStart;
    };
    // The backplate tier reports the colour it drew (or found from an earlier round).
    const backplateOf = (r: FixResult): string | null => /^(?:backplate|already backplated) (#[0-9a-f]{6})/.exec(r.after)?.[1] ?? null;

    let result = await this.fixOneRun(issueId, doc, pageNumber, span, labelBox, cd, before, backplateExclusionRects);
    if (!result.success) return result;
    let backplateHex = backplateOf(result);
    let { failing } = await this.checkPieces(doc, pageNumber, pieces, cd, backplateHex, backplateExclusionRects);
    if (failing > 0 && backplateHex === null) {
      // A colour that just clears the ratio across the whole label can
      // measure under it in a small piece (anti-aliasing thins a narrow
      // glyph): once more from the extreme colour, as the tiers escalate.
      await revert();
      result = await this.fixOneRun(issueId, doc, pageNumber, span, labelBox, cd, before, backplateExclusionRects, undefined, true);
      if (!result.success) return result;
      backplateHex = backplateOf(result);
      ({ failing } = await this.checkPieces(doc, pageNumber, pieces, cd, backplateHex, backplateExclusionRects));
    }
    if (failing > 0) {
      await revert();
      if (lines.length === 1 && label.flaggedOthers.length > 0) {
        // Text of another colour in the box still fails, which recolouring
        // the label's own colour cannot reach: the single-run path (with its
        // sibling fixes and backplate tier) instead, kept only if every
        // piece then verifies on its own.
        const single = await singleRunPath();
        if (single.success) {
          const check = await this.checkPieces(doc, pageNumber, pieces, cd, backplateOf(single), backplateExclusionRects);
          if (check.failing === 0) {
            return { ...single, after: `${single.after}; each of the item's ${pieces.length} piece(s) verified on its own` };
          }
          await revert();
          return held(`neither recolouring the whole label nor the single-run fix (${single.after}) left all ${pieces.length} piece(s) verifying on their own; reverted`);
        }
        await revert();
      }
      return held(`after recolouring the whole label (${result.after}), ${failing} of ${pieces.length} piece(s) did not verify on their own; reverted`);
    }

    for (const l of fixedLines) l.backplateHex = backplateHex;
    let byPage = this.fixedLabels.get(doc);
    if (!byPage) { byPage = new Map(); this.fixedLabels.set(doc, byPage); }
    byPage.set(pageNumber, [...(byPage.get(pageNumber) ?? []), { lines: fixedLines }]);
    return {
      issueId,
      success: true,
      before,
      after: `${result.after}; recoloured the whole label as one: ${pieces.length} piece(s) on ${lines.length} line(s), each verified on its own`,
    };
  }

  /** The text in `box` against its real surroundings on page `pageNumber` as it stands now (measureAgainstSurroundings). */
  private async measureRunSurroundings(
    doc: PDFDocument, pageNumber: number, box: NonNullable<AuditIssue['boundingBox']>,
  ): Promise<SurroundingsMeasurement | null> {
    try {
      const buffer = await this.extractSinglePageBuffer(doc, pageNumber);
      if (!buffer) return null;
      const measured = await measureAgainstSurroundings(buffer, 1, [box]);
      return measured?.[0] ?? null;
    } catch (err) {
      // A render that fails (a worker timeout, say) is an unavailable
      // measurement, not an error that skips fixOneRun's own revert.
      logger.warn(`[ContrastWriter] surroundings measurement failed on page ${pageNumber}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * fixOneRunUnguarded plus a damage guard. Before anything is written, the
   * run's text is measured against what is actually around it on the
   * rendered page (measureAgainstSurroundings: pixels around the glyphs, not
   * the audit's background estimate), and again after a successful fix. A
   * fix that leaves it lower than before is reverted -- page content,
   * cached operator list, and any backplate exclusion it registered -- and
   * reported as a failure for manual review (CONTRAST_FIX_DAMAGE_MARKER).
   * This catches a fix computed against a wrong background, such as dark
   * text on white next to a photo, lightened toward invisibility.
   */
  private async fixOneRun(
    issueId: string,
    doc: PDFDocument,
    pageNumber: number,
    match: TextRunMatch,
    boundingBox: NonNullable<AuditIssue['boundingBox']>,
    cd: NonNullable<AuditIssue['contrastData']>,
    before: string,
    backplateExclusionRects?: Array<{ x: number; y: number; width: number; height: number }>,
    beforeInk?: TextInkSample | null,
    extremeFirst = false,
  ): Promise<FixResult> {
    const pristine = decodePageContent(doc, pageNumber);
    const beforeMeasure = pristine === null ? null : await this.measureRunSurroundings(doc, pageNumber, boundingBox);
    const exclusionCount = backplateExclusionRects?.length ?? 0;
    const result = await this.fixOneRunUnguarded(issueId, doc, pageNumber, match, boundingBox, cd, before, backplateExclusionRects, beforeInk, extremeFirst);
    if (!result.success || pristine === null || decodePageContent(doc, pageNumber) === pristine) return result;

    if (!beforeMeasure) {
      // Not measurable before anything was written (the box is off the
      // rendered page, say): the guard cannot run, and the fix stands.
      logger.warn(`[ContrastWriter] damage guard could not measure issue ${issueId} on page ${pageNumber} against its surroundings; fix kept`);
      return result;
    }
    const revert = async (): Promise<void> => {
      await this.writeContentLocked(doc, pageNumber, pristine);
      pageOperatorListCache.get(doc)?.delete(pageNumber);
      if (backplateExclusionRects) backplateExclusionRects.length = exclusionCount;
    };
    const afterMeasure = await this.measureRunSurroundings(doc, pageNumber, boundingBox);
    if (!afterMeasure) {
      // Measurable before, not after: the check failed, so the fix is not kept unchecked.
      await revert();
      logger.warn(`[ContrastWriter] damage guard reverted issue ${issueId} on page ${pageNumber}: the check after the fix failed (${result.after})`);
      return {
        issueId,
        success: false,
        before,
        after: 'unknown',
        error: `${CONTRAST_FIX_UNCHECKED_MARKER} (it measured ${beforeMeasure.ratio}:1 before the fix; ${result.after}); left for manual review`,
      };
    }
    const tolerance = Math.max(DAMAGE_RATIO_TOLERANCE_ABS, beforeMeasure.ratio * DAMAGE_RATIO_TOLERANCE_REL);
    if (afterMeasure.ratio + tolerance >= beforeMeasure.ratio) return result;

    await revert();
    logger.warn(
      `[ContrastWriter] damage guard reverted issue ${issueId} on page ${pageNumber}: ` +
      `${beforeMeasure.ratio}:1 against its surroundings before, ${afterMeasure.ratio}:1 after (${result.after})`
    );
    return {
      issueId,
      success: false,
      before,
      after: 'unknown',
      error: `${CONTRAST_FIX_DAMAGE_MARKER}: the text measured ${beforeMeasure.ratio}:1 against its surroundings ` +
        `(${beforeMeasure.text} on ${beforeMeasure.surroundings}) before the fix and ${afterMeasure.ratio}:1 ` +
        `(${afterMeasure.text} on ${afterMeasure.surroundings}) after it (${result.after}); left for manual review`,
    };
  }

  private async fixOneRunUnguarded(
    issueId: string,
    doc: PDFDocument,
    pageNumber: number,
    match: TextRunMatch,
    boundingBox: NonNullable<AuditIssue['boundingBox']>,
    cd: NonNullable<AuditIssue['contrastData']>,
    before: string,
    backplateExclusionRects?: Array<{ x: number; y: number; width: number; height: number }>,
    beforeInk?: TextInkSample | null,
    // Start at the extreme colour (pure black or white in rg), skipping the
    // smallest compliant change: fixLabel's retry when a piece of a label
    // did not verify on its own in the moderate colour.
    extremeFirst = false,
  ): Promise<FixResult> {
    const content = decodePageContent(doc, pageNumber);
    if (content === null) {
      return { issueId, success: false, before, after: 'unknown', error: 'Could not decode page content stream' };
    }

    const resolve = (csName: string, nums: number[]): [number, number, number] | null => resolveSourceColor(doc, pageNumber, csName, nums);

    // Restore, right after the run, the ORIGINAL colour state at that point,
    // re-emitted verbatim in its own colour space (fillColorStateOpsAt). Not
    // a colour derived from before the run: when the run's own span holds the
    // colour op that later runs of the same text object inherit (colour set
    // once at the start of the text object), the colour before the run is
    // whatever an earlier graphic set -- a band fill drawn just before the
    // text -- and restoring it recolours every later run to the band's colour.
    const restoreAt = match.lastShowEnd ?? match.end;
    const restoreOps = fillColorStateOpsAt(content, restoreAt);

    // The fix colour is written in the colour space the run's text used.
    const originalOpKind = match.internalFillColorOp
      ? content.slice(match.internalFillColorOp.start, match.internalFillColorOp.end).trim().split(/\s+/).pop() ?? null
      : fillColorOpKindAt(content, match.start);

    // The run's colour before the fix: used for the backplate's own colour
    // and for the solid-fill path below. Unresolvable (an untracked colour
    // space) is fine here: the restore above never needs it.
    const fixInsertionPoint = match.internalFillColorOp ? match.internalFillColorOp.start : match.start;
    const originalRgb = findPrecedingColor(content, fixInsertionPoint, resolve);

    /**
     * Splices `colorOp` in and writes the page, unless the splice guard
     * fails: no paint operator outside this run may change its fill colour.
     * Returns an error message when the splice is rejected (nothing written).
     */
    const applyColorOp = async (colorOp: string): Promise<string | null> => {
      const rewritten = spliceColorFix(content, match, match.internalFillColorOp, colorOp, restoreOps);
      const guard = fillColorsUnchangedOutside(content, rewritten, match.start, restoreAt, resolve);
      if (!guard.ok) {
        logger.warn(
          `[ContrastWriter] splice guard rejected ${colorOp} for issue ${issueId} on page ${pageNumber}: ` +
          `${guard.changed} painted element(s) outside the run [${match.start}, ${restoreAt}) would change fill colour`
        );
        return `Rejected the fix: it would also change the fill colour of ${guard.changed} other painted element(s) outside this text run`;
      }
      await this.writeContentLocked(doc, pageNumber, rewritten);
      return null;
    };
    const applyColor = (hex: string): Promise<string | null> => applyColorOp(formatFillColorOp(hex, originalOpKind));

    // Text on a solid, opaque, non-white fill (a table header band, a shaded
    // cell): fixed by text colour alone, checked on the fill colours -- never
    // a backplate, which would paint over the fill.
    // A backplate this writer drew in an earlier round is a solid fill too,
    // but it is re-verified by the backplate tier below, not treated as the
    // page's own fill.
    const enclosingForSolid = locateEnclosingTextObject(content, match.start);
    const ownBackplate = enclosingForSolid
      ? findPrecedingBackplate(content, enclosingForSolid.btStart, await this.backplateRectFor(doc, pageNumber, boundingBox, content, enclosingForSolid.btStart))
      : null;
    const pageOps = ownBackplate ? null : (await this.pageOperatorEntry(doc, pageNumber)).ops;
    const solid = pageOps ? findSolidBackgroundInOperatorList(pageOps, boundingBox) : null;
    if (solid && solid.fromFill && !solid.rgb.every((v) => v >= 0.98)) {
      // The run's colour as pdfjs renders it (exact, any colour space), or
      // null when that cannot be read; only then the content-stream estimate.
      // Only for text drawn in fill mode (Tr 0): stroked, clipping or
      // invisible text is not seen in its fill colour, so it is never
      // declined as already passing.
      const fillMode = textRenderModesInRange(content, match.start, restoreAt).every((m) => m === 0);
      const renderedText = fillMode ? await this.renderedTextColor(doc, pageNumber, content, match.start, restoreAt) : null;
      const textStatePos = match.internalFillColorOp ? match.internalFillColorOp.end : match.start;
      const estimatedText = match.restoreColorOverride
        ?? (await pdfjsRenderedFillRgb(fillColorStateOpsAt(content, textStatePos)))
        ?? (match.internalFillColorOp ? findPrecedingColor(content, match.internalFillColorOp.end, resolve) : originalRgb);
      return this.fixOnSolidFill(issueId, doc, pageNumber, content, boundingBox, cd, before, solid.rgb,
        renderedText, renderedText ?? estimatedText, originalOpKind, applyColorOp, backplateExclusionRects, beforeInk);
    }
    const verify = async (): Promise<{ ratio: number; passes: boolean; uncertain: boolean; variance: number } | null> => {
      // Page-scoped, not doc.save() on the whole shared document -- see
      // extractSinglePageBuffer's own doc comment for why (Phase 2:
      // concurrent contrast fixes on different pages).
      const buffer = await this.extractSinglePageBuffer(doc, pageNumber);
      if (!buffer) return null;
      return verifyContrastInRegion(buffer, 1, boundingBox, cd.requiredRatio, cd.background, backplateExclusionRects);
    };

    let appliedColor = computeCompliantColor(cd.foreground, cd.background, extremeFirst ? EXTREME_TARGET_RATIO : cd.requiredRatio).color;
    const guardError = await (extremeFirst ? applyColorOp(formatFillColorOp(appliedColor, 'rg')) : applyColor(appliedColor));
    if (guardError) return { issueId, success: false, before, after: 'unknown', error: guardError };
    let verification = await verify();

    // `uncertain` gates success here exactly like `!passes` does — an
    // uncertain measurement whose averaged color happens to produce a
    // passing ratio is still not a confirmed fix; it must not short-circuit
    // past escalation (and, below, must not be reported as success).
    //
    // Deliberate tradeoff (found in review): text sitting on a genuinely
    // non-uniform background (a photo, a gradient) will *always* measure
    // uncertain — every nearby patch legitimately varies, not just the
    // ones affected by adjacent-content contamination — so this makes
    // such cases permanently unable to auto-apply, where the old plain-
    // average approach could nominally "succeed" on one. That's accepted
    // deliberately, not overlooked: this file's own header already states
    // its governing principle ("every failure mode bails to success:
    // false rather than guessing... stays conservative"), and a WCAG
    // contrast ratio isn't well-defined against a genuinely busy image in
    // the first place (real guidance calls for a solid backplate behind
    // such text, not just a color tweak) — reporting "could not
    // confidently verify, needs manual review" is more honest here than
    // claiming a fix that isn't reliably measurable actually worked.
    if (!verification || !verification.passes || verification.uncertain) {
      logger.info(
        `[ContrastWriter] Moderate correction (${appliedColor}) did not verify` +
        `${verification ? ` (measured ${verification.ratio}:1${verification.uncertain ? ', uncertain background' : ''})` : ''} — escalating to an extreme color for page ${pageNumber}`
      );
      appliedColor = computeCompliantColor(cd.foreground, cd.background, EXTREME_TARGET_RATIO).color;
      // Pure black/white in rg: exact in every viewer, unlike CMYK 100% K,
      // which renders as a slightly lighter, warm near-black.
      const extremeGuardError = await applyColorOp(formatFillColorOp(appliedColor, 'rg'));
      if (extremeGuardError) {
        await this.writeContentLocked(doc, pageNumber, content);
        return { issueId, success: false, before, after: 'unknown', error: extremeGuardError };
      }
      verification = await verify();
    }

    // Third tier: a solid backplate rectangle behind the text, in a color
    // chosen for maximum contrast against the ORIGINAL (unchanged) text
    // color, sidesteps two distinct problems the first two tiers can't:
    //
    // 1. An unmeasurable background (moderate/extreme text recoloring both
    //    failed for the same reason: the background itself can't be
    //    confidently sampled -- verification.uncertain).
    // 2. A perfectly measurable, FLAT background whose own luminance simply
    //    doesn't leave enough headroom for text-color recoloring alone to
    //    reach the required ratio -- confirmed on real T2.pdf
    //    data (PR #575): a medium-gray background (e.g. #9b9c9f) caps pure
    //    black text's theoretical ratio around 7-8:1, and small-text anti-
    //    aliasing dilution (this file's own header doc comment) eats enough
    //    of that modest headroom that the *measured* ratio still lands
    //    below 4.5:1 even though the extreme color is genuinely as dark/
    //    light as it can go. A backplate escapes this because its color is
    //    chosen against the ORIGINAL text color, not constrained by the
    //    original background's luminance -- live-tested on 3 real stuck
    //    cases from this exact failure mode, all verified 11-19:1.
    //
    // Both share the same safety gate: BUSY_VARIANCE_THRESHOLD separates a
    // mildly non-uniform background (a subtle gradient, JPEG noise, a
    // neighboring element's edge bleeding into the sample -- safe to auto-
    // cover) from a genuinely busy one (a real photo/illustration, where
    // stamping an opaque box is a visible, potentially jarring change that
    // should stay a human decision). See BUSY_VARIANCE_THRESHOLD's own doc
    // comment. A flat background's variance is always comfortably under
    // this threshold by definition, so case 2 above is never blocked by it
    // in practice -- the gate's real job is still guarding case 1.
    // Tracks what the backplate tier actually did, so the final failure
    // message below (if execution falls through to it) can say so instead
    // of always blaming "escalating to #000000" even when a backplate was
    // ALSO tried and failed for its own, different reason -- a real,
    // confirmed-misleading gap (X6.pdf,
    // contrast-138/139, 2026-11-10): every fall-through path below this
    // point left `verification` at its stale pre-backplate value, so the
    // reported ratio/color was always the extreme-escalation's own, never
    // the backplate's.
    let backplateFailureDetail: string | null = null;
    if (verification && (!verification.passes || verification.uncertain) && verification.variance <= BUSY_VARIANCE_THRESHOLD) {
      const enclosing = locateEnclosingTextObject(content, match.start);
      if (!enclosing) {
        backplateFailureDetail = 'also tried a backplate, but found no enclosing text object to anchor it to';
      }
      // Contrast against the text run's own TRUE displayed color -- NOT
      // cd.foreground. cd.foreground is the audit's own sampled estimate,
      // which can be flatly wrong for text whose real ink color visually
      // blends with its cell's fill (a validator "same-surface" sampling
      // failure, not a real fg/bg pair): confirmed live on T2.pdf,
      // where several stuck backplate cases are genuinely WHITE row-header
      // text on a gray cell (each has its own explicit white `k`/`g`/`rg`
      // op -- a real, decent-contrast design, not a defect) that the audit
      // had misreported as e.g. fg=bg=#707176. Trusting cd.foreground there
      // computes a backplate color chosen to contrast against the WRONG
      // (gray) foreground, which resolves to white -- the same color as
      // the text's own real (correctly preserved, unchanged) white ink,
      // guaranteeing an invisible result no matter how the rect itself is
      // drawn. Deriving from what's actually in the stream instead makes
      // this the same category of fix as PR #569's restore-color
      // correction.
      //
      // Priority: restoreColorOverride (locateTextRunsForPage's own
      // already-correct "true final color" for a multi-op run, when the
      // pre-resolved batch path populated it) > this run's own single
      // internal fill op, evaluated just PAST it so findPrecedingColor
      // picks it up as current (internalFillColorOp is only ever set for
      // exactly one op — see its own doc comment — so a multi-op run
      // without restoreColorOverride falls through to originalRgb below,
      // same as a run with no internal op at all: both correctly mean
      // "nothing of this run's own overrides the ambient color").
      const rect = await this.backplateRectFor(doc, pageNumber, boundingBox, content, enclosing?.btStart);

      // An earlier round (or an earlier fix in this same batch) may have
      // already backplated this exact run -- verify it in place rather than
      // stacking another rect on top. Position-matched against THIS run's
      // own rect, not just "some backplate precedes the same BT": several
      // DIFFERENT runs can legitimately share one enclosing BT, each with
      // its own correctly-separate backplate -- see findPrecedingBackplate's
      // own doc comment for the real incident (duplicate rects piling up on
      // one page, every round, for the SAME run) this guards against.
      if (enclosing) {
        const existing = findPrecedingBackplate(content, enclosing.btStart, rect);
        if (existing) {
          // The recolour tiers above wrote the text in an extreme colour
          // chosen against the audit's background, which can be the
          // backplate's own colour (black text on a black backplate). The
          // backplate was drawn for the ORIGINAL text colour: put that back
          // before verifying it, and keep it whatever the verdict.
          await this.writeContentLocked(doc, pageNumber, content);
          const existingColorHex = unitRgbToHex(existing.color);
          const existingBuffer = await this.extractSinglePageBuffer(doc, pageNumber);
          const existingVerification = existingBuffer
            ? await verifyBackplateContrast(existingBuffer, 1, boundingBox, cd.requiredRatio, existingColorHex)
            : null;
          if (existingVerification && existingVerification.passes && !existingVerification.uncertain) {
            return {
              issueId,
              success: true,
              before,
              after: `already backplated ${existingColorHex} in an earlier round (re-verified ${existingVerification.ratio}:1)`,
            };
          }
          return {
            issueId,
            success: false,
            before,
            after: 'unknown',
            error: `A backplate (${existingColorHex}) was already applied here in an earlier round but this location still ` +
              `${existingVerification ? `measures ${existingVerification.ratio}:1 (required ${cd.requiredRatio}:1)` : 'cannot be confidently measured'} -- ` +
              'declining to stack another backplate rect on top of it; needs manual investigation',
          };
        }
      }

      const trueTextRgb =
        match.restoreColorOverride ??
        (match.internalFillColorOp
          ? findPrecedingColor(content, match.internalFillColorOp.end, (csName, nums) => resolveSourceColor(doc, pageNumber, csName, nums))
          : originalRgb);
      if (!trueTextRgb) {
        return { issueId, success: false, before, after: 'unknown', error: 'Could not determine the text run\'s true color for backplate contrast' };
      }
      const backplateColorHex = computeCompliantColor(cd.background, unitRgbToHex(trueTextRgb), EXTREME_TARGET_RATIO).color;
      // Stop-rule guard, before anything is written: never a plate that
      // would not sit behind upright text, or whose colour is too close to
      // the text's -- either hides text. See backplateRefusal.
      const fillMode = textRenderModesInRange(content, match.start, match.end).every((m) => m === 0);
      const renderedText = enclosing && fillMode ? await this.renderedTextColor(doc, pageNumber, content, match.start, match.end) : null;
      const refusal = enclosing
        ? backplateRefusal({
          ctm: enclosing.ctm,
          textMatrices: textMatricesOverRun(content, enclosing.btStart, match.start, match.end),
          plateRgb: hexToUnitRgb(backplateColorHex),
          textRgbs: [trueTextRgb, renderedText],
          requiredRatio: cd.requiredRatio,
        })
        : null;
      if (refusal) backplateFailureDetail = `did not draw a backplate: ${refusal}`;
      // A plate clipped short of the run (it stops at text drawn earlier,
      // which it must not paint over) is not drawn: verification samples
      // from the baseline up and would report the run fixed with its
      // descenders still on the original background. The issue stays open.
      const coversRun = backplateCoversRun(rect, boundingBox);
      if (enclosing && !refusal && !coversRun) {
        backplateFailureDetail = 'did not draw a backplate: text drawn earlier sits too close to this run for a plate to ' +
          'cover all of it (its descenders) without painting over that text';
      }
      const spliced = enclosing && !refusal && coversRun
        ? spliceBackplate(content, enclosing, rect, hexToUnitRgb(backplateColorHex), (csName, nums) => resolveSourceColor(doc, pageNumber, csName, nums))
        : null;
      if (enclosing && !refusal && coversRun && !spliced) {
        backplateFailureDetail = 'also tried a backplate, but the splice itself failed';
      }

      if (spliced) {
        await this.writeContentLocked(doc, pageNumber, spliced);
        // A backplate is a new fill: the page's cached operator list is stale.
        pageOperatorListCache.get(doc)?.delete(pageNumber);
        // NOT verify() -- that calls verifyContrastInRegion with cd.background
        // as a hint, a value that no longer exists anywhere in the sampled
        // region now that the backplate covers it. verifyBackplateContrast
        // uses the backplate's own known color directly instead of
        // re-searching for a background that isn't there anymore. See its
        // own doc comment for the real, live-reproduced failure this fixes.
        // Page-scoped, not doc.save() on the whole shared document -- same
        // reasoning as verify() above.
        const backplateBuffer = await this.extractSinglePageBuffer(doc, pageNumber);
        const backplateVerification = backplateBuffer
          ? await verifyBackplateContrast(backplateBuffer, 1, boundingBox, cd.requiredRatio, backplateColorHex)
          : null;
        if (backplateVerification && backplateVerification.passes && !backplateVerification.uncertain) {
          logger.info(
            `[ContrastWriter] Backplate ${backplateColorHex} behind original text verified ` +
            `(${backplateVerification.ratio}:1) on page ${pageNumber}`
          );
          // Register this backplate's real footprint (converted back to
          // top-left-origin PDF points -- computeBackplateRect's own `rect`
          // is bottom-left-origin, for the `re` operator it feeds) so a
          // LATER same-page issue's own verification excludes it. See
          // verifyContrastInRegion's extraExcludeRects doc comment.
          if (backplateExclusionRects) {
            backplateExclusionRects.push({
              x: rect.x,
              y: boundingBox.pageHeight - (rect.y + rect.height),
              width: rect.width,
              height: rect.height,
            });
          }
          return {
            issueId,
            success: true,
            before,
            after: `backplate ${backplateColorHex} behind original text (verified ${backplateVerification.ratio}:1)`,
          };
        }
        // Backplate didn't verify either -- revert before falling through
        // to the unchanged failure path below (which itself reverts again,
        // harmlessly, from the same pristine `content`).
        await this.writeContentLocked(doc, pageNumber, content);
        backplateFailureDetail = `also tried a backplate (${backplateColorHex}), which measured ` +
          `${backplateVerification?.ratio ?? 'unknown'}:1 (required ${cd.requiredRatio}:1)`;
      }
    }

    if (!verification || !verification.passes || verification.uncertain) {
      // applyColor() above already mutated the shared `doc` (possibly
      // twice, including the extreme escalation) -- since this is being
      // reported as a failure, `doc` must not retain that unverified
      // change. `content` is the pristine pre-fix page content decoded at
      // the top of this method (applyColor always splices from it fresh,
      // never from a prior write), so writing it back is a full revert.
      // Without this, AiAnalysisService.applyApprovedSuggestions() saving
      // this same `doc` -- which it does whenever any OTHER fix in the
      // same batch succeeds -- would silently persist this "failed" color
      // change into the final output anyway.
      await this.writeContentLocked(doc, pageNumber, content);
      // backplateFailureDetail (set above, if that tier was attempted at
      // all) always describes the LAST thing this method actually tried --
      // appending it keeps the message honest instead of implying the
      // extreme-color escalation was the only thing attempted.
      const error = (verification?.uncertain
        ? 'Could not confidently measure the background near this text (every nearby sampled region showed ' +
          'meaningful color variation -- either adjacent contamination, or a genuinely non-uniform background ' +
          'like a photo or gradient) — skipping rather than risking a false pass/fail; likely needs manual review'
        : `Fix did not verify even after escalating to ${appliedColor} ` +
          `(measured ${verification?.ratio ?? 'unknown'}:1, required ${cd.requiredRatio}:1)`
      ) + (backplateFailureDetail ? ` -- ${backplateFailureDetail}` : '');
      return { issueId, success: false, before, after: 'unknown', error };
    }

    logger.info(
      `[ContrastWriter] fixColorContrast: ${cd.foreground} -> ${appliedColor} on page ${pageNumber} ` +
      `(${cd.ratio}:1 measured -> ${verification.ratio}:1 verified)`
    );

    return {
      issueId,
      success: true,
      before,
      after: `${appliedColor} on ${cd.background} (verified ${verification.ratio}:1)`,
    };
  }
}

export const pdfContrastWriterService = new PdfContrastWriterService();
