/**
 * Book Model blocks and inlines to XHTML (EPUB-from-PDF Phase 1, PR 4).
 *
 *   heading     <h1>-<h6>, the certified level (no renumbering per file)
 *   para        <p>
 *   blockquote  <blockquote>
 *   list        <ol>/<ul>. When the printed labels are the native sequence
 *               (1, 2, 3 / a, b / i, ii, ...), a native list with type and
 *               start; otherwise the printed labels are kept as text in a
 *               list with role="list" (so list semantics survive
 *               list-style: none in WebKit).
 *   table       <table> with <caption>, thead/tbody/tfoot, th scope, rowspan,
 *               colspan, headers; /Summary as a visually hidden description
 *               (aria-describedby)
 *   figure      <figure><img alt> + <figcaption>; with a long description
 *               (PR J), <img aria-details> + <details><summary>Description
 *   aside       sidebar: <aside>; note: <aside role="note">. A note a
 *               reference links to (Phase 2, PR D): a footnote is <aside
 *               role="doc-footnote" epub:type="footnote">; a run of
 *               endnotes is <section role="doc-endnotes"> with an <ol>,
 *               each note an <li> carrying its id (doc-endnote is
 *               deprecated). Both end with a doc-backlink to the first
 *               reference. epub:type footnote/endnote (which some reading
 *               systems hide for pop-ups) only ever on a linked note.
 *   noteref     <a role="doc-noteref" epub:type="noteref"> to its note
 *   pagebreak   <div epub:type="pagebreak" role="doc-pagebreak" id
 *               aria-label="label"> between blocks, <span ...> in text
 *               (Phase 2, PR B); the writer gives each its id and label
 *
 * Inline: em, strong, span lang, abbr title, links to web addresses (http,
 * https, mailto, ftp, tel; others are dropped and reported) and to pages
 * (resolved by the writer to an anchor in the right file).
 */

import type { AsideBlock, Block, FigureBlock, Inline, ListBlock, ListItem, TableBlock, TableCell, IssueSeverity } from './book-model';
import type { ImageAsset } from './figure-images';

export class EpubWriterError extends Error {
  constructor(readonly code: 'TITLE_MISSING' | 'INVALID_IDENTIFIER' | 'IMAGE_MISSING' | 'FIGURE_WITHOUT_ALT' | 'NO_CONTENT', message: string) {
    super(message);
    this.name = 'EpubWriterError';
  }
}

export interface XhtmlContext {
  /** The link of a note reference to its note ('id' is the reference's own), or null when it has none. */
  noteRef(ref: number, note: number): { href: string; id: string } | null;
  /** The link back from a note to its first reference, or null. */
  noteBacklink(note: number): string | null;
  /** lang attributes for the writer's own English text ('' in an English book). */
  englishAttrs: string;
  /** Markup for the page-break marker of `pageIndex` ('' when the page has none). */
  pageBreak(pageIndex: number, block: boolean): string;
  /** "d003.xhtml#id" for a page target, or null when no block starts on or after that page. */
  resolvePage(pageIndex: number): string | null;
  assets: Record<string, ImageAsset>;
  /** A fresh id, unique in the book. */
  newId(prefix: string): string;
  report(code: string, severity: IssueSeverity, message: string, sample?: string): void;
}

// ─── XML escaping ────────────────────────────────────────────────────────

/** Drops characters XML 1.0 forbids (C0 controls other than tab/LF/CR, lone surrogates, U+FFFE/FFFF). */
function cleanXml(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || c >= 0x10000) out += ch;
  }
  return out;
}

export const xmlText = (s: string) => cleanXml(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const xmlAttr = (s: string) => xmlText(s).replace(/"/g, '&quot;');

const idAttr = (id: string | null) => (id ? ` id="${xmlAttr(id)}"` : '');
export const langAttrs = (lang: string | null) => (lang ? ` lang="${xmlAttr(lang)}" xml:lang="${xmlAttr(lang)}"` : '');

// ─── Inlines ─────────────────────────────────────────────────────────────

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'ftp:', 'tel:']);

function safeHref(uri: string): string | null {
  try {
    const url = new URL(uri.trim());
    return SAFE_PROTOCOLS.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

export function inlinesToXhtml(inlines: Inline[], ctx: XhtmlContext): string {
  let out = '';
  for (const i of inlines) {
    switch (i.kind) {
      case 'text': out += xmlText(i.text); break;
      case 'pagebreak': out += ctx.pageBreak(i.pageIndex, false); break;
      case 'break': out += '<br />'; break;
      case 'noteref': {
        const inner = inlinesToXhtml(i.children, ctx);
        const target = i.note !== null ? ctx.noteRef(i.ref, i.note) : null;
        out += target ? `<a href="${xmlAttr(target.href)}" id="${xmlAttr(target.id)}" role="doc-noteref" epub:type="noteref">${inner}</a>` : inner;
        break;
      }
      case 'em': out += `<em>${inlinesToXhtml(i.children, ctx)}</em>`; break;
      case 'strong': out += `<strong>${inlinesToXhtml(i.children, ctx)}</strong>`; break;
      case 'span': out += `<span${langAttrs(i.lang)}>${inlinesToXhtml(i.children, ctx)}</span>`; break;
      case 'abbr': out += `<abbr title="${xmlAttr(i.title)}">${inlinesToXhtml(i.children, ctx)}</abbr>`; break;
      case 'link': {
        const inner = inlinesToXhtml(i.children, ctx);
        let href: string | null;
        if (i.target.kind === 'uri') {
          href = safeHref(i.target.uri);
          if (!href) ctx.report('LINK_URI_DROPPED', 'warning', 'Links whose address is not a valid web, mail, FTP or phone address were kept as plain text.', i.target.uri.slice(0, 80));
        } else {
          href = ctx.resolvePage(i.target.pageIndex);
          if (!href) ctx.report('LINK_TARGET_UNRESOLVED', 'warning', 'Internal links to a page with no content on or after it were kept as plain text.', `page ${i.target.pageIndex + 1}`);
        }
        out += href ? `<a href="${xmlAttr(href)}">${inner}</a>` : inner;
        break;
      }
    }
  }
  return out;
}

// ─── Lists ───────────────────────────────────────────────────────────────

type OlType = '1' | 'a' | 'A' | 'i' | 'I';

const TYPE_BY_NUMBERING: Record<string, OlType> = {
  decimal: '1', 'lower-alpha': 'a', 'upper-alpha': 'A', 'lower-roman': 'i', 'upper-roman': 'I',
};

const ROMAN_VALUES: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };

function romanValue(s: string): number | null {
  const lower = s.toLowerCase();
  if (!/^[ivxlcdm]+$/.test(lower)) return null;
  let total = 0;
  for (let k = 0; k < lower.length; k++) {
    const v = ROMAN_VALUES[lower[k]];
    const next = ROMAN_VALUES[lower[k + 1]] ?? 0;
    total += v < next ? -v : v;
  }
  return total;
}

/** "(a)" -> "a", "1." -> "1", "iv)" -> "iv". */
const labelCore = (label: string) => label.trim().replace(/^[([]/, '').replace(/[.):\]]+$/, '');

function valueOf(core: string, type: OlType): number | null {
  if (type === '1') return /^\d+$/.test(core) ? Number(core) : null;
  if (type === 'a' || type === 'A') {
    if (!/^[a-z]$/i.test(core) || (type === 'a') !== (core === core.toLowerCase())) return null;
    return core.toLowerCase().charCodeAt(0) - 96;
  }
  if ((type === 'i') !== (core === core.toLowerCase())) return null;
  return romanValue(core);
}

/** The native <ol> for a list whose labels are a plain sequence, or null to keep the printed labels. */
function nativeOrdered(list: ListBlock): { type: OlType; start: number } | null {
  const labels = list.items.map((i) => i.label);
  if (labels.every((l) => l === null)) return { type: (list.numbering && TYPE_BY_NUMBERING[list.numbering]) || '1', start: 1 };
  if (labels.some((l) => l === null)) return null;
  const cores = labels.map((l) => labelCore(l!));
  let type: OlType | undefined = list.numbering ? TYPE_BY_NUMBERING[list.numbering] : undefined;
  if (!type) {
    const first = cores[0];
    if (/^\d+$/.test(first)) type = '1';
    else if (cores.every((c) => romanValue(c) !== null) && !(cores.length > 1 && cores.every((c, k) => c.length === 1 && c.toLowerCase().charCodeAt(0) - cores[0].toLowerCase().charCodeAt(0) === k))) {
      type = first === first.toLowerCase() ? 'i' : 'I';
    } else if (/^[a-z]$/i.test(first)) {
      type = first === first.toLowerCase() ? 'a' : 'A';
    } else {
      return null;
    }
  }
  const values = cores.map((c) => valueOf(c, type!));
  if (values.some((v) => v === null) || values.some((v, k) => v !== values[0]! + k)) return null;
  return { type, start: values[0]! };
}

const isBullet = (label: string | null) => label === null || /^[^\p{L}\p{N}]{1,2}$/u.test(label.trim());

function plainPara(b: Block | undefined): b is Extract<Block, { kind: 'para' }> {
  return !!b && b.kind === 'para' && b.id === null && b.lang === null;
}

function itemToXhtml(item: ListItem, label: string | null, ctx: XhtmlContext): string {
  const lbl = label ? `<span class="lbl">${xmlText(label)}</span> ` : '';
  if (item.blocks.length === 1 && plainPara(item.blocks[0])) {
    return `<li>${lbl}${inlinesToXhtml(item.blocks[0].inlines, ctx)}</li>`;
  }
  const first = item.blocks[0];
  if (lbl && first && first.kind === 'para') {
    return `<li><p${idAttr(first.id)}${langAttrs(first.lang)}>${lbl}${inlinesToXhtml(first.inlines, ctx)}</p>${blocksToXhtml(item.blocks.slice(1), ctx)}</li>`;
  }
  return `<li>${lbl}${blocksToXhtml(item.blocks, ctx)}</li>`;
}

function listToXhtml(list: ListBlock, ctx: XhtmlContext): string {
  const attrs = `${idAttr(list.id)}${langAttrs(list.lang)}`;
  if (list.ordered) {
    const native = nativeOrdered(list);
    if (native) {
      const typeAttr = native.type !== '1' ? ` type="${native.type}"` : '';
      const startAttr = native.start !== 1 ? ` start="${native.start}"` : '';
      return `<ol${attrs}${typeAttr}${startAttr}>${list.items.map((i) => itemToXhtml(i, null, ctx)).join('')}</ol>`;
    }
    return `<ol class="labelled" role="list"${attrs}>${list.items.map((i) => itemToXhtml(i, i.label, ctx)).join('')}</ol>`;
  }
  if (list.items.every((i) => isBullet(i.label))) {
    return `<ul${attrs}>${list.items.map((i) => itemToXhtml(i, null, ctx)).join('')}</ul>`;
  }
  return `<ul class="labelled" role="list"${attrs}>${list.items.map((i) => itemToXhtml(i, i.label, ctx)).join('')}</ul>`;
}

// ─── Tables ──────────────────────────────────────────────────────────────

function cellToXhtml(cell: TableCell, ctx: XhtmlContext): string {
  const tag = cell.header ? 'th' : 'td';
  let attrs = idAttr(cell.id);
  if (cell.header && (cell.scope === 'row' || cell.scope === 'col')) attrs += ` scope="${cell.scope}"`;
  if (cell.rowSpan > 1) attrs += ` rowspan="${cell.rowSpan}"`;
  if (cell.colSpan > 1) attrs += ` colspan="${cell.colSpan}"`;
  if (cell.headers.length > 0) attrs += ` headers="${xmlAttr(cell.headers.join(' '))}"`;
  const body = cell.blocks.length === 1 && plainPara(cell.blocks[0])
    ? inlinesToXhtml(cell.blocks[0].inlines, ctx)
    : blocksToXhtml(cell.blocks, ctx);
  return `<${tag}${attrs}>${body}</${tag}>`;
}

function tableToXhtml(table: TableBlock, ctx: XhtmlContext): string {
  let before = '';
  let describedBy = '';
  if (table.summary) {
    const sid = ctx.newId('table-summary');
    before = `<p id="${sid}" class="visually-hidden">${xmlText(table.summary)}</p>\n`;
    describedBy = ` aria-describedby="${sid}"`;
  }
  const rows = (rs: TableBlock['body']) => rs.map((r) => `<tr>${r.cells.map((c) => cellToXhtml(c, ctx)).join('')}</tr>`).join('\n');
  let out = `${before}<table${idAttr(table.id)}${langAttrs(table.lang)}${describedBy}>\n`;
  if (table.caption) out += `<caption>${inlinesToXhtml(table.caption, ctx)}</caption>\n`;
  if (table.head.length) out += `<thead>\n${rows(table.head)}\n</thead>\n`;
  if (table.body.length) out += `<tbody>\n${rows(table.body)}\n</tbody>\n`;
  if (table.foot.length) out += `<tfoot>\n${rows(table.foot)}\n</tfoot>\n`;
  return `${out}</table>`;
}

// ─── Figures ─────────────────────────────────────────────────────────────

function figureToXhtml(fig: FigureBlock, ctx: XhtmlContext): string {
  const asset = ctx.assets[fig.image.id];
  if (!asset) {
    throw new EpubWriterError('IMAGE_MISSING', `Figure ${fig.image.id}${fig.pageIndex !== null ? ` on page ${fig.pageIndex + 1}` : ''} has no image file; the build must not reach the writer with figure-image errors.`);
  }
  if (!fig.alt) {
    throw new EpubWriterError('FIGURE_WITHOUT_ALT', `Figure ${fig.image.id} has no alt text; the build must not reach the writer with conversion errors.`);
  }
  const cls = fig.formula ? ' class="formula"' : '';
  // A long description (PR J): the short alt on the image, the long text in
  // a <details> it points to. figcaption stays the figure's last child.
  const descId = fig.longDescription ? `desc-${fig.image.id}` : null;
  const details = descId ? `<details id="${xmlAttr(descId)}"><summary${ctx.englishAttrs}>Description</summary>${longDescriptionToXhtml(fig.longDescription!)}</details>` : '';
  const img = `<img src="../${xmlAttr(asset.href)}" alt="${xmlAttr(fig.alt)}"${descId ? ` aria-details="${xmlAttr(descId)}"` : ''} width="${asset.width}" height="${asset.height}"/>`;
  const caption = fig.caption ? `<figcaption>${inlinesToXhtml(fig.caption, ctx)}</figcaption>` : '';
  return `<figure${idAttr(fig.id)}${langAttrs(fig.lang)}${cls}>${img}${details}${caption}</figure>`;
}

/** Paragraphs at blank lines; other line breaks kept. */
function longDescriptionToXhtml(text: string): string {
  return text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
    .map((p) => `<p>${p.split('\n').map((l) => xmlText(l.trim())).join('<br/>')}</p>`).join('');
}

// ─── Blocks ──────────────────────────────────────────────────────────────

export function blockToXhtml(b: Block, ctx: XhtmlContext): string {
  const attrs = `${idAttr(b.id)}${langAttrs(b.lang)}`;
  switch (b.kind) {
    case 'heading': return `<h${b.level}${attrs}>${inlinesToXhtml(b.inlines, ctx)}</h${b.level}>`;
    case 'para': return `<p${attrs}>${inlinesToXhtml(b.inlines, ctx)}</p>`;
    case 'blockquote': return `<blockquote${attrs}>\n${blocksToXhtml(b.blocks, ctx)}\n</blockquote>`;
    case 'list': return listToXhtml(b, ctx);
    case 'table': return tableToXhtml(b, ctx);
    case 'figure': return figureToXhtml(b, ctx);
    case 'pagebreak': return ctx.pageBreak(b.pageIndex, true);
    case 'aside':
      if (b.role === 'note' && b.placement === 'footnote') {
        return `<aside class="note"${attrs} role="doc-footnote" epub:type="footnote">\n${blocksToXhtml(b.blocks, ctx)}${backlink(b, ctx)}\n</aside>`;
      }
      if (b.role === 'note' && b.placement === 'endnote') return blocksToXhtml([b], ctx);
      return b.role === 'note'
      ? `<aside class="note" role="note"${attrs}>\n${blocksToXhtml(b.blocks, ctx)}\n</aside>`
      : `<aside${attrs}>\n${blocksToXhtml(b.blocks, ctx)}\n</aside>`;
  }
}

function backlink(note: AsideBlock, ctx: XhtmlContext): string {
  const href = note.note !== undefined ? ctx.noteBacklink(note.note) : null;
  if (!href) return '';
  return `\n<p class="backlink"><a role="doc-backlink" href="${xmlAttr(href)}"><span aria-hidden="true">\u21A9</span><span class="visually-hidden"${ctx.englishAttrs}>Back to text</span></a></p>`;
}

const isEndnote = (b: Block | undefined): b is AsideBlock => !!b && b.kind === 'aside' && b.placement === 'endnote';

/** A run of endnotes (and the page markers between them) as one doc-endnotes section; labelled by a heading just before it. */
function endnotesToXhtml(blocks: Block[], start: number, ctx: XhtmlContext): { xhtml: string; next: number } {
  const items: string[] = [];
  let pending = '';
  let j = start;
  while (j < blocks.length) {
    const b = blocks[j];
    if (isEndnote(b)) {
      items.push(`<li${idAttr(b.id)}${langAttrs(b.lang)} epub:type="endnote">${pending}\n${blocksToXhtml(b.blocks, ctx)}${backlink(b, ctx)}\n</li>`);
      pending = '';
    } else if (b.kind === 'pagebreak') {
      let k = j;
      while (k < blocks.length && blocks[k].kind === 'pagebreak') k++;
      if (!isEndnote(blocks[k])) break; // markers after the last note stay outside the section
      pending += ctx.pageBreak(b.pageIndex, true);
    } else {
      break;
    }
    j++;
  }
  let h = start - 1;
  while (h >= 0 && blocks[h].kind === 'pagebreak') h--;
  const heading = h >= 0 ? blocks[h] : undefined;
  const labelledBy = heading && heading.kind === 'heading' && heading.id ? ` aria-labelledby="${xmlAttr(heading.id)}"` : '';
  return {
    xhtml: `<section role="doc-endnotes" epub:type="endnotes"${labelledBy}>\n<ol class="labelled notes" role="list">\n${items.join('\n')}\n</ol>\n</section>`,
    next: j,
  };
}

export function blocksToXhtml(blocks: Block[], ctx: XhtmlContext): string {
  const out: string[] = [];
  for (let i = 0; i < blocks.length; i++) {
    if (isEndnote(blocks[i])) {
      const run = endnotesToXhtml(blocks, i, ctx);
      out.push(run.xhtml);
      i = run.next - 1;
    } else {
      out.push(blockToXhtml(blocks[i], ctx));
    }
  }
  return out.join('\n');
}
