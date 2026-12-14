/**
 * TOC Entry Extractor
 *
 * Pure, testable core for TOC-LINK-MISSING (S4 Carlisle manual QC, Round 2,
 * item #4 -- "the required two-way navigation links between the TOC and
 * the corresponding content sections were missing").
 *
 * Confirmed real via direct inspection of T1.pdf's
 * own InDesign-exported content stream (pages 7 "Contents" and 9 "List of
 * Figures and Tables"): a Table of Contents row is NOT one shared /P
 * paragraph -- it's several flat, sibling /P-role-mapped structure
 * elements, each with its own bare MCID, emitted back-to-back in the
 * content stream in reading order:
 *
 *   1. the entry's own title text (one or more spans, if the title wraps
 *      across a physical line, e.g. "Chapter 3 Why Are Marketers Losing
 *      Their Jobs to AI" / "and How to Avoid It? .....25")
 *   2. a dot-leader span (a long run of literal "." characters, often with
 *      a kerned single-period `/Span<</ActualText<FEFF002E>>>` trick for
 *      just the first dot -- both are purely decorative)
 *   3. the entry's own trailing page-label text (e.g. "25", "ix") -- this
 *      span is ALREADY completely isolated: nothing else shares its MCID.
 *      This is the span pdf-structure-writer.service.ts's fixTocEntryLink
 *      turns into a real /Link, without needing any content-stream
 *      splitting (unlike pdf-link-completeness-writer.ts's own
 *      findUrlOperatorRun/findUrlSubstringRun, which exist specifically
 *      because a URL usually does NOT get this kind of isolation).
 *
 * This module only reads; it never writes, and has no pdf-lib dependency
 * (content-stream string in, structured data out) -- matching this
 * codebase's established preference for pure/testable content-stream cores
 * (pdf-link-completeness-writer.ts, mcid-bounding-box.ts).
 */

import { tokenize } from '../zone-extractor/seam-c/content-stream';
import { decodePdfStringLiteralBytes } from './pdf-link-completeness-writer';

type Token = ReturnType<typeof tokenize>[number];

const TEXT_SHOW_OPS = new Set(['Tj', 'TJ', "'", '"']);

/** Simple Latin-1 byte decode (no ligature/font-encoding resolution -- see
 *  decodePdfStringLiteralBytes's own callers elsewhere for that harder
 *  problem). Good enough here: a TOC entry's own trailing LABEL text --
 *  the only text this module's correctness actually depends on -- is
 *  always plain ASCII digits or lowercase roman-numeral letters in every
 *  real sample seen, never a ligature. A rare mis-decoded byte in the
 *  TITLE text (display-only, used in the issue message, never in
 *  resolution logic) is an accepted cosmetic residual, not a correctness
 *  risk. */
function decodeLiteral(raw: string): string {
  return decodePdfStringLiteralBytes(raw).map((b) => String.fromCharCode(b.byte)).join('');
}

/**
 * A bare roman numeral or a bare 1-4 digit arabic number -- the shape a
 * TOC entry's own trailing page-label always takes. Deliberately loose
 * (e.g. "mix" also matches, read as roman numeral 1009) -- tightening this
 * further would need real roman-numeral-grammar validation for no real
 * benefit: extractTocRowCandidates's own caller (PdfTocValidator) always
 * additionally requires the matched text to resolve to EXACTLY ONE real
 * page via this document's own /PageLabels before ever trusting it as a
 * link target (same "optimistic classification, real gate at resolution"
 * split already established for CROSS-REFERENCE-MISSING-LINK's own
 * crossReferenceData) -- a stray word that happens to parse as a roman
 * numeral essentially never also collides with a real page's own printed
 * label.
 */
const LABEL_RE = /^(?:[ivxlcdm]{1,8}|\d{1,4})$/i;

/** A span whose own text is entirely dot-leader filler (periods, middle
 *  dots, bullets, ellipsis, or whitespace) -- never a real title or label. */
const DOT_LEADER_ONLY_RE = /^[.\s·•…]*$/;

/**
 * A trailing run of dot leaders and then a page label, inside one run --
 * used both by extractTocRowCandidates below (a single marked-content span
 * can bundle an entry's title, its dot leaders, AND its trailing page
 * number together with no internal MCID break at all; confirmed real: a
 * document's own front-matter Contents rows routinely do this while its
 * later, numbered rows split the label into its own separate span -- see
 * extractTocRowCandidates' own "embedded label" branch for why a span that
 * fails LABEL_RE's bare-label-only test still needs this check before
 * being swept into titleText) and by extractTocRowsFromLayout/
 * titleBeforeLabel further below (the same shape, read from layout runs
 * instead of marked-content spans).
 */
const LEADER_THEN_LABEL_RE = /^(.*?)\s*[.·•…]{2,}\s*((?:[ivxlcdm]{1,8}|\d{1,4}))$/i;

/**
 * The trailing page-label in an already-assembled line of text, if any --
 * either the whole line is a bare label, or 2+ dot leaders precede it.
 * Pattern-based only (LABEL_RE / LEADER_THEN_LABEL_RE), with no notion of
 * MCIDs or row ownership -- for a caller that has grouped text into lines
 * some other way (e.g. by Y-position alone) and needs the same label
 * recognition extractTocRowCandidates uses, without its row-grouping.
 */
export function trailingLabelInText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || DOT_LEADER_ONLY_RE.test(trimmed)) return null;
  if (LABEL_RE.test(trimmed)) return trimmed;
  const m = LEADER_THEN_LABEL_RE.exec(trimmed);
  return m ? m[2] : null;
}

export interface TocSpan {
  mcid: number;
  text: string;
  /**
   * The text matrix's own translation (e, f) in effect at the span's FIRST
   * text-show operator, in native PDF device space (bottom-left origin,
   * y grows upward) -- i.e. the glyph run's own baseline origin, same
   * convention structure-analyzer.service.ts's analyzeLinks already reads
   * raw PDF annotation /Rect coordinates in. `fontSize` is the matrix's own
   * `a` component (every real sample uses a uniform, unrotated scale --
   * `a === d`, `b === c === 0` -- same assumption mcid-bounding-box.ts's
   * own simpler callers make elsewhere). All default to 0/0/12 when no Tm
   * ever appeared before this span (defensive; not observed in any real
   * sample).
   */
  originX: number;
  originY: number;
  fontSize: number;
}

export interface TocRowCandidate {
  /** Display-only concatenation of every non-dot-leader span seen since
   *  the previous label (or page start) -- see this module's own header
   *  comment for the known, accepted "page heading/section-divider text
   *  gets swept into the FIRST row's title" cosmetic imperfection. */
  titleText: string;
  /** The trailing page-label text exactly as rendered, e.g. "25", "ix". */
  label: string;
  /** The bare MCID already isolated to just this label's own span. */
  labelMcid: number;
  /** The label span's own baseline origin/font size -- see TocSpan's own
   *  doc comment. Used by PdfTocValidator to build a real, non-degenerate
   *  Rect for the new Link annotation (a bare Tj/TJ anchor alone, with no
   *  accompanying path/clip geometry, has no true glyph-width extent to
   *  read back out of the content stream -- same documented limitation
   *  mcid-bounding-box.ts's own header comment already accepts for text
   *  anchors generally; approximated here via charCount * fontSize *
   *  AVG_CHAR_WIDTH_FACTOR, close enough for a clickable region over a
   *  1-4 character page number). */
  labelOriginX: number;
  labelOriginY: number;
  labelFontSize: number;
  /**
   * Every span's MCID since the previous label (or page start), in content-
   * stream order, INCLUDING the label's own MCID at the end and the
   * decorative dot-leader span(s) titleText's own filtering drops -- unlike
   * titleText (display-only, cosmetic), this is read by
   * pdf-structure-writer.service.ts's fixTocStructure as a structural fact:
   * the MCID set a row's own existing struct element must match before that
   * element is trusted to BE this row (and only this row). Confirmed real
   * on T1.pdf: a row's struct element's own /K
   * already bundles title + dot-leader + label MCIDs together (e.g. one
   * /CFM element with /K [36,37,38] for a row whose label span alone is
   * MCID 38) -- omitting the dot-leader MCID here would make every single
   * row fail a structural match against that struct element, a silent,
   * total false-decline rather than a narrow edge case.
   *
   * Inherits titleText's own documented residual: content before the TOC
   * page's own heading gets swept into the FIRST row only, as a leading
   * PREFIX (e.g. [35, 36, 37, 38] where 35 is the page heading "Contents"
   * itself, not part of this row) -- fixTocStructure matches on the
   * trailing SUFFIX of mcids against a candidate struct element's own real
   * MCID set, not full-array equality, specifically to tolerate this for
   * row #1 of every page while still declining a genuine mismatch (this
   * shape never produces extra TRAILING or interleaved MCIDs, only a
   * leading prefix, so a suffix match stays safe).
   */
  mcids: number[];
}

/** Average glyph width as a fraction of font size, for a proportional Latin
 *  text font -- a rough approximation (see labelOriginX's own doc comment
 *  for why no better data is available here), but good enough to size a
 *  clickable Rect around a short (1-4 character) page number. */
export const AVG_CHAR_WIDTH_FACTOR = 0.55;

/**
 * One pass over every bare-MCID marked-content span on the page, decoding
 * each span's own visible text (Tj/TJ string operands only -- kerning
 * numbers inside a TJ array are ignored, same as every other text-show
 * decoder in this codebase). Uses the same depth-tracked
 * "innermost-targeted-MCID-wins, nested untagged spans don't end it early"
 * technique mcid-bounding-box.ts's own locateMcidBoundingBoxes already
 * uses for geometry -- needed here because a title span routinely nests an
 * untagged `/Span<</ActualText<FEFF0009>>>` tab-gap trick (confirmed real:
 * every "Figure N.N" / description pair on page 9 uses one) inside its own
 * BDC...EMC without that nested span ending the outer one early.
 *
 * Returns spans in content-stream (reading) order.
 */
export function extractTocSpans(content: string): TocSpan[] {
  const tokens = tokenize(content);
  const spans: TocSpan[] = [];

  let mcDepth = 0;
  let activeMcid: number | null = null;
  let activeDepth = -1;
  let activeText = '';
  let activeOrigin: { x: number; y: number; fontSize: number } | null = null;
  let lastClosedDict: { closeTokenIndex: number; mcid: number | null } | null = null;
  let dictDepth = 0;
  let dictTokens: Token[] = [];
  const operands: Token[] = [];

  // Current text LINE matrix's own scale/translation -- every real sample
  // seen uses an unrotated, uniform-scale `Tm`/text space (a === d,
  // b === c === 0, no `cm`/CTM composition inside a Contents page's own
  // text), so this only needs {a, e, f}, not a full 6-component matrix.
  // Reset to identity at each BT (PDF32000 9.4.2) and updated by Tm
  // (absolute) or Td/TD/T* (relative, scaled by the CURRENT a -- same
  // `[1 0 0 1 tx ty] x Tlm` composition content-stream.ts's own lineMove
  // already proves correct for this codebase's real samples). Confirmed
  // real and necessary, not a defensive-only case: on a real corpus
  // document, several of a Contents section's own pages emit one row per
  // repeated bare `Td ... Tj` inside a SINGLE BT block (one real explicit
  // `Tm` for the whole block, if any) -- the previous Tm-only tracking left
  // EVERY row on such a page reporting the exact same stale origin,
  // silently collapsing dozens of real rows onto one Y value and making
  // every annotation-to-row geometry match on that page fail outright.
  let tlm = { a: 12, e: 0, f: 0 };
  let leading = 0;
  const lineMove = (tx: number, ty: number): void => {
    tlm = { a: tlm.a, e: tlm.a * tx + tlm.e, f: tlm.a * ty + tlm.f };
  };

  const finalize = (): void => {
    if (activeMcid !== null) {
      spans.push({
        mcid: activeMcid,
        text: activeText,
        originX: activeOrigin?.x ?? 0,
        originY: activeOrigin?.y ?? 0,
        fontSize: activeOrigin?.fontSize ?? 12,
      });
    }
    activeMcid = null;
    activeDepth = -1;
    activeText = '';
    activeOrigin = null;
  };

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];

    if (dictDepth > 0) {
      if (tk.t === '<<') {
        dictDepth++;
      } else if (tk.t === '>>') {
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

    if (tk.v === 'BT') {
      // PDF32000 9.4.2: BT resets both Tm and Tlm to identity.
      tlm = { a: 1, e: 0, f: 0 };
      leading = 0;
    } else if (tk.v === 'Tm') {
      const nums = operands.filter(o => o.t === 'n').map(o => parseFloat(o.v));
      if (nums.length === 6) tlm = { a: nums[0], e: nums[4], f: nums[5] };
    } else if (tk.v === 'TL') {
      const n = operands.filter(o => o.t === 'n').map(o => parseFloat(o.v)).pop();
      if (n !== undefined) leading = n;
    } else if (tk.v === 'Td' || tk.v === 'TD') {
      const nums = operands.filter(o => o.t === 'n').map(o => parseFloat(o.v));
      if (nums.length >= 2) {
        const [tx, ty] = nums.slice(-2);
        if (tk.v === 'TD') leading = -ty;
        lineMove(tx, ty);
      }
    } else if (tk.v === 'T*') {
      lineMove(0, -leading);
    } else if (tk.v === 'BDC' || tk.v === 'BMC') {
      const mcid = tk.v === 'BDC' && lastClosedDict && lastClosedDict.closeTokenIndex === k - 1 ? lastClosedDict.mcid : null;
      mcDepth++;
      if (activeMcid === null && mcid !== null) {
        activeMcid = mcid;
        activeDepth = mcDepth;
      }
    } else if (tk.v === 'EMC') {
      if (activeMcid !== null && mcDepth === activeDepth) finalize();
      mcDepth = Math.max(0, mcDepth - 1);
    } else if (activeMcid !== null && TEXT_SHOW_OPS.has(tk.v)) {
      if (tk.v === "'" || tk.v === '"') lineMove(0, -leading); // these move to the next line before showing (PDF32000 9.4.3)
      let added = '';
      for (const o of operands) {
        if (o.t === 's' || o.t === 'h') added += decodeLiteral(o.v);
      }
      if (activeOrigin === null && added.length > 0) {
        activeOrigin = { x: tlm.e, y: tlm.f, fontSize: Math.abs(tlm.a) || 12 };
      }
      activeText += added;
    }
    operands.length = 0;
  }

  return spans;
}

/**
 * Groups a page's bare-MCID spans (in reading order) into TOC row
 * candidates: every span whose own text is a bare page-number/roman-
 * numeral label (LABEL_RE) closes one row, OR -- a span that bundles its
 * own title, dot leaders, AND trailing label together with no internal
 * MCID break at all (LEADER_THEN_LABEL_RE; confirmed real: a document's
 * own front-matter Contents rows routinely do this while its later rows
 * split the label into its own separate span) also closes one row, using
 * that span's own leading title fragment as this row's final title piece.
 * Everything collected since the previous label (skipping pure dot-leader
 * filler and empty spans) becomes that row's own display-only title text.
 * A label with no real title text before it (e.g. a stray page number
 * right after a page heading) is still returned -- title emptiness is
 * cosmetic, not a reason to decline the link.
 *
 * Getting this wrong has a real, confirmed cost, not just a cosmetic one:
 * a span that bundles title+label and goes unrecognized here never closes
 * a row at all, so every span since the PREVIOUS real label -- which can
 * be several real Contents entries' worth -- gets silently swept into
 * whichever row's label the scan next DOES recognize. That row's own
 * `mcids` then spuriously includes every one of those swallowed entries'
 * MCIDs too, so findTocRowForAnnotation's own continuation step (which
 * looks up row ownership purely by MCID membership) confidently resolves
 * annotations meant for the swallowed entries to this unrelated row
 * instead of correctly declining them.
 */
export function extractTocRowCandidates(content: string): TocRowCandidate[] {
  const spans = extractTocSpans(content);
  const rows: TocRowCandidate[] = [];
  let titleParts: string[] = [];
  // Unconditional (unlike titleParts): every span's MCID since the previous
  // label, including dot-leader/empty ones titleText's own filtering drops
  // below -- see TocRowCandidate.mcids' own doc comment for why this can't
  // reuse titleParts' filtered accumulation.
  let mcidsSinceLastLabel: number[] = [];

  for (const span of spans) {
    mcidsSinceLastLabel.push(span.mcid);
    const text = span.text.trim();
    if (text.length === 0 || DOT_LEADER_ONLY_RE.test(text)) continue;

    if (LABEL_RE.test(text)) {
      rows.push({
        titleText: titleParts.join(' ').trim(),
        label: text,
        labelMcid: span.mcid,
        labelOriginX: span.originX,
        labelOriginY: span.originY,
        labelFontSize: span.fontSize,
        mcids: mcidsSinceLastLabel,
      });
      titleParts = [];
      mcidsSinceLastLabel = [];
      continue;
    }

    const embedded = LEADER_THEN_LABEL_RE.exec(text);
    if (embedded) {
      const titlePrefix = embedded[1].trim();
      if (titlePrefix) titleParts.push(titlePrefix);
      rows.push({
        titleText: titleParts.join(' ').trim(),
        label: embedded[2],
        labelMcid: span.mcid,
        labelOriginX: span.originX,
        labelOriginY: span.originY,
        labelFontSize: span.fontSize,
        mcids: mcidsSinceLastLabel,
      });
      titleParts = [];
      mcidsSinceLastLabel = [];
    } else {
      titleParts.push(text);
    }
  }

  return rows;
}

/** One positioned text run, as read from the page's text layer (pdfjs). */
export interface TocLayoutRun {
  text: string;
  x: number;
  y: number;
  size: number;
}

/** Runs closer than this (in font sizes) vertically share a baseline. */
const SAME_BASELINE = 1 / 3;
/** How far (pt) a line's start may differ and still count as the same indent. */
const SAME_INDENT_PT = 2;
/** A line belongs with the next one only within normal line spacing (in font sizes); a running head sits further above. */
const MAX_ROW_GAP = 1.8;

interface LayoutLine { runs: TocLayoutRun[]; x: number; y: number; size: number }

function toLayoutLines(runs: readonly TocLayoutRun[]): LayoutLine[] {
  const lines: Array<{ runs: TocLayoutRun[]; y: number; size: number }> = [];
  for (const r of [...runs].sort((p, q) => q.y - p.y || p.x - q.x)) {
    if (!r.text.trim()) continue;
    const line = lines.find((l) => Math.abs(l.y - r.y) <= Math.max(l.size, r.size) * SAME_BASELINE);
    if (line) {
      line.runs.push(r);
      line.size = Math.max(line.size, r.size);
    } else {
      lines.push({ runs: [r], y: r.y, size: r.size });
    }
  }
  return lines.map((l) => {
    const sorted = l.runs.sort((p, q) => p.x - q.x);
    return { runs: sorted, x: sorted[0].x, y: l.y, size: l.size };
  });
}

const joinRuns = (runs: TocLayoutRun[]): string => runs.map((r) => r.text.trim()).filter(Boolean).join(' ');
const stripLeaders = (text: string): string => text.replace(/[\s.·•…]+$/, '').trim();

/** The line's title text when it ends in a page label (its own run, or after dot leaders); null otherwise. */
function titleBeforeLabel(line: LayoutLine): string | null {
  const last = line.runs[line.runs.length - 1].text.trim();
  if (LABEL_RE.test(last) && line.runs.length > 1) {
    const title = stripLeaders(joinRuns(line.runs.slice(0, -1)));
    return title && !DOT_LEADER_ONLY_RE.test(title) ? title : null;
  }
  const m = LEADER_THEN_LABEL_RE.exec(last);
  if (m) {
    const title = stripLeaders(joinRuns([...line.runs.slice(0, -1), { ...line.runs[line.runs.length - 1], text: m[1] }]));
    return title || null;
  }
  return null;
}

/**
 * Contents rows read from text-layer geometry, for a Contents page with no
 * marked content (an untagged source, where extractTocRowCandidates finds
 * no spans). Display text only, for the heading plan; this never feeds
 * TOC links, which need the marked-content reader above.
 *
 * Lines are grouped by baseline and read top to bottom:
 *   - a line ending in a page label (its own run, or after dot leaders) is
 *     a row, titled with the text before the label;
 *   - a line without a label, followed by a labelled line at the SAME
 *     indent and size, or one that starts where this line's title text
 *     starts (a hanging indent past the entry number), is the first part
 *     of that wrapped title;
 *   - a line without a label, followed by a labelled line indented further,
 *     is an entry heading its own sub-entries (a chapter listed without a
 *     page number, its sections below it) and is a row of its own;
 *   - both of those need the next line within normal line spacing, so a
 *     running head above the first row is never joined to it;
 *   - anything else (the page heading, a running head) is skipped.
 */
export function extractTocRowsFromLayout(runs: readonly TocLayoutRun[], isPageHeading: (text: string) => boolean = () => false): string[] {
  const lines = toLayoutLines(runs);
  const titles = lines.map(titleBeforeLabel);
  const rows: string[] = [];
  let carried: string[] = [];
  lines.forEach((line, i) => {
    const title = titles[i];
    if (title !== null) {
      rows.push([...carried, title].join(' '));
      carried = [];
      return;
    }
    const text = joinRuns(line.runs);
    const next = lines[i + 1];
    if (!next || titles[i + 1] === null || isPageHeading(text) || line.y - next.y > line.size * MAX_ROW_GAP) {
      carried = [];
      return;
    }
    const sameIndent = Math.abs(next.x - line.x) <= SAME_INDENT_PT;
    const hangingIndent = line.runs.length > 1 && Math.abs(next.x - line.runs[1].x) <= SAME_INDENT_PT;
    if ((sameIndent || hangingIndent) && Math.abs(next.size - line.size) <= 0.3) {
      carried.push(text);
    } else if (next.x > line.x + SAME_INDENT_PT) {
      rows.push([...carried, text].join(' '));
      carried = [];
    } else {
      carried = [];
    }
  });
  return rows;
}
