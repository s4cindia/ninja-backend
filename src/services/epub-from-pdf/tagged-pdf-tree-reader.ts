/**
 * Tagged PDF tree reader (EPUB-from-certified-PDF, Phase 1, PR 1).
 *
 * Reads a tagged PDF's whole logical structure, in tag order, with what the
 * EPUB converter needs and the zone extractor (tagged-pdf-extractor.ts)
 * flattens away: every element with its standard role (through the RoleMap)
 * AND its raw tag, ID, Lang, Alt and ActualText kept apart, attributes
 * (ClassMap + /A: Scope, Headers, RowSpan, ColSpan, ListNumbering, ...),
 * the text and font of every marked-content run it owns, and link targets.
 * Plus document facts: language, titles, page labels, bookmarks.
 *
 * Read-only. Nothing here writes to a PDF, and it shares no code path with
 * the remediation pipeline: a new file, not a change to the extractor.
 *
 * Text comes from pdfjs (getTextContent with marked content), keyed the way
 * pdfjs keys it -- `p{pageObj}_mc{mcid}` -- so MCIDs inside Form XObjects
 * resolve too. The structure comes from pdf-lib, because pdfjs's own
 * getStructTree is per page and drops attributes, IDs and the
 * Alt/ActualText distinction.
 *
 * Event loop: built to share a worker with remediation. pdf-lib parses in
 * chunks (parseSpeed), pdfjs works page by page with page.cleanup() after
 * each, and the structure walk is iterative and yields every
 * YIELD_EVERY_ELEMENTS elements -- no synchronous pass over the whole book.
 * The input is a plain byte array and the output plain JSON, so the
 * orchestrator (PR 5b) can also run it in a worker thread.
 */

import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFStream, PDFString,
  ParseSpeeds, decodePDFRawStream, PDFRawStream, PDFBool,
} from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import path from 'path';
import { pathToFileURL } from 'url';
import { pdfParserService } from '../pdf/pdf-parser.service';
import { createYielder, yieldToEventLoop } from '../../utils/event-loop-lag';

pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(
  path.join(process.cwd(), 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.worker.mjs'),
).href;

const YIELD_EVERY_ELEMENTS = 200;
const MAX_DEPTH = 200;
const MAX_ROLEMAP_HOPS = 10;

/** Standard structure types (PDF 1.7 + PDF 2.0). A RoleMap chain stops at the first of these. */
const STANDARD_TAGS = new Set([
  'Document', 'DocumentFragment', 'Part', 'Art', 'Sect', 'Div', 'BlockQuote', 'Caption', 'TOC', 'TOCI',
  'Index', 'NonStruct', 'Private', 'Aside', 'Title', 'FENote', 'Sub',
  'P', 'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'L', 'LI', 'Lbl', 'LBody',
  'Table', 'TR', 'TH', 'TD', 'THead', 'TBody', 'TFoot',
  'Span', 'Quote', 'Note', 'Reference', 'BibEntry', 'Code', 'Link', 'Annot', 'Ruby', 'RB', 'RT', 'RP',
  'Warichu', 'WT', 'WP', 'Em', 'Strong', 'Figure', 'Formula', 'Form', 'Artifact',
]);

// ─── Output types (plain JSON) ───────────────────────────────────────────

export type AttributeValue = string | number | boolean | null | AttributeValue[];

export interface TreeTextRun {
  text: string;
  /** Index into TaggedPdfTree.fonts, or null when pdfjs reported none. */
  font: number | null;
  /** pdfjs saw an end of line after this run. */
  eol: boolean;
}

/** A marked-content sequence owned by an element (an MCR, or an integer kid). */
export interface TreeContent {
  kind: 'content';
  pageIndex: number | null;
  mcid: number;
  /** In a Form XObject rather than the page's own content stream. */
  inXObject: boolean;
  /** Its text, in content-stream order; empty for images and paths. */
  runs: TreeTextRun[];
  /** pdfjs met this marked content on the page (text or not). */
  found: boolean;
}

/** An object reference (OBJR): a link or other annotation owned by an element. */
export interface TreeObjectRef {
  kind: 'object';
  pageIndex: number | null;
  subtype: string | null;
  /** Link annotations: an external URI... */
  uri: string | null;
  /** ...or an internal destination's page (named destinations resolved). */
  destPageIndex: number | null;
  /** The annotation's /Contents, used as the link's description. */
  contents: string | null;
}

export interface TreeElement {
  kind: 'element';
  /** The tag as written (/S). */
  rawTag: string;
  /** The standard role after the RoleMap; equals rawTag when standard or unmapped. */
  role: string;
  /** rawTag resolved to a standard type (false: an unknown custom tag). */
  standard: boolean;
  id: string | null;
  lang: string | null;
  alt: string | null;
  actualText: string | null;
  /** Abbreviation expansion (/E). */
  expansion: string | null;
  title: string | null;
  /** The element's object ("12R"), for /Ref links between elements; null for a direct dictionary. */
  key: string | null;
  /** /Ref (PDF 2.0): the objects of the elements this one refers to, e.g. a Reference's note. */
  refs: string[];
  /** ClassMap attributes, then /A attributes over them (owner prefixes dropped). */
  attributes: Record<string, AttributeValue>;
  pageIndex: number | null;
  children: TreeNode[];
}

export type TreeNode = TreeElement | TreeContent | TreeObjectRef;

export interface TreeFont {
  name: string;
  bold: boolean;
  italic: boolean;
  black: boolean;
}

export interface OutlineEntry {
  title: string;
  pageIndex: number | null;
  children: OutlineEntry[];
}

export interface TaggedPdfTreeStats {
  elements: number;
  contentRefs: number;
  /** Content refs pdfjs met on their page. */
  contentRefsFound: number;
  objectRefs: number;
  maxDepth: number;
  /** Raw tags that resolve to no standard type, with counts. */
  nonStandardTags: Record<string, number>;
  /** Nodes skipped: cycles, depth limit, unreadable entries. */
  skipped: number;
}

export interface TaggedPdfTree {
  pageCount: number;
  /** /MarkInfo /Marked. */
  marked: boolean;
  /** Catalog /Lang; null when unset (the converter refuses such a PDF). */
  lang: string | null;
  infoTitle: string | null;
  xmpTitle: string | null;
  /** XMP xmpMM:DocumentID (else InstanceID), or null. */
  xmpDocumentId: string | null;
  /** XMP dc:creator entries, in order (empty when unset). Prefills the EPUB's creators. */
  xmpCreators: string[];
  /** Printed page labels by page index, or null when the PDF defines none. */
  pageLabels: string[] | null;
  outline: OutlineEntry[];
  /** Children of the StructTreeRoot, in tag order; empty when untagged. */
  root: TreeNode[];
  fonts: TreeFont[];
  stats: TaggedPdfTreeStats;
}

// ─── pdf-lib value helpers ───────────────────────────────────────────────

function textOf(value: unknown): string | null {
  if (value instanceof PDFString || value instanceof PDFHexString) return value.decodeText();
  if (value instanceof PDFName) return value.decodeText();
  return null;
}

function nameOf(value: unknown): string | null {
  return value instanceof PDFName ? value.decodeText() : null;
}

function refKey(ref: PDFRef): string {
  // Matches pdfjs's Ref#toString: "12R", or "12R3" for a non-zero generation.
  return ref.generationNumber === 0 ? `${ref.objectNumber}R` : `${ref.objectNumber}R${ref.generationNumber}`;
}

function toAttributeValue(doc: PDFDocument, value: unknown, depth = 0): AttributeValue {
  if (depth > 4) return null;
  const v = value instanceof PDFRef ? doc.context.lookup(value) : value;
  if (v instanceof PDFNumber) return v.asNumber();
  if (v instanceof PDFBool) return v.asBoolean();
  const text = textOf(v);
  if (text !== null) return text;
  if (v instanceof PDFArray) {
    const out: AttributeValue[] = [];
    for (let i = 0; i < v.size(); i++) out.push(toAttributeValue(doc, v.get(i), depth + 1));
    return out;
  }
  return null;
}

/** Copies one attribute dictionary's entries (except /O, the owner) into `into`. */
function mergeAttributeDict(doc: PDFDocument, dict: PDFDict, into: Record<string, AttributeValue>): void {
  for (const [key, value] of dict.entries()) {
    const k = key.decodeText();
    if (k === 'O') continue;
    into[k] = toAttributeValue(doc, value);
  }
}

/** /A or a ClassMap entry: a dict, or an array of dicts (with optional revision numbers). */
function mergeAttributeObjects(doc: PDFDocument, value: unknown, into: Record<string, AttributeValue>): void {
  const v = value instanceof PDFRef ? doc.context.lookup(value) : value;
  if (v instanceof PDFDict) {
    mergeAttributeDict(doc, v, into);
  } else if (v instanceof PDFArray) {
    for (let i = 0; i < v.size(); i++) {
      const item = v.get(i);
      const d = item instanceof PDFRef ? doc.context.lookup(item) : item;
      if (d instanceof PDFDict) mergeAttributeDict(doc, d, into);
    }
  }
}

// ─── Document-level facts ────────────────────────────────────────────────

const unescapeXml = (s: string) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();

function readXmp(catalog: PDFDict): string | null {
  try {
    const meta = catalog.lookup(PDFName.of('Metadata'));
    if (!(meta instanceof PDFStream)) return null;
    const bytes = meta instanceof PDFRawStream ? decodePDFRawStream(meta).decode() : meta.getContents();
    return Buffer.from(bytes).toString('utf8');
  } catch {
    return null;
  }
}

function readXmpTitle(xml: string | null): string | null {
  const m = xml ? /<dc:title>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/i.exec(xml) : null;
  return m ? unescapeXml(m[1]) || null : null;
}

/** XMP dc:creator: every rdf:li of its Seq/Bag, non-empty and in order. */
function readXmpCreators(xml: string | null): string[] {
  const block = xml ? /<dc:creator>([\s\S]*?)<\/dc:creator>/i.exec(xml) : null;
  if (!block) return [];
  return [...block[1].matchAll(/<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/gi)].map((m) => unescapeXml(m[1])).filter((c) => c.length > 0);
}

/** xmpMM:DocumentID, else xmpMM:InstanceID; written as an attribute or as an element. */
function readXmpDocumentId(xml: string | null): string | null {
  if (!xml) return null;
  for (const name of ['DocumentID', 'InstanceID']) {
    const m = new RegExp(`xmpMM:${name}\\s*=\\s*"([^"]*)"`).exec(xml) ?? new RegExp(`<xmpMM:${name}>([^<]*)</xmpMM:${name}>`).exec(xml);
    const id = m ? unescapeXml(m[1]) : '';
    if (id) return id;
  }
  return null;
}

function readRoleMap(doc: PDFDocument, root: PDFDict): Map<string, string> {
  const map = new Map<string, string>();
  const rm = root.lookup(PDFName.of('RoleMap'));
  if (rm instanceof PDFDict) {
    for (const [key, value] of rm.entries()) {
      const target = nameOf(value instanceof PDFRef ? doc.context.lookup(value) : value);
      if (target) map.set(key.decodeText(), target);
    }
  }
  return map;
}

function resolveRole(rawTag: string, roleMap: Map<string, string>): { role: string; standard: boolean } {
  let tag = rawTag;
  const seen = new Set<string>();
  for (let hop = 0; hop < MAX_ROLEMAP_HOPS && !STANDARD_TAGS.has(tag); hop++) {
    const next = roleMap.get(tag);
    if (!next || seen.has(next)) break;
    seen.add(tag);
    tag = next;
  }
  return { role: tag, standard: STANDARD_TAGS.has(tag) };
}

/** Named destinations from the catalog's /Dests dict and /Names /Dests name tree. */
function readNamedDests(doc: PDFDocument, catalog: PDFDict): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const dests = catalog.lookup(PDFName.of('Dests'));
  if (dests instanceof PDFDict) {
    for (const [k, v] of dests.entries()) out.set(k.decodeText(), v);
  }
  const names = catalog.lookup(PDFName.of('Names'));
  const tree = names instanceof PDFDict ? names.lookup(PDFName.of('Dests')) : undefined;
  const stack: unknown[] = tree ? [tree] : [];
  let guard = 0;
  while (stack.length > 0 && guard++ < 10000) {
    const nodeRaw = stack.pop();
    const node = nodeRaw instanceof PDFRef ? doc.context.lookup(nodeRaw) : nodeRaw;
    if (!(node instanceof PDFDict)) continue;
    const pairs = node.lookup(PDFName.of('Names'));
    if (pairs instanceof PDFArray) {
      for (let i = 0; i + 1 < pairs.size(); i += 2) {
        const key = textOf(pairs.get(i));
        if (key !== null) out.set(key, pairs.get(i + 1));
      }
    }
    const kids = node.lookup(PDFName.of('Kids'));
    if (kids instanceof PDFArray) for (let i = 0; i < kids.size(); i++) stack.push(kids.get(i));
  }
  return out;
}

function destToPageIndex(
  doc: PDFDocument,
  dest: unknown,
  pageIndexByRef: Map<string, number>,
  namedDests: Map<string, unknown>,
  depth = 0,
): number | null {
  if (depth > 3 || dest === undefined || dest === null) return null;
  const d = dest instanceof PDFRef ? doc.context.lookup(dest) : dest;
  const name = textOf(d);
  if (name !== null) return destToPageIndex(doc, namedDests.get(name), pageIndexByRef, namedDests, depth + 1);
  if (d instanceof PDFDict) return destToPageIndex(doc, d.get(PDFName.of('D')), pageIndexByRef, namedDests, depth + 1);
  if (d instanceof PDFArray && d.size() > 0) {
    const target = d.get(0);
    if (target instanceof PDFRef) return pageIndexByRef.get(refKey(target)) ?? null;
    if (target instanceof PDFNumber) return target.asNumber();
  }
  return null;
}

// ─── pdfjs: text and fonts per marked-content id ─────────────────────────

interface PdfjsTextItem { str?: string; fontName?: string; hasEOL?: boolean; type?: string; id?: string }

interface McText { runs: TreeTextRun[] }

async function readMarkedContentText(
  bytes: Uint8Array,
): Promise<{ byId: Map<string, McText>; fonts: TreeFont[]; outlineRaw: unknown[] | null; getPageIndex: (ref: unknown) => Promise<number | null>; destroy: () => Promise<void>; getDestination: (name: string) => Promise<unknown[] | null> }> {
  const pdf = await pdfjsLib.getDocument({
    data: bytes.slice(),
    useSystemFonts: false,
    disableFontFace: true,
    isEvalSupported: false,
  }).promise;

  const byId = new Map<string, McText>();
  const fonts: TreeFont[] = [];
  const fontIndex = new Map<string, number>();

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    try {
      const content = await page.getTextContent({ includeMarkedContent: true });
      const items = content.items as PdfjsTextItem[];

      // Fonts: pdfjs only hands font objects (name, bold, italic) to the
      // page's commonObjs once an operator list was built.
      const fontIds = new Set(items.map((i) => i.fontName).filter((f): f is string => !!f));
      const missing = [...fontIds].filter((id) => !page.commonObjs.has(id));
      if (missing.length > 0) await page.getOperatorList();
      for (const id of fontIds) {
        if (fontIndex.has(id)) continue;
        let font: TreeFont = { name: id, bold: false, italic: false, black: false };
        if (page.commonObjs.has(id)) {
          const f = page.commonObjs.get(id) as { name?: string; bold?: boolean; italic?: boolean; black?: boolean };
          font = { name: f.name ?? id, bold: !!f.bold, italic: !!f.italic, black: !!f.black };
        }
        fontIndex.set(id, fonts.length);
        fonts.push(font);
      }

      const stack: (McText | null)[] = [];
      for (const item of items) {
        if (item.type === 'beginMarkedContentProps' || item.type === 'beginMarkedContent') {
          let entry: McText | null = null;
          if (item.type === 'beginMarkedContentProps' && item.id) {
            entry = byId.get(item.id) ?? { runs: [] };
            byId.set(item.id, entry);
          }
          stack.push(entry);
        } else if (item.type === 'endMarkedContent') {
          stack.pop();
        } else if (typeof item.str === 'string') {
          // Innermost marked content with an id owns the text.
          let owner: McText | null = null;
          for (let i = stack.length - 1; i >= 0 && !owner; i--) owner = stack[i];
          if (owner && (item.str !== '' || item.hasEOL)) {
            owner.runs.push({
              text: item.str,
              font: item.fontName ? fontIndex.get(item.fontName) ?? null : null,
              eol: !!item.hasEOL,
            });
          }
        }
      }
    } finally {
      page.cleanup();
    }
    await yieldToEventLoop();
  }

  const outlineRaw = (await pdf.getOutline()) as unknown[] | null;
  return {
    byId,
    fonts,
    outlineRaw,
    getPageIndex: async (ref: unknown) => {
      try {
        return await pdf.getPageIndex(ref as never);
      } catch {
        return null;
      }
    },
    getDestination: async (name: string) => {
      try {
        return (await pdf.getDestination(name)) as unknown[] | null;
      } catch {
        return null;
      }
    },
    destroy: () => pdf.destroy(),
  };
}

interface PdfjsOutlineItem { title?: string; dest?: string | unknown[] | null; items?: PdfjsOutlineItem[] }

async function readOutline(
  raw: unknown[] | null,
  getDestination: (name: string) => Promise<unknown[] | null>,
  getPageIndex: (ref: unknown) => Promise<number | null>,
): Promise<OutlineEntry[]> {
  const convert = async (items: PdfjsOutlineItem[], depth: number): Promise<OutlineEntry[]> => {
    const out: OutlineEntry[] = [];
    if (depth > 20) return out;
    for (const item of items) {
      let dest = item.dest ?? null;
      if (typeof dest === 'string') dest = await getDestination(dest);
      let pageIndex: number | null = null;
      if (Array.isArray(dest) && dest.length > 0) {
        const target = dest[0];
        pageIndex = typeof target === 'number' ? target : await getPageIndex(target);
      }
      out.push({ title: item.title ?? '', pageIndex, children: await convert(item.items ?? [], depth + 1) });
    }
    return out;
  };
  return raw ? convert(raw as PdfjsOutlineItem[], 0) : [];
}

// ─── The structure walk ──────────────────────────────────────────────────

interface WalkContext {
  doc: PDFDocument;
  roleMap: Map<string, string>;
  classMap: PDFDict | null;
  pageIndexByRef: Map<string, number>;
  pageKeyByIndex: string[];
  namedDests: Map<string, unknown>;
  text: Map<string, McText>;
  stats: TaggedPdfTreeStats;
  visited: Set<string>;
  yieldMaybe: () => Promise<void>;
}

function pageIndexOf(ctx: WalkContext, pg: unknown): number | null {
  return pg instanceof PDFRef ? ctx.pageIndexByRef.get(refKey(pg)) ?? null : null;
}

function contentNode(ctx: WalkContext, pageIndex: number | null, mcid: number, inXObject: boolean): TreeContent {
  ctx.stats.contentRefs++;
  const pageKey = pageIndex !== null ? ctx.pageKeyByIndex[pageIndex] : undefined;
  const mc = pageKey ? ctx.text.get(`p${pageKey}_mc${mcid}`) : undefined;
  if (mc) ctx.stats.contentRefsFound++;
  return { kind: 'content', pageIndex, mcid, inXObject, runs: mc ? mc.runs : [], found: !!mc };
}

function objectNode(ctx: WalkContext, objr: PDFDict, inheritedPage: number | null): TreeObjectRef {
  ctx.stats.objectRefs++;
  const pageIndex = pageIndexOf(ctx, objr.get(PDFName.of('Pg'))) ?? inheritedPage;
  const obj = objr.lookup(PDFName.of('Obj'));
  const node: TreeObjectRef = { kind: 'object', pageIndex, subtype: null, uri: null, destPageIndex: null, contents: null };
  if (!(obj instanceof PDFDict)) return node;
  node.subtype = nameOf(obj.get(PDFName.of('Subtype')));
  node.contents = textOf(obj.lookup(PDFName.of('Contents')));
  if (node.subtype === 'Link') {
    const action = obj.lookup(PDFName.of('A'));
    if (action instanceof PDFDict) {
      const s = nameOf(action.get(PDFName.of('S')));
      if (s === 'URI') node.uri = textOf(action.lookup(PDFName.of('URI')));
      else if (s === 'GoTo') node.destPageIndex = destToPageIndex(ctx.doc, action.get(PDFName.of('D')), ctx.pageIndexByRef, ctx.namedDests);
    }
    if (node.uri === null && node.destPageIndex === null) {
      node.destPageIndex = destToPageIndex(ctx.doc, obj.get(PDFName.of('Dest')), ctx.pageIndexByRef, ctx.namedDests);
    }
  }
  return node;
}

function readAttributes(ctx: WalkContext, dict: PDFDict): Record<string, AttributeValue> {
  const attrs: Record<string, AttributeValue> = {};
  // ClassMap first; /A overrides (ISO 32000-1 §14.7.5.2).
  const c = dict.get(PDFName.of('C'));
  if (c && ctx.classMap) {
    const cv = c instanceof PDFRef ? ctx.doc.context.lookup(c) : c;
    const classNames: string[] = [];
    if (cv instanceof PDFName) classNames.push(cv.decodeText());
    else if (cv instanceof PDFArray) for (let i = 0; i < cv.size(); i++) { const n = nameOf(cv.get(i)); if (n) classNames.push(n); }
    for (const name of classNames) {
      const entry = ctx.classMap.get(PDFName.of(name));
      if (entry) mergeAttributeObjects(ctx.doc, entry, attrs);
    }
  }
  const a = dict.get(PDFName.of('A'));
  if (a) mergeAttributeObjects(ctx.doc, a, attrs);
  return attrs;
}

interface Frame {
  /** The struct entry to read: an element dict, MCR/OBJR dict, integer MCID, array or ref. */
  value: unknown;
  parent: TreeNode[];
  pageIndex: number | null;
  depth: number;
}

/** /Ref: an array of (indirect) structure elements. */
function readRefs(dict: PDFDict): string[] {
  const ref = dict.get(PDFName.of('Ref'));
  const items = ref instanceof PDFArray ? ref.asArray() : ref instanceof PDFRef ? [ref] : [];
  return items.filter((r): r is PDFRef => r instanceof PDFRef).map(refKey);
}

/** Iterative, yielding walk; children are appended in /K order. */
async function walk(ctx: WalkContext, rootKids: unknown, out: TreeNode[]): Promise<void> {
  const stack: Frame[] = [{ value: rootKids, parent: out, pageIndex: null, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.depth > MAX_DEPTH) { ctx.stats.skipped++; continue; }
    let value = frame.value;
    let objectKey: string | null = null;

    if (value instanceof PDFRef) {
      const key = refKey(value);
      objectKey = key;
      if (ctx.visited.has(key)) { ctx.stats.skipped++; continue; }
      ctx.visited.add(key);
      value = ctx.doc.context.lookup(value);
    }

    if (value instanceof PDFNumber) {
      frame.parent.push(contentNode(ctx, frame.pageIndex, value.asNumber(), false));
      continue;
    }

    if (value instanceof PDFArray) {
      // Push in reverse so the first kid is processed first.
      for (let i = value.size() - 1; i >= 0; i--) {
        stack.push({ value: value.get(i), parent: frame.parent, pageIndex: frame.pageIndex, depth: frame.depth + 1 });
      }
      continue;
    }

    if (!(value instanceof PDFDict)) {
      if (value !== undefined && value !== null) ctx.stats.skipped++;
      continue;
    }

    const type = nameOf(value.get(PDFName.of('Type')));
    if (type === 'MCR') {
      const mcid = value.get(PDFName.of('MCID'));
      if (mcid instanceof PDFNumber) {
        const pageIndex = pageIndexOf(ctx, value.get(PDFName.of('Pg'))) ?? frame.pageIndex;
        frame.parent.push(contentNode(ctx, pageIndex, mcid.asNumber(), value.has(PDFName.of('Stm'))));
      } else {
        ctx.stats.skipped++;
      }
      continue;
    }
    if (type === 'OBJR') {
      frame.parent.push(objectNode(ctx, value, frame.pageIndex));
      continue;
    }

    const rawTag = nameOf(value.get(PDFName.of('S')));
    if (!rawTag) { ctx.stats.skipped++; continue; }

    await ctx.yieldMaybe();
    ctx.stats.elements++;
    ctx.stats.maxDepth = Math.max(ctx.stats.maxDepth, frame.depth);
    const { role, standard } = resolveRole(rawTag, ctx.roleMap);
    if (!standard) ctx.stats.nonStandardTags[rawTag] = (ctx.stats.nonStandardTags[rawTag] ?? 0) + 1;

    const pageIndex = pageIndexOf(ctx, value.get(PDFName.of('Pg'))) ?? frame.pageIndex;
    const element: TreeElement = {
      kind: 'element',
      rawTag,
      role,
      standard,
      id: textOf(value.lookup(PDFName.of('ID'))),
      lang: textOf(value.lookup(PDFName.of('Lang'))),
      alt: textOf(value.lookup(PDFName.of('Alt'))),
      actualText: textOf(value.lookup(PDFName.of('ActualText'))),
      expansion: textOf(value.lookup(PDFName.of('E'))),
      title: textOf(value.lookup(PDFName.of('T'))),
      key: objectKey,
      refs: readRefs(value),
      attributes: readAttributes(ctx, value),
      pageIndex,
      children: [],
    };
    frame.parent.push(element);

    const kids = value.get(PDFName.of('K'));
    if (kids !== undefined) stack.push({ value: kids, parent: element.children, pageIndex, depth: frame.depth + 1 });
  }
}

// ─── Public API ──────────────────────────────────────────────────────────

/**
 * Reads the whole tagged structure of a PDF. An untagged PDF returns an
 * empty `root` (the caller decides that it can't be converted); a PDF
 * that can't be parsed throws.
 */
export async function readTaggedPdfTree(bytes: Uint8Array): Promise<TaggedPdfTree> {
  const doc = await PDFDocument.load(bytes, { parseSpeed: ParseSpeeds.Fast, updateMetadata: false });
  const pages = doc.getPages();
  const pageIndexByRef = new Map<string, number>();
  const pageKeyByIndex: string[] = [];
  pages.forEach((page, i) => {
    const key = refKey(page.ref);
    pageIndexByRef.set(key, i);
    pageKeyByIndex.push(key);
  });

  const catalog = doc.catalog;
  const markInfo = catalog.lookup(PDFName.of('MarkInfo'));
  const marked = markInfo instanceof PDFDict && (markInfo.get(PDFName.of('Marked')) as PDFBool | undefined)?.asBoolean?.() === true;
  const xmp = readXmp(catalog);

  const stats: TaggedPdfTreeStats = {
    elements: 0, contentRefs: 0, contentRefsFound: 0, objectRefs: 0, maxDepth: 0, nonStandardTags: {}, skipped: 0,
  };

  const text = await readMarkedContentText(bytes);
  try {
    const structRoot = catalog.lookup(PDFName.of('StructTreeRoot'));
    const root: TreeNode[] = [];
    if (structRoot instanceof PDFDict) {
      const classMap = structRoot.lookup(PDFName.of('ClassMap'));
      const ctx: WalkContext = {
        doc,
        roleMap: readRoleMap(doc, structRoot),
        classMap: classMap instanceof PDFDict ? classMap : null,
        pageIndexByRef,
        pageKeyByIndex,
        namedDests: readNamedDests(doc, catalog),
        text: text.byId,
        stats,
        visited: new Set(),
        yieldMaybe: createYielder(YIELD_EVERY_ELEMENTS),
      };
      await walk(ctx, structRoot.get(PDFName.of('K')), root);
    }

    return {
      pageCount: pages.length,
      marked,
      lang: textOf(catalog.lookup(PDFName.of('Lang'))),
      infoTitle: doc.getTitle() ?? null,
      xmpTitle: readXmpTitle(xmp),
      xmpDocumentId: readXmpDocumentId(xmp),
      xmpCreators: readXmpCreators(xmp),
      pageLabels: pdfParserService.extractPageLabels(doc, pages.length) ?? null,
      outline: await readOutline(text.outlineRaw, text.getDestination, text.getPageIndex),
      root,
      fonts: text.fonts,
      stats,
    };
  } finally {
    await text.destroy();
  }
}
