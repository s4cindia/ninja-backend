/**
 * One float-interruption scan per apply round.
 *
 * fixReadingOrderFloatInterruption used to re-run findFloatInterruptions for
 * every reading-order-float-fix suggestion. The scan walks the whole
 * structure tree and is synchronous: on T6 one call takes about 4.4 s, and a
 * round approves around 100 floats, so apply_fixes spent minutes blocking the
 * event loop on scans that each found the same answer.
 *
 * Instead the apply round scans once (createFloatInterruptionBatch), applies
 * the floats in content order (orderFloatSuggestionsByContent), and the
 * writer re-validates each recorded move against the current tree before
 * making it. A move whose recorded position no longer holds is declined as a
 * "Stale batch result" and left for the next round's fresh scan.
 *
 * Several floats can share one anchor (two pull-quotes between the same two
 * paragraphs, or several floats carved out of one paragraph). A fresh scan
 * after each move would anchor the next float after the previous one, so
 * floatInsertionAnchor steps over floats this batch already placed there
 * whose content starts earlier. Applying in content order, that keeps each
 * group in content order, as sequential fresh scans did.
 *
 * Single manual applies don't use a batch: one float, one scan.
 */

import { PDFArray, PDFDict, PDFName, PDFRef, type PDFDocument } from 'pdf-lib';
import { findFloatInterruptions, type FloatInterruption } from './reading-order-float';

export interface FloatInterruptionBatch {
  /** The round's one scan, keyed by the misplaced element's object number. */
  readonly byObjectNumber: ReadonlyMap<number, FloatInterruption>;
  /** Content start of each float this batch has already moved, by object number. */
  readonly placed: Map<number, readonly [number, number]>;
}

export function createFloatInterruptionBatch(doc: PDFDocument): FloatInterruptionBatch {
  const byObjectNumber = new Map<number, FloatInterruption>();
  for (const f of findFloatInterruptions(doc)) {
    if (!byObjectNumber.has(f.misplacedRef.objectNumber)) byObjectNumber.set(f.misplacedRef.objectNumber, f);
  }
  return { byObjectNumber, placed: new Map() };
}

const FLOAT_ELEMENT = /float-interruption_r(\d+)/;

/** Object number of the float a suggestion targets, from its issue fingerprint or element id. */
export function floatObjectNumber(idOrFingerprint: string | null | undefined): number | null {
  const m = idOrFingerprint ? FLOAT_ELEMENT.exec(idOrFingerprint) : null;
  return m ? parseInt(m[1], 10) : null;
}

function comparePositions(a: readonly [number, number], b: readonly [number, number]): number {
  return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1];
}

/**
 * Reorders, in place, the reading-order-float-fix items of `items` by their
 * float's content start, keeping them in the slots float items already held
 * so every other suggestion type keeps its position. Floats the batch didn't
 * find sort after those it did, in their existing order.
 */
export function orderFloatSuggestionsByContent<T extends { suggestionType: string; issueFingerprint?: string | null }>(
  items: T[],
  batch: FloatInterruptionBatch,
): void {
  const slots: number[] = [];
  const floats: T[] = [];
  items.forEach((item, i) => {
    if (item.suggestionType === 'reading-order-float-fix') {
      slots.push(i);
      floats.push(item);
    }
  });
  const startOf = (item: T): readonly [number, number] | null => {
    const n = floatObjectNumber(item.issueFingerprint);
    return n === null ? null : batch.byObjectNumber.get(n)?.first ?? null;
  };
  const ordered = floats
    .map((item, i) => ({ item, i, start: startOf(item) }))
    .sort((a, b) => {
      if (a.start && b.start) return comparePositions(a.start, b.start) || a.i - b.i;
      if (a.start) return -1;
      if (b.start) return 1;
      return a.i - b.i;
    });
  slots.forEach((slot, k) => {
    items[slot] = ordered[k].item;
  });
}

function kidRefs(doc: PDFDocument, ref: PDFRef): PDFRef[] | null {
  const dict = doc.context.lookup(ref);
  if (!(dict instanceof PDFDict)) return null;
  const k = dict.get(PDFName.of('K'));
  if (k instanceof PDFArray) return k.asArray().filter((e): e is PDFRef => e instanceof PDFRef);
  if (k instanceof PDFRef) return [k];
  return [];
}

function holds(kids: PDFRef[] | null, ref: PDFRef): boolean {
  return !!kids && kids.some((k) => k.objectNumber === ref.objectNumber);
}

/** True when `ancestor` is `ref` or one of its /P ancestors (bounded). */
function isSelfOrAncestor(doc: PDFDocument, ancestor: PDFRef, ref: PDFRef): boolean {
  let current: PDFRef | undefined = ref;
  for (let depth = 0; current && depth < 64; depth++) {
    if (current.objectNumber === ancestor.objectNumber) return true;
    const dict: unknown = doc.context.lookup(current);
    const p: unknown = dict instanceof PDFDict ? dict.get(PDFName.of('P')) : undefined;
    current = p instanceof PDFRef ? p : undefined;
  }
  return false;
}

/**
 * Why a recorded move no longer matches the current tree, or null when it
 * still does. An earlier suggestion this round (another float, or any other
 * structure fix) can have moved either end since the scan.
 */
export function staleFloatReason(doc: PDFDocument, target: FloatInterruption): string | null {
  if (!target.anchor) return null;
  if (!holds(kidRefs(doc, target.parentRef), target.misplacedRef)) {
    return 'the float is no longer a child of its recorded parent';
  }
  if (!holds(kidRefs(doc, target.anchor.spliceParent), target.anchor.afterRef)) {
    return 'its recorded neighbour is no longer in the target container';
  }
  if (isSelfOrAncestor(doc, target.misplacedRef, target.anchor.spliceParent)) {
    return 'the target container now sits inside the float itself';
  }
  return null;
}

/**
 * The sibling to insert `target` after: its recorded anchor, stepped past
 * floats this batch already placed right after it whose content starts
 * earlier than this one's.
 */
export function floatInsertionAnchor(doc: PDFDocument, target: FloatInterruption, batch: FloatInterruptionBatch): PDFRef {
  const anchor = target.anchor;
  if (!anchor) throw new Error('floatInsertionAnchor: float has no anchor');
  const kids = kidRefs(doc, anchor.spliceParent) ?? [];
  let i = kids.findIndex((k) => k.objectNumber === anchor.afterRef.objectNumber);
  while (i + 1 < kids.length) {
    const placedStart = batch.placed.get(kids[i + 1].objectNumber);
    if (!placedStart || comparePositions(placedStart, target.first) >= 0) break;
    i++;
  }
  return kids[i] ?? anchor.afterRef;
}
