/**
 * Hidden drawings: a drawing whose art the page marks /Artifact (outside any MCID-bearing marked content) while its
 * labels, or the Figure it belongs to, are tagged. The art is invisible to the structure tree, so a reader gets the
 * labels without the drawing, or a Figure without part of what it shows. findOversizedArtifactSpans only sees one
 * oversized Artifact span at a time; this check is geometric: it clusters the page's Artifact paths and looks at what
 * tagged content sits on and around each cluster.
 *
 * A cluster (paths touching within CLUSTER_TOUCH_PT) is a hidden drawing when it paints at least MIN_PAINTS paths,
 * isn't a full-page background, and either
 * - lies mostly inside a tagged Figure's box (host 'figure': the art belongs to that Figure), or
 * - holds or touches labels that are a text-only Figure (host 'labels-figure': the labels were tagged as the Figure,
 *   the drawing left out), or
 * - holds or touches at least MIN_LABELS short tagged text items, each in a P or Span element made wholly of short text
 *   inside the padded box (host 'labels-text': the labels were tagged as ordinary text, the drawing left out).
 * The art must draw at least one curve (straight-line art beside short text is as often a ruled box or a frame) unless
 * its labels are themselves marked Figure: tagged Figure in the tree ('labels-figure'), or carrying a /Figure content
 * tag while their element is ordinary text (a text-only Figure retagged in the tree only, as retagTextOnlyFigures
 * does): there the producer called the labels a figure. Prose over the cluster (a run of more than LABEL_MAX_GLYPHS
 * glyphs, other than a Caption, mostly inside it) means a backdrop behind text, never a drawing. A cluster whose Artifact span also paints anything outside the cluster can't be wrapped on
 * its own and isn't reported. Recurring art (the same size and paint count on RECURRING_PAGES or more pages) is the
 * caller's to exclude (pdf-structure.validator.ts), as for oversized spans.
 *
 * Read-only. Geometry from the path-only page reader (path-only-figure-classifier.ts), so it sees what Seam-C sees.
 */
import type { PDFDict, PDFDocument } from 'pdf-lib';
import { decodePageContent } from './pdf-content-stream-io';
import { findOversizedArtifactSpans, nestedSpanContent, pageFormPaints } from './pdf-artifact-tagger';
import { pagePropertyMcids } from './table-content-tagger';
import { readPathOnlyPage, type PathOnlyPage, type PathOnlyPageItem } from './path-only-figure-classifier';

type Box = [number, number, number, number];

/** Paths whose boxes come within this many points join one cluster. */
export const CLUSTER_TOUCH_PT = 2;
/** A hidden drawing paints at least this many paths (a paths-only form counts each path it paints). */
export const MIN_PAINTS = 20;
/** Labels are looked for this far around the cluster's box. */
export const LABEL_PAD_PT = 12;
/** A label is a text run of at most this many glyphs; a longer one over the cluster is prose. */
export const LABEL_MAX_GLYPHS = 30;
/** Ordinary tagged labels needed for a 'labels-text' host. */
export const MIN_LABELS = 2;
/** Art of the same size and paint count on this many pages or more is recurring decoration. */
export const RECURRING_PAGES = 3;

export type HiddenDrawingHost =
  /** The art lies mostly inside this tagged Figure; it joins it. */
  | { kind: 'figure'; element: PDFDict; mcids: number[] }
  /** The labels are this text-only Figure; the art joins it. */
  | { kind: 'labels-figure'; element: PDFDict; mcids: number[] }
  /** The labels are these elements of short text; the art and the labels become one new Figure. */
  | { kind: 'labels-text'; elements: PDFDict[]; mcids: number[] };

/** One outermost /Artifact span holding the drawing's art (offsets in the page's decoded content). */
export interface HiddenDrawingSpan { tagNameStart: number; openOpStart: number; contentStart: number; closeOpStart: number; closeOpEnd: number }

export interface HiddenDrawing {
  pageNumber: number;
  /** device-space box of the art. */
  box: Box;
  /** paths it paints. */
  paints: number;
  host: HiddenDrawingHost;
  /** the Artifact spans to retag, in content order; each paints nothing but this drawing's art. */
  spans: HiddenDrawingSpan[];
  /** size and paint count, for the recurring-art exclusion (same across pages for the same art). */
  signature: string;
}

const area = (b: Box): number => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
const grow = (a: Box, b: Box): Box => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const near = (a: Box, b: Box, d: number): boolean => a[0] - d <= b[2] && b[0] - d <= a[2] && a[1] - d <= b[3] && b[1] - d <= a[3];
const overlap = (a: Box, b: Box): number => area([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]);
const pad = (b: Box, d: number): Box => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];

/** An Artifact path outside any MCID: the art a hidden drawing is made of. */
const isArt = (it: PathOnlyPageItem): boolean =>
  it.mcid === null && it.artifact && !!it.box && (it.kind === 'path' || (it.kind === 'form' && !!it.pathsOnly));
const paintsOf = (it: PathOnlyPageItem): number => (it.kind === 'form' ? Math.max(1, it.paths ?? 1) : 1);

/**
 * Union of boxes within CLUSTER_TOUCH_PT, through a coarse grid so a page of thousands of paths stays cheap. Boxes
 * must already lie on the page (findHiddenDrawings drops the rest), so the grid stays a page's size. Items sharing a
 * `spanOf` key (the Artifact span holding them) join one cluster too: a span is retagged whole, so it belongs to one
 * drawing.
 */
function cluster(items: PathOnlyPageItem[], spanOf: (it: PathOnlyPageItem) => number | undefined): PathOnlyPageItem[][] {
  const parent = items.map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const CELL = 50;
  const grid = new Map<string, number[]>();
  items.forEach((it, i) => {
    const b = pad(it.box as Box, CLUSTER_TOUCH_PT);
    for (let gx = Math.floor(b[0] / CELL); gx <= Math.floor(b[2] / CELL); gx++) {
      for (let gy = Math.floor(b[1] / CELL); gy <= Math.floor(b[3] / CELL); gy++) {
        const key = `${gx},${gy}`;
        const cell = grid.get(key);
        if (!cell) { grid.set(key, [i]); continue; }
        for (const j of cell) if (near(it.box as Box, items[j].box as Box, CLUSTER_TOUCH_PT)) parent[find(i)] = find(j);
        cell.push(i);
      }
    }
  });
  const bySpan = new Map<number, number>();
  items.forEach((it, i) => {
    const key = spanOf(it);
    if (key === undefined) return;
    const j = bySpan.get(key);
    if (j === undefined) bySpan.set(key, i); else parent[find(i)] = find(j);
  });
  const groups = new Map<number, PathOnlyPageItem[]>();
  items.forEach((it, i) => { const r = find(i); const g = groups.get(r); if (g) g.push(it); else groups.set(r, [it]); });
  return [...groups.values()];
}

/** The page's items grouped by the element that owns their MCID. */
function itemsByElement(page: PathOnlyPage): Map<PDFDict, { mcids: Set<number>; items: PathOnlyPageItem[] }> {
  const out = new Map<PDFDict, { mcids: Set<number>; items: PathOnlyPageItem[] }>();
  for (const it of page.items) {
    if (it.mcid === null || it.artifact) continue;
    const el = page.elementOf(it.mcid);
    if (!el) continue;
    const e = out.get(el) ?? { mcids: new Set<number>(), items: [] };
    e.mcids.add(it.mcid);
    e.items.push(it);
    out.set(el, e);
  }
  return out;
}

/**
 * The page's hidden drawings. Pass `page` (readPathOnlyPage) to reuse a read. Empty when the page can't be read.
 * Never throws.
 */
export function findHiddenDrawings(doc: PDFDocument, pageNumber: number, page?: PathOnlyPage | null): HiddenDrawing[] {
  try {
    const content = decodePageContent(doc, pageNumber);
    // No Artifact on the page, nothing hidden: skip the geometry read (the audit runs this on every page).
    if (content === null || !content.includes('/Artifact')) return [];
    // Fewer paint operators on the whole page than a drawing needs, and no form (whose own paints count): nothing to
    // cluster.
    if ((content.match(/(?:^|\s)(?:f\*?|F|S|s|B\*?|b\*?)(?=\s|$)/g)?.length ?? 0) < MIN_PAINTS && !/(?:^|\s)Do(?=\s|$)/.test(content)) return [];
    const read = page && page.pageNumber === pageNumber ? page : readPathOnlyPage(doc, pageNumber);
    if (!read) return [];
    const { width: pw, height: ph } = doc.getPage(pageNumber - 1).getSize();

    // Full-page backgrounds are page furniture, never a drawing; art off the page (or not finite) shows nothing.
    const art = read.items.filter(isArt).filter((it) => {
      const b = it.box as Box;
      if (!b.every(Number.isFinite) || b[2] < -pw || b[0] > 2 * pw || b[3] < -ph || b[1] > 2 * ph) return false;
      return !(b[2] - b[0] > 0.9 * pw && b[3] - b[1] > 0.9 * ph);
    }).map((it) => {
      // Clipped to a page's margin around the page, so the grid below stays bounded.
      const b = it.box as Box;
      return { ...it, box: [Math.max(b[0], -pw), Math.max(b[1], -ph), Math.min(b[2], 2 * pw), Math.min(b[3], 2 * ph)] as Box };
    });
    if (art.reduce((n, it) => n + paintsOf(it), 0) < MIN_PAINTS) return [];

    // Every outermost Artifact span on the page (opThreshold -1: all of them), to find what holds each cluster.
    const spans = findOversizedArtifactSpans(content, -1, pageFormPaints(doc, pageNumber), pagePropertyMcids(doc, pageNumber));
    const spanOf = (at: number) => spans.find((s) => s.contentStart <= at && at < s.closeOpStart);
    

    const elements = itemsByElement(read);
    const figures = [...elements.entries()].filter(([el]) => read.roleOf([...(elements.get(el)?.mcids ?? [])][0]) === 'Figure');
    const boxOf = (items: PathOnlyPageItem[]): Box | null =>
      items.reduce<Box | null>((b, it) => (it.box ? (b ? grow(b, it.box as Box) : (it.box as Box)) : b), null);

    const out: HiddenDrawing[] = [];
    for (const group of cluster(art, (it) => spanOf(it.at)?.contentStart)) {
      const paints = group.reduce((n, it) => n + paintsOf(it), 0);
      if (paints < MIN_PAINTS) continue;
      const curved = group.some((it) => it.curved);
      const box = boxOf(group) as Box;
      const around = pad(box, LABEL_PAD_PT);

      // Prose over the art: a backdrop behind text, never a drawing.
      // (a Caption inside the drawing's frame is the drawing's, not prose)
      const prose = read.items.some((it) => it.kind === 'text' && !it.artifact && it.box && (it.glyphs ?? 0) > LABEL_MAX_GLYPHS
        && overlap(it.box as Box, box) >= 0.5 * area(it.box as Box) && (it.mcid === null || read.roleOf(it.mcid) !== 'Caption'));
      if (prose) continue;

      // The Artifact spans holding the art must paint nothing else, or the art can't be wrapped on its own.
      const groupAt = new Set(group.map((it) => it.at));
      const held = new Map<number, (typeof spans)[number]>();
      let separable = true;
      for (const it of group) {
        const s = spanOf(it.at);
        if (!s) { separable = false; break; }
        held.set(s.contentStart, s);
      }
      if (!separable) continue;
      for (const s of held.values()) {
        // A shading, path or form with no box of its own, or inside the drawing's padded box (a gradient filling the
        // art's clip, say), is the drawing's; text or anything painted elsewhere is not.
        const strays = read.items.some((it) => it.at >= s.contentStart && it.at < s.closeOpStart && !groupAt.has(it.at)
          && (it.kind === 'text' || (!!it.box && overlap(it.box as Box, around) < 0.5 * area(it.box as Box))));
        // An Artifact nested inside would stay Artifact under the span's new Figure opener.
        if (strays || nestedSpanContent(content, s).artifact) { separable = false; break; }
      }
      if (!separable) continue;

      let host: HiddenDrawingHost | null = null;
      // Inside a tagged Figure's box.
      for (const [el, e] of figures) {
        const fb = boxOf(e.items);
        if (fb && overlap(box, fb) >= 0.5 * area(box)) { host = { kind: 'figure', element: el, mcids: [...e.mcids].sort((a, b) => a - b) }; break; }
      }
      // Labels that are a text-only Figure.
      if (!host) {
        for (const [el, e] of figures) {
          if (!e.items.every((it) => it.kind === 'text')) continue;
          if (e.items.some((it) => it.box && near(it.box as Box, around, 0))) {
            host = { kind: 'labels-figure', element: el, mcids: [...e.mcids].sort((a, b) => a - b) };
            break;
          }
        }
      }
      // Labels tagged as ordinary text: whole elements of short text inside the padded box.
      if (!host) {
        const labelEls: PDFDict[] = [];
        const labelMcids: number[] = [];
        let labelRuns = 0;
        for (const [el, e] of elements) {
          const role = read.roleOf([...e.mcids][0]);
          // Ordinary text only: a table cell, list item, heading or caption beside art is that structure's, not a label.
          if (role !== 'P' && role !== 'Span') continue;
          if (!e.items.some((it) => it.box && near(it.box as Box, around, 0))) continue;
          const allLabel = e.items.every((it) => it.kind === 'text' && it.box && (it.glyphs ?? 0) <= LABEL_MAX_GLYPHS
            && overlap(it.box as Box, around) >= 0.5 * area(it.box as Box));
          if (!allLabel) continue;
          labelEls.push(el);
          labelMcids.push(...e.mcids);
          labelRuns += e.items.length;
        }
        if (labelRuns >= MIN_LABELS) host = { kind: 'labels-text', elements: labelEls, mcids: labelMcids.sort((a, b) => a - b) };
      }
      if (!host) continue;
      if (!curved) {
        const hostMcids = new Set(host.mcids);
        const labelsMarkedFigure = host.kind === 'labels-figure'
          || (host.kind === 'labels-text' && read.items.some((it) => it.mcid !== null && hostMcids.has(it.mcid) && it.mcidTag === 'Figure'));
        if (!labelsMarkedFigure) continue;
      }

      out.push({
        pageNumber,
        box,
        paints,
        host,
        spans: [...held.values()].sort((a, b) => a.contentStart - b.contentStart)
          .map((s) => ({ tagNameStart: s.tagNameStart, openOpStart: s.openOpStart, contentStart: s.contentStart, closeOpStart: s.closeOpStart, closeOpEnd: s.closeOpEnd })),
        signature: `${Math.round(box[2] - box[0])}x${Math.round(box[3] - box[1])}:${paints}`,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** A hidden drawing's identity for an apply-time re-match: its box (rounded) and paint count. */
export interface HiddenDrawingKey { box: Box; paints: number }

export const hiddenDrawingKey = (d: HiddenDrawing): HiddenDrawingKey => ({ box: d.box.map((v) => Math.round(v)) as Box, paints: d.paints });

/** The drawing matching a key (same paint count, box within CLUSTER_TOUCH_PT on every side), or undefined. */
export function matchHiddenDrawing(drawings: HiddenDrawing[], key: HiddenDrawingKey): HiddenDrawing | undefined {
  return drawings.find((d) => d.paints === key.paints && d.box.every((v, i) => Math.abs(v - key.box[i]) <= CLUSTER_TOUCH_PT));
}
