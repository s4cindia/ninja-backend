/**
 * Path-only Figure rule (pure; path-only-figure-classifier.ts reads a page and
 * applies it): whether a tagged Figure whose content is only
 * painted vector paths (no image and no text of its own) is decoration that
 * belongs in an Artifact, or a real drawing that stays a Figure.
 *
 * The Figure's painted paths are split into clusters (path boxes within
 * CLUSTER_TOUCH_PT of each other join one cluster), and each cluster gets a
 * kind. A panel's backdrop (a path with prose over it that holds other
 * paths, such as an icon set on the panel) is a cluster of its own: what it
 * holds is judged apart, not merged into one large shape with it.
 *  - rule:          thinner than RULE_MAX_THICKNESS_PT.
 *  - banner:        a band at most BANNER_MAX_HEIGHT x body size tall, at
 *                   least BANNER_MIN_ASPECT x as wide as tall, with at most
 *                   BANNER_MAX_PATHS paths, and any text on it heading-size
 *                   (body size or larger).
 *  - frame-image:   holds at least FRAME_IMAGE_INSIDE of an image Figure's box,
 *                   the image covers at least FRAME_IMAGE_COVER of the
 *                   cluster, at most FRAME_MAX_PATHS paths, and no labels.
 *  - backdrop-text: encloses prose (see readsAsProse), with at most
 *                   BACKDROP_MAX_PATHS paths.
 *  - icon:          its larger side at most ICON_MAX_SIDE x body size, at most
 *                   ICON_MAX_PATHS paths, no text on it, and a heading (an H
 *                   tag, or text at least body size + 1) within
 *                   ICON_HEADING_GAP x its larger side.
 *  - drawing:       anything else.
 *
 * The Figure becomes an Artifact (decorative) only when every cluster is one
 * of the decorative kinds and nothing marks it as a real drawing:
 *  - a cluster with labels on it (short text that is not prose), unless it is
 *    a banner;
 *  - a cluster with more than DRAWING_MIN_PATHS paths that is not a frame or a
 *    backdrop;
 *  - a caption (a caption lead word or a Caption role) within CAPTION_GAP_PT of
 *    a cluster, or within FIGURE_CAPTION_GAP x body size of the Figure's box.
 *    When every cluster is an icon or a panel backdrop, a Caption role on
 *    text lying mostly inside a backdrop (the panel's own lines, a detector
 *    caption label beside the panel's icon) does not count; a caption lead
 *    word there still does, and a Caption mostly outside every backdrop (or
 *    with no backdrop at all) still counts. For a Figure of icons only, a
 *    panel backdrop drawn elsewhere on the page (another element's, or an
 *    Artifact) that holds the whole Figure counts as its backdrop here: the
 *    icon was split from its panel, and the panel's lines are still the
 *    panel's;
 *  - more than one backdrop-text cluster (several boxed texts read as a
 *    diagram).
 *
 * classifyPathOnlyFigureGeometry is the rule over gathered geometry (device
 * space, y up). The one entry point for callers is classifyPathOnlyFigure in
 * path-only-figure-classifier.ts.
 */

/** A box in device space: [x0, y0, x1, y1], y up. */
export type Box = [number, number, number, number];

/** A cluster's kind. Every kind but 'drawing' is decorative. */
export type PathOnlyFigureKind = 'rule' | 'banner' | 'frame-image' | 'backdrop-text' | 'icon' | 'drawing';

/** The decorative kinds, in the order the rule tests them. */
export const DECORATIVE_PATH_KINDS: readonly PathOnlyFigureKind[] = ['rule', 'banner', 'frame-image', 'backdrop-text', 'icon'];

/** Tagged text on the page outside the Figure (not Artifact). */
export interface PathOnlyFigureText {
  box: Box;
  /** font size in points, device space. */
  size: number;
  /** glyph count. */
  glyphs: number;
  /** tagged as a heading (H, H1-H6). */
  heading?: boolean;
  /** a caption: tagged Caption, or opening with a caption lead word. */
  caption?: boolean;
  /** opening with a caption lead word (CAPTION_LEAD), whatever its tag. */
  captionWord?: boolean;
}

/** Bytes kept per MCID by leadingTextByMcid: enough for a caption lead word and its number. */
const LEAD_TEXT_MAX = 64;

/**
 * Each MCID's opening text bytes, joined across its shows in content order (up to LEAD_TEXT_MAX): a caption word
 * split over consecutive shows (`(F)Tj (igure 2)Tj`) reads whole. A TJ array is one show, its strings already joined.
 */
export function leadingTextByMcid(items: Iterable<{ kind: string; mcid: number | null; raw?: string }>): Map<number, string> {
  const out = new Map<number, string>();
  for (const it of items) {
    if (it.kind !== 'text' || it.mcid === null) continue;
    const prev = out.get(it.mcid) ?? '';
    if (prev.length < LEAD_TEXT_MAX) out.set(it.mcid, (prev + (it.raw ?? '')).slice(0, LEAD_TEXT_MAX));
  }
  return out;
}

export interface PathOnlyFigureInput {
  /** The Figure's own painted paths (fill, stroke or both; clip-only paths left out), one box each. */
  paths: Box[];
  /** Tagged text on the page outside this Figure. */
  text: PathOnlyFigureText[];
  /** Boxes of the images in the page's other tagged Figures. */
  imageFigureBoxes: Box[];
  /** The document's body text size in points. */
  bodySize: number;
  /**
   * Panel backdrops drawn anywhere on the page, this Figure's own paths or not, tagged or Artifact (pageBackdropBoxes).
   * Only a Figure of icons only uses them, and only one that lies inside: see the Caption exception in the module
   * comment.
   */
  pageBackdrops?: Box[];
}

export type PathOnlyFigureSignal = 'labels' | 'caption' | 'many-paths';
export type PathOnlyFigureVeto = 'caption' | 'several-backdrops';

export interface PathOnlyFigureCluster {
  kind: PathOnlyFigureKind;
  box: Box;
  paths: number;
  /** real-drawing signals on this cluster; any one keeps the Figure. */
  signals: PathOnlyFigureSignal[];
}

export interface PathOnlyFigureVerdict {
  /** true: decoration, retag as an Artifact. false: keep the Figure. */
  decorative: boolean;
  /** One kind for the whole Figure: its clusters' kind when they all share one, 'drawing' when any is a drawing
   *  (or a signal or veto keeps it), else the kind covering the largest cluster area. */
  kind: PathOnlyFigureKind;
  /** The distinct kinds of its clusters. */
  kinds: PathOnlyFigureKind[];
  clusters: PathOnlyFigureCluster[];
  vetoes: PathOnlyFigureVeto[];
}

export const CLUSTER_TOUCH_PT = 2;
export const RULE_MAX_THICKNESS_PT = 4;
export const BANNER_MAX_HEIGHT = 2.5;
export const BANNER_MIN_ASPECT = 5;
export const BANNER_MAX_PATHS = 8;
export const ICON_MAX_SIDE = 12;
export const ICON_MAX_PATHS = 30;
export const ICON_HEADING_GAP = 1.5;
export const FRAME_IMAGE_INSIDE = 0.5;
export const FRAME_IMAGE_COVER = 0.25;
export const FRAME_MAX_PATHS = 20;
export const BACKDROP_MAX_PATHS = 4;
export const PROSE_MIN_RUNS = 2;
export const PROSE_MIN_GLYPHS_PER_RUN = 20;
export const DRAWING_MIN_PATHS = 40;
export const CAPTION_GAP_PT = 30;
export const FIGURE_CAPTION_GAP = 2.5;

const area = (b: Box): number => Math.max(1e-6, (b[2] - b[0]) * (b[3] - b[1]));
const overlap = (a: Box, b: Box): number =>
  Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const grow = (a: Box | null, b: Box): Box =>
  a ? [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])] : [b[0], b[1], b[2], b[3]];
const near = (a: Box, b: Box, d: number): boolean => a[0] - d <= b[2] && b[0] - d <= a[2] && a[1] - d <= b[3] && b[1] - d <= a[3];
const gap = (a: Box, b: Box): number => Math.hypot(Math.max(0, a[0] - b[2], b[0] - a[2]), Math.max(0, a[1] - b[3], b[1] - a[3]));
const mostlyIn = (t: Box, b: Box): boolean => overlap(t, b) >= 0.5 * area(t);

/** `a` lies inside `b`, within `d` points on every side. */
const within = (a: Box, b: Box, d: number): boolean => a[0] >= b[0] - d && a[1] >= b[1] - d && a[2] <= b[2] + d && a[3] <= b[3] + d;

/**
 * The indexes of panel backdrops among the paths: a path holding at least one smaller path (inside its box) with prose
 * over it (readsAsProse on the text mostly inside its box). A panel's fill with an icon set on it is one; the icon
 * is judged apart.
 */
function panelBackdrops(paths: Box[], text: PathOnlyFigureText[], body: number): Set<number> {
  const out = new Set<number>();
  paths.forEach((p, i) => {
    if (!paths.some((q, j) => j !== i && within(q, p, CLUSTER_TOUCH_PT) && !within(p, q, CLUSTER_TOUCH_PT))) return;
    if (readsAsProse(text.filter((t) => mostlyIn(t.box, p)), body)) out.add(i);
  });
  return out;
}

/**
 * The boxes of a page's panel backdrops (as panelBackdrops: a path holding a smaller path, with prose mostly inside),
 * from every path the page paints and its tagged text. For classifyPathOnlyFigureGeometry's `pageBackdrops`.
 */
export function pageBackdropBoxes(paths: Box[], text: PathOnlyFigureText[], body: number): Box[] {
  return [...panelBackdrops(paths, text, body)].map((i) => paths[i]);
}

/**
 * Path boxes within CLUSTER_TOUCH_PT of each other, joined until no two clusters touch. Panel backdrops
 * (`panels`, indexes into `paths`) are left out of that: each is a cluster of its own, one per distinct box (a fill and
 * the stroke around it are one backdrop).
 */
function clusterPaths(paths: Box[], panels: ReadonlySet<number> = new Set()): Array<{ box: Box; paths: number }> {
  const backdrops: Array<{ box: Box; paths: number }> = [];
  for (const i of panels) {
    const same = backdrops.find((c) => within(c.box, paths[i], CLUSTER_TOUCH_PT) && within(paths[i], c.box, CLUSTER_TOUCH_PT));
    if (same) { same.box = grow(same.box, paths[i]); same.paths++; } else backdrops.push({ box: grow(null, paths[i]), paths: 1 });
  }
  return [...backdrops, ...clusterTouching(paths.filter((_, i) => !panels.has(i)))];
}

function clusterTouching(paths: Box[]): Array<{ box: Box; paths: number }> {
  const cs: Array<{ box: Box; paths: number }> = [];
  for (const p of paths) {
    const c = { box: grow(null, p), paths: 1 };
    for (let i = cs.length - 1; i >= 0; i--) {
      if (!near(cs[i].box, c.box, CLUSTER_TOUCH_PT)) continue;
      c.box = grow(c.box, cs[i].box);
      c.paths += cs[i].paths;
      cs.splice(i, 1);
    }
    cs.push(c);
  }
  for (let changed = true; changed;) {
    changed = false;
    outer: for (let i = 0; i < cs.length; i++) {
      for (let j = i + 1; j < cs.length; j++) {
        if (!near(cs[i].box, cs[j].box, CLUSTER_TOUCH_PT)) continue;
        cs[i] = { box: grow(cs[i].box, cs[j].box), paths: cs[i].paths + cs[j].paths };
        cs.splice(j, 1);
        changed = true;
        break outer;
      }
    }
  }
  return cs;
}

/** Text runs: items on one baseline (within 2 pt) whose horizontal gap is at most 1.5 x their size. */
function textRuns(text: PathOnlyFigureText[]): Array<{ glyphs: number }> {
  const runs: Array<{ y: number; x0: number; x1: number; glyphs: number }> = [];
  for (const t of [...text].sort((a, b) => b.box[1] - a.box[1] || a.box[0] - b.box[0])) {
    const run = runs.find((r) => Math.abs(r.y - t.box[1]) <= 2 && t.box[0] - r.x1 <= 1.5 * t.size && t.box[0] >= r.x0 - 1);
    if (run) { run.x1 = Math.max(run.x1, t.box[2]); run.glyphs += t.glyphs; } else runs.push({ y: t.box[1], x0: t.box[0], x1: t.box[2], glyphs: t.glyphs });
  }
  return runs;
}

/** Text reads as prose: at least PROSE_MIN_RUNS runs of body-size text averaging PROSE_MIN_GLYPHS_PER_RUN glyphs. */
export function readsAsProse(text: PathOnlyFigureText[], bodySize: number): boolean {
  const body = textRuns(text.filter((t) => Math.abs(t.size - bodySize) <= Math.max(1, bodySize * 0.25)));
  const glyphs = body.reduce((s, r) => s + r.glyphs, 0);
  return body.length >= PROSE_MIN_RUNS && glyphs / Math.max(1, body.length) >= PROSE_MIN_GLYPHS_PER_RUN;
}

/** Kinds counted, for per-job QC counts ({ icon: 2, banner: 1 }). */
export function countPathOnlyKinds(kinds: readonly PathOnlyFigureKind[]): Partial<Record<PathOnlyFigureKind, number>> {
  const out: Partial<Record<PathOnlyFigureKind, number>> = {};
  for (const k of kinds) out[k] = (out[k] ?? 0) + 1;
  return out;
}

/** Add one count by kind into another (in place); returns `into`. */
export function addPathOnlyKindCounts(
  into: Partial<Record<PathOnlyFigureKind, number>>,
  more: Partial<Record<PathOnlyFigureKind, number>> | undefined,
): Partial<Record<PathOnlyFigureKind, number>> {
  for (const [k, n] of Object.entries(more ?? {}) as Array<[PathOnlyFigureKind, number]>) into[k] = (into[k] ?? 0) + n;
  return into;
}

/** The rule over gathered geometry; see the module comment. */
export function classifyPathOnlyFigureGeometry(input: PathOnlyFigureInput): PathOnlyFigureVerdict {
  const { paths, text, imageFigureBoxes, bodySize: body } = input;
  const measured: Array<{ cluster: PathOnlyFigureCluster; labels: boolean }> = [];
  for (const c of clusterPaths(paths, panelBackdrops(paths, text, body))) {
    const b = c.box;
    const w = b[2] - b[0];
    const h = b[3] - b[1];
    const imagesIn = imageFigureBoxes.filter((ib) => overlap(ib, b) >= FRAME_IMAGE_INSIDE * area(ib));
    const textIn = text.filter((t) => mostlyIn(t.box, b));
    // Text over an image the cluster frames (a credit line) is the image's, not the cluster's.
    const ownText = textIn.filter((t) => !imagesIn.some((ib) => mostlyIn(t.box, ib)));
    const prose = readsAsProse(ownText, body);
    const labels = !prose && ownText.length > 0;
    const side = Math.max(w, h);
    const headingBeside = text.some((t) => !textIn.includes(t) && gap(t.box, b) <= ICON_HEADING_GAP * side && (t.heading || t.size >= body + 1));
    let kind: PathOnlyFigureKind;
    if (Math.min(w, h) <= RULE_MAX_THICKNESS_PT) kind = 'rule';
    else if (h <= BANNER_MAX_HEIGHT * body && w >= BANNER_MIN_ASPECT * h && c.paths <= BANNER_MAX_PATHS && ownText.every((t) => t.size >= body)) kind = 'banner';
    else if (imagesIn.length > 0 && overlap(imagesIn.reduce<Box | null>(grow, null)!, b) >= FRAME_IMAGE_COVER * area(b) && c.paths <= FRAME_MAX_PATHS && !labels) kind = 'frame-image';
    else if (prose && c.paths <= BACKDROP_MAX_PATHS) kind = 'backdrop-text';
    else if (side <= ICON_MAX_SIDE * body && c.paths <= ICON_MAX_PATHS && ownText.length === 0 && headingBeside) kind = 'icon';
    else kind = 'drawing';
    measured.push({ cluster: { kind, box: b, paths: c.paths, signals: [] }, labels });
  }

  // An icon on a panel and the panel's backdrop: the panel's own lines (mostly inside its backdrop, the same test that
  // makes them the backdrop's text) are the panel's, so a Caption role on them (a detector caption label) is not a
  // caption of theirs; a caption lead word still is. Only then: with no backdrop, or for a Caption mostly outside it
  // (a lone icon's real caption below it), the role still counts.
  const panelOnly = measured.length > 0 && measured.every(({ cluster }) => cluster.kind === 'icon' || cluster.kind === 'backdrop-text');
  const ownBackdrops = panelOnly ? measured.filter(({ cluster }) => cluster.kind === 'backdrop-text').map(({ cluster }) => cluster.box) : [];
  // Icons only, split from their panel: a page backdrop holding the whole Figure is the panel's.
  const iconsOnly = measured.length > 0 && measured.every(({ cluster }) => cluster.kind === 'icon');
  const iconsBox = iconsOnly ? measured.map(({ cluster }) => cluster.box).reduce<Box | null>(grow, null) : null;
  // Only the icons' local panel: the innermost enclosing backdrop, never one holding another backdrop (a page-sized
  // background), which would let a Caption outside the panel read as the panel's own text.
  const pageBackdrops = input.pageBackdrops ?? [];
  const holdsAnother = (b: Box): boolean => pageBackdrops.some((o) => o !== b && area(o) < area(b) && within(o, b, CLUSTER_TOUCH_PT));
  const hostBackdrops = iconsBox
    ? pageBackdrops.filter((b) => within(iconsBox, b, CLUSTER_TOUCH_PT) && !holdsAnother(b)).sort((a, b) => area(a) - area(b)).slice(0, 1)
    : [];
  const backdrops = [...ownBackdrops, ...hostBackdrops];
  const panelLine = (t: PathOnlyFigureText): boolean => backdrops.some((b) => mostlyIn(t.box, b));
  const isCaption = (t: PathOnlyFigureText): boolean => !!t.captionWord || (!!t.caption && !panelLine(t));
  const clusters: PathOnlyFigureCluster[] = measured.map(({ cluster, labels }) => {
    const { kind, box: b } = cluster;
    if (labels && kind !== 'banner') cluster.signals.push('labels');
    if (text.some((t) => isCaption(t) && gap(t.box, b) <= CAPTION_GAP_PT)) cluster.signals.push('caption');
    if (cluster.paths > DRAWING_MIN_PATHS && kind !== 'backdrop-text' && kind !== 'frame-image') cluster.signals.push('many-paths');
    return cluster;
  });

  const figureBox = paths.reduce<Box | null>(grow, null);
  const vetoes: PathOnlyFigureVeto[] = [];
  if (figureBox && text.some((t) => isCaption(t) && gap(t.box, figureBox) <= FIGURE_CAPTION_GAP * body)) vetoes.push('caption');
  if (clusters.filter((c) => c.kind === 'backdrop-text').length > 1) vetoes.push('several-backdrops');

  const decorative = clusters.length > 0 && vetoes.length === 0 && clusters.every((c) => c.kind !== 'drawing' && c.signals.length === 0);
  const kinds = [...new Set(clusters.map((c) => c.kind))];
  let kind: PathOnlyFigureKind = 'drawing';
  if (decorative) {
    const byArea = new Map<PathOnlyFigureKind, number>();
    for (const c of clusters) byArea.set(c.kind, (byArea.get(c.kind) ?? 0) + area(c.box));
    kind = [...byArea.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  return { decorative, kind, kinds, clusters, vetoes };
}
