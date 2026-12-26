/**
 * What a Figure's own marked content draws: a raster image, text, or only
 * paths. A Figure drawn only with paths (a frame, an icon, a backdrop, a
 * rule, or a drawing) has nothing a page crop can show of its own: the crop
 * shows whatever lies under or around it, and the drafted alt described the
 * photo the frame surrounds, or the page's text column. The drafter declines
 * such a Figure instead (ai-analysis.service.ts).
 */

import { tokenize } from '../zone-extractor/seam-c/content-stream';
import { blankInlineImageData } from './marked-content-balance';

/** What a Figure's own content draws. `unknown`: something could not be read, so no verdict. */
export interface OwnContentKinds {
  raster: boolean;
  text: boolean;
  drawing: boolean;
  unknown: boolean;
}

/**
 * What an XObject name resolves to: an image, a Form with its decoded
 * content and its own lookup (a Form's names resolve in its own resources),
 * or null when it can't be resolved or decoded. A lookup that gives back the
 * same object for the same name lets the scan read a repeated Form once.
 */
export type OwnContentXObject =
  | { kind: 'image' }
  | { kind: 'form'; content: string; lookup: OwnContentLookup }
  | null;
export type OwnContentLookup = (name: string) => OwnContentXObject;

/** Forms nested deeper than this are not read: the verdict becomes unknown. */
export const MAX_FORM_DEPTH = 4;

const PATH_PAINT_OPS = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'sh']);

type Token = ReturnType<typeof tokenize>[number];

const emptyKinds = (): OwnContentKinds => ({ raster: false, text: false, drawing: false, unknown: false });

function merge(into: OwnContentKinds, from: OwnContentKinds): void {
  into.raster ||= from.raster;
  into.text ||= from.text;
  into.drawing ||= from.drawing;
  into.unknown ||= from.unknown;
}

/** A string operand that shows something: not "()" or "<>". */
function showsSomething(tk: Token | undefined): boolean {
  if (!tk) return false;
  if (tk.t === 's' || tk.t === 'h') return tk.v.slice(1, -1).trim().length > 0;
  return false;
}

/**
 * Walks `content`, counting only what is drawn where `isOwn` says the
 * marked content is the Figure's own (always true inside a Form, whose whole
 * content belongs to the Do that drew it). A Form is read through `lookup`,
 * to MAX_FORM_DEPTH; one that can't be read, or nests deeper, makes the
 * verdict unknown. Token-based, so operator names inside strings are never
 * read as operators; an inline image's data is skipped. A Form's content is
 * all its own, so what it draws depends only on the Form and its depth:
 * `memo` keeps that, and a Form drawn many times is read once per depth.
 */
function scan(
  content: string,
  lookup: OwnContentLookup,
  depth: number,
  ownAt: (mcDepth: number, activeOwn: boolean) => boolean,
  track: { onBdc: (mcid: number | null, artifact: boolean, mcDepth: number) => void; onEmc: (mcDepth: number) => void; active: () => boolean } | null,
  seen: Set<string>,
  memo: Map<object, Map<number, OwnContentKinds>>,
): OwnContentKinds {
  const kinds = emptyKinds();
  // Inline image data blanked, comments left out: neither is content.
  const tokens = tokenize(blankInlineImageData(content)).filter((tk) => tk.t !== 'c');
  const operands: Token[] = [];
  let mcDepth = 0;
  let dictDepth = 0;
  let dictTokens: Token[] = [];
  let lastDict: { index: number; mcid: number | null } | null = null;
  let inArray = false;
  let arrayShows = false;

  for (let k = 0; k < tokens.length; k++) {
    const tk = tokens[k];
    if (dictDepth > 0) {
      if (tk.t === '<<') dictDepth++;
      else if (tk.t === '>>') {
        dictDepth--;
        if (dictDepth === 0) {
          let mcid: number | null = null;
          for (let i = 0; i < dictTokens.length - 1; i++) {
            if (dictTokens[i].t === 'name' && dictTokens[i].v === '/MCID' && dictTokens[i + 1].t === 'n') {
              mcid = parseInt(dictTokens[i + 1].v, 10);
              break;
            }
          }
          lastDict = { index: k, mcid };
          dictTokens = [];
        }
      } else dictTokens.push(tk);
      continue;
    }
    if (tk.t === '<<') { dictDepth = 1; dictTokens = []; continue; }
    if (inArray) {
      if (tk.t === ']') inArray = false;
      else if (showsSomething(tk)) arrayShows = true;
      continue;
    }
    if (tk.t === '[') { inArray = true; arrayShows = false; continue; }
    if (tk.t !== 'op') { operands.push(tk); continue; }

    const own = ownAt(mcDepth, track ? track.active() : true);
    switch (tk.v) {
      case 'BDC': case 'BMC': {
        mcDepth++;
        const mcid = tk.v === 'BDC' && lastDict && lastDict.index === k - 1 ? lastDict.mcid : null;
        // The tag is the first operand (an inline property dict is not kept as one).
        const artifact = operands[0]?.t === 'name' && operands[0].v === '/Artifact';
        track?.onBdc(mcid, artifact, mcDepth);
        break;
      }
      case 'EMC':
        track?.onEmc(mcDepth);
        mcDepth = Math.max(0, mcDepth - 1);
        break;
      case 'Tj': case "'": case '"':
        if (own && showsSomething(operands[operands.length - 1])) kinds.text = true;
        break;
      case 'TJ':
        if (own && arrayShows) kinds.text = true;
        break;
      case 'BI':
        // Its data was blanked before tokenizing (blankInlineImageData).
        if (own) kinds.raster = true;
        break;
      case 'Do': {
        if (!own) break;
        const nameTok = operands[operands.length - 1];
        if (!nameTok || nameTok.t !== 'name') { kinds.unknown = true; break; }
        const name = nameTok.v.replace(/^\//, '');
        const xobject = lookup(name);
        if (!xobject) { kinds.unknown = true; break; }
        if (xobject.kind === 'image') { kinds.raster = true; break; }
        const key = `${depth}:${name}`;
        if (depth >= MAX_FORM_DEPTH || seen.has(key)) { kinds.unknown = true; break; }
        let byDepth = memo.get(xobject);
        if (!byDepth) memo.set(xobject, (byDepth = new Map()));
        let formKinds = byDepth.get(depth + 1);
        if (!formKinds) {
          seen.add(key);
          formKinds = scan(xobject.content, xobject.lookup, depth + 1, () => true, null, seen, memo);
          seen.delete(key);
          byDepth.set(depth + 1, formKinds);
        }
        merge(kinds, formKinds);
        break;
      }
      default:
        if (own && PATH_PAINT_OPS.has(tk.v)) kinds.drawing = true;
        break;
    }
    operands.length = 0;
    arrayShows = false;
  }
  return kinds;
}

/**
 * What the target MCIDs' own content draws on a page: a raster (an Image
 * XObject, an inline image, or either inside a Form the MCID draws), text
 * (a show operator with something in its string, here or in such a Form),
 * or path painting. Marked content nested inside a target is the target's
 * own (a layer or group marker a layout tool writes) unless it is an
 * Artifact or carries an MCID of its own (a child element's content): that
 * part, to its EMC, is not counted.
 */
export function mcidOwnContentKinds(content: string, targetMcids: ReadonlySet<number>, lookup: OwnContentLookup): OwnContentKinds {
  let activeDepth = -1;
  let foreignDepth = -1;
  const track = {
    onBdc: (mcid: number | null, artifact: boolean, mcDepth: number): void => {
      if (activeDepth === -1) {
        if (mcid !== null && targetMcids.has(mcid)) activeDepth = mcDepth;
      } else if (foreignDepth === -1 && (artifact || mcid !== null)) {
        foreignDepth = mcDepth;
      }
    },
    onEmc: (mcDepth: number): void => {
      if (foreignDepth !== -1 && mcDepth === foreignDepth) foreignDepth = -1;
      else if (activeDepth !== -1 && mcDepth === activeDepth) activeDepth = -1;
    },
    active: (): boolean => activeDepth !== -1 && foreignDepth === -1,
  };
  return scan(content, lookup, 0, (_mcDepth, active) => active, track, new Set(), new Map());
}

/** Drawn only with paths: drawing, no raster, no text, and nothing unread. */
export function isPathOnly(kinds: OwnContentKinds | null): boolean {
  return !!kinds && !kinds.unknown && kinds.drawing && !kinds.raster && !kinds.text;
}

/**
 * Whether a Form's content draws a raster (an Image XObject or inline image,
 * here or in a Form it draws, to MAX_FORM_DEPTH): a photo placed through a
 * Form is still a photo under whatever covers it.
 */
export function formDrawsRaster(content: string, lookup: OwnContentLookup): boolean {
  return scan(content, lookup, 1, () => true, null, new Set(), new Map()).raster;
}
