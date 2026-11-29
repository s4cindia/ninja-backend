/**
 * QC Theme E, item 3 (F-24): reading-order floats that the original
 * between-two-siblings rule declined (READING-ORDER-FLOAT-INTERRUPTION-MANUAL).
 *
 * The real shape on T1: a table or figure carved out of the middle of ONE
 * paragraph's own marked content -- usually a paragraph that continues across
 * a page break -- with the float's block left at the end of the book. Covers:
 * the after-the-host placement, several floats from one paragraph landing in
 * content order, the settled state not being re-flagged, the overlap decline,
 * per-page (page, MCID) ordering for producers that restart MCIDs per page,
 * and the running-head (page furniture) guard. Synthetic fixtures only.
 */
import { describe, it, expect } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { findFloatInterruptions } from '../../../../src/services/pdf/reading-order-float';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

type Item = { mcid: number; y: number };

async function twoPages(page1: Item[], page2: Item[]): Promise<{ doc: PDFDocument; p1: PDFRef; p2: PDFRef }> {
  const doc = await PDFDocument.create();
  const a = doc.addPage([400, 800]);
  const b = doc.addPage([400, 800]);
  const stream = (items: Item[]) =>
    items.map((i) => `/P <</MCID ${i.mcid}>> BDC\nBT\n1 0 0 1 60 ${i.y} Tm\n(t${i.mcid})Tj\nET\nEMC\n`).join('');
  writePageContent(doc, 1, stream(page1));
  writePageContent(doc, 2, stream(page2));
  return { doc, p1: a.ref, p2: b.ref };
}

/** An element whose own /K holds MCRs, each with its own /Pg. */
function el(doc: PDFDocument, tag: string, mcrs: Array<[PDFRef, number]>): PDFRef {
  const k = mcrs.map(([pg, mcid]) => doc.context.obj({ Type: PDFName.of('MCR'), Pg: pg, MCID: PDFNumber.of(mcid) }));
  return doc.context.register(doc.context.obj({ S: PDFName.of(tag), K: doc.context.obj(k) }));
}

function wrap(doc: PDFDocument, tag: string, kids: PDFRef[]): PDFRef {
  return doc.context.register(doc.context.obj({ S: PDFName.of(tag), K: doc.context.obj(kids) }));
}

function finish(doc: PDFDocument, top: PDFRef[]): PDFRef {
  const docRef = wrap(doc, 'Document', top);
  for (const child of top) (doc.context.lookup(child) as PDFDict).set(PDFName.of('P'), docRef);
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: docRef })));
  return docRef;
}

function setParents(doc: PDFDocument, parent: PDFRef): void {
  const k = (doc.context.lookup(parent) as PDFDict).get(PDFName.of('K')) as PDFArray;
  for (const c of k.asArray()) {
    const d = doc.context.lookup(c);
    if (c instanceof PDFRef && d instanceof PDFDict && d.get(PDFName.of('S'))) d.set(PDFName.of('P'), parent);
  }
}

function kidsOf(doc: PDFDocument, ref: PDFRef): number[] {
  const k = (doc.context.lookup(ref) as PDFDict).get(PDFName.of('K')) as PDFArray;
  return k.asArray().map((x) => (x as PDFRef).objectNumber);
}

function applyAll(doc: PDFDocument): void {
  // Same as the apply loop: re-detect fresh before each fix.
  for (let guard = 0; guard < 10; guard++) {
    const next = findFloatInterruptions(doc).find((r) => r.anchor);
    if (!next) return;
    const issue = { id: 'i', source: 's', severity: 'serious', code: 'READING-ORDER-FLOAT-INTERRUPTION', message: '', element: `float-interruption_r${next.misplacedRef.objectNumber}` } as AuditIssue;
    expect(pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, issue).success).toBe(true);
  }
}

describe('reading-order float carved out of one paragraph (after-interrupted-host)', () => {
  /**
   * Page 1: paraA (0), host starts (1). Page 2: float caption+body (2, 3),
   * host continues (4), next paragraph (5). The float block sits after the
   * whole flow -- T1's SWOT table shape.
   */
  async function build(floatCount: 1 | 2) {
    const { doc, p1, p2 } = await twoPages(
      [{ mcid: 0, y: 700 }, { mcid: 1, y: 300 }],
      floatCount === 1
        ? [{ mcid: 2, y: 700 }, { mcid: 3, y: 650 }, { mcid: 4, y: 500 }, { mcid: 5, y: 300 }]
        : [{ mcid: 2, y: 700 }, { mcid: 3, y: 650 }, { mcid: 4, y: 500 }, { mcid: 5, y: 300 }, { mcid: 6, y: 200 }],
    );
    const paraA = el(doc, 'P', [[p1, 0]]);
    const host = el(doc, 'TX', floatCount === 1 ? [[p1, 1], [p2, 4]] : [[p1, 1], [p2, 5]]);
    const next = el(doc, 'TX', [[p2, floatCount === 1 ? 5 : 6]]);
    const story = wrap(doc, 'Story', [paraA, host, next]);
    setParents(doc, story);
    const floats =
      floatCount === 1
        ? [wrap(doc, 'Sect', [el(doc, 'TT', [[p2, 2]]), el(doc, 'Table', [[p2, 3]])])]
        : // Listed in REVERSE content order at the end of the book: table (3, 4) then figure (2).
          [wrap(doc, 'Sect', [el(doc, 'Table', [[p2, 3], [p2, 4]])]), wrap(doc, 'Sect', [el(doc, 'Figure', [[p2, 2]])])];
    finish(doc, [story, ...floats]);
    return { doc, story, host, next, floats };
  }

  it('anchors the float immediately after the paragraph it was carved out of', async () => {
    const { doc, story, host, floats } = await build(1);
    const [r] = findFloatInterruptions(doc);
    expect(r.misplacedRef.objectNumber).toBe(floats[0].objectNumber);
    expect(r.anchor).not.toBeNull();
    expect(r.anchor!.mode).toBe('after-interrupted-host');
    expect(r.anchor!.afterRef.objectNumber).toBe(host.objectNumber);
    expect(r.anchor!.spliceParent.objectNumber).toBe(story.objectNumber);
  });

  it('after the fix the float is not re-flagged (no loop across rounds)', async () => {
    const { doc, story, host, next, floats } = await build(1);
    applyAll(doc);
    expect(kidsOf(doc, story).slice(1)).toEqual([host.objectNumber, floats[0].objectNumber, next.objectNumber]);
    expect(findFloatInterruptions(doc)).toEqual([]);
  });

  it('several floats from one paragraph end up in content order, not detection order', async () => {
    const { doc, story, host, next, floats } = await build(2);
    applyAll(doc);
    const [tableSect, figureSect] = floats;
    expect(kidsOf(doc, story).slice(1)).toEqual([host.objectNumber, figureSect.objectNumber, tableSect.objectNumber, next.objectNumber]);
    expect(findFloatInterruptions(doc)).toEqual([]);
  });

  it('declines when the sibling after the paragraph starts before the float ends (overlap)', async () => {
    const { doc, p1, p2 } = await twoPages(
      [{ mcid: 0, y: 700 }, { mcid: 1, y: 300 }],
      [{ mcid: 2, y: 700 }, { mcid: 3, y: 650 }, { mcid: 4, y: 600 }, { mcid: 5, y: 500 }, { mcid: 6, y: 300 }, { mcid: 7, y: 200 }],
    );
    const host = el(doc, 'TX', [[p1, 1], [p2, 6]]);
    const next = el(doc, 'TX', [[p2, 4], [p2, 7]]); // starts inside the float's span
    const story = wrap(doc, 'Story', [el(doc, 'P', [[p1, 0]]), host, next]);
    setParents(doc, story);
    const float = wrap(doc, 'Sect', [el(doc, 'Table', [[p2, 2], [p2, 5]])]);
    finish(doc, [story, float]);
    const [r] = findFloatInterruptions(doc);
    expect(r.misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(r.anchor).toBeNull();
  });
});

describe('settled-after-host exemption does not hide a nested position (review finding on #924)', () => {
  it('a float right after a mixed-content host still gets the between-children anchor inside it', async () => {
    // Story owns MCIDs 0 and 9 itself and has paragraph children 2 and 4 on
    // page 1, plus a page-2 child (10). The float (3) belongs between the two
    // paragraphs, inside the Story -- not "settled" after it.
    const { doc, p1, p2 } = await twoPages(
      [{ mcid: 0, y: 750 }, { mcid: 2, y: 650 }, { mcid: 3, y: 600 }, { mcid: 4, y: 550 }, { mcid: 9, y: 300 }],
      [{ mcid: 10, y: 700 }],
    );
    const para2 = el(doc, 'P', [[p1, 2]]);
    const para4 = el(doc, 'P', [[p1, 4]]);
    const page2 = el(doc, 'P', [[p2, 10]]);
    const ownMcrs = [[p1, 0], [p1, 9]].map(([pg, m]) => doc.context.obj({ Type: PDFName.of('MCR'), Pg: pg as PDFRef, MCID: PDFNumber.of(m as number) }));
    const story = doc.context.register(doc.context.obj({ S: PDFName.of('Story'), K: doc.context.obj([ownMcrs[0], para2, para4, ownMcrs[1], page2]) }));
    setParents(doc, story);
    const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p1, 3]])]);
    finish(doc, [story, float]);

    const [r] = findFloatInterruptions(doc);
    expect(r?.misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(r.anchor).not.toBeNull();
    expect(r.anchor!.mode).toBeUndefined();
    expect(r.anchor!.afterRef.objectNumber).toBe(para2.objectNumber);
  });
});

describe('ordering by (page, MCID), not pooled MCIDs', () => {
  it('finds the between-two anchor when a page-spanning sibling restarts MCIDs on the next page', async () => {
    // Producer numbers MCIDs per page: host is MCID 9 on page 1 and MCID 2 on
    // page 2, so its POOLED max (9) exceeds the float's page-2 MCIDs (4, 5)
    // even though the host ends before the float on page 2.
    const { doc, p1, p2 } = await twoPages(
      [{ mcid: 8, y: 700 }, { mcid: 9, y: 300 }],
      [{ mcid: 2, y: 700 }, { mcid: 4, y: 500 }, { mcid: 5, y: 480 }, { mcid: 6, y: 300 }],
    );
    const host = el(doc, 'TX', [[p1, 9], [p2, 2]]);
    const next = el(doc, 'TX', [[p2, 6]]);
    const story = wrap(doc, 'Story', [el(doc, 'P', [[p1, 8]]), host, next]);
    setParents(doc, story);
    const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p2, 4], [p2, 5]])]);
    finish(doc, [story, float]);

    const [r] = findFloatInterruptions(doc);
    expect(r.anchor).not.toBeNull();
    expect(r.anchor!.mode).toBeUndefined(); // an ordinary between-two split
    expect(r.anchor!.afterRef.objectNumber).toBe(host.objectNumber);
  });
});

describe('running-head (page furniture) guard', () => {
  /**
   * Page 2: the float block's first MCID (0) is the running head; the host
   * paragraph continues (1) before the float's real content (2, 3).
   */
  async function build(runningHeadY: number) {
    const { doc, p1, p2 } = await twoPages(
      [{ mcid: 0, y: 700 }, { mcid: 1, y: 300 }],
      [{ mcid: 0, y: runningHeadY }, { mcid: 1, y: 700 }, { mcid: 2, y: 500 }, { mcid: 3, y: 480 }, { mcid: 4, y: 300 }],
    );
    const host = el(doc, 'TX', [[p1, 1], [p2, 1]]);
    const next = el(doc, 'TX', [[p2, 4]]);
    const story = wrap(doc, 'Story', [el(doc, 'P', [[p1, 0]]), host, next]);
    setParents(doc, story);
    const float = wrap(doc, 'Sect', [el(doc, 'Span', [[p2, 0]]), el(doc, 'Table', [[p2, 2], [p2, 3]])]);
    finish(doc, [story, float]);
    return { doc, host, float };
  }

  it('ignores a leading running head in the header band when placing the float', async () => {
    const { doc, host, float } = await build(785);
    const [r] = findFloatInterruptions(doc);
    expect(r.misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(r.anchor).not.toBeNull();
    expect(r.anchor!.afterRef.objectNumber).toBe(host.objectNumber);
  });

  it('control: the same leading content in the body area is not furniture, so it is still declined', async () => {
    const { doc, float } = await build(600);
    const [r] = findFloatInterruptions(doc);
    expect(r.misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(r.anchor).toBeNull();
  });
});
