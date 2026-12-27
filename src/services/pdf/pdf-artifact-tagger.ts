/**
 * Untagged Painted-Path Tagger
 *
 * Matterhorn 01-005 ("Content is neither marked as Artifact nor tagged as
 * real content", UA1:7.1-2, machine-testable) has never had validator
 * coverage in this codebase. Confirmed live on a real 377-page document
 * (T2 via the real PAC/axesPAC desktop tool, not Ninja's own
 * audit): ~24,000 vector-graphics path-paint sequences across every page
 * carry no marked-content tag at all — neither a real structure tag nor a
 * bare `/Artifact` — because the document arrived already tagged by its
 * original producer (Ninja's own Seam-C from-scratch autotagger, the only
 * place in the codebase that currently tags painted paths, only runs for
 * genuinely untagged PDFs and was skipped here).
 *
 * Two confirmed real sources, both purely decorative:
 *   1. A near-universal ~2-per-page cluster of tiny corner tick-marks
 *      (print-production crop/registration marks), present on every page.
 *   2. Dense numeric tables' own row/header background-shading rectangles
 *      (a `0 0 0 0.7 k` header fill, alternating `0 0 0 0.08/0.12 k`
 *      zebra-striped row fills) — the actual DATA is carried by the
 *      already-correctly-tagged text in each cell; the shading rectangles
 *      behind them are pure visual styling.
 *
 * Fix: wrap every painted-path sequence that has no enclosing marked-
 * content tag in `/Artifact BMC … EMC`. Deliberately `BMC` (bare tag, no
 * property list) not `BDC <</Artifact ...>>` — mirrors
 * zone-extractor/seam-c/content-stream.ts's own established reasoning
 * (closeRun there): `/Artifact BDC` makes a strict validator look up
 * `/Artifact` in the page's `/Properties` dictionary, which most PDFs
 * don't have, and fail with "Undefined property" (a real veraPDF finding
 * on that code path).
 *
 * Deliberately scoped to painted paths only (not `Do`/`BI`/`sh` as their own
 * detected/fixed content): the same real document's untagged `Do` (image)
 * and text (`BT…ET`) content was already correctly wrapped by its original
 * producer — only paths were left bare. `Do`/`sh` remain hard boundaries
 * that close a run rather than being auto-artifacted themselves — an
 * untagged image is far more likely to be genuine content needing alt text
 * than decoration, which is a job for the alt-text pipeline, not this
 * module (see pac-report.service.ts's own comment on why 01-005 isn't
 * claimed as fully Ninja-tested here). Reuses `tokenize` from the Seam-C
 * tagger rather than calling into `tagContentStream` directly: that
 * function assumes it's tagging a wholly *untagged* document from scratch
 * (every BT/Do/path unconditionally gets a fresh tag), which would
 * double-wrap the vast majority of this document's content that is already
 * correctly tagged.
 *
 * Not every untagged path is safe to auto-artifact, either — see
 * UntaggedPathRun.hasCurves's own doc comment for the real curved-shape
 * case this module found and deliberately declines to auto-fix (a
 * decorative rounded-rectangle chapter-heading banner, confirmed by
 * inspection, not a chart — but the point of the heuristic is exactly to
 * not have to trust that inspection at fix time).
 */

import { createHash } from 'crypto';
import { PDFDict, PDFName, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream, type PDFDocument, type PDFObject } from 'pdf-lib';
import { tokenize } from '../zone-extractor/seam-c/content-stream';
import { BACKPLATE_MARKER_KEY } from './contrast-backplate-marker';

type Token = ReturnType<typeof tokenize>[number];

// Mirrors content-stream.ts's own path-start / path-paint operator sets —
// PDF32000-1:2008 §8.5.2 (path construction) and §8.5.3 (path-painting).
const PATH_START_OPS = new Set(['m', 're', 'l', 'c', 'v', 'y', 'h']);
const PATH_PAINT_OPS = new Set(['f', 'F', 'f*', 'S', 's', 'B', 'B*', 'b', 'b*']);
// PDF32000-1:2008 §9.4.3 text-showing operators.
const TEXT_SHOW_OPS = new Set(["Tj", 'TJ', "'", '"']);

// Curve-construction operators specifically (a subset of PATH_START_OPS) —
// see UntaggedPathRun.hasCurves's own doc comment for why this matters.
const CURVE_OPS = new Set(['c', 'v', 'y']);

export interface UntaggedPathRun {
  /** Byte offset of the first path-construction operand in this run. */
  start: number;
  /** Byte offset right after the run's last path-painting operator. */
  end: number;
  /**
   * True if any path-construction operator in this run is a Bezier curve
   * (`c`/`v`/`y`) rather than only straight lines/rectangles (`m`/`l`/`re`/
   * `h`). CodeRabbit finding, confirmed real: this module's detection alone
   * proves a path is untagged, never that it's decorative — a tagged PDF
   * could contain a genuine untagged vector chart, map, diagram, or logo,
   * and blindly artifacting one would hide real content from assistive
   * technology, which is worse than leaving it untagged. Every real
   * instance confirmed on T2.pdf (crop marks, table row/header
   * shading) uses only straight lines and rectangles; illustrative content
   * complex enough to matter overwhelmingly needs curves to render
   * anything but boxes. Callers use this to gate auto-apply eligibility —
   * see pdf-structure.validator.ts's UNTAGGED-CONTENT vs
   * UNTAGGED-CONTENT-COMPLEX split.
   */
  hasCurves: boolean;
}

/**
 * Finds every run of one-or-more consecutive untagged painted-path
 * sequences in a decoded content stream. Consecutive untagged paths
 * separated only by graphics-state/color-setting operators (`q`/`Q`/`cm`/
 * `rg`/`k`/`w`/`gs`/…) are merged into a single run — matching a real
 * page's shape (a header-row fill, then a color change, then a batch of
 * zebra-stripe row fills, all one cohesive decorative region) rather than
 * producing one tiny Artifact wrapper per fill call. A run is only ever
 * broken by something that means "this is no longer the same untagged
 * region": entering already-tagged content (`BDC`/`BMC`), leaving it
 * (`EMC`), or a text/image/shading operator (`BT`/`Do`/`BI`/`sh`) — the
 * latter three are never expected to be untagged on a document already
 * confirmed to tag them correctly, but are treated as a hard boundary
 * rather than silently absorbed if they ever are.
 *
 * A path used only for clipping (`W n`, ending in `n` rather than a paint
 * operator) draws nothing and needs no tag at all — correctly produces no
 * run, matching the Seam-C tagger's own `case 'n':` handling.
 *
 * Two real bugs found by CodeRabbit on this module's first version, both
 * fixed here:
 *
 * 1. `BDC`/`BMC` whose tag name is `/OC` marks OPTIONAL CONTENT (layer
 *    visibility, ISO 32000-1:2008 §8.11) — semantically unrelated to
 *    accessibility tagging. Content sitting in `/OC /MC0 BDC … EMC` with no
 *    REAL structure tag or `/Artifact` around it is still genuinely
 *    untagged for Matterhorn 01-005 purposes; treating any `BDC`/`BMC` as
 *    "already handled" (the original version) produced a false negative —
 *    a real untagged path silently missed. A stack of {isReal} entries
 *    (not a flat depth counter) tracks this correctly even when a real tag
 *    and an OC layer nest in either order.
 *
 * 2. `BI … ID <binary data> EI` (an inline image) was only handled as a
 *    boundary that resets path tracking — the token loop still walked
 *    through the image's own binary payload afterward, parsing arbitrary
 *    image bytes as if they were content-stream operators. A real
 *    uncompressed inline image whose sample data happens to contain a byte
 *    sequence like `m`/`l`/`S` would then be detected as a "path run", and
 *    tagUntaggedPaintedPaths would splice `/Artifact BMC` directly into the
 *    middle of the image's binary data — corrupting it. Mirrors
 *    content-stream.ts's own `case 'BI':` handling: locates `EI` directly
 *    in the raw string and skips every token whose offset falls inside
 *    that span, never letting the tokenizer's own token stream drive
 *    interpretation of the image bytes at all.
 */
export function findUntaggedPathRuns(content: string): UntaggedPathRun[] {
  const tokens = tokenize(content);
  const runs: UntaggedPathRun[] = [];

  // Tracks whether each currently-open BDC/BMC is a REAL accessibility tag
  // (Artifact or a structure type) vs. an unrelated `/OC` optional-content
  // marker — only a real tag suppresses detection of what's inside it.
  const tagStack: boolean[] = [];
  let markedContentDepth = 0;
  let pathOperandStart: number | null = null;
  let pathHasCurve = false;
  let currentRun: UntaggedPathRun | null = null;
  const operands: Token[] = [];

  const closeRun = (): void => {
    if (currentRun) { runs.push(currentRun); currentRun = null; }
  };

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;

    if (op === 'BDC' || op === 'BMC') {
      const tagName = operands.length ? operands[0].v : '';
      const isReal = tagName !== '/OC';
      tagStack.push(isReal);
      if (isReal) markedContentDepth++;
      closeRun();
      operands.length = 0;
      continue;
    }
    if (op === 'EMC') {
      const wasReal = tagStack.pop() ?? true; // unbalanced EMC: assume real, matches prior depth-clamping behavior
      if (wasReal) markedContentDepth = Math.max(0, markedContentDepth - 1);
      closeRun();
      operands.length = 0;
      continue;
    }

    if (markedContentDepth > 0) {
      // Already inside a real tag or an existing Artifact — not this
      // module's concern. Reset any in-progress (tagged) path tracking so
      // it can't leak into content encountered after the next EMC.
      pathOperandStart = null;
      pathHasCurve = false;
      operands.length = 0;
      continue;
    }

    if (op === 'BI') {
      // Inline image: BI <dict> ID <binary> EI. Locate EI directly in the
      // source (the tokenizer can't parse raw image bytes as tokens) and
      // skip every token inside that span — see this function's own doc
      // comment for the real corruption this prevents.
      closeRun();
      pathOperandStart = null;
      pathHasCurve = false;
      const idm = /\bID\b/.exec(content.slice(tk.end));
      const from = idm ? tk.end + idm.index + 2 : tk.end;
      const eim = /\sEI\b/.exec(content.slice(from));
      const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
      while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
      operands.length = 0;
      continue;
    }

    if (op === 'BT' || op === 'Do' || op === 'sh') {
      // A hard boundary: some other kind of untagged content. Out of
      // scope for this module (see class doc comment) — close whatever
      // path run was open rather than merging across it.
      closeRun();
      pathOperandStart = null;
      pathHasCurve = false;
      operands.length = 0;
      continue;
    }

    if (PATH_START_OPS.has(op)) {
      if (pathOperandStart === null) {
        pathOperandStart = operands.length ? operands[0].start : tk.start;
      }
      if (CURVE_OPS.has(op)) pathHasCurve = true;
      operands.length = 0;
      continue;
    }

    if (PATH_PAINT_OPS.has(op)) {
      if (pathOperandStart !== null) {
        const unitEnd = tk.end;
        if (currentRun) {
          currentRun.end = unitEnd; // merge into the open run
          currentRun.hasCurves = currentRun.hasCurves || pathHasCurve;
        } else {
          currentRun = { start: pathOperandStart, end: unitEnd, hasCurves: pathHasCurve };
        }
        pathOperandStart = null;
        pathHasCurve = false;
      }
      operands.length = 0;
      continue;
    }

    if (op === 'n') {
      pathOperandStart = null; // clip-only path — never painted, no tag needed
      pathHasCurve = false;
      operands.length = 0;
      continue;
    }

    // Any other operator (q/Q/cm/rg/g/k/w/gs/j/J/M/d/ri/i/…) while a run is
    // open doesn't close it — it's setup for whatever paints next in the
    // same untagged region.
    operands.length = 0;
  }
  closeRun();

  return runs;
}

/**
 * Wraps every untagged painted-path run in `/Artifact BMC … EMC`. Returns
 * the original content unchanged (same string instance) when there is
 * nothing to tag, so a caller can cheaply check `count === 0` to skip a
 * page entirely.
 */
export function tagUntaggedPaintedPaths(content: string): { content: string; count: number } {
  const runs = findUntaggedPathRuns(content);
  if (runs.length === 0) return { content, count: 0 };

  // Apply right-to-left so earlier insertions don't invalidate later offsets
  // — the same convention used throughout this codebase's other content-
  // stream splicers (contrast-content-stream.ts, pdf-contrast-backplate.ts).
  const sorted = [...runs].sort((a, b) => b.start - a.start);
  let out = content;
  for (const run of sorted) {
    out = out.slice(0, run.start) + '/Artifact BMC ' + out.slice(run.start, run.end) + ' EMC ' + out.slice(run.end);
  }

  return { content: out, count: runs.length };
}

export interface ArtifactNestingViolation {
  /**
   * Byte offset of the nested real tag's own FIRST operand (its tag name,
   * e.g. `/Span` -- NOT the BDC/BMC operator's own offset, which sits AFTER
   * the tag name in PDF's postfix syntax; splicing at the operator's offset
   * would leave the tag name itself stranded outside both spans, corrupting
   * the content stream -- same hazard pdf-structure-writer.service.ts's own
   * findEnclosingBdcTarget already documents and guards against). Insert
   * `EMC ` here to close the enclosing Artifact early, right before this tag
   * opens.
   */
  closeArtifactBefore: number;
  /** Byte offset right after this real tag's own matching EMC. Insert `/Artifact BMC ` here to reopen the Artifact for whatever comes next. */
  reopenArtifactAfter: number;
}

/**
 * Matterhorn 01-004 ("Tagged content is present inside content marked as
 * Artifact", UA1:7.1-1, machine-testable) — confirmed live via a real
 * PAC/axesPAC report on T4.pdf: 76 real structure
 * elements (Span/Figure/PlacedPDF/H6) nested inside an /Artifact span,
 * inherited untouched from the document's original (InDesign) producer.
 * Unlike findUntaggedPathRuns above, this never has to decide whether
 * something is decorative — the nested content already carries its own
 * real structure tag, so the only question is a pure structural fact: does
 * the enclosing Artifact's own marked-content boundary wrongly include it.
 *
 * Only the OUTERMOST real tag in a nested chain is reported (and later
 * fixed) — a real tag nested inside another real tag that's already being
 * excised from the Artifact doesn't need (or get) its own separate
 * violation, since splitting the Artifact around the outer tag already
 * carries the inner one out along with it.
 */
export function findTaggedContentInsideArtifact(content: string): ArtifactNestingViolation[] {
  const tokens = tokenize(content);
  const violations: ArtifactNestingViolation[] = [];

  const stack: Array<{ isArtifact: boolean; ownsViolation: boolean }> = [];
  const openViolationStarts: Array<number | null> = [];
  const operands: Token[] = [];

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;

    if (op === 'BDC' || op === 'BMC') {
      const tagName = operands.length ? operands[0].v : '';
      const tagStart = operands.length ? operands[0].start : tk.start;
      const isArtifact = tagName === '/Artifact';
      const isOC = tagName === '/OC';
      // A /Span <</ActualText ...>> tag with no real /MCID provides ZERO
      // struct-tree reachability either way -- findActualTextRunsMissingMcid's
      // own doc comment already established this ("just as invisible to
      // PDF/UA conformance checking as /Artifact is"). So this violation's
      // own premise -- that real content is being hidden, and extracting it
      // would make it reachable -- doesn't hold for this shape; splitting
      // the Artifact around it frees nothing. Confirmed real and necessary
      // (2026-11-27, T1 pp71-93 odd/171-179):
      // InDesign's own fake-small-caps rendering nests several of these
      // ActualText-only spans inside one correctly-decorative running-head
      // /Artifact -- without this exclusion, splitting around them exposes
      // the surrounding raw letters as newly-standalone Artifact siblings,
      // which findArtifactWrappedActualTextSiblings then retags to
      // /Span<<ActualText>>, which findActualTextRunsMissingMcid then gives
      // a real /MCID -- three independently-reasonable fixes chaining
      // across rounds to promote a legitimately decorative running head
      // into fully reading-order-visible real content (measured live:
      // source 0 pages affected -> output 16, exact 7-violation/7-sibling/
      // 14-fragment match traced on p75 alone).
      const hasActualText = operands.some((o) => o.t === 'name' && o.v === '/ActualText');
      const hasMcid = operands.some((o) => o.t === 'name' && o.v === '/MCID');
      const isActualTextOnlySpan = tagName === '/Span' && hasActualText && !hasMcid;
      // A contrast backplate (contrast-backplate-marker.ts) is decoration the
      // contrast writer drew: an Artifact, or a plain /NinjaBackplate sequence
      // with no MCID. Neither is tagged content, so one inside an Artifact
      // (a plate behind a page number) is not a violation, whatever form its
      // property list takes.
      const isBackplate =
        tagName === `/${BACKPLATE_MARKER_KEY}` ||
        operands.some((o) => o.t === 'name' && o.v === `/${BACKPLATE_MARKER_KEY}`);
      const isReal = op === 'BDC' && !isArtifact && !isOC && !isActualTextOnlySpan && !isBackplate;

      const hasArtifactAncestor = stack.some((s) => s.isArtifact);
      const hasViolationAncestor = stack.some((s) => s.ownsViolation);
      const isNewViolation = isReal && hasArtifactAncestor && !hasViolationAncestor;

      stack.push({ isArtifact, ownsViolation: isNewViolation });
      openViolationStarts.push(isNewViolation ? tagStart : null);
      operands.length = 0;
      continue;
    }
    if (op === 'EMC') {
      stack.pop();
      const openStart = openViolationStarts.pop() ?? null;
      if (openStart !== null) {
        violations.push({ closeArtifactBefore: openStart, reopenArtifactAfter: tk.end });
      }
      operands.length = 0;
      continue;
    }

    if (op === 'BI') {
      // Inline image: BI <dict> ID <binary> EI -- same corruption hazard
      // (and same fix) as findUntaggedPathRuns's own BI handling above:
      // locate EI directly in the source and skip every token inside that
      // span, never letting the tokenizer interpret raw image bytes.
      const idm = /\bID\b/.exec(content.slice(tk.end));
      const from = idm ? tk.end + idm.index + 2 : tk.end;
      const eim = /\sEI\b/.exec(content.slice(from));
      const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
      while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
      operands.length = 0;
      continue;
    }

    operands.length = 0;
  }

  return violations;
}

/**
 * Applies findTaggedContentInsideArtifact's violations: for each one,
 * closes the enclosing Artifact right before the nested real tag opens and
 * reopens a fresh Artifact right after it closes -- splitting one
 * `/Artifact BMC … EMC` span into two around the real content, never
 * touching the real tag's own bytes or any path/text/image operator.
 * Applied right-to-left so earlier insertions don't invalidate later
 * offsets (same convention as tagUntaggedPaintedPaths above). When two
 * violations are adjacent -- one's reopen point and the next one's close
 * point have nothing but whitespace between them, the overwhelmingly
 * common real shape for a run of back-to-back real tags all sharing one
 * outer Artifact (e.g. 38 consecutive Spans confirmed real on one page of
 * T4.pdf) -- the pair is skipped rather than inserting
 * an empty open/close Artifact span with nothing meaningful between them.
 *
 * Both insertions carry a LEADING space -- confirmed real and necessary
 * live: `closeArtifactBefore` can land immediately after a bare keyword
 * operator (e.g. `BT`, confirmed on T4.pdf's page 68),
 * and unlike `/` (a real PDF delimiter, safe with no leading space before
 * the reopened `/Artifact`), plain letters are NOT self-delimiting --
 * `BT` immediately followed by an unspaced `EMC` tokenizes as the single
 * garbage operator `BTEMC`, silently swallowing the fix and leaving the
 * Artifact open. A leading space is always harmless and guarantees a real
 * token boundary regardless of what precedes the insertion point.
 */
export function splitArtifactAroundTaggedContent(content: string): { content: string; count: number } {
  const violations = findTaggedContentInsideArtifact(content);
  if (violations.length === 0) return { content, count: 0 };

  const isOnlyWhitespaceBetween = (start: number, end: number): boolean =>
    end >= start && content.slice(start, end).trim() === '';

  const sorted = [...violations].sort((a, b) => a.closeArtifactBefore - b.closeArtifactBefore);
  type Edit = { offset: number; text: string };
  const edits: Edit[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const v = sorted[i];
    const prev = i > 0 ? sorted[i - 1] : null;
    if (!(prev && isOnlyWhitespaceBetween(prev.reopenArtifactAfter, v.closeArtifactBefore))) {
      edits.push({ offset: v.closeArtifactBefore, text: ' EMC ' });
    }
    const next = i + 1 < sorted.length ? sorted[i + 1] : null;
    if (!(next && isOnlyWhitespaceBetween(v.reopenArtifactAfter, next.closeArtifactBefore))) {
      edits.push({ offset: v.reopenArtifactAfter, text: ' /Artifact BMC ' });
    }
  }

  edits.sort((a, b) => b.offset - a.offset);
  let out = content;
  for (const edit of edits) {
    out = out.slice(0, edit.offset) + edit.text + out.slice(edit.offset);
  }

  return { content: out, count: violations.length };
}

export interface OversizedArtifactSpan {
  /** Offset of the top-level Artifact's own TAG NAME operand (e.g. `/Artifact`) -- the real start of the whole "/Artifact [<<props>>] BDC|BMC" opening sequence, same convention as PlacedPdfSpan.tagStart. NOT the same as openOpStart (the operator keyword's own offset, which sits AFTER the tag name and any properties dict). */
  tagNameStart: number;
  /** Offset of the top-level Artifact's own opening BDC/BMC operator. */
  openOpStart: number;
  /** Offset right after that opening operator -- where the span's own content begins. */
  contentStart: number;
  /** Offset of the matching EMC operator that closes this span. */
  closeOpStart: number;
  /** Offset right after that matching EMC. */
  closeOpEnd: number;
  /** Count of text-show/path-paint operators found directly inside this span (depth 1, not inside any further nested tag),
   *  each form XObject it paints counted by its own text-show/path-paint operators (`formPaints`). */
  opCount: number;
  /** True if any PATH-painting operator (not just text) was found inside -- see findOversizedArtifactSpans's own doc comment for why this gates auto-fix eligibility. */
  hasPathOps: boolean;
  /**
   * True if any path-CONSTRUCTION operator inside this span (depth 1) is a
   * Bezier curve (`c`/`v`/`y`) rather than only straight lines/rectangles
   * (`m`/`l`/`re`/`h`) -- same signal, same justification, as
   * UntaggedPathRun.hasCurves above: real swallowed content needing a
   * geometry-only (no-text) judgment overwhelmingly needs curves to render
   * anything but a grid of straight ruling lines. Confirmed real on
   * T1.pdf's own 3 complex spans with zero
   * real text (pages 65, 83, 147): all three are dense data tables --
   * repeating `q cm m l S Q` straight-line grid rulings plus a single
   * filled header rect, zero curves -- not diagrams. See
   * ai-analysis.service.ts's ARTIFACT_SWALLOWS_CONTENT_COMPLEX_CODES
   * routing for how this gates the Tier 1 (geometric, no AI cost) vs
   * Tier 2 (AI vision, only for the genuine curved residual) split.
   */
  hasCurves: boolean;
}

/** What a form XObject paints itself: its own text-show and path-paint operators, and whether it draws curves. */
export interface FormOwnPaints { paints: number; paths: boolean; curves: boolean }

/** A page's form XObjects by resource name, with what each paints itself (pageFormPaints). */
export type FormPaintsResolver = (name: string) => FormOwnPaints | null;

/**
 * A page's form XObjects counted by their own paints, for findOversizedArtifactSpans: a span that draws its art
 * through forms (`/Fm0 Do`) is as large as what the forms paint, not one operator per form. A form's own nested forms
 * aren't followed (each counts as one paint). Unreadable or non-form XObjects resolve to null (one paint, as before).
 */
export function pageFormPaints(doc: PDFDocument, pageNumber: number): FormPaintsResolver {
  const look = (o: PDFObject | undefined): PDFObject | undefined => (o instanceof PDFRef ? doc.context.lookup(o) : o);
  let xobjects: PDFDict | undefined;
  try {
    const resources = doc.getPage(pageNumber - 1).node.Resources();
    const xo = resources ? look(resources.get(PDFName.of('XObject'))) : undefined;
    xobjects = xo instanceof PDFDict ? xo : undefined;
  } catch { xobjects = undefined; }
  const cache = new Map<string, FormOwnPaints | null>();
  return (name) => {
    if (cache.has(name)) return cache.get(name) ?? null;
    let out: FormOwnPaints | null = null;
    try {
      const s = look(xobjects?.get(PDFName.of(name)));
      if (s instanceof PDFStream && s.dict.get(PDFName.of('Subtype'))?.toString() === '/Form') {
        const anyS = s as unknown as { decode?: () => Uint8Array };
        const bytes = typeof anyS.decode === 'function' ? anyS.decode() : s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : null;
        if (bytes) {
          out = { paints: 0, paths: false, curves: false };
          const text = Buffer.from(bytes).toString('latin1');
          const tokens = tokenize(text);
          for (let k = 0; k < tokens.length; k++) {
            const tk = tokens[k];
            if (tk.t !== 'op') continue;
            if (tk.v === 'BI') { k = skipInlineImage(text, tokens, k); continue; }
            if (TEXT_SHOW_OPS.has(tk.v) || tk.v === 'Do') out.paints++;
            else if (PATH_PAINT_OPS.has(tk.v)) { out.paints++; out.paths = true; }
            else if (CURVE_OPS.has(tk.v)) out.curves = true;
          }
        }
      }
    } catch { out = null; }
    cache.set(name, out);
    return out;
  };
}

/** Index of the last token of the inline image whose `BI` is tokens[k] (its binary payload isn't operators). */
function skipInlineImage(content: string, tokens: Token[], k: number): number {
  const tk = tokens[k];
  const idm = /\bID\b/.exec(content.slice(tk.end));
  const from = idm ? tk.end + idm.index + 2 : tk.end;
  const eim = /\sEI\b/.exec(content.slice(from));
  const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
  while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
  return k;
}

/**
 * An oversized Artifact span's art, for recognising the same art on other pages: its paint count (`opCount`), how many
 * of each operator it uses (operands left out, an inline image counted once), its path points normalised to their
 * own box (geometry), and its size when the caller measured it. The same art placed elsewhere on the page, or drawn
 * again at another size, keeps all of these but its size, so two copies differ in their bytes but not here.
 */
export interface ArtifactSpanArt {
  paints: number;
  ops: ReadonlyMap<string, number>;
  /** device-space width and height, or null when not measured. */
  size?: readonly [number, number] | null;
  /**
   * The span's painted path points (m, l, c, v, y and re operands of paths it paints, through the span's own q/Q/cm;
   * a clip-only path is left out), as x, y pairs normalised
   * to the points' own box, x and y each to 0..1 on their own: the same art placed elsewhere or stretched to another
   * width and height has the same points here.
   */
  geometry: Float64Array;
  /**
   * Per paint, in order, the fill and/or stroke colour it uses (colour space and operands, as set by g/G, rg/RG, k/K,
   * cs/CS, sc/scn/SC/SCN inside the span, through q/Q). Null when a paint uses a colour the span does not set itself
   * (inherited from outside it): such a span is never matched, since its colour on each page is unknown here.
   */
  colours: readonly string[] | null;
}

/** Operator counts may differ by this share of the larger count, or by SAME_ART_MIN_SLACK, for the same art. */
export const SAME_ART_OP_SLACK = 0.01;
/** Least slack on an operator count: art redrawn by another tool adds a path start or close here and there. */
export const SAME_ART_MIN_SLACK = 2;
/** Below this many paints the art must also be the same size (within SAME_ART_SIZE_PT): a small shape redrawn at another size is a different mark. */
export const SAME_ART_SIZE_FREE_PAINTS = 100;
/** Size tolerance, in points, for small art. */
export const SAME_ART_SIZE_PT = 2;
/** Two normalised points are the same point within this share of the art's box, on each axis. */
export const SAME_ART_POINT_TOLERANCE = 0.02;

type Ctm = [number, number, number, number, number, number];
const ctmMul = (m: Ctm, n: Ctm): Ctm => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];

/** Path-painting operators: a path they end is drawn. A path ended by `n` (a clip only) paints nothing. */
const PAINT_OPS = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);

/**
 * The painted path points of a span body through its own q/Q/cm, normalised to their box per axis (see
 * ArtifactSpanArt). A clipping path that paints nothing (`W n`) is left out: its rectangle often follows the page's
 * layout, not the art.
 */
function spanGeometry(body: string, tokens: Token[]): Float64Array {
  const pts: number[] = [];
  let path: number[] = [];
  let ctm: Ctm = [1, 0, 0, 1, 0, 0];
  const stack: Ctm[] = [];
  let nums: number[] = [];
  const add = (x: number, y: number) => { path.push(ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]); };
  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t === 'n') { nums.push(Number(tk.v)); continue; }
    if (tk.t !== 'op') { nums = []; continue; }
    const n = nums;
    nums = [];
    switch (tk.v) {
      case 'q': stack.push(ctm); break;
      case 'Q': ctm = stack.pop() ?? ctm; break;
      case 'cm': if (n.length >= 6) ctm = ctmMul(n.slice(-6) as Ctm, ctm); break;
      case 'm': case 'l': if (n.length >= 2) add(n[n.length - 2], n[n.length - 1]); break;
      case 'c': if (n.length >= 6) for (let i = n.length - 6; i < n.length; i += 2) add(n[i], n[i + 1]); break;
      case 'v': case 'y': if (n.length >= 4) for (let i = n.length - 4; i < n.length; i += 2) add(n[i], n[i + 1]); break;
      case 're': {
        if (n.length < 4) break;
        const [x, y, w, h] = n.slice(-4);
        add(x, y); add(x + w, y); add(x + w, y + h); add(x, y + h);
        break;
      }
      case 'n': path = []; break;
      case 'BI': k = skipInlineImage(body, tokens, k); break;
      default:
        if (PAINT_OPS.has(tk.v)) { for (const v of path) pts.push(v); path = []; }
        break;
    }
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < pts.length; i += 2) {
    x0 = Math.min(x0, pts[i]); x1 = Math.max(x1, pts[i]); y0 = Math.min(y0, pts[i + 1]); y1 = Math.max(y1, pts[i + 1]);
  }
  const w = x1 - x0 > 1e-9 ? x1 - x0 : 1;
  const h = y1 - y0 > 1e-9 ? y1 - y0 : 1;
  const out = new Float64Array(pts.length);
  for (let i = 0; i < pts.length; i += 2) { out[i] = (pts[i] - x0) / w; out[i + 1] = (pts[i + 1] - y0) / h; }
  return out;
}

/** Paint operators that use the fill colour, the stroke colour, or both. */
const FILL_PAINTS = new Set(['f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);
const STROKE_PAINTS = new Set(['S', 's', 'B', 'B*', 'b', 'b*']);

/** The colours each paint of a span body uses (see ArtifactSpanArt.colours); null when one is inherited. */
function spanPaintColours(body: string, tokens: Token[]): string[] | null {
  interface Colour { space: string | null; value: string | null }
  interface State { fill: Colour; stroke: Colour }
  let st: State = { fill: { space: null, value: null }, stroke: { space: null, value: null } };
  const stack: State[] = [];
  const out: string[] = [];
  let operands: string[] = [];
  const known = (c: Colour): string | null => (c.space !== null && c.value !== null ? `${c.space}:${c.value}` : null);
  const set = (which: 'fill' | 'stroke', space: string | null, value: string) => {
    st = { ...st, [which]: { space: space ?? st[which].space, value } };
  };
  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t === 'n') { operands.push(String(Math.round(Number(tk.v) * 1e4) / 1e4)); continue; }
    if (tk.t === 'name') { operands.push(tk.v); continue; }
    if (tk.t !== 'op') { operands = []; continue; }
    const ops = operands;
    operands = [];
    const v = ops.join(' ');
    switch (tk.v) {
      case 'q': stack.push(st); break;
      case 'Q': st = stack.pop() ?? st; break;
      case 'g': set('fill', '/DeviceGray', v); break;
      case 'G': set('stroke', '/DeviceGray', v); break;
      case 'rg': set('fill', '/DeviceRGB', v); break;
      case 'RG': set('stroke', '/DeviceRGB', v); break;
      case 'k': set('fill', '/DeviceCMYK', v); break;
      case 'K': set('stroke', '/DeviceCMYK', v); break;
      case 'cs': set('fill', ops[ops.length - 1] ?? '', 'initial'); break;
      case 'CS': set('stroke', ops[ops.length - 1] ?? '', 'initial'); break;
      case 'sc': case 'scn': set('fill', null, v); break;
      case 'SC': case 'SCN': set('stroke', null, v); break;
      case 'BI': k = skipInlineImage(body, tokens, k); break;
      default: {
        if (!PAINT_OPS.has(tk.v)) break;
        const f = FILL_PAINTS.has(tk.v) ? known(st.fill) : '';
        const sk = STROKE_PAINTS.has(tk.v) ? known(st.stroke) : '';
        if (f === null || sk === null) return null;
        out.push(`${tk.v} f=${f} s=${sk}`);
        break;
      }
    }
  }
  return out;
}

/** How many of `a`'s points have no point of `b` within SAME_ART_POINT_TOLERANCE on both axes. */
function unmatchedPoints(a: Float64Array, b: Float64Array): number {
  const t = SAME_ART_POINT_TOLERANCE;
  const cells = new Map<number, number[]>();
  const cell = (v: number) => Math.floor(v / t);
  const key = (cx: number, cy: number) => cx * 100003 + cy;
  for (let i = 0; i < b.length; i += 2) {
    const k = key(cell(b[i]), cell(b[i + 1]));
    const list = cells.get(k);
    if (list) list.push(i); else cells.set(k, [i]);
  }
  let missing = 0;
  for (let i = 0; i < a.length; i += 2) {
    const cx = cell(a[i]);
    const cy = cell(a[i + 1]);
    let found = false;
    for (let dx = -1; dx <= 1 && !found; dx++) {
      for (let dy = -1; dy <= 1 && !found; dy++) {
        for (const j of cells.get(key(cx + dx, cy + dy)) ?? []) {
          if (Math.abs(b[j] - a[i]) <= t && Math.abs(b[j + 1] - a[i + 1]) <= t) { found = true; break; }
        }
      }
    }
    if (!found) missing++;
  }
  return missing;
}

/**
 * Whether two spans' normalised geometries are the same drawing: each side's points nearly all lie within
 * SAME_ART_POINT_TOLERANCE of a point of the other (at most SAME_ART_MIN_SLACK, or SAME_ART_OP_SLACK of its points,
 * left over: a stroke added or dropped in a redrawn copy). Two charts of one template with different data share
 * their frame and axes but not their data points.
 */
function sameGeometry(a: Float64Array, b: Float64Array): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const slack = (n: number) => Math.max(SAME_ART_MIN_SLACK, SAME_ART_OP_SLACK * n);
  return unmatchedPoints(a, b) <= slack(a.length / 2) && unmatchedPoints(b, a) <= slack(b.length / 2);
}

export function artifactSpanArt(content: string, span: OversizedArtifactSpan, size?: readonly [number, number] | null): ArtifactSpanArt {
  const body = content.slice(span.contentStart, span.closeOpStart);
  const tokens = tokenize(body);
  const ops = new Map<string, number>();
  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op') continue;
    ops.set(tk.v, (ops.get(tk.v) ?? 0) + 1);
    if (tk.v === 'BI') k = skipInlineImage(body, tokens, k);
  }
  return { paints: span.opCount, ops, size, geometry: spanGeometry(body, tokens), colours: spanPaintColours(body, tokens) };
}

/**
 * Whether two spans hold the same art: the same paint count, the same colours paint by paint (ArtifactSpanArt.colours;
 * a span with an inherited colour never matches), nearly the same operator mix, the same drawing once
 * each is normalised to its own box (sameGeometry: x and y scaled separately, so a mark stretched to fit each
 * heading it circles still matches), and for small art (under SAME_ART_SIZE_FREE_PAINTS paints) the same size too.
 * Two charts of one template with different data can share every count, but not their points; a small icon matches
 * only at its own size.
 */
export function sameArtifactArt(a: ArtifactSpanArt, b: ArtifactSpanArt): boolean {
  if (a.paints !== b.paints) return false;
  // Same colours, paint by paint (a colour the span inherits is unknown: never the same).
  if (!a.colours || !b.colours || a.colours.length !== b.colours.length || a.colours.some((c, i) => c !== b.colours![i])) return false;
  for (const op of new Set([...a.ops.keys(), ...b.ops.keys()])) {
    const x = a.ops.get(op) ?? 0;
    const y = b.ops.get(op) ?? 0;
    if (Math.abs(x - y) > Math.max(SAME_ART_MIN_SLACK, SAME_ART_OP_SLACK * Math.max(x, y))) return false;
  }
  if (!sameGeometry(a.geometry, b.geometry)) return false;
  if (a.paints >= SAME_ART_SIZE_FREE_PAINTS) return true;
  if (!a.size || !b.size) return false;
  return Math.abs(a.size[0] - b.size[0]) <= SAME_ART_SIZE_PT && Math.abs(a.size[1] - b.size[1]) <= SAME_ART_SIZE_PT;
}

/**
 * A span's identity across a re-parse of the same page: a short hash of its whitespace-normalised content. The audit
 * lists the spans it reports by this key (the issue's `element`) so analysis and apply judge only those spans, never
 * the page's other oversized spans the audit found decorative.
 */
export function artifactSpanKey(content: string, span: Pick<OversizedArtifactSpan, 'contentStart' | 'closeOpStart'>): string {
  const normalized = content.slice(span.contentStart, span.closeOpStart).replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized, 'latin1').digest('hex').slice(0, 16);
}

/** The span keys an issue lists (artifactSpanKey), or null when it lists none (an issue saved before keys were listed). */
export function listedArtifactSpanKeys(element: string | undefined | null): Set<string> | null {
  if (!element) return null;
  try {
    const parsed: unknown = JSON.parse(element);
    if (!Array.isArray(parsed) || !parsed.every((k) => typeof k === 'string')) return null;
    return new Set(parsed as string[]);
  } catch {
    return null;
  }
}

/**
 * What an Artifact span holds inside nested marked-content sequences: another /Artifact, or text shows. The fixes
 * that splice a span at its own level (unwrap, Figure retag) decline these shapes rather than report a repair that
 * leaves nested content marked Artifact.
 */
export function nestedSpanContent(content: string, span: Pick<OversizedArtifactSpan, 'contentStart' | 'closeOpStart'>): { artifact: boolean; text: boolean } {
  const body = content.slice(span.contentStart, span.closeOpStart);
  const tokens = tokenize(body);
  const out = { artifact: false, text: false };
  let depth = 0;
  let first: Token | undefined;
  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t === 'c') continue; // a comment isn't an operand
    if (tk.t !== 'op') { first ??= tk; continue; }
    if (tk.v === 'BI') { k = skipInlineImage(body, tokens, k); first = undefined; continue; }
    if (tk.v === 'BDC' || tk.v === 'BMC') { if (first?.v === '/Artifact') out.artifact = true; depth++; }
    else if (tk.v === 'EMC') depth = Math.max(0, depth - 1);
    else if (depth > 0 && TEXT_SHOW_OPS.has(tk.v)) out.text = true;
    first = undefined;
  }
  return out;
}

// Real legitimate decorative spans (page numbers, running heads) confirmed
// on T4.pdf top out around 2 ops; every confirmed real
// swallowing case on that same document (23 of 124 pages, scanned via
// scripts/scan-artifact-swallowing-wide.ts) was 59-317 ops. 15 sits safely
// between the two clusters.
const DEFAULT_SWALLOWED_CONTENT_OP_THRESHOLD = 15;

/**
 * Finds every OUTERMOST `/Artifact BMC … EMC` span -- at any depth, but not
 * inside another /Artifact or inside any marked-content sequence that
 * carries an MCID (tagged content holding an Artifact is a different,
 * already-covered shape, see findTaggedContentInsideArtifact above) --
 * whose own directly-contained text-show/path-paint operator count
 * exceeds a legitimate header/footer/page-number's real size. A span
 * nested in an MCID-less wrapper (an authoring tool's `/PlacedPDF BMC`
 * block, say) is found too: it is just as invisible to the structure
 * tree as a top-level one. `formPaints` (pageFormPaints): a form XObject
 * the span paints counts as its own paints, not as one operator.
 *
 * Distinct from BOTH existing Artifact-related defects in this file:
 * unlike findTaggedContentInsideArtifact (01-004), the content in here
 * carries NO real tag at all, nested or otherwise; unlike
 * findUntaggedPathRuns (01-005), the content isn't bare -- it already has
 * an Artifact wrapper, just one whose own boundary is wrong. Confirmed live
 * on T4.pdf's page 12: a single `/Artifact BMC` opens
 * covering a legitimate page-number + running-head, but never closes where
 * it should -- it continues straight through two full real body paragraphs
 * and a heading, all genuinely never tagged, finally closing 1870+
 * characters later. A real validator (PAC/axesPAC) flags this as untagged
 * content because Artifact-wrapped content is invisible to the structure
 * tree exactly as if it had no tag at all; Ninja's own existing 01-005
 * detection (findUntaggedPathRuns) can't see it either, by design --
 * findUntaggedPathRuns deliberately treats ANY existing BDC/BMC (Artifact
 * included) as "already handled," since a bona fide decorative Artifact is
 * legitimate and correct.
 */
export function findOversizedArtifactSpans(
  content: string,
  opThreshold = DEFAULT_SWALLOWED_CONTENT_OP_THRESHOLD,
  formPaints?: FormPaintsResolver,
  /** The page's /Properties (pagePropertyMcids): resolves a named property list's MCID. Without it, or for a name
   * missing from it, a named list counts as carrying one. */
  propertyMcids?: ReadonlyMap<string, number | null>,
): OversizedArtifactSpan[] {
  const tokens = tokenize(content);
  const spans: OversizedArtifactSpan[] = [];

  // Open marked-content sequences: whether each carries an MCID. `depth` is the stack's size; `spanDepth` the depth
  // the current Artifact opened at (its own content is deeper).
  const open: boolean[] = [];
  let depth = 0;
  let spanDepth = -1;
  let current: { tagNameStart: number; openOpStart: number; contentStart: number; opCount: number; hasPathOps: boolean; hasCurves: boolean } | null = null;
  const operands: Token[] = [];

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;

    if (op === 'BDC' || op === 'BMC') {
      const tagName = operands.length ? operands[0].v : '';
      // A named property list (`/Tag /Name BDC`) carries an MCID when the page's /Properties says so, or when it can't
      // be resolved.
      const named = op === 'BDC' && tagName !== '/Artifact' && operands.length === 2 && operands[1].t === 'name' ? operands[1].v.slice(1) : null;
      const hasMcid = op === 'BDC' && (operands.some((o, i) => o.v === '/MCID' && operands[i + 1]?.t === 'n')
        || (named !== null && (!propertyMcids?.has(named) || typeof propertyMcids.get(named) === 'number')));
      if (!current && tagName === '/Artifact' && !open.some(Boolean)) {
        current = { tagNameStart: operands[0].start, openOpStart: tk.start, contentStart: tk.end, opCount: 0, hasPathOps: false, hasCurves: false };
        spanDepth = depth;
      }
      open.push(hasMcid);
      depth++;
      operands.length = 0;
      continue;
    }
    if (op === 'EMC') {
      open.pop();
      depth = Math.max(0, depth - 1);
      if (current && depth === spanDepth) {
        spanDepth = -1;
        if (current.opCount > opThreshold) {
          spans.push({
            tagNameStart: current.tagNameStart,
            openOpStart: current.openOpStart,
            contentStart: current.contentStart,
            closeOpStart: tk.start,
            closeOpEnd: tk.end,
            opCount: current.opCount,
            hasPathOps: current.hasPathOps,
            hasCurves: current.hasCurves,
          });
        }
        current = null;
      }
      operands.length = 0;
      continue;
    }
    if (op === 'BI') {
      // Inline image: skip the binary payload, same hazard/fix as every
      // other function in this file.
      const idm = /\bID\b/.exec(content.slice(tk.end));
      const from = idm ? tk.end + idm.index + 2 : tk.end;
      const eim = /\sEI\b/.exec(content.slice(from));
      const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
      while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
      operands.length = 0;
      continue;
    }

    // Everything inside the span counts, nested sequences included, except content inside a nested MCID sequence:
    // that is tagged content (findTaggedContentInsideArtifact's), not the Artifact's own.
    if (current && depth > spanDepth && !open.slice(spanDepth + 1).some(Boolean)) {
      if (TEXT_SHOW_OPS.has(op) || PATH_PAINT_OPS.has(op)) {
        current.opCount++;
        if (PATH_PAINT_OPS.has(op)) current.hasPathOps = true;
      } else if (CURVE_OPS.has(op)) {
        current.hasCurves = true;
      } else if (op === 'Do' && formPaints) {
        const name = operands.length ? operands[operands.length - 1].v.replace(/^\//, '') : '';
        const form = name ? formPaints(name) : null;
        if (form) {
          current.opCount += form.paints;
          if (form.paths) current.hasPathOps = true;
          if (form.curves) current.hasCurves = true;
        }
      }
    }
    operands.length = 0;
  }

  return spans;
}

export interface ArtifactTextRun {
  /** Decoded (PDF-string-escape-resolved) visible text shown by this text-show call. Whitespace-only calls are omitted. */
  text: string;
  /** Byte offset of this text-show operator's own first operand -- the correct splice anchor if this run is chosen as the real-content boundary. */
  start: number;
  /** Device-space baseline Y at the moment this text was shown (PDF Y-up convention: larger is higher on the page). */
  y: number;
}

function decodePdfStringLiteral(raw: string): string {
  const inner = raw.slice(1, -1); // strip the surrounding ( )
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c !== '\\') { out += c; continue; }
    const next = inner[i + 1];
    if (next === 'n') { out += '\n'; i++; }
    else if (next === 'r') { out += '\r'; i++; }
    else if (next === 't') { out += '\t'; i++; }
    else if (next === 'b') { out += '\b'; i++; }
    else if (next === 'f') { out += '\f'; i++; }
    else if (next === '(' || next === ')' || next === '\\') { out += next; i++; }
    else if (next === '\n' || next === '\r') { i++; } // escaped line break -- not part of the string
    else if (next >= '0' && next <= '7') {
      let oct = next;
      let consumed = 1;
      while (consumed < 3 && inner[i + 1 + consumed] >= '0' && inner[i + 1 + consumed] <= '7') {
        oct += inner[i + 1 + consumed];
        consumed++;
      }
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
      i += consumed;
    } else { out += next; i++; }
  }
  return out;
}

/**
 * Extracts every text-show call (`Tj`/`TJ`/`'`/`"`) whose operator offset
 * falls within `[rangeStart, rangeEnd)`, each with its decoded visible text
 * and the device-space Y it was shown at. Tracks CTM/text-matrix state
 * (`q`/`Q`/`cm`/`BT`/`Td`/`TD`/`Tm`/`T*`) across the WHOLE content stream
 * (not just the range) so a transform established before the range starts
 * is still correctly accounted for -- same state-tracking convention as
 * zone-extractor/seam-c/content-stream.ts's own tagContentStream, scoped
 * here to just the Y position of EVERY text-show call rather than only the
 * first one per BT block.
 */
export function extractArtifactTextRuns(content: string, rangeStart: number, rangeEnd: number): ArtifactTextRun[] {
  const tokens = tokenize(content);
  const runs: ArtifactTextRun[] = [];

  type Ctm = { a: number; d: number; e: number; f: number };
  let ctm: Ctm = { a: 1, d: 1, e: 0, f: 0 };
  const ctmStack: Ctm[] = [];
  // Only the Y (baseline) component matters for this function's own
  // boundary-candidate purpose -- unlike Seam-C's own tagContentStream,
  // which also tracks X for column/zone assignment.
  let tmF = 0;
  let tld = 0;
  const deviceY = (tF: number): number => ctm.d * tF + ctm.f;
  const num = (t: Token | undefined): number => (t && t.t === 'n' ? parseFloat(t.v) : 0);
  const operands: Token[] = [];

  const recordTextShow = (tk: Token): void => {
    if (tk.start < rangeStart || tk.start >= rangeEnd) return;
    const strOperands = operands.filter((o) => o.t === 's');
    if (strOperands.length === 0) return;
    const text = strOperands.map((o) => decodePdfStringLiteral(o.v)).join('');
    if (text.trim().length === 0) return;
    runs.push({ text, start: operands[0].start, y: deviceY(tmF) });
  };

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;

    switch (op) {
      case 'q': ctmStack.push({ ...ctm }); break;
      case 'Q': { const p = ctmStack.pop(); if (p) ctm = p; break; }
      case 'cm': {
        const a = num(operands[operands.length - 6]);
        const d = num(operands[operands.length - 3]);
        const e = num(operands[operands.length - 2]);
        const f = num(operands[operands.length - 1]);
        ctm = { a: ctm.a * a, d: ctm.d * d, e: ctm.a * e + ctm.e, f: ctm.d * f + ctm.f };
        break;
      }
      case 'BT': tmF = 0; break;
      case 'TL': tld = num(operands[operands.length - 1]); break;
      case 'Td': case 'TD': {
        const ty = num(operands[operands.length - 1]);
        if (op === 'TD') tld = -ty;
        tmF += ty;
        break;
      }
      case 'Tm':
        tmF = num(operands[operands.length - 1]);
        break;
      case 'T*': tmF -= tld; break;
      case "'": case '"':
        tmF -= tld;
        // falls through -- these also show text, same as Tj/TJ
      case 'Tj': case 'TJ':
        recordTextShow(tk);
        break;
      case 'BI': {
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

  return runs;
}

/**
 * Candidate split point between an Artifact span's legitimate decorative
 * opening (page number, running head) and the real content it wrongly
 * swallows: the single largest consecutive baseline-Y drop (PDF Y-up --
 * moving down the page) among the span's own text runs. Confirmed shape on
 * T4.pdf page 12: one large drop from the running
 * head's own baseline to the first real paragraph's baseline, with every
 * OTHER drop (line-to-line within a paragraph) consistently much smaller.
 * Only a starting hint for the AI-assisted confirmation step -- never
 * trusted on its own, see analyzeArtifactSwallowsContent in
 * ai-analysis.service.ts.
 */
export function computeHeuristicBoundaryIndex(runs: ArtifactTextRun[]): number {
  if (runs.length < 2) return 0;
  let maxDrop = -Infinity;
  let maxDropIndex = 0;
  for (let i = 1; i < runs.length; i++) {
    const drop = runs[i - 1].y - runs[i].y;
    if (drop > maxDrop) { maxDrop = drop; maxDropIndex = i; }
  }
  return maxDropIndex;
}

/**
 * Splits an oversized Artifact span at `realContentStart`: closes the
 * Artifact there and immediately opens a fresh `/Span <</MCID n>>` tag for
 * whatever follows. Deliberately a SINGLE insertion, not a close+reopen
 * pair the way splitArtifactAroundTaggedContent needs -- the span's own
 * PRE-EXISTING closing EMC (never touched) now correctly closes the new
 * Span instead of the Artifact, since the Artifact was already closed by
 * this one insertion. v1 scope: treats everything from realContentStart
 * through the span's own original close as real content -- does not
 * detect or preserve a second trailing decorative footer within the same
 * span (not seen in any real case so far; see this function's own
 * call site for the real-document verification this was checked against).
 * Leading space on the insertion, same established reason as
 * splitArtifactAroundTaggedContent above: realContentStart can land
 * immediately after a bare keyword operator, and plain letters aren't
 * self-delimiting.
 */
export function applyArtifactUnwrap(content: string, realContentStart: number, mcid: number): string {
  const insertion = ` EMC /Span <</MCID ${mcid}>> BDC `;
  return content.slice(0, realContentStart) + insertion + content.slice(realContentStart);
}

export interface ArtifactTextSegment {
  /** Offset where this segment's own fresh /Span should open (closing whatever's currently open there -- the enclosing Artifact, or a re-opened one from an earlier segment in the same span). */
  start: number;
  /** Offset right after this segment's last real text-show operator. */
  end: number;
}

/**
 * Within a single "complex" oversized Artifact span (one with hasPathOps
 * true -- see findOversizedArtifactSpans), finds every maximal run of real
 * text-show operators uninterrupted by any path-paint op. Each returned
 * segment is exactly the real content that needs its own structure tag;
 * everything NOT covered by a segment (the decorative drawing in between)
 * is left exactly as-is, still Artifact-wrapped -- this function never has
 * to judge whether that graphics content is itself decorative or a real
 * chart/diagram, which is the one thing a geometry-only check can't safely
 * do (see ai-analysis.service.ts's own ARTIFACT_SWALLOWS_CONTENT_COMPLEX_CODES
 * doc comment). Confirmed live on T4.pdf's two-column
 * glossary-table pages: draw a grid-line separator, print one term +
 * definition pair, draw the next separator, repeat -- each term/definition
 * pair comes back as its own segment, 1 to a few dozen per page.
 *
 * `pagination` (artifact-pagination.ts's paginationShowStarts: the start
 * offsets of the page's page-number and running-head shows) is never real
 * text: such a show is left inside the Artifact and ends the segment before
 * it, as a path-paint op does.
 */
export function findRealTextSegmentsInSpan(content: string, span: OversizedArtifactSpan, pagination?: ReadonlySet<number>): ArtifactTextSegment[] {
  const segments: ArtifactTextSegment[] = [];
  const tokens = tokenize(content.slice(span.contentStart, span.closeOpStart));
  const operands: Token[] = [];
  let depth = 0;
  let currentStart: number | null = null;
  let currentEnd = 0;

  const flush = (): void => {
    if (currentStart !== null) {
      segments.push({ start: span.contentStart + currentStart, end: span.contentStart + currentEnd });
      currentStart = null;
    }
  };

  for (const tk of tokens) {
    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;
    if (op === 'BDC' || op === 'BMC') { depth++; operands.length = 0; continue; }
    if (op === 'EMC') { depth = Math.max(0, depth - 1); operands.length = 0; continue; }
    if (depth === 0 && TEXT_SHOW_OPS.has(op)) {
      const strOperands = operands.filter((o) => o.t === 's');
      const text = strOperands.map((o) => decodePdfStringLiteral(o.v)).join('');
      const showStart = operands.length ? operands[0].start : tk.start;
      if (text.trim().length > 0 && pagination?.has(span.contentStart + showStart)) {
        flush();
      } else if (text.trim().length > 0) {
        if (currentStart === null) currentStart = showStart;
        currentEnd = tk.end;
      }
      operands.length = 0;
      continue;
    }
    if (depth === 0 && PATH_PAINT_OPS.has(op)) flush();
    operands.length = 0;
  }
  flush();
  return segments;
}

/**
 * An Artifact span whose only real text is pagination (a page number or
 * running head, see findRealTextSegmentsInSpan's `pagination`): legitimate
 * page furniture, however many operators it holds. Never flagged as
 * swallowing content, and never freed.
 */
export function isPaginationOnlySpan(content: string, span: OversizedArtifactSpan, pagination: ReadonlySet<number>): boolean {
  if (pagination.size === 0) return false;
  return findRealTextSegmentsInSpan(content, span).length > 0 && findRealTextSegmentsInSpan(content, span, pagination).length === 0;
}

/**
 * Builds the content-stream edits (and the fresh MCIDs assigned to each
 * one) that free every segment findRealTextSegmentsInSpan found inside a
 * single span -- closes the Artifact right before each segment, opens a
 * fresh `/Span <</MCID n>>` there, closes that Span right after the
 * segment's own last text-show op, and re-opens `/Artifact BMC` immediately
 * after IF there's more content before the next segment (or the span's own
 * original close) -- skipped when there isn't, so the span's pre-existing
 * closing EMC keeps closing the new Span directly, same convention as
 * applyArtifactUnwrap's own single-cut case (of which this is the general
 * N-segment form). Pure/offset-only -- apply with the caller's own
 * right-to-left splice pass, same as every other multi-edit content-stream
 * rewrite in this codebase.
 */
export function buildArtifactSplitEdits(
  segments: ArtifactTextSegment[],
  spanCloseOpStart: number,
  mcidStart: number
): { edits: Array<{ offset: number; text: string }>; mcids: number[] } {
  const edits: Array<{ offset: number; text: string }> = [];
  const mcids: number[] = [];
  segments.forEach((seg, i) => {
    const mcid = mcidStart + i;
    mcids.push(mcid);
    edits.push({ offset: seg.start, text: ` EMC /Span <</MCID ${mcid}>> BDC ` });
    const nextBoundary = i + 1 < segments.length ? segments[i + 1].start : spanCloseOpStart;
    if (seg.end < nextBoundary) {
      edits.push({ offset: seg.end, text: ` EMC /Artifact BMC ` });
    }
  });
  return { edits, mcids };
}

export interface PlacedPdfSpan {
  /** Offset of the '/PlacedPDF' tag-name token itself -- the start of the whole "/PlacedPDF <properties> BDC" sequence to be replaced. */
  tagStart: number;
  /** Offset right after the matching BDC/BMC operator -- where the span's own content begins. */
  contentStart: number;
  /** Offset of the matching EMC operator that closes this span. */
  closeOpStart: number;
  /** Offset right after that matching EMC. */
  closeOpEnd: number;
}

/**
 * Finds every TOP-LEVEL `/PlacedPDF <properties> BDC … EMC` span -- Adobe
 * InDesign's own non-standard marked-content tag for vector art "placed"
 * into the layout from an external file (Illustrator logos, hand-drawn
 * elements, diagrams). Confirmed live on T4.pdf: 56 of
 * 124 pages, 77 top-level spans, and in EVERY instance the tag's own
 * `/MC0`-style properties reference resolves to `<< /Metadata ... >>` --
 * InDesign's own provenance metadata for the placed object, never an
 * `/MCID`. With no MCID, this content has no possible connection to any
 * structure element via /ParentTree -- it LOOKS tagged (a real BDC/EMC
 * wrapper exists) to any check that only verifies "is there an existing
 * tag" (which is why findUntaggedPathRuns's own "any existing BDC/BMC
 * counts as already handled" design, correct for every OTHER shape this
 * file handles, silently skips it), but it is exactly as inaccessible as
 * if it had no tag at all -- PAC correctly reports every path/text object
 * inside it as "not tagged".
 *
 * Only tracks TOP-level occurrences (depth 0) -- a /PlacedPDF nested
 * inside another /PlacedPDF (seen live: some placed artwork embeds
 * another placed object one level down) or inside a real tag is left
 * alone; retagging the outer span already carries its descendants along
 * as part of the new Figure's own marked-content range, nested tags and
 * all, exactly as a real illustration's own decorative sub-regions should
 * look.
 */
export function findPlacedPdfSpans(content: string): PlacedPdfSpan[] {
  const tokens = tokenize(content);
  const spans: PlacedPdfSpan[] = [];

  let depth = 0;
  let current: { tagStart: number; contentStart: number; sawAnyOp: boolean } | null = null;
  const operands: Token[] = [];

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;
    // The EMC that closes `current` itself is its own terminator, not
    // content inside it -- only mark sawAnyOp for anything else (including
    // a NESTED tag's own EMC, which does leave depth > 0 afterward).
    if (current && !(op === 'EMC' && depth === 1)) current.sawAnyOp = true;

    if (op === 'BDC' || op === 'BMC') {
      const tagName = operands.length ? operands[0].v : '';
      if (depth === 0 && tagName === '/PlacedPDF') {
        current = { tagStart: operands[0].start, contentStart: tk.end, sawAnyOp: false };
      }
      depth++;
      operands.length = 0;
      continue;
    }
    if (op === 'EMC') {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && current) {
        if (current.sawAnyOp) {
          spans.push({
            tagStart: current.tagStart,
            contentStart: current.contentStart,
            closeOpStart: tk.start,
            closeOpEnd: tk.end,
          });
        }
        current = null;
      }
      operands.length = 0;
      continue;
    }
    if (op === 'BI') {
      // Inline image: skip the binary payload, same hazard/fix as every
      // other function in this file.
      const idm = /\bID\b/.exec(content.slice(tk.end));
      const from = idm ? tk.end + idm.index + 2 : tk.end;
      const eim = /\sEI\b/.exec(content.slice(from));
      const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
      while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
      operands.length = 0;
      continue;
    }
    operands.length = 0;
  }

  return spans;
}

/**
 * Builds the single content-stream edit that retags one PlacedPdfSpan: a
 * plain replace of the whole "/PlacedPDF <properties> BDC" opening (the
 * old provenance-only properties reference is simply dropped -- it carries
 * no accessibility information) with "/Figure <</MCID n>> BDC". The span's
 * own pre-existing closing EMC is never touched -- it already correctly
 * closes whatever opens at tagStart, Figure included.
 */
export function buildPlacedPdfRetagEdit(span: PlacedPdfSpan, mcid: number): { offset: number; deleteThrough: number; text: string } {
  return {
    offset: span.tagStart,
    deleteThrough: span.contentStart,
    text: `/Figure <</MCID ${mcid}>> BDC `,
  };
}

/**
 * The edit that marks one /PlacedPDF block as an Artifact instead of a Figure:
 * the whole "/PlacedPDF <properties> BDC" opening becomes "/Artifact BMC"
 * (the block's own EMC still closes it). For a block the path-only classifier
 * calls decorative (path-only-figure-classifier.ts).
 */
export function buildPlacedPdfArtifactEdit(span: PlacedPdfSpan): { offset: number; deleteThrough: number; text: string } {
  return { offset: span.tagStart, deleteThrough: span.contentStart, text: '/Artifact BMC ' };
}

/**
 * Builds the single content-stream edit that retags one complex oversized
 * /Artifact span (findOversizedArtifactSpans, hasPathOps true, no real text
 * -- see ai-analysis.service.ts's ARTIFACT_SWALLOWS_CONTENT_COMPLEX_CODES
 * Tier 2 routing) as a real /Figure: a plain replace of the whole
 * "/Artifact [<<props>>] BDC|BMC" opening (from the tag name itself through
 * the end of the opening operator -- tagNameStart..contentStart, same
 * "replace the whole opening, never touch the pre-existing closing EMC"
 * shape as buildPlacedPdfRetagEdit) with "/Figure <</MCID n>> BDC ". Mirrors
 * buildPlacedPdfRetagEdit exactly -- both leave /Alt unset, handing the new
 * Figure to the existing alt-text pipeline's next pass rather than guessing
 * at a description themselves (see retagPlacedPdfAsFigure's own doc comment
 * for why that hand-off is deliberate, not a shortcut).
 */
export function buildComplexArtifactFigureRetagEdit(span: Pick<OversizedArtifactSpan, 'tagNameStart' | 'contentStart'>, mcid: number): { offset: number; deleteThrough: number; text: string } {
  return {
    offset: span.tagNameStart,
    deleteThrough: span.contentStart,
    text: `/Figure <</MCID ${mcid}>> BDC `,
  };
}

function decodeHexStringLiteral(raw: string): string {
  const hex = raw.slice(1, -1).replace(/\s+/g, '');
  const padded = hex.length % 2 === 0 ? hex : hex + '0';
  let out = '';
  for (let i = 0; i < padded.length; i += 2) {
    out += String.fromCharCode(parseInt(padded.slice(i, i + 2), 16));
  }
  return out;
}

export interface ArtifactActualTextSibling {
  /** Byte offset where this candidate's own tag-name operand starts -- the start of the region a fix would replace. */
  tagStart: number;
  /** Byte offset right after the opening BDC/BMC keyword -- where this span's own content (the single text-show call) begins. */
  contentStart: number;
  /** Byte offset of the matching EMC operator that closes this span. */
  closeOpStart: number;
  /** Byte offset right after that matching EMC. */
  closeOpEnd: number;
  /** Raw decoded bytes (each char code 0-255, PDF-string-escape-resolved) of the single text-show call this span wraps -- usually one byte (one letter), occasionally more (e.g. a two-letter swash ligature). */
  rawBytes: string;
  /** The font resource name active (via the most recent Tf before this point in the SAME text object) needed to resolve rawBytes to real text, or null if no Tf was ever seen. */
  fontResourceName: string | null;
}

/**
 * Finds every `/Artifact` span (bare `BMC`, or `BDC` with a property dict
 * like `<</O /Layout>>`), nested directly inside a `BT…ET` text object at
 * depth 0 relative to that text object, that wraps EXACTLY ONE text-show
 * operator (`Tj`/`TJ`/`'`/`"`) -- AND sits in the SAME `BT…ET` block as at
 * least one `/Span <</ActualText …>>`-tagged sibling.
 *
 * Real defect confirmed on T1
 * (1183 occurrences, 156 pages, matching PAC's own reported 1133 "Text
 * object not tagged" errors closely): Adobe InDesign's export splits a
 * running-header word letter-by-letter, giving SOME letters
 * `/Span <</ActualText "x">>` (correctly accessible) and OTHERS --
 * whichever decorative/swash glyph substitution InDesign's own export
 * couldn't resolve back to Unicode at export time -- `/Artifact` instead,
 * silently dropping real, meaningful heading text from the accessible
 * structure tree. Confirmed (separately, against the real document) that
 * the font's own `/ToUnicode` CMap already correctly resolves every
 * Artifact-wrapped letter's real character -- the data this fix needs was
 * never actually lost, just misclassified.
 *
 * The ActualText-sibling-in-the-same-text-object requirement is the
 * discriminating signal that separates this real defect from a
 * genuinely decorative, standalone `/Artifact` (a page-folio number, a
 * rule) that should stay exactly as it is -- PAC's own 1133 is close to
 * but not equal to the raw 1183-/Artifact-wrapped-single-Tj count found
 * without this filter; the gap is plausibly exactly the legitimate
 * standalone cases this adjacency requirement correctly excludes.
 *
 * CORRECTION, confirmed live after this fix shipped (PR #780) and was
 * deployed: retagging these letters as `/Span <</ActualText>>` did NOT
 * actually close the PAC-reported gap -- a fresh PAC run on the
 * remediated output showed the "Text object not tagged" count roughly
 * DOUBLE (1133 -> 2124), and the flagged region was "ESCRIPTI" -- a
 * sibling this fix never touched, tagged this exact same way since
 * before this session started. Root cause: `/Span <</ActualText>>`
 * with no real `/MCID` is JUST AS invisible to PAC's own definition of
 * "tagged" as `/Artifact` is -- PDF/UA conformance checking requires
 * genuine struct-tree reachability (a real MCID, reachable via
 * /ParentTree, owned by a real struct element), which ActualText alone
 * does not provide. This function's own "ActualText sibling" signal was
 * never wrong as a defect-adjacency heuristic, but the ORIGINAL premise
 * that the sibling's OWN tagging was itself correct was never actually
 * verified -- it wasn't. See findActualTextRunsMissingMcid below for the
 * real fix: it gives genuine MCID + struct-tree linkage to BOTH the
 * letters this function finds AND the already-ActualText-tagged siblings
 * this function's own doc comment assumed (incorrectly) were fine.
 */
export interface TopLevelMarkedContentSpan {
  tagStart: number;
  contentStart: number;
  closeOpStart: number;
  closeOpEnd: number;
  tagName: string;
  hasActualText: boolean;
  hasMcid: boolean;
  textShowCount: number;
  rawBytes: string;
  /** The font active as of this span's own LAST text-show op, not merely
   * whatever was active when its BDC/BMC opened -- a span can legally set
   * its own font (via Tf) after opening but before showing text, so an
   * open-time-only snapshot would wrongly stay null whenever the page's
   * very first Tf happens to fall inside its very first span. */
  fontResourceName: string | null;
  /** True if an ET occurred while this span was open -- see findArtifactWrappedActualTextSiblings's own doc comment for why this is the real discriminator between a genuinely self-contained decorative span (a page number, closing its OWN BT/ET pair within its own tag) and a defective word-splitting letter (sharing one long-lived BT across several sibling spans, none of which ever see their own ET). */
  sawOwnET: boolean;
  /** Byte offset right after this span's own properties dict `<<` (null if it has no dict at all, e.g. a bare /Artifact BMC) -- where findActualTextRunsMissingMcid inserts a fresh "/MCID n " key without disturbing the rest of the dict. */
  dictOpenEnd: number | null;
}

/**
 * Shared scan underlying both findArtifactWrappedActualTextSiblings and
 * findActualTextRunsMissingMcid: every TOP-LEVEL marked-content span
 * (depth 0), in document order, with enough per-span detail for either
 * caller's own grouping/filtering to run against. See
 * findArtifactWrappedActualTextSiblings's own doc comment for why BT/ET
 * is tracked only for sawOwnET, never as a nesting-depth reset point.
 */
export function collectTopLevelMarkedContentSpans(content: string): TopLevelMarkedContentSpan[] {
  const tokens = tokenize(content);
  const spans: TopLevelMarkedContentSpan[] = [];

  // Marked-content nesting is tracked independently of BT/ET on purpose --
  // confirmed on the real document that a single BT can stay open across
  // SEVERAL sibling top-level spans with no ET in between (the first
  // letter's own /Artifact BDC even opens BEFORE its word's one BT; every
  // following letter's span opens and closes entirely after it, still
  // inside that same still-open BT). Treating BT as a reset point (an
  // earlier version of this function did) silently lost that first-letter
  // span the instant BT fired. BT/ET affect only text-positioning state
  // (irrelevant here, since a byte's font is all this needs, via Tf), not
  // marked-content depth.
  let currentFont: string | null = null;
  let depth = 0;
  let current: TopLevelMarkedContentSpan | null = null;
  const operands: Token[] = [];

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;

    if (op === 'Tf') {
      if (operands.length >= 1 && operands[0].t === 'name') currentFont = operands[0].v;
      operands.length = 0;
      continue;
    }
    if (op === 'BDC' || op === 'BMC') {
      const tagName = operands.length ? operands[0].v : '';
      if (depth === 0) {
        const dictOpenToken = operands.find((o) => o.t === '<<');
        current = {
          tagStart: operands.length ? operands[0].start : tk.start,
          contentStart: tk.end,
          closeOpStart: -1,
          closeOpEnd: -1,
          tagName,
          hasActualText: operands.some((o) => o.t === 'name' && o.v === '/ActualText'),
          hasMcid: operands.some((o) => o.t === 'name' && o.v === '/MCID'),
          textShowCount: 0,
          rawBytes: '',
          fontResourceName: currentFont,
          sawOwnET: false,
          dictOpenEnd: dictOpenToken ? dictOpenToken.end : null,
        };
      }
      depth++;
      operands.length = 0;
      continue;
    }
    if (op === 'ET') {
      if (current) current.sawOwnET = true;
      operands.length = 0;
      continue;
    }
    if (op === 'EMC') {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && current) {
        current.closeOpStart = tk.start;
        current.closeOpEnd = tk.end;
        spans.push(current);
        current = null;
      }
      operands.length = 0;
      continue;
    }
    if (op === 'BI') {
      const idm = /\bID\b/.exec(content.slice(tk.end));
      const from = idm ? tk.end + idm.index + 2 : tk.end;
      const eim = /\sEI\b/.exec(content.slice(from));
      const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
      while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
      operands.length = 0;
      continue;
    }

    if (depth === 1 && current && TEXT_SHOW_OPS.has(op)) {
      current.textShowCount++;
      const strOperands = operands.filter((o) => o.t === 's' || o.t === 'h');
      current.rawBytes += strOperands.map((o) => (o.t === 's' ? decodePdfStringLiteral(o.v) : decodeHexStringLiteral(o.v))).join('');
      // Re-sync to whatever font is ACTIVE NOW, not just whatever was active
      // when this span's own BDC/BMC opened -- real, confirmed incident
      // (X6.pdf, 84 pages, 2026-11-10): a
      // completely ordinary, spec-legal "open tag -> set font -> show text"
      // sequence (`/Artifact BMC` then `/TT0 1 Tf` then `TJ`) left
      // fontResourceName permanently null whenever the page's FIRST Tf
      // happens to fall inside the very first span, since the open-time
      // snapshot at line ~1051 above necessarily ran before that Tf did.
      current.fontResourceName = currentFont;
    }
    operands.length = 0;
  }

  return spans;
}

export function findArtifactWrappedActualTextSiblings(content: string): ArtifactActualTextSibling[] {
  const spans = collectTopLevelMarkedContentSpans(content);

  // Adjacency check: a maximal RUN of consecutive candidate /Artifact
  // spans qualifies as a whole when the span immediately BEFORE or AFTER
  // the whole run is /ActualText-tagged -- not just each span's own
  // immediate neighbor, which would silently miss the middle letter(s) of
  // a run of 3+ consecutive Artifact-wrapped letters (two is already
  // confirmed real -- INTRODUCTION's own "I" is immediately followed by
  // "NTR", not another Artifact, but a longer decorative run elsewhere in
  // the document is not something to assume away).
  const isCandidateSpan = (s: TopLevelMarkedContentSpan | undefined): boolean =>
    !!s && s.tagName === '/Artifact' && s.textShowCount === 1 && !s.sawOwnET;

  const result: ArtifactActualTextSibling[] = [];
  let i = 0;
  while (i < spans.length) {
    if (!isCandidateSpan(spans[i])) { i++; continue; }
    let j = i;
    while (isCandidateSpan(spans[j + 1])) j++;
    const before = spans[i - 1];
    const after = spans[j + 1];
    if (before?.hasActualText || after?.hasActualText) {
      for (let r = i; r <= j; r++) {
        const s = spans[r];
        result.push({
          tagStart: s.tagStart,
          contentStart: s.contentStart,
          closeOpStart: s.closeOpStart,
          closeOpEnd: s.closeOpEnd,
          rawBytes: s.rawBytes,
          fontResourceName: s.fontResourceName,
        });
      }
    }
    i = j + 1;
  }
  return result;
}

export interface ActualTextRunMissingMcid {
  /** Byte offset of the run's first fragment's own tag-name operand -- the real-content-stream-order anchor for finding the nearest tagged neighbor BEFORE this run. */
  runStart: number;
  /** Byte offset right after the run's last fragment's own closing EMC -- the anchor for finding the nearest tagged neighbor AFTER this run. */
  runEnd: number;
  /** One entry per fragment, in document order: the byte offset right after that fragment's own properties dict "<<" -- insert "/MCID n " there (each fragment gets its own fresh MCID) without disturbing its existing /ActualText entry or anything else in the dict. */
  mcidInsertPoints: number[];
}

/**
 * Finds every maximal run of 2+ consecutive `/Span <</ActualText ...>>`
 * top-level spans that have NO real `/MCID` of their own -- real content
 * sitting in the content stream with no struct-tree reachability at all.
 *
 * Confirmed live on T1 AFTER
 * findArtifactWrappedActualTextSiblings's own fix (PR #780) shipped: a
 * fresh PAC run on the remediated output still reported this exact same
 * running-header text as "Text object not tagged" -- see that function's
 * own CORRECTION doc comment for the full story. `/Span <</ActualText>>`
 * with no `/MCID` is just as invisible to PDF/UA conformance checking as
 * `/Artifact` is; only a real MCID, reachable via `/ParentTree`, owned by
 * a real struct element, counts as "tagged". This function (and
 * fixActualTextMissingMcid, which uses it) is the actual fix -- it
 * covers BOTH the letters findArtifactWrappedActualTextSiblings already
 * retagged AND the siblings that were `/Span <</ActualText>>` from
 * before this session ever started, since both now look identical: real
 * ActualText content, no MCID.
 *
 * Same sawOwnET/textShowCount===1 discriminators as
 * findArtifactWrappedActualTextSiblings, for the same reason: a
 * genuinely self-contained ActualText usage elsewhere, if one exists,
 * would close its own complete BT/ET pair; every confirmed real instance
 * of this defect never does, since the whole word shares one long-lived
 * BT with its siblings. Requires a run length of 2+ -- every confirmed
 * real instance in this document is a multi-fragment word; a single
 * isolated ActualText-no-MCID span is left alone rather than assumed to
 * be the same defect.
 */
export function findActualTextRunsMissingMcid(content: string): ActualTextRunMissingMcid[] {
  const spans = collectTopLevelMarkedContentSpans(content);

  const isCandidateSpan = (s: TopLevelMarkedContentSpan | undefined): boolean =>
    !!s && s.tagName === '/Span' && s.hasActualText && !s.hasMcid && !s.sawOwnET && s.textShowCount === 1 && s.dictOpenEnd !== null;

  const result: ActualTextRunMissingMcid[] = [];
  let i = 0;
  while (i < spans.length) {
    if (!isCandidateSpan(spans[i])) { i++; continue; }
    let j = i;
    while (isCandidateSpan(spans[j + 1])) j++;
    if (j > i) {
      const mcidInsertPoints: number[] = [];
      for (let r = i; r <= j; r++) mcidInsertPoints.push(spans[r].dictOpenEnd as number);
      result.push({ runStart: spans[i].tagStart, runEnd: spans[j].closeOpEnd, mcidInsertPoints });
    }
    i = j + 1;
  }
  return result;
}
