/**
 * Turns a block's text runs into Book Model inlines (EPUB-from-PDF Phase 1,
 * PR 2).
 *
 * The adapter flattens a block's content into tokens: text runs (with bold/
 * italic and the inline wrappers -- link, language span, abbreviation -- they
 * sit in) and breaks (a line end pdfjs reported, or a page turn). This file
 * then:
 *
 *   1. joins words across breaks: a soft hyphen at a line end is removed and
 *      the halves joined; a hard hyphen ending a line is kept and joined
 *      without a space ("East-West", "10-20"), and counted when it is
 *      letter-hyphen-lowercase, because "well-known" and "hyphen-ation" look
 *      the same and no dictionary decides it; any other break becomes one
 *      space. Within a line, pdfjs's own spacing is trusted -- it emits
 *      the gaps between words as text;
 *   2. removes the remaining soft hyphens and collapses whitespace (a
 *      no-break space is kept);
 *   3. optionally drops bold that covers the whole block (a heading or table
 *      header set in bold is styling, not emphasis);
 *   4. builds the nested inline tree: <strong>/<em> from fonts, inside
 *      the link, span and abbr wrappers.
 */

import type { Inline, LinkTarget } from './book-model';

export type Wrapper =
  | { kind: 'span'; key: number; lang: string }
  | { kind: 'abbr'; key: number; title: string }
  | { kind: 'link'; key: number; target: LinkTarget };

export interface TextToken {
  t: 'text';
  text: string;
  bold: boolean;
  italic: boolean;
  /** Outermost first. */
  wrappers: Wrapper[];
}

export type InlineToken = TextToken | { t: 'break' };

export interface AssembledInlines {
  inlines: Inline[];
  /** The block's text as plain text (what the inlines read as). */
  plainText: string;
  /** Hard hyphens kept at line ends (see 1. above). */
  lineEndHyphens: number;
}

const SOFT_HYPHEN = '\u00AD';
/** Whitespace that collapses; deliberately excludes U+00A0 (no-break space). */
const COLLAPSIBLE = /[ \t\n\r\f\v\u2028\u2029]+/g;

const isBlank = (s: string) => s.replace(COLLAPSIBLE, '') === '';

function commonWrappers(a: Wrapper[], b: Wrapper[]): Wrapper[] {
  let i = 0;
  while (i < a.length && i < b.length && a[i].key === b[i].key) i++;
  return a.slice(0, i);
}

/** Step 1: join across breaks. Returns text tokens only. */
function joinBreaks(tokens: InlineToken[]): { out: TextToken[]; lineEndHyphens: number } {
  const out: TextToken[] = [];
  let pendingBreak = false;
  let lineEndHyphens = 0;

  for (const token of tokens) {
    if (token.t === 'break') {
      if (out.length > 0) pendingBreak = true;
      continue;
    }
    if (token.text === '') continue;
    const tok: TextToken = { ...token };
    if (pendingBreak) {
      pendingBreak = false;
      const prev = out[out.length - 1];
      const prevTrimmed = prev.text.replace(/[ \t\n\r\f\v]+$/, '');
      const next = tok.text.replace(/^[ \t\n\r\f\v]+/, '');
      if (prevTrimmed.endsWith(SOFT_HYPHEN)) {
        prev.text = prevTrimmed.slice(0, -1);
        tok.text = next;
      } else if (/\S-$/.test(prevTrimmed) && next !== '') {
        // A hard hyphen ending a line continues the token: a compound or range ("East-West", "10-20").
        // Letter-hyphen-lowercase may instead be hyphenation for the line ("hyphen-ation"): counted.
        if (/\p{L}-$/u.test(prevTrimmed) && /^\p{Ll}/u.test(next)) lineEndHyphens++;
        prev.text = prevTrimmed;
        tok.text = next;
      } else if (!/\s$/.test(prev.text) && !/^\s/.test(tok.text)) {
        out.push({
          t: 'text',
          text: ' ',
          bold: prev.bold && tok.bold,
          italic: prev.italic && tok.italic,
          wrappers: commonWrappers(prev.wrappers, tok.wrappers),
        });
      }
    }
    out.push(tok);
  }
  return { out, lineEndHyphens };
}

/** Step 2: soft hyphens out, whitespace collapsed across tokens, block trimmed. */
function normaliseWhitespace(tokens: TextToken[]): TextToken[] {
  let prevEndsWithSpace = true; // trims the block's leading whitespace
  const out: TextToken[] = [];
  for (const tok of tokens) {
    let text = tok.text.split(SOFT_HYPHEN).join('').replace(COLLAPSIBLE, ' ');
    if (prevEndsWithSpace) text = text.replace(/^ /, '');
    if (text === '') continue;
    prevEndsWithSpace = text.endsWith(' ');
    out.push({ ...tok, text });
  }
  // Trailing whitespace of the block.
  while (out.length > 0) {
    const last = out[out.length - 1];
    last.text = last.text.replace(/ $/, '');
    if (last.text !== '') break;
    out.pop();
  }
  return out;
}

/** Whitespace between two runs of the same style takes that style, so <em>a b</em> doesn't split at the space. */
function smoothWhitespaceStyles(tokens: TextToken[]): void {
  for (let i = 0; i < tokens.length; i++) {
    if (!isBlank(tokens[i].text)) continue;
    let p = i - 1;
    while (p >= 0 && isBlank(tokens[p].text)) p--;
    let n = i + 1;
    while (n < tokens.length && isBlank(tokens[n].text)) n++;
    const prev = tokens[p];
    const next = tokens[n];
    tokens[i].bold = !!prev && !!next && prev.bold && next.bold;
    tokens[i].italic = !!prev && !!next && prev.italic && next.italic;
  }
}

type ChainLink = { key: number; make: () => Inline & { children: Inline[] } };

const BOLD_KEY = -1;
const ITALIC_KEY = -2;

function chainOf(tok: TextToken): ChainLink[] {
  const chain: ChainLink[] = tok.wrappers.map((w) => ({
    key: w.key,
    make: () => (w.kind === 'span'
      ? { kind: 'span', lang: w.lang, children: [] }
      : w.kind === 'abbr'
        ? { kind: 'abbr', title: w.title, children: [] }
        : { kind: 'link', target: w.target, children: [] }),
  }));
  if (tok.bold) chain.push({ key: BOLD_KEY, make: () => ({ kind: 'strong', children: [] }) });
  if (tok.italic) chain.push({ key: ITALIC_KEY, make: () => ({ kind: 'em', children: [] }) });
  return chain;
}

/** Step 4: the nested inline tree. */
function buildTree(tokens: TextToken[]): Inline[] {
  const root: Inline[] = [];
  const open: { key: number; children: Inline[] }[] = [];
  const current = () => (open.length > 0 ? open[open.length - 1].children : root);

  for (const tok of tokens) {
    const chain = chainOf(tok);
    let common = 0;
    while (common < open.length && common < chain.length && open[common].key === chain[common].key) common++;
    open.length = common;
    for (let i = common; i < chain.length; i++) {
      const node = chain[i].make();
      current().push(node);
      open.push({ key: chain[i].key, children: node.children });
    }
    const siblings = current();
    const last = siblings[siblings.length - 1];
    if (last && last.kind === 'text') last.text += tok.text;
    else siblings.push({ kind: 'text', text: tok.text });
  }
  return root;
}

export function assembleInlines(tokens: InlineToken[], options: { stripWholeBlockBold?: boolean } = {}): AssembledInlines {
  const { out: joined, lineEndHyphens } = joinBreaks(tokens);
  const text = normaliseWhitespace(joined);
  if (options.stripWholeBlockBold) {
    const visible = text.filter((t) => !isBlank(t.text));
    if (visible.length > 0 && visible.every((t) => t.bold)) for (const t of text) t.bold = false;
  }
  smoothWhitespaceStyles(text);
  return { inlines: buildTree(text), plainText: text.map((t) => t.text).join(''), lineEndHyphens };
}

/** Plain text of an inline tree. */
export function inlineText(inlines: Inline[]): string {
  let s = '';
  for (const i of inlines) s += i.kind === 'text' ? i.text : inlineText(i.children);
  return s;
}
