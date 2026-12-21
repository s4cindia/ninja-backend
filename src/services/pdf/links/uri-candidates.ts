/**
 * Printed web addresses on a page, as link candidates.
 *
 * Pure: page lines in (see page-lines.ts), candidates out. Each candidate
 * has one fragment per printed line (a wrapped address has 2-4), the target
 * URL, and a confidence:
 *
 *   auto      the address is complete as printed (ends mid-line; ends a
 *             line that is followed by a new reference entry or a
 *             capitalised word; ends in a letter or digit before a line
 *             starting with a capital; or is the last line of the page and
 *             the next page starts a new reference entry), or it is a DOI
 *             joined over its wrap that passes every DOI join check below,
 *             or a web address joined over one wrap that passes the web
 *             join checks (see webJoinCheck);
 *   guidance  anything else: any other joined address, a DOI join that
 *             fails a check, a line end followed by lower-case or other
 *             text, the last line of a column or page with no new entry
 *             after it, or text drawn rotated or skewed (its rectangle
 *             would miss the glyphs).
 *
 * A wrong link is worse than none, so every rule that is not measured to be
 * exact sends the candidate to guidance with its reason.
 */

import { PageLine, PageText, rangeLaidOut, rangeRect, spanAt, textOccurrence } from './page-lines';

export type LinkConfidence = 'auto' | 'guidance';

export interface UriFragment {
  line: number;
  start: number;
  end: number;
  text: string;
  /** PDF user space [x0, y0, x1, y1]. */
  rect: [number, number, number, number];
  mcid: number | null;
  /** This text's occurrence index on the page, in content-stream order, and how many there are. */
  ordinal: number;
  occurrences: number;
}

export interface UriCandidate {
  url: string;
  isDoi: boolean;
  fragments: UriFragment[];
  confidence: LinkConfidence;
  reason: string;
  /** Stable per page: target URL plus its ordinal among same-URL candidates. */
  key: string;
}

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s)\]}>"'<]+/gi;
const TRAILING_PUNCT_RE = /[.,;:]+$/;
const MIN_URL_LENGTH = 10;
const DOMAIN_RE = /[a-z0-9-]\.[a-z]{2,}/i;
const CONTINUATION_CHARS_RE = /^[A-Za-z0-9/._\-?=&%#~:+]+$/;
const URL_PUNCT_RE = /[/._\-=?&%]/;
const MAX_JOIN_LINES = 3;

const DOI_HOST_RE = /^(?:https?:\/\/)?(?:dx\.)?doi\.org\//i;
/** DOI name syntax: directory indicator 10, a registrant code of 4-9 digits (optionally with dotted sub-parts), a slash, a suffix. */
const DOI_NAME_RE = /^10\.\d{4,9}(?:\.\d+)*\/\S+$/;

/** "Surname," or "Surname-Surname," -- the start of a reference entry. */
const ENTRY_START_RE = /^[A-Z][A-Za-zÀ-ɏ'’-]+(?:[ -][A-Z][A-Za-zÀ-ɏ'’-]+)*,/;
const CAPITALISED_WORD_RE = /^[A-Z][a-zß-ɏ]/;

const URL_CHAR_RE = /[^\s)\]}>"'<]/;
/** A closing bracket then sentence punctuation at the end of a continuation line, e.g. ")." */
const CLOSING_TAIL_RE = /[)\]][.,;:)\]]*$/;
/** An address ending its line in a letter or digit, not at a break point such as "/", "." or "-". */
const ENDS_IN_WORD_CHAR_RE = /[A-Za-z0-9]$/;
const STARTS_UPPER_RE = /^[A-Z]/;
/** A first word holding a character only addresses use (%, /, =, &, ?, #): the address carries on into it. */
const ADDRESS_ONLY_CHAR_WORD_RE = /^\S*[%/=&?#]/;
/** "www." followed by a host with no further dot: the TLD is missing, so the address was cut. */
const WWW_WITHOUT_TLD_RE = /^(?:https?:\/\/)?www\.[^./?#]+(?:[/?#]|$)/i;
/** An address ending in a percent-escape (or part of one) is cut mid-encoding. */
const ENDS_IN_PERCENT_ESCAPE_RE = /%[0-9A-Fa-f]{0,2}$/;

/**
 * URL_RE stops at ")" so a closing parenthesis after an address is not
 * taken into it. DOIs and some paths contain balanced parentheses, e.g.
 * 10.1016/S0000-0000(20)00000-0; extend the match through each ")" that
 * closes an "(" inside it.
 */
export function extendBalancedParens(text: string, start: number, end: number): number {
  let e = end;
  for (;;) {
    const s = text.slice(start, e);
    const open = (s.match(/\(/g) ?? []).length;
    const close = (s.match(/\)/g) ?? []).length;
    if (open <= close || text[e] !== ')') return e;
    e++;
    while (e < text.length && URL_CHAR_RE.test(text[e])) e++;
  }
}

/**
 * After a join, the next line must clearly start something new (a
 * reference entry or a capitalised word) in the same column. Otherwise the
 * address may continue past what was joined (a further line without URL
 * punctuation, the next column or page) and the join is not trusted.
 */
export function joinEndCheck(lines: PageLine[], lastIndex: number, column: number): string | null {
  const n = lines[lastIndex + 1];
  if (!n || n.column !== column) return 'doi-join-at-column-end';
  const first = n.text.trimStart();
  // A first word holding an address-only character is more of the address
  // (e.g. "Next/section"), however it is capitalised.
  if (ADDRESS_ONLY_CHAR_WORD_RE.test(first)) return 'doi-join-unclear-end';
  if (ENTRY_START_RE.test(first) || CAPITALISED_WORD_RE.test(first)) return null;
  return 'doi-join-unclear-end';
}

export function isDoiUrl(url: string): boolean {
  return DOI_HOST_RE.test(url);
}

/**
 * The whole next line as one URL continuation token, or null.
 *
 * `closed` is set when the token is followed by a closing bracket and then
 * sentence punctuation, e.g. "path/)." -- the bracket ends the address. The
 * caller accepts such a token only when the address opened with "(" right
 * before it, so a bracket that belongs to the address is never cut off.
 */
export function continuationToken(line: PageLine | undefined): { text: string; start: number; closed: boolean } | null {
  if (!line) return null;
  const t = line.text.trim();
  if (!t || /\s/.test(t)) return null;
  let f = t.replace(/[,;:)\]]+$/, '');
  let closed = false;
  if ((!f || !CONTINUATION_CHARS_RE.test(f)) && CLOSING_TAIL_RE.test(t)) {
    f = t.replace(CLOSING_TAIL_RE, '');
    closed = true;
  }
  if (!f || !CONTINUATION_CHARS_RE.test(f)) return null;
  if (/^(?:https?:|www\.)/i.test(f)) return null;
  if (!URL_PUNCT_RE.test(f.replace(/\.$/, ''))) return null;
  return { text: f, start: line.text.indexOf(t), closed };
}

/** True when the address at `start` is opened by "(" right before it. */
export function openedByParen(line: PageLine, start: number): boolean {
  return line.text.slice(0, start).trimEnd().endsWith('(');
}

/**
 * The web (non-DOI) join rule: a join is auto only when it can be read one
 * way. Exactly one continuation line; the first line breaks right after
 * "/" or "." (a break at "-" may be a typesetter's hyphen, and a break
 * between letters is not where addresses are wrapped); and the end is
 * confirmed, by a closing ")" that matches a "(" before the address or by
 * the next line clearly starting something new (joinEndCheck).
 */
export function webJoinCheck(first: string, pieces: number, closedByParen: boolean, endFail: string | null): string | null {
  if (pieces !== 1) return 'web-join-needs-review';
  if (!/[/.]$/.test(first)) return 'web-join-needs-review';
  if (!closedByParen && endFail) return 'web-join-unclear-end';
  return null;
}

/**
 * The DOI join rule. A joined DOI is auto only when every check passes;
 * otherwise the candidate goes to guidance with the failing check as its
 * reason. See the PR description for the measured cases behind each check.
 */
export function checkDoiJoin(url: string, pieces: string[]): string | null {
  const name = url.replace(DOI_HOST_RE, '');
  if (!DOI_NAME_RE.test(name)) return 'doi-join-bad-syntax';
  return pieces.length > 0 ? null : 'doi-join-bad-syntax';
}


function fragment(page: PageText, line: PageLine, start: number, end: number): UriFragment {
  const text = line.text.slice(start, end);
  const span = spanAt(line, start);
  return { line: line.index, start, end, text, rect: rangeRect(line, start, end), mcid: span ? span.mcid : null, ...textOccurrence(page, line, start, text) };
}

export function normaliseUrl(printed: string): string {
  return /^www\./i.test(printed) ? `https://${printed}` : printed;
}

/**
 * `nextPageFirstLine`: the first line of the following page, when there is
 * one. An address on the last line of this page is complete when that line
 * starts a new reference entry; anything else there (a running head drawn
 * as text, a continuation) leaves it in guidance.
 */
export function findUriCandidates(page: PageText, nextPageFirstLine?: PageLine | null): UriCandidate[] {
  const out: UriCandidate[] = [];
  const lines = page.lines;
  for (const line of lines) {
    for (const m of line.text.matchAll(URL_RE)) {
      const start = m.index ?? 0;
      const rawEnd = extendBalancedParens(line.text, start, start + m[0].length);
      const raw = line.text.slice(start, rawEnd);
      const atLineEnd = line.text.slice(rawEnd).trim() === '';

      const pieces: Array<{ line: PageLine; start: number; end: number }> = [];
      let reason: string;
      let confidence: LinkConfidence;
      let joined = raw;

      if (line.crossesGutter) {
        reason = 'line-crosses-columns';
        confidence = 'guidance';
      } else if (!atLineEnd) {
        reason = 'complete-mid-line';
        confidence = 'auto';
      } else {
        const next = lines[line.index + 1];
        const sameColumn = next && next.column === line.column;
        let k = line.index;
        let closedByParen = false;
        while (pieces.length < MAX_JOIN_LINES) {
          const n = lines[k + 1];
          if (!n || n.column !== line.column) break;
          const tok = continuationToken(n);
          if (!tok) break;
          // A closing bracket ends the address only when "(" opened it, and
          // only when the address has no "(" of its own: then a ")" may be
          // the address's, and which one closes the wrapper is unclear.
          if (tok.closed && (!openedByParen(line, start) || joined.includes('(') || tok.text.includes('('))) break;
          pieces.push({ line: n, start: tok.start, end: tok.start + tok.text.length });
          joined += tok.text;
          k++;
          if (tok.closed) { closedByParen = true; break; }
        }
        if (pieces.length > 0) {
          const target = joined.replace(TRAILING_PUNCT_RE, '');
          if (isDoiUrl(target)) {
            const fail = checkDoiJoin(target, pieces.map((p) => p.line.text.slice(p.start, p.end))) ?? joinEndCheck(lines, k, line.column);
            reason = fail ?? 'doi-joined';
            confidence = fail ? 'guidance' : 'auto';
          } else {
            const fail = webJoinCheck(raw, pieces.length, closedByParen, joinEndCheck(lines, k, line.column));
            reason = fail ?? 'web-joined';
            confidence = fail ? 'guidance' : 'auto';
          }
        } else if (!next && nextPageFirstLine && ENTRY_START_RE.test(nextPageFirstLine.text.trimStart())) {
          reason = 'complete-before-next-page-entry';
          confidence = 'auto';
        } else if (!next || !sameColumn) {
          reason = 'last-line-of-column';
          confidence = 'guidance';
        } else {
          const first = next.text.trimStart();
          if (ADDRESS_ONLY_CHAR_WORD_RE.test(first)) { reason = 'continues-into-address-word'; confidence = 'guidance'; }
          else if (ENTRY_START_RE.test(first)) { reason = 'complete-before-entry'; confidence = 'auto'; }
          else if (CAPITALISED_WORD_RE.test(first)) { reason = 'complete-before-capital'; confidence = 'auto'; }
          else if (ENDS_IN_WORD_CHAR_RE.test(raw) && STARTS_UPPER_RE.test(first)) { reason = 'complete-before-upper'; confidence = 'auto'; }
          else { reason = 'unclear-continuation'; confidence = 'guidance'; }
        }
      }

      const target = joined.replace(TRAILING_PUNCT_RE, '');
      if (target.length < MIN_URL_LENGTH || !DOMAIN_RE.test(target)) continue;
      // Any DOI address, joined or not, must carry a whole DOI name; one cut
      // after the registrant (a space or break before the suffix) would link
      // to nothing.
      if (confidence === 'auto' && isDoiUrl(target) && !DOI_NAME_RE.test(target.replace(DOI_HOST_RE, ''))) {
        reason = 'doi-incomplete';
        confidence = 'guidance';
      }
      // A cut address can still look complete at a line end: a "www." host
      // with no TLD, or one stopping inside a percent-escape.
      if (confidence === 'auto' && WWW_WITHOUT_TLD_RE.test(target)) {
        reason = 'www-host-without-tld';
        confidence = 'guidance';
      } else if (confidence === 'auto' && ENDS_IN_PERCENT_ESCAPE_RE.test(target)) {
        reason = 'ends-in-percent-escape';
        confidence = 'guidance';
      }

      // Fragment ranges: whole tokens, with trailing punctuation removed from the last one only.
      const ranges = [{ line, start, end: rawEnd }, ...pieces];
      const last = ranges[ranges.length - 1];
      const lastText = last.line.text.slice(last.start, last.end);
      last.end = last.start + lastText.replace(TRAILING_PUNCT_RE, '').length;
      if (last.end <= last.start) ranges.pop();

      // The annotation rectangles assume upright text; on rotated or skewed
      // text they would sit away from the glyphs (over other text), so the
      // link is left for review, whatever the address rules said.
      if (!ranges.every((r) => rangeLaidOut(r.line, r.start, r.end))) {
        reason = 'glyph-position-mismatch';
        confidence = 'guidance';
      }

      const url = normaliseUrl(target);
      const same = out.filter((c) => c.url === url).length;
      out.push({
        url,
        isDoi: isDoiUrl(target),
        fragments: ranges.map((r) => fragment(page, r.line, r.start, r.end)),
        confidence,
        reason,
        key: `uri:${url}#${same}`,
      });
    }
  }
  return out;
}
