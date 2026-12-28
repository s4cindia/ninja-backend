/**
 * Locates the device-space bounding box of an arbitrary marked-content
 * span's own drawn geometry, given its MCID, by walking a page's decoded
 * content stream. Built to close a real gap found live on T2.pdf
 * (a 377-page document): pdf-figure-structtree.validator.ts's own
 * struct-tree-only /Figure detections (a Figure with no discoverable image
 * XObject -- confirmed real content: small vector-drawn math notation and
 * leader-line/label clusters, NOT raster images) never attach a
 * boundingBox, so ai-analysis.service.ts's fallbackToPageRender can only
 * render the WHOLE page for them. On any page with more than one such
 * Figure (60 of 82 real affected pages, up to 12 on one page), every one of
 * those separate issues handed the AI the IDENTICAL full-page image with no
 * way to know which specific figure was being asked about -- confirmed live
 * as the real cause of Auto Mode's round-over-round yield collapsing to
 * near zero after its first pass (433 -> 303 in round 2, then only 3-7 per
 * round for five more rounds, on a document with 283 such issues).
 *
 * Tracks the FULL affine CTM (all six a/b/c/d/e/f values, proper matrix
 * composition on `cm`) -- every real sample inspected on T2.pdf
 * (a 12-figure page, plus several single-figure pages) happens to use only
 * translation-only `cm` operands, but a rotated or skewed transform
 * elsewhere in a real document (e.g. a sideways figure caption) must not
 * silently collapse every point to the same coordinate, the way the
 * a/d-only simplification zone-extractor/seam-c/content-stream.ts's own
 * tagContentStream already accepts for its own, different purpose
 * (CodeRabbit finding on PR #583, confirmed real).
 *
 * CTM state is tracked across the ENTIRE page content stream continuously
 * -- q/Q/cm are NEVER reset at a marked-content boundary. Confirmed
 * necessary live: a real q/Q pair on T2.pdf's own page 218 is
 * NOT self-contained within a single Figure's own BDC...EMC span (one
 * Figure's span opens with a bare `Q` popping a `q` pushed by an EARLIER
 * sibling Figure's own span) -- resetting CTM at each marked-content
 * boundary would silently compute a wrong-by-hundreds-of-points box.
 *
 * Geometry sources counted toward the box, all confirmed present in real
 * samples:
 *   - Path construction points (m/l/c/v/y, and re's four corners) --
 *     covers stroked leader lines, fraction bars, and filled glyph-like
 *     shapes (e.g. a footnote-marker arrow), AND doubles as free coverage
 *     for a text run's own `re W n` clip rectangle (a clip path is built
 *     from the exact same `re` operator as a painted one; this function
 *     doesn't need to distinguish painted vs. clip-only paths for bbox
 *     purposes -- either way it's real evidence of "content lives here").
 *   - `Do` invocations: when `options.resolveFormXObject` resolves the
 *     invoked name to a real Form XObject (checked via /Subtype /Form),
 *     uses that form's own /BBox (transformed by its own /Matrix, then the
 *     current CTM) -- not a bare unit square. Falls back to the unit-square
 *     approximation (transformed by CTM alone) for an Image XObject, an
 *     inline image (`BI`), or when no resolver is supplied.
 *
 *     No longer dormant: confirmed LIVE and load-bearing on
 *     T5.pdf (2026-09-25) -- unlike T2.pdf
 *     (this module's original target, where the one real `Do` invoked an
 *     Image XObject already covered by pdf-alttext.validator.ts's own
 *     image-based path), all 6 of this document's real struct-tree-only
 *     Figures are `Do`-only spans invoking real Form XObjects with
 *     substantial BBoxes (e.g. 404x268, 334x374 points -- genuine full-size
 *     diagrams). Before this fix, the unit-square approximation collapsed
 *     every one of them to a ~1x1-point device-space box (since the CTM at
 *     that point has roughly 1:1 scale, "1 unit" in form space became
 *     "~1 point" in device space instead of the form's real few-hundred-
 *     point extent) -- fallbackToPageRender's crop then handed the AI a
 *     near-blank sliver instead of the actual diagram, with no way to
 *     produce a usable caption.
 *   - Text run anchors (Tj/TJ/'/"): the current text matrix's own
 *     translation, transformed through the CTM -- an ANCHOR point only,
 *     not true glyph-width extent (no font metrics available from a raw
 *     content stream). A documented, accepted approximation: real samples
 *     show short (1-3 word/number) runs almost always already bracketed by
 *     a `re W n` clip rectangle covering their own real extent, so this
 *     rarely matters in practice. Line moves (Td, TD, T*, ' and ")
 *     go through the text line matrix and leading (applyTextLineOp).
 *
 * Returns an empty map entry (nothing) for a target MCID whose span
 * produced no geometry at all (e.g., an empty nested marker with no real
 * content), or whose BDC was never found -- callers already treat "no
 * boundingBox" as an existing, harmless fallback to a full-page render.
 */

import { tokenize } from '../zone-extractor/seam-c/content-stream';
import { blankInlineImageData } from './marked-content-balance';

export interface DeviceBoundingBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

type Token = ReturnType<typeof tokenize>[number];

/** A page content stream's tokens, parsed once and passed back in via `options.tokens`. */
export type ContentTokens = readonly Token[];

/** Parses `content` once, for a caller that will locate boxes in it several times. */
export function tokenizeContent(content: string): ContentTokens {
  return tokenize(content);
}

/**
 * Like tokenizeContent, with every inline image's data blanked first
 * (blankInlineImageData): binary data holding a `(`, `<` or `%` can't swallow
 * the operators after it. Offsets are unchanged, so these tokens serve any
 * walker given the same `content`. What locateImageXObjectPlacements and
 * locateTaggedPlacements expect as `options.tokens`.
 */
export function tokenizeSkippingInlineImageData(content: string): ContentTokens {
  return tokenize(blankInlineImageData(content));
}

const num = (t: Token | undefined): number => (t && t.t === 'n' ? parseFloat(t.v) : 0);

/**
 * The text line matrix and leading, for finding where a text-show op draws
 * (PDF 32000-1:2008 section 9.4.2). A line move (Td, TD, T*, ' and ") is in
 * text space, so it goes through the current line matrix: under `10 0 0 10
 * x y Tm`, `0 -1.2 Td` moves down 12 points, not 1.2. Adding the operands
 * raw squashed every line of a scaled text block onto its first line.
 * Same rules as locateTaggedPlacements' own nextLine.
 */
type TextLineState = { a: number; b: number; c: number; d: number; e: number; f: number; leading: number };

const newTextLineState = (): TextLineState => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, leading: 0 });

/** Applies one text-positioning op (BT, Tm, TL, Td, TD, T*, ' or ") to `s`. */
function applyTextLineOp(op: string, operands: readonly Token[], s: TextLineState): void {
  const n = operands.length;
  const move = (tx: number, ty: number): void => {
    const e = tx * s.a + ty * s.c + s.e;
    const f = tx * s.b + ty * s.d + s.f;
    s.e = e;
    s.f = f;
  };
  switch (op) {
    case 'BT':
      s.a = 1; s.b = 0; s.c = 0; s.d = 1; s.e = 0; s.f = 0;
      break;
    case 'Tm':
      if (n < 6) break;
      s.a = num(operands[n - 6]); s.b = num(operands[n - 5]);
      s.c = num(operands[n - 4]); s.d = num(operands[n - 3]);
      s.e = num(operands[n - 2]); s.f = num(operands[n - 1]);
      break;
    case 'TL': s.leading = num(operands[n - 1]); break;
    case 'Td': move(num(operands[n - 2]), num(operands[n - 1])); break;
    case 'TD': {
      const ty = num(operands[n - 1]);
      s.leading = -ty;
      move(num(operands[n - 2]), ty);
      break;
    }
    case 'T*': case "'": case '"': move(0, -s.leading); break;
    default: break;
  }
}

/** A resolved Form XObject's own geometry, as needed to transform its /BBox into device space. */
export interface FormXObjectInfo {
  /** [llx, lly, urx, ury], in the form's own coordinate space, per PDF32000-1:2008 §8.10.2. */
  bbox: [number, number, number, number];
  /** [a, b, c, d, e, f]; identity ([1,0,0,1,0,0]) when the form has no /Matrix of its own. */
  matrix: [number, number, number, number, number, number];
}

/**
 * Computes a device-space (PDF point space, bottom-left origin) bounding
 * box for each target MCID's own drawn content, in a single pass over the
 * page's tokenized content stream. See this file's own header comment for
 * why a single continuous CTM/marked-content walk (not a per-figure
 * restart) is required for correctness.
 *
 * `options.allowSinglePointBoxes` (default false, preserving every
 * existing caller's behavior exactly): when true, a span whose only
 * content is a single text anchor with no accompanying path/clip-rect
 * geometry (a true single point, minX===maxX AND minY===maxY) is still
 * returned instead of discarded. Added for pdf-structure-writer.service.ts's
 * own mapSubColumnsToGroupsByGeometry, which only needs a reliable X
 * position to order short, single-word table-header cells (e.g. "Good",
 * "Observed") relative to each other -- confirmed real on
 * T2.pdf's table_p269_0, where every one of its real header
 * cells is exactly this shape (a single Tj, no leader line or clip rect),
 * and the default (area-requiring) behavior silently discarded every one
 * of them. The default stays false because the ORIGINAL caller
 * (pdf-figure-structtree.validator.ts, via ai-analysis.service.ts's
 * cropBase64Region) needs a real croppable area, not just a point -- a
 * true single point there would silently become a useless few-pixel crop
 * instead of correctly falling back to the whole-page render.
 *
 * `options.resolveFormXObject` (optional, defaults to unit-square
 * approximation when absent, preserving every pre-existing caller's
 * behavior exactly): given a `Do` operand name (e.g. "/Fm1", including the
 * leading slash as the tokenizer emits it), returns that Form XObject's own
 * /BBox and /Matrix, or null when the name doesn't resolve to a real Form
 * XObject (an Image XObject, a missing/unresolvable resource, etc.) -- the
 * caller owns the actual page-Resources lookup (this module stays pdf-lib-
 * free), so it's a pure name->info function, not a PDFDict/doc reference.
 */
export function locateMcidBoundingBoxes(
  content: string,
  targetMcids: ReadonlySet<number>,
  options?: {
    allowSinglePointBoxes?: boolean;
    resolveFormXObject?: (name: string) => FormXObjectInfo | null;
    /** tokenizeContent(content), when the caller already has it -- must be for this same `content`. */
    tokens?: ContentTokens;
  },
): Map<number, DeviceBoundingBox> {
  const results = new Map<number, DeviceBoundingBox>();
  if (targetMcids.size === 0) return results;
  const allowSinglePointBoxes = options?.allowSinglePointBoxes ?? false;
  const resolveFormXObject = options?.resolveFormXObject;
  const tokens = options?.tokens ?? tokenize(content);

  type Ctm = { a: number; b: number; c: number; d: number; e: number; f: number };
  let ctm: Ctm = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const ctmStack: Ctm[] = [];

  // Marked-content nesting: which currently-open frame (if any) is one of
  // our targets, and at what stack depth it was opened -- lets a nested,
  // unrelated BDC/EMC pair (e.g. an InDesign "/PlacedGraphic" marker) open
  // and close inside a target's own span without ending it early.
  let mcDepth = 0;
  let activeMcid: number | null = null;
  let activeDepth = -1;

  // The most recently closed inline dict `<<...>>`, and its own /MCID (if
  // any) -- consumed by the very next BDC only when that BDC's own
  // properties operand IS this exact dict, checked positionally by token
  // index (not merely "a dict closed recently"), so an intervening
  // unrelated operator (e.g. a DP using its own inline dict) can never be
  // mistaken for this BDC's properties.
  let lastClosedDict: { closeTokenIndex: number; mcid: number | null } | null = null;
  let dictDepth = 0;
  let dictTokens: Token[] = [];

  const text = newTextLineState();
  const leadingStack: number[] = [];

  let curMinX = Infinity, curMinY = Infinity, curMaxX = -Infinity, curMaxY = -Infinity;
  const include = (x: number, y: number): void => {
    if (activeMcid === null) return;
    const X = ctm.a * x + ctm.c * y + ctm.e;
    const Y = ctm.b * x + ctm.d * y + ctm.f;
    if (X < curMinX) curMinX = X;
    if (X > curMaxX) curMaxX = X;
    if (Y < curMinY) curMinY = Y;
    if (Y > curMaxY) curMaxY = Y;
  };

  const finalizeActive = (): void => {
    // Requires real extent in AT LEAST one axis, not just "some point was
    // seen" -- a Figure whose only content is a single text anchor (no
    // accompanying path/clip-rect geometry) would otherwise finalize a
    // true single-point box (minX===maxX AND minY===maxY), which a caller
    // padding it for a crop (ai-analysis.service.ts's cropBase64Region)
    // would silently turn into a tiny, useless few-pixel crop instead of
    // falling back to the full page (CodeRabbit finding on PR #583,
    // confirmed real). A genuine flat line (e.g. a horizontal leader line,
    // zero HEIGHT but real width) still correctly passes this check.
    if (
      activeMcid !== null &&
      curMinX <= curMaxX && curMinY <= curMaxY &&
      (allowSinglePointBoxes || curMaxX > curMinX || curMaxY > curMinY)
    ) {
      results.set(activeMcid, { minX: curMinX, minY: curMinY, maxX: curMaxX, maxY: curMaxY });
    }
    activeMcid = null;
    activeDepth = -1;
    curMinX = Infinity; curMinY = Infinity; curMaxX = -Infinity; curMaxY = -Infinity;
  };

  const operands: Token[] = [];

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t === 'c') continue; // a comment is never an operand, even in caller-supplied tokens

    if (dictDepth > 0) {
      if (tk.t === '<<') dictDepth++;
      else if (tk.t === '>>') {
        dictDepth--;
        if (dictDepth === 0) {
          let mcid: number | null = null;
          for (let i = 0; i < dictTokens.length - 1; i++) {
            if (dictTokens[i].t === 'name' && dictTokens[i].v === '/MCID' && dictTokens[i + 1].t === 'n') {
              mcid = parseInt(dictTokens[i + 1].v, 10);
              break;
            }
          }
          lastClosedDict = { closeTokenIndex: k, mcid };
          dictTokens = [];
        }
      } else {
        dictTokens.push(tk);
      }
      continue;
    }

    if (tk.t === '<<') { dictDepth = 1; dictTokens = []; continue; }

    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;

    switch (op) {
      // Leading is graphics state (the line matrix is not): saved and restored with the CTM.
      case 'q': ctmStack.push({ ...ctm }); leadingStack.push(text.leading); break;
      case 'Q': { const p = ctmStack.pop(); if (p) ctm = p; const l = leadingStack.pop(); if (l !== undefined) text.leading = l; break; }
      case 'cm': {
        const a = num(operands[operands.length - 6]);
        const b = num(operands[operands.length - 5]);
        const c = num(operands[operands.length - 4]);
        const d = num(operands[operands.length - 3]);
        const e = num(operands[operands.length - 2]);
        const f = num(operands[operands.length - 1]);
        // Full affine composition (new_CTM = [a b c d e f] x ctm, PDF's
        // row-vector convention) -- CodeRabbit finding on PR #583, confirmed
        // real: the previous a/d/e/f-only version silently collapsed every
        // point to a single coordinate under a rotated or skewed `cm` (e.g.
        // a 90-degree `0 1 -1 0 e f cm`). Every real sample inspected on
        // T2.pdf uses translation-only `cm` operands, but this is
        // no longer assumed -- b/c are now tracked and applied for real.
        ctm = {
          a: a * ctm.a + b * ctm.c,
          b: a * ctm.b + b * ctm.d,
          c: c * ctm.a + d * ctm.c,
          d: c * ctm.b + d * ctm.d,
          e: e * ctm.a + f * ctm.c + ctm.e,
          f: e * ctm.b + f * ctm.d + ctm.f,
        };
        break;
      }
      case 'BDC': case 'BMC': {
        let mcid: number | null = null;
        if (op === 'BDC' && lastClosedDict && lastClosedDict.closeTokenIndex === k - 1) {
          mcid = lastClosedDict.mcid;
        }
        mcDepth++;
        if (activeMcid === null && mcid !== null && targetMcids.has(mcid)) {
          activeMcid = mcid;
          activeDepth = mcDepth;
        }
        break;
      }
      case 'EMC': {
        if (activeMcid !== null && mcDepth === activeDepth) finalizeActive();
        mcDepth = Math.max(0, mcDepth - 1);
        break;
      }

      case 'm': case 'l':
        include(num(operands[operands.length - 2]), num(operands[operands.length - 1]));
        break;
      case 'c':
        include(num(operands[operands.length - 6]), num(operands[operands.length - 5]));
        include(num(operands[operands.length - 4]), num(operands[operands.length - 3]));
        include(num(operands[operands.length - 2]), num(operands[operands.length - 1]));
        break;
      case 'v': case 'y':
        include(num(operands[operands.length - 4]), num(operands[operands.length - 3]));
        include(num(operands[operands.length - 2]), num(operands[operands.length - 1]));
        break;
      case 're': {
        const x = num(operands[operands.length - 4]);
        const y = num(operands[operands.length - 3]);
        const w = num(operands[operands.length - 2]);
        const h = num(operands[operands.length - 1]);
        include(x, y); include(x + w, y); include(x, y + h); include(x + w, y + h);
        break;
      }

      case 'Do': {
        const nameTok = operands[operands.length - 1];
        const name = nameTok && nameTok.t === 'name' ? nameTok.v : undefined;
        const form = name && resolveFormXObject ? resolveFormXObject(name) : null;
        if (form) {
          const [llx, lly, urx, ury] = form.bbox;
          const [fa, fb, fc, fd, fe, ff] = form.matrix;
          // Form space -> the form's OWN /Matrix first (PDF32000-1:2008
          // §8.10.2), THEN the current CTM (applied by include() itself) --
          // not a bare unit square. See this file's header comment for why
          // the unit-square fallback below silently produced a ~1x1-point
          // box for a real, few-hundred-point Form XObject.
          for (const [x, y] of [[llx, lly], [urx, lly], [llx, ury], [urx, ury]] as const) {
            include(fa * x + fc * y + fe, fb * x + fd * y + ff);
          }
        } else {
          include(0, 0); include(1, 0); include(0, 1); include(1, 1);
        }
        break;
      }
      case 'BI': {
        // Inline images carry raw binary data the tokenizer can't parse --
        // approximate with the unit square like Do, and skip past EI in the
        // raw source, mirroring tagContentStream's own BI handling.
        include(0, 0); include(1, 0); include(0, 1); include(1, 1);
        const idm = /\bID\b/.exec(content.slice(tk.end));
        const from = idm ? tk.end + idm.index + 2 : tk.end;
        const eim = /\sEI\b/.exec(content.slice(from));
        const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
        while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
        break;
      }

      case 'BT': case 'Tm': case 'TL': case 'Td': case 'TD': case 'T*':
        applyTextLineOp(op, operands, text);
        break;
      case "'": case '"': applyTextLineOp(op, operands, text); include(text.e, text.f); break;
      case 'Tj': case 'TJ': include(text.e, text.f); break;

      default: break;
    }
    operands.length = 0;
  }

  // A target whose EMC never arrived (malformed content, or truncated at
  // EOF) still gets its accumulated geometry recorded rather than silently
  // dropped -- matches this codebase's "best effort, bail only when truly
  // nothing was found" convention.
  finalizeActive();

  return results;
}

/**
 * Collects every text-show op's own device-space baseline Y for each target
 * MCID, instead of folding it into one aggregate box -- retag-text-only-
 * figures.ts needs this to tell "this label sits ON one of a paragraph's own
 * rendered lines" apart from "this label's overall box merely falls within a
 * multi-line paragraph's bounding rectangle, somewhere in the gap between two
 * lines or past its last line" -- a rectangle-overlap check alone can't make
 * that distinction, and conflating the two mis-merges a figure's own label
 * into an unrelated paragraph that just happens to sit nearby on the page.
 *
 * Same CTM/Tm tracking and BDC/EMC nesting discipline as
 * locateMcidBoundingBoxes above (continuous across the whole page, never
 * reset at a marked-content boundary) -- this is deliberately a parallel,
 * narrower walk rather than a shared refactor, same reasoning as
 * locateByteRangeBoundingBox's own doc comment: mirror any future CTM/BDC
 * fix into both, don't risk a new bug consolidating a core this sensitive
 * for two callers with different accumulation needs.
 *
 * Records one entry per text-show op (Tj/TJ/'/"), in source order -- a
 * multi-line MCID (uncommon, but not assumed impossible) yields more than
 * one baseline. Path/Do/BI geometry is deliberately NOT tracked here --
 * only an actual text-show op establishes a baseline.
 */
export function locateMcidTextBaselines(
  content: string,
  targetMcids: ReadonlySet<number>,
  options?: {
    /** tokenizeContent(content), when the caller already has it -- must be for this same `content`. */
    tokens?: ContentTokens;
  },
): Map<number, number[]> {
  const results = new Map<number, number[]>();
  if (targetMcids.size === 0) return results;
  const tokens = options?.tokens ?? tokenize(content);

  type Ctm = { a: number; b: number; c: number; d: number; e: number; f: number };
  let ctm: Ctm = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const ctmStack: Ctm[] = [];

  let mcDepth = 0;
  let activeMcid: number | null = null;
  let activeDepth = -1;

  let lastClosedDict: { closeTokenIndex: number; mcid: number | null } | null = null;
  let dictDepth = 0;
  let dictTokens: Token[] = [];

  const text = newTextLineState();
  const leadingStack: number[] = [];

  const recordBaseline = (): void => {
    if (activeMcid === null) return;
    const Y = ctm.b * text.e + ctm.d * text.f + ctm.f;
    const arr = results.get(activeMcid);
    if (arr) arr.push(Y); else results.set(activeMcid, [Y]);
  };

  const operands: Token[] = [];

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t === 'c') continue; // a comment is never an operand, even in caller-supplied tokens

    if (dictDepth > 0) {
      if (tk.t === '<<') dictDepth++;
      else if (tk.t === '>>') {
        dictDepth--;
        if (dictDepth === 0) {
          let mcid: number | null = null;
          for (let i = 0; i < dictTokens.length - 1; i++) {
            if (dictTokens[i].t === 'name' && dictTokens[i].v === '/MCID' && dictTokens[i + 1].t === 'n') {
              mcid = parseInt(dictTokens[i + 1].v, 10);
              break;
            }
          }
          lastClosedDict = { closeTokenIndex: k, mcid };
          dictTokens = [];
        }
      } else {
        dictTokens.push(tk);
      }
      continue;
    }

    if (tk.t === '<<') { dictDepth = 1; dictTokens = []; continue; }

    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;

    switch (op) {
      // Leading is graphics state (the line matrix is not): saved and restored with the CTM.
      case 'q': ctmStack.push({ ...ctm }); leadingStack.push(text.leading); break;
      case 'Q': { const p = ctmStack.pop(); if (p) ctm = p; const l = leadingStack.pop(); if (l !== undefined) text.leading = l; break; }
      case 'cm': {
        const a = num(operands[operands.length - 6]);
        const b = num(operands[operands.length - 5]);
        const c = num(operands[operands.length - 4]);
        const d = num(operands[operands.length - 3]);
        const e = num(operands[operands.length - 2]);
        const f = num(operands[operands.length - 1]);
        ctm = {
          a: a * ctm.a + b * ctm.c,
          b: a * ctm.b + b * ctm.d,
          c: c * ctm.a + d * ctm.c,
          d: c * ctm.b + d * ctm.d,
          e: e * ctm.a + f * ctm.c + ctm.e,
          f: e * ctm.b + f * ctm.d + ctm.f,
        };
        break;
      }
      case 'BDC': case 'BMC': {
        let mcid: number | null = null;
        if (op === 'BDC' && lastClosedDict && lastClosedDict.closeTokenIndex === k - 1) {
          mcid = lastClosedDict.mcid;
        }
        mcDepth++;
        if (activeMcid === null && mcid !== null && targetMcids.has(mcid)) {
          activeMcid = mcid;
          activeDepth = mcDepth;
        }
        break;
      }
      case 'EMC': {
        if (activeMcid !== null && mcDepth === activeDepth) { activeMcid = null; activeDepth = -1; }
        mcDepth = Math.max(0, mcDepth - 1);
        break;
      }

      case 'BT': case 'Tm': case 'TL': case 'Td': case 'TD': case 'T*':
        applyTextLineOp(op, operands, text);
        break;
      case "'": case '"': applyTextLineOp(op, operands, text); recordBaseline(); break;
      case 'Tj': case 'TJ': recordBaseline(); break;

      default: break;
    }
    operands.length = 0;
  }

  return results;
}

/**
 * Computes a device-space bounding box for whatever content a given BYTE
 * RANGE of the page's content stream actually draws -- same CTM/Tm
 * tracking and geometry sources as locateMcidBoundingBoxes above (see that
 * function's own header for the full list and the real bugs each one
 * closed: full affine CTM composition, Form XObject /BBox vs. unit-square,
 * BI inline-image skipping), but gated by token POSITION instead of
 * marked-content identity.
 *
 * Built for retagPlacedPdfAsFigure's own geometry-based disambiguator: an
 * Adobe InDesign /PlacedPDF span is, by definition, not yet wrapped in its
 * own MCID-bound marked content -- that is the whole reason it needs
 * retagging -- so locateMcidBoundingBoxes has nothing to key on for it.
 *
 * Deliberately a SEPARATE pass over the token stream, not a shared refactor
 * of locateMcidBoundingBoxes' own walk: that function's activation logic
 * (BDC/EMC nesting, lastClosedDict pairing) is tightly coupled to MCID
 * identity in a way a byte-range target doesn't need at all, and this
 * file's CTM/Form-XObject/BI handling has a real history of subtle bugs
 * (PR #583) -- splitting it apart to share a generic core risked a NEW one
 * for what is, right now, a single caller. If a second byte-range-based
 * caller shows up, revisit sharing a core walker between the two; until
 * then, mirror any future fix to the geometry math below into the other
 * function too (and vice versa).
 *
 * `range` bounds are [start, end) compared against each token's own start
 * offset from the SAME tokenizer this module always uses -- pass a span's
 * own `contentStart`/`closeOpStart` (findPlacedPdfSpans), not its outer
 * `tagStart`/`closeOpEnd` (which include the BDC/EMC operators themselves,
 * drawing no geometry of their own).
 *
 * Returns null when no geometry-producing operator's own token falls
 * within the range at all (an empty or malformed span) -- same "nothing
 * found" contract as locateMcidBoundingBoxes' per-MCID omission.
 */
export function locateByteRangeBoundingBox(
  content: string,
  range: { start: number; end: number },
  options?: { resolveFormXObject?: (name: string) => FormXObjectInfo | null },
): DeviceBoundingBox | null {
  const resolveFormXObject = options?.resolveFormXObject;
  const tokens = tokenize(content);

  type Ctm = { a: number; b: number; c: number; d: number; e: number; f: number };
  let ctm: Ctm = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const ctmStack: Ctm[] = [];

  const text = newTextLineState();
  const leadingStack: number[] = [];

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let inRange = false;
  const include = (x: number, y: number): void => {
    if (!inRange) return;
    const X = ctm.a * x + ctm.c * y + ctm.e;
    const Y = ctm.b * x + ctm.d * y + ctm.f;
    if (X < minX) minX = X;
    if (X > maxX) maxX = X;
    if (Y < minY) minY = Y;
    if (Y > maxY) maxY = Y;
  };

  const operands: Token[] = [];

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t === 'c') continue; // a comment is never an operand, even in caller-supplied tokens
    if (tk.t !== 'op') { operands.push(tk); continue; }
    // CTM/Tm state (below) is tracked continuously regardless of range --
    // only whether a geometry op's OWN include() calls count toward the
    // box is gated, same "never reset at a boundary" discipline as
    // locateMcidBoundingBoxes' own activeMcid gating.
    inRange = tk.start >= range.start && tk.start < range.end;
    const op = tk.v;

    switch (op) {
      // Leading is graphics state (the line matrix is not): saved and restored with the CTM.
      case 'q': ctmStack.push({ ...ctm }); leadingStack.push(text.leading); break;
      case 'Q': { const p = ctmStack.pop(); if (p) ctm = p; const l = leadingStack.pop(); if (l !== undefined) text.leading = l; break; }
      case 'cm': {
        const a = num(operands[operands.length - 6]);
        const b = num(operands[operands.length - 5]);
        const c = num(operands[operands.length - 4]);
        const d = num(operands[operands.length - 3]);
        const e = num(operands[operands.length - 2]);
        const f = num(operands[operands.length - 1]);
        ctm = {
          a: a * ctm.a + b * ctm.c,
          b: a * ctm.b + b * ctm.d,
          c: c * ctm.a + d * ctm.c,
          d: c * ctm.b + d * ctm.d,
          e: e * ctm.a + f * ctm.c + ctm.e,
          f: e * ctm.b + f * ctm.d + ctm.f,
        };
        break;
      }

      case 'm': case 'l':
        include(num(operands[operands.length - 2]), num(operands[operands.length - 1]));
        break;
      case 'c':
        include(num(operands[operands.length - 6]), num(operands[operands.length - 5]));
        include(num(operands[operands.length - 4]), num(operands[operands.length - 3]));
        include(num(operands[operands.length - 2]), num(operands[operands.length - 1]));
        break;
      case 'v': case 'y':
        include(num(operands[operands.length - 4]), num(operands[operands.length - 3]));
        include(num(operands[operands.length - 2]), num(operands[operands.length - 1]));
        break;
      case 're': {
        const x = num(operands[operands.length - 4]);
        const y = num(operands[operands.length - 3]);
        const w = num(operands[operands.length - 2]);
        const h = num(operands[operands.length - 1]);
        include(x, y); include(x + w, y); include(x, y + h); include(x + w, y + h);
        break;
      }

      case 'Do': {
        const nameTok = operands[operands.length - 1];
        const name = nameTok && nameTok.t === 'name' ? nameTok.v : undefined;
        const form = name && resolveFormXObject ? resolveFormXObject(name) : null;
        if (form) {
          const [llx, lly, urx, ury] = form.bbox;
          const [fa, fb, fc, fd, fe, ff] = form.matrix;
          for (const [x, y] of [[llx, lly], [urx, lly], [llx, ury], [urx, ury]] as const) {
            include(fa * x + fc * y + fe, fb * x + fd * y + ff);
          }
        } else {
          include(0, 0); include(1, 0); include(0, 1); include(1, 1);
        }
        break;
      }
      case 'BI': {
        include(0, 0); include(1, 0); include(0, 1); include(1, 1);
        const idm = /\bID\b/.exec(content.slice(tk.end));
        const from = idm ? tk.end + idm.index + 2 : tk.end;
        const eim = /\sEI\b/.exec(content.slice(from));
        const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
        while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
        break;
      }

      case 'BT': case 'Tm': case 'TL': case 'Td': case 'TD': case 'T*':
        applyTextLineOp(op, operands, text);
        break;
      case "'": case '"': applyTextLineOp(op, operands, text); include(text.e, text.f); break;
      case 'Tj': case 'TJ': include(text.e, text.f); break;

      default: break;
    }
    operands.length = 0;
  }

  if (minX > maxX || minY > maxY) return null;
  return { minX, minY, maxX, maxY };
}

/**
 * The device-space box the unit square covers under a CTM: all four corners
 * transformed, so a mirrored (negative a or d), rotated or skewed placement
 * gets its real box. An image is drawn into the unit square, so this is
 * where it lands. Shared by locateMcidRasterPlacements,
 * locateImageXObjectPlacements and the tagged extractor's image boxes.
 */
export function unitSquareDeviceBox(ctm: { a: number; b: number; c: number; d: number; e: number; f: number }): { minX: number; minY: number; maxX: number; maxY: number } {
  const xs = [ctm.e, ctm.a + ctm.e, ctm.c + ctm.e, ctm.a + ctm.c + ctm.e];
  const ys = [ctm.f, ctm.b + ctm.f, ctm.d + ctm.f, ctm.b + ctm.d + ctm.f];
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}

/**
 * The device-space size of each raster image placed directly in a target
 * MCID's own span: an XObject `Do` that `isImageXObject` names as an Image,
 * or an inline image (`BI`), each measured as its own unit square through
 * the CTM at that point. Unlike locateMcidBoundingBoxes, a clipping path, a
 * vector drawing or a Form XObject in the same span is never counted, so a
 * small image beside a large clip rectangle measures as the small image.
 * Content in a marked-content sequence nested inside the target (an
 * Artifact or a child element's own MCID) is not the target's own and is
 * skipped. The walk is token-based, so text such as "(BI)" in a string is
 * never read as an operator. Same continuous CTM tracking as
 * locateMcidBoundingBoxes (mirror any CTM/BDC fix into both).
 */
export function locateMcidRasterPlacements(
  content: string,
  targetMcids: ReadonlySet<number>,
  isImageXObject: (name: string) => boolean,
  options?: { tokens?: ContentTokens },
): Map<number, Array<{ width: number; height: number }>> {
  const results = new Map<number, Array<{ width: number; height: number }>>();
  if (targetMcids.size === 0) return results;
  const tokens = options?.tokens ?? tokenize(content);

  type Ctm = { a: number; b: number; c: number; d: number; e: number; f: number };
  let ctm: Ctm = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const ctmStack: Ctm[] = [];

  let mcDepth = 0;
  let activeMcid: number | null = null;
  let activeDepth = -1;

  let lastClosedDict: { closeTokenIndex: number; mcid: number | null } | null = null;
  let dictDepth = 0;
  let dictTokens: Token[] = [];

  const placeUnitSquare = (): void => {
    if (activeMcid === null || mcDepth !== activeDepth) return;
    const box = unitSquareDeviceBox(ctm);
    const size = { width: box.maxX - box.minX, height: box.maxY - box.minY };
    const list = results.get(activeMcid) ?? [];
    list.push(size);
    results.set(activeMcid, list);
  };

  const operands: Token[] = [];

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];

    if (dictDepth > 0) {
      if (tk.t === '<<') dictDepth++;
      else if (tk.t === '>>') {
        dictDepth--;
        if (dictDepth === 0) {
          let mcid: number | null = null;
          for (let i = 0; i < dictTokens.length - 1; i++) {
            if (dictTokens[i].t === 'name' && dictTokens[i].v === '/MCID' && dictTokens[i + 1].t === 'n') {
              mcid = parseInt(dictTokens[i + 1].v, 10);
              break;
            }
          }
          lastClosedDict = { closeTokenIndex: k, mcid };
          dictTokens = [];
        }
      } else {
        dictTokens.push(tk);
      }
      continue;
    }

    if (tk.t === '<<') { dictDepth = 1; dictTokens = []; continue; }

    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;

    switch (op) {
      case 'q': ctmStack.push({ ...ctm }); break;
      case 'Q': { const p = ctmStack.pop(); if (p) ctm = p; break; }
      case 'cm': {
        const a = num(operands[operands.length - 6]);
        const b = num(operands[operands.length - 5]);
        const c = num(operands[operands.length - 4]);
        const d = num(operands[operands.length - 3]);
        const e = num(operands[operands.length - 2]);
        const f = num(operands[operands.length - 1]);
        ctm = {
          a: a * ctm.a + b * ctm.c,
          b: a * ctm.b + b * ctm.d,
          c: c * ctm.a + d * ctm.c,
          d: c * ctm.b + d * ctm.d,
          e: e * ctm.a + f * ctm.c + ctm.e,
          f: e * ctm.b + f * ctm.d + ctm.f,
        };
        break;
      }
      case 'BDC': case 'BMC': {
        let mcid: number | null = null;
        if (op === 'BDC' && lastClosedDict && lastClosedDict.closeTokenIndex === k - 1) {
          mcid = lastClosedDict.mcid;
        }
        mcDepth++;
        if (activeMcid === null && mcid !== null && targetMcids.has(mcid)) {
          activeMcid = mcid;
          activeDepth = mcDepth;
        }
        break;
      }
      case 'EMC': {
        if (activeMcid !== null && mcDepth === activeDepth) { activeMcid = null; activeDepth = -1; }
        mcDepth = Math.max(0, mcDepth - 1);
        break;
      }
      case 'Do': {
        const nameTok = operands[operands.length - 1];
        if (nameTok && nameTok.t === 'name' && isImageXObject(nameTok.v.replace(/^\//, ''))) placeUnitSquare();
        break;
      }
      case 'BI': {
        placeUnitSquare();
        const idm = /\bID\b/.exec(content.slice(tk.end));
        const from = idm ? tk.end + idm.index + 2 : tk.end;
        const eim = /\sEI\b/.exec(content.slice(from));
        const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
        while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
        break;
      }
      default: break;
    }
    operands.length = 0;
  }

  return results;
}

/** One Image XObject placement: its name (no leading slash) and its device-space box. */
export interface ImageXObjectPlacement extends DeviceBoundingBox {
  name: string;
  /** Where the name before `Do` starts in the content. */
  nameStart: number;
}

/**
 * Every Image XObject `Do` on a page, in content-stream order, with the box
 * its unit square covers through the CTM at that point (PDF point space,
 * bottom-left origin). All four corners are transformed, so an image drawn
 * mirrored, flipped or rotated gets the box it really covers: taking the
 * CTM's translation as the lower-left corner put a mirrored photo's box one
 * image-width to its right, over the page's text column. Token-based, so
 * "Do" or "cm" inside a string is never read as an operator; an inline
 * image's data is skipped. Form XObjects and inline images are not listed
 * (the image extractor reads page-level Image XObjects only). Same CTM
 * composition as locateMcidBoundingBoxes.
 */
export function locateImageXObjectPlacements(
  content: string,
  isImageXObject: (name: string) => boolean,
  options?: { tokens?: ContentTokens },
): ImageXObjectPlacement[] {
  const placements: ImageXObjectPlacement[] = [];
  const tokens = (options?.tokens ?? tokenizeSkippingInlineImageData(content)).filter((tk) => tk.t !== 'c');

  type Ctm = { a: number; b: number; c: number; d: number; e: number; f: number };
  let ctm: Ctm = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  const ctmStack: Ctm[] = [];
  let dictDepth = 0;
  const operands: Token[] = [];

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (dictDepth > 0) {
      if (tk.t === '<<') dictDepth++;
      else if (tk.t === '>>') dictDepth--;
      continue;
    }
    if (tk.t === '<<') { dictDepth = 1; continue; }
    if (tk.t !== 'op') { operands.push(tk); continue; }

    switch (tk.v) {
      case 'q': ctmStack.push({ ...ctm }); break;
      case 'Q': { const p = ctmStack.pop(); if (p) ctm = p; break; }
      case 'cm': {
        if (operands.length < 6) break;
        const a = num(operands[operands.length - 6]);
        const b = num(operands[operands.length - 5]);
        const c = num(operands[operands.length - 4]);
        const d = num(operands[operands.length - 3]);
        const e = num(operands[operands.length - 2]);
        const f = num(operands[operands.length - 1]);
        ctm = {
          a: a * ctm.a + b * ctm.c,
          b: a * ctm.b + b * ctm.d,
          c: c * ctm.a + d * ctm.c,
          d: c * ctm.b + d * ctm.d,
          e: e * ctm.a + f * ctm.c + ctm.e,
          f: e * ctm.b + f * ctm.d + ctm.f,
        };
        break;
      }
      case 'Do': {
        const nameTok = operands[operands.length - 1];
        if (!nameTok || nameTok.t !== 'name') break;
        const name = nameTok.v.replace(/^\//, '');
        if (!isImageXObject(name)) break;
        placements.push({ name, nameStart: nameTok.start, ...unitSquareDeviceBox(ctm) });
        break;
      }
      // An inline image's data is blanked before tokenizing (blankInlineImageData).
      default: break;
    }
    operands.length = 0;
  }
  return placements;
}

/** An image placement or a text run on a page, with the marked content around it. */
export interface TaggedPlacement extends DeviceBoundingBox {
  kind: 'image' | 'text';
  /** The innermost MCID around it, or null when it sits in no MCID. */
  mcid: number | null;
  /** Whether any marked content around it is an /Artifact. */
  artifact: boolean;
}

/**
 * Every Image XObject placement (its four transformed corners) and every
 * text run (the device point where it starts: no font metrics are read) on a
 * page, each with the innermost MCID around it and whether it sits in an
 * Artifact. For telling whether a Figure's box lies over another element's
 * photo or text. Token-based; the text line matrix is tracked in full (Td is
 * scaled by it), TL for T*, ' and ".
 */
export function locateTaggedPlacements(
  content: string,
  isImageXObject: (name: string) => boolean,
  options?: {
    tokens?: ContentTokens;
    /**
     * For a Form XObject that draws a raster, its /BBox and /Matrix: the
     * Form is placed as an image (a photo placed through a Form). Null for
     * any other name.
     */
    formImage?: (name: string) => FormXObjectInfo | null;
  },
): TaggedPlacement[] {
  const out: TaggedPlacement[] = [];
  const tokens = (options?.tokens ?? tokenizeSkippingInlineImageData(content)).filter((tk) => tk.t !== 'c');

  type M = { a: number; b: number; c: number; d: number; e: number; f: number };
  const identity = (): M => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  let ctm: M = identity();
  const ctmStack: M[] = [];
  let tlm: M = identity();
  let leading = 0;
  const stack: Array<{ mcid: number | null; artifact: boolean }> = [];

  let lastClosedDict: { closeTokenIndex: number; mcid: number | null } | null = null;
  let dictDepth = 0;
  let dictTokens: Token[] = [];
  let inArray = false;
  const operands: Token[] = [];

  const context = (): { mcid: number | null; artifact: boolean } => {
    let mcid: number | null = null;
    let artifact = false;
    for (const s of stack) {
      if (s.mcid !== null) mcid = s.mcid;
      if (s.artifact) artifact = true;
    }
    return { mcid, artifact };
  };
  const nextLine = (tx: number, ty: number): void => {
    tlm = { ...tlm, e: tx * tlm.a + ty * tlm.c + tlm.e, f: tx * tlm.b + ty * tlm.d + tlm.f };
  };
  /** An image's corners, through `inner` (a Form's /Matrix) and then the CTM. */
  const placeImage = (corners: Array<[number, number]>, inner: M): void => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const [u, v] of corners) {
      const x = inner.a * u + inner.c * v + inner.e;
      const y = inner.b * u + inner.d * v + inner.f;
      xs.push(ctm.a * x + ctm.c * y + ctm.e);
      ys.push(ctm.b * x + ctm.d * y + ctm.f);
    }
    out.push({ kind: 'image', ...context(), minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) });
  };
  const recordText = (): void => {
    const x = ctm.a * tlm.e + ctm.c * tlm.f + ctm.e;
    const y = ctm.b * tlm.e + ctm.d * tlm.f + ctm.f;
    out.push({ kind: 'text', ...context(), minX: x, minY: y, maxX: x, maxY: y });
  };

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (dictDepth > 0) {
      if (tk.t === '<<') dictDepth++;
      else if (tk.t === '>>') {
        dictDepth--;
        if (dictDepth === 0) {
          let mcid: number | null = null;
          for (let i = 0; i < dictTokens.length - 1; i++) {
            if (dictTokens[i].t === 'name' && dictTokens[i].v === '/MCID' && dictTokens[i + 1].t === 'n') {
              mcid = parseInt(dictTokens[i + 1].v, 10);
              break;
            }
          }
          lastClosedDict = { closeTokenIndex: k, mcid };
          dictTokens = [];
        }
      } else dictTokens.push(tk);
      continue;
    }
    if (tk.t === '<<') { dictDepth = 1; dictTokens = []; continue; }
    if (inArray) { if (tk.t === ']') inArray = false; continue; }
    if (tk.t === '[') { inArray = true; continue; }
    if (tk.t !== 'op') { operands.push(tk); continue; }

    switch (tk.v) {
      case 'q': ctmStack.push({ ...ctm }); break;
      case 'Q': { const p = ctmStack.pop(); if (p) ctm = p; break; }
      case 'cm': {
        if (operands.length < 6) break;
        const a = num(operands[operands.length - 6]);
        const b = num(operands[operands.length - 5]);
        const c = num(operands[operands.length - 4]);
        const d = num(operands[operands.length - 3]);
        const e = num(operands[operands.length - 2]);
        const f = num(operands[operands.length - 1]);
        ctm = {
          a: a * ctm.a + b * ctm.c,
          b: a * ctm.b + b * ctm.d,
          c: c * ctm.a + d * ctm.c,
          d: c * ctm.b + d * ctm.d,
          e: e * ctm.a + f * ctm.c + ctm.e,
          f: e * ctm.b + f * ctm.d + ctm.f,
        };
        break;
      }
      case 'BDC': case 'BMC': {
        const dictJustClosed = tk.v === 'BDC' && lastClosedDict !== null && lastClosedDict.closeTokenIndex === k - 1;
        const mcid = dictJustClosed ? lastClosedDict!.mcid : null;
        // The tag is the operand before the property list (an inline dict
        // is not kept as an operand; a named list is).
        const tagTok = tk.v === 'BDC' && !dictJustClosed ? operands[operands.length - 2] : operands[operands.length - 1];
        stack.push({ mcid, artifact: !!tagTok && tagTok.t === 'name' && tagTok.v === '/Artifact' });
        break;
      }
      case 'EMC': stack.pop(); break;
      case 'BT': tlm = identity(); break;
      case 'Tm':
        if (operands.length < 6) break;
        tlm = {
          a: num(operands[operands.length - 6]), b: num(operands[operands.length - 5]),
          c: num(operands[operands.length - 4]), d: num(operands[operands.length - 3]),
          e: num(operands[operands.length - 2]), f: num(operands[operands.length - 1]),
        };
        break;
      case 'TL': leading = num(operands[operands.length - 1]); break;
      case 'Td': nextLine(num(operands[operands.length - 2]), num(operands[operands.length - 1])); break;
      case 'TD': {
        const ty = num(operands[operands.length - 1]);
        leading = -ty;
        nextLine(num(operands[operands.length - 2]), ty);
        break;
      }
      case 'T*': nextLine(0, -leading); break;
      case "'": case '"': nextLine(0, -leading); recordText(); break;
      case 'Tj': case 'TJ': recordText(); break;
      case 'Do': {
        const nameTok = operands[operands.length - 1];
        if (!nameTok || nameTok.t !== 'name') break;
        const name = nameTok.v.replace(/^\//, '');
        if (isImageXObject(name)) { placeImage([[0, 0], [1, 0], [0, 1], [1, 1]], identity()); break; }
        const form = options?.formImage?.(name);
        if (!form) break;
        const [x0, y0, x1, y1] = form.bbox;
        const [a, b, c, d, e, f] = form.matrix;
        placeImage([[x0, y0], [x1, y0], [x0, y1], [x1, y1]], { a, b, c, d, e, f });
        break;
      }
      // An inline image (its data was blanked before tokenizing): the unit square, as an Image XObject.
      case 'BI': placeImage([[0, 0], [1, 0], [0, 1], [1, 1]], identity()); break;
      default: break;
    }
    operands.length = 0;
  }
  return out;
}
