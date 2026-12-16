/**
 * Splits a table's existing marked content into one sequence per grid cell
 * (table-grid-plan.ts), without adding any new enclosing marked content.
 *
 * The table's text is one marked-content sequence (`/Tag <</MCID n>> BDC ... EMC`).
 * Wherever the content stream moves from one cell's text to another's, this
 * closes the current sequence and opens a new one with a fresh MCID:
 *
 *   /Tag <</MCID n>> BDC  (cell A text)  EMC /TD <</MCID m>> BDC  (cell B text)  EMC
 *
 * so every glyph stays in exactly one sequence and nothing is nested.
 *
 * Every text-showing operator is placed by its real extent -- text matrix,
 * CTM, font widths (/Widths or /W), Tc, Tw, Tz, Ts and TJ adjustments --
 * and the whole table declines when any operator does not sit inside one
 * cell, when a nested marked-content sequence (e.g. an /ActualText span)
 * would have to be cut, or when the sequence holds anything but text.
 *
 * planSequenceSplit runs the same walk with the caller placing each
 * text-showing operator instead (buildTableFromLayout, QC D-24: by which
 * cell's content range holds it), for sequences that are not a planned grid.
 */
import { tokenize } from '../../zone-extractor/seam-c/content-stream';
import { decodePdfStringLiteralBytes } from '../pdf-link-completeness-writer';
import { columnOf, crossesColumn, frameMaps, rowOf, type TableGridPlan } from './table-grid-plan';

type Token = ReturnType<typeof tokenize>[number];
type Mat = [number, number, number, number, number, number];
const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];
/** m1 × m2: apply m1, then m2 (row-vector convention, as `cm` composes). */
const matMul = (m1: Mat, m2: Mat): Mat => [
  m1[0] * m2[0] + m1[1] * m2[2], m1[0] * m2[1] + m1[1] * m2[3],
  m1[2] * m2[0] + m1[3] * m2[2], m1[2] * m2[1] + m1[3] * m2[3],
  m1[4] * m2[0] + m1[5] * m2[2] + m2[4], m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
];
const point = (m: Mat, x: number, y: number): [number, number] => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
const num = (t: Token | undefined): number => (t && t.t === 'n' ? parseFloat(t.v) : 0);

/** Glyph widths for one font, in thousandths of text space. */
export type FontMetrics =
  | { kind: 'simple'; firstChar: number; widths: number[]; missingWidth: number }
  | { kind: 'cid'; defaultWidth: number; widths: Map<number, number> };

/** A cell: [row, column] in the plan's grid. */
export type GridCell = [number, number];

export interface SpanSplit {
  /** The table's original MCID this sequence carries. */
  mcid: number;
  /** Offset of the sequence's opening BDC (orders pieces across sequences). */
  start: number;
  /** Cell of the sequence's first piece (keeps the original MCID). */
  firstCell: GridCell;
  /** Where each later piece starts (offset into the content), and its cell; in stream order. */
  cuts: Array<{ offset: number; cell: GridCell }>;
}

export type GridSplitResult = { ok: true; spans: SpanSplit[] } | { ok: false; error: string };

/**
 * Where one text-showing operator goes: its cell (null for blank text, which
 * joins the piece before it), and optionally where its piece starts when it
 * begins a new one (default: the operator's first operand). Or an error,
 * which declines the whole split.
 */
export type ShowPlacement = { cell: GridCell | null; start?: number } | { error: string };

/**
 * Places a text-showing operator for planSequenceSplit: `start`..`end` is
 * the operator with its operands; `parts` its strings (raw literal or hex
 * token text) and TJ adjustments.
 */
export type ShowPlacer = (op: { start: number; end: number; parts: Array<string | number> }) => ShowPlacement;

const PATH_OPS = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're', 'f', 'F', 'f*', 'S', 's', 'B', 'B*', 'b', 'b*', 'n', 'W', 'W*', 'Do', 'sh', 'BI', 'd0', 'd1']);

interface TextState { tc: number; tw: number; th: number; tl: number; font: string; size: number; rise: number }
interface Atom { start: number; cell: GridCell | null }
interface Nested { start: number; cells: Set<string>; blank: boolean }
interface OpenSpan { mcid: number; start: number; level: number; atoms: Atom[]; nested: Nested | null }

/**
 * Plans the cuts for every one of the plan's MCIDs. `metricsFor` resolves a
 * page font resource name (no slash) to its widths, or null when unknown.
 */
export function planGridSplit(content: string, plan: TableGridPlan, metricsFor: (font: string) => FontMetrics | null): GridSplitResult {
  return walkSplit(content, plan.mcids, { plan, metricsFor }, () => null);
}

/**
 * Plans the cuts for each of `mcids` (each an inline `<</MCID n>>` sequence
 * opened once), with `place` deciding every text-showing operator's cell.
 * Same walk and declines as planGridSplit; no font widths are needed.
 */
export function planSequenceSplit(
  content: string, mcids: readonly number[], place: ShowPlacer,
  propertyMcid: (name: string) => number | null = () => null,
): GridSplitResult {
  return walkSplit(content, mcids, { place }, propertyMcid);
}

function walkSplit(
  content: string,
  mcids: readonly number[],
  mode: { plan: TableGridPlan; metricsFor: (font: string) => FontMetrics | null } | { place: ShowPlacer },
  /** MCID a named property list (`/Tag /Name BDC`) carries, or null. */
  propertyMcid: (name: string) => number | null,
): GridSplitResult {
  const targets = new Set(mcids);
  const geometry = 'plan' in mode ? mode : null;
  const { P } = frameMaps(geometry ? geometry.plan.rot : 0);
  const tokens = tokenize(content);
  const done = new Map<number, SpanSplit>();

  let ctm: Mat = IDENTITY;
  let ts: TextState = { tc: 0, tw: 0, th: 1, tl: 0, font: '', size: 0, rise: 0 };
  const gsStack: Array<{ ctm: Mat; ts: TextState }> = [];
  let tm: Mat = IDENTITY;
  let tlm: Mat = IDENTITY;
  let known = true; // false after a show whose advance could not be computed, until the next line move
  const mc: Array<{ mcid: number | null }> = [];
  let open: OpenSpan | null = null;
  const operands: Token[] = [];

  const fail = (error: string): GridSplitResult => ({ ok: false, error });
  const lineMove = (tx: number, ty: number): void => { tlm = matMul([1, 0, 0, 1, tx, ty], tlm); tm = tlm; known = true; };

  /** Places one show: its cell (null for blank text) and advances the text matrix. */
  const show = (parts: Array<string | number>): { cell: GridCell | null } | { error: string } => {
    if (!geometry) return { cell: null };
    const { plan, metricsFor } = geometry;
    const metrics = metricsFor(ts.font);
    let x = 0;
    let lo = Infinity;
    let hi = -Infinity;
    for (const part of parts) {
      if (typeof part === 'number') { x += (-part / 1000) * ts.size * ts.th; continue; }
      if (!metrics) return { error: `no widths for font ${ts.font}` };
      const bytes = decodePdfStringLiteralBytes(part).map((d) => d.byte);
      const step = metrics.kind === 'cid' ? 2 : 1;
      for (let i = 0; i + step - 1 < bytes.length; i += step) {
        const code = step === 2 ? bytes[i] * 256 + bytes[i + 1] : bytes[i];
        const w = metrics.kind === 'cid'
          ? metrics.widths.get(code) ?? metrics.defaultWidth
          : metrics.widths[code - metrics.firstChar] ?? metrics.missingWidth;
        const space = step === 1 && code === 32;
        const adv = ((w / 1000) * ts.size + ts.tc + (space ? ts.tw : 0)) * ts.th;
        if (!space) { lo = Math.min(lo, x, x + adv); hi = Math.max(hi, x, x + adv); }
        x += adv;
      }
    }
    const trm = matMul(tm, ctm);
    tm = matMul([1, 0, 0, 1, x, 0], tm);
    if (lo === Infinity) return { cell: null }; // blank (spaces only)
    if (!known) return { error: 'text position unknown (an earlier run used a font without widths)' };
    const [sx, sy] = P(...point(trm, lo, ts.rise));
    const [ex] = P(...point(trm, hi, ts.rise));
    const x0 = Math.min(sx, ex);
    const x1 = Math.max(sx, ex);
    const row = rowOf(plan.rows, sy);
    if (row < 0) return { error: 'text outside every planned row' };
    if (crossesColumn(plan.columnStarts, x0, x1)) return { error: 'a text run crosses a column edge' };
    return { cell: [row, columnOf(plan.columnStarts, x0)] };
  };

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;
    const firstOperand = operands.length ? operands[0].start : tk.start;
    if (open && PATH_OPS.has(op)) return fail(`table content holds non-text content (${op})`);
    if (op === 'BI') return fail('page has an inline image');
    switch (op) {
      case 'q': gsStack.push({ ctm, ts: { ...ts } }); break;
      case 'Q': { const s = gsStack.pop(); if (s) { ctm = s.ctm; ts = s.ts; } break; }
      case 'cm': if (operands.length >= 6) ctm = matMul(operands.slice(-6).map(num) as Mat, ctm); break;
      case 'BT': tm = IDENTITY; tlm = IDENTITY; known = true; break;
      case 'Tc': ts.tc = num(operands[operands.length - 1]); break;
      case 'Tw': ts.tw = num(operands[operands.length - 1]); break;
      case 'Tz': ts.th = num(operands[operands.length - 1]) / 100; break;
      case 'TL': ts.tl = num(operands[operands.length - 1]); break;
      case 'Ts': ts.rise = num(operands[operands.length - 1]); break;
      case 'Tf': {
        ts.size = num(operands[operands.length - 1]);
        const name = operands[operands.length - 2];
        ts.font = name?.t === 'name' ? name.v.replace(/^\//, '') : '';
        break;
      }
      case 'Td': case 'TD': {
        const tx = num(operands[operands.length - 2]);
        const ty = num(operands[operands.length - 1]);
        if (op === 'TD') ts.tl = -ty;
        lineMove(tx, ty);
        break;
      }
      case 'Tm': if (operands.length >= 6) { tlm = operands.slice(-6).map(num) as Mat; tm = tlm; known = true; } break;
      case 'T*': lineMove(0, -ts.tl); break;
      case 'Tj': case 'TJ': case "'": case '"': {
        if (op === '"') { ts.tw = num(operands[0]); ts.tc = num(operands[1]); }
        if (op === "'" || op === '"') lineMove(0, -ts.tl);
        const parts: Array<string | number> = op === 'TJ'
          ? operands.filter((o) => o.t === 's' || o.t === 'h' || o.t === 'n').map((o) => (o.t === 'n' ? parseFloat(o.v) : o.v))
          : operands.filter((o) => o.t === 's' || o.t === 'h').slice(-1).map((o) => o.v);
        if (!open) {
          // Outside the table: only the text matrix matters. A font without widths makes later
          // positions in this line unknown.
          if (!geometry) break;
          if (parts.some((p) => typeof p === 'string') && !geometry.metricsFor(ts.font)) { known = false; break; }
          show(parts);
          break;
        }
        const r: ShowPlacement = geometry ? show(parts) : (mode as { place: ShowPlacer }).place({ start: firstOperand, end: tk.end, parts });
        if ('error' in r) return fail(r.error);
        if (mc.length - 1 === open.level) open.atoms.push({ start: r.start ?? firstOperand, cell: r.cell });
        else if (open.nested && r.cell) { open.nested.cells.add(r.cell.join(',')); open.nested.blank = false; }
        break;
      }
      case 'BDC': case 'BMC': {
        const props = operands.find((o) => o.t === '<<');
        let mcid: number | null = null;
        if (props) {
          for (let j = k - 1; j >= 0 && tokens[j].start >= props.start; j--) {
            if (tokens[j].t === 'name' && tokens[j].v === '/MCID' && tokens[j + 1]?.t === 'n') mcid = parseInt(tokens[j + 1].v, 10);
          }
        }
        if (mcid === null && !props && op === 'BDC') {
          const nameTok = operands[operands.length - 1];
          if (nameTok?.t === 'name') {
            const name = nameTok.v.replace(/^\//, '').replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
            mcid = propertyMcid(name);
          }
        }
        // Cutting a sequence that already holds another MCID-bearing one
        // would wrap that one in a new MCID (nesting); never split it.
        if (open && mcid !== null) return fail(`the sequence holds another tagged (MCID ${mcid}) marked-content sequence`);
        mc.push({ mcid });
        if (open) {
          if (mc.length - 1 === open.level + 1) open.nested = { start: firstOperand, cells: new Set(), blank: true };
        } else if (mcid !== null && targets.has(mcid)) {
          if (done.has(mcid)) return fail(`MCID ${mcid} appears twice in the content`);
          open = { mcid, start: firstOperand, level: mc.length - 1, atoms: [], nested: null };
        }
        break;
      }
      case 'EMC': {
        if (open && mc.length - 1 === open.level) {
          const r = finishSpan(open);
          if ('error' in r) return fail(r.error);
          done.set(open.mcid, r);
          open = null;
        } else if (open && mc.length - 1 === open.level + 1 && open.nested) {
          const n = open.nested;
          if (n.cells.size > 1) return fail('a nested marked-content sequence spans two cells');
          const only = [...n.cells][0];
          open.atoms.push({ start: n.start, cell: only ? (only.split(',').map(Number) as GridCell) : null });
          open.nested = null;
        }
        mc.pop();
        break;
      }
      default: break;
    }
    operands.length = 0;
  }
  if (open) return fail(`MCID ${open.mcid}'s sequence never closes`);
  for (const m of mcids) if (!done.has(m)) return fail(`MCID ${m} not found in the content`);
  return { ok: true, spans: mcids.map((m) => done.get(m) as SpanSplit) };
}

/** Blank atoms join the piece before them (or after, at the start); consecutive same-cell atoms form one piece. */
function finishSpan(span: OpenSpan): SpanSplit | { error: string } {
  const atoms = span.atoms;
  const firstKnown = atoms.find((a) => a.cell);
  if (!firstKnown?.cell) return { error: `MCID ${span.mcid} holds no placeable text` };
  let current: GridCell = firstKnown.cell;
  const firstCell = current;
  const cuts: SpanSplit['cuts'] = [];
  for (const a of atoms) {
    if (!a.cell) continue;
    if (a.cell[0] !== current[0] || a.cell[1] !== current[1]) {
      cuts.push({ offset: a.start, cell: a.cell });
      current = a.cell;
    }
  }
  return { mcid: span.mcid, start: span.start, firstCell, cuts };
}
