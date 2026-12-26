/**
 * Whether a page's marked-content operators balance: every BMC/BDC closed by
 * an EMC, and no EMC without an open sequence (PDF32000-1:2008 §14.6).
 *
 * An unclosed sequence is the worst content-stream defect a fix can leave:
 * an Artifact that never closes hides everything after it on the page from
 * assistive technology. So every fix's content write is checked
 * (pdf-content-stream-io.ts's writePageContent refuses a write that leaves a
 * page less balanced than it was), and the audit reports any page that is
 * unbalanced (pdf-structure.validator.ts, MARKED-CONTENT-UNBALANCED).
 *
 * Operators are read with the shared content-stream tokenizer, so a `BDC`
 * inside a string literal is never counted, and an inline image's data is
 * skipped before it is tokenized (see tokensSkippingInlineImageData). Nor
 * is a keyword inside a dictionary (`<< ... >>`) counted: a dictionary
 * holds no operators, and a reader does not act on one there. That is the
 * shape a fix produced by inserting EMC inside a property list
 * (`<< ... /NinjaBackplate true EMC >> BDC`): the EMC closes nothing, so the
 * enclosing Artifact stays open.
 */

import { tokenize } from '../zone-extractor/seam-c/content-stream';

export interface MarkedContentBalance {
  /** BMC and BDC operators. */
  opens: number;
  /** EMC operators. */
  closes: number;
  /** Sequences still open at the end of the stream. */
  unclosed: number;
  /** EMC operators met with no sequence open. */
  strayCloses: number;
}

/** Unclosed sequences plus stray EMCs: 0 for a balanced stream. */
export function imbalanceOf(balance: MarkedContentBalance): number {
  return balance.unclosed + balance.strayCloses;
}

/**
 * An inline image's end: a white-space byte, `EI`, then white space or the
 * end of the stream. PDF white space (PDF32000-1:2008 §7.2.2, Table 1) is NUL,
 * HT, LF, FF, CR and SP; JavaScript's \s leaves out NUL and takes in
 * characters PDF does not.
 */
const INLINE_IMAGE_END = /[\x00\t\n\f\r ]EI(?=[\x00\t\n\f\r ]|$)/g;

/** The bare keywords an inline-image dictionary may hold, which tokenize() may read as operators. */
const DICT_KEYWORDS: ReadonlySet<string> = new Set(['true', 'false', 'null']);

/** What ends an operator token, as the tokenizer reads it: PDF white space or a delimiter. */
const TOKEN_END: ReadonlySet<string | undefined> = new Set([' ', '\t', '\r', '\n', '\f', '\0', '(', ')', '<', '>', '[', ']', '{', '}', '/', '%', undefined]);

/**
 * The stream's tokens with every inline image's data left out. The data
 * (between `ID` and `EI`) is binary: a `(` or `<` in it would make the
 * tokenizer read the rest of the page as one string, so the stream is
 * tokenized up to each `ID`, the data is skipped in the source, and
 * tokenizing resumes at its `EI` -- as contrast-content-stream.ts does. EI is
 * a white-space byte, `EI`, then white space or the end of the stream
 * (PDF32000-1:2008 §8.9.7, see INLINE_IMAGE_END); data holding that exact
 * sequence is ambiguous in every reader.
 *
 * Each pass tokenizes only up to the next place `ID` could be (and the
 * window doubles while no inline image is found there), never the whole rest
 * of the stream, so a page with many inline images stays linear to read. A
 * token is the same read from any cut that doesn't split it, so the last
 * token of a pass, which a cut may split, is read again in the next pass.
 */
function tokensSkippingInlineImageData(
  content: string,
  dataRanges?: Array<[number, number]>,
): Array<ReturnType<typeof tokenize>[number]> {
  const out: Array<ReturnType<typeof tokenize>[number]> = [];
  const n = content.length;
  let base = 0;
  let lastOp: string | null = null;
  // The least a pass reads past `base`: 0 after progress, doubling while a pass makes none.
  let window = 0;
  for (;;) {
    const id = content.indexOf('ID', Math.max(base, base + window - 2));
    const cut = id === -1 ? n : id + 2;
    const whole = cut >= n;
    const part = tokenize(content.slice(base, cut));
    let resumeAt: number | null = null;
    let consumedTo = base;
    for (let i = 0; i < part.length; i++) {
      const tk = part[i];
      const isId = tk.t === 'op' && tk.v === 'ID' && lastOp === 'BI';
      // The cut may split the pass's last token (a string, name or comment
      // running past it, or `ID` running on as `IDX`): it is read again in
      // the next pass, unless it is an `ID` that ends at the cut.
      if (!whole && i === part.length - 1 && !(isId && TOKEN_END.has(content[cut]))) break;
      out.push({ ...tk, start: tk.start + base, end: tk.end + base });
      consumedTo = tk.end + base;
      if (tk.t !== 'op' || DICT_KEYWORDS.has(tk.v)) continue;
      if (isId) {
        // The data starts after the single white-space byte that ends ID.
        const dataStart = base + tk.end + 1;
        // Searched in place from dataStart (lastIndex), never on a copy of
        // the rest of the stream, so many inline images stay linear to find.
        INLINE_IMAGE_END.lastIndex = dataStart;
        const ei = INLINE_IMAGE_END.exec(content);
        if (!ei) { // unterminated: nothing after ID is content
          dataRanges?.push([Math.min(dataStart, n), n]);
          return out;
        }
        const eiStart = ei.index + 1;
        dataRanges?.push([dataStart, eiStart]);
        out.push({ t: 'op', v: 'EI', start: eiStart, end: eiStart + 2 });
        resumeAt = eiStart + 2;
        break;
      }
      lastOp = tk.v;
    }
    if (resumeAt !== null) {
      base = resumeAt;
      lastOp = null;
      window = 0;
    } else if (whole) {
      return out;
    } else if (consumedTo > base) {
      base = consumedTo;
      window = 0;
    } else {
      window = Math.max(64, 2 * (cut - base));
    }
  }
}

/**
 * `content` with every inline image's data (from the white-space byte after
 * `ID` up to `EI`, found as tokensSkippingInlineImageData finds it, NUL
 * included as white space) replaced by spaces of the same length. Every
 * offset stays where it was, and nothing in the binary data (a `(`, `<` or
 * `%`) can join later operators into a string or comment when the result is
 * tokenized. An unterminated image's data runs to the end of the stream.
 */
export function blankInlineImageData(content: string): string {
  if (!content.includes('ID')) return content;
  const ranges: Array<[number, number]> = [];
  tokensSkippingInlineImageData(content, ranges);
  if (ranges.length === 0) return content;
  let out = '';
  let at = 0;
  for (const [start, end] of ranges) {
    out += content.slice(at, start) + ' '.repeat(end - start);
    at = end;
  }
  return out + content.slice(at);
}

export function markedContentBalance(content: string): MarkedContentBalance {
  const tokens = tokensSkippingInlineImageData(content);
  let opens = 0;
  let closes = 0;
  let depth = 0;
  let strayCloses = 0;
  let dictDepth = 0;
  for (const tk of tokens) {
    if (tk.t === '<<') { dictDepth++; continue; }
    if (tk.t === '>>') { if (dictDepth > 0) dictDepth--; continue; }
    if (tk.t !== 'op' || dictDepth > 0) continue;
    if (tk.v === 'BMC' || tk.v === 'BDC') {
      opens++;
      depth++;
    } else if (tk.v === 'EMC') {
      closes++;
      if (depth > 0) depth--;
      else strayCloses++;
    }
  }
  return { opens, closes, unclosed: depth, strayCloses };
}

/** The marker every refused write's reason starts with. */
export const MARKED_CONTENT_IMBALANCE_MARKER = 'Marked content left unbalanced';

/** The audit code for a page whose marked content does not balance. */
export const MARKED_CONTENT_UNBALANCED_CODE = 'MARKED-CONTENT-UNBALANCED';

/**
 * Thrown by writePageContent when a write would leave a page's marked
 * content less balanced than it already was. Nothing is written.
 */
export class MarkedContentImbalanceError extends Error {
  constructor(
    readonly pageNumber: number,
    readonly before: MarkedContentBalance,
    readonly after: MarkedContentBalance,
  ) {
    super(
      `${MARKED_CONTENT_IMBALANCE_MARKER} on page ${pageNumber}: ` +
        `${describe(after)} after the fix, ${describe(before)} before it; the fix was rolled back on this page`,
    );
    this.name = 'MarkedContentImbalanceError';
  }
}

function describe(b: MarkedContentBalance): string {
  if (imbalanceOf(b) === 0) return 'balanced';
  const parts: string[] = [];
  if (b.unclosed > 0) parts.push(`${b.unclosed} sequence(s) never closed`);
  if (b.strayCloses > 0) parts.push(`${b.strayCloses} EMC(s) with nothing open`);
  return parts.join(', ');
}

export interface ImbalanceRefusal {
  pageNumber: number;
  reason: string;
}

/** Every write refused per document, in order; see takeImbalanceRefusals. */
const refusalsByDoc = new WeakMap<object, ImbalanceRefusal[]>();

export function recordImbalanceRefusal(doc: object, refusal: ImbalanceRefusal): void {
  const list = refusalsByDoc.get(doc);
  if (list) list.push(refusal);
  else refusalsByDoc.set(doc, [refusal]);
}

/** How many refusals the document has recorded so far: pass it to refusalsSince. */
export function refusalMark(doc: object): number {
  return refusalsByDoc.get(doc)?.length ?? 0;
}

/**
 * The refusals recorded since `mark` (from refusalMark), optionally only on
 * one page. A fix that catches the write's error and goes on is still caught
 * here.
 */
export function refusalsSince(doc: object, mark: number, pageNumber?: number): ImbalanceRefusal[] {
  const list = refusalsByDoc.get(doc) ?? [];
  return list.slice(mark).filter((r) => pageNumber === undefined || r.pageNumber === pageNumber);
}
