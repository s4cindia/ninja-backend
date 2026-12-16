/**
 * "Is this object referenced anywhere?" for buildTableFromLayout's D-24
 * owner removal (QC D-24): an emptied structure element may be removed only
 * when nothing else points at it.
 *
 * Built lazily, on the first count, with one pass over every indirect
 * object, then reused for every later count -- every page of one
 * buildTableFromLayout call. It records which objects hold references to
 * which; a count re-reads those holders as they are now (so references the
 * call has since removed are not counted) and first indexes any object
 * created since the last count. Not shared across calls: other fixers
 * change the document in between.
 *
 * Assumption: within one call, an object that was already indexed gains a
 * reference to an older element only by the rehoming into a parent's /K
 * (detachDescendantsRecursively), which the caller reads live from the
 * parent instead.
 */
import { PDFArray, PDFDict, PDFDocument, PDFObject, PDFRef, PDFStream } from 'pdf-lib';

const MAX_DEPTH = 64;

/** Calls `onRef` for each reference inside `obj` (direct dicts, arrays, stream dicts; references are not followed). */
function forEachRef(obj: PDFObject | undefined, onRef: (ref: PDFRef) => void, depth = 0): void {
  if (obj === undefined || depth > MAX_DEPTH) return;
  if (obj instanceof PDFRef) onRef(obj);
  else if (obj instanceof PDFDict) for (const [, v] of obj.entries()) forEachRef(v, onRef, depth + 1);
  else if (obj instanceof PDFArray) for (const v of obj.asArray()) forEachRef(v, onRef, depth + 1);
  else if (obj instanceof PDFStream) forEachRef(obj.dict, onRef, depth + 1);
}

export class PdfReferenceIndex {
  /**
   * target object number -> the indirect objects holding a reference to it,
   * keyed by reference string. The holder's own PDFRef is kept, generation
   * included, so the live re-read finds the same object.
   */
  private holders: Map<number, Map<string, PDFRef>> | null = null;
  /** Highest object number indexed so far. */
  private indexedThrough = 0;

  constructor(private readonly doc: PDFDocument) {}

  /** How many references to each of `targets` (object numbers) the document holds now. */
  countReferences(targets: ReadonlySet<number>): Map<number, number> {
    this.ensureIndexed();
    const counts = new Map<number, number>();
    const holderRefs = new Map<string, PDFRef>();
    for (const t of targets) for (const [key, h] of this.holders!.get(t) ?? []) holderRefs.set(key, h);
    for (const h of holderRefs.values()) {
      forEachRef(this.doc.context.lookup(h), ref => {
        if (targets.has(ref.objectNumber)) counts.set(ref.objectNumber, (counts.get(ref.objectNumber) ?? 0) + 1);
      });
    }
    return counts;
  }

  private ensureIndexed(): void {
    if (this.holders === null) {
      this.holders = new Map();
      this.buildFullIndex();
      return;
    }
    const largest = this.doc.context.largestObjectNumber;
    for (let n = this.indexedThrough + 1; n <= largest; n++) {
      // Objects created during the call are generation 0.
      const ref = PDFRef.of(n);
      const obj = this.doc.context.lookup(ref);
      if (obj !== undefined) this.addHolder(ref, obj);
    }
    this.indexedThrough = Math.max(this.indexedThrough, largest);
  }

  /** The one full pass over the document (a separate method so a test can count it). */
  buildFullIndex(): void {
    let largest = 0;
    for (const [ref, obj] of this.doc.context.enumerateIndirectObjects()) {
      this.addHolder(ref, obj);
      largest = Math.max(largest, ref.objectNumber);
    }
    this.indexedThrough = Math.max(largest, this.doc.context.largestObjectNumber);
  }

  private addHolder(holder: PDFRef, obj: PDFObject): void {
    forEachRef(obj, ref => {
      let set = this.holders!.get(ref.objectNumber);
      if (!set) this.holders!.set(ref.objectNumber, (set = new Map()));
      set.set(holder.toString(), holder);
    });
  }
}
