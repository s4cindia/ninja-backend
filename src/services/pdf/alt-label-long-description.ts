/**
 * A long description built from a figure's own printed labels, with no AI
 * call: the labels laid out the way the figure reads, in simple structure a
 * reviewer can accept as is. A figure arranged around a centre (a hub with
 * spokes, a cycle) reads "Centre: X. Around it, clockwise from the top: A;
 * B; C." Anything else reads by rows, top to bottom and left to right:
 * "Labels, top to bottom: A, B; C; D." (", " within a row, "; " between
 * rows). Stored as a draft marked as from the labels; it is never applied
 * without a person.
 */

/** One printed label: its text and its box, top-down page coordinates. */
export interface LabelPiece {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Fewest labels a label-built long description needs: fewer is a short alt's job. */
export const LABEL_LONG_DESCRIPTION_MIN_LABELS = 3;
/** Fewest labels around a centre for the figure to read as arranged around it. */
const RADIAL_MIN_AROUND = 3;
/** How near the labels' middle, as a fraction of their spread, the centre label must sit. */
const RADIAL_CENTRE_MAX_OFFSET = 0.2;
/** Labels whose tops are this close, in points, share a row. */
const ROW_TOLERANCE_PT = 6;

const centreOf = (p: LabelPiece): { x: number; y: number } => ({ x: p.x + p.width / 2, y: p.y + p.height / 2 });

/** Distinct, trimmed labels, in the given order, with whitespace collapsed. */
function distinct(pieces: readonly LabelPiece[]): LabelPiece[] {
  const seen = new Set<string>();
  const out: LabelPiece[] = [];
  for (const p of pieces) {
    const text = p.text.replace(/\s+/g, ' ').trim();
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push({ ...p, text });
  }
  return out;
}

/**
 * The centre label and the rest clockwise from the top, when the labels are
 * arranged around one: a label near the middle of their spread, with the
 * others spread over at least three of the four quarters around it. Null
 * otherwise.
 */
export function radialLayout(pieces: readonly LabelPiece[]): { centre: LabelPiece; around: LabelPiece[] } | null {
  if (pieces.length < RADIAL_MIN_AROUND + 1) return null;
  const centres = pieces.map(centreOf);
  const minX = Math.min(...centres.map((c) => c.x)), maxX = Math.max(...centres.map((c) => c.x));
  const minY = Math.min(...centres.map((c) => c.y)), maxY = Math.max(...centres.map((c) => c.y));
  const spreadX = maxX - minX, spreadY = maxY - minY;
  if (!(spreadX > 0) || !(spreadY > 0)) return null;
  const midX = (minX + maxX) / 2, midY = (minY + maxY) / 2;
  let best = -1;
  let bestOffset = Infinity;
  centres.forEach((c, i) => {
    const offset = Math.max(Math.abs(c.x - midX) / spreadX, Math.abs(c.y - midY) / spreadY);
    if (offset < bestOffset) { bestOffset = offset; best = i; }
  });
  if (best < 0 || bestOffset > RADIAL_CENTRE_MAX_OFFSET) return null;
  const hub = centres[best];
  // Angle clockwise from the top; y grows downward.
  const angleOf = (c: { x: number; y: number }): number => {
    const a = Math.atan2(c.x - hub.x, hub.y - c.y);
    return a < 0 ? a + 2 * Math.PI : a;
  };
  const around = pieces
    .map((p, i) => ({ p, i, a: angleOf(centres[i]) }))
    .filter((e) => e.i !== best)
    .sort((a, b) => a.a - b.a);
  const quarters = new Set(around.map((e) => Math.floor(e.a / (Math.PI / 2)) % 4));
  if (quarters.size < 3) return null;
  return { centre: pieces[best], around: around.map((e) => e.p) };
}

/** The labels in rows, top to bottom, each row left to right. */
export function rowLayout(pieces: readonly LabelPiece[]): LabelPiece[][] {
  const sorted = [...pieces].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: LabelPiece[][] = [];
  for (const p of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(p.y - row[0].y) <= ROW_TOLERANCE_PT) row.push(p);
    else rows.push([p]);
  }
  for (const row of rows) row.sort((a, b) => a.x - b.x);
  return rows;
}

/** Joins `parts` with `sep` and ends with `end`, dropping whole parts from the end to stay within `max`. */
function joinWithin(head: string, parts: readonly string[], sep: string, max: number): string | null {
  let kept = parts.length;
  while (kept > 0) {
    const text = `${head}${parts.slice(0, kept).join(sep)}.`;
    if (text.length <= max) return text;
    kept--;
  }
  return null;
}

/**
 * The long description for `pieces` (a figure's own labels), within `max`
 * characters: radial when the labels sit around a centre, else by rows.
 * Null with fewer than LABEL_LONG_DESCRIPTION_MIN_LABELS distinct labels,
 * or when even the first part will not fit.
 */
export function buildLabelLongDescription(pieces: readonly LabelPiece[], max: number): string | null {
  const labels = distinct(pieces);
  if (labels.length < LABEL_LONG_DESCRIPTION_MIN_LABELS) return null;
  const radial = radialLayout(labels);
  if (radial) {
    const head = `Centre: ${radial.centre.text}. Around it, clockwise from the top: `;
    return joinWithin(head, radial.around.map((p) => p.text), '; ', max);
  }
  const rows = rowLayout(labels).map((row) => row.map((p) => p.text).join(', '));
  return joinWithin('Labels, top to bottom: ', rows, '; ', max);
}
