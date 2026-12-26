// Shared low-level read/write of a single PDF page's content stream.
//
// The decode side is a pure extraction of pdf-modifier.service.ts's private
// decodePageContent (behavior-preserving — that method now delegates here).
// The write side is the same flateStream → register → set('Contents', ref)
// triplet already proven in struct-tree-builder.ts's content-stream rewrite
// (left as-is there, not touched by this extraction, to minimize surface
// changed on a live production path).

import { PDFDocument, PDFName, PDFArray, PDFRef, PDFRawStream, decodePDFRawStream, type PDFDict } from 'pdf-lib';
import { logger } from '../../lib/logger';
import { tokenize } from '../zone-extractor/seam-c/content-stream';
import {
  markedContentBalance,
  imbalanceOf,
  recordImbalanceRefusal,
  MarkedContentImbalanceError,
  blankInlineImageData,
  type MarkedContentBalance,
} from './marked-content-balance';

interface PageContentDecodeResult {
  content: string;
  /** False when at least one /Contents stream segment failed to decode
   *  (unsupported filter, corrupted stream, a dangling reference inside
   *  the array, ...). `content` still accumulates whatever DID decode, so
   *  a partial failure silently narrows toward a shorter or empty string
   *  that reads exactly like a genuinely short/empty page -- nothing in
   *  the string itself tells the two apart. */
  complete: boolean;
}

function decodePageContentDetailed(doc: PDFDocument, pageNumber: number): PageContentDecodeResult | null {
  try {
    const page = doc.getPage(pageNumber - 1);
    const raw = page.node.get(PDFName.of('Contents'));
    const resolve = (o: unknown): unknown => (o instanceof PDFRef ? doc.context.lookup(o) : o);
    const c = resolve(raw);
    const streams = c instanceof PDFArray
      ? Array.from({ length: c.size() }, (_, i) => resolve(c.get(i)))
      : [c];
    let out = '';
    let complete = true;
    for (const s of streams) {
      let bytes: Uint8Array | null = null;
      const anyS = s as { decode?: () => Uint8Array };
      if (anyS && typeof anyS.decode === 'function') { try { bytes = anyS.decode(); } catch { /* */ } }
      if (!bytes && s instanceof PDFRawStream) { try { bytes = decodePDFRawStream(s).decode(); } catch { /* */ } }
      if (bytes) {
        // PDF32000-1:2008 §7.8.2 only guarantees each /Contents array
        // element is internally a complete token sequence -- it says
        // nothing about what byte immediately precedes/follows the next
        // element, and real producers routinely emit a segment with no
        // trailing whitespace right before one with no leading whitespace
        // (confirmed real: a running-header /Artifact BDC whose own
        // preceding /Tf lived in the PRECEDING array element, 149 pages,
        // X6.pdf, 2026-11-10). Concatenating
        // with no separator silently glues the last token of one segment
        // to the first token of the next into one unrecognized token --
        // here, Tf's own font-name operand merging with the next
        // segment's leading tag name, making the font untrackable from
        // that point on. A newline is always syntactically safe to insert
        // (whitespace is never significant inside a content stream), so
        // this has no downside for a conforming producer and heals this
        // real non-conforming shape.
        if (out.length > 0) out += '\n';
        out += Buffer.from(bytes).toString('latin1');
      } else {
        complete = false;
      }
    }
    return { content: out, complete };
  } catch {
    return null;
  }
}

/**
 * Decode a page's content stream(s) to a single latin1 string (1:1
 * byte↔char correspondence — required for byte-offset math on the result),
 * or null if the page/stream can't be read. Behavior-preserving: a stream
 * segment that fails to decode (unsupported filter, corrupted data, ...)
 * is silently skipped here exactly as before, same as every existing
 * caller already expects — pageContentDecodeIncomplete below is the one
 * to call when that distinction actually matters to the caller.
 */
export function decodePageContent(doc: PDFDocument, pageNumber: number): string | null {
  const result = decodePageContentDetailed(doc, pageNumber);
  return result === null ? null : result.content;
}

/**
 * True if the page/stream couldn't be read at all, OR at least one
 * /Contents stream segment failed to decode. Codex review, PR #1086:
 * decodePageContent's own null return only covers the OUTER exception
 * path (e.g. an out-of-range page) -- a per-segment decode failure (an
 * unsupported filter, a corrupted stream, a dangling reference inside a
 * /Contents array) is swallowed internally and silently narrows `content`
 * toward empty, which a caller treating "no content" as proof of
 * emptiness can't tell apart from a genuinely empty page. This is the
 * check that actually protects against that, not `=== null`.
 */
export function pageContentDecodeIncomplete(doc: PDFDocument, pageNumber: number): boolean {
  const result = decodePageContentDetailed(doc, pageNumber);
  return result === null || !result.complete;
}

/**
 * The marked-content imbalance of each stream writePageContent wrote, so the
 * next write to that page needn't decode it again. Keyed by the stream
 * object, which belongs to one document, not by its PDFRef: pdf-lib interns
 * refs by object and generation number across every document in the
 * process, so a ref key would let another job's stream stand in for this
 * page's.
 */
const writtenImbalance = new WeakMap<object, number>();

/**
 * Replace a page's /Contents with a single new stream built from `content`
 * (latin1 — the inverse of decodePageContent), re-compressed with FlateDecode.
 *
 * Refuses a write that leaves the page's marked content (BMC/BDC … EMC) less
 * balanced than it already is: nothing is written, the refusal is recorded
 * against the document (marked-content-balance.ts's refusalsSince), and a
 * MarkedContentImbalanceError is thrown. A page that was already unbalanced
 * can still be written as long as the write doesn't make it worse, so a
 * fix's revert to the page's original content is never refused.
 */
export function writePageContent(doc: PDFDocument, pageNumber: number, content: string): void {
  const page = doc.getPage(pageNumber - 1);
  const after = markedContentBalance(content);
  const afterImbalance = imbalanceOf(after);
  if (afterImbalance > 0) {
    const current = page.node.get(PDFName.of('Contents'));
    const currentStream = current instanceof PDFRef ? doc.context.lookup(current) : undefined;
    const known = currentStream ? writtenImbalance.get(currentStream) : undefined;
    let beforeBalance: MarkedContentBalance | null = null;
    let beforeImbalance = known;
    if (beforeImbalance === undefined) {
      const existing = decodePageContentDetailed(doc, pageNumber);
      // No content yet, or content that can't all be read: no evidence of
      // what the page held, so the write goes ahead.
      if (existing !== null && existing.complete) {
        beforeBalance = markedContentBalance(existing.content);
        beforeImbalance = imbalanceOf(beforeBalance);
      }
    }
    if (beforeImbalance !== undefined && afterImbalance > beforeImbalance) {
      const before = beforeBalance ?? { opens: 0, closes: 0, unclosed: beforeImbalance, strayCloses: 0 };
      const err = new MarkedContentImbalanceError(pageNumber, before, after);
      recordImbalanceRefusal(doc, { pageNumber, reason: err.message });
      logger.warn(`[ContentStreamIO] ${err.message}`);
      throw err;
    }
  }
  const newStream = doc.context.flateStream(Buffer.from(content, 'latin1'));
  const newRef = doc.context.register(newStream);
  writtenImbalance.set(newStream, afterImbalance);
  page.node.set(PDFName.of('Contents'), newRef);
}

/** Each page's /Contents entry, by page number, as it stands now (see restorePageContents). */
export type PageContentsSnapshot = ReadonlyMap<number, ReturnType<PDFDict['get']>>;

/**
 * Each page's current /Contents entry. Cheap: no stream is decoded, only the
 * entries are kept, and writePageContent never mutates a stream in place (it
 * registers a new one), so an entry kept here still holds the page's content
 * as it was.
 */
export function snapshotPageContents(doc: PDFDocument): PageContentsSnapshot {
  const out = new Map<number, ReturnType<PDFDict['get']>>();
  try {
    doc.getPages().forEach((page, i) => out.set(i + 1, page.node.get(PDFName.of('Contents'))));
  } catch {
    // No readable page tree: nothing to restore later, and nothing a write could change.
  }
  return out;
}

/** Put back the snapshot's /Contents entry on each of `pageNumbers`. */
export function restorePageContents(doc: PDFDocument, snapshot: PageContentsSnapshot, pageNumbers: Iterable<number>): void {
  for (const pageNumber of new Set(pageNumbers)) {
    if (!snapshot.has(pageNumber)) continue;
    const entry = snapshot.get(pageNumber);
    const node = doc.getPage(pageNumber - 1).node;
    if (entry === undefined) node.delete(PDFName.of('Contents'));
    else node.set(PDFName.of('Contents'), entry);
  }
}

// Captures a BDC's whole inline property dict, e.g. both the plain
// `<< /MCID 7 >>` form and one with other keys alongside it (e.g.
// `<< /Lang (en-US) /MCID 7 >>`) -- /MCID is then pulled out of the
// captured group separately, rather than requiring it be the dict's only
// entry (which would silently miss any BDC with additional properties).
//
// Known, accepted residual limitations (text-based regex parsing of PDF
// content-stream syntax, not a real tokenizer -- flagged in review as a
// legitimate but separate, substantially bigger undertaking):
//   - A /MCID-shaped substring inside a PDF string literal (parenthesized
//     text, e.g. an /ActualText value that happens to contain the literal
//     text "/MCID 7") sitting inside an otherwise-real BDC dict could be
//     misread as a key. Real documents essentially never put PDF-syntax
//     lookalikes inside human-authored string content, but it's possible.
//   - A dict containing a *nested* `<<...>>` (e.g. an OCG dict as a
//     property value) stops at the first `>>`, truncating the captured
//     group at the nested dict's own close rather than the outer one.
//   - Only the inline-dict BDC form is recognized -- a named property-list
//     reference (`/P1 BDC`, resolved via the page's /Resources /Properties)
//     is not. A page using that form yields zero MCIDs here, same as
//     before this fallback existed (a missed opportunity, not a wrong
//     answer -- resolvesToPageViaMcid's caller already treats "no MCID
//     evidence" as "can't help", not as a false negative on some other
//     path). mcidHasDrawableContent below has its own, separate guard
//     against this same gap, needed because IT has a destructive caller
//     (sweepEmptyStructuralLeaves) that this function's original callers
//     never did -- see NAMED_PROPS_BDC_RE's own comment.
// A correct, general fix needs an actual content-stream tokenizer (proper
// string/dict/array lexing) plus Resources-aware Properties resolution --
// real, valuable, out of scope for this fallback's purpose (recovering an
// otherwise totally unresolvable element), which this regex already
// strictly improves on for the realistic cases seen in real tagged PDFs.
//
// FIXED (2026-11-07), unlike the two limitations above: a dict ending in a
// nested `<...>` HEX STRING immediately followed by the dict's own closing
// `>>` -- e.g. `<</MCID 7 /ActualText<FEFF0041>>>` -- produces three
// consecutive `>` characters (the hex string's own close, then the dict's).
// The naive `(?!>>).` loop stops one character too early (right before the
// hex string's own closing `>`, since the lookahead sees '>>' starting
// there), then fails to match the required literal `>>` immediately after
// (what's actually there is a THIRD `>`, not whitespace/BDC) -- silently
// dropping the WHOLE BDC occurrence, MCID included. Confirmed real and
// newly load-bearing, not theoretical: T1's
// own InDesign-authored /ActualText values use this exact hex form
// (confirmed via decodePdfStringLiteral's own UTF-16BE/FEFF-BOM handling
// elsewhere), and once pdf-structure-writer.service.ts's own
// fixActualTextMissingMcid started writing a real /MCID into these same
// dicts (PR #781), this function's own undercount of "next available
// MCID" started colliding with /ParentTree's real, already-correct entry
// count -- confirmed live: buildFigureFromImage failed with "MCID 2556
// does not append contiguously" on a page whose content stream, scanned
// directly, plainly contains a literal `/MCID 2556` this regex alone
// couldn't see. Fixed by letting a complete hex-string token (`<` + hex
// digits/whitespace + `>`) consume as ONE atomic alternative before the
// general character-by-character rule applies -- a hex string's own `>`
// can then never be mistaken for the dict's.
// `s` (dotAll) here too -- a raw CR/LF byte inside the property dict body
// (outside any hex-string token) is otherwise unmatched by the generic
// `(?!>>).` fallback, the same way it broke STRING_OPERAND_RE/TEXT_SHOW_RE
// above, which would make a perfectly real BDC tag invisible to every
// function in this file built on top of it (findBdcTagSpanForMcid,
// pageContentMcids, ...), reading as no tag at all rather than an empty one.
const BDC_PROPS_RE = /<<((?:<[0-9A-Fa-f\s]*>|(?!>>).)*)>>\s*BDC/gs;
const MCID_ATTR_RE = /\/MCID\s+(\d+)/;

/**
 * Every MCID opened via a `<< ... /MCID n ... >> BDC` marked-content
 * sequence anywhere in this page's content stream, or null if the
 * page/stream can't be read. MCIDs are page-scoped by PDF spec (each
 * page's own numbering), so membership in this set is real evidence a
 * given MCID's content lives on this specific page — usable to
 * verify/resolve a structure element's true page via its own leaf MCID
 * references, for taggers that put no /Pg anywhere in an element's
 * structure-tree subtree (confirmed on a real 805-page trial document:
 * some /Table elements genuinely have none, even searched with the
 * subtree walk's depth unbounded — missing tag data, not a search-depth
 * issue). Callers checking several elements against the same target page
 * should call this once and reuse the result, rather than re-decoding the
 * page's content per element.
 */
export function pageContentMcids(doc: PDFDocument, pageNumber: number): Set<number> | null {
  const content = decodePageContent(doc, pageNumber);
  if (content === null) return null;
  const mcids = new Set<number>();
  BDC_PROPS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BDC_PROPS_RE.exec(content)) !== null) {
    const mcidMatch = MCID_ATTR_RE.exec(m[1]);
    if (mcidMatch) mcids.add(Number(mcidMatch[1]));
  }
  return mcids;
}

/**
 * True if the MCID's own BDC properties dict -- the inline `<<...>>`
 * operand itself, not the structure element's own attributes -- carries an
 * /ActualText, /Alt or /E entry. PDF32000-1:2008 14.9.4 (Table 349):
 * ActualText MAY be attached directly to a marked-content sequence's own
 * property list instead of (or as well as) a structure element, and conveys
 * replacement content to assistive technology independent of whatever the
 * content stream actually draws there -- the same principle empty-leaf-
 * sweep.ts's own conveysContentToAT already applies at the structure-element
 * level, extended here to the one other place the spec allows it (and /Alt,
 * /E alongside it) to live. Confirmed real and destructive (Codex review,
 * PR #1086): a leaf whose only MCID carries its own ActualText this way,
 * with otherwise-blank drawn content, read as empty and both it and its
 * ParentTree slot were removed.
 * A NAMED property list's own entries (as opposed to this inline one) are
 * already covered by the broader, page-wide pageHasNamedPropertyListBdc
 * conservative default below -- this reader can't resolve a named
 * properties dict's contents at all, so it never reaches this check.
 * Conservative like every other MCID-scoped lookup here: false, not a
 * guess, when no BDC opens this exact MCID.
 */
export function mcidHasAccessibilityOverrideProperty(content: string, mcid: number): boolean {
  BDC_PROPS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BDC_PROPS_RE.exec(content)) !== null) {
    const mcidMatch = MCID_ATTR_RE.exec(m[1]);
    if (mcidMatch && Number(mcidMatch[1]) === mcid) {
      return /\/ActualText\b/.test(m[1]) || /\/Alt\b/.test(m[1]) || /\/E\b/.test(m[1]);
    }
  }
  return false;
}

export interface PositionedMcid {
  mcid: number;
  /** Byte offset of the `<<` that opens this MCID's own property dict (where its own BDC sequence begins). */
  start: number;
}

/**
 * Same detection as pageContentMcids, but on already-decoded content (no
 * page re-decode) and keeping each MCID's own byte offset in document
 * (content-stream) order. Needed by callers that must find the nearest
 * EXISTING tagged neighbor to a specific splice point -- e.g. deciding
 * which document-flow parent a newly-inserted struct element belongs next
 * to -- not just confirm an MCID value exists somewhere on the page.
 */
export function orderedPageContentMcids(content: string): PositionedMcid[] {
  const results: PositionedMcid[] = [];
  BDC_PROPS_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BDC_PROPS_RE.exec(content)) !== null) {
    const mcidMatch = MCID_ATTR_RE.exec(m[1]);
    if (mcidMatch) results.push({ mcid: Number(mcidMatch[1]), start: m.index });
  }
  return results;
}

/**
 * Locates the FULL `/TagName <<...props...>> BDC` span (from the tag
 * name's own start through the literal `BDC` keyword) that opens the given
 * MCID -- unlike orderedPageContentMcids's own `start` (the `<<` only),
 * this includes the tag name so a caller can replace the WHOLE opening
 * sequence (e.g. retagging `/Figure <</MCID n>>BDC` to `/Artifact BMC`,
 * which carries no properties dict and no MCID at all). The matching EMC
 * never needs locating separately for that kind of retag -- EMC carries no
 * tag name of its own, so it closes correctly regardless of what opened it.
 * Returns null if no BDC opens exactly this MCID (never guesses which one
 * if the content is malformed enough to have none).
 */
export function findBdcTagSpanForMcid(content: string, mcid: number): { start: number; end: number } | null {
  // BDC_PROPS_RE.flags, not a hardcoded 'g': dropping its `s` (dotAll) flag
  // here (as a prior version of this clone did) silently breaks a multi-line
  // property dict the SAME way BDC_PROPS_RE's own header comment already
  // documents for the generic fallback -- `.` in `(?!>>).` stops matching a
  // raw CR/LF, so the whole BDC is invisible to this function specifically,
  // even though pageContentMcids (which uses BDC_PROPS_RE directly, flags
  // intact) finds it fine. Confirmed real and destructive: a leaf whose BDC
  // dict spans a line break reads as having no span at all here, and the
  // sweep removes it (Codex review, PR #1086).
  const re = new RegExp(BDC_PROPS_RE.source, BDC_PROPS_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const mcidMatch = MCID_ATTR_RE.exec(m[1]);
    if (!mcidMatch || Number(mcidMatch[1]) !== mcid) continue;
    let tagStart = m.index;
    while (tagStart > 0 && /\s/.test(content[tagStart - 1])) tagStart--;
    while (tagStart > 0 && !/\s/.test(content[tagStart - 1])) tagStart--;
    return { start: tagStart, end: m.index + m[0].length };
  }
  return null;
}

const MARKED_CONTENT_OPEN_CLOSE_RE = /\b(BDC|BMC|EMC)\b/g;

/**
 * The full content between a specific MCID's own `BDC` and its MATCHING
 * `EMC` (depth-tracked -- a nested BDC/BMC inside this span increments
 * depth, so an inner EMC doesn't prematurely close the outer one). Unlike
 * findBdcTagSpanForMcid (which only locates the opening tag itself, for
 * retagging callers that never need the body), this is for callers that
 * need to inspect what's actually DRAWN inside this MCID's own marked
 * content -- see figureHasDrawableContent below, its only caller today.
 * Returns null if the MCID has no opening BDC, or its EMC is missing
 * (malformed/truncated content stream -- never guesses a close point).
 */
export function findMcidContentSpan(content: string, mcid: number): { start: number; end: number } | null {
  const tag = findBdcTagSpanForMcid(content, mcid);
  if (!tag) return null;

  // Only operator tokens count: "EMC" inside a string operand ("(EMC) Tj"),
  // a hex string or a % comment must not close the sequence early (QC D-24
  // review).
  // Sticky: a match is tried only at the cursor, never searched for ahead
  // of it, so the scan stays linear in the stream's length.
  const re = new RegExp(MARKED_CONTENT_OPEN_CLOSE_RE.source, 'y');
  let depth = 0;
  let i = tag.end;
  while (i < content.length) {
    const ch = content[i];
    if (ch === '(') {
      let d = 0;
      while (i < content.length) {
        const c = content[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '(') d++;
        else if (c === ')' && --d === 0) { i++; break; }
        i++;
      }
      continue;
    }
    if (ch === '%') { while (i < content.length && content[i] !== '\n' && content[i] !== '\r') i++; continue; }
    if (ch === '<' && content[i + 1] !== '<') {
      const close = content.indexOf('>', i);
      i = close < 0 ? content.length : close + 1;
      continue;
    }
    if (ch === '/') {
      // A PDF name token (PDF32000-1:2008 7.3.5): "/" followed by regular
      // characters up to the next whitespace/delimiter. "BDC"/"BMC"/"EMC"
      // is a word-boundary match for the bare regex below regardless of
      // what precedes it, so a resource name like "/EMC" (a font, e.g.
      // "/EMC 12 Tf") was indistinguishable from the real EMC operator --
      // the word boundary only requires a non-word char before "E", and
      // "/" qualifies just as well as whitespace does. Confirmed real and
      // destructive (Codex review, PR #1086): reproduced with a page
      // using a font resource literally named /EMC, closing the span (and
      // authorizing removal) before the real text it was invoked to draw.
      i++;
      while (i < content.length && !/[\s()<>[\]{}/%]/.test(content[i])) i++;
      continue;
    }
    if (ch === 'B' || ch === 'E') {
      re.lastIndex = i;
      const match = re.exec(content);
      if (match) {
        if (match[1] === 'EMC') {
          if (depth === 0) return { start: tag.end, end: i };
          depth--;
        } else {
          depth++;
        }
        i += 3;
        continue;
      }
    }
    i++;
  }
  return null; // no matching EMC found -- malformed/truncated stream
}

// Same operator set measure.py's own PageScan._scan uses to classify a
// Figure's content (scripts/qc-regression/measure.py) -- kept in sync
// deliberately, so the production invariant below and the corpus's own
// figures_content_empty metric agree on what "has content" means. `sh`
// (PDF32000-1:2008 8.7.4.3) paints a shading pattern directly -- real,
// visible drawn content, same as a fill/stroke -- but was missing from
// both this regex and measure.py's own tuple (now added to both). An
// MCID whose only content was a shading-paint invocation (no Do, no
// fill/stroke path) read as having no image/vector content at all and
// got removed (Codex review, PR #1086).
const IMAGE_OR_VECTOR_OPERATOR_RE = /\b(Do|BI|f\*?|F|B\*?|b\*?|S|s|sh)\b/;
// A single string-show operand, either form PDF32000 §7.3.4/7.3.4.3 allows:
// a literal string "(...)" or a hex string "<...>" -- pdf-lib (confirmed
// live, 2026-11-25) emits the hex form for ordinary Latin text, not just
// for genuinely binary/non-Latin1 content, so both forms are load-bearing
// here, not just a defensive extra case.
// `s` (dotAll) is load-bearing on both regexes below, not cosmetic: PDF32000-1:2008
// §7.3.4.2 (Table 3) lets a literal string contain a bare REVERSE SOLIDUS + end-of-line
// as a zero-width line-continuation escape (`\` followed directly by a raw CR and/or
// LF byte, not the two-character "\n"/"\r" escapes). Without dotAll, `.` in `\\.` can't
// match that raw CR/LF, so `\\.` fails at that byte; since the OTHER alternative
// (`[^()\\]`) also excludes `\`, the whole captured group's match halts right before
// it, leaving the required closing `\)`/`\]` unmatched against what's actually a
// backslash next -- the whole string-show operand silently fails to match, and a
// perfectly real, drawn piece of text reads as having none. Confirmed real and
// destructive, not theoretical: with no dotAll, sweepEmptyStructuralLeaves
// (empty-leaf-sweep.ts) wrongly flagged 103 content-bearing leaves as empty on a real
// 805-page trial document, every one a string broken across source lines this way.
const STRING_OPERAND_RE = /\(((?:\\.|[^()\\])*)\)|<([0-9A-Fa-f\s]*)>/gs;
// Tj/'/" each take exactly one string operand; TJ takes a bracketed array
// mixing string operands with plain numbers (kerning adjustments) -- only
// the strings carry text, so this only needs to find the array body, not
// parse the numbers out of it.
//
// The TJ alternative's captured group treats a COMPLETE parenthesized string
// (its own balanced-paren/escape handling, same as the Tj alternative above)
// and a complete hex string as single atomic units, each consumed whole,
// rather than inspecting their bytes one at a time the way the fallback
// `[^[\]\\]` does. Load-bearing, not defensive: a literal, unescaped `[` or
// `]` INSIDE a nested string's own text is ordinary PDF32000 §7.3.4.2 string
// content (only `(`, `)`, `\` are special inside a literal string) -- e.g.
// `[(Appendix [3)20 (Notes], continued)]TJ`, confirmed real (same trial
// document as the dotAll fix above). Treating every `[`/`]`
// as array-structural, unconditionally, made the regex misread the
// string's OWN bracket as the array's closer (or opener), failing to find
// the TJ array's real boundary at all -- the same "whole operand silently
// fails to match" failure mode as the dotAll bug above, just triggered by
// a different byte.
// `"` (PDF32000-1:2008 9.4.3, Table 109) takes THREE operands -- `aw ac
// string "` -- setting word/char spacing then showing `string`, same text
// content as a bare `Tj`. Previously unrecognized here (this reader only
// looked for a trailing `Tj`/`'`), pre-dating this sweep -- a real gap, but
// harmless while every caller only READ text for non-destructive purposes
// (alt-text drafting, etc; a miss there just under-counts a hint). Now
// destructive via sweepEmptyStructuralLeaves (mcidHasDrawableContent): a
// leaf whose only text-show uses `"` reads as empty and gets removed.
// Confirmed real and destructive, not theoretical (Codex review, PR #1086).
//
// The TJ alternative's fallback excludes `(`, `<` and `%`, not just `[`/`]`/`\`:
// without that, a bare `(` can be consumed EITHER by the atomic string
// alternative (`\((?:\\.|[^()\\])*\)`) OR one byte at a time by the fallback
// itself -- ambiguous for the regex engine, and for an array body that never
// finds a valid close (an unterminated string, or a real one this regex
// can't fully match -- see hasNestedLiteralString below), that ambiguity is
// exponential-backtracking shaped: every possible split between the two
// alternatives gets tried. Runs on untrusted, uploaded PDF content, in the
// request path, per MCID -- a crafted or merely malformed TJ array could
// hang a worker. Confirmed real (claude-review, PR #1086), fixed by making
// every `(`/`<` always resolve through the atomic alternative, never the
// fallback, removing the ambiguity outright. `%` gets the same treatment
// for the same reason, via its own atomic `%[^\r\n]*` alternative: without
// it, a `%` comment inside a TJ array (e.g. `[(Real text) % ] producer
// comment\n] TJ`) is consumed one byte at a time by the fallback, which
// excludes `]` to protect the array's OWN closing bracket -- so the
// fallback can never get past the comment's own embedded `]`, the overall
// match fails at the array's real close, and extractMcidText returns no
// text at all for it. Confirmed real and destructive (Codex review, PR
// #1086): reproduced with a comment containing a `]` inside a TJ array,
// including the leaf being removed and rootEmptied becoming true.
const TEXT_SHOW_RE_BASE =
  /\(((?:\\.|[^()\\])*)\)\s*(?:Tj|'|")|<([0-9A-Fa-f\s]*)>\s*(?:Tj|'|")|\[((?:\((?:\\.|[^()\\])*\)|<[0-9A-Fa-f\s]*>|%[^\r\n]*|\\.|[^[\]\\(<%])*)\]\s*TJ/;
//
// Every `\s*` right before an operator above (not the `\s` INSIDE the hex-
// string character classes, which this replace leaves untouched -- it only
// matches the literal 3-character run `\s*`) is widened from "whitespace
// only" to "PDF whitespace (including NUL) or a comment": PDF32000-1:2008
// 7.2 treats a comment as a token separator just like whitespace, so a
// conforming stream can legally place a comment between a string operand
// and the operator that shows it, e.g. `(Real text) % producer comment\n
// Tj`. A bare `\s*` can't consume the comment text, so the whole match
// fails at that position and extractMcidText returns no text at all for
// it. Confirmed real and destructive (Codex review, PR #1086): reproduced
// with an inline MCID, including the leaf being removed and rootEmptied
// becoming true. Separately, PDF32000-1:2008 Table 1 defines NUL (0x00) as
// legal whitespace alongside space/tab/CR/LF/FF -- JavaScript's `\s` does
// not include it, so a NUL-separated operand/operator pair (legal, if
// unusual) failed this match the exact same way. Also confirmed real and
// destructive (Codex review, PR #1086). Built by substituting into
// TEXT_SHOW_RE_BASE's own already-correct source, not by hand-re-escaping
// the whole dense pattern a second time.
const TEXT_SHOW_RE = new RegExp(TEXT_SHOW_RE_BASE.source.replace(/\\s\*/g, '(?:[\\s\\x00]|%[^\\r\\n]*)*'), 'gs');

/** Decodes a PDF literal string's own backslash escapes (PDF32000-1:2008
 *  7.3.4.2, Table 3) to the actual character/byte each one represents --
 *  `\(`, `\)`, `\\` to themselves, `\n`/`\r`/`\t`/`\b`/`\f` to their real
 *  control codes, `\ddd` (1-3 octal digits) to that byte, a backslash
 *  immediately followed by a raw CR and/or LF (line-continuation) to
 *  nothing, and any other escaped character to itself (the backslash is
 *  simply dropped, same as a real PDF reader). Not a general PDF
 *  string->Unicode decoder (this module treats strings as Latin1-ish,
 *  same convention as decodeHexString's own byte-per-char round-trip),
 *  but every escape is decoded to its real value, not a generic
 *  placeholder -- a PRIOR version of this function collapsed every
 *  escape to a single space, which made a string consisting entirely of
 *  visible escaped punctuation (e.g. `\(`, displaying one open-paren)
 *  read as whitespace-only. Confirmed real and destructive via
 *  sweepEmptyStructuralLeaves, which removed a leaf whose only text-show
 *  used exactly this escape (Codex review, PR #1086). */
function collapseEscapes(s: string): string {
  return s.replace(/\\(\r\n|\r|\n|[0-7]{1,3}|.)/g, (_m, esc: string) => {
    switch (esc) {
      case '\r\n':
      case '\r':
      case '\n':
        return '';
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      default:
        return /^[0-7]{1,3}$/.test(esc) ? String.fromCharCode(parseInt(esc, 8) & 0xff) : esc;
    }
  });
}

/** Hex string "<41 42>" -> "AB" (strips whitespace the spec allows between
 *  digit pairs, then one fromCharCode per byte -- Latin1 code-point-per-
 *  byte, matching decodePageContent's own latin1 round-trip, not a real
 *  PDFDocEncoding/UTF-16BE decoder; good enough for a whitespace/pattern
 *  check on the result, which is this module's only use for it). An odd
 *  number of hex digits is not malformed -- PDF32000-1:2008 7.3.4.3
 *  requires the missing final digit to be assumed 0, i.e. "<4>" is the
 *  single byte 0x40, not nothing. Confirmed real and destructive (Codex
 *  review, PR #1086): the previous version silently dropped the unpaired
 *  trailing digit instead of padding it, so a leaf whose only text was an
 *  odd-length hex string read as empty and got removed along with its
 *  ParentTree slot. */
function decodeHexString(hex: string): string {
  const digits = hex.replace(/\s+/g, '');
  let out = '';
  for (let i = 0; i < digits.length; i += 2) {
    const pair = i + 1 < digits.length ? digits.slice(i, i + 2) : digits[i] + '0';
    out += String.fromCharCode(parseInt(pair, 16));
  }
  return out;
}

/** Every string operand (literal or hex) inside a TJ array body, decoded
 *  and concatenated -- the array's own interleaved numbers are ignored. */
function decodeTJArrayBody(body: string, decodeLiteral: (s: string) => string = collapseEscapes): string {
  let out = '';
  let m: RegExpExecArray | null;
  STRING_OPERAND_RE.lastIndex = 0;
  while ((m = STRING_OPERAND_RE.exec(body)) !== null) {
    out += m[1] !== undefined ? decodeLiteral(m[1]) : decodeHexString(m[2] ?? '');
  }
  return out;
}

// Classifies a BDC/BMC occurrence's tag name and (for BDC) its own /MCID,
// in one pass, for stripNestedMarkedContent below. `(?:<<...>>\s*)?` is
// optional: a BDC's properties operand can be a named /Resources/Properties
// reference instead of an inline dict (the same documented, accepted gap as
// BDC_PROPS_RE above -- this falls back to classifying it as a plain
// untagged wrapper, same conservative default this file already uses
// elsewhere for a shape it can't fully resolve). `s` (dotAll) for the same
// raw-CR/LF reason as the regexes above (a tag name is never split across a
// line this way in practice, but the properties dict it may carry can be).
const TAG_BDC_BMC_RE = /\/([^\s/<>()[\]]+)\s*(?:<<((?:<[0-9A-Fa-f\s]*>|(?!>>).)*)>>\s*)?(BDC|BMC)\b/gs;

/**
 * Removes every NESTED marked-content region that's either tagged
 * /Artifact or carries its own /MCID (depth-tracked so an inner span's own
 * nested EMC never prematurely closes an outer one) from `body` -- leaving
 * only the content directly inside the OUTER mcid's own span, not anything
 * belonging to a nested child struct element or Artifact instead. Mirrors
 * measure.py's own _state() exactly: an /Artifact anywhere in the open
 * stack excludes unconditionally (even one nested inside a real MCID);
 * otherwise, the innermost MCID-bearing entry claims the content; a nested
 * BDC/BMC with NEITHER (a plain /OC, or a /Span carrying only /ActualText
 * with no /MCID of its own) is transparent -- it opens and closes on the
 * stack like anything else, but doesn't change who owns the content inside
 * it, which keeps falling through to whatever (real MCID or none) is
 * further down.
 *
 * Real bug this closes, 2026-11-25: without ANY exclusion at all, a Figure
 * whose own drawable content is ENTIRELY nested inside e.g. an /Artifact
 * BMC read as "has content" to the two functions below, when nothing is
 * actually exposed as the Figure's own. Confirmed live: T4's own page-90
 * Figure (MCID 8) opens, then immediately opens a nested `/Artifact BMC`
 * whose matching EMC doesn't appear until AFTER a real image Do and a
 * page's worth of vector-art strokes -- every bit of that drawing is
 * Artifact content, correctly excluded by measure.py's figures_content_empty
 * metric, but NOT excluded by mcidHasImageOrVectorContent/extractMcidText
 * before that first fix -- so alt text dispatch (ai-analysis.service.ts)
 * saw "real content" and sent it to vision, which duly hallucinated a
 * description for a region with nothing actually exposed to describe.
 *
 * Second real bug this closes, 2026-12-19 (same trial document as the
 * dotAll/bracket fixes above, found by sweepEmptyStructuralLeaves's own
 * validation): excluding EVERY nested BDC/BMC unconditionally -- the
 * original, cruder version of this function -- wrongly excluded a
 * /Span<</ActualText<...>>> wrapper with NO /MCID of its own, discarding
 * real drawn text (a sentence with no other struct element to belong to)
 * that had nowhere else to go, making the ENCLOSING LBody/P read as empty
 * and get wrongly removed.
 * measure.py's own _state() never excludes for a wrapper like that
 * (reversed(stack) skips straight past a non-int "other" entry to the
 * nearest real MCID underneath) -- this now matches it exactly instead of
 * excluding every nested tag on sight.
 */
/** Every literal-string (`(...)`), hex-string (`<...>`), and comment
 *  (`%`-to-EOL) span in `body` -- displayed TEXT or a comment, never a
 *  real operator -- so a BDC/BMC/EMC-shaped run of characters occurring
 *  inside one (e.g. displayed text literally reading "/Artifact BMC") can
 *  be told apart from a real operator by stripNestedMarkedContent below.
 *  Same manual-scan discipline as findMcidContentSpan/blankStringOperands
 *  above: balanced parens with backslash-escape awareness, `<<` passed
 *  through untouched (a dict open, not a hex string -- treating its
 *  second `<` as its own hex-string open, the way a naive port of
 *  findMcidContentSpan's own `<` check would, walks to the wrong `>` and
 *  corrupts everything after), `%` to end of line. Confirmed real and
 *  destructive for the literal-string case: `(/Artifact BMC) Tj` --
 *  ordinary displayed text, not an operator -- was misread as a real
 *  nested Artifact BMC, which then had its surrounding real text wrongly
 *  excluded (Codex review, PR #1086).
 *  Deliberately does NOT treat a `/name` token as a skippable span the
 *  same way -- a name token is often the START of a REAL tag match
 *  (`/Artifact ... BDC`), and TAG_BDC_BMC_RE's own match for that real tag
 *  begins at the same position a name-token span would cover; skipping it
 *  here would make tagSkip below discard the real tag match outright.
 *  The one real gap a name token creates (a resource name exactly spelled
 *  "BDC"/"BMC"/"EMC", e.g. a font named /EMC, which MARKED_CONTENT_OPEN_
 *  CLOSE_RE's bare \b...\b match can't tell from the real operator since
 *  "/" is as much a non-word character as whitespace) is fixed at the
 *  point of that match instead -- see stripNestedMarkedContent's own
 *  comment and findMcidContentSpan's identical `/` handling. */
function nonOperatorSpans(body: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '(') {
      const start = i;
      let depth = 1;
      i++;
      while (i < body.length && depth > 0) {
        const d = body[i];
        if (d === '\\') { i += 2; continue; }
        if (d === '(') depth++;
        else if (d === ')') depth--;
        i++;
      }
      spans.push([start, i]);
      continue;
    }
    if (c === '<' && body[i + 1] !== '<') {
      const start = i;
      const end = body.indexOf('>', i + 1);
      i = end < 0 ? body.length : end + 1;
      spans.push([start, i]);
      continue;
    }
    if (c === '<') {
      i += 2; // dict open `<<` -- not a span, just pass both chars
      continue;
    }
    if (c === '%') {
      const start = i;
      while (i < body.length && body[i] !== '\n' && body[i] !== '\r') i++;
      spans.push([start, i]);
      continue;
    }
    i++;
  }
  return spans;
}

/** Stateful monotonic lookup into `spans` (as produced by
 *  nonOperatorSpans) -- correct only when called with non-decreasing
 *  `pos` across calls, true for both scans in stripNestedMarkedContent
 *  below (a global regex's own lastIndex only moves forward). O(matches +
 *  spans) total, not O(matches * spans). */
function makeSpanSkipper(spans: Array<[number, number]>): (pos: number) => boolean {
  let idx = 0;
  return (pos: number): boolean => {
    while (idx < spans.length && spans[idx][1] <= pos) idx++;
    return idx < spans.length && pos >= spans[idx][0] && pos < spans[idx][1];
  };
}

function stripNestedMarkedContent(body: string): string {
  const spans = nonOperatorSpans(body);

  const tagRe = new RegExp(TAG_BDC_BMC_RE.source, TAG_BDC_BMC_RE.flags);
  const classifyByEnd = new Map<number, 'artifact' | 'mcid' | 'other'>();
  const tagSkip = makeSpanSkipper(spans);
  let tm: RegExpExecArray | null;
  while ((tm = tagRe.exec(body)) !== null) {
    if (tagSkip(tm.index)) continue;
    const isArtifact = tm[1] === 'Artifact';
    const isMcid = !isArtifact && tm[3] === 'BDC' && tm[2] !== undefined && MCID_ATTR_RE.test(tm[2]);
    classifyByEnd.set(tm.index + tm[0].length, isArtifact ? 'artifact' : isMcid ? 'mcid' : 'other');
  }

  const re = new RegExp(MARKED_CONTENT_OPEN_CLOSE_RE.source, 'g');
  let out = '';
  let copyFrom = 0;
  const stack: Array<'artifact' | 'mcid' | 'other'> = [];
  let artifactDepth = 0;
  let mcidDepth = 0;
  const opSkip = makeSpanSkipper(spans);
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    if (opSkip(m.index)) continue;
    // A PDF name token (e.g. a font resource literally named "/EMC") makes
    // the bare \b(BDC|BMC|EMC)\b match indistinguishable from a real
    // operator -- "/" is as much a non-word character as whitespace, so
    // the leading \b is satisfied either way. Checked here, not via
    // nonOperatorSpans/tagSkip above: a name token is routinely the START
    // of a REAL tag match too (`/Artifact ... BDC`), so treating the whole
    // token as a skippable span the way a literal string or comment is
    // would make tagSkip discard that real tag's own match. Confirmed real
    // and destructive (Codex review, PR #1086): reproduced with a font
    // resource literally named /EMC closing a nested region early.
    if (body[m.index - 1] === '/') continue;
    if (m[1] === 'EMC') {
      const popped = stack.pop();
      // Only an EMC that actually CHANGES one of the counters (closing a
      // real artifact or mcid region) can mark a new resume point. Closing
      // a transparent 'other' wrapper while both counters are already 0
      // must NOT touch copyFrom -- content pending since the last real
      // transition (e.g. text drawn directly inside that 'other' wrapper,
      // with no mcid of its own) has to keep accumulating toward the next
      // flush, not be silently skipped over.
      if (popped === 'artifact') {
        artifactDepth--;
        if (artifactDepth === 0 && mcidDepth === 0) copyFrom = m.index + m[0].length;
      } else if (popped === 'mcid') {
        mcidDepth--;
        if (artifactDepth === 0 && mcidDepth === 0) copyFrom = m.index + m[0].length;
      }
    } else {
      const kind = classifyByEnd.get(m.index + m[0].length) ?? 'other';
      if (artifactDepth === 0 && mcidDepth === 0) {
        out += body.slice(copyFrom, m.index);
        copyFrom = m.index;
      }
      stack.push(kind);
      if (kind === 'artifact') artifactDepth++;
      else if (kind === 'mcid') mcidDepth++;
    }
  }
  if (artifactDepth === 0 && mcidDepth === 0) out += body.slice(copyFrom);
  return out;
}

/**
 * The span with its string operands blanked: literal strings (balanced
 * parentheses, backslash escapes) and hex strings. A show's TEXT can hold a
 * stand-alone "s", "S" or "f" that the operator test would otherwise read as
 * a paint operator. QC T4: 9 Figures of body-text prose read as having
 * vector content this way.
 */
function blankStringOperands(body: string): string {
  let out = '';
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '(') {
      let depth = 1;
      i++;
      while (i < body.length && depth > 0) {
        const d = body[i];
        if (d === '\\') i += 2;
        else { if (d === '(') depth++; else if (d === ')') depth--; i++; }
      }
      out += ' ';
    } else if (c === '<' && body[i + 1] !== '<') {
      const end = body.indexOf('>', i + 1);
      i = end < 0 ? body.length : end + 1;
      out += ' ';
    } else if (c === '<') {
      out += '<<';
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** True if `mcid`'s own span -- excluding anything nested inside a child
 *  struct element or Artifact (see stripNestedMarkedContent) -- contains
 *  an image/form XObject invocation (`Do`), inline image (`BI`), or a
 *  vector path-paint operator (fill, fill-even-odd, stroke,
 *  close-and-stroke, or the B/b variants that both fill and stroke) --
 *  i.e. it actually draws something, text aside. Doesn't distinguish
 *  image-Do from form-Do (measure.py's "image" vs "form" kinds) -- a
 *  caller needing that distinction inspects the XObject's own /Subtype
 *  directly, the way pdf-modifier.service.ts and
 *  image-extractor.service.ts already do for other purposes. */
export function mcidHasImageOrVectorContent(content: string, mcid: number): boolean {
  const span = findMcidContentSpan(content, mcid);
  if (!span) return false;
  return IMAGE_OR_VECTOR_OPERATOR_RE.test(blankStringOperands(stripNestedMarkedContent(content.slice(span.start, span.end))));
}

/** Every Tj/TJ/'/" text-show operand directly under `mcid`'s own span --
 *  excluding anything nested inside a child struct element or Artifact
 *  (see stripNestedMarkedContent) -- concatenated in source order
 *  (escapes collapsed to a space, not fully decoded -- callers doing
 *  more than a whitespace/pattern check on the result should extract
 *  their own copy with a real PDF string decoder). Empty string if the
 *  MCID has no span or no direct text-show operator at all. */
/**
 * A fingerprint of each MCID's marked-content span (its raw bytes, BDC to
 * EMC), or null for an MCID with no span. The audit stores it with a
 * whole-MCID link placement plan; the fixer recomputes it and declines when
 * a span changed in between (an earlier fix cut text out of it), so a
 * stale plan never moves text it was not made for.
 */
export function mcidSpanFingerprints(content: string, mcids: number[]): Array<string | null> {
  return mcids.map((m) => {
    const span = findMcidContentSpan(content, m);
    if (!span) return null;
    let h = 0x811c9dc5;
    for (let i = span.start; i < span.end; i++) {
      h ^= content.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return `${span.end - span.start}:${h.toString(16)}`;
  });
}

/**
 * The text an MCID's own content shows. `decodeLiteral` decodes each literal
 * string's backslash escapes; the default only collapses them (enough for
 * the whitespace/pattern checks most callers make). A caller that reads the
 * wording itself can pass a full decoder.
 */
export function extractMcidText(content: string, mcid: number, decodeLiteral: (s: string) => string = collapseEscapes): string {
  const span = findMcidContentSpan(content, mcid);
  if (!span) return '';
  const body = stripNestedMarkedContent(content.slice(span.start, span.end));
  let out = '';
  let m: RegExpExecArray | null;
  TEXT_SHOW_RE.lastIndex = 0;
  while ((m = TEXT_SHOW_RE.exec(body)) !== null) {
    if (m[1] !== undefined) out += decodeLiteral(m[1]);
    else if (m[2] !== undefined) out += decodeHexString(m[2]);
    else out += decodeTJArrayBody(m[3] ?? '', decodeLiteral);
  }
  return out;
}

/** A kern of at least this much (thousandths of an em, as a negative TJ number) reads as a word gap. */
export const TJ_WORD_GAP_THOUSANDTHS = 250;
// A glyph's advance is guessed at half an em; a forward Td past the previous
// run's guessed width by more than a quarter em reads as a word gap.
const GUESSED_GLYPH_ADVANCE_EM = 0.5;
const FORWARD_GAP_EM = 0.25;
// A rise or drop of at most this much (with no jump past the previous run)
// is a sub- or superscript ("H2O"), not a new line.
const SCRIPT_SHIFT_EM = 0.6;

/**
 * Decodes one string operand as the tokenizer gives it: `raw` keeps its
 * delimiters, `(...)` for a literal (kind 's') and `<...>` for hex (kind 'h').
 */
export type ShownStringDecoder = (raw: string, kind: 's' | 'h') => string;

/**
 * The text shown in `source` (or in `range` of it), joined the way it reads:
 * a space where the text moves to a new line or block (BT, Tm, T*, ' and ",
 * Td/TD back, or down or up by more than a script's shift), where a Td
 * jumps forward further than the previous run's guessed width, and where a TJ kern opens a gap of
 * TJ_WORD_GAP_THOUSANDTHS or more. Pieces of one word split for kerning
 * stay together. extractMcidText concatenates every piece with nothing
 * between, so labels set on separate lines ran together as one word, and a
 * reader that spaced every TJ piece split kerned words apart; alt text
 * grounded in a Figure's own text needs neither. No font metrics are read,
 * so a forward jump is judged against a guessed advance.
 */
export function joinShownText(
  source: string,
  decode: ShownStringDecoder,
  options?: {
    range?: { start: number; end: number };
    tokens?: ReadonlyArray<{ t: string; v: string; start: number; end: number }>;
    /** The font size in force where `source` (or `range`) starts, when set before it. */
    fontSize?: number;
  },
): string {
  // An inline image's binary data is blanked first, so it can't swallow the
  // text after it into a string; `options.tokens` must be tokenized the same
  // way. Comments are not operands.
  const tokens = (options?.tokens ?? tokenize(blankInlineImageData(source))).filter((tk) => tk.t !== 'c');
  const range = options?.range;
  let out = '';
  let breakPending = false;
  let runChars = 0;
  // The font set before the range (a Tf ahead of the MCID's BDC) still sizes its text.
  let fontSize = options?.fontSize ?? (range ? fontSizeBefore(tokens, range.start) : null) ?? 1;
  const operands: Array<{ t: string; v: string }> = [];
  // The array being read, and the last one closed (a TJ's operand).
  let array: Array<{ t: string; v: string }> | null = null;
  let closedArray: Array<{ t: string; v: string }> | null = null;

  const append = (text: string): void => {
    if (text.length === 0) return;
    if (breakPending && out.length > 0 && !/\s$/.test(out) && !/^\s/.test(text)) out += ' ';
    breakPending = false;
    out += text;
    runChars += text.length;
  };
  const gap = (): void => {
    if (out.length > 0 && !/\s$/.test(out)) breakPending = true;
  };
  const decodeOperand = (tk: { t: string; v: string }): string => (tk.t === 's' || tk.t === 'h' ? decode(tk.v, tk.t) : '');
  const numberAt = (fromEnd: number): number => {
    const tk = operands[operands.length - fromEnd];
    return tk && tk.t === 'n' ? parseFloat(tk.v) : NaN;
  };

  for (const tk of tokens) {
    if (range && (tk.start < range.start || tk.start >= range.end)) continue;
    if (array) {
      if (tk.t === ']') { closedArray = array; array = null; operands.push({ t: 'array', v: '' }); continue; }
      array.push(tk);
      continue;
    }
    if (tk.t === '[') { array = []; continue; }
    if (tk.t !== 'op') { operands.push(tk); continue; }
    switch (tk.v) {
      case 'Tf': {
        const size = Math.abs(numberAt(1));
        if (size > 0) fontSize = size;
        break;
      }
      case 'BT': case 'ET': case 'Tm': case 'T*':
        gap(); runChars = 0;
        break;
      case 'Td': case 'TD': {
        const tx = numberAt(2);
        const ty = numberAt(1);
        const guessedRun = (runChars * GUESSED_GLYPH_ADVANCE_EM + FORWARD_GAP_EM) * fontSize;
        if (!Number.isFinite(tx) || !Number.isFinite(ty) || tx < 0 || tx > guessedRun || Math.abs(ty) > SCRIPT_SHIFT_EM * fontSize) gap();
        runChars = 0;
        break;
      }
      case 'Tj': {
        const s = operands[operands.length - 1];
        if (s) append(decodeOperand(s));
        break;
      }
      case "'": case '"': {
        gap(); runChars = 0;
        const s = operands[operands.length - 1];
        if (s) append(decodeOperand(s));
        break;
      }
      case 'TJ': {
        for (const item of closedArray ?? []) {
          if (item.t === 'n') {
            if (parseFloat(item.v) <= -TJ_WORD_GAP_THOUSANDTHS) gap();
          } else {
            append(decodeOperand(item));
          }
        }
        break;
      }
      default: break;
    }
    operands.length = 0;
    closedArray = null;
  }
  return out;
}

/**
 * The size of the last font set (Tf) before `offset`, or null when none is.
 * Comments must already be left out of `tokens`.
 */
export function fontSizeBefore(tokens: ReadonlyArray<{ t: string; v: string; start: number }>, offset: number): number | null {
  let size: number | null = null;
  for (let k = 1; k < tokens.length && tokens[k].start < offset; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op' || tk.v !== 'Tf' || tokens[k - 1].t !== 'n') continue;
    const s = Math.abs(parseFloat(tokens[k - 1].v));
    if (s > 0) size = s;
  }
  return size;
}

/**
 * The text an MCID's own content shows (nested Artifacts and child MCIDs
 * left out, as extractMcidText does), joined the way it reads
 * (joinShownText), sized by the font set before its BDC when it sets none
 * itself. For alt text grounded in a Figure's own text; extractMcidText
 * stays the raw concatenation its other callers compare.
 */
export function extractMcidReadableText(content: string, mcid: number, decodeLiteral: (s: string) => string = collapseEscapes): string {
  const span = findMcidContentSpan(content, mcid);
  if (!span) return '';
  const body = stripNestedMarkedContent(content.slice(span.start, span.end));
  const before = tokenize(blankInlineImageData(content.slice(0, span.start))).filter((tk) => tk.t !== 'c');
  const fontSize = fontSizeBefore(before, span.start) ?? undefined;
  return joinShownText(body, (raw, kind) => (kind === 's' ? decodeLiteral(raw.slice(1, -1)) : decodeHexString(raw.slice(1, -1))), { fontSize });
}

/**
 * True if `mcid`'s own marked-content span (BDC..EMC, nested spans
 * included) draws or says ANYTHING -- image/vector/form content
 * (mcidHasImageOrVectorContent) or non-whitespace text
 * (extractMcidText) -- as opposed to being a placeholder with nothing
 * under it at all. The ONLY caller-visible "has content" question;
 * distinguishing text-only from image/vector (needed e.g. to decide
 * whether vision or grounded-text alt-drafting applies) is the
 * caller's own job via the two functions above, not this one.
 */
// PDF32000-1:2008 7.8.3.2 (Table 320): a BDC's own properties operand can be
// a NAME (resolved via the page's own /Resources /Properties dict), not
// only an inline dict -- e.g. `/P /P0 BDC`. BDC_PROPS_RE above only ever
// recognizes the inline-dict form (its own header comment already
// documents this as an accepted gap for its ORIGINAL, non-destructive
// callers). findMcidContentSpan/findBdcTagSpanForMcid can't locate a span
// for an MCID opened this way at all -- indistinguishable here from the
// MCID genuinely not existing. No `g` flag: used with a stateless `.test()`
// per call below, never advancing between calls the way a global regex's
// own lastIndex would.
const NAMED_PROPS_BDC_RE = /\/[^\s/<>()[\]]+\s+\/[^\s/<>()[\]]+\s+BDC\b/;

/**
 * True if `content` (a whole page's own content stream) has ANY named-
 * property-list BDC anywhere in it -- see NAMED_PROPS_BDC_RE's own comment.
 * Deliberately page-wide, NOT per-MCID: this reader has no way to tell
 * which MCID (if any) a named-property BDC it can't resolve at all belongs
 * to. A caller choosing to treat that as "this page is ambiguous, don't
 * trust an empty reading from it" makes that call explicitly, at the
 * caller's own scope -- this is NOT baked into mcidHasDrawableContent
 * itself (a PRIOR version of this fix put it there; claude-review, PR
 * #1086, correctly flagged that as changing the answer for every OTHER
 * caller of that shared function too -- struct-tree-builder's tagging-time
 * guard and alt-text dispatch among them -- most of which have nothing to
 * do with removing content and shouldn't have their own behavior silently
 * widened by a destructive caller's own needs).
 */
export function pageHasNamedPropertyListBdc(content: string): boolean {
  return NAMED_PROPS_BDC_RE.test(content);
}

/**
 * True if `body` contains a literal string with its own nested, balanced,
 * unescaped parentheses -- e.g. `(Real (nested) text)`, legal per
 * PDF32000-1:2008 7.3.4.2 (only UNBALANCED parens need escaping). Neither
 * STRING_OPERAND_RE nor TEXT_SHOW_RE's own literal-string alternative can
 * express unbounded nesting depth (not a regular-language feature) --
 * `[^()\\]` simply can't consume the inner `(`, so the captured group stops
 * short and the required closing `)` is never found where expected, same
 * "whole operand silently fails to match" shape as the dotAll/bracket bugs
 * above. Scoped to whatever span the caller passes (an MCID's own content,
 * never a whole page) -- unlike NAMED_PROPS_BDC_RE's necessarily page-wide
 * default above, this one doesn't need to be: nesting is a property of the
 * TEXT itself, so checking only the specific span in question is already
 * exactly as precise as this reader can be.
 */
function hasNestedLiteralString(body: string): boolean {
  let i = 0;
  while (i < body.length) {
    const c = body[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '(') {
      let depth = 1;
      i++;
      while (i < body.length && depth > 0) {
        const d = body[i];
        if (d === '\\') { i += 2; continue; }
        if (d === '(') return true; // nested, balanced '(' before this string's own close
        if (d === ')') depth--;
        i++;
      }
      continue;
    }
    i++;
  }
  return false;
}

export function mcidHasDrawableContent(content: string, mcid: number): boolean {
  if (mcidHasImageOrVectorContent(content, mcid)) return true;
  if (extractMcidText(content, mcid).trim().length > 0) return true;
  // Can't tell a genuinely empty MCID from one whose real text is there but
  // unreadable by this regex-based extractor because of its own nested
  // parentheses. Confirmed real and destructive via sweepEmptyStructuralLeaves
  // (Codex review, PR #1086): a leaf like this reads as having no text at
  // all and gets removed.
  const span = findMcidContentSpan(content, mcid);
  if (span && hasNestedLiteralString(stripNestedMarkedContent(content.slice(span.start, span.end)))) return true;
  return false;
}

// A job/author/figure-code production slug -- 3+ slash-delimited tokens,
// each a short run of letters/digits/dots/hyphens with no internal space
// (a real sentence or label always has at least one space-separated
// multi-word segment; a production stamp like
// "X1234/Smith/A01.01/123456/ab-R2" never does). Deliberately
// conservative (3+ segments, not 2+) to avoid matching a genuine two-part
// reference like "Figure/3.2" or a URL-shaped caption.
const PRODUCTION_STAMP_RE = /^[A-Za-z0-9.-]+(?:\/[A-Za-z0-9.-]+){2,}$/;

/** True if `text` (already collapsed/trimmed by the caller, e.g. via
 *  extractMcidText) looks like an InDesign-style internal production
 *  stamp (job/author/figure-code slug) rather than reader-facing content
 *  -- see PRODUCTION_STAMP_RE's own comment for the exact shape and why
 *  it's safe against real captions/references. */
export function looksLikeProductionStamp(text: string): boolean {
  return PRODUCTION_STAMP_RE.test(text.trim());
}

/**
 * Rewrites `mcid`'s own opening `/TagName [<<props>>] BDC` to a bare
 * `/Artifact BMC` -- same retag findBdcTagSpanForMcid's own doc comment
 * already anticipated (no properties dict, no MCID, so the matching EMC
 * still closes it correctly with no further change needed there). Used
 * to demote a zone struct-tree-builder.ts decides NOT to keep as a
 * struct element (no real content, or a production-stamp-only text run)
 * from tagged content to artifact, so its MCID doesn't dangle unclaimed
 * in the content stream once no struct element references it. Returns
 * the unmodified content, and false, if no BDC opens exactly this MCID.
 */
export function retagMcidToArtifact(content: string, mcid: number): { content: string; retagged: boolean } {
  const tag = findBdcTagSpanForMcid(content, mcid);
  if (!tag) return { content, retagged: false };
  return { content: content.slice(0, tag.start) + '/Artifact BMC' + content.slice(tag.end), retagged: true };
}
