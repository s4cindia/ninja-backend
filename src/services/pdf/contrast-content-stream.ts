// Locates the content-stream byte range of a specific text *run* — the
// sequence of consecutive text-showing operators (Tj/TJ/'/") between one
// positioning op (Td/TD/Tm/T*) and the next — given the device-space anchor
// point of the text a color-contrast issue was flagged against. A `BT…ET`
// text object commonly holds many such runs (one per line of a paragraph);
// anchoring to the whole object rather than the individual run would only
// ever find the first line. Read-only — this only finds a byte range; the
// writer does the actual rewrite.
//
// Reuses `tokenize()` from the Seam C content-stream tagger (proven, tested,
// exported for this purpose) but implements its own CTM/text-matrix walker
// rather than calling into `tagContentStream()` directly — that function is
// live production code for the untagged-PDF autotag pipeline, and this
// feature has a different matching problem (nearest-point-to-one-target,
// not zone-band assignment). Duplicating ~40 lines of state tracking here
// keeps this feature fully isolated from that path. A shared
// `walkTextObjects()` primitive is a reasonable future refactor once this
// path is proven, not before.
//
// Same axis-aligned assumption as content-stream.ts: CTM/text matrices track
// only scale+translate (a, d, e, f), not full rotation/skew. Callers must
// refuse to correlate on rotated pages (page.rotation !== 0) — that guard
// lives at the call site (Phase B3), not here, since this module has no
// notion of page metadata.

import { tokenize } from '../zone-extractor/seam-c/content-stream';

type Token = ReturnType<typeof tokenize>[number];

/**
 * `tokenize`, with inline image data (BI <dict> ID <data> EI) skipped: the
 * bytes between ID and EI are image samples, not operators, so they produce
 * no tokens. Raw `tokenize` reads them as content -- a byte run that looks
 * like `Q`, `rg` or `Tj` becomes an operator, and a `(` byte starts a string
 * that swallows the real operators after the image -- which would corrupt
 * every colour state, restore and splice-guard computation here. The BI,
 * dictionary, ID and EI tokens themselves are kept.
 *
 * EI is found as the first `EI` after the data that is preceded by white
 * space and followed by white space or the end of the stream (the
 * PDF32000-1:2008 §8.9.7 delimiting; image data containing that exact byte
 * sequence is ambiguous in every reader).
 *
 * Results are cached for the last few content strings: one contrast fix
 * walks the same page content several times (state, kind, guard, shows).
 */
const TOKEN_CACHE_MAX = 8;
const tokenCache = new Map<string, readonly Token[]>();

function tokenizeContent(content: string): readonly Token[] {
  const hit = tokenCache.get(content);
  if (hit) {
    // Refresh recency.
    tokenCache.delete(content);
    tokenCache.set(content, hit);
    return hit;
  }
  const out: Token[] = [];
  let base = 0;
  for (;;) {
    const part = tokenize(content.slice(base));
    let resumeAt: number | null = null;
    for (let i = 0; i < part.length; i++) {
      const tk = part[i];
      const abs: Token = { ...tk, start: tk.start + base, end: tk.end + base };
      out.push(abs);
      // The inline-image dictionary's only bare keywords are true/false/null.
      if (abs.t === 'op' && abs.v === 'ID'
        && out.slice(0, -1).reverse().find((t) => t.t === 'op' && t.v !== 'true' && t.v !== 'false' && t.v !== 'null')?.v === 'BI') {
        // Data starts after the single white-space byte that ends ID.
        const dataStart = abs.end + 1;
        const ei = /\sEI(?=\s|$)/.exec(content.slice(dataStart));
        if (!ei) return cacheTokens(content, out); // unterminated: nothing after ID is content
        const eiStart = dataStart + ei.index + 1;
        out.push({ t: 'op', v: 'EI', start: eiStart, end: eiStart + 2 });
        resumeAt = eiStart + 2;
        break;
      }
    }
    if (resumeAt === null) return cacheTokens(content, out);
    base = resumeAt;
  }
}

function cacheTokens(content: string, tokens: Token[]): readonly Token[] {
  if (tokenCache.size >= TOKEN_CACHE_MAX) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(content, tokens);
  return tokens;
}

export interface TextRunMatch {
  /** Byte offset where this run begins (right after the positioning op that placed it, or right after `BT` for the object's first run). */
  start: number;
  /** Byte offset where this run ends (right before the next positioning op, or right before `ET`). */
  end: number;
  /** 0-1. Reflects match distance and, when true, is reduced for ambiguity — never a claim about fix correctness beyond "this is the right span". */
  confidence: number;
  /** True when a near-equally-close runner-up run exists, or the run's fill color changes mid-run. */
  ambiguous: boolean;
  /**
   * Byte range of the single internal fill-color operator (operands through
   * the operator keyword) within [start,end), when exactly one exists.
   *
   * A run commonly carries its own dedicated color op right before its show
   * op (e.g. pdf-lib emits `BT\n0.6 0.6 0.6 rg\n...\nTj\n...\nET` for a
   * single-line text object — the whole object is one run, and this is that
   * run's op). Undefined when zero internal fill ops exist, meaning the
   * run's color is inherited from outside its own span (an earlier sibling
   * run in the same text object, or state from before `BT`). Always
   * undefined when `ambiguous` is true from a mixed-color run.
   */
  internalFillColorOp?: { start: number; end: number };
  /**
   * Byte offset right after the run's own LAST show op -- NOT the same as
   * `end`, which can extend further to include trailing graphics-state
   * setup for whatever the NEXT run shows (a run only closes on a
   * positioning op, not on "no more shows follow"). A caller restoring this
   * run's original color after writing a fix (pdf-contrast-writer.service.ts
   * always does) must insert that restore here, not at `end` -- inserting
   * after a trailing color op belonging to the next run would fire AFTER
   * that op and silently override its color instead of restoring this run's.
   */
  lastShowEnd: number;
  /**
   * Distance (PDF points) from the target to this run's anchor. Set on
   * position matches (locateTextRun, and locateTextRunsForPage's direct
   * matches); absent from sibling and ordinal-pairing matches. Not read by
   * the contrast writer; table-content-tagger.ts's matchCellRanges
   * uses it with `runnerUpDistance` to accept a run the target sits exactly
   * on (see its exact-anchor rule).
   */
  distance?: number;
  /**
   * Distance (PDF points) from the target to the next-closest run's anchor
   * within the tolerance; undefined when there is none, or when `distance`
   * is undefined.
   */
  runnerUpDistance?: number;
  /**
   * The run's TRUE final rendered color (parsed from its LAST internal fill
   * op), present whenever the run has one or more internal fill ops at all
   * -- set by locateTextRunsForPage's multi-segment matching, always
   * undefined from plain locateTextRun. Overrides the caller-supplied
   * `cd.foreground` for the restore-after-run splice: fixing a NON-last
   * colored segment of a multi-color run (e.g. segment 1 of "black RED
   * black") must restore to the run's real trailing color (black, from the
   * last internal op) after the run ends, not to the FIXED segment's own
   * original color (red) -- using the wrong value here would silently
   * leave the graphics state on the wrong color for whatever renders next,
   * a new contrast defect this module must never introduce. See
   * locateTextRunsForPage's own doc comment for the full reasoning.
   *
   * No longer read by pdf-contrast-writer.service.ts's fixColorContrast:
   * even the run's own TRUE final color isn't always what unrelated LATER
   * content in the stream actually needs restored (confirmed live on
   * T2.pdf -- see findPrecedingColor's own doc comment for the
   * real incident and the fix, which derives the restore value directly
   * from the stream instead). Left in place, still computed and still
   * asserted by its own tests, since it's a real, separately-useful piece
   * of run analysis (the run's true trailing color) a future caller could
   * still want -- not removed here since that's a larger, separate cleanup
   * than this fix's own scope.
   */
  restoreColorOverride?: [number, number, number];
  /**
   * Device-space anchor position (this run's own first show op), present
   * only when the run was found via `findSiblingRuns` -- a position-matched
   * run (plain `locateTextRun`/`locateTextRunsForPage`) already has the
   * caller's own target x/baselineY for this purpose, so leaving these
   * undefined there is deliberate, not an oversight. A caller building a
   * boundingBox to fix/verify a sibling run (which has no audit-supplied
   * bbox of its own) anchors it here.
   */
  anchorX?: number;
  anchorY?: number;
}

interface TextUnit {
  start: number;
  end: number;
  anchorX: number | null;
  anchorY: number | null;
  /**
   * Byte offset right after the run's LAST show op (Tj/TJ/'/"), or null if
   * the run never shows anything (shouldn't happen for a pushed unit, since
   * flushRun only pushes when runHasShow is true, but kept nullable rather
   * than asserted). A color-setting op after this point paints nothing
   * within this run -- the run ends via a positioning op, not a show op, so
   * content between the last show and the run's own `end` is graphics-state
   * setup for whatever the NEXT run shows, not this one's own color.
   */
  lastShowEnd: number | null;
  /**
   * The text line matrix's own Y-scale (|tlmD|) in effect when this run's
   * first show op fired -- a reliable proxy for the run's rendered font
   * size (Tm's a/d directly encode effective size for a unit-size font
   * resource, the near-universal case; confirmed real: `10 0 0 10 Tm`
   * ordinary text vs. `5.83 0 0 5.83 Tm` a subscript). Used only to gate
   * locateTextRunFromUnits' proximity-ambiguity check against a nearby
   * subscript/superscript glyph -- see SUBSCRIPT_SCALE_RATIO_THRESHOLD.
   */
  scaleY: number;
  /**
   * The active clip rectangle (device space, axis-aligned only -- same
   * convention as this file's CTM tracking) in effect when this run's first
   * show op fired, or null if no `re`+`W`/`W*` clip is active at that point.
   * Only the common `x y w h re` + `W n` pattern is recognized; a `W`/`W*`
   * with no preceding `re` since the last operator leaves this unchanged
   * (permissive -- see prepareClipExclusionCheck's own doc comment for why
   * under-detecting a clip is the safe failure mode here, not over-detecting
   * one).
   */
  clipRect: Rect | null;
}

/** Device-space axis-aligned rectangle (see TextUnit.clipRect). */
interface Rect { x: number; y: number; w: number; h: number }

function intersectRect(a: Rect | null, b: Rect): Rect {
  if (!a) return b;
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  return { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) };
}

const num = (t: { t: string; v: string } | undefined): number => (t && t.t === 'n' ? parseFloat(t.v) : 0);

// Distance (PDF points) → confidence, matching content-stream.ts's own
// nearest-within-12pt convention for the outer tolerance.
const CONFIDENCE_TIERS: Array<{ maxDist: number; confidence: number }> = [
  { maxDist: 2, confidence: 0.95 },
  { maxDist: 6, confidence: 0.80 },
  { maxDist: 12, confidence: 0.60 },
];

// A runner-up this close to the best match makes the correlation unreliable
// (e.g. two lines at nearly the same position — adjacent columns/rows).
const AMBIGUITY_MARGIN = 4;

// A CONFIDENCE step subtracted when a match is otherwise usable but ambiguous.
const AMBIGUITY_PENALTY = 0.2;

// Below this ratio (smaller run's own scaleY / larger run's), a nearby
// runner-up is treated as a subscript/superscript glyph attached to the
// SAME semantic unit as the best match, not a genuinely separate competing
// candidate -- exempted from the proximity-ambiguity penalty above.
//
// Real incident, confirmed live on T2.pdf: statistical notation
// like "H₀ true"/"B₁ (1 time/wk)" renders each subscript ("0"/"1") as its
// own tiny run positioned just before the following word, close enough to
// trigger AMBIGUITY_MARGIN even though there's no genuine ambiguity about
// which run a contrast issue targets -- the subscript is never itself a
// plausible alternate target. Measured scale ratio in BOTH real cases:
// 5.83/10 = 0.583 and 5.247/9 = 0.583 exactly -- a standard subscript-scale
// convention, not a coincidence. 0.75 sits with real margin above that
// (comfortably exempts genuine subscripts) and below 1.0 (a genuine
// same-size collision, e.g. two ordinary adjacent table-column values,
// keeps the existing ambiguity behavior completely unchanged).
const SUBSCRIPT_SCALE_RATIO_THRESHOLD = 0.75;

// Fill-color operators only (lowercase — sets the color Tj actually renders
// with under the default, near-universal fill text-rendering mode). Stroke
// operators (RG/G/K/SC/SCN, uppercase) are deliberately excluded: they don't
// affect Tj's rendered fill color and are noise for this purpose.
const FILL_COLOR_OPS = new Set(['rg', 'g', 'k', 'sc', 'scn']);

function confidenceForDistance(dist: number): number {
  for (const tier of CONFIDENCE_TIERS) {
    if (dist <= tier.maxDist) return tier.confidence;
  }
  return 0;
}

/**
 * Finds every fill-color operator within [rangeStart, rangeEnd), returning
 * each one's full span (its operand tokens through the operator keyword).
 * Mirrors tagContentStream's operand-accumulation pattern: non-operator
 * tokens accumulate as pending operands; every operator (color or not)
 * resets the accumulator, so only the operands immediately preceding a
 * given color op are attributed to it.
 */
function findFillColorOps(
  tokens: readonly Token[],
  rangeStart: number,
  rangeEnd: number
): Array<{ start: number; end: number }> {
  const ops: Array<{ start: number; end: number }> = [];
  let pendingStart: number | null = null;

  for (let i = firstTokenAtOrAfter(tokens, rangeStart); i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.start >= rangeEnd) break;

    if (tk.t !== 'op') {
      if (pendingStart === null) pendingStart = tk.start;
      continue;
    }
    if (FILL_COLOR_OPS.has(tk.v)) {
      ops.push({ start: pendingStart ?? tk.start, end: tk.end });
    }
    pendingStart = null;
  }

  return ops;
}

/**
 * Index of the first token starting at or after `pos` (tokens are in stream
 * order), so a scan of one range need not walk the page from its start.
 */
function firstTokenAtOrAfter(tokens: readonly Token[], pos: number): number {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tokens[mid].start < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Walks the tokenized content stream, collecting one unit per text *run* —
 * the span of consecutive show ops (Tj/TJ/'/") between one positioning op
 * (Td/TD/Tm/T*, or `BT` for the object's first run) and the next. A run's
 * anchor is the device-space position in effect when its first show op
 * fires. Ends a run (and starts the next) on every positioning op and on
 * `ET`; a bare color-setting op does not end a run — it's expected to sit
 * inside a run's own span (see `internalFillColorOp` on TextRunMatch).
 *
 * Live-confirmed bug (real 805-page document): `Td`/`TD`'s tx/ty — and
 * `T*`/`'`/`"`'s TL-derived offset — are expressed in *text space*, not
 * device space (PDF32000-1:2008 §9.4.2). Per spec they must be transformed
 * through the *current* text line matrix's own scale before being folded
 * into the running device-space position; this previously accumulated them
 * as raw, unscaled numbers. A line positioned via a fresh `Tm` (which sets
 * an absolute device-space position via its own e/f directly) always
 * anchored correctly; every subsequent `Td`-positioned continuation line
 * within the same scaled text object was wrong, and the error compounded
 * with each further `Td` — confirmed on a real TOC page where 116 of 120
 * text units are `Td`-positioned: distance to the correct anchor grew
 * roughly linearly down the page (115pt -> 535pt over 11 lines), so every
 * one of them missed the 12pt tolerance and locateTextRun returned null.
 * 42% of contrast issues document-wide failed to locate for this reason.
 * Tracks only the line matrix's scale (tlmA, tlmD), matching this file's
 * existing axis-aligned-only convention for the graphics-state CTM above —
 * b/c (rotation/skew) are assumed zero throughout, same assumption content-
 * stream.ts's caller-side rotation guard already depends on.
 */
function findTextUnits(tokens: readonly Token[]): TextUnit[] {
  const units: TextUnit[] = [];

  type Ctm = { a: number; d: number; e: number; f: number };
  let ctm: Ctm = { a: 1, d: 1, e: 0, f: 0 };
  const ctmStack: Ctm[] = [];
  // Active clip region (see TextUnit.clipRect) -- pushed/popped by q/Q
  // exactly like ctm, since a clip path is graphics state too
  // (PDF32000-1:2008 8.5.4).
  let currentClip: Rect | null = null;
  const clipStack: Array<Rect | null> = [];
  // The most recent `re` rectangle's device-space box, remembered only until
  // the next operator fires (cleared below) -- committed into currentClip
  // when immediately followed by `W`/`W*`, the only clip-construction shape
  // this walker recognizes (see TextUnit.clipRect's own doc comment).
  let pendingClipRect: Rect | null = null;
  let tld = 0;
  let tmE = 0;
  let tmF = 0;
  // Current text line matrix's own scale — set by Tm, reset by BT. Td/TD/T*
  // offsets are in text space and must be scaled by these before they can
  // be folded into tmE/tmF, which deviceX/deviceY treat as already in the
  // same space Tm's own e/f are in (device space, since Tm replaces the
  // whole matrix at once rather than accumulating relative to it).
  //
  // A literal 0 parsed from Tm is kept as-is, not defaulted to 1: a Tm with
  // a genuinely zero a or d component means Td/TD/T* contribute nothing
  // along that axis, and forcing it to 1 would silently invent a scale the
  // matrix doesn't have. This only matters for a Tm this module can't
  // represent anyway (b/c rotation/skew, always ignored here) leaking a
  // collapsed diagonal through — in that case, multiple runs freezing onto
  // the same anchor is caught by locateTextRun's own proximity-ambiguity
  // check below, same safety net that already covers any other same-point
  // collision.
  let tlmA = 1;
  let tlmD = 1;
  const operands: Array<{ t: string; v: string; start: number; end: number }> = [];

  let runStart = -1;
  let runHasShow = false;
  let runAnchorX: number | null = null;
  let runAnchorY: number | null = null;
  let runLastShowEnd: number | null = null;
  let runScaleY = 1;
  let runClipRect: Rect | null = null;

  const deviceX = (tE: number): number => ctm.a * tE + ctm.e;
  const deviceY = (tF: number): number => ctm.d * tF + ctm.f;

  const flushRun = (endPos: number): void => {
    if (runHasShow) units.push({ start: runStart, end: endPos, anchorX: runAnchorX, anchorY: runAnchorY, lastShowEnd: runLastShowEnd, scaleY: runScaleY, clipRect: runClipRect });
    runHasShow = false;
    runAnchorX = null;
    runAnchorY = null;
    runLastShowEnd = null;
    runClipRect = null;
  };

  // A run's `end` must land BEFORE the next positioning op's own operands
  // (matching this file's documented contract: "right before the next
  // positioning op"), not merely before the operator keyword itself --
  // Td/TD/Tm take numeric operands of their own, written before the
  // keyword in PDF's postfix syntax, so `tk.start` (the keyword's own
  // start) still sits BETWEEN those operands and the keyword. A caller
  // inserting a restore-color op at run.end (spliceColorFix always does,
  // right after every fix) would splice it into that exact same gap,
  // corrupting the FOLLOWING run's positioning call the same way an
  // unfixed run.start once corrupted THIS run's own. `operands` holds
  // only tokens accumulated since the last operator fired (cleared after
  // every one), so its first entry -- when non-empty -- is exactly this
  // upcoming operator's own first operand. T*/ET take no operands, so
  // `operands` is empty at that point and this correctly falls back to
  // the keyword's own start.
  const runEndBeforePendingOperands = (nextOpToken: { start: number }): number =>
    operands.length > 0 ? operands[0].start : nextOpToken.start;

  for (const tk of tokens) {
    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;
    switch (op) {
      case 'q': ctmStack.push({ ...ctm }); clipStack.push(currentClip); break;
      case 'Q': {
        const p = ctmStack.pop(); if (p) ctm = { ...p };
        currentClip = clipStack.length > 0 ? clipStack.pop()! : currentClip;
        break;
      }
      case 'cm': {
        const a = num(operands[operands.length - 6]);
        const d = num(operands[operands.length - 3]);
        const e = num(operands[operands.length - 2]);
        const f = num(operands[operands.length - 1]);
        ctm = { a: ctm.a * a, d: ctm.d * d, e: ctm.a * e + ctm.e, f: ctm.d * f + ctm.f };
        break;
      }
      // Only the common `x y w h re` rectangle-clip shape is recognized --
      // remembered until the very next operator (cleared below), committed
      // into currentClip only when that next operator is W/W*. An arbitrary
      // polygon clip (moveto/lineto) is never captured, leaving currentClip
      // unchanged -- see TextUnit.clipRect's doc comment for why that's the
      // safe failure mode.
      case 're': {
        const rx = num(operands[operands.length - 4]);
        const ry = num(operands[operands.length - 3]);
        const rw = num(operands[operands.length - 2]);
        const rh = num(operands[operands.length - 1]);
        const corners: Array<[number, number]> = [[rx, ry], [rx + rw, ry], [rx, ry + rh], [rx + rw, ry + rh]];
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const [ux, uy] of corners) {
          const dx = deviceX(ux), dy = deviceY(uy);
          if (dx < minX) minX = dx; if (dx > maxX) maxX = dx;
          if (dy < minY) minY = dy; if (dy > maxY) maxY = dy;
        }
        pendingClipRect = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
        break;
      }
      case 'W': case 'W*':
        if (pendingClipRect) currentClip = intersectRect(currentClip, pendingClipRect);
        break;
      case 'BT': tmE = 0; tmF = 0; tlmA = 1; tlmD = 1; runStart = tk.end; runHasShow = false; runAnchorX = null; runAnchorY = null; runLastShowEnd = null; runClipRect = null; break;
      case 'TL': tld = num(operands[operands.length - 1]); break;
      // A positioning op only ends the current run if a show op has already
      // fired since it began — otherwise this is still the run's lead-in
      // (e.g. a color op followed by a Tm, both before the first Tj) and
      // must stay part of the same run's span, not get cut off from it.
      //
      // runStart = tk.end (not tk.start) on every branch below: the new
      // run must begin strictly AFTER the positioning operator, matching
      // this file's own documented contract on TextRunMatch.start ("right
      // after the positioning op that placed it"). Td/TD/Tm take their own
      // preceding numeric operands (unlike BT, which takes none) -- using
      // tk.start instead put those operands INSIDE the new run's reported
      // span, meaning a caller inserting new content at that boundary (the
      // common case: color inherited from outside the run, so
      // spliceColorFix inserts right at run.start) spliced its insertion
      // BETWEEN the operands and their own operator, corrupting the
      // positioning call. Confirmed live: a real X2 page's second
      // line, positioned via a relative Td (not T*), silently failed to
      // move after a color-fix write -- pdf.js's error recovery meant a
      // completely different content stream elsewhere on the page (or
      // background) is what the writer's fix-and-verify loop kept
      // measuring, driving the recurring documentwide symptom "recoloring
      // has no measurable effect, same ratio before and after every
      // escalation attempt." T* takes no operands of its own, so this
      // never corrupted anything there -- purely why the existing
      // multi-line fixture (which uses T* for its continuation lines)
      // never caught it.
      case 'Td': case 'TD': {
        if (runHasShow) { flushRun(runEndBeforePendingOperands(tk)); runStart = tk.end; }
        const tx = num(operands[operands.length - 2]);
        const ty = num(operands[operands.length - 1]);
        if (op === 'TD') tld = -ty;
        tmE += tlmA * tx;
        tmF += tlmD * ty;
        break;
      }
      case 'Tm':
        if (runHasShow) { flushRun(runEndBeforePendingOperands(tk)); runStart = tk.end; }
        tlmA = num(operands[operands.length - 6]);
        tlmD = num(operands[operands.length - 3]);
        tmE = num(operands[operands.length - 2]);
        tmF = num(operands[operands.length - 1]);
        break;
      case 'T*':
        if (runHasShow) { flushRun(runEndBeforePendingOperands(tk)); runStart = tk.end; }
        tmF -= tlmD * tld;
        break;
      case 'Tj': case 'TJ': {
        if (!runHasShow) { runAnchorX = deviceX(tmE); runAnchorY = deviceY(tmF); runScaleY = Math.abs(tlmD); runClipRect = currentClip; runHasShow = true; }
        runLastShowEnd = tk.end;
        break;
      }
      // `'`/`"` are a positioning move (T*'s tmF shift) FUSED with a show
      // op in one operator -- unlike Tj/TJ above, they can legitimately
      // start a NEW run (CodeRabbit finding on PR #544): treating them as
      // "just another show in the current run" (the original code) kept a
      // PRIOR line's anchor for the new, differently-positioned line the
      // quote actually shows, so a target near the quoted line either
      // matched the wrong (first) line's span or missed entirely. Mirrors
      // the Td/TD/Tm/T* pattern above: flush before the quote's own
      // operand(s) (runEndBeforePendingOperands -- '`'` takes one string
      // operand, `"` takes two numbers plus a string; either way `operands`
      // holds only tokens accumulated since the last operator fired), then
      // start the new run there and compute ITS OWN anchor after the move,
      // rather than reusing whatever anchor an earlier Tj already set.
      case "'": case '"': {
        if (runHasShow) {
          const nextRunStart = runEndBeforePendingOperands(tk);
          flushRun(nextRunStart);
          runStart = nextRunStart;
        }
        tmF -= tlmD * tld;
        runAnchorX = deviceX(tmE);
        runAnchorY = deviceY(tmF);
        runScaleY = Math.abs(tlmD);
        runClipRect = currentClip;
        runHasShow = true;
        runLastShowEnd = tk.end;
        break;
      }
      case 'ET': flushRun(tk.start); break;
      default: break;
    }
    if (op !== 're') pendingClipRect = null;
    operands.length = 0;
  }

  return units;
}

export interface EnclosingTextObject {
  /** Byte offset of the `BT` operator that opens the text object containing `runStart`. */
  btStart: number;
  /** The CTM (scale+translate only, matching this file's axis-aligned-only convention) in effect at `btStart`. */
  ctm: { a: number; d: number; e: number; f: number };
}

/**
 * Finds the `BT` that opens the text object containing byte offset
 * `runStart` (typically a `TextRunMatch.start`/`end`), plus the CTM in
 * effect at that point. `q`/`Q` — and therefore path-painting operators like
 * `re`/`f` — are illegal inside `BT…ET` (PDF32000-1:2008 Annex A), so a
 * caller wanting to draw something (e.g. a backplate rectangle) "behind" a
 * located text run must insert it before the run's *enclosing* `BT`, not at
 * the run's own start/end — this locates that insertion point. The CTM is
 * returned so the caller can counteract it (e.g. via its own `q [inverse]
 * cm ... Q` wrapper) and draw in plain device-space coordinates regardless
 * of whatever transform is already ambient at the insertion point.
 *
 * Returns null if `runStart` isn't actually inside a `BT…ET` block (should
 * not happen for a genuine `TextRunMatch`, but this module makes no
 * assumption about caller correctness).
 */
// b/c non-zero beyond this is treated as a genuine shear/rotation, not
// floating-point noise from the content stream's own decimal formatting.
const SHEAR_EPSILON = 1e-6;

export function locateEnclosingTextObject(content: string, runStart: number): EnclosingTextObject | null {
  const tokens = tokenizeContent(content);

  // CodeRabbit finding on PR #545: this module's a/d/e/f-only Ctm tracks
  // scale+translate and silently drops a `cm`'s b/c (rotation/skew)
  // operands -- fine for locateTextRun's anchor matching (a wrong anchor
  // there just costs a match, not a wrong paint), but spliceBackplate
  // inverts the returned ctm and draws a real rectangle through it: a local
  // shear (possible even on a page with zero page-level rotation, e.g.
  // `1 0.1 0 1 0 0 cm` before BT) silently becomes an identity inverse,
  // painting a skewed or misplaced backplate. `sheared` is tracked as part
  // of the CTM state itself (saved/restored by q/Q exactly like a/d/e/f) --
  // a shear applied and then properly reverted via q/cm[shear]/Q before
  // reaching btStart must NOT taint the result. Reject rather than guess
  // when a shear IS still in effect at btStart, matching this whole
  // subsystem's governing "bail to failure, don't guess" principle --
  // support for genuinely sheared content is a real, separate undertaking
  // (tracking and inverting the full 6-component affine matrix), not a
  // quick fix.
  type Ctm = { a: number; d: number; e: number; f: number; sheared: boolean };
  let ctm: Ctm = { a: 1, d: 1, e: 0, f: 0, sheared: false };
  const ctmStack: Ctm[] = [];
  const operands: Array<{ t: string; v: string; start: number; end: number }> = [];

  let btStart: number | null = null;
  let btCtm: Ctm | null = null;

  for (const tk of tokens) {
    if (tk.start >= runStart) break;
    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;
    switch (op) {
      case 'q': ctmStack.push({ ...ctm }); break;
      case 'Q': { const p = ctmStack.pop(); if (p) ctm = { ...p }; break; }
      case 'cm': {
        const a = num(operands[operands.length - 6]);
        const b = num(operands[operands.length - 5]);
        const c = num(operands[operands.length - 4]);
        const d = num(operands[operands.length - 3]);
        const e = num(operands[operands.length - 2]);
        const f = num(operands[operands.length - 1]);
        const thisOpSheared = Math.abs(b) > SHEAR_EPSILON || Math.abs(c) > SHEAR_EPSILON;
        ctm = {
          a: ctm.a * a, d: ctm.d * d, e: ctm.a * e + ctm.e, f: ctm.d * f + ctm.f,
          sheared: ctm.sheared || thisOpSheared,
        };
        break;
      }
      case 'BT': btStart = tk.start; btCtm = { ...ctm }; break;
      case 'ET': btStart = null; btCtm = null; break;
      default: break;
    }
    operands.length = 0;
  }

  if (btStart === null || btCtm === null || btCtm.sheared) return null;
  return { btStart, ctm: btCtm };
}

/**
 * The CTM (scale+translate only, same axis-aligned-only convention as
 * EnclosingTextObject) in effect immediately before byte offset `position`
 * -- unlike locateEnclosingTextObject, `position` need not be inside a
 * `BT…ET` block at all. Used by pdf-structure-writer.service.ts's
 * fixInvisibleTextArtifact to confirm a text run being relocated out of a
 * real tagged region has the SAME ambient transform at both its original
 * position and the destination it's being moved to -- if they differ, the
 * run's own absolute Tm coordinates would render at a different page
 * position after the move, a real (if usually small) visual regression
 * this fix must never silently risk. Returns null when a shear/rotation is
 * in effect at `position` (see SHEAR_EPSILON's call site above for why
 * that case is refused rather than compensated for).
 */
export function computeCtmAt(content: string, position: number): { a: number; d: number; e: number; f: number } | null {
  const tokens = tokenizeContent(content);
  type Ctm = { a: number; d: number; e: number; f: number; sheared: boolean };
  let ctm: Ctm = { a: 1, d: 1, e: 0, f: 0, sheared: false };
  const ctmStack: Ctm[] = [];
  const operands: Array<{ t: string; v: string; start: number; end: number }> = [];

  for (const tk of tokens) {
    if (tk.start >= position) break;
    if (tk.t !== 'op') { operands.push(tk); continue; }
    switch (tk.v) {
      case 'q': ctmStack.push({ ...ctm }); break;
      case 'Q': { const p = ctmStack.pop(); if (p) ctm = { ...p }; break; }
      case 'cm': {
        const a = num(operands[operands.length - 6]);
        const b = num(operands[operands.length - 5]);
        const c = num(operands[operands.length - 4]);
        const d = num(operands[operands.length - 3]);
        const e = num(operands[operands.length - 2]);
        const f = num(operands[operands.length - 1]);
        const thisOpSheared = Math.abs(b) > SHEAR_EPSILON || Math.abs(c) > SHEAR_EPSILON;
        ctm = {
          a: ctm.a * a, d: ctm.d * d, e: ctm.a * e + ctm.e, f: ctm.d * f + ctm.f,
          sheared: ctm.sheared || thisOpSheared,
        };
        break;
      }
      default: break;
    }
    operands.length = 0;
  }

  if (ctm.sheared) return null;
  return { a: ctm.a, d: ctm.d, e: ctm.e, f: ctm.f };
}

/**
 * The linear part (a b c d) of every text matrix a run actually draws with:
 * the one in force at each text-show operator (`Tj`, `TJ`, `'`, `"`) in
 * [runStart, runEnd), tracked from the enclosing `BT` at `btStart` (the
 * identity, replaced by each `Tm`). A matrix that is replaced before any
 * text is shown is never reported: a run often starts right after `BT`, so
 * the identity `BT` sets would otherwise count even when a `Tm` replaces it
 * first (upright text under a flipped CTM, `1 0 0 -1 0 H cm` with
 * `1 0 0 -1 x y Tm`, would then look mirrored). `Td`/`TD`/`T*` only
 * translate, so they do not change these. With no show in the range, the
 * matrix in force at `runEnd`. Each distinct matrix is listed once. Read by
 * the backplate guard (pdf-contrast-backplate.ts's backplateRefusal): a
 * plate is an upright box at the finding's box, which only sits behind the
 * glyphs when the text itself is upright.
 */
export function textMatricesOverRun(
  content: string, btStart: number, runStart: number, runEnd: number,
): Array<{ a: number; b: number; c: number; d: number }> {
  const tokens = tokenizeContent(content);
  const operands: Array<{ t: string; v: string; start: number; end: number }> = [];
  type M = { a: number; b: number; c: number; d: number };
  let current: M = { a: 1, b: 0, c: 0, d: 1 };
  const drawnWith: M[] = [];
  const add = (m: M): void => {
    if (!drawnWith.some((o) => o.a === m.a && o.b === m.b && o.c === m.c && o.d === m.d)) drawnWith.push(m);
  };
  for (const tk of tokens) {
    if (tk.start < btStart) continue;
    if (tk.start >= runEnd) break;
    if (tk.t !== 'op') { operands.push(tk); continue; }
    if (tk.v === 'BT') {
      current = { a: 1, b: 0, c: 0, d: 1 };
    } else if (tk.v === 'Tm') {
      current = {
        a: num(operands[operands.length - 6]), b: num(operands[operands.length - 5]),
        c: num(operands[operands.length - 4]), d: num(operands[operands.length - 3]),
      };
    } else if ((tk.v === 'Tj' || tk.v === 'TJ' || tk.v === "'" || tk.v === '"') && tk.start >= runStart) {
      add(current);
    }
    operands.length = 0;
  }
  if (drawnWith.length === 0) add(current);
  return drawnWith;
}

/**
 * Core of locateTextRun, operating on already-tokenized/already-walked
 * state so locateTextRunsForPage can reuse one tokenize()+findTextUnits()
 * pass across every target on a page instead of repeating both per issue.
 */
function locateTextRunFromUnits(
  tokens: readonly Token[],
  units: TextUnit[],
  target: { x: number; baselineY: number },
  tolerancePt: number
): TextRunMatch | null {
  const candidates = units
    .filter((u): u is TextUnit & { anchorX: number; anchorY: number } => u.anchorX !== null && u.anchorY !== null)
    .map(u => ({ ...u, dist: Math.hypot(u.anchorX - target.x, u.anchorY - target.baselineY) }))
    .filter(u => u.dist <= tolerancePt)
    .sort((a, b) => a.dist - b.dist);

  if (candidates.length === 0) return null;

  const best = candidates[0];
  const runnerUp = candidates[1];
  const scaleRatio = runnerUp ? Math.min(best.scaleY, runnerUp.scaleY) / Math.max(best.scaleY, runnerUp.scaleY) : 1;
  const runnerUpIsSubscriptLike = scaleRatio <= SUBSCRIPT_SCALE_RATIO_THRESHOLD;
  const proximityAmbiguous =
    !!runnerUp && (runnerUp.dist - best.dist) <= AMBIGUITY_MARGIN && !runnerUpIsSubscriptLike;

  // Search only up to the run's own LAST show op, not its full [start,end) --
  // content between the last show and the run's end boundary is graphics-
  // state setup for whatever the NEXT run shows (the run only ends on a
  // positioning op, not on "no more shows follow"), so a color op there
  // paints nothing within THIS run. Confirmed live: a caption run ("Table
  // 4.1.2.") immediately followed -- with no intervening positioning op --
  // by a color change setting up the NEXT run's (unrelated) text color. The
  // full-span search found that trailing op as this run's sole "internal"
  // one and told spliceColorFix to overwrite it in place -- silently
  // recoloring nothing the caption actually shows, while also corrupting
  // the next run's intended color, every time. lastShowEnd is never null
  // here: flushRun only ever pushes a unit when runHasShow is true, and
  // runLastShowEnd is set in the same branch that sets runHasShow.
  const fillOps = findFillColorOps(tokens, best.start, best.lastShowEnd!);
  const mixedColor = fillOps.length > 1;

  const ambiguous = proximityAmbiguous || mixedColor;
  let confidence = confidenceForDistance(best.dist);
  if (proximityAmbiguous) confidence = Math.max(0, confidence - AMBIGUITY_PENALTY);
  if (mixedColor) confidence = 0;

  return {
    start: best.start,
    end: best.end,
    confidence,
    ambiguous,
    internalFillColorOp: fillOps.length === 1 ? fillOps[0] : undefined,
    lastShowEnd: best.lastShowEnd!,
    distance: best.dist,
    runnerUpDistance: runnerUp?.dist,
  };
}

/**
 * Finds the text run whose anchor is closest to `target`, within
 * `tolerancePt`. Returns null if nothing is close enough. Flags `ambiguous`
 * (and reduces confidence) when a near-equally-close runner-up run exists,
 * or the matched run sets its fill color more than once internally.
 */
export function locateTextRun(
  content: string,
  target: { x: number; baselineY: number },
  tolerancePt = 12
): TextRunMatch | null {
  const tokens = tokenizeContent(content);
  const units = findTextUnits(tokens);
  return locateTextRunFromUnits(tokens, units, target, tolerancePt);
}

/**
 * One-time per-page preparation for a cheap, repeated check of whether a
 * text item's own reported device-space position is excluded by an active
 * PDF clip path in effect at that point in the content stream -- i.e.
 * whether the renderer is geometrically guaranteed to paint nothing there,
 * regardless of the item's own fill color.
 *
 * Real incident, confirmed by directly re-rendering the page (not inferred
 * from the content stream alone): several COLOR-CONTRAST issues targeted an
 * InDesign prepress tracking-stamp text run sitting inside its own tight
 * `q / <rect> re / W n / BT...ET / Q` clip scope, whose rectangle did not
 * include the run's own draw position -- splicing an unmistakable fill
 * color into that exact scope and re-rendering produced zero visible
 * pixels, while the identical splice with no enclosing clip rendered fully.
 * pdf-contrast.validator.ts's own pixel-sampling pass has no notion of this
 * at all: it samples whatever pixels happen to render at the text item's
 * geometric box (page-template noise, JPEG/antialiasing texture, or a flat
 * background) and reports a specific-looking but meaningless ratio for ink
 * that was never actually drawn -- a permanently unfixable false positive,
 * since no amount of color escalation (moderate -> black/white -> backplate)
 * can ever make anything render inside an excluding clip.
 *
 * Tokenizes and walks the content stream exactly once (shared across every
 * item on the page, matching locateTextRunsForPage's own one-walk-per-page
 * convention) rather than once per item, which this validator's per-page,
 * per-item call pattern would otherwise make prohibitively expensive on a
 * large document.
 *
 * Deliberately conservative: only the common `re` + `W`/`W*` rectangle-clip
 * shape is recognized (see TextUnit.clipRect); any other clip construction
 * (an arbitrary polygon, a clip set via a form XObject's own BBox) is
 * invisible to this walker, which simply reports "not clipped out" for a
 * run in that scope -- consistent with this whole module's "decline rather
 * than guess" discipline. That only risks under-detecting (a real clipped-
 * out run still gets flagged as before, no regression), never over-
 * detecting (incorrectly hiding a genuinely visible, genuinely failing run).
 */
export function prepareClipExclusionCheck(
  content: string
): (x: number, baselineY: number, tolerancePt?: number) => boolean {
  const tokens = tokenizeContent(content);
  const units = findTextUnits(tokens).filter(
    (u): u is TextUnit & { anchorX: number; anchorY: number } => u.anchorX !== null && u.anchorY !== null
  );

  return (x: number, baselineY: number, tolerancePt = 12): boolean => {
    let best: (typeof units)[number] | null = null;
    let bestDist = Infinity;
    for (const u of units) {
      const dist = Math.hypot(u.anchorX - x, u.anchorY - baselineY);
      if (dist <= tolerancePt && dist < bestDist) { best = u; bestDist = dist; }
    }
    if (!best || !best.clipRect) return false;
    const { x: cx, y: cy, w: cw, h: ch } = best.clipRect;
    return x < cx || x > cx + cw || baselineY < cy || baselineY > cy + ch;
  };
}

/**
 * Finds up to `maxSiblings` text runs immediately AFTER `afterRun`, in
 * document order, within the SAME enclosing `BT...ET` text object. Used
 * when a run located by POSITION isn't actually the one with a real
 * contrast defect (see pdf-contrast-writer.service.ts's own caller for the
 * real incident this addresses): pdfjs's own `getTextContent()` coalesces
 * adjacent same-line `Tj`/`TJ` calls into ONE logical text item for
 * detection purposes, regardless of internal content-stream color-operator
 * boundaries between them (confirmed live: a "8 749 47" table cell is one
 * pdfjs item combining a near-white "8" and pure-black "749"/"47", and the
 * validator's own pixel sampling across that whole item's bbox produces one
 * meaningless BLENDED color, e.g. #262626 -- neither segment's real color).
 * The audit issue's own target position always anchors to the FIRST
 * segment ("8"), which `locateTextRun` then correctly, unambiguously finds
 * as its OWN narrow run (a `Td` between "8" and "749" already ends the run
 * right there, by this module's own run-boundary rules) -- but that segment
 * usually isn't the one that's actually low-contrast. This function finds
 * the SIBLING runs the audit's own item-level blending hid, so a caller can
 * check each one's own true color and fix whichever genuinely fails.
 *
 * Each returned TextRunMatch carries `anchorX`/`anchorY` (always present
 * here, unlike a position-matched run) so a caller can build a bounding box
 * for a run the original audit issue never described. `confidence` is
 * always 1 and `ambiguous` reflects only whether the sibling itself has a
 * mixed-color internal structure (its own `internalFillColorOp` is set only
 * when exactly one exists, same convention as `locateTextRun`) -- these
 * runs are found by structural adjacency, not position-distance, so the
 * distance-based confidence/ambiguity model doesn't apply.
 *
 * Searches BOTH directions from `afterRun` within its enclosing text
 * object, not just forward. Real incident (X3.pdf, a
 * two-line wrapped list question): the audit's flagged position resolved
 * to the SECOND (wrapped-continuation) line, whose own true color already
 * passed after a backplate fix; the FIRST line -- the list marker plus
 * most of the question text -- was the genuinely still-failing run, but it
 * precedes the matched run in the content stream, so a forward-only search
 * could never reach it. Every subsequent audit round re-matched the same
 * (already-fixed) second line and re-applied an identical, already-
 * ineffective backplate on top of the previous one -- confirmed live: 7
 * near-identical backplate splices stacked at the same position across 7
 * rounds, the true defect (the first line) never touched. Results stay in
 * ascending document order (nearest-preceding first, then nearest-
 * following) regardless of which direction found them, since callers (the
 * writer's width estimation from `siblings[i+1].anchorX`) assume that
 * ordering.
 */
/**
 * True when every show op (Tj/'/"/TJ) within [run.start, run.end) shows a
 * literal string operand that's entirely whitespace, AND the run shows at
 * least one such operand (an empty span with zero show ops is NOT
 * "whitespace-only" -- it's not a text run at all, and callers already
 * filter those out elsewhere). A HEX string operand always declines (returns
 * false, i.e. "not confirmed whitespace-only") -- its decoded glyph depends
 * on the font's own encoding, which this module has no access to, and
 * guessing wrong would silently treat a genuinely visible glyph as blank.
 * Same "bail rather than guess" discipline as the rest of this file.
 *
 * Real incident (T1, page 155): InDesign's own
 * redundant per-glyph color-state emission means a bare `( )Tj` space
 * between two real words routinely carries its own (inherited, never
 * actually rendered-visibly) fill-color operand -- e.g. the same light gray
 * `0.643 0.643 0.643 rg` a genuinely failing sibling word two positions
 * later also carries. Before this check, findSiblingRuns' own caller
 * (fixColorContrast's sibling-fix loop) could select such a space as "the
 * next failing sibling" (its inherited color DOES fail the math check,
 * genuinelyFailsContrast has no notion of "but nothing is actually drawn
 * here"), attempt to fix+verify it, get a degenerate measurement (no real
 * ink in the sampled region, confirmed live: measured exactly 1:1), and then
 * STOP -- the loop breaks unconditionally on any failed sibling fix,
 * permanently abandoning the search before ever reaching the real, visibly
 * failing word right after the space. Filtering whitespace-only units out
 * at the source here (rather than only in that one caller) also fixes the
 * same blind spot in pdf-audit.service.ts's reconcileContrastFalsePositives
 * cross-check, which uses this same function to decide whether a sibling
 * defect exists before dropping an issue as a false positive.
 */
function isWhitespaceOnlyRun(content: string, run: { start: number; end: number }): boolean {
  const tokens = tokenizeContent(content);
  let sawAnyShow = false;
  // TJ looks back from its own index for its array, so only the scan's
  // starting point moves; every token it reads is the same as before.
  const first = firstTokenAtOrAfter(tokens, run.start);

  const operandIsConfirmedWhitespace = (tk: Token): boolean => {
    if (tk.t !== 's') return false; // hex ('h') or anything else -- decline
    const inner = tk.v.slice(1, -1);
    const decoded = inner.replace(
      /\\([nrtbf()\\])/g,
      (_, c: string) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' }[c] ?? c)
    );
    return /^[\s\0]*$/.test(decoded);
  };

  for (let i = first; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk.start >= run.end) break;
    if (tk.t !== 'op') continue;

    if (tk.v === 'Tj' || tk.v === "'" || tk.v === '"') {
      sawAnyShow = true;
      // '"' takes two leading numeric operands (aw, ac) before its string --
      // skip those to reach the actual string operand.
      let j = i - 1;
      while (j >= 0 && tokens[j].t === 'n') j--;
      const strTok = j >= 0 ? tokens[j] : undefined;
      if (!strTok || !operandIsConfirmedWhitespace(strTok)) return false;
    } else if (tk.v === 'TJ') {
      sawAnyShow = true;
      // Operand is the nearest preceding, depth-balanced `[ ... ]` array.
      let depth = 0;
      let arrStart = -1;
      for (let j = i - 1; j >= 0; j--) {
        if (tokens[j].t === ']') depth++;
        else if (tokens[j].t === '[') {
          depth--;
          if (depth === 0) { arrStart = j; break; }
        }
      }
      if (arrStart === -1) return false; // malformed -- decline rather than guess
      for (let k = arrStart + 1; k < i; k++) {
        const el = tokens[k];
        if (el.t === 'h') return false; // hex operand anywhere in the array -- decline
        if (el.t === 's' && !operandIsConfirmedWhitespace(el)) return false;
      }
    }
  }

  return sawAnyShow;
}

export function findSiblingRuns(
  content: string,
  afterRun: TextRunMatch,
  maxSiblings = 8
): TextRunMatch[] {
  const enclosing = locateEnclosingTextObject(content, afterRun.start);
  if (!enclosing) return [];

  const tokens = tokenizeContent(content);
  const units = findTextUnits(tokens);

  const buildMatch = (u: TextUnit): TextRunMatch | null => {
    if (u.anchorX === null || u.anchorY === null) return null;
    if (isWhitespaceOnlyRun(content, { start: u.start, end: u.end })) return null;
    const ops = findFillColorOps(tokens, u.start, u.lastShowEnd!);
    let restoreColorOverride: [number, number, number] | undefined;
    if (ops.length > 0) {
      const finalColor = parseFillColorOpToRgb(content, ops[ops.length - 1]);
      if (finalColor !== null) restoreColorOverride = finalColor;
    }
    return {
      start: u.start,
      end: u.end,
      confidence: 1,
      ambiguous: ops.length > 1,
      internalFillColorOp: ops.length === 1 ? ops[0] : undefined,
      lastShowEnd: u.lastShowEnd!,
      restoreColorOverride,
      anchorX: u.anchorX,
      anchorY: u.anchorY,
    };
  };
  const sameObject = (start: number): boolean => {
    const unitEnclosing = locateEnclosingTextObject(content, start);
    return !!unitEnclosing && unitEnclosing.btStart === enclosing.btStart;
  };

  // Anchor on afterRun's own unit so both scans start immediately adjacent
  // to it, not at either end of the whole document. Bail (rather than guess
  // a starting point) if a fresh scan of `content` doesn't reproduce
  // afterRun's exact offset -- matches this module's "bail rather than
  // guess" convention throughout.
  const matchedIndex = units.findIndex((u) => u.start === afterRun.start);
  if (matchedIndex === -1) return [];

  const after: TextRunMatch[] = [];
  for (let i = matchedIndex + 1; i < units.length; i++) {
    const u = units[i];
    // Units are in document order (findTextUnits appends as it scans), so
    // the first one outside the original text object means every
    // subsequent unit is too -- safe to stop rather than skip.
    if (!sameObject(u.start)) break;
    const m = buildMatch(u);
    if (m) after.push(m);
    if (after.length >= maxSiblings) break;
  }

  // Nearest-preceding-first (NOT yet reversed to document order -- that
  // happens below, only for whatever slice actually gets selected).
  const before: TextRunMatch[] = [];
  for (let i = matchedIndex - 1; i >= 0; i--) {
    const u = units[i];
    if (!sameObject(u.start)) break;
    const m = buildMatch(u);
    if (m) before.push(m);
    if (before.length >= maxSiblings) break;
  }

  // Interleave by proximity to afterRun rather than concatenating --
  // CodeRabbit finding on this PR: capping the *combined* list at
  // maxSiblings after collecting up to maxSiblings from EACH direction
  // independently let one direction (e.g. several failing preceding runs)
  // fill the whole budget and silently starve every following sibling,
  // even ones closer to the match than some of what got kept. Both arrays
  // are nearest-first here, so index 0 in each is the natural starting
  // point for a proximity comparison.
  let bi = 0;
  let ai = 0;
  while (bi + ai < maxSiblings && (bi < before.length || ai < after.length)) {
    const bDist = bi < before.length ? afterRun.start - before[bi].end : Infinity;
    const aDist = ai < after.length ? after[ai].start - afterRun.end : Infinity;
    if (bDist <= aDist) bi++;
    else ai++;
  }

  // The selected prefix of `before` (nearest bi preceding siblings) must be
  // reversed back to document order before returning -- callers' width
  // estimation from siblings[i+1].anchorX assumes ascending order, and no
  // `before` entry can ever sit after any `after` entry, so this
  // concatenation alone is enough (no further sort needed).
  return [...before.slice(0, bi).reverse(), ...after.slice(0, ai)];
}

/**
 * The three device color families this module can interpret into RGB --
 * shared between g/rg/k (self-describing by operator name) and sc/scn
 * (colorspace-dependent, resolved separately -- see findPrecedingColor's own
 * doc comment and resolveColorSpace below).
 */
export type DeviceColorKind = 'gray' | 'rgb' | 'cmyk';

/**
 * Exported for reuse by pdf-contrast-writer.service.ts's resolveSourceColor
 * -- the final "device-kind components -> RGB" step is identical whether
 * those components came straight from a device-direct scn (the case this
 * module always handled) or from resolving an Indexed/Separation/DeviceN
 * colorspace down to its own device-equivalent alternate (resolveSourceColor's
 * own job, which this module has no Resources-dictionary access to do itself).
 */
export function deviceComponentsToRgb(kind: DeviceColorKind, nums: number[]): [number, number, number] | null {
  switch (kind) {
    case 'gray': return nums.length === 1 ? [nums[0], nums[0], nums[0]] : null;
    case 'rgb': return nums.length === 3 ? [nums[0], nums[1], nums[2]] : null;
    case 'cmyk': {
      if (nums.length !== 4) return null;
      const [c, m, y, k] = nums;
      return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
    }
  }
}

/**
 * Parses a single fill-color op's raw operand text (as located by
 * findFillColorOps -- operands through the operator keyword) into unit
 * (0-1) RGB. Returns null for `sc`/`scn`, whose operand count and meaning
 * depend on the current /ColorSpace -- this function has no way to resolve
 * that (it only sees one op's own operand text, not the stream state
 * leading up to it). findPrecedingColor's own token walk handles sc/scn
 * separately, tracking the active colorspace name via `cs` and resolving it
 * through an injected callback when one is supplied.
 */
function parseFillColorOpToRgb(content: string, op: { start: number; end: number }): [number, number, number] | null {
  const parts = content.slice(op.start, op.end).trim().split(/\s+/);
  const opName = parts[parts.length - 1];
  const nums = parts.slice(0, -1).map(Number);
  if (nums.some(n => Number.isNaN(n))) return null;
  switch (opName) {
    case 'g': return deviceComponentsToRgb('gray', nums);
    case 'rg': return deviceComponentsToRgb('rgb', nums);
    case 'k': return deviceComponentsToRgb('cmyk', nums);
    default: return null;
  }
}

/**
 * Finds the RGB value that was ACTUALLY in effect immediately before
 * `beforePos` in the whole content stream -- walks every token from the
 * start of the stream up to that position, simulating the real graphics-
 * state color stack (`q` pushes the current color, `Q` pops it back), not
 * scoped to any one run or text object.
 *
 * This is what pdf-contrast-writer.service.ts's spliceColorFix restores
 * after a fix, and it matters which color that is: a fixed run's OWN
 * reported/measured color (issue.contrastData.foreground, or
 * TextRunMatch.restoreColorOverride's "run's own true final color") is NOT
 * necessarily what unrelated LATER content in the stream needs restored.
 * Confirmed live on T2.pdf: a tiny "error" superscript
 * annotation's own original color was gray, uniquely, as a one-off local
 * style -- restoring to that gray after fixing it to black left gray as
 * the active fill color for several unrelated, ordinary body-text words
 * that followed, which had never been gray and were never meant to be,
 * registering as brand-new contrast failures the original document never
 * had. The color that actually needs restoring is whatever was active
 * immediately BEFORE this run started (in that case, black, inherited from
 * further upstream) -- which this function derives directly from the
 * stream itself instead of from anything specific to the run being fixed.
 *
 * MUST track `q`/`Q` scope, not just take the textually-nearest preceding
 * op: a naive linear scan (this function's original implementation) picks
 * up a color set *inside* an already-closed `q...Q` block as if it were
 * still ambient. Confirmed live on T2.pdf, round 2 of a real
 * Auto Mode run: pdf-contrast-backplate.ts's spliceBackplate deliberately
 * wraps its rectangle's `1 1 1 rg` (white) in its own `q...Q` so it can't
 * leak into surrounding text -- but a LATER cell's own recolor-fix restore,
 * computed by the old linear scan, found that scoped white as the
 * "nearest preceding rg" and restored white as if it were genuinely
 * ambient. Real PDF graphics-state semantics say `Q` already popped that
 * color back to whatever was active before the backplate's own `q` by the
 * time execution reaches any later content -- this walk simulates exactly
 * that instead of trusting raw textual proximity. Confirmed as the actual
 * mechanism behind a 19-cell cluster of new near-white-on-white contrast
 * regressions across three rows of one dense table: the leaked white
 * became the ambient color for every subsequent ambient-only text run
 * (the overwhelming majority of this document's text objects carry no
 * color op of their own) until the next explicit color reset.
 *
 * Declines (returns null) rather than guessing when the color in effect at
 * `beforePos` was last set by `sc`/`scn` and `resolveColorSpace` is either
 * not supplied or can't resolve the active /ColorSpace: that op genuinely IS
 * the ambient color right before `beforePos`, so falling back to an earlier
 * op would return a color that's no longer actually in effect there, an
 * active wrong guess rather than a declined unknown. Falls back to pure
 * black ([0,0,0], the PDF default initial fill color per
 * PDF32000-1:2008 §8.6.3) only when NO fill-color op is in effect at all
 * (never set, or every `q` this position is nested in was pushed before any
 * color op ever ran).
 *
 * @param resolveColorSpace Resolves a /ColorSpace resource name (as set by a
 * `cs` operator) PLUS the sc/scn operation's own raw operand numbers
 * directly to a final RGB triple -- not just a device-color-family
 * classification, since that alone isn't enough: Indexed's operand is a
 * lookup index, and Separation/DeviceN's operands are tint values that must
 * run through a tint-transform function first, neither of which the
 * operand's raw numbers can be treated as directly the way a device-direct
 * colorspace's numbers can. Optional and injected rather than looked up
 * directly here -- this module stays a pure content-stream-string parser
 * with no pdf-lib/Resources-dictionary dependency, zero colorspace-math
 * knowledge of its own; the caller (which already has the
 * PDFDocument/page) supplies the actual resolution logic
 * (pdf-contrast-writer.service.ts's resolveSourceColor). Omitting it keeps
 * the exact pre-existing behavior (sc/scn always declined), which every
 * existing caller/test still gets unchanged.
 */
export function findPrecedingColor(
  content: string,
  beforePos: number,
  resolveColorSpace?: (csName: string, nums: number[]) => [number, number, number] | null
): [number, number, number] | null {
  const tokens = tokenizeContent(content);

  // 'unset' = the PDF default black, never overridden by any op seen so far
  // at this stack depth. 'unknown' = last set by an unparseable/unresolvable
  // sc/scn.
  type ColorState = { kind: 'rgb'; rgb: [number, number, number] } | { kind: 'unknown' } | { kind: 'unset' };

  let current: ColorState = { kind: 'unset' };
  const stack: ColorState[] = [];
  // Active non-stroking colorspace resource name (set by `cs`) -- tracked
  // alongside `current` since a colorspace selection is graphics state too
  // (PDF32000-1:2008 §8.4, pushed/popped by q/Q exactly like the color
  // itself), and is needed to interpret a later sc/scn's operand count and
  // meaning, which the operator name alone can never reveal.
  let currentCsName: string | null = null;
  const csStack: Array<string | null> = [];
  let pendingStart: number | null = null;
  let lastOperand: Token | null = null;

  for (const tk of tokens) {
    if (tk.start >= beforePos) break;
    if (tk.t !== 'op') {
      if (pendingStart === null) pendingStart = tk.start;
      lastOperand = tk;
      continue;
    }
    if (tk.v === 'q') {
      stack.push(current);
      csStack.push(currentCsName);
    } else if (tk.v === 'Q') {
      current = stack.pop() ?? current; // unbalanced Q: nothing sensible to revert to
      currentCsName = csStack.length > 0 ? csStack.pop()! : currentCsName;
    } else if (tk.v === 'cs') {
      // `cs`'s sole operand is a name token (a device-space name like
      // /DeviceRGB, or a /Resources /ColorSpace key) -- `lastOperand` is
      // exactly that token, since cs always takes precisely one operand.
      currentCsName = lastOperand?.t === 'name' ? lastOperand.v.slice(1) : null;
    } else if (FILL_COLOR_OPS.has(tk.v)) {
      const opSpan = { start: pendingStart ?? tk.start, end: tk.end };
      if ((tk.v === 'sc' || tk.v === 'scn') && currentCsName && resolveColorSpace) {
        const parts = content.slice(opSpan.start, opSpan.end).trim().split(/\s+/);
        const nums = parts.slice(0, -1).map(Number);
        const rgb = !nums.some(n => Number.isNaN(n)) ? resolveColorSpace(currentCsName, nums) : null;
        current = rgb ? { kind: 'rgb', rgb } : { kind: 'unknown' };
      } else {
        const rgb = parseFillColorOpToRgb(content, opSpan);
        current = rgb ? { kind: 'rgb', rgb } : { kind: 'unknown' };
      }
    }
    pendingStart = null;
    lastOperand = null;
  }

  if (current.kind === 'rgb') return current.rgb;
  if (current.kind === 'unset') return [0, 0, 0];
  return null;
}

/**
 * The non-stroking colour state at one point of a content stream, as the
 * operator text that set it: `csOp` is the last `cs` still in effect (for
 * sc/scn, or a colour space selected with no colour op after it), `colorOp`
 * the last fill-colour op. Both are verbatim source text (operands through
 * the operator), so re-emitting them restores the exact original state in
 * its own colour space: CMYK stays `k`, a Separation stays `cs` + `scn`.
 */
interface FillColorState {
  csOp: string | null;
  colorOp: string | null;
  /** Name of the colour space `csOp` selects (without the leading '/'). */
  csName: string | null;
  /**
   * The colour space in effect, whether selected by `cs` (its name) or
   * implicitly by g/rg/k (DeviceGray/DeviceRGB/DeviceCMYK); DeviceGray
   * before anything sets one. An sc/scn after g/rg/k has no `cs` of its own
   * and is interpreted in this space.
   */
  space: string;
}

const DEVICE_SPACE_KIND: Record<string, DeviceColorKind> = { DeviceGray: 'gray', DeviceRGB: 'rgb', DeviceCMYK: 'cmyk' };
const DEVICE_SPACE_OF_OP: Record<string, string> = { g: 'DeviceGray', rg: 'DeviceRGB', k: 'DeviceCMYK' };

const PAINT_OPS = new Set(['Tj', 'TJ', "'", '"', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'Do']);

/**
 * Walks `content` (q/Q-aware, like findPrecedingColor) and calls `onPaint`
 * for every operator that paints with the fill colour (text shows, path
 * fills, XObjects), and returns the state in effect at `stopAt`.
 */
function walkFillColorState(
  content: string,
  stopAt: number,
  onPaint?: (op: { start: number; end: number }, state: FillColorState) => void
): FillColorState {
  const tokens = tokenizeContent(content);
  let state: FillColorState = { csOp: null, colorOp: null, csName: null, space: 'DeviceGray' };
  const stack: FillColorState[] = [];
  let pendingStart: number | null = null;
  let lastOperand: Token | null = null;
  for (const tk of tokens) {
    if (tk.start >= stopAt) break;
    if (tk.t !== 'op') {
      if (pendingStart === null) pendingStart = tk.start;
      lastOperand = tk;
      continue;
    }
    const opText = content.slice(pendingStart ?? tk.start, tk.end).trim().replace(/\s+/g, ' ');
    if (tk.v === 'q') {
      stack.push(state);
    } else if (tk.v === 'Q') {
      state = stack.pop() ?? state;
    } else if (tk.v === 'cs') {
      // Selecting a colour space also resets the colour to that space's initial value.
      const csName = lastOperand?.t === 'name' ? lastOperand.v.slice(1) : null;
      state = { csOp: opText, colorOp: null, csName, space: csName ?? '?' };
    } else if (tk.v === 'g' || tk.v === 'rg' || tk.v === 'k') {
      // These set the colour space (DeviceGray/RGB/CMYK) as well as the colour.
      state = { csOp: null, colorOp: opText, csName: null, space: DEVICE_SPACE_OF_OP[tk.v] };
    } else if (tk.v === 'sc' || tk.v === 'scn') {
      state = { ...state, colorOp: opText };
    } else if (PAINT_OPS.has(tk.v) && onPaint) {
      onPaint({ start: tk.start, end: tk.end }, state);
    }
    pendingStart = null;
    lastOperand = null;
  }
  return state;
}

/**
 * The operator text that re-establishes the fill colour in effect right
 * before `beforePos`, verbatim and in its own colour space -- e.g.
 * `0 0 0 0 k`, `/CS0 cs 1 scn`, or `0 g` when no fill colour was ever set
 * (PDF's initial fill colour is DeviceGray black, PDF32000-1:2008 §8.6.3).
 *
 * This is what a contrast fix must restore after the run it recolours: the
 * ORIGINAL colour state at the restore point, not a colour derived from
 * before the run. When the run's own span holds the colour op that later
 * runs of the same text object inherit (a text object that sets its colour
 * once, at its start), the state before the run is whatever an earlier,
 * unrelated graphic set -- typically a band fill drawn just before the
 * text -- and restoring that recolours every later run.
 */
export function fillColorStateOpsAt(content: string, beforePos: number): string {
  const state = walkFillColorState(content, beforePos);
  // An sc/scn with no `cs` of its own is interpreted in the space g/rg/k
  // selected implicitly; a fix written in another space changes that, so
  // the restore names the space explicitly.
  const scOnly = state.csOp === null && state.colorOp !== null && /\bscn?$/.test(state.colorOp);
  const csOp = scOnly ? `/${state.space} cs` : state.csOp;
  const parts = [csOp, state.colorOp].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(' ') : '0 g';
}

/**
 * Start offset of every text-show operator (Tj, TJ, ', ") in `content`, in
 * stream order -- the same order, one for one, as pdfjs's showText
 * operators for this stream (textShowFillColors in contrast-solid-background).
 */
export function textShowOpStarts(content: string): number[] {
  return tokenizeContent(content)
    .filter((t) => t.t === 'op' && (t.v === 'Tj' || t.v === 'TJ' || t.v === "'" || t.v === '"'))
    .map((t) => t.start);
}

/**
 * The text rendering mode (`Tr`) in effect at each text-show operator whose
 * start lies in [start, end), in stream order. `Tr` is graphics state, so it
 * is saved and restored by q/Q and carries across BT/ET; it starts at 0
 * (fill). A mode other than 0 strokes, clips or hides the text, so its fill
 * colour alone says nothing about what a reader sees.
 */
export function textRenderModesInRange(content: string, start: number, end: number): number[] {
  const modes: number[] = [];
  let mode = 0;
  const stack: number[] = [];
  let lastNumber: number | null = null;
  for (const tk of tokenizeContent(content)) {
    if (tk.start >= end) break;
    if (tk.t !== 'op') {
      lastNumber = tk.t === 'n' ? Number(tk.v) : null;
      continue;
    }
    if (tk.v === 'q') stack.push(mode);
    else if (tk.v === 'Q') mode = stack.pop() ?? mode;
    else if (tk.v === 'Tr' && lastNumber !== null && Number.isFinite(lastNumber)) mode = lastNumber;
    else if ((tk.v === 'Tj' || tk.v === 'TJ' || tk.v === "'" || tk.v === '"') && tk.start >= start) modes.push(mode);
    lastNumber = null;
  }
  return modes;
}

/**
 * Every text run (as findSiblingRuns builds them, with anchors) that a
 * flagged text item's box covers: anchored on the item's baseline (within
 * half its height) and from its left edge to before its right edge, in
 * stream order. pdfjs reports one item for text that the content stream
 * often draws as several runs (a header label drawn word piece by word
 * piece, each placed by its own Td), so the item's colour problem belongs
 * to all of them, not only to the run at its left edge. Runs that show only
 * whitespace are left out.
 */
export function findRunsInItemBox(
  content: string,
  box: { x: number; baselineY: number; width: number; height: number }
): TextRunMatch[] {
  return findRunsInItemBoxes(content, [box])[0];
}

/** findRunsInItemBox for many items of one page, finding the page's text runs once. */
export function findRunsInItemBoxes(
  content: string,
  boxes: ReadonlyArray<{ x: number; baselineY: number; width: number; height: number }>
): TextRunMatch[][] {
  const tokens = tokenizeContent(content);
  const units = findTextUnits(tokens);
  // Per page: each run's whitespace test and fill-colour ops are the same
  // for every box that finds it.
  const perUnit = new Map<number, { whitespace: boolean; ops?: Array<{ start: number; end: number }> }>();
  return boxes.map((box) => runsInItemBox(content, tokens, units, box, perUnit));
}

/** A text run's anchor (its first show's position) and where the run begins. */
export interface RunAnchor { start: number; anchorX: number; anchorY: number }

/**
 * Every text run on the page that findRunsInItemBoxes could return (anchored,
 * with a show, not only whitespace), sorted by anchorY then anchorX. Built
 * once per page, so a caller can look up the nearest run to the left of a
 * point on a line without rebuilding matches.
 */
export function findRunAnchors(content: string): RunAnchor[] {
  const tokens = tokenizeContent(content);
  const out: RunAnchor[] = [];
  for (const u of findTextUnits(tokens)) {
    if (u.anchorX === null || u.anchorY === null || u.lastShowEnd === null) continue;
    if (isWhitespaceOnlyRun(content, { start: u.start, end: u.end })) continue;
    out.push({ start: u.start, anchorX: u.anchorX, anchorY: u.anchorY });
  }
  return out.sort((a, b) => a.anchorY - b.anchorY || a.anchorX - b.anchorX);
}

function runsInItemBox(
  content: string,
  tokens: readonly Token[],
  units: ReturnType<typeof findTextUnits>,
  box: { x: number; baselineY: number; width: number; height: number },
  perUnit: Map<number, { whitespace: boolean; ops?: Array<{ start: number; end: number }> }>,
): TextRunMatch[] {
  const runs: TextRunMatch[] = [];
  for (const u of units) {
    if (u.anchorX === null || u.anchorY === null || u.lastShowEnd === null) continue;
    if (Math.abs(u.anchorY - box.baselineY) > box.height / 2) continue;
    if (u.anchorX < box.x - 2 || u.anchorX >= box.x + box.width - 0.5) continue;
    let known = perUnit.get(u.start);
    if (!known) {
      known = { whitespace: isWhitespaceOnlyRun(content, { start: u.start, end: u.end }) };
      perUnit.set(u.start, known);
    }
    if (known.whitespace) continue;
    known.ops ??= findFillColorOps(tokens, u.start, u.lastShowEnd);
    const ops = known.ops;
    runs.push({
      start: u.start,
      end: u.end,
      confidence: 1,
      ambiguous: ops.length > 1,
      internalFillColorOp: ops.length === 1 ? ops[0] : undefined,
      lastShowEnd: u.lastShowEnd,
      anchorX: u.anchorX,
      anchorY: u.anchorY,
    });
  }
  return runs;
}

/** One visual line of a label: its text runs in stream order, with anchors. */
export interface LabelLine {
  baselineY: number;
  runs: TextRunMatch[];
}

/** The label a flagged text item belongs to, inside its own text object (findLabelLines). */
export interface LabelLines {
  /**
   * The flagged line's runs inside the item's box that have the flagged
   * run's colour, in stream order (runs showing only whitespace left out).
   */
  flagged: LabelLine;
  /**
   * False when those runs cannot be recoloured as one span: a run of
   * another colour sits between them, or the colour changes inside them.
   */
  flaggedMergeable: boolean;
  /**
   * Anchors (x) of the flagged line's other runs inside the item's box: text
   * of another colour, left as it is. The caller still has to measure them,
   * and they bound the pieces beside them.
   */
  flaggedOthers: number[];
  /**
   * Neighbouring lines that meet every structural rule, nearest first: the
   * lines just before the flagged one in the stream, and just after it.
   * Whether each one also fails contrast is for the caller to measure.
   */
  before: LabelLine[];
  after: LabelLine[];
}

/** A label is at most this many lines, the flagged one included. */
export const LABEL_MAX_LINES = 6;
/**
 * Most a label's next line's baseline can be from the previous one's, in font
 * sizes: diagram labels are often set looser than body text (a gap of about
 * 1.53 font sizes has been seen), and a line joins only if it also fails.
 */
const LABEL_LINE_GAP_EM = 1.6;

/**
 * The label a flagged text item belongs to, from the content stream alone.
 * A diagram label is often drawn piece by piece (each piece placed by its own
 * Td) and over several lines, all in one text object with its colour set
 * once: pdfjs reports each line as one item and the audit raises one issue
 * per line, but every piece shares the same defect.
 *
 * The flagged line's pieces are the runs whose anchor lies in the item's box
 * (findRunsInItemBox) and that have the colour of the run at `matchStart`.
 * A neighbouring line joins only when it is the next line of the same text
 * object in the stream (so nothing is painted between them), all its text
 * has that same colour with no colour change before it, its baseline is
 * within 1.6 font sizes of the previous line's, and it overlaps the item's
 * box horizontally (its anchors, plus one font size of text). At most
 * LABEL_MAX_LINES - 1 neighbours are returned; the search in each direction
 * stops at the first line that fails a rule. The caller still measures
 * whether each neighbour fails contrast on its own.
 *
 * Null when `matchStart` is not in a text run, or that run's own colour
 * changes inside it.
 */
export function findLabelLines(
  content: string,
  matchStart: number,
  box: { x: number; baselineY: number; width: number; height: number }
): LabelLines | null {
  const tokens = tokenizeContent(content);
  const units = findTextUnits(tokens);
  const mi = units.findIndex((u) => u.start <= matchStart && matchStart < u.end);
  if (mi < 0 || units[mi].anchorX === null || units[mi].anchorY === null) return null;

  // The text object holding the flagged run: [after BT, before ET).
  let objStart = -1;
  let objEnd = -1;
  let open = -1;
  for (const tk of tokens) {
    if (tk.t !== 'op') continue;
    if (tk.v === 'BT') open = tk.end;
    else if (tk.v === 'ET' && open >= 0) {
      if (open <= units[mi].start && units[mi].start < tk.start) { objStart = open; objEnd = tk.start; break; }
      open = -1;
    }
  }
  if (objStart < 0) return null;
  const inObject = units
    .map((u, i) => ({ u, i }))
    .filter(({ u }) => u.start >= objStart && u.start < objEnd && u.anchorX !== null && u.anchorY !== null && u.lastShowEnd !== null);

  // Each run's colour: the key of every paint op in it, when they agree.
  const keys = fillColorKeysAtPaintOps(content);
  const keyOf = (u: TextUnit): string | null => {
    const inRun = keys.filter((k) => k.start >= u.start && k.start < u.lastShowEnd!).map((k) => k.key);
    return inRun.length > 0 && inRun.every((k) => k === inRun[0]) ? inRun[0] : null;
  };
  const refKey = keyOf(units[mi]);
  if (refKey === null) return null;

  const toMatch = (u: TextUnit): TextRunMatch => ({
    start: u.start, end: u.end, confidence: 1, ambiguous: false, lastShowEnd: u.lastShowEnd!, anchorX: u.anchorX!, anchorY: u.anchorY!,
  });
  const blank = (u: TextUnit): boolean => isWhitespaceOnlyRun(content, { start: u.start, end: u.end });
  // No colour change, and fill-mode text only, in [from, to).
  const clean = (from: number, to: number): boolean =>
    findFillColorOps(tokens, from, to).length === 0 && textRenderModesInRange(content, from, to).every((m) => m === 0);

  // Lines in stream order: consecutive runs on one baseline.
  const tol = Math.max(1, box.height * 0.25);
  const lines: Array<Array<{ u: TextUnit; i: number }>> = [];
  for (const e of inObject) {
    const cur = lines[lines.length - 1];
    if (cur && Math.abs(cur[0].u.anchorY! - e.u.anchorY!) <= tol) cur.push(e);
    else lines.push([e]);
  }
  const li = lines.findIndex((l) => l.some((e) => e.i === mi));
  if (li < 0) return null;
  const line = lines[li];

  const inBox = (u: TextUnit): boolean => u.anchorX! >= box.x - 2 && u.anchorX! < box.x + box.width - 0.5;
  const pieces = line.filter((e) => (e.i === mi || inBox(e.u)) && !blank(e.u) && keyOf(e.u) === refKey);
  const firstPos = line.findIndex((e) => e.i === pieces[0].i);
  const lastPos = line.findIndex((e) => e.i === pieces[pieces.length - 1].i);
  const between = line.slice(firstPos, lastPos + 1);
  const flaggedMergeable =
    between.every((e) => blank(e.u) || (keyOf(e.u) === refKey && (e.i === mi || inBox(e.u)))) &&
    (pieces.length === 1 || clean(firstShowStart(tokens, line[firstPos].u), line[lastPos].u.lastShowEnd!));

  const flagged: LabelLine = { baselineY: units[mi].anchorY!, runs: pieces.map((e) => toMatch(e.u)) };
  const flaggedOthers = line.filter((e) => e.i !== mi && inBox(e.u) && !blank(e.u) && keyOf(e.u) !== refKey).map((e) => e.u.anchorX!);
  const result: LabelLines = { flagged, flaggedMergeable, flaggedOthers, before: [], after: [] };
  if (!flaggedMergeable) return result;

  const overlapsBox = (l: Array<{ u: TextUnit }>): boolean => {
    const xs = l.map((e) => e.u.anchorX!);
    return Math.min(...xs) <= box.x + box.width && Math.max(...xs) + box.height >= box.x;
  };
  const lineOk = (l: Array<{ u: TextUnit }>, prevBaseline: number): boolean => {
    const text = l.filter((e) => !blank(e.u));
    if (text.length === 0 || !text.every((e) => keyOf(e.u) === refKey)) return false;
    const gap = Math.abs(l[0].u.anchorY! - prevBaseline);
    return gap > tol && gap <= LABEL_LINE_GAP_EM * box.height && overlapsBox(l);
  };
  const budget = LABEL_MAX_LINES - 1;

  // Before: only when the label starts at the flagged line's first text.
  if (line.slice(0, firstPos).every((e) => blank(e.u))) {
    let prevBaseline = flagged.baselineY;
    // Up to the next line's first show: its lead-in is inside the label once this line joins.
    let nextShow = firstShowStart(tokens, line[firstPos].u);
    for (let k = li - 1; k >= 0 && result.before.length < budget; k--) {
      const l = lines[k];
      if (!lineOk(l, prevBaseline) || !clean(firstShowStart(tokens, l[0].u), nextShow)) break;
      result.before.push({ baselineY: l[0].u.anchorY!, runs: l.filter((e) => !blank(e.u)).map((e) => toMatch(e.u)) });
      prevBaseline = l[0].u.anchorY!;
      nextShow = firstShowStart(tokens, l[0].u);
    }
  }
  // After: only when the label ends at the flagged line's last text.
  if (line.slice(lastPos + 1).every((e) => blank(e.u))) {
    let prevBaseline = flagged.baselineY;
    let prevEnd = line[line.length - 1].u.lastShowEnd!;
    for (let k = li + 1; k < lines.length && result.after.length < budget; k++) {
      const l = lines[k];
      if (!lineOk(l, prevBaseline) || !clean(prevEnd, l[l.length - 1].u.lastShowEnd!)) break;
      result.after.push({ baselineY: l[0].u.anchorY!, runs: l.filter((e) => !blank(e.u)).map((e) => toMatch(e.u)) });
      prevBaseline = l[0].u.anchorY!;
      prevEnd = l[l.length - 1].u.lastShowEnd!;
    }
  }
  return result;
}

/** Start of the first text-show operator at or after `u.start`: what precedes it in a run is lead-in (colour, font, position). */
function firstShowStart(tokens: readonly Token[], u: TextUnit): number {
  const show = tokens.find((t) => t.start >= u.start && t.t === 'op' && (t.v === 'Tj' || t.v === 'TJ' || t.v === "'" || t.v === '"'));
  return show ? show.start : u.start;
}

/**
 * One run spanning a label's pieces, from `first`'s start to the end of
 * `last`'s last show, for the contrast writer to recolour as a unit: one
 * colour op set at the start, the original colour restored after the last
 * show. Null when the span cannot take one colour: a fill-colour operator
 * after its first show (the colour changes between pieces), more than one
 * before it, or text not drawn in fill mode. A single colour op in the first
 * piece's own lead-in is the span's internalFillColorOp.
 */
export function mergeLabelSpan(content: string, first: TextRunMatch, last: TextRunMatch): TextRunMatch | null {
  const tokens = tokenizeContent(content);
  const end = last.lastShowEnd;
  const firstShow = tokens.find((t) => t.start >= first.start && t.t === 'op' && (t.v === 'Tj' || t.v === 'TJ' || t.v === "'" || t.v === '"'));
  if (!firstShow || firstShow.start >= end) return null;
  const ops = findFillColorOps(tokens, first.start, end);
  if (ops.length > 1 || ops.some((op) => op.start >= firstShow.start)) return null;
  if (!textRenderModesInRange(content, first.start, end).every((m) => m === 0)) return null;
  return {
    start: first.start,
    end: last.end,
    confidence: 1,
    ambiguous: false,
    internalFillColorOp: ops[0],
    lastShowEnd: end,
    anchorX: first.anchorX,
    anchorY: first.anchorY,
  };
}

/** The fill-colour operator kind in effect at `beforePos`: 'g' | 'rg' | 'k' | 'sc' | 'scn' | 'cs' | null (never set). */
export function fillColorOpKindAt(content: string, beforePos: number): string | null {
  const state = walkFillColorState(content, beforePos);
  if (state.colorOp) return state.colorOp.split(' ').pop() ?? null;
  return state.csOp ? 'cs' : null;
}

/**
 * The effective fill colour at every paint operator (text show, path fill,
 * XObject) of `content`, in stream order, as a comparable key: the resolved
 * RGB when the colour can be resolved (device spaces directly, including
 * sc/scn in a space g/rg/k selected implicitly; other sc/scn through
 * `resolveColorSpace`), else the colour space plus its components. Colour-op
 * insertions and replacements never add or remove paint operators, so two
 * versions of one stream can be compared index by index.
 */
export function fillColorKeysAtPaintOps(
  content: string,
  resolveColorSpace?: (csName: string, nums: number[]) => [number, number, number] | null
): Array<{ start: number; key: string }> {
  const out: Array<{ start: number; key: string }> = [];
  const keyOf = (state: FillColorState): string => {
    let rgb: [number, number, number] | null = null;
    const deviceKind = DEVICE_SPACE_KIND[state.space];
    let components = 'initial';
    if (!state.colorOp) {
      // A colour space's initial colour: black in every device space.
      if (deviceKind) rgb = [0, 0, 0];
    } else {
      const parts = state.colorOp.split(' ');
      const op = parts[parts.length - 1];
      components = parts.slice(0, -1).join(' ');
      const nums = parts.slice(0, -1).map(Number);
      if (!nums.some((n) => Number.isNaN(n))) {
        if (op === 'g') rgb = deviceComponentsToRgb('gray', nums);
        else if (op === 'rg') rgb = deviceComponentsToRgb('rgb', nums);
        else if (op === 'k') rgb = deviceComponentsToRgb('cmyk', nums);
        else if (deviceKind) rgb = deviceComponentsToRgb(deviceKind, nums);
        else if (state.csName && resolveColorSpace) rgb = resolveColorSpace(state.csName, nums);
      }
    }
    if (rgb) return `rgb:${rgb.map((v) => v.toFixed(3)).join(',')}`;
    // Unresolved: the colour space plus the components, never the operator
    // text alone -- the same `0.5 sc` means different colours in different spaces.
    return `space:${state.space}|${components}`;
  };
  walkFillColorState(content, Infinity, (op, state) => out.push({ start: op.start, key: keyOf(state) }));
  return out;
}

/**
 * Splice guard: true when `after` paints every operator outside
 * [targetStart, targetEnd) of `before` with the same fill colour as `before`
 * did. Both are versions of one stream that differ only by inserted or
 * replaced colour operators; a different paint-operator count means the
 * splice did something else, so it is rejected too. Pure content-stream
 * check, no rendering.
 */
export function fillColorsUnchangedOutside(
  before: string,
  after: string,
  targetStart: number,
  targetEnd: number,
  resolveColorSpace?: (csName: string, nums: number[]) => [number, number, number] | null
): { ok: true } | { ok: false; changed: number } {
  const a = fillColorKeysAtPaintOps(before, resolveColorSpace);
  const b = fillColorKeysAtPaintOps(after, resolveColorSpace);
  if (a.length !== b.length) return { ok: false, changed: Math.abs(a.length - b.length) };
  let changed = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i].start >= targetStart && a[i].start < targetEnd) continue;
    if (a[i].key !== b[i].key) changed++;
  }
  return changed === 0 ? { ok: true } : { ok: false, changed };
}

export interface PageContrastTarget {
  id: string;
  x: number;
  baselineY: number;
}

// Structurally-confirmed ordinal pairing (reading-order correspondence
// within a tight same-line Y-band, gated on an exact count match -- see
// locateTextRunsForPage) is a real fact, not a distance estimate, but it's
// a newer, less-proven mechanism than the direct single-target anchor
// match -- kept at the existing MIN_APPLY_CONFIDENCE/MIN_CONTRAST_FIX_
// CONFIDENCE floor (0.80) with a small margin rather than the 0.95 tier
// reserved for a near-exact single-anchor match.
const ORDINAL_PAIRING_CONFIDENCE = 0.85;

// Two device-space anchors within this many points are treated as "the
// same line" for clustering purposes -- much tighter than locateTextRun's
// own 12pt anchor-match tolerance (which exists to absorb pdfjs-vs-content-
// stream position discrepancies for a SINGLE target/run pair) since here
// the question is "are these genuinely the same baseline", and real
// distinct lines are normally separated by a full line-height (10pt+).
const SAME_LINE_Y_TOLERANCE = 2;

/**
 * Locates every target's text run for ALL of a page's color-contrast issues
 * at once, extending plain locateTextRun to handle two real patterns it
 * can't: (a) a single text run that changes its own fill color more than
 * once internally (e.g. plain black text with one colored word embedded --
 * "The answer is <red>one</red>."), which locateTextRun correctly refuses
 * (mixedColor -> confidence 0) since it has no way to tell which of the
 * run's several colors corresponds to the target; (b) several separate,
 * single-color runs sitting close enough together that locateTextRun's own
 * proximity-ambiguity check correctly refuses to pick one.
 *
 * Confirmed live against X2's real remaining COLOR-CONTRAST issues:
 * both patterns are common (colored math answers/blanks embedded in
 * otherwise-black instructional text; small custom-font marker glyphs
 * clustered together) and account for the large majority of the issues
 * plain locateTextRun can't confidently resolve on its own.
 *
 * The fix does NOT estimate an exact device-space position for a run's
 * later internal segments (that needs real font-metrics-based advance-width
 * tracking, a substantial undertaking this module doesn't have) --
 * instead, it relies on a structural fact that needs no font metrics at
 * all: PDF text within one run renders in byte order (= reading order), and
 * separate runs on the same visual line are ordered left-to-right by their
 * own anchors. So: within a tight same-line Y-band, if the number of
 * "colorable positions" available (one per run with no internal color
 * changes, or one per internally-color-delimited segment for a run that
 * has some) EXACTLY equals the number of unresolved target issues in that
 * band, sort both by X and pair them ordinally. This only ever proceeds on
 * a genuine structural count-match -- never a distance estimate -- and
 * falls back to "no match" (exactly locateTextRun's own existing failure
 * mode) whenever the counts disagree, rather than guessing.
 *
 * Every target that plain locateTextRun already resolves confidently
 * (matched, not ambiguous, confidence >= the existing 0.80 floor) is left
 * completely untouched by this extension -- zero behavior change for the
 * cases that already worked.
 */
export function locateTextRunsForPage(
  content: string,
  targets: PageContrastTarget[],
  tolerancePt = 12
): Map<string, TextRunMatch | null> {
  const tokens = tokenizeContent(content);
  const units = findTextUnits(tokens);
  const anchoredUnits = units.filter((u): u is TextUnit & { anchorX: number; anchorY: number } => u.anchorX !== null && u.anchorY !== null);

  const result = new Map<string, TextRunMatch | null>();
  const unresolved: PageContrastTarget[] = [];

  for (const target of targets) {
    const m = locateTextRunFromUnits(tokens, units, target, tolerancePt);
    if (m && !m.ambiguous && m.confidence >= 0.80) {
      result.set(target.id, m);
    } else {
      unresolved.push(target);
    }
  }

  if (unresolved.length === 0) return result;

  // One "slot" per colorable position on the page: a run with zero internal
  // fill-color changes contributes exactly one slot (its own full span);
  // a run with K internal changes contributes K+1 slots, one per color-
  // delimited segment, ordered by byte position (= reading order within
  // that run). segmentOrder breaks ties between same-run slots, which
  // necessarily share the run's own single tracked anchor (findTextUnits
  // has no notion of a segment's own position -- see this function's doc
  // comment for why that's fine here).
  interface Slot {
    run: TextUnit & { anchorX: number; anchorY: number };
    internalOp?: { start: number; end: number };
    segmentOrder: number;
    restoreColorOverride?: [number, number, number];
  }
  const slots: Slot[] = [];
  for (const run of anchoredUnits) {
    const ops = findFillColorOps(tokens, run.start, run.lastShowEnd!);
    if (ops.length === 0) {
      slots.push({ run, internalOp: undefined, segmentOrder: 0 });
      continue;
    }
    // The run's TRUE final color -- needed to correctly restore state after
    // fixing ANY of this run's segments, not just its last one (see
    // TextRunMatch.restoreColorOverride's own doc comment). Declining the
    // whole run (not just the affected segment) when this can't be parsed
    // matches this module's "bail rather than guess" discipline: fixing a
    // segment without a trustworthy restore value risks leaving the
    // graphics state on the wrong color for whatever renders after this
    // run, a new defect this module must never introduce.
    const finalColor = parseFillColorOpToRgb(content, ops[ops.length - 1]);
    if (finalColor === null) continue;
    for (let i = 0; i <= ops.length; i++) {
      slots.push({
        run,
        internalOp: i === 0 ? undefined : ops[i - 1],
        segmentOrder: i,
        restoreColorOverride: finalColor,
      });
    }
  }

  // Greedy same-line clustering: sort unresolved targets by Y, then group
  // consecutive ones within SAME_LINE_Y_TOLERANCE of the cluster's first
  // member. Real distinct lines are separated by a full line-height
  // (comfortably over this tolerance), so this doesn't merge genuinely
  // different lines even on a densely-set page.
  const sortedTargets = [...unresolved].sort((a, b) => a.baselineY - b.baselineY);
  const clusters: PageContrastTarget[][] = [];
  for (const t of sortedTargets) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(t.baselineY - last[0].baselineY) <= SAME_LINE_Y_TOLERANCE) {
      last.push(t);
    } else {
      clusters.push([t]);
    }
  }

  for (const cluster of clusters) {
    const clusterY = cluster[0].baselineY;
    const candidateSlots = slots.filter(s => Math.abs(s.run.anchorY - clusterY) <= SAME_LINE_Y_TOLERANCE);
    if (candidateSlots.length !== cluster.length) continue; // not a confident structural match -- leave unresolved (null)

    const sortedClusterTargets = [...cluster].sort((a, b) => a.x - b.x);
    const sortedSlots = [...candidateSlots].sort((a, b) => a.run.anchorX - b.run.anchorX || a.segmentOrder - b.segmentOrder);

    for (let i = 0; i < sortedClusterTargets.length; i++) {
      const slot = sortedSlots[i];
      result.set(sortedClusterTargets[i].id, {
        start: slot.run.start,
        end: slot.run.end,
        lastShowEnd: slot.run.lastShowEnd!,
        confidence: ORDINAL_PAIRING_CONFIDENCE,
        ambiguous: false,
        internalFillColorOp: slot.internalOp,
        restoreColorOverride: slot.restoreColorOverride,
      });
    }
  }

  for (const target of unresolved) {
    if (!result.has(target.id)) result.set(target.id, null);
  }

  return result;
}
