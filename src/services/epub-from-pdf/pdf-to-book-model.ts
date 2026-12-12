/**
 * PDF adapter (EPUB-from-certified-PDF, Phase 1, PR 2): the tagged PDF tree
 * (tagged-pdf-tree-reader.ts) to the Book Model (book-model.ts).
 *
 * The certified tag order is the reading order, so this walks the tree in
 * order and maps each element by its standard role:
 *
 *   Document/Part/Art/Sect/Div/NonStruct/Private/Index  grouping, no block of its own
 *   H1-H6, Title       heading (certified levels; a generic H is levelled by its
 *                      section depth, reported)
 *   P, BibEntry        para (/ActualText replaces the text, /Lang a span or block lang)
 *   L/LI/Lbl/LBody     list (ordered from /ListNumbering, else the labels; nesting kept)
 *   Table/THead/TBody/TFoot/TR/TH/TD  table (Scope, Headers, RowSpan, ColSpan, Summary)
 *   Figure, Formula    figure with the certified alt; its text is replaced by the alt
 *   Caption            the neighbouring figure's or table's caption (a table's
 *                      caption after its rows is its note, e.g. a source); a
 *                      short, entirely bold P alone with a Table in its group
 *                      is that table's title (inferTableTitle, reported)
 *   Link               a link to a URI or an internal page
 *   BlockQuote, Aside  blockquote, sidebar aside
 *   Note, FENote       note aside after its paragraph; linked to its Reference
 *                      (Phase 2, PR D: book-model-notes.ts)
 *   TOC/TOCI           dropped: the nav is generated from the headings; with
 *                      them, the heading and short labels that only introduce
 *                      them (printedListLeftovers), so no empty section is left
 *   Artifact, Form, Annot  dropped
 *   Span/Em/Strong/Quote/Code/Reference/...  inline; Em/Strong and bold or italic
 *                      fonts become em/strong
 *   unknown custom tags  a paragraph (or passed through when they hold blocks or
 *                      sit inside a paragraph), always reported
 *
 * Artifacts are never read: they aren't in the tag tree.
 *
 * Refuses (BookModelError) an untagged PDF, a PDF with no document language
 * or an invalid one (no guessing), and one with no content. Everything else
 * is converted and reported; `error` issues (a figure without alt text,
 * text coverage below the threshold) block the build in the orchestrator.
 *
 * Event loop: yields every YIELD_EVERY_ELEMENTS elements. The orchestrator
 * runs this in the same worker thread as the reader (PR 5b).
 */

import type {
  AsideBlock, Block, BookModel, ConversionIssue, ConversionStats, FigureBlock, HeadingBlock, HeadingLevel, ImageRef, Inline,
  IssueSeverity, LinkTarget, ListBlock, ListItem, ListNumbering, ParaBlock, TableBlock, TableCell, TableRow,
} from './book-model';
import { assembleInlines, inlineText, type InlineToken, type Wrapper } from './book-model-inlines';
import { DEFAULT_MAX_DIVISION_CHARS, splitIntoDivisions } from './book-model-divisions';
import { classifyDivisions } from './book-model-semantics';
import { placePageBreaks } from './book-model-pagebreaks';
import { linkIndexLocators } from './book-model-index';
import { linkNotes, type NoteSource, type ReferenceSource } from './book-model-notes';
import type { TaggedPdfTree, TreeContent, TreeElement, TreeFont, TreeNode, TreeObjectRef } from './tagged-pdf-tree-reader';
import { createYielder } from '../../utils/event-loop-lag';

export const DEFAULT_MIN_TEXT_COVERAGE = 0.995;
const YIELD_EVERY_ELEMENTS = 200;
const MAX_SAMPLES = 5;

export type BookModelErrorCode = 'NOT_TAGGED' | 'LANGUAGE_MISSING' | 'LANGUAGE_INVALID' | 'NO_CONTENT';

/** A PDF the converter refuses outright. The message is written for the operator. */
export class BookModelError extends Error {
  constructor(readonly code: BookModelErrorCode, message: string) {
    super(message);
    this.name = 'BookModelError';
  }
}

export interface BookModelOptions {
  maxDivisionChars?: number;
  /** Below this share of the tagged text converted, an error issue is raised. */
  minTextCoverage?: number;
}

const GROUPING = new Set(['Document', 'DocumentFragment', 'Part', 'Art', 'Sect', 'Div', 'NonStruct', 'Private', 'Index']);
const SECTIONING = new Set(['Part', 'Art', 'Sect']);
const DROPPED = new Set(['TOC', 'TOCI', 'Artifact', 'Form', 'Annot']);
const INLINE = new Set([
  'Span', 'Link', 'Em', 'Strong', 'Quote', 'Code', 'Reference', 'Sub', 'Ruby', 'RB', 'RT', 'RP', 'Warichu', 'WT', 'WP', 'Lbl',
]);
const BLOCK = new Set([
  ...GROUPING, 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'Title', 'P', 'BibEntry', 'BlockQuote', 'L', 'LI', 'LBody',
  'Table', 'THead', 'TBody', 'TFoot', 'TR', 'TH', 'TD', 'Figure', 'Formula', 'Caption', 'Aside', 'Note', 'FENote', 'TOC', 'TOCI',
]);
const STRAY = new Set(['LI', 'LBody', 'THead', 'TBody', 'TFoot', 'TR', 'TH', 'TD']);

const NUMBERING: Record<string, { numbering: ListNumbering | null; ordered: boolean | null }> = {
  Decimal: { numbering: 'decimal', ordered: true },
  UpperRoman: { numbering: 'upper-roman', ordered: true },
  LowerRoman: { numbering: 'lower-roman', ordered: true },
  UpperAlpha: { numbering: 'upper-alpha', ordered: true },
  LowerAlpha: { numbering: 'lower-alpha', ordered: true },
  Disc: { numbering: 'disc', ordered: false },
  Circle: { numbering: 'circle', ordered: false },
  Square: { numbering: 'square', ordered: false },
  None: { numbering: 'none', ordered: false },
  // PDF 2.0 adds these generic values.
  Ordered: { numbering: null, ordered: true },
  Unordered: { numbering: null, ordered: false },
};

const ORDERED_LABEL = /^[([]?(\d{1,4}|[ivxlcdm]{1,7}|[a-z])[.)\]:]?$/i;

/** BCP 47, loosely: a 2-3 letter primary subtag and optional subtags. */
const LANG_TAG = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

const visibleChars = (s: string) => s.replace(/[\s\u00AD]+/g, '').length;
const sameLang = (a: string | null, b: string | null) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

// ─── Conversion state ────────────────────────────────────────────────────

interface Issue { severity: IssueSeverity; message: string; count: number; samples: string[] }

interface Ctx {
  fontStyles: { bold: boolean; italic: boolean }[];
  /** Source /ID -> XML id, assigned up front so /Headers can point forward. */
  idMap: Map<string, string>;
  usedIds: Set<string>;
  issues: Map<string, Issue>;
  unknownTags: Record<string, number>;
  converted: number;
  figureChars: number;
  dropped: number;
  links: number;
  lineEndHyphens: number;
  wrapperKey: number;
  imageSeq: number;
  headingSeq: number;
  captions: WeakSet<Block>;
  /** Tables whose caption came after their rows: a note (e.g. a source), not a title. */
  noteCaptions: WeakSet<TableBlock>;
  yieldMaybe: () => Promise<void>;
  /** Reference elements and notes by their number (Phase 2, PR D). */
  references: Map<number, ReferenceSource>;
  notes: Map<number, NoteSource>;
}

/** The first link destination page among an element's descendants. */
function firstDestPage(el: TreeElement): number | null {
  for (const c of el.children) {
    if (c.kind === 'object' && c.destPageIndex !== null) return c.destPageIndex;
    if (c.kind === 'element') {
      const p = firstDestPage(c);
      if (p !== null) return p;
    }
  }
  return null;
}

/** Plain text of an element (its /ActualText, else its content). */
function elementText(el: TreeElement): string {
  if (el.actualText !== null) return el.actualText;
  return el.children.map((c) => (c.kind === 'element' ? elementText(c) : c.kind === 'content' ? c.runs.map((r) => r.text).join('') : '')).join('');
}

/** A note's label: its first Lbl, outside any note nested in it. */
function noteLabel(el: TreeElement): string | null {
  for (const c of el.children) {
    if (c.kind !== 'element' || c.role === 'Note' || c.role === 'FENote') continue;
    if (c.role === 'Lbl') return elementText(c);
    const inner = noteLabel(c);
    if (inner !== null) return inner;
  }
  return null;
}

/** What an element inherits from its ancestors. */
/** sectionTags: tag names of the grouping elements around, innermost first (for division semantics). */
interface Env { lang: string; sectDepth: number; sectionTags: string[] }

function report(ctx: Ctx, code: string, severity: IssueSeverity, message: string, sample?: string): void {
  const issue = ctx.issues.get(code) ?? { severity, message, count: 0, samples: [] };
  issue.count++;
  if (sample && issue.samples.length < MAX_SAMPLES && !issue.samples.includes(sample)) issue.samples.push(sample);
  ctx.issues.set(code, issue);
}

const where = (el: TreeElement) =>
  `${el.rawTag}${el.pageIndex !== null ? ` on page ${el.pageIndex + 1}` : ''}${el.id ? ` (id ${el.id})` : ''}`;

function fontStyle(font: TreeFont): { bold: boolean; italic: boolean } {
  // Subset prefixes ("ABCDEF+") and the family name are noise; the style is in the rest.
  const name = font.name.replace(/^[A-Z]{6}\+/, '');
  const style = name.includes('-') ? name.slice(name.indexOf('-') + 1) : name;
  return {
    bold: font.bold || font.black || /bold|black|heavy|semibold|demi/i.test(style),
    italic: font.italic || /italic|oblique|kursiv/i.test(name) || /^(it|bdit|boldit|semiboldit|mediumit)$/i.test(style),
  };
}

function xmlId(ctx: Ctx, raw: string): string {
  let id = raw.trim().replace(/[^A-Za-z0-9._-]+/g, '-');
  if (!/^[A-Za-z_]/.test(id)) id = `id-${id}`;
  let unique = id;
  for (let n = 2; ctx.usedIds.has(unique); n++) unique = `${id}-${n}`;
  ctx.usedIds.add(unique);
  return unique;
}

function contentChars(node: TreeNode): number {
  if (node.kind === 'content') return node.runs.reduce((n, r) => n + visibleChars(r.text), 0);
  if (node.kind === 'element') return node.children.reduce((n, c) => n + contentChars(c), 0);
  return 0;
}

// ─── Printed lists (TOC) and what only introduces them ───────────────────

/** Longest text (visible characters) a paragraph right before a TOC can have and still be its label. */
const TOC_LABEL_MAX_CHARS = 40;
const HEADING_ROLES = new Set(['H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
/** H1-H6 as 1-6; a generic H has no level of its own (null). */
const headingLevel = (n: TreeElement): number | null => (n.role === 'H' ? null : Number(n.role.slice(1)));
const isElement = (n: TreeNode | undefined, ...roles: string[]): n is TreeElement =>
  n !== undefined && n.kind === 'element' && (roles.length === 0 || roles.includes(n.role));
/** Siblings that read as nothing: dropped elements (artifacts...) and empty content. */
const isSilent = (n: TreeNode) =>
  n.kind === 'object' || (n.kind === 'content' && contentChars(n) === 0) || (n.kind === 'element' && n.role !== 'TOC' && DROPPED.has(n.role));

/** What a reader hears: /ActualText when the element has one (it replaces the content), else its text. */
const spokenChars = (n: TreeElement) => (n.actualText !== null ? visibleChars(n.actualText) : contentChars(n));
const holdsBlocks = (n: TreeElement) => n.children.some((c) => isElement(c) && BLOCK.has(c.role));

const emptiedGroups = new WeakMap<TreeElement, boolean>();

/**
 * A grouping element left with nothing once its printed lists are dropped:
 * it holds at least one TOC, and everything else in it is a leftover
 * (printedListLeftovers) or reads as nothing.
 */
function emptiedByTocDrop(n: TreeNode): boolean {
  if (!isElement(n)) return false;
  if (n.role === 'TOC') return true;
  if (!GROUPING.has(n.role) || n.role === 'Index') return false;
  const known = emptiedGroups.get(n);
  if (known !== undefined) return known;
  const leftovers = printedListLeftovers(n.children);
  const emptied = n.children.some(emptiedByTocDrop)
    && n.children.every((c) => isSilent(c) || emptiedByTocDrop(c) || (isElement(c) && leftovers.has(c)));
  emptiedGroups.set(n, emptied);
  return emptied;
}

/**
 * Among siblings, what only introduces a printed list that is dropped (TOC,
 * e.g. a printed contents or list of figures): a short P label right before
 * a TOC, and a heading whose section holds nothing but TOCs, their labels
 * and groups emptied by them. A section runs to the next heading of the same
 * or a higher level (any heading for a generic H); a deeper heading is
 * content of its own, so a part opener with a part contents is kept. Dropped with the TOC,
 * so neither the body nor the generated nav keeps an empty section.
 */
function printedListLeftovers(nodes: TreeNode[]): Set<TreeElement> {
  const out = new Set<TreeElement>();
  if (!nodes.some(emptiedByTocDrop)) return out;
  const nextSpoken = (i: number): TreeNode | undefined => {
    for (let j = i + 1; j < nodes.length; j++) if (!isSilent(nodes[j])) return nodes[j];
    return undefined;
  };
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (isElement(n, 'P') && spokenChars(n) <= TOC_LABEL_MAX_CHARS && !holdsBlocks(n)) {
      if (isElement(nextSpoken(i), 'TOC')) out.add(n);
    }
  }
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!isElement(n) || !HEADING_ROLES.has(n.role)) continue;
    const level = headingLevel(n);
    let lists = 0;
    let onlyLists = true;
    for (let j = i + 1; j < nodes.length; j++) {
      const s = nodes[j];
      if (isElement(s) && HEADING_ROLES.has(s.role)) {
        const next = headingLevel(s);
        if (level === null || (next !== null && next <= level)) break;
        onlyLists = false;
        break;
      }
      if (isSilent(s) || (isElement(s) && out.has(s))) continue;
      if (emptiedByTocDrop(s)) { lists++; continue; }
      onlyLists = false;
      break;
    }
    if (onlyLists && lists > 0) out.add(n);
  }
  return out;
}

// ─── Table titles tagged P ───────────────────────────────────────────────

/** Longest text (visible characters) a bold paragraph before a table can have and still be its title. */
const TABLE_TITLE_MAX_CHARS = 150;

/** Every visible character is bold (strong), and there is at least one. */
function entirelyBold(inlines: Inline[]): boolean {
  let visible = 0;
  const plain = (xs: Inline[]): boolean => xs.every((x) => {
    if (x.kind === 'strong') { visible += visibleChars(inlineText(x.children)); return true; }
    if (x.kind === 'text') return visibleChars(x.text) === 0;
    if (x.kind === 'pagebreak' || x.kind === 'break') return true;
    return plain(x.children);
  });
  return plain(inlines) && visible > 0;
}

/** Collects every source ID (for forward /Headers references) and counts the tagged text. */
async function prepass(tree: TaggedPdfTree, ctx: Ctx): Promise<number> {
  let sourceChars = 0;
  const stack: TreeNode[] = [...tree.root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.kind === 'content') {
      for (const r of node.runs) sourceChars += visibleChars(r.text);
    } else if (node.kind === 'element') {
      await ctx.yieldMaybe();
      if (node.id && !ctx.idMap.has(node.id)) ctx.idMap.set(node.id, xmlId(ctx, node.id));
      for (const c of node.children) stack.push(c);
    }
  }
  return sourceChars;
}

// ─── A flow: blocks plus the inline text of the paragraph being built ────

type MakeInlineBlock = (tokens: InlineToken[], pageIndex: number | null, first: boolean) => Block | null;

class Flow {
  readonly blocks: Block[] = [];
  tokens: InlineToken[] = [];
  firstPage: number | null = null;
  lastPage: number | null = null;
  /** The page of the last page-break candidate in this flow. */
  markedPage: number | null = null;
  private deferred: Block[] = [];
  private pieces = 0;

  /** `paragraph`: the flow is one block's inline content (a P, heading, cell or label), not a container. */
  constructor(private readonly make: MakeInlineBlock, readonly paragraph = false) {}

  private hasText(): boolean {
    return this.tokens.some((t) => t.t === 'text' && visibleChars(t.text) > 0);
  }

  addBlock(block: Block): void {
    this.flush();
    this.blocks.push(block);
  }

  /** A note goes after the paragraph it interrupts, not into its middle. */
  addNote(block: Block): void {
    if (this.hasText()) this.deferred.push(block);
    else this.addBlock(block);
  }

  flush(): void {
    if (this.tokens.length > 0) {
      const block = this.make(this.tokens, this.firstPage, this.pieces === 0);
      if (block) {
        this.blocks.push(block);
        this.pieces++;
      }
    }
    this.tokens = [];
    this.firstPage = null;
    this.blocks.push(...this.deferred);
    this.deferred = [];
  }
}

interface InlineState { wrappers: Wrapper[]; bold: boolean; italic: boolean }
const PLAIN: InlineState = { wrappers: [], bold: false, italic: false };

// ─── The walk ────────────────────────────────────────────────────────────

class Converter {
  constructor(private readonly ctx: Ctx) {}

  /** A flow whose loose inline content becomes plain paragraphs. */
  private containerFlow(): Flow {
    return new Flow((tokens, pageIndex) => this.paraFrom(tokens, pageIndex, null, null, false));
  }

  private paraFrom(tokens: InlineToken[], pageIndex: number | null, id: string | null, lang: string | null, stripBold: boolean): ParaBlock | null {
    const { inlines, plainText, lineEndHyphens } = assembleInlines(tokens, { stripWholeBlockBold: stripBold });
    this.ctx.lineEndHyphens += lineEndHyphens;
    if (plainText === '') return null;
    return { kind: 'para', id, pageIndex, lang, inlines };
  }

  private blockLang(el: TreeElement, env: Env): { lang: string | null; env: Env } {
    if (el.lang && !sameLang(el.lang, env.lang)) return { lang: el.lang, env: { ...env, lang: el.lang } };
    return { lang: null, env };
  }

  private idOf(el: TreeElement): string | null {
    return el.id ? this.ctx.idMap.get(el.id) ?? null : null;
  }

  /** Converts a list of nodes into `flow`, which owns any loose inline content. */
  async walkFlow(nodes: TreeNode[], env: Env, flow: Flow, state: InlineState = PLAIN): Promise<void> {
    const leftovers = printedListLeftovers(nodes);
    for (const node of nodes) {
      if (node.kind === 'element' && leftovers.has(node)) {
        this.ctx.dropped += contentChars(node);
        report(this.ctx, 'TOC_LEFTOVERS_DROPPED', 'info', 'Headings and labels that only introduced a dropped printed table of contents or list (of figures, tables...) were dropped with it, so the EPUB has no empty section for them.', where(node));
        continue;
      }
      if (node.kind === 'content') {
        this.pushContent(node, flow, state);
      } else if (node.kind === 'element') {
        await this.ctx.yieldMaybe();
        await this.walkElement(node, env, flow, state);
      }
      // A bare object reference (an annotation outside a Link element) has no text to convert.
    }
  }

  private pushContent(node: TreeContent, flow: Flow, state: InlineState): void {
    if (flow.lastPage !== null && node.pageIndex !== null && node.pageIndex !== flow.lastPage) flow.tokens.push({ t: 'break' });
    if (node.pageIndex !== null) {
      if (node.runs.some((r) => r.text !== '')) this.pageStarts(node.pageIndex, flow);
      flow.lastPage = node.pageIndex;
      if (flow.firstPage === null) flow.firstPage = node.pageIndex;
    }
    for (const run of node.runs) {
      const style = run.font !== null ? this.ctx.fontStyles[run.font] : undefined;
      if (run.text !== '') {
        flow.tokens.push({
          t: 'text',
          text: run.text.normalize('NFC'),
          bold: state.bold || !!style?.bold,
          italic: state.italic || !!style?.italic,
          wrappers: state.wrappers,
        });
        this.ctx.converted += visibleChars(run.text);
      }
      if (run.eol) flow.tokens.push({ t: 'break' });
    }
  }

  private async walkElement(el: TreeElement, env: Env, flow: Flow, state: InlineState): Promise<void> {
    const role = el.role;

    if (DROPPED.has(role)) {
      this.ctx.dropped += contentChars(el);
      if (role === 'TOC') report(this.ctx, 'TOC_DROPPED', 'info', 'The PDF\'s printed table of contents was dropped; the EPUB\'s navigation is generated from the headings.', where(el));
      return;
    }

    if (role === 'Note' || role === 'FENote') {
      flow.addNote(await this.aside(el, env, 'note'));
      return;
    }

    if (!el.standard) {
      this.ctx.unknownTags[el.rawTag] = (this.ctx.unknownTags[el.rawTag] ?? 0) + 1;
      const holdsBlocks = el.children.some((c) => c.kind === 'element' && BLOCK.has(c.role));
      if (holdsBlocks) {
        report(this.ctx, 'UNKNOWN_TAG_PASSED_THROUGH', 'warning', 'Elements with a tag that maps to no standard type were treated as plain groups of their content.', el.rawTag);
        flow.flush();
        const inner = this.containerFlow();
        await this.walkFlow(el.children, this.blockLang(el, env).env, inner);
        this.finish(inner).forEach((b) => flow.addBlock(b));
        return;
      }
      if (flow.paragraph || flow.tokens.length > 0 || state !== PLAIN) {
        // Inside a paragraph: keep its text in place.
        report(this.ctx, 'UNKNOWN_TAG_INLINE', 'warning', 'Elements with a tag that maps to no standard type were kept as part of the surrounding text.', el.rawTag);
        await this.inline(el, env, flow, state);
        return;
      }
      report(this.ctx, 'UNKNOWN_TAG_AS_PARAGRAPH', 'warning', 'Elements with a tag that maps to no standard type were converted as paragraphs.', el.rawTag);
      (await this.paragraph(el, env, 'para')).forEach((b) => flow.addBlock(b));
      return;
    }

    if (INLINE.has(role)) {
      await this.inline(el, env, flow, state);
      return;
    }

    for (const block of await this.block(el, env)) flow.addBlock(block);
  }

  // ─── Inline elements ───────────────────────────────────────────────────

  private async inline(el: TreeElement, env: Env, flow: Flow, state: InlineState): Promise<void> {
    const wrappers = [...state.wrappers];
    let childEnv = env;
    if (el.lang && !sameLang(el.lang, env.lang)) {
      wrappers.push({ kind: 'span', key: this.ctx.wrapperKey++, lang: el.lang });
      childEnv = { ...env, lang: el.lang };
    }
    if (el.expansion) wrappers.push({ kind: 'abbr', key: this.ctx.wrapperKey++, title: el.expansion });

    // A Reference becomes a note reference, unless it sits in a link or another reference.
    const inLink = state.wrappers.some((w) => w.kind === 'link' || w.kind === 'noteref');
    if (el.role === 'Reference' && !inLink) {
      const ref = this.ctx.references.size + 1;
      this.ctx.references.set(ref, { key: el.key, refs: el.refs, destPageIndex: firstDestPage(el) });
      wrappers.push({ kind: 'noteref', key: this.ctx.wrapperKey++, ref, note: null });
    }

    let linkObject: TreeObjectRef | undefined;
    if (el.role === 'Link') {
      linkObject = el.children.find((c): c is TreeObjectRef => c.kind === 'object' && (c.uri !== null || c.destPageIndex !== null));
      let target: LinkTarget | null = null;
      if (linkObject?.uri) target = { kind: 'uri', uri: linkObject.uri };
      else if (linkObject && linkObject.destPageIndex !== null) target = { kind: 'page', pageIndex: linkObject.destPageIndex };
      if (target) {
        // Inside a note reference the link's destination only helps find the note (no link in a link).
        if (!state.wrappers.some((w) => w.kind === 'noteref')) {
          wrappers.push({ kind: 'link', key: this.ctx.wrapperKey++, target });
          this.ctx.links++;
        }
      } else {
        report(this.ctx, 'LINK_WITHOUT_TARGET', 'warning', 'Link elements with no readable web address or destination were kept as plain text.', where(el));
      }
    }

    const inner: InlineState = {
      wrappers,
      bold: state.bold || el.role === 'Strong',
      italic: state.italic || el.role === 'Em',
    };

    if (el.actualText !== null) {
      // /ActualText replaces the element's content (ISO 32000-1 §14.9.4).
      this.ctx.converted += contentChars(el);
      if (el.pageIndex !== null && el.actualText !== '') this.pageStarts(el.pageIndex, flow);
      if (flow.firstPage === null && el.pageIndex !== null) flow.firstPage = el.pageIndex;
      flow.tokens.push({ t: 'text', text: el.actualText.normalize('NFC'), bold: inner.bold, italic: inner.italic, wrappers });
      return;
    }

    const before = flow.tokens.length;
    await this.walkFlow(el.children, childEnv, flow, inner);
    const addedText = flow.tokens.slice(before).some((t) => t.t === 'text' && visibleChars(t.text) > 0);
    if (el.role === 'Link' && !addedText && linkObject) {
      const fallback = linkObject.contents ?? linkObject.uri;
      if (fallback) flow.tokens.push({ t: 'text', text: fallback, bold: inner.bold, italic: inner.italic, wrappers });
    }
  }

  /**
   * Text from `pageIndex` follows: a page-break candidate (Phase 2, PR B)
   * when the flow's text so far was on another page. placePageBreaks keeps
   * the first candidate of each page in reading order and drops the rest.
   */
  private pageStarts(pageIndex: number, flow: Flow): void {
    if (pageIndex !== flow.markedPage) flow.tokens.push({ t: 'page', pageIndex });
    flow.markedPage = pageIndex;
  }

  // ─── Block elements ────────────────────────────────────────────────────

  finish(flow: Flow): Block[] {
    flow.flush();
    return this.attachCaptions(flow.blocks);
  }

  private async block(el: TreeElement, env: Env): Promise<Block[]> {
    const role = el.role;
    const { lang, env: childEnv } = this.blockLang(el, env);

    if (GROUPING.has(role) || STRAY.has(role)) {
      if (STRAY.has(role)) report(this.ctx, 'STRAY_STRUCTURE', 'warning', 'List or table parts outside a list or table were converted as plain content.', where(el));
      const inner = this.containerFlow();
      const groupEnv = { ...childEnv, sectionTags: [role === 'Index' ? 'Index' : el.rawTag, ...childEnv.sectionTags] };
      const sectEnv = SECTIONING.has(role) ? { ...groupEnv, sectDepth: groupEnv.sectDepth + 1 } : groupEnv;
      await this.walkFlow(el.children, sectEnv, inner);
      const blocks = this.finish(inner);
      this.inferTableTitle(el, blocks);
      // A grouping element's own language applies to every block in it.
      if (lang) for (const b of blocks) if (b.lang === null) b.lang = lang;
      return blocks;
    }

    switch (role) {
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6':
        return this.paragraph(el, env, 'heading', Number(role.slice(1)) as HeadingLevel);
      case 'Title':
        return this.paragraph(el, env, 'heading', 1);
      case 'H': {
        const level = Math.min(6, Math.max(1, env.sectDepth)) as HeadingLevel;
        report(this.ctx, 'HEADING_LEVEL_GUESSED', 'warning', 'Generic H headings were given a level from how deeply their sections nest.', where(el));
        return this.paragraph(el, env, 'heading', level);
      }
      case 'P':
      case 'BibEntry':
        return this.paragraph(el, env, 'para');
      case 'Caption': {
        const blocks = await this.paragraph(el, env, 'para', undefined, true);
        for (const b of blocks) this.ctx.captions.add(b);
        return blocks;
      }
      case 'BlockQuote': {
        const inner = this.containerFlow();
        await this.walkFlow(el.children, childEnv, inner);
        const blocks = this.finish(inner);
        return blocks.length > 0 ? [{ kind: 'blockquote', id: this.idOf(el), pageIndex: el.pageIndex, lang, blocks }] : [];
      }
      case 'Aside':
        return [await this.aside(el, env, 'sidebar')];
      case 'L':
        return this.list(el, env);
      case 'Table':
        return this.table(el, env);
      case 'Figure':
      case 'Formula':
        return [await this.figure(el, env)];
      default:
        // Reached only by a standard role with no mapping of its own.
        return this.paragraph(el, env, 'para');
    }
  }

  /** A paragraph-like element: its inline content, split around any blocks it holds. */
  private async paragraph(el: TreeElement, env: Env, kind: 'para' | 'heading', level?: HeadingLevel, stripBold = false): Promise<Block[]> {
    const { lang, env: childEnv } = this.blockLang(el, env);
    const id = this.idOf(el);
    const flow = new Flow((tokens, pageIndex, first) => {
      if (kind === 'heading' && first) {
        const { inlines, plainText, lineEndHyphens } = assembleInlines(tokens, { stripWholeBlockBold: true });
        this.ctx.lineEndHyphens += lineEndHyphens;
        if (plainText === '') {
          report(this.ctx, 'EMPTY_HEADING', 'warning', 'Headings with no text were left out.', where(el));
          return null;
        }
        const heading: HeadingBlock = {
          kind: 'heading', level: level!, inlines, pageIndex, lang,
          id: id ?? `h-${String(++this.ctx.headingSeq).padStart(4, '0')}`,
        };
        if (env.sectionTags.length > 0) heading.sectionTags = env.sectionTags;
        return heading;
      }
      return this.paraFrom(tokens, pageIndex, first ? id : null, lang, stripBold);
    }, true);

    if (el.actualText !== null) {
      this.ctx.converted += contentChars(el);
      flow.firstPage = el.pageIndex;
      flow.tokens.push({ t: 'text', text: el.actualText.normalize('NFC'), bold: false, italic: false, wrappers: [] });
    } else {
      await this.walkFlow(el.children, childEnv, flow);
    }
    return this.finish(flow);
  }

  private async aside(el: TreeElement, env: Env, role: 'sidebar' | 'note'): Promise<Block> {
    const { lang, env: childEnv } = this.blockLang(el, env);
    const inner = this.containerFlow();
    await this.walkFlow(el.children, childEnv, inner);
    const block: AsideBlock = { kind: 'aside', role, id: this.idOf(el), pageIndex: el.pageIndex, lang, blocks: this.finish(inner) };
    if (role === 'note') {
      block.note = this.ctx.notes.size + 1;
      this.ctx.notes.set(block.note, { key: el.key, refs: el.refs, label: noteLabel(el), pageIndex: el.pageIndex });
    }
    return block;
  }

  private async list(el: TreeElement, env: Env): Promise<Block[]> {
    const { lang, env: childEnv } = this.blockLang(el, env);
    const before: Block[] = [];
    const items: ListItem[] = [];

    for (const child of el.children) {
      if (child.kind !== 'element') {
        if (child.kind === 'content' && child.runs.some((r) => visibleChars(r.text) > 0)) {
          const flow = this.containerFlow();
          this.pushContent(child, flow, PLAIN);
          items.push({ label: null, blocks: this.finish(flow) });
          report(this.ctx, 'LIST_CHILD_NOT_LI', 'warning', 'Content directly inside a list (not in an LI) became its own list item.', where(el));
        }
        continue;
      }
      await this.ctx.yieldMaybe();
      if (child.role === 'LI') {
        items.push(await this.listItem(child, childEnv));
      } else if (child.role === 'L') {
        // A nested list directly inside L belongs to the previous item.
        const nested = await this.list(child, childEnv);
        if (items.length > 0) items[items.length - 1].blocks.push(...nested);
        else items.push({ label: null, blocks: nested });
      } else if (child.role === 'Caption') {
        before.push(...(await this.paragraph(child, childEnv, 'para', undefined, true)));
      } else {
        report(this.ctx, 'LIST_CHILD_NOT_LI', 'warning', 'Content directly inside a list (not in an LI) became its own list item.', where(child));
        const flow = this.containerFlow();
        await this.walkElement(child, childEnv, flow, PLAIN);
        const blocks = this.finish(flow);
        if (blocks.length > 0) items.push({ label: null, blocks });
      }
    }

    const nonEmpty = items.filter((i) => i.blocks.length > 0 || i.label);
    if (nonEmpty.length === 0) return before;

    const fromAttr = typeof el.attributes.ListNumbering === 'string' ? NUMBERING[el.attributes.ListNumbering] : undefined;
    let ordered = fromAttr?.ordered ?? null;
    if (ordered === null) {
      const labels = nonEmpty.map((i) => i.label).filter((l): l is string => !!l);
      ordered = labels.length > 0 && labels.filter((l) => ORDERED_LABEL.test(l)).length * 2 > labels.length;
    }
    const list: ListBlock = {
      kind: 'list', id: this.idOf(el), pageIndex: el.pageIndex, lang,
      ordered, numbering: fromAttr?.numbering ?? null, items: nonEmpty,
    };
    return [...before, list];
  }

  private async listItem(li: TreeElement, env: Env): Promise<ListItem> {
    const { lang, env: childEnv } = this.blockLang(li, env);
    let label: string | null = null;
    const flow = this.containerFlow();
    for (const child of li.children) {
      if (child.kind === 'element' && child.role === 'Lbl') {
        const lblFlow = new Flow(() => null, true);
        await this.walkFlow(child.children, childEnv, lblFlow);
        const text = child.actualText ?? assembleInlines(lblFlow.tokens).plainText;
        label = text.trim() || null;
      } else if (child.kind === 'element' && child.role === 'LBody') {
        await this.walkFlow(child.children, this.blockLang(child, childEnv).env, flow);
      } else {
        await this.walkFlow([child], childEnv, flow);
      }
    }
    const blocks = this.finish(flow);
    if (lang) for (const b of blocks) if (b.lang === null) b.lang = lang;
    return { label, blocks };
  }

  private async table(el: TreeElement, env: Env): Promise<Block[]> {
    const { lang, env: childEnv } = this.blockLang(el, env);
    const table: TableBlock = {
      kind: 'table', id: this.idOf(el), pageIndex: el.pageIndex, lang, caption: null,
      summary: typeof el.attributes.Summary === 'string' && el.attributes.Summary.trim() ? el.attributes.Summary.trim() : null,
      head: [], body: [], foot: [],
    };
    const after: Block[] = [];

    const rowsOf = async (section: TreeElement): Promise<TableRow[]> => {
      const rows: TableRow[] = [];
      for (const c of section.children) {
        if (c.kind === 'element' && c.role === 'TR') rows.push(await this.row(c, childEnv));
        else if (c.kind === 'element' || contentChars(c) > 0) after.push(...(await this.stray(c, childEnv, el)));
      }
      return rows.filter((r) => r.cells.length > 0);
    };

    for (const child of el.children) {
      if (child.kind !== 'element') {
        if (contentChars(child) > 0) after.push(...(await this.stray(child, childEnv, el)));
        continue;
      }
      await this.ctx.yieldMaybe();
      switch (child.role) {
        case 'Caption': {
          const [caption] = await this.paragraph(child, childEnv, 'para', undefined, true);
          if (caption && caption.kind === 'para' && !table.caption) {
            table.caption = caption.inlines;
            // After the rows, it is the table's note (a source, say), not its title.
            if (table.head.length + table.body.length + table.foot.length > 0) this.ctx.noteCaptions.add(table);
          } else if (caption) {
            after.push(caption);
          }
          break;
        }
        case 'THead': table.head.push(...(await rowsOf(child))); break;
        case 'TBody': table.body.push(...(await rowsOf(child))); break;
        case 'TFoot': table.foot.push(...(await rowsOf(child))); break;
        case 'TR': {
          const row = await this.row(child, childEnv);
          if (row.cells.length > 0) table.body.push(row);
          break;
        }
        default:
          after.push(...(await this.stray(child, childEnv, el)));
      }
    }

    if (table.head.length + table.body.length + table.foot.length === 0) {
      report(this.ctx, 'EMPTY_TABLE', 'warning', 'Tables with no rows were left out.', where(el));
      return after;
    }
    return [table, ...after];
  }

  /** Content in a table that isn't in a row or cell: kept, after the table. */
  private async stray(node: TreeNode, env: Env, table: TreeElement): Promise<Block[]> {
    report(this.ctx, 'TABLE_STRAY_CONTENT', 'warning', 'Content inside a table but outside its rows and cells was placed after the table.', where(table));
    const flow = this.containerFlow();
    await this.walkFlow([node], env, flow);
    return this.finish(flow);
  }

  private async row(tr: TreeElement, env: Env): Promise<TableRow> {
    const cells: TableCell[] = [];
    for (const c of tr.children) {
      if (c.kind === 'element' && (c.role === 'TH' || c.role === 'TD')) {
        cells.push(await this.cell(c, env));
      } else if (c.kind === 'element' || contentChars(c) > 0) {
        report(this.ctx, 'TABLE_ROW_STRAY_CONTENT', 'warning', 'Content in a table row but outside a TH or TD became its own cell.', where(tr));
        const flow = this.containerFlow();
        await this.walkFlow([c], env, flow);
        cells.push({ header: false, scope: null, rowSpan: 1, colSpan: 1, headers: [], id: null, blocks: this.finish(flow) });
      }
    }
    return { cells };
  }

  private async cell(el: TreeElement, env: Env): Promise<TableCell> {
    const header = el.role === 'TH';
    const { lang, env: childEnv } = this.blockLang(el, env);
    const flow = new Flow((tokens, pageIndex) => this.paraFrom(tokens, pageIndex, null, null, header), true);
    await this.walkFlow(el.children, childEnv, flow);
    const blocks = this.finish(flow);
    if (lang) for (const b of blocks) if (b.lang === null) b.lang = lang;

    const a = el.attributes;
    const span = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 1 ? v : 1);
    const scope = a.Scope === 'Row' ? 'row' : a.Scope === 'Column' ? 'col' : a.Scope === 'Both' ? 'both' : null;
    const headers: string[] = [];
    const refs = Array.isArray(a.Headers) ? a.Headers : typeof a.Headers === 'string' ? [a.Headers] : [];
    for (const ref of refs) {
      const mapped = typeof ref === 'string' ? this.ctx.idMap.get(ref) : undefined;
      if (mapped) headers.push(mapped);
      else report(this.ctx, 'TABLE_HEADER_ID_UNKNOWN', 'warning', 'Table cells refer (/Headers) to header IDs that no element has; those references were dropped.', where(el));
    }
    return { header, scope, rowSpan: span(a.RowSpan), colSpan: span(a.ColSpan), headers, id: this.idOf(el), blocks };
  }

  private async figure(el: TreeElement, env: Env): Promise<FigureBlock> {
    const { lang, env: childEnv } = this.blockLang(el, env);
    const content: ImageRef['content'] = [];
    let caption: FigureBlock['caption'] = null;

    const stack: TreeNode[] = [...el.children].reverse();
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.kind === 'content') {
        content.push({ pageIndex: node.pageIndex, mcid: node.mcid, inXObject: node.inXObject });
        this.ctx.figureChars += contentChars(node);
      } else if (node.kind === 'element') {
        if (node.role === 'Caption' && caption === null) {
          // A caption's text is converted as text, not replaced by the alt.
          const [para] = await this.paragraph(node, childEnv, 'para', undefined, true);
          if (para && para.kind === 'para') caption = para.inlines;
        } else {
          for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
        }
      }
    }

    const alt = el.alt?.trim() || el.actualText?.trim() || null;
    if (!alt) {
      report(this.ctx, 'FIGURE_WITHOUT_ALT', 'error', 'Figures without alt text: give each one alt text (or mark it decorative) in the PDF and re-certify.', where(el));
    }
    const pageIndex = el.pageIndex ?? content.find((c) => c.pageIndex !== null)?.pageIndex ?? null;
    return {
      kind: 'figure', id: this.idOf(el), pageIndex, lang, alt, formula: el.role === 'Formula', caption,
      image: { id: `img-${String(++this.ctx.imageSeq).padStart(4, '0')}`, pageIndex, content },
    };
  }

  /**
   * A table title tagged P, not Caption: in a grouping element that holds
   * just a P and then a Table, a short, entirely bold P is the table's
   * title. It becomes the caption, with a note caption (one after the rows)
   * kept after it on its own line. Not when the table already has a title.
   */
  private inferTableTitle(el: TreeElement, blocks: Block[]): void {
    const kids = el.children.filter((c) => !isSilent(c));
    // A P holding blocks (a nested table, say) converts to more than one block: no title then.
    if (kids.length !== 2 || !isElement(kids[0], 'P') || holdsBlocks(kids[0]) || !isElement(kids[1], 'Table')) return;
    const [title, table] = blocks;
    if (title?.kind !== 'para' || this.ctx.captions.has(title) || table?.kind !== 'table') return;
    if (table.caption && !this.ctx.noteCaptions.has(table)) return;
    if (visibleChars(inlineText(title.inlines)) > TABLE_TITLE_MAX_CHARS || !entirelyBold(title.inlines)) return;
    // The caption is styled bold already; the title's own strong would only repeat it.
    let inlines = title.inlines.flatMap((x): Inline[] => (x.kind === 'strong' ? x.children : [x]));
    // The title's own language (its P's /Lang) stays with its text.
    if (title.lang !== null && !sameLang(title.lang, table.lang)) inlines = [{ kind: 'span', lang: title.lang, children: inlines }];
    table.caption = table.caption ? [...inlines, { kind: 'break', children: [] }, ...table.caption] : inlines;
    this.ctx.noteCaptions.delete(table);
    blocks.splice(0, 1);
    report(this.ctx, 'TABLE_TITLE_INFERRED', 'info', 'Table titles inferred from bold paragraphs: a short, entirely bold paragraph alone with a table in its section (tagged P, not Caption) became the table\'s caption.', title.pageIndex !== null ? `page ${title.pageIndex + 1}` : undefined);
  }

  /**
   * A Caption beside (not inside) a figure or table belongs to it: the
   * figure before it, else the table or figure after it, else the table
   * before it (as its note). A caption left over stays a paragraph; a
   * grouping element further up may still attach it, so only the ones
   * left at the end are reported (reportUnattachedCaptions).
   */
  private attachCaptions(blocks: Block[]): Block[] {
    const out: Block[] = [];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (!this.ctx.captions.has(b) || b.kind !== 'para') { out.push(b); continue; }
      const prev = out[out.length - 1];
      const next = blocks[i + 1];
      const free = (x: Block | undefined, kind: 'figure' | 'table') => (x && x.kind === kind && x.caption === null ? x : undefined);
      const target = free(prev, 'figure') ?? free(next, 'table') ?? free(next, 'figure') ?? free(prev, 'table');
      if (target) {
        target.caption = b.inlines;
        if (target.kind === 'table' && target === prev) this.ctx.noteCaptions.add(target);
      } else {
        out.push(b);
      }
    }
    return out;
  }
}

/** Captions still paragraphs once the whole tree is converted: no figure or table took them. */
function reportUnattachedCaptions(blocks: Block[], ctx: Ctx): void {
  for (const b of blocks) {
    if (b.kind === 'para' && ctx.captions.has(b)) {
      report(ctx, 'CAPTION_UNATTACHED', 'warning', 'Captions with no figure or table next to them were kept as paragraphs.', b.pageIndex !== null ? `page ${b.pageIndex + 1}` : undefined);
    }
    switch (b.kind) {
      case 'list': for (const it of b.items) reportUnattachedCaptions(it.blocks, ctx); break;
      case 'table': for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) reportUnattachedCaptions(c.blocks, ctx); break;
      case 'aside': case 'blockquote': reportUnattachedCaptions(b.blocks, ctx); break;
      default: break;
    }
  }
}

// ─── Stats ───────────────────────────────────────────────────────────────

function countBlocks(blocks: Block[], stats: ConversionStats): void {
  for (const b of blocks) {
    switch (b.kind) {
      case 'heading': stats.headingsByLevel[b.level] = (stats.headingsByLevel[b.level] ?? 0) + 1; break;
      case 'para': stats.paragraphs++; break;
      case 'list': stats.lists++; for (const it of b.items) countBlocks(it.blocks, stats); break;
      case 'table':
        stats.tables++;
        for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) countBlocks(c.blocks, stats);
        break;
      case 'figure': stats.figures++; break;
      case 'aside': stats.asides++; countBlocks(b.blocks, stats); break;
      case 'blockquote': countBlocks(b.blocks, stats); break;
      case 'pagebreak': break;
    }
  }
}

// ─── Public API ──────────────────────────────────────────────────────────

/** Converts a tagged PDF tree to the Book Model, or refuses it (BookModelError). */
export async function buildBookModel(tree: TaggedPdfTree, options: BookModelOptions = {}): Promise<BookModel> {
  if (tree.root.length === 0) {
    throw new BookModelError('NOT_TAGGED', 'The PDF has no structure tree (it is not tagged), so there is nothing to convert. Only a tagged, certified PDF can be converted to EPUB.');
  }
  if (!tree.lang || !tree.lang.trim()) {
    throw new BookModelError('LANGUAGE_MISSING', 'The PDF has no document language (/Lang in the document catalog), and the EPUB needs one. Set the language in the PDF (Acrobat: File > Properties > Advanced > Language), re-certify it and build again.');
  }
  const language = tree.lang.trim();
  if (!LANG_TAG.test(language)) {
    throw new BookModelError('LANGUAGE_INVALID', `The PDF's document language "${language}" is not a valid language tag (for example "en-GB" or "de"). Correct it in the PDF, re-certify it and build again.`);
  }

  const ctx: Ctx = {
    fontStyles: tree.fonts.map(fontStyle),
    idMap: new Map(),
    usedIds: new Set(),
    issues: new Map(),
    unknownTags: {},
    converted: 0,
    figureChars: 0,
    dropped: 0,
    links: 0,
    lineEndHyphens: 0,
    wrapperKey: 1,
    imageSeq: 0,
    headingSeq: 0,
    captions: new WeakSet(),
    noteCaptions: new WeakSet(),
    yieldMaybe: createYielder(YIELD_EVERY_ELEMENTS),
    references: new Map(),
    notes: new Map(),
  };

  const sourceChars = await prepass(tree, ctx);
  // Generated heading ids must not collide with the PDF's own.
  for (const id of ctx.usedIds) if (/^h-\d+$/.test(id)) ctx.headingSeq = Math.max(ctx.headingSeq, Number(id.slice(2)));

  const converter = new Converter(ctx);
  const env: Env = { lang: language, sectDepth: 0, sectionTags: [] };
  const flow = new Flow((tokens, pageIndex) => {
    const { inlines, plainText, lineEndHyphens } = assembleInlines(tokens);
    ctx.lineEndHyphens += lineEndHyphens;
    return plainText ? { kind: 'para', id: null, pageIndex, lang: null, inlines } : null;
  });
  await converter.walkFlow(tree.root, env, flow);
  const blocks = converter.finish(flow);
  reportUnattachedCaptions(blocks, ctx);

  if (blocks.length === 0) {
    throw new BookModelError('NO_CONTENT', 'The PDF\'s structure tree holds no convertible content (no text, figures or tables).');
  }

  const { divisions, splitLevel, sizeSplits } = splitIntoDivisions(blocks, options.maxDivisionChars ?? DEFAULT_MAX_DIVISION_CHARS);
  const divisionTypes = classifyDivisions(divisions);
  const pageBreaks = placePageBreaks(divisions, tree.pageLabels);
  const index = linkIndexLocators(divisions, tree.pageLabels);
  const notes = linkNotes(divisions, ctx.references, ctx.notes);
  if (notes.unmatchedNotes > 0) {
    ctx.issues.set('NOTE_UNMATCHED', {
      severity: 'warning', count: notes.unmatchedNotes, samples: [],
      message: 'Notes no reference in the text could be matched to were kept as plain notes (role="note"), not linked.',
    });
  }
  if (notes.unmatchedReferences > 0) {
    ctx.issues.set('NOTE_REFERENCE_UNMATCHED', {
      severity: 'warning', count: notes.unmatchedReferences, samples: [],
      message: 'Note references (Reference elements) that matched no note were kept as plain text.',
    });
  }
  const unmatched = Object.values(index.unmatched).reduce((n, c) => n + c, 0);
  if (unmatched > 0) {
    ctx.issues.set('INDEX_LOCATORS_UNMATCHED', {
      severity: 'info', count: unmatched, samples: Object.keys(index.unmatched),
      message: 'Index page references that name no printed page (or name several) were kept as text, not linked.',
    });
  }

  const denominator = sourceChars - ctx.figureChars - ctx.dropped;
  const ratio = denominator <= 0 ? 1 : Math.min(1, ctx.converted / denominator);
  const minCoverage = options.minTextCoverage ?? DEFAULT_MIN_TEXT_COVERAGE;
  if (ratio < minCoverage) {
    report(ctx, 'TEXT_COVERAGE_LOW', 'error', `Only ${(ratio * 100).toFixed(2)}% of the tagged text was converted (at least ${(minCoverage * 100).toFixed(1)}% is required).`);
  }
  const missing = tree.stats.contentRefs - tree.stats.contentRefsFound;
  if (missing > 0) {
    ctx.issues.set('CONTENT_NOT_FOUND', {
      severity: 'warning', count: missing, samples: [],
      message: 'Tagged content references that point at no marked content on their page (their text, if any, is missing).',
    });
  }
  if (tree.stats.skipped > 0) {
    ctx.issues.set('STRUCTURE_SKIPPED', {
      severity: 'warning', count: tree.stats.skipped, samples: [],
      message: 'Structure tree entries the reader skipped (cycles, excessive depth or unreadable entries).',
    });
  }
  if (!tree.marked) report(ctx, 'NOT_MARKED', 'warning', 'The PDF has a structure tree but does not declare itself tagged (/MarkInfo /Marked).');
  if (ctx.lineEndHyphens > 0) {
    ctx.issues.set('LINE_END_HYPHENS_KEPT', {
      severity: 'info', count: ctx.lineEndHyphens, samples: [],
      message: 'Hyphens at line ends were kept and the words joined (e.g. "well-known"); a word hyphenated only for the line break keeps its hyphen.',
    });
  }
  if (sizeSplits > 0) {
    ctx.issues.set('DIVISION_SPLIT_BY_SIZE', {
      severity: 'info', count: sizeSplits, samples: [],
      message: 'Extra files created because a chapter was over the size limit for one file.',
    });
  }
  const title = tree.xmpTitle?.trim() || tree.infoTitle?.trim() || null;
  if (!title) report(ctx, 'TITLE_MISSING', 'warning', 'The PDF has no title (XMP dc:title or document Info Title).');

  const stats: ConversionStats = {
    divisions: divisions.length,
    splitLevel,
    headingsByLevel: {},
    paragraphs: 0,
    lists: 0,
    tables: 0,
    figures: 0,
    links: ctx.links,
    asides: 0,
    unknownTags: ctx.unknownTags,
    divisionTypes,
    pageBreaks,
    index,
    notes,
    coverage: { sourceChars, convertedChars: ctx.converted, figureChars: ctx.figureChars, droppedChars: ctx.dropped, ratio },
  };
  countBlocks(blocks, stats);

  const issues: ConversionIssue[] = [...ctx.issues.entries()]
    .map(([code, i]) => ({ code, severity: i.severity, message: i.message, count: i.count, samples: i.samples }))
    .sort((a, b) => ['error', 'warning', 'info'].indexOf(a.severity) - ['error', 'warning', 'info'].indexOf(b.severity));

  return {
    metadata: { title, language },
    divisions,
    source: { pageCount: tree.pageCount, pageLabels: tree.pageLabels, outline: tree.outline, documentId: tree.xmpDocumentId, creators: tree.xmpCreators },
    report: { stats, issues },
  };
}
