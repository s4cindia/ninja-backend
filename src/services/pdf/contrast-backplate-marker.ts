/**
 * How the contrast writer marks the backplates it draws, and how the
 * contrast check finds them again.
 *
 * A backplate (pdf-contrast-backplate.ts) is a solid rectangle drawn behind
 * one text run. To every other run on the page it is just paint: where it
 * reaches into a neighbouring run's box, the page-colour measurement sees a
 * fill that only partly covers that run (so its background is unknown), and
 * the pixel sampler reads the plate's colour as that run's ink. Either way
 * the neighbour can be flagged for a failure the writer itself created.
 *
 * So each plate is drawn inside a marked-content sequence that says what it
 * is, in one of two forms, by where it lands:
 *
 * - Outside any tagged sequence: an Artifact (a backplate is decoration, not
 *   content) whose property list carries a private key, NinjaBackplate, and
 *   a /BBox (which ISO 32000-1 Table 330 requires for a Background artifact):
 *
 *     /Artifact <</Type /Background /BBox [x0 y0 x1 y1] /NinjaBackplate true>> BDC
 *     ... the plate's own fill ...
 *     EMC
 *
 * - Inside a tagged sequence (one that carries an MCID, so the plate's run is
 *   tagged content): an Artifact there is content marked as Artifact inside
 *   tagged content, a PDF/UA failure (Matterhorn 01-003). The plate is
 *   wrapped instead in a plain sequence with no MCID, which adds no
 *   structure: it stays part of the enclosing sequence's content, as an
 *   unmarked plate was.
 *
 *     /NinjaBackplate BMC
 *     ... the plate's own fill ...
 *     EMC
 *
 * pdfjs keeps only an MCID from a marked-content property list, so the
 * check reads the marked plates from the page's own content stream here,
 * and matches them to the fills it walks by their rectangle and by the
 * sequence they are drawn in (an Artifact, or a NinjaBackplate sequence).
 *
 * This module has no heavy imports on purpose: the contrast validator's
 * page-colour measurement uses it, and must not import the writer's modules.
 */

/** The private property-list key that marks a backplate drawn by the contrast writer. */
export const BACKPLATE_MARKER_KEY = 'NinjaBackplate';

/** A rectangle in PDF points, bottom-left origin: [x0, y0, x1, y1]. */
export type PlateBox = [number, number, number, number];

/**
 * The fill and restore operators of one backplate, as spliceBackplate
 * writes them: an optional CTM cancel, the plate colour, the `re`, `f`, the
 * restore colour, an optional CTM restore. Groups 1-3 are the plate's
 * colour, 4-7 its x, y, width and height.
 */
export const BACKPLATE_BODY_SOURCE =
  '(?:[-\\d.]+\\s+0\\s+0\\s+[-\\d.]+\\s+[-\\d.]+\\s+[-\\d.]+\\s+cm\\s*\\n)?' +
  '([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)\\s+rg\\s*\\n' +
  '([-\\d.]+)\\s+([-\\d.]+)\\s+([-\\d.]+)\\s+([-\\d.]+)\\s+re\\s*\\nf\\s*\\n' +
  '[\\d.]+\\s+[\\d.]+\\s+[\\d.]+\\s+rg\\s*\\n' +
  '(?:[-\\d.]+\\s+0\\s+0\\s+[-\\d.]+\\s+[-\\d.]+\\s+[-\\d.]+\\s+cm\\s*\\n)?';

/**
 * The marked forms: the body inside an Artifact sequence whose property list
 * carries BACKPLATE_MARKER_KEY, or inside a plain BACKPLATE_MARKER_KEY
 * sequence. Groups as in BACKPLATE_BODY_SOURCE.
 */
export const MARKED_BACKPLATE_SOURCE =
  `(?:\\/Artifact\\s*<<[^>]*\\/${BACKPLATE_MARKER_KEY}\\s+true[^>]*>>\\s*BDC|\\/${BACKPLATE_MARKER_KEY}\\s+BMC)\\s*\\n` +
  BACKPLATE_BODY_SOURCE + 'EMC\\s*\\n';

/**
 * The line that opens a marked backplate whose rectangle is x, y, width,
 * height: the Artifact form, or the plain form when the plate lands inside
 * a tagged sequence (see this module's header).
 */
export function backplateMarkerOpen(x: number, y: number, width: number, height: number, insideTagged: boolean): string {
  return insideTagged
    ? `/${BACKPLATE_MARKER_KEY} BMC\n`
    : `/Artifact <</Type /Background /BBox [${x} ${y} ${x + width} ${y + height}] /${BACKPLATE_MARKER_KEY} true>> BDC\n`;
}

/** The marked-content tags a marked backplate's fill is drawn inside. */
export const BACKPLATE_SEQUENCE_TAGS: ReadonlySet<string> = new Set(['Artifact', BACKPLATE_MARKER_KEY]);

/**
 * Every marked backplate in one page's content stream, as page-space boxes.
 * The writer draws each plate in default user space (it cancels the
 * ambient CTM first), so the `re` operands are page coordinates.
 */
export function findMarkedBackplateBoxes(content: string | null): PlateBox[] {
  if (!content || !content.includes(BACKPLATE_MARKER_KEY)) return [];
  const re = new RegExp(MARKED_BACKPLATE_SOURCE, 'g');
  const out: PlateBox[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(content))) {
    const x = parseFloat(m[4]);
    const y = parseFloat(m[5]);
    const w = parseFloat(m[6]);
    const h = parseFloat(m[7]);
    if ([x, y, w, h].every(Number.isFinite)) {
      out.push([Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)]);
    }
  }
  return out;
}

/** How closely (PDF points) a painted rectangle must match a marked plate's to be that plate. */
const PLATE_MATCH_TOLERANCE_PT = 0.05;

/** True when `box` is one of `plates`, within PLATE_MATCH_TOLERANCE_PT on every edge. */
export function isMarkedPlate(box: PlateBox, plates: ReadonlyArray<PlateBox>): boolean {
  return plates.some((p) => p.every((v, i) => Math.abs(v - box[i]) <= PLATE_MATCH_TOLERANCE_PT));
}
