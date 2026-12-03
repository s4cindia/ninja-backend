/**
 * One float scan per apply round (reading-order-float-batch.ts): a batch
 * built from one findFloatInterruptions call must leave the tree exactly as
 * applying each float with its own fresh scan did, including floats that
 * share one gap, in any apply order.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PDFDocument, PDFName, PDFArray, PDFDict, PDFNumber, PDFRef } from 'pdf-lib';

vi.mock('../../../../src/services/pdf/reading-order-float', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/services/pdf/reading-order-float')>();
  return { ...actual, findFloatInterruptions: vi.fn(actual.findFloatInterruptions) };
});

import { findFloatInterruptions } from '../../../../src/services/pdf/reading-order-float';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import {
  createFloatInterruptionBatch,
  orderFloatSuggestionsByContent,
  floatObjectNumber,
} from '../../../../src/services/pdf/reading-order-float-batch';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const scanSpy = vi.mocked(findFloatInterruptions);

function floatIssue(objectNumber: number): AuditIssue {
  return {
    id: `issue-${objectNumber}`,
    source: 'pdf-reading-order-float',
    severity: 'serious',
    code: 'READING-ORDER-FLOAT-INTERRUPTION',
    message: 'test',
    element: `float-interruption_r${objectNumber}`,
    pageNumber: 1,
  } as AuditIssue;
}

const PAGES = 35;

/**
 * The two equivalence tests below build their reference tree the old way, one
 * fresh scan per float, which is quadratic over about 250 floats. Alone they
 * take about 5.5 s, but under parallel CI load they passed the 10 s default
 * and flaked. The fixture keeps its size, since the scale is what the batch is
 * proving; only these two tests get a longer timeout.
 */
const REFERENCE_SCAN_TIMEOUT_MS = 30_000;
// Floats per gap between consecutive paragraphs, cycled: several gaps hold
// more than one float, which is where apply order matters.
const GAP_PATTERN = [1, 2, 1, 3, 1, 0, 2];

interface Fixture {
  doc: PDFDocument;
  flowRef: PDFRef;
  /** Float wrapper object numbers, in content order. */
  floatsInContentOrder: number[];
}

/**
 * One multi-page flow container (/Story) of paragraphs, with every float a
 * top-level sibling AFTER it (in reverse content order, as a producer that
 * appends floats at the end does), its content between two paragraphs.
 */
async function buildDoc(): Promise<Fixture> {
  const doc = await PDFDocument.create();
  const paragraphs: PDFRef[] = [];
  const floats: PDFRef[] = [];
  let gap = 0;
  for (let p = 0; p < PAGES; p++) {
    const page = doc.addPage([400, 600]);
    let mcid = 0;
    for (let para = 0; para < 6; para++) {
      paragraphs.push(doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: PDFNumber.of(mcid++) })));
      if (para === 5) break;
      const count = GAP_PATTERN[gap++ % GAP_PATTERN.length];
      for (let f = 0; f < count; f++) {
        const leaf = doc.context.register(doc.context.obj({ S: PDFName.of('EPI'), Pg: page.ref, K: PDFNumber.of(mcid++) }));
        floats.push(doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: leaf })));
      }
    }
  }
  const flowRef = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: doc.context.obj(paragraphs) }));
  const rootRef = doc.context.register(
    doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([flowRef, ...[...floats].reverse()]) }),
  );
  for (const ref of [flowRef, ...floats]) (doc.context.lookup(ref) as PDFDict).set(PDFName.of('P'), rootRef);
  const structRoot = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: rootRef }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), structRoot);
  return { doc, flowRef, floatsInContentOrder: floats.map((r) => r.objectNumber) };
}

function flowKids(doc: PDFDocument, flowRef: PDFRef): number[] {
  const k = (doc.context.lookup(flowRef) as PDFDict).get(PDFName.of('K')) as PDFArray;
  return k.asArray().map((r) => (r as PDFRef).objectNumber);
}

/** A deterministic shuffle, so the "any order" case is reproducible. */
function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  let seed = 7;
  for (let i = out.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const j = seed % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

describe('reading-order float batch (one scan per round)', () => {
  beforeEach(() => {
    scanSpy.mockClear();
  });

  it('builds a fixture of about 250 floats, every one auto-fixable', async () => {
    const { doc, floatsInContentOrder } = await buildDoc();
    const found = findFloatInterruptions(doc);
    expect(floatsInContentOrder.length).toBeGreaterThanOrEqual(240);
    expect(found).toHaveLength(floatsInContentOrder.length);
    expect(found.every((f) => f.anchor)).toBe(true);
  });

  it('leaves the same tree as a fresh scan per float, scanning once instead of once per float', async () => {
    // Reference: today's behaviour, one fresh scan per float.
    const ref = await buildDoc();
    for (const n of ref.floatsInContentOrder) {
      expect(pdfStructureWriterService.fixReadingOrderFloatInterruption(ref.doc, floatIssue(n)).success).toBe(true);
    }
    expect(scanSpy).toHaveBeenCalledTimes(ref.floatsInContentOrder.length);
    const expected = flowKids(ref.doc, ref.flowRef);

    scanSpy.mockClear();
    const { doc, flowRef, floatsInContentOrder } = await buildDoc();
    const batch = createFloatInterruptionBatch(doc);
    for (const n of floatsInContentOrder) {
      const result = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(n), batch);
      expect(result.success).toBe(true);
    }
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(flowKids(doc, flowRef)).toEqual(expected);
    expect(findFloatInterruptions(doc)).toEqual([]);
  }, REFERENCE_SCAN_TIMEOUT_MS);

  it('reaches the same tree when the floats arrive in any order', async () => {
    const ref = await buildDoc();
    for (const n of ref.floatsInContentOrder) pdfStructureWriterService.fixReadingOrderFloatInterruption(ref.doc, floatIssue(n));
    const expected = flowKids(ref.doc, ref.flowRef);

    const { doc, flowRef, floatsInContentOrder } = await buildDoc();
    const batch = createFloatInterruptionBatch(doc);
    for (const n of shuffled(floatsInContentOrder)) {
      expect(pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(n), batch).success).toBe(true);
    }
    expect(flowKids(doc, flowRef)).toEqual(expected);
  }, REFERENCE_SCAN_TIMEOUT_MS);

  it('declines a move as a stale batch result when the float was moved after the scan, without rescanning', async () => {
    const { doc, floatsInContentOrder } = await buildDoc();
    const batch = createFloatInterruptionBatch(doc);
    const n = floatsInContentOrder[0];
    // Applied once already this round (e.g. a duplicate suggestion).
    expect(pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(n), batch).success).toBe(true);
    scanSpy.mockClear();

    const again = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(n), batch);
    expect(again.success).toBe(false);
    expect(again.error).toMatch(/^Stale batch result: the float is no longer a child of its recorded parent/);
    expect(scanSpy).not.toHaveBeenCalled();
  });

  it('declines when the recorded neighbour has left the target container', async () => {
    const { doc, flowRef, floatsInContentOrder } = await buildDoc();
    const batch = createFloatInterruptionBatch(doc);
    const n = floatsInContentOrder[0];
    const anchor = batch.byObjectNumber.get(n)!.anchor!;
    const flow = doc.context.lookup(flowRef) as PDFDict;
    const kids = (flow.get(PDFName.of('K')) as PDFArray).asArray().filter((r) => (r as PDFRef).objectNumber !== anchor.afterRef.objectNumber);
    flow.set(PDFName.of('K'), doc.context.obj(kids));

    const result = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(n), batch);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Stale batch result: its recorded neighbour is no longer in the target container/);
  });

  it('still scans fresh for a single manual apply (no batch)', async () => {
    const { doc, floatsInContentOrder } = await buildDoc();
    const result = pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, floatIssue(floatsInContentOrder[3]));
    expect(result.success).toBe(true);
    expect(scanSpy).toHaveBeenCalledTimes(1);
  });
});

describe('orderFloatSuggestionsByContent', () => {
  it('puts float suggestions in content order within their own slots, leaving other types in place', async () => {
    const { doc, floatsInContentOrder } = await buildDoc();
    const batch = createFloatInterruptionBatch(doc);
    const [a, b, c] = floatsInContentOrder;
    const fp = (n: number) => `READING-ORDER-FLOAT-INTERRUPTION:float-interruption_r${n}`;
    const items = [
      { suggestionType: 'reading-order-float-fix', issueFingerprint: fp(c) },
      { suggestionType: 'heading-fix', issueFingerprint: 'H:1' },
      { suggestionType: 'reading-order-float-fix', issueFingerprint: 'READING-ORDER-FLOAT-INTERRUPTION:float-interruption_r999999' },
      { suggestionType: 'reading-order-float-fix', issueFingerprint: fp(a) },
      { suggestionType: 'tab-order-fix', issueFingerprint: null },
      { suggestionType: 'reading-order-float-fix', issueFingerprint: fp(b) },
    ];
    orderFloatSuggestionsByContent(items, batch);
    expect(items.map((i) => i.issueFingerprint)).toEqual([fp(a), 'H:1', fp(b), fp(c), null, 'READING-ORDER-FLOAT-INTERRUPTION:float-interruption_r999999']);
  });

  it('reads the object number from a fingerprint or element id', () => {
    expect(floatObjectNumber('READING-ORDER-FLOAT-INTERRUPTION:float-interruption_r42')).toBe(42);
    expect(floatObjectNumber('float-interruption_r7')).toBe(7);
    expect(floatObjectNumber(null)).toBeNull();
    expect(floatObjectNumber('heading_p1')).toBeNull();
  });
});
