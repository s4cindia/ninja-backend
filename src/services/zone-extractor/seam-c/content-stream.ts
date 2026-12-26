// Seam C — Phase 2c core: content-stream MCID tagging.
//
// Nothing in the codebase writes marked content; this is the inverse of the
// read-side operator tracker in `tagged-pdf-extractor.ts`. Given a page's decoded
// content stream and a set of vertical zone BANDS (device space, bottom-left
// origin), it wraps each text object in `/<Tag> <</MCID n>> BDC … EMC`, assigns a
// unique MCID per contiguous same-zone run, and reports which MCID belongs to
// which zone so the caller can point a StructElem's /K at it.
//
// Coverage:
//   · Text objects (BT…ET) are assigned by their first-shown anchor (x, baseline y)
//     to the enclosing zone's 2-D box (nearest within tolerance), so columns are
//     separated by X, not just Y.
//   · Non-text content is marked too, or it fails PDF/UA 7.1-3: images (`Do`) and
//     inline images (`BI…EI`) → Figure (in a figure zone) or Artifact; a form XObject
//     is placed by its /BBox under its /Matrix (given a FormBoxResolver), an image by
//     the unit square; painted paths → the Figure of a figure zone that holds a
//     drawing (ZoneBand.takesArt) when mostly inside it, else Artifact; shadings →
//     Artifact; clip paths (`W n`) are left unmarked.
//   · CTM and text matrices are composed in full, so rotated text and images are placed where drawn.

export interface ZoneBand {
  zoneIndex: number;
  /** device-space (bottom-left origin) vertical extent; yTop > yBottom. */
  yTop: number;
  yBottom: number;
  /** device-space horizontal extent (X is not Y-flipped): xLeft ≤ xRight. */
  xLeft: number;
  xRight: number;
  /** PDF tag for the BDC (e.g. 'P', 'H1'); artifacts use 'Artifact' with no MCID. */
  tag: string;
  isArtifact?: boolean;
  /** A text zone made from a detector figure box (struct-tree-builder): text in it and in another text zone goes to the other zone, as it did while this was a figure. */
  yieldsToText?: boolean;
  /** A pagination line split out of a mixed header/footer zone (struct-tree-builder): it takes the text the zone it was split from would win, and nothing else. */
  splitPagination?: boolean;
  /** The paragraph a mixed header/footer zone became (struct-tree-builder): the only band a splitPagination band takes text from. */
  splitSource?: boolean;
  /** A zone made over page-band text that no detected zone took (struct-tree-builder bandZonesForUnzonedText): it takes only text every other band leaves, so no detected zone's text, a figure box's included, moves to it. */
  unzonedOnly?: boolean;
  /** A paragraph zone made after the header/footer verdicts, over body text in no zone: it takes a split-out
   *  page number's text only by containing it (the verdicts never saw it). */
  discovered?: boolean;
  /** A figure zone that holds a drawing (struct-tree-builder): the painted paths mostly inside it join its Figure,
   *  in runs of their own (never merged with text), so the drawing's art and its labels are one Figure. */
  takesArt?: boolean;
}

export interface McidAssignment {
  mcid: number;
  zoneIndex: number;
}

/** What text one zone received on the page: run counts by font size (rounded to 0.5 pt), baselines, glyphs. */
export interface ZoneTextStats {
  sizes: Map<number, number>;
  baselines: number[];
  glyphs: number;
  /** Runs per font resource name (the page /Font key, without the slash). */
  fonts?: Map<string, number>;
  /** Last non-space byte of the zone's last run, in content order ('' if none). */
  lastChar?: string;
  /** Device-space box of the shows (start x to rough end x, baseline to baseline + size); per-MCID stats only. */
  box?: [number, number, number, number];
  /** The opening bytes of the shows, in order, up to LEAD_MAX_BYTES (one char per byte, compared, never read as text); per-MCID stats only. */
  lead?: string;
  /** Glyphs per size bin (sizes counts shows); per-MCID stats only. */
  sizeGlyphs?: Map<number, number>;
}

export interface TagResult {
  content: string;
  assignments: McidAssignment[];
  /** Per zone index: the text it received. */
  zoneText: Map<number, ZoneTextStats>;
  /** Per MCID allocated: the text its marked-content run holds (sizes, baselines, glyphs, box); none for an image-only run. */
  mcidText: Map<number, ZoneTextStats>;
  /** MCIDs whose runs hold only painted paths a takesArt figure zone took: the drawing's art, no text or image. */
  artMcids: Set<number>;
}

/** Font size rounded to the 0.5 pt bins size histograms use. */
export const sizeBin = (size: number): number => Math.round(size * 2) / 2;

interface Token {
  /** number | string | hex | name | op | arr | dict | comment | keyword operand (true, false, null) */
  t: 'n' | 's' | 'h' | 'name' | 'op' | '[' | ']' | '<<' | '>>' | 'c' | 'k';
  v: string;
  start: number;
  end: number;
}

const WS = new Set([' ', '\t', '\r', '\n', '\f', '\0']);
const DELIM = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%']);
const isWs = (c: string): boolean => WS.has(c);
const isDelimOrWs = (c: string): boolean => c === undefined || WS.has(c) || DELIM.has(c);

/** Tokenize a content stream, preserving each token's source offsets. */
export function tokenize(s: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    if (isWs(c)) { i++; continue; }
    const start = i;
    if (c === '%') {
      while (i < n && s[i] !== '\n' && s[i] !== '\r') i++;
      tokens.push({ t: 'c', v: s.slice(start, i), start, end: i });
    } else if (c === '(') {
      let depth = 0;
      do {
        const ch = s[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        i++;
      } while (i < n && depth > 0);
      tokens.push({ t: 's', v: s.slice(start, i), start, end: i });
    } else if (c === '<' && s[i + 1] === '<') {
      i += 2; tokens.push({ t: '<<', v: '<<', start, end: i });
    } else if (c === '>' && s[i + 1] === '>') {
      i += 2; tokens.push({ t: '>>', v: '>>', start, end: i });
    } else if (c === '<') {
      i++; while (i < n && s[i] !== '>') i++; i++;
      tokens.push({ t: 'h', v: s.slice(start, i), start, end: i });
    } else if (c === '[') {
      i++; tokens.push({ t: '[', v: '[', start, end: i });
    } else if (c === ']') {
      i++; tokens.push({ t: ']', v: ']', start, end: i });
    } else if (c === '/') {
      i++; while (i < n && !isDelimOrWs(s[i])) i++;
      tokens.push({ t: 'name', v: s.slice(start, i), start, end: i });
    } else if (c === '+' || c === '-' || c === '.' || (c >= '0' && c <= '9')) {
      i++; while (i < n && !isDelimOrWs(s[i])) i++;
      const v = s.slice(start, i);
      tokens.push({ t: /^[+-]?(\d+\.?\d*|\.\d+)$/.test(v) ? 'n' : 'op', v, start, end: i });
    } else {
      i++; while (i < n && !isDelimOrWs(s[i])) i++;
      const v = s.slice(start, i);
      // true, false and null are objects (PDF32000-1:2008 §7.3.2, §7.3.9), not
      // operators: inside a property list such as
      // `/Artifact <</NinjaBackplate true>> BDC`, reading one as an operator
      // ends the operand list there, and the BDC then sees `>>` as its tag.
      tokens.push({ t: KEYWORD_OBJECTS.has(v) ? 'k' : 'op', v, start, end: i });
    }
  }
  return tokens;
}

/** The bare keywords that are objects, not operators. */
const KEYWORD_OBJECTS: ReadonlySet<string> = new Set(['true', 'false', 'null']);

const num = (t: Token | undefined): number => (t && t.t === 'n' ? parseFloat(t.v) : 0);

/** A PDF matrix [a b c d e f]. */
type Mat = [number, number, number, number, number, number];
const IDENTITY: Mat = [1, 0, 0, 1, 0, 0];
/** m1 × m2 (apply m1, then m2), as PDF composes `cm` onto the CTM. */
function matMul(m1: Mat, m2: Mat): Mat {
  return [
    m1[0] * m2[0] + m1[1] * m2[2], m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2], m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4], m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}
/** The device-space box an image (the unit square under the CTM) covers. */
function unitSquareBox(m: Mat): [number, number, number, number] {
  const xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]];
  const ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** The device-space box a form XObject covers: its /BBox under its /Matrix and the CTM. */
function formDeviceBox(form: { bbox: [number, number, number, number]; matrix: Mat }, ctm: Mat): [number, number, number, number] {
  const [llx, lly, urx, ury] = form.bbox;
  const m = matMul(form.matrix, ctm);
  const corners = [[llx, lly], [urx, lly], [llx, ury], [urx, ury]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Where an image (the unit square under the CTM) is centred. */
function unitSquareCenter(m: Mat): [number, number] {
  return [0.5 * m[0] + 0.5 * m[2] + m[4], 0.5 * m[1] + 0.5 * m[3] + m[5]];
}

/** One text-show operator inside a text object, positioned in device space. */
interface TextShow {
  /** device-space anchor: the show's starting x and baseline y. */
  x: number;
  y: number;
  /** device-space font size (Tf size scaled by the text matrix and CTM). */
  size: number;
  /** rough device-space end x (glyph count * half an em) -- for paragraph boxes only. */
  endX: number;
  /** marked-content depth inside this text object (source BDC/BMC); 0 = top level. */
  depth: number;
  /** offset where a new marked-content run may open before this show, or null
   *  (no safe point: inside the source's own marked content, or first show). */
  splitAt: number | null;
  /** the show's string operand(s), decoded to bytes (one char per byte) -- compared, never read as text. */
  raw: string;
  /** rough glyph count (see glyphCount). */
  glyphs: number;
  /** font resource name selected by the last Tf (without the slash). */
  font: string;
  /** the show's bytes in pieces split where a TJ array moves on by TJ_WORD_GAP or more (one piece for other shows). */
  pieces: string[];
  /** offset of the show's first operand (its operator's when it has none). */
  at: number;
}

/** A TJ displacement (thousandths of an em, negative = to the right) this wide or wider sets the strings around it apart, like a space. */
const TJ_WORD_GAP = 200;

/** A show's string operands, split where a TJ array moves on by TJ_WORD_GAP or more. */
function showPieces(operands: Token[]): string[] {
  const pieces: string[] = [];
  let cur = '';
  for (const o of operands) {
    if (o.t === 's' || o.t === 'h') cur += stringBytes(o);
    else if (o.t === 'n' && -Number(o.v) >= TJ_WORD_GAP) { if (cur) pieces.push(cur); cur = ''; }
  }
  if (cur) pieces.push(cur);
  return pieces;
}

interface TextObject { start: number; end: number; shows: TextShow[]; }

interface WalkUnit {
  start: number; end: number; kind: 'text' | 'image' | 'path'; x: number; y: number; obj?: TextObject;
  /** a form XObject paint (placed by its /BBox under its /Matrix): 'paths' when it paints only paths, else 'mixed'. */
  form?: 'paths' | 'mixed';
  /** a 'paths' form: how many path-painting operators it has. */
  paints?: number;
  /** a shading paint (sh). */
  shading?: boolean;
  /** a painted path filled or stroked with a pattern (whose own content isn't walked). */
  pattern?: boolean;
  /** a painted path built with a curve (c, v or y), or a paths-only form that draws one. */
  curved?: boolean;
  /** a painted path's device-space box including what its stroke paints past its points (half the line width). */
  painted?: [number, number, number, number];
  /** an image's, a form's or a painted path's device-space box [x0, y0, x1, y1]. */
  box?: [number, number, number, number];
}

/** A literal (`(...)`) or hex (`<...>`) string token's bytes, one char per byte. */
function stringBytes(o: Token): string {
  if (o.t === 'h') {
    const hex = o.v.slice(1, -1).replace(/\s+/g, '');
    const padded = hex.length % 2 === 0 ? hex : `${hex}0`;
    let out = '';
    for (let i = 0; i < padded.length; i += 2) out += String.fromCharCode(parseInt(padded.slice(i, i + 2), 16) || 0);
    return out;
  }
  const inner = o.v.slice(1, -1);
  const ESC: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c !== '\\') { out += c; continue; }
    const oct = /^[0-7]{1,3}/.exec(inner.slice(i + 1))?.[0];
    if (oct) { out += String.fromCharCode(parseInt(oct, 8) & 0xff); i += oct.length; continue; }
    const next = inner[++i] ?? '';
    if (next === '\r') { if (inner[i + 1] === '\n') i++; }   // escaped line break: not part of the string
    else if (next !== '\n') out += ESC[next] ?? next;
  }
  return out;
}

/** A show operator's string operand(s) as bytes (a TJ array's strings, in order). */
function showBytes(operands: Token[]): string {
  return operands.filter((o) => o.t === 's' || o.t === 'h').map(stringBytes).join('');
}

/** Rough glyph count of a show's string operand(s), for a paragraph-box width estimate. */
function glyphCount(operands: Token[]): number {
  let n = 0;
  for (const o of operands) {
    if (o.t === 's') n += o.v.length - 2 - (o.v.match(/\\./g)?.length ?? 0);
    else if (o.t === 'h') {
      const digits = o.v.replace(/[<>\s]/g, '').length;
      n += digits % 4 === 0 ? digits / 4 : digits / 2;   // 2-byte (Identity) or 1-byte codes
    }
  }
  return Math.max(0, n);
}

/**
 * Walk a content stream once: every text object with its positioned shows, and
 * every painted image/path, with source offsets. CTM and text matrices are
 * composed in full (PDF32000 §9.4.2): a rotated table or figure (a 90° `cm`)
 * places its text where it is drawn, and Td/TD/T* move by the text matrix's
 * own scale (a scaled Tm followed by `0 -1.2 Td` moves 1.2 * scale, not 1.2).
 */
function walkContent(content: string, tokens: Token[], formBox?: FormBoxResolver): WalkUnit[] {
  let ctm: Mat = IDENTITY;
  // q/Q save and restore the graphics state, which holds the text state's font, size and leading as well as the CTM.
  const stateStack: Array<{ ctm: Mat; fontSize: number; fontName: string; tld: number; lineWidth: number; patternFill: boolean; patternStroke: boolean }> = [];
  let obj: TextObject | null = null;
  let tld = 0;                // text leading (TL)
  let tlm: Mat = IDENTITY;    // text line matrix (Tm is reset to it at each line move)
  let fontSize = 0;
  let fontName = '';
  let lineWidth = 1;          // the graphics state's line width (w), in user space
  let patternFill = false;    // the fill / stroke colour is a pattern (its own content, which isn't walked)
  let patternStroke = false;
  let depth = 0;              // marked-content depth inside the current text object
  let splitAt: number | null = null;
  let pathStart: number | null = null;
  // The path under construction's device-space box (its points and control points), so a figure zone can take it.
  const path: { box: [number, number, number, number] | null; curved: boolean } = { box: null, curved: false };
  const units: WalkUnit[] = [];
  const operands: Token[] = [];
  const pathPoint = (x: number, y: number): void => {
    const X = ctm[0] * x + ctm[2] * y + ctm[4];
    const Y = ctm[1] * x + ctm[3] * y + ctm[5];
    if (!Number.isFinite(X) || !Number.isFinite(Y)) return;
    const b = path.box;
    path.box = b ? [Math.min(b[0], X), Math.min(b[1], Y), Math.max(b[2], X), Math.max(b[3], Y)] : [X, Y, X, Y];
  };
  const pathPoints = (op: string): void => {
    const v = (back: number): number => num(operands[operands.length - back]);
    if (op === 'c' || op === 'v' || op === 'y') path.curved = true;
    if (op === 'm' || op === 'l') pathPoint(v(2), v(1));
    else if (op === 'c') { pathPoint(v(6), v(5)); pathPoint(v(4), v(3)); pathPoint(v(2), v(1)); }
    else if (op === 'v' || op === 'y') { pathPoint(v(4), v(3)); pathPoint(v(2), v(1)); }
    else if (op === 're') { const [x, y, w, h] = [v(4), v(3), v(2), v(1)]; pathPoint(x, y); pathPoint(x + w, y); pathPoint(x, y + h); pathPoint(x + w, y + h); }
  };

  const lineMove = (tx: number, ty: number): void => { tlm = matMul([1, 0, 0, 1, tx, ty], tlm); };
  const lastSix = (): Mat => operands.slice(-6).map((o) => num(o)) as unknown as Mat;

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op') { operands.push(tk); continue; }
    const op = tk.v;
    const nextStart = k + 1 < tokens.length ? tokens[k + 1].start : tk.end;
    switch (op) {
      case 'q': stateStack.push({ ctm, fontSize, fontName, tld, lineWidth, patternFill, patternStroke }); break;
      case 'Q': { const p = stateStack.pop(); if (p) ({ ctm, fontSize, fontName, tld, lineWidth, patternFill, patternStroke } = p); break; }
      // A pattern colour: '/Pattern cs' (or CS), or scn/SCN naming a pattern. Any other colour operator clears it.
      case 'cs': case 'scn': case 'sc': case 'g': case 'rg': case 'k':
        patternFill = operands.some((o) => o.t === 'name') && (op !== 'cs' || operands.some((o) => o.v === '/Pattern'));
        break;
      case 'CS': case 'SCN': case 'SC': case 'G': case 'RG': case 'K':
        patternStroke = operands.some((o) => o.t === 'name') && (op !== 'CS' || operands.some((o) => o.v === '/Pattern'));
        break;
      case 'w': if (operands.length >= 1) { const lw = num(operands[operands.length - 1]); if (Number.isFinite(lw) && lw >= 0) lineWidth = lw; } break;
      case 'cm': if (operands.length >= 6) ctm = matMul(lastSix(), ctm); break;
      case 'BT':
        obj = { start: tk.start, end: tk.end, shows: [] };
        tlm = IDENTITY; depth = 0; splitAt = null;
        break;
      case 'BDC': case 'BMC':
        if (obj) { depth++; splitAt = null; }
        break;
      case 'EMC':
        if (obj && depth > 0) { depth--; splitAt = depth === 0 ? nextStart : null; }
        break;
      case 'Tf': {
        fontSize = num(operands[operands.length - 1]);
        const nameTok = operands[operands.length - 2];
        fontName = nameTok?.t === 'name' ? nameTok.v.replace(/^\//, '') : '';
        break;
      }
      case 'TL': tld = num(operands[operands.length - 1]); break;
      case 'Td': case 'TD': {
        const tx = num(operands[operands.length - 2]);
        const ty = num(operands[operands.length - 1]);
        if (op === 'TD') tld = -ty;
        lineMove(tx, ty);
        break;
      }
      case 'Tm': if (operands.length >= 6) tlm = lastSix(); break;   // a b c d e f
      case 'T*': lineMove(0, -tld); break;
      case 'Tj': case 'TJ': case "'": case '"': {
        if (op === "'" || op === '"') lineMove(0, -tld);   // these move to the next line first
        if (obj) {
          const m = matMul(tlm, ctm);
          const x = m[4];
          const y = m[5];
          // device size of the text's vertical unit, whatever the rotation
          const scale = Math.hypot(m[2], m[3]);
          const size = Math.abs(fontSize) * scale || scale;
          const glyphs = glyphCount(operands);
          obj.shows.push({ x, y, size, endX: x + glyphs * size * 0.5, depth, splitAt: obj.shows.length === 0 ? null : splitAt, raw: showBytes(operands), glyphs, font: fontName, pieces: showPieces(operands), at: operands.length ? operands[0].start : tk.start });
          if (depth === 0) splitAt = nextStart;
        }
        break;
      }
      case 'ET':
        if (obj) {
          obj.end = tk.end;
          const first = obj.shows[0];
          units.push({ start: obj.start, end: obj.end, kind: 'text', x: first?.x ?? NaN, y: first?.y ?? NaN, obj });
        }
        obj = null;
        break;

      // ── non-text content must also be marked, or it fails PDF/UA 7.1-3 ──
      case 'Do': {
        // XObject paint. Position = the unit square [0,1]² transformed by the CTM.
        const start = operands.length ? operands[operands.length - 1].start : tk.start; // include the /Name
        // A form is placed by its /BBox under its /Matrix: drawn at the identity CTM, its unit square is the page corner.
        const nameTok = operands[operands.length - 1];
        const form = nameTok?.t === 'name' && formBox ? formBox(nameTok.v.replace(/^\//, '')) : null;
        if (form) {
          const box = formDeviceBox(form, ctm);
          units.push({ start, end: tk.end, kind: 'image', x: (box[0] + box[2]) / 2, y: (box[1] + box[3]) / 2, box, form: form.pathsOnly ? 'paths' : 'mixed', paints: form.paints, ...(form.curves ? { curved: true } : {}) });
          break;
        }
        const [cx, cy] = unitSquareCenter(ctm);
        units.push({ start, end: tk.end, kind: 'image', x: cx, y: cy, box: unitSquareBox(ctm) });
        break;
      }
      case 'sh': {                                         // shading fill → Artifact
        const start = operands.length ? operands[operands.length - 1].start : tk.start;
        units.push({ start, end: tk.end, kind: 'path', x: NaN, y: NaN, shading: true });
        break;
      }
      case 'BI': {
        // inline image: BI <dict> ID <binary> EI. The tokenizer can't parse the raw
        // image bytes, so locate EI in the source and mark the whole span (Figure if
        // in a figure zone, else Artifact), then skip the intervening tokens.
        const idm = /\bID\b/.exec(content.slice(tk.end));
        const from = idm ? tk.end + idm.index + 2 : tk.end;
        const eim = /\sEI\b/.exec(content.slice(from));
        const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
        const [cx, cy] = unitSquareCenter(ctm);
        units.push({ start: tk.start, end: eiEnd, kind: 'image', x: cx, y: cy, box: unitSquareBox(ctm) });
        while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;   // skip the binary
        break;
      }
      case 'm': case 're': case 'l': case 'c': case 'v': case 'y': case 'h':
        if (pathStart === null) pathStart = operands.length ? operands[0].start : tk.start;
        pathPoints(op);
        break;
      case 'f': case 'F': case 'f*': case 'S': case 's': case 'B': case 'B*': case 'b': case 'b*':
        if (pathStart !== null) {
          const box = path.box;
          // What a stroke paints reaches half the line width past its points, in device space (the larger axis scale).
          const strokes = op === 'S' || op === 's' || op === 'B' || op === 'B*' || op === 'b' || op === 'b*';
          const fills = op !== 'S' && op !== 's';
          const pattern = (fills && patternFill) || (strokes && patternStroke);
          const half = strokes ? (lineWidth / 2) * Math.max(Math.hypot(ctm[0], ctm[1]), Math.hypot(ctm[2], ctm[3])) : 0;
          const painted: [number, number, number, number] | undefined = box && half > 0 ? [box[0] - half, box[1] - half, box[2] + half, box[3] + half] : box ?? undefined;
          units.push({ start: pathStart, end: tk.end, kind: 'path', x: box ? (box[0] + box[2]) / 2 : NaN, y: box ? (box[1] + box[3]) / 2 : NaN, box: box ?? undefined, painted, ...(pattern ? { pattern: true } : {}), ...(path.curved ? { curved: true } : {}) });
          pathStart = null;
        }
        path.box = null;
        path.curved = false;
        break;
      case 'n': pathStart = null; path.box = null; path.curved = false; break;   // path used for clipping — not painted content

      default: break;
    }
    operands.length = 0;
  }
  return units;
}

/** One thing a content stream draws, for readers that judge geometry (contentGeometry). */
export interface ContentGeometryItem {
  kind: 'text' | 'image' | 'form' | 'path' | 'shading';
  /** offset where it starts in the content: a text show's first operand, a Do's name, a path's first operator's operands. */
  at: number;
  /** device-space box [x0, y0, x1, y1]; a text show's is [x, baseline, rough end x, baseline + size]. Null for a shading or a
   *  path with no points. */
  box: [number, number, number, number] | null;
  /** text: device-space font size and rough glyph count. */
  size?: number;
  glyphs?: number;
  /** text: the show's string bytes (one char per byte), compared, never read as text. */
  raw?: string;
  /** form: it paints only paths (no text, image or nested form). */
  pathsOnly?: boolean;
  /** a paths-only form: how many path-painting operators it has. */
  paths?: number;
  /** a path painted with a pattern colour: what it shows is the pattern's own content, not read here. */
  pattern?: boolean;
  /** a path built with a curve (c, v or y), or a paths-only form that draws one. */
  curved?: boolean;
  /** a path: its box including what its stroke paints (half the line width past its points); `box` is its points only. */
  painted?: [number, number, number, number] | null;
}

/**
 * Read-only: every text show, image (XObject or inline), form XObject, painted path and shading on a content stream,
 * with its offset and device-space geometry, as tagContentStream sees them (a form is placed by its /BBox under its
 * /Matrix when `formBox` names it; its own content is not walked). A clipping-only path is left out.
 */
export function contentGeometry(content: string, formBox?: FormBoxResolver): ContentGeometryItem[] {
  const out: ContentGeometryItem[] = [];
  for (const u of walkContent(content, tokenize(content), formBox)) {
    if (u.kind === 'text') {
      for (const sh of u.obj?.shows ?? []) {
        out.push({ kind: 'text', at: sh.at, box: [sh.x, sh.y, Math.max(sh.endX, sh.x), sh.y + sh.size], size: sh.size, glyphs: sh.glyphs, raw: sh.raw });
      }
    } else if (u.form) {
      out.push({ kind: 'form', at: u.start, box: u.box ?? null, pathsOnly: u.form === 'paths', ...(u.paints !== undefined ? { paths: u.paints } : {}), ...(u.curved ? { curved: true } : {}) });
    } else if (u.shading) {
      out.push({ kind: 'shading', at: u.start, box: null });
    } else {
      out.push({ kind: u.kind, at: u.start, box: u.box ?? null, ...(u.kind === 'path' ? { painted: u.painted ?? u.box ?? null, ...(u.pattern ? { pattern: true } : {}), ...(u.curved ? { curved: true } : {}) } : {}) });
    }
  }
  return out;
}

/**
 * Offsets of the marked-content operators in a content stream, in order, with each opener's tag and MCID. A named
 * property list (`/Tag /Name BDC`) takes its MCID from the page's /Properties (`properties`); null when a name isn't
 * there, since that sequence might hold an MCID this reader can't place.
 */
/** Property-list keys that carry replacement text for the content they mark (ISO 32000 14.9). */
const REPLACEMENT_TEXT_KEYS = new Set(['/ActualText', '/Alt', '/E']);

function markedContentEvents(
  content: string,
  properties: ReadonlyMap<string, number | null>,
  replacementLists: ReadonlySet<string> = new Set(),
): Array<{ at: number; open: boolean; tag: string; mcid: number | null; replacement: boolean }> | null {
  const events: Array<{ at: number; open: boolean; tag: string; mcid: number | null; replacement: boolean }> = [];
  const tokens = tokenize(content);
  let operands: Array<{ t: string; v: string }> = [];
  let dictDepth = 0;
  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t === '<<') { dictDepth++; operands.push(tk); continue; }
    if (tk.t === '>>') { dictDepth = Math.max(0, dictDepth - 1); operands.push(tk); continue; }
    if (tk.t !== 'op' || dictDepth > 0) { operands.push(tk); continue; }
    if (tk.v === 'BI') {
      // inline image: skip its binary data, as walkContent does
      const idm = /\bID\b/.exec(content.slice(tk.end));
      const from = idm ? tk.end + idm.index + 2 : tk.end;
      const eim = /\sEI\b/.exec(content.slice(from));
      const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
      while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
    } else if (tk.v === 'BDC' || tk.v === 'BMC') {
      const names = operands.filter((o) => o.t === 'name');
      const tag = names[0]?.v.replace(/^\//, '') ?? '';
      let mcid: number | null = null;
      let replacement = tk.v === 'BDC' && operands.some((o) => o.t === 'name' && REPLACEMENT_TEXT_KEYS.has(o.v));
      if (tk.v === 'BDC' && !operands.some((o) => o.t === '<<') && names.length >= 2) {
        const listName = names[1].v.replace(/^\//, '');
        if (!properties.has(listName)) return null;
        mcid = properties.get(listName) ?? null;
        replacement = replacementLists.has(listName);
      }
      for (let i = 0; i < operands.length - 1; i++) {
        if (operands[i].t === 'name' && operands[i].v === '/MCID' && operands[i + 1].t === 'n') { mcid = Number(operands[i + 1].v); break; }
      }
      events.push({ at: tk.start, open: true, tag, mcid: Number.isInteger(mcid) ? mcid : null, replacement });
    } else if (tk.v === 'EMC') {
      events.push({ at: tk.start, open: false, tag: '', mcid: null, replacement: false });
    }
    operands = [];
  }
  return events;
}

/** A ContentGeometryItem with the marked content it sits in. */
export interface McidGeometryItem extends ContentGeometryItem {
  /** innermost MCID around it, or null. */
  mcid: number | null;
  /** the content tag of that MCID's sequence (e.g. 'P', 'Figure'), or null with no MCID. */
  mcidTag?: string | null;
  /** inside an /Artifact sequence (at any depth). */
  artifact: boolean;
  /** inside a sequence whose properties carry replacement text (/ActualText, /Alt or /E), at any depth. */
  replacement: boolean;
}

/**
 * Read-only: contentGeometry, each item with its innermost MCID and whether an /Artifact sequence encloses it. A
 * named property list (`/Tag /Name BDC`) takes its MCID from `properties` (the page's /Properties, name -> MCID or
 * null); null when the content opens one whose name isn't there. `replacementLists`: the names of those lists that
 * carry replacement text.
 */
export function contentGeometryByMcid(
  content: string,
  formBox: FormBoxResolver | undefined,
  properties: ReadonlyMap<string, number | null>,
  replacementLists?: ReadonlySet<string>,
): McidGeometryItem[] | null {
  const events = markedContentEvents(content, properties, replacementLists);
  if (events === null) return null;
  const geometry = contentGeometry(content, formBox).sort((a, b) => a.at - b.at);
  const stack: Array<{ tag: string; mcid: number | null; replacement: boolean }> = [];
  const items: McidGeometryItem[] = [];
  let e = 0;
  for (const g of geometry) {
    for (; e < events.length && events[e].at < g.at; e++) {
      if (events[e].open) stack.push({ tag: events[e].tag, mcid: events[e].mcid, replacement: events[e].replacement });
      else stack.pop();
    }
    let mcid: number | null = null;
    let mcidTag: string | null = null;
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i].mcid !== null) { mcid = stack[i].mcid; mcidTag = stack[i].tag; break; }
    items.push({ ...g, mcid, mcidTag, artifact: stack.some((x) => x.tag === 'Artifact'), replacement: stack.some((x) => x.replacement) });
  }
  return items;
}

const NEAREST_TOL = 12;

/** Full-bbox assignment: a point must fall inside a zone's 2-D box; else the
 *  nearest zone within NEAREST_TOL. The X test separates columns -- baseline-Y
 *  alone can't tell a left-column line from a right-column line at the same height. */
function regionFor(bands: ZoneBand[], x: number, y: number): ZoneBand | null {
  if (Number.isNaN(x) || Number.isNaN(y)) return null;
  // Inside several zones (detector boxes overlap): a text zone over a figure
  // box, so text in a paragraph the figure box reaches over stays a paragraph.
  // A band that yields to text (a figure box made a paragraph) comes after
  // the other text bands and before figures.
  // A pagination line split out of a mixed header/footer zone takes the text
  // the zone it was split from would win (or that no zone would), and never
  // text another zone wins. A paragraph made after the verdicts over text in no zone wins it only by containing
  // it: as only the nearest zone, it would read a page number the verdicts kept an Artifact.
  const split = bands.find((b) => b.splitPagination && x >= b.xLeft && x <= b.xRight && y <= b.yTop && y >= b.yBottom);
  if (split) {
    const other = regionFor(bands.filter((b) => !b.splitPagination), x, y);
    const contains = other !== null && x >= other.xLeft && x <= other.xRight && y <= other.yTop && y >= other.yBottom;
    return other === null || other.splitSource || (other.discovered && !contains) ? split : other;
  }
  // A zone over band text no detected zone took wins only text that every
  // other band leaves (inside its box; it is never the nearest zone).
  if (bands.some((b) => b.unzonedOnly)) {
    const other = regionFor(bands.filter((b) => !b.unzonedOnly), x, y);
    // A split-out pagination line wins here only as the nearest zone (text inside it went to it above), and
    // is never that: a credit set just above a page number, or body text just above the band, is not hidden with
    // it. The text is then its band zone's, or else goes where it would with no split-out line (a figure label
    // stays the figure's).
    if (other && !other.splitPagination) return other;
    const box = bands.find((b) => b.unzonedOnly && x >= b.xLeft && x <= b.xRight && y <= b.yTop && y >= b.yBottom);
    if (box || !other) return box ?? null;
    return regionFor(bands.filter((b) => !b.unzonedOnly && !b.splitPagination), x, y);
  }
  let containing: ZoneBand | null = null;
  let yielding: ZoneBand | null = null;
  for (const b of bands) {
    if (!(x >= b.xLeft && x <= b.xRight && y <= b.yTop && y >= b.yBottom)) continue;
    if (b.tag !== 'Figure' && !b.yieldsToText) return b;
    if (b.tag !== 'Figure') yielding ??= b;
    else containing ??= b;
  }
  if (yielding) return yielding;
  if (containing) return containing;
  let best: ZoneBand | null = null;
  let bestDist = Infinity;
  for (const b of bands) {
    const dx = x < b.xLeft ? b.xLeft - x : x > b.xRight ? x - b.xRight : 0;
    const dy = y > b.yTop ? y - b.yTop : y < b.yBottom ? b.yBottom - y : 0;
    const dist = Math.hypot(dx, dy);
    if (dist < bestDist) { bestDist = dist; best = b; }
  }
  return bestDist <= NEAREST_TOL ? best : null;
}

/** A painted path joins a takesArt figure zone when this share of its box (extents of at least 1 pt) is inside it. */
const ART_MIN_INSIDE_SHARE = 0.5;

/** The figure zone a painted path (or a form) belongs to: its box's centre inside the zone, and mostly inside it; else
 *  null (Artifact). A path joins only a takesArt zone (`anyFigure` false); a form holding an image joins any figure zone.
 *  Unlike an image, a form never joins a zone that only overlaps it: a page-sized background form overlaps them all. */
function artFor(bands: ZoneBand[], box?: [number, number, number, number], anyFigure = false): ZoneBand | null {
  if (!box) return null;
  const cx = (box[0] + box[2]) / 2;
  const cy = (box[1] + box[3]) / 2;
  for (const b of bands) {
    if ((!anyFigure && !b.takesArt) || b.isArtifact || b.tag !== 'Figure') continue;
    if (!(cx >= b.xLeft && cx <= b.xRight && cy <= b.yTop && cy >= b.yBottom)) continue;
    const iw = Math.max(1, Math.min(box[2], b.xRight) - Math.max(box[0], b.xLeft));
    const ih = Math.max(1, Math.min(box[3], b.yTop) - Math.max(box[1], b.yBottom));
    if ((iw * ih) / (Math.max(1, box[2] - box[0]) * Math.max(1, box[3] - box[1])) >= ART_MIN_INSIDE_SHARE) return b;
  }
  return null;
}

/** Images bind only to a FIGURE zone they sit inside; otherwise they're Artifacts. */
/** When an image's centre is in no figure box, it joins the figure box it
 *  overlaps by at least this share of the SMALLER of the two areas -- e.g. a
 *  small label box on a corner of a large image. (Measured against the image
 *  alone it could never reach 50%: a box that misses the centre covers at
 *  most half of it.) */
const IMAGE_FIGURE_OVERLAP = 0.5;

function figureFor(bands: ZoneBand[], x: number, y: number, box?: [number, number, number, number]): ZoneBand | null {
  const figures = bands.filter((b) => b.tag === 'Figure' && !b.isArtifact);
  for (const b of figures) {
    if (x >= b.xLeft && x <= b.xRight && y <= b.yTop && y >= b.yBottom) return b;
  }
  if (!box) return null;
  const imageArea = (box[2] - box[0]) * (box[3] - box[1]);
  if (!(imageArea > 0)) return null;
  let best: ZoneBand | null = null;
  let bestShare = IMAGE_FIGURE_OVERLAP;
  for (const b of figures) {
    const w = Math.min(box[2], b.xRight) - Math.max(box[0], b.xLeft);
    const h = Math.min(box[3], b.yTop) - Math.max(box[1], b.yBottom);
    const smaller = Math.min(imageArea, (b.xRight - b.xLeft) * (b.yTop - b.yBottom));
    const share = w > 0 && h > 0 && smaller > 0 ? (w * h) / smaller : 0;
    if (share >= bestShare) { best = b; bestShare = share; }
  }
  return best;
}

/** Each show's zone; a show inside the source's own marked content keeps the
 *  zone of the show before it (no safe split point there). */
function showBands(bands: ZoneBand[], shows: TextShow[]): (ZoneBand | null)[] {
  const out: (ZoneBand | null)[] = [];
  for (let i = 0; i < shows.length; i++) {
    const s = shows[i];
    out.push(i > 0 && s.depth > 0 ? out[i - 1] : regionFor(bands, s.x, s.y));
  }
  return out;
}

/** The text a zone holds on its page: its shows' bytes, its first show's anchor, and the range of its baselines. */
export interface ZoneText { bytes: string; x: number; y: number; yMin: number; yMax: number }

/**
 * Each zone's text on this page: the shows anchored inside it, credited to
 * every zone that contains them (detector boxes overlap; edges get
 * ZONE_TEXT_EDGE_PT of slack, since a box often starts a fraction of a point
 * right of its text's first glyph), with no nearest-zone fallback, so stray
 * text can't make one page's occurrence
 * differ from the next. Bytes are for comparing occurrences across pages
 * (a running head's), not for reading.
 */
const ZONE_TEXT_EDGE_PT = 2;

export function zoneTexts(content: string, bands: ZoneBand[]): Map<number, ZoneText> {
  const e = ZONE_TEXT_EDGE_PT;
  const out = new Map<number, ZoneText>();
  for (const u of walkContent(content, tokenize(content))) {
    if (u.kind !== 'text' || !u.obj) continue;
    for (const s of u.obj.shows) {
      for (const b of bands) {
        if (!(s.x >= b.xLeft - e && s.x <= b.xRight + e && s.y <= b.yTop + e && s.y >= b.yBottom - e)) continue;
        const cur = out.get(b.zoneIndex);
        if (cur) { cur.bytes += s.raw; cur.yMin = Math.min(cur.yMin, s.y); cur.yMax = Math.max(cur.yMax, s.y); }
        else out.set(b.zoneIndex, { bytes: s.raw, x: s.x, y: s.y, yMin: s.y, yMax: s.y });
      }
    }
  }
  return out;
}

/** One line of a zone's text: device-space left x, rough right x, baseline y, font size, and its shows' bytes. */
export interface ZoneTextLine {
  bytes: string; x: number; endX: number; y: number; size: number;
  /** Font resource names (no slash) of the line's shows. */
  fonts: string[];
  /** Each show's bytes, in order, a TJ array's split where it moves on by a word gap or more: a line's words and its number may be set apart this way with no space byte between. */
  shows: string[];
}

/**
 * The lines of one zone's text on this page, built from the shows tagging
 * would put in that zone (showBands, so a text zone over the box keeps its
 * own text). Consecutive shows form a line while they share a baseline (within
 * 0.3 of the font size) and run on with a gap of at most one em; a wider gap
 * starts a new line, so a number set apart on a footer's baseline is a line of
 * its own. Bytes are compared, never read as text.
 */
export function zoneTextLines(content: string, bands: ZoneBand[], zoneIndex: number): ZoneTextLine[] {
  const lines: ZoneTextLine[] = [];
  for (const u of walkContent(content, tokenize(content))) {
    if (u.kind !== 'text' || !u.obj) continue;
    const zoned = showBands(bands, u.obj.shows);
    let cur: ZoneTextLine | null = null;
    u.obj.shows.forEach((s, i) => {
      if (zoned[i]?.zoneIndex !== zoneIndex) { cur = null; return; }
      const em = Math.max(s.size, cur?.size ?? 0);
      if (cur && Math.abs(s.y - cur.y) < 0.3 * em && s.x >= cur.x - em && s.x - cur.endX <= em) {
        cur.bytes += s.raw;
        cur.shows.push(...s.pieces);
        cur.endX = Math.max(cur.endX, s.endX);
        cur.size = Math.max(cur.size, s.size);
        if (!cur.fonts.includes(s.font)) cur.fonts.push(s.font);
        return;
      }
      cur = { bytes: s.raw, x: s.x, endX: s.endX, y: s.y, size: s.size, fonts: [s.font], shows: [...s.pieces] };
      lines.push(cur);
    });
  }
  return lines;
}

/** Text runs on this page by font size (0.5 pt bins): for the document's body size. */
export function textSizeHistogram(content: string, into: Map<number, number> = new Map()): Map<number, number> {
  for (const u of walkContent(content, tokenize(content))) {
    if (u.kind !== 'text' || !u.obj) continue;
    for (const s of u.obj.shows) into.set(sizeBin(s.size), (into.get(sizeBin(s.size)) ?? 0) + 1);
  }
  return into;
}

export interface UnzonedTextLine {
  /** device space: left x, rough right x, baseline y, font size. */
  x: number;
  endX: number;
  y: number;
  size: number;
}

/** A painted path's device-space box (bottom-left origin), and whether every segment of it runs straight across or down the page (rectangles, rules). */
export interface PaintedPathBox { x0: number; y0: number; x1: number; y1: number; rectilinear: boolean }

/** Device-space points closer than this count as one x or one y (an upright segment). */
const RECTILINEAR_TOL = 0.5;

/** A form XObject's /BBox and /Matrix, by its resource name (without the slash); null for an image or an unknown name.
 *  `pathsOnly`: the form itself paints only paths (no text, image or nested form), so it is drawing art. */
export type FormBoxResolver = (name: string) => { bbox: [number, number, number, number]; matrix: [number, number, number, number, number, number]; pathsOnly?: boolean; paints?: number; curves?: boolean } | null;

/**
 * The device-space box of every painted path on the page itself (fill,
 * stroke or both; a clipping-only path is skipped), under the CTM of q/Q/cm,
 * and of every form XObject painted (`Do`, its /BBox under its /Matrix and
 * the CTM; given `formBox`), which may hold any drawing and so is never
 * upright. Paths inside forms are not walked. tagContentStream binds a path
 * only to a figure zone marked takesArt, so this is how a caller sees whether
 * a zone holds a drawing (and so whether to mark it takesArt).
 */
export function paintedPathBoxes(content: string, formBox?: FormBoxResolver): PaintedPathBox[] {
  const tokens = tokenize(content);
  const out: PaintedPathBox[] = [];
  let ctm: Mat = IDENTITY;
  const stack: Mat[] = [];
  let box: PaintedPathBox | null = null;
  let cur: [number, number] | null = null;
  // The current subpath's start, and the subpaths left open (no `h`): a fill closes each of them with a straight edge.
  let start: [number, number] | null = null;
  let open: Array<{ from: [number, number]; to: [number, number] }> = [];
  const operands: Token[] = [];
  const isUpright = (a: [number, number], b: [number, number]): boolean =>
    Math.abs(a[0] - b[0]) <= RECTILINEAR_TOL || Math.abs(a[1] - b[1]) <= RECTILINEAR_TOL;
  // A point of the path; `from` is how it is reached: a move, a straight line, or a curve.
  const at = (x: number, y: number, from: 'move' | 'line' | 'curve'): void => {
    const X = ctm[0] * x + ctm[2] * y + ctm[4];
    const Y = ctm[1] * x + ctm[3] * y + ctm[5];
    if (from === 'move') {
      if (cur && start) open.push({ from: cur, to: start });
      start = [X, Y];
    }
    const upright = from === 'move' || (from === 'line' && cur !== null && isUpright(cur, [X, Y]));
    if (!box) box = { x0: X, y0: Y, x1: X, y1: Y, rectilinear: upright };
    else { box.x0 = Math.min(box.x0, X); box.y0 = Math.min(box.y0, Y); box.x1 = Math.max(box.x1, X); box.y1 = Math.max(box.y1, Y); box.rectilinear &&= upright; }
    cur = [X, Y];
  };
  // `h`: the straight edge back to the subpath's start.
  const closeSubpath = (): void => {
    if (box && cur && start) box.rectilinear &&= isUpright(cur, start);
    cur = start;
  };
  // A fill (or a close-and-paint) closes every open subpath; a plain stroke closes none. Then the path is emitted.
  const paint = (closes: boolean): void => {
    if (closes) {
      closeSubpath();
      for (const e of open) if (box) box.rectilinear &&= isUpright(e.from, e.to);
    }
    if (box) out.push(box);
    box = null; cur = null; start = null; open = [];
  };
  const rect = (x: number, y: number, w: number, h: number): void => {
    at(x, y, 'move'); at(x + w, y, 'line'); at(x + w, y + h, 'line'); at(x, y + h, 'line'); at(x, y, 'line');
  };
  const n = (back: number): number => num(operands[operands.length - back]);
  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.t !== 'op') { operands.push(tk); continue; }
    switch (tk.v) {
      case 'q': stack.push(ctm); break;
      case 'Q': ctm = stack.pop() ?? ctm; break;
      case 'cm': if (operands.length >= 6) ctm = matMul([n(6), n(5), n(4), n(3), n(2), n(1)], ctm); break;
      case 'm': at(n(2), n(1), 'move'); break;
      case 'l': at(n(2), n(1), 'line'); break;
      case 'c': at(n(6), n(5), 'curve'); at(n(4), n(3), 'curve'); at(n(2), n(1), 'curve'); break;
      case 'v': case 'y': at(n(4), n(3), 'curve'); at(n(2), n(1), 'curve'); break;
      case 're': rect(n(4), n(3), n(2), n(1)); break;   // all four corners: under a rotated CTM it is a diamond, not upright
      case 'h': closeSubpath(); break;
      case 'S': paint(false); break;
      case 'f': case 'F': case 'f*': case 's': case 'B': case 'B*': case 'b': case 'b*': paint(true); break;
      case 'n': box = null; cur = null; start = null; open = []; break;
      case 'Do': {
        const nameTok = operands[operands.length - 1];
        const form = nameTok?.t === 'name' && formBox ? formBox(nameTok.v.replace(/^\//, '')) : null;
        if (!form) break;
        const [x0, y0, x1, y1] = formDeviceBox(form, ctm);
        out.push({ x0, y0, x1, y1, rectilinear: false });
        break;
      }
      case 'BI': {
        const idm = /\bID\b/.exec(content.slice(tk.end));
        const from = idm ? tk.end + idm.index + 2 : tk.end;
        const eim = /\sEI\b/.exec(content.slice(from));
        const eiEnd = eim ? from + eim.index + eim[0].length : content.length;
        while (k + 1 < tokens.length && tokens[k + 1].start < eiEnd) k++;
        break;
      }
      default: break;
    }
    operands.length = 0;
  }
  return out;
}

/**
 * Text that falls in no zone, as lines (consecutive unzoned shows on one
 * baseline), in content order. tagContentStream would mark these /Artifact;
 * struct-tree-builder turns the ones outside the page's header/footer bands
 * into paragraph zones first, so body text the detector missed stays readable.
 */
export function findUnzonedTextLines(
  content: string,
  bands: ZoneBand[],
  /** Column gutters, device-space [left, right] x (struct-tree-builder, from the page's glyph boxes): a page that
   *  draws its columns line by line puts both columns' shows on one baseline in one text object, and they are
   *  not one line. */
  gutters: ReadonlyArray<readonly [number, number]> = [],
): UnzonedTextLine[] {
  const across = (a: number, b: number): boolean =>
    gutters.some(([g0, g1]) => (a < g0 && b >= g1 - 1) || (b < g0 && a >= g1 - 1));
  const lines: UnzonedTextLine[] = [];
  for (const u of walkContent(content, tokenize(content))) {
    if (u.kind !== 'text' || !u.obj) continue;
    const zoned = showBands(bands, u.obj.shows);
    let cur: UnzonedTextLine | null = null;
    u.obj.shows.forEach((s, i) => {
      if (zoned[i]) { cur = null; return; }
      if (cur && Math.abs(s.y - cur.y) < 0.3 * Math.max(s.size, cur.size) && !across(cur.x, s.x)) {
        cur.x = Math.min(cur.x, s.x);
        cur.endX = Math.max(cur.endX, s.endX);
        cur.size = Math.max(cur.size, s.size);
        return;
      }
      cur = { x: s.x, endX: s.endX, y: s.y, size: s.size };
      lines.push(cur);
    });
  }
  return lines;
}

/**
 * Tag the content of a page with MCID marked content.
 *
 * Text is assigned to zones per text-show operator, not per text object: one
 * BT…ET can hold a whole page of lines (LaTeX output often does), and judging
 * them all by the first line put body text under a running head's Artifact,
 * or under whatever zone the first line fell in. A text object whose shows
 * fall in different zones is split into one marked-content run per zone, at
 * points between shows; a run that starts or ends inside a text object stays
 * inside it (properly nested within BT/ET, and never cutting through the
 * source's own marked content). Whole text objects and images in the same
 * zone still merge into one run, as before. A painted path a takesArt figure
 * zone takes (artFor) is that zone's art: art merges only with art, so its
 * MCIDs (artMcids) never hold text and the caller can judge text pieces alone.
 *
 * @param content decoded content stream text
 * @param bands   device-space zone boxes (bottom-left origin)
 * @param startMcid first MCID to allocate (unique per page)
 * @param formBox  the page's form XObjects' /BBox and /Matrix, so a form is placed where it draws
 */
export function tagContentStream(content: string, bands: ZoneBand[], startMcid = 0, formBox?: FormBoxResolver): TagResult {
  const tokens = tokenize(content);

  // `text`: what the unit's own shows hold, so each MCID's run can be judged on its own (mcidText).
  // `art`: a painted path a figure zone took.
  interface Unit { start: number; end: number; band: ZoneBand | null; whole: boolean; text?: ZoneTextStats; art?: boolean; }
  const units: Unit[] = [];
  const zoneText = new Map<number, ZoneTextStats>();
  const mcidText = new Map<number, ZoneTextStats>();
  const artMcids = new Set<number>();
  for (const w of walkContent(content, tokens, formBox)) {
    // A form that paints only paths is drawing art, like a path; one that holds an image, text or a form is placed like an image.
    if (w.form === 'paths') { const band = artFor(bands, w.box); units.push({ start: w.start, end: w.end, band, whole: true, art: band !== null }); continue; }
    if (w.form === 'mixed') { units.push({ start: w.start, end: w.end, band: artFor(bands, w.box, true), whole: true }); continue; }
    if (w.kind === 'image') { units.push({ start: w.start, end: w.end, band: figureFor(bands, w.x, w.y, w.box), whole: true }); continue; }
    if (w.kind === 'path') { const band = artFor(bands, w.box); units.push({ start: w.start, end: w.end, band, whole: true, art: band !== null }); continue; }
    if (!w.obj || w.obj.shows.length === 0) { units.push({ start: w.start, end: w.end, band: null, whole: true }); continue; }

    const shows = w.obj.shows;
    const zoned = showBands(bands, shows);
    const key = (b: ZoneBand | null): string => (b ? `${b.zoneIndex}` : 'none');
    const segs: Unit[] = [];
    let seg: Unit = { start: w.start, end: w.end, band: zoned[0], whole: false };
    const count = (i: number): void => {
      if (!seg.band) return;
      const st = zoneText.get(seg.band.zoneIndex) ?? { sizes: new Map<number, number>(), baselines: [], glyphs: 0, fonts: new Map<string, number>(), lastChar: '' };
      const bin = sizeBin(shows[i].size);
      st.sizes.set(bin, (st.sizes.get(bin) ?? 0) + 1);
      st.baselines.push(shows[i].y);
      st.glyphs += shows[i].glyphs;
      st.fonts?.set(shows[i].font, (st.fonts.get(shows[i].font) ?? 0) + 1);
      const trimmed = shows[i].raw.trimEnd();
      if (trimmed) st.lastChar = trimmed[trimmed.length - 1];
      zoneText.set(seg.band.zoneIndex, st);
      seg.text = mergeText(seg.text, showText(shows[i]));
    };
    count(0);
    for (let i = 1; i < shows.length; i++) {
      const at = shows[i].splitAt;
      if (at !== null && key(zoned[i]) !== key(seg.band)) {
        seg.end = at;
        segs.push(seg);
        seg = { start: at, end: w.end, band: zoned[i], whole: false };
      }
      count(i);
    }
    segs.push(seg);
    if (segs.length === 1) segs[0].whole = true;
    units.push(...segs);
  }

  // Merge consecutive same-zone units → one MCID per run. Only whole objects
  // merge: a run that opens or closes inside a text object must not reach
  // past its BT/ET.
  interface Insertion { offset: number; text: string; open: boolean; }
  const insertions: Insertion[] = [];
  const assignments: McidAssignment[] = [];
  let mcid = startMcid;
  let run: { band: ZoneBand; startOffset: number; endOffset: number; whole: boolean; text?: ZoneTextStats; art?: boolean } | null = null;

  const closeRun = (): void => {
    if (!run) return;
    if (run.band.isArtifact) {
      // BMC (not BDC): a bare tag with no property list. `/Artifact BDC` makes a
      // validator look up /Artifact in /Properties → "Undefined property" (veraPDF).
      insertions.push({ offset: run.startOffset, text: `/Artifact BMC `, open: true });
    } else {
      insertions.push({ offset: run.startOffset, text: `/${run.band.tag} <</MCID ${mcid}>> BDC `, open: true });
      assignments.push({ mcid, zoneIndex: run.band.zoneIndex });
      if (run.text) mcidText.set(mcid, run.text);
      if (run.art) artMcids.add(mcid);
      mcid++;
    }
    insertions.push({ offset: run.endOffset, text: ` EMC `, open: false });
    run = null;
  };

  // Text in no zone is still marked /Artifact — untagged content fails PDF/UA.
  // (struct-tree-builder first turns unzoned body text into paragraph zones.)
  const ARTIFACT: ZoneBand = { zoneIndex: -1, tag: 'Artifact', isArtifact: true, yTop: 0, yBottom: 0, xLeft: 0, xRight: 0 };
  for (const u of units) {
    const band = u.band ?? ARTIFACT;
    if (run && run.whole && u.whole && run.band.zoneIndex === band.zoneIndex && !!run.band.isArtifact === !!band.isArtifact && !!run.art === !!u.art) {
      run.endOffset = u.end;                 // extend current run
      run.text = mergeText(run.text, u.text);
    } else {
      closeRun();
      run = { band, startOffset: u.start, endOffset: u.end, whole: u.whole, text: mergeText(undefined, u.text), art: u.art };   // a copy: merging must not change the unit's own stats
    }
  }
  closeRun();

  // Apply insertions right-to-left so offsets stay valid. Where one run closes
  // and the next opens at the same offset, the close must come first in the
  // output, so the open is inserted first (each insert lands before the last).
  insertions.sort((a, b) => b.offset - a.offset || Number(b.open) - Number(a.open));
  let out = content;
  for (const ins of insertions) out = out.slice(0, ins.offset) + ins.text + out.slice(ins.offset);

  return { content: out, assignments, zoneText, mcidText, artMcids };
}

/** One show's text stats (ZoneTextStats with its box). */
function showText(s: TextShow): ZoneTextStats {
  return { sizes: new Map([[sizeBin(s.size), 1]]), sizeGlyphs: new Map([[sizeBin(s.size), s.glyphs]]), baselines: [s.y], glyphs: s.glyphs, box: [Math.min(s.x, s.endX), s.y, Math.max(s.x, s.endX), s.y + s.size], lead: s.raw.slice(0, LEAD_MAX_BYTES) };
}

/** Opening bytes kept per MCID: enough for a caption's first word however the shows split it. */
const LEAD_MAX_BYTES = 24;

/** Two text stats summed (a fresh object; either may be absent). */
function mergeText(a: ZoneTextStats | undefined, b: ZoneTextStats | undefined): ZoneTextStats | undefined {
  if (!a) return b && { ...b, sizes: new Map(b.sizes), sizeGlyphs: b.sizeGlyphs && new Map(b.sizeGlyphs), baselines: [...b.baselines], box: b.box && [...b.box] as [number, number, number, number] };
  if (!b) return a;
  for (const [size, n] of b.sizes) a.sizes.set(size, (a.sizes.get(size) ?? 0) + n);
  if (b.sizeGlyphs) { a.sizeGlyphs ??= new Map(); for (const [size, n] of b.sizeGlyphs) a.sizeGlyphs.set(size, (a.sizeGlyphs.get(size) ?? 0) + n); }
  a.baselines.push(...b.baselines);
  a.glyphs += b.glyphs;
  if (b.lead && (a.lead ?? '').length < LEAD_MAX_BYTES) a.lead = ((a.lead ?? '') + b.lead).slice(0, LEAD_MAX_BYTES);
  if (b.box) a.box = a.box ? [Math.min(a.box[0], b.box[0]), Math.min(a.box[1], b.box[1]), Math.max(a.box[2], b.box[2]), Math.max(a.box[3], b.box[3])] : [...b.box] as [number, number, number, number];
  return a;
}
