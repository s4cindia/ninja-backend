/**
 * A float (figure + caption, box, table) goes at a paragraph boundary on its
 * own page, never mid-sentence.
 *
 * The shape: a float carved out of a paragraph that starts on the float's
 * page and runs on past the page break. Placing the float after that whole
 * paragraph (afterInterruptedHost) keeps it intact in one long linear read,
 * but anything that reads a page's tags in tree order (read-aloud, reflow, a
 * tags/order panel) reaches the float right after the page's last line, which
 * ends mid-sentence. The float goes instead:
 *   1. right after the paragraph that cites it ("Figure 1.1"), when that
 *      paragraph ends on the float's page;
 *   2. otherwise right before the interrupted paragraph, when it starts on
 *      the float's page (the last paragraph boundary on that page);
 *   3. otherwise the after-host placement is kept, and once there the float
 *      is reported for review (anchor null, the manual code).
 * Likewise a lead-in ending in ":" and its list are one sentence: a float
 * caught inside such a list goes after the whole list, not between the two,
 * or before the lead-in when the list runs on past the float's page.
 * Synthetic fixtures only.
 */
import { describe, it, expect } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from 'pdf-lib';
import { findFloatInterruptions } from '../../../../src/services/pdf/reading-order-float';
import { pdfReadingOrderFloatValidator } from '../../../../src/services/pdf/validators/pdf-reading-order-float.validator';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

type Item = { mcid: number; y: number; text: string };

async function pages(...content: Item[][]): Promise<{ doc: PDFDocument; refs: PDFRef[] }> {
  const doc = await PDFDocument.create();
  const refs = content.map(() => doc.addPage([400, 800]).ref);
  const stream = (items: Item[]) =>
    items.map((i) => `/P <</MCID ${i.mcid}>> BDC\nBT\n1 0 0 1 60 ${i.y} Tm\n(${i.text})Tj\nET\nEMC\n`).join('');
  content.forEach((items, i) => writePageContent(doc, i + 1, stream(items)));
  return { doc, refs };
}

/** An element whose own /K holds MCRs, each with its own /Pg. */
function el(doc: PDFDocument, tag: string, mcrs: Array<[PDFRef, number]>): PDFRef {
  const k = mcrs.map(([pg, mcid]) => doc.context.obj({ Type: PDFName.of('MCR'), Pg: pg, MCID: PDFNumber.of(mcid) }));
  return doc.context.register(doc.context.obj({ S: PDFName.of(tag), K: doc.context.obj(k) }));
}

function wrap(doc: PDFDocument, tag: string, kids: PDFRef[]): PDFRef {
  const ref = doc.context.register(doc.context.obj({ S: PDFName.of(tag), K: doc.context.obj(kids) }));
  for (const c of kids) (doc.context.lookup(c) as PDFDict).set(PDFName.of('P'), ref);
  return ref;
}

function finish(doc: PDFDocument, top: PDFRef[]): void {
  const docRef = wrap(doc, 'Document', top);
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: docRef })));
}

function kidsOf(doc: PDFDocument, ref: PDFRef): number[] {
  const k = (doc.context.lookup(ref) as PDFDict).get(PDFName.of('K')) as PDFArray;
  return k.asArray().map((x) => (x as PDFRef).objectNumber);
}

function applyAll(doc: PDFDocument): void {
  for (let guard = 0; guard < 10; guard++) {
    const next = findFloatInterruptions(doc).find((r) => r.anchor);
    if (!next) return;
    const issue = { id: 'i', source: 's', severity: 'serious', code: 'READING-ORDER-FLOAT-INTERRUPTION', message: '', element: `float-interruption_r${next.misplacedRef.objectNumber}` } as AuditIssue;
    expect(pdfStructureWriterService.fixReadingOrderFloatInterruption(doc, issue).success).toBe(true);
  }
}

/**
 * Page 1, top to bottom: the float (drawn last, MCIDs 3-4, but placed at the
 * top of the page), paragraph A, paragraph B, and the first line of the host
 * paragraph, which ends mid-sentence. Page 2: the rest of the host, then the
 * next paragraph. The float's block sits at the end of the document.
 */
async function build(opts: { citeA?: string; caption?: string; bEnds?: string; hostStarts?: string } = {}) {
  const { doc, refs: [p1, p2] } = await pages(
    [
      { mcid: 0, y: 500, text: `Paragraph A, as ${opts.citeA ?? 'the chart'} shows.` },
      { mcid: 1, y: 300, text: opts.bEnds ?? 'Paragraph B ends here.' },
      { mcid: 2, y: 80, text: opts.hostStarts ?? 'The host paragraph starts and' },
      { mcid: 3, y: 700, text: 'chart body' },
      { mcid: 4, y: 560, text: opts.caption ?? 'Figure 1.1 A caption' },
    ],
    [
      { mcid: 5, y: 700, text: 'runs on past the page break.' },
      { mcid: 6, y: 500, text: 'The next paragraph.' },
    ],
  );
  const paraA = el(doc, 'P', [[p1, 0]]);
  const paraB = el(doc, 'P', [[p1, 1]]);
  const host = el(doc, 'P', [[p1, 2], [p2, 5]]);
  const next = el(doc, 'P', [[p2, 6]]);
  const story = wrap(doc, 'Sect', [paraA, paraB, host, next]);
  const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p1, 3]]), el(doc, 'Caption', [[p1, 4]])]);
  finish(doc, [story, float]);
  return { doc, story, paraA, paraB, host, next, float };
}

describe('reading-order float lands at a paragraph boundary on its own page', () => {
  it('goes right after the paragraph that cites it, not after the paragraph that runs past the page break', async () => {
    const { doc, story, paraA, float } = await build({ citeA: 'Figure 1.1' });
    const [r] = findFloatInterruptions(doc);
    expect(r.misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(r.anchor?.afterRef.objectNumber).toBe(paraA.objectNumber);
    expect(r.anchor?.spliceParent.objectNumber).toBe(story.objectNumber);
  });

  it('accepts "Fig." for "Figure" and is settled after one round', async () => {
    const { doc, story, paraA, paraB, host, next, float } = await build({ citeA: 'Fig. 1.1' });
    applyAll(doc);
    expect(kidsOf(doc, story)).toEqual([paraA, float, paraB, host, next].map((r) => r.objectNumber));
    expect(findFloatInterruptions(doc)).toEqual([]);
  });

  it('with no citing paragraph, goes right before the interrupted paragraph (last boundary on the page)', async () => {
    const { doc, story, paraA, paraB, host, next, float } = await build();
    const [r] = findFloatInterruptions(doc);
    expect(r.anchor?.afterRef.objectNumber).toBe(paraB.objectNumber);
    applyAll(doc);
    expect(kidsOf(doc, story)).toEqual([paraA, paraB, float, host, next].map((r) => r.objectNumber));
    expect(findFloatInterruptions(doc)).toEqual([]);
  });

  it('a citation split across inline fragments is not a boundary: falls through to before the interrupted paragraph', async () => {
    const { doc, refs: [p1, p2] } = await pages(
      [
        { mcid: 0, y: 600, text: 'As Figure 1.1 shows' },
        { mcid: 1, y: 600, text: 'the trend goes on.' },
        { mcid: 2, y: 300, text: 'Paragraph B ends here.' },
        { mcid: 3, y: 80, text: 'The host paragraph starts and' },
        { mcid: 4, y: 700, text: 'chart body' },
        { mcid: 5, y: 650, text: 'Figure 1.1 A caption' },
      ],
      [
        { mcid: 6, y: 700, text: 'runs on past the page break.' },
        { mcid: 7, y: 500, text: 'The next paragraph.' },
      ],
    );
    const span1 = el(doc, 'Span', [[p1, 0]]);
    const span2 = el(doc, 'Span', [[p1, 1]]);
    const paraB = el(doc, 'P', [[p1, 2]]);
    const host = el(doc, 'P', [[p1, 3], [p2, 6]]);
    const story = wrap(doc, 'Sect', [span1, span2, paraB, host, el(doc, 'P', [[p2, 7]])]);
    const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p1, 4]]), el(doc, 'Caption', [[p1, 5]])]);
    finish(doc, [story, float]);
    const [r] = findFloatInterruptions(doc);
    expect(r.misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(r.anchor?.mode).toBe('before-interrupted-host');
    expect(r.anchor?.afterRef.objectNumber).toBe(paraB.objectNumber);
  });

  it('reads escaped characters in the text as what they encode (octal space in a citation)', async () => {
    // "Figure\0401.1" is "Figure 1.1" with the space written as an octal escape.
    const { doc, paraA } = await build({ citeA: 'Figure\\0401.1' });
    const [r] = findFloatInterruptions(doc);
    expect(r.anchor?.mode).toBe('after-citing-paragraph');
    expect(r.anchor?.afterRef.objectNumber).toBe(paraA.objectNumber);
  });

  it('a citing lead-in ending in ":" stays with its list: falls through to before the interrupted paragraph', async () => {
    const { doc, refs: [p1, p2] } = await pages(
      [
        { mcid: 0, y: 700, text: 'See Figure 1.1 for these cases:' },
        { mcid: 1, y: 600, text: 'First case.' },
        { mcid: 2, y: 80, text: 'The host paragraph starts and' },
        { mcid: 3, y: 500, text: 'chart body' },
        { mcid: 4, y: 450, text: 'Figure 1.1 A caption' },
      ],
      [
        { mcid: 5, y: 700, text: 'runs on past the page break.' },
        { mcid: 6, y: 500, text: 'The next paragraph.' },
      ],
    );
    const lead = el(doc, 'P', [[p1, 0]]);
    const list = wrap(doc, 'L', [wrap(doc, 'LI', [wrap(doc, 'LBody', [el(doc, 'P', [[p1, 1]])])])]);
    const host = el(doc, 'P', [[p1, 2], [p2, 5]]);
    const story = wrap(doc, 'Sect', [lead, list, host, el(doc, 'P', [[p2, 6]])]);
    const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p1, 3]]), el(doc, 'Caption', [[p1, 4]])]);
    finish(doc, [story, float]);
    const [r] = findFloatInterruptions(doc);
    expect(r.misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(r.anchor?.mode).toBe('before-interrupted-host');
    expect(r.anchor?.afterRef.objectNumber).toBe(list.objectNumber);
  });

  it('a lead-in ending in ":" before the interrupted paragraph is not a boundary: after-host kept, then flagged', async () => {
    // The interrupted paragraph starts with a capital, so the gap is not
    // mid-sentence, but it is what the lead-in introduces.
    const { doc, refs: [p1, p2] } = await pages(
      [
        { mcid: 0, y: 700, text: 'There are two cases:' },
        { mcid: 1, y: 80, text: 'First, the host paragraph starts and' },
        { mcid: 2, y: 500, text: 'chart body' },
        { mcid: 3, y: 450, text: 'A caption' },
      ],
      [
        { mcid: 4, y: 700, text: 'runs on past the page break.' },
        { mcid: 5, y: 500, text: 'The next paragraph.' },
      ],
    );
    const lead = el(doc, 'P', [[p1, 0]]);
    const host = el(doc, 'P', [[p1, 1], [p2, 4]]);
    const story = wrap(doc, 'Sect', [lead, host, el(doc, 'P', [[p2, 5]])]);
    const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p1, 2]]), el(doc, 'Caption', [[p1, 3]])]);
    finish(doc, [story, float]);
    const [r] = findFloatInterruptions(doc);
    expect(r.misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(r.anchor?.mode).toBe('after-interrupted-host');
    expect(r.anchor?.afterRef.objectNumber).toBe(host.objectNumber);
    applyAll(doc);
    const flagged = findFloatInterruptions(doc);
    expect(flagged).toHaveLength(1);
    expect(flagged[0].anchor).toBeNull();
    expect(flagged[0].reviewReason).toBe('no-paragraph-boundary-on-page');
  });

  it('a different number is not a citation ("Figure 11" does not cite "Figure 1.1")', async () => {
    const { doc, paraB } = await build({ citeA: 'Figure 11' });
    const [r] = findFloatInterruptions(doc);
    expect(r.anchor?.afterRef.objectNumber).toBe(paraB.objectNumber);
  });

  it('a boundary that is itself mid-sentence is not used: after-host is kept, then flagged for review', async () => {
    const { doc, story, paraA, paraB, host, next, float } = await build({ bEnds: 'Paragraph B breaks off and', hostStarts: 'carries on into the host' });
    const [r] = findFloatInterruptions(doc);
    expect(r.misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(r.anchor?.mode).toBe('after-interrupted-host');
    expect(r.anchor?.afterRef.objectNumber).toBe(host.objectNumber);
    applyAll(doc);
    expect(kidsOf(doc, story)).toEqual([paraA, paraB, host, float, next].map((x) => x.objectNumber));
    const flagged = findFloatInterruptions(doc);
    expect(flagged).toHaveLength(1);
    expect(flagged[0].misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(flagged[0].anchor).toBeNull();
    expect(flagged[0].reviewReason).toBe('no-paragraph-boundary-on-page');
  });

  it('no boundary on the page (one paragraph covers it): after-host is kept, then flagged for review', async () => {
    const { doc, refs: [p1, p2, p3] } = await pages(
      [{ mcid: 0, y: 500, text: 'The host paragraph starts and' }],
      [
        { mcid: 1, y: 700, text: 'goes on' },
        { mcid: 2, y: 500, text: 'chart body' },
        { mcid: 3, y: 450, text: 'Figure 2.1 A caption' },
        { mcid: 4, y: 100, text: 'and on' },
      ],
      [{ mcid: 5, y: 700, text: 'to its end.' }, { mcid: 6, y: 500, text: 'The next paragraph.' }],
    );
    const host = el(doc, 'P', [[p1, 0], [p2, 1], [p2, 4], [p3, 5]]);
    const next = el(doc, 'P', [[p3, 6]]);
    const story = wrap(doc, 'Sect', [host, next]);
    const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p2, 2]]), el(doc, 'Caption', [[p2, 3]])]);
    finish(doc, [story, float]);
    const [r] = findFloatInterruptions(doc);
    expect(r.misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(r.anchor?.mode).toBe('after-interrupted-host');
    applyAll(doc);
    expect(kidsOf(doc, story)).toEqual([host, float, next].map((x) => x.objectNumber));
    const flagged = findFloatInterruptions(doc);
    expect(flagged).toHaveLength(1);
    expect(flagged[0].misplacedRef.objectNumber).toBe(float.objectNumber);
    expect(flagged[0].anchor).toBeNull();
    expect(flagged[0].reviewReason).toBe('no-paragraph-boundary-on-page');
  });

  describe('a float caught inside a list', () => {
    /** The F-34 list shape: nothing legal inside the list, a lead-in before it. */
    async function buildList(leadIn: string) {
      const { doc, refs: [p1, p2] } = await pages(
        [{ mcid: 0, y: 700, text: leadIn }, { mcid: 1, y: 100, text: 'The unbreak-' }],
        [
          { mcid: 2, y: 700, text: 'chart body' },
          { mcid: 3, y: 650, text: 'Figure 5.1 A caption' },
          { mcid: 4, y: 500, text: 'able item ends here.' },
          { mcid: 5, y: 450, text: 'Second item.' },
          { mcid: 6, y: 300, text: 'The paragraph after the list.' },
        ],
      );
      const lbody = wrap(doc, 'LBody', [el(doc, 'Span', [[p1, 1]]), el(doc, 'Span', [[p2, 4]])]);
      const list = wrap(doc, 'L', [wrap(doc, 'LI', [lbody]), wrap(doc, 'LI', [wrap(doc, 'LBody', [el(doc, 'P', [[p2, 5]])])])]);
      const lead = el(doc, 'P', [[p1, 0]]);
      const next = el(doc, 'P', [[p2, 6]]);
      const story = wrap(doc, 'Sect', [lead, list, next]);
      const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p2, 2]]), el(doc, 'Caption', [[p2, 3]])]);
      finish(doc, [story, float]);
      return { doc, story, lead, list, next, float };
    }

    it('a lead-in ending in ":" and its list are one sentence: the float goes after the list, and stays settled', async () => {
      const { doc, story, lead, list, next, float } = await buildList('Do the following:');
      const [r] = findFloatInterruptions(doc);
      expect(r.anchor?.mode).toBe('after-list');
      expect(r.anchor?.afterRef.objectNumber).toBe(list.objectNumber);
      applyAll(doc);
      expect(kidsOf(doc, story)).toEqual([lead, list, float, next].map((x) => x.objectNumber));
      expect(findFloatInterruptions(doc)).toEqual([]);
    });

    it('when the list runs on past the float\'s page, the float goes before the lead-in, on its own page', async () => {
      const { doc, refs: [p1, p2] } = await pages(
        [
          { mcid: 0, y: 700, text: 'An earlier paragraph.' },
          { mcid: 1, y: 600, text: 'Do the following:' },
          { mcid: 2, y: 100, text: 'The unbreak-' },
          { mcid: 3, y: 500, text: 'chart body' },
          { mcid: 4, y: 450, text: 'Figure 5.1 A caption' },
        ],
        [
          { mcid: 5, y: 700, text: 'able item ends here.' },
          { mcid: 6, y: 650, text: 'Second item.' },
          { mcid: 7, y: 500, text: 'The paragraph after the list.' },
        ],
      );
      const lbody = wrap(doc, 'LBody', [el(doc, 'Span', [[p1, 2]]), el(doc, 'Span', [[p2, 5]])]);
      const list = wrap(doc, 'L', [wrap(doc, 'LI', [lbody]), wrap(doc, 'LI', [wrap(doc, 'LBody', [el(doc, 'P', [[p2, 6]])])])]);
      const earlier = el(doc, 'P', [[p1, 0]]);
      const lead = el(doc, 'P', [[p1, 1]]);
      const next = el(doc, 'P', [[p2, 7]]);
      const story = wrap(doc, 'Sect', [earlier, lead, list, next]);
      const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p1, 3]]), el(doc, 'Caption', [[p1, 4]])]);
      finish(doc, [story, float]);
      const [r] = findFloatInterruptions(doc);
      expect(r.anchor?.mode).toBe('before-lead-in');
      expect(r.anchor?.afterRef.objectNumber).toBe(earlier.objectNumber);
      applyAll(doc);
      expect(kidsOf(doc, story)).toEqual([earlier, float, lead, list, next].map((x) => x.objectNumber));
      expect(findFloatInterruptions(doc)).toEqual([]);
    });

    it('when the list runs past the page and the lead-in starts on an earlier page: before-list is kept, then flagged with its reason', async () => {
      const { doc, refs: [p1, p2, p3] } = await pages(
        [
          { mcid: 0, y: 700, text: 'An earlier paragraph.' },
          { mcid: 1, y: 600, text: 'Do the following:' },
          { mcid: 2, y: 100, text: 'The unbreak-' },
        ],
        [
          { mcid: 3, y: 700, text: 'chart body' },
          { mcid: 4, y: 650, text: 'Figure 5.1 A caption' },
          { mcid: 5, y: 500, text: 'able item goes on and' },
        ],
        [
          { mcid: 6, y: 700, text: 'ends here.' },
          { mcid: 7, y: 600, text: 'The paragraph after the list.' },
        ],
      );
      const lbody = wrap(doc, 'LBody', [el(doc, 'Span', [[p1, 2]]), el(doc, 'Span', [[p2, 5], [p3, 6]])]);
      const list = wrap(doc, 'L', [wrap(doc, 'LI', [lbody])]);
      const earlier = el(doc, 'P', [[p1, 0]]);
      const lead = el(doc, 'P', [[p1, 1]]);
      const next = el(doc, 'P', [[p3, 7]]);
      const story = wrap(doc, 'Sect', [earlier, lead, list, next]);
      const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p2, 3]]), el(doc, 'Caption', [[p2, 4]])]);
      finish(doc, [story, float]);
      const [r] = findFloatInterruptions(doc);
      expect(r.anchor?.mode).toBe('before-list');
      expect(r.anchor?.afterRef.objectNumber).toBe(lead.objectNumber);
      applyAll(doc);
      expect(kidsOf(doc, story)).toEqual([earlier, lead, float, list, next].map((x) => x.objectNumber));
      const flagged = findFloatInterruptions(doc);
      expect(flagged).toHaveLength(1);
      expect(flagged[0].misplacedRef.objectNumber).toBe(float.objectNumber);
      expect(flagged[0].anchor).toBeNull();
      expect(flagged[0].reviewReason).toBe('list-runs-past-page');
      const { issues } = await pdfReadingOrderFloatValidator.validate({ pdfLibDoc: doc } as unknown as ParsedPDF);
      expect(issues).toHaveLength(1);
      expect(issues[0].code).toBe('READING-ORDER-FLOAT-INTERRUPTION-MANUAL');
      expect(issues[0].suggestion).toContain('its list, which runs on to the next page');
    });

    it('an escaped colon ("\\072") still marks a lead-in: the float goes after the list', async () => {
      const { doc, list } = await buildList('Do the following\\072');
      const [r] = findFloatInterruptions(doc);
      expect(r.anchor?.mode).toBe('after-list');
      expect(r.anchor?.afterRef.objectNumber).toBe(list.objectNumber);
    });

    it('two floats left between the lead-in and a list running past the page are both flagged', async () => {
      const { doc, refs: [p1, p2, p3] } = await pages(
        [
          { mcid: 0, y: 700, text: 'An earlier paragraph.' },
          { mcid: 1, y: 600, text: 'Do the following:' },
          { mcid: 2, y: 100, text: 'The unbreak-' },
        ],
        [
          { mcid: 3, y: 700, text: 'chart body' },
          { mcid: 4, y: 600, text: 'table body' },
          { mcid: 5, y: 500, text: 'able item goes on and' },
        ],
        [
          { mcid: 6, y: 700, text: 'ends here.' },
          { mcid: 7, y: 600, text: 'The paragraph after the list.' },
        ],
      );
      const lbody = wrap(doc, 'LBody', [el(doc, 'Span', [[p1, 2]]), el(doc, 'Span', [[p2, 5], [p3, 6]])]);
      const list = wrap(doc, 'L', [wrap(doc, 'LI', [lbody])]);
      const earlier = el(doc, 'P', [[p1, 0]]);
      const lead = el(doc, 'P', [[p1, 1]]);
      const story = wrap(doc, 'Sect', [earlier, lead, list, el(doc, 'P', [[p3, 7]])]);
      const f1 = wrap(doc, 'Sect', [el(doc, 'Figure', [[p2, 3]])]);
      const f2 = wrap(doc, 'Sect', [el(doc, 'Table', [[p2, 4]])]);
      finish(doc, [story, f1, f2]);
      applyAll(doc);
      expect(kidsOf(doc, story).slice(0, 5)).toEqual([earlier, lead, f1, f2, list].map((x) => x.objectNumber));
      const flagged = findFloatInterruptions(doc);
      expect(flagged.map((f) => f.misplacedRef.objectNumber).sort()).toEqual([f1, f2].map((x) => x.objectNumber).sort());
      expect(flagged.every((f) => f.anchor === null && f.reviewReason === 'list-runs-past-page')).toBe(true);
    });

    it('when the list runs past the page and the gap before the lead-in is not a boundary (":" before it): before-list kept, then flagged with the list reason', async () => {
      // Same layout as the before-lead-in case, but the paragraph before the
      // lead-in ends in ":", so the gap before the lead-in is not a boundary.
      const { doc, refs: [p1, p2] } = await pages(
        [
          { mcid: 0, y: 700, text: 'Consider two steps:' },
          { mcid: 1, y: 600, text: 'Do the following:' },
          { mcid: 2, y: 100, text: 'The unbreak-' },
          { mcid: 3, y: 500, text: 'chart body' },
          { mcid: 4, y: 450, text: 'Figure 5.1 A caption' },
        ],
        [
          { mcid: 5, y: 700, text: 'able item ends here.' },
          { mcid: 6, y: 650, text: 'Second item.' },
          { mcid: 7, y: 500, text: 'The paragraph after the list.' },
        ],
      );
      const lbody = wrap(doc, 'LBody', [el(doc, 'Span', [[p1, 2]]), el(doc, 'Span', [[p2, 5]])]);
      const list = wrap(doc, 'L', [wrap(doc, 'LI', [lbody]), wrap(doc, 'LI', [wrap(doc, 'LBody', [el(doc, 'P', [[p2, 6]])])])]);
      const earlier = el(doc, 'P', [[p1, 0]]);
      const lead = el(doc, 'P', [[p1, 1]]);
      const next = el(doc, 'P', [[p2, 7]]);
      const story = wrap(doc, 'Sect', [earlier, lead, list, next]);
      const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p1, 3]]), el(doc, 'Caption', [[p1, 4]])]);
      finish(doc, [story, float]);
      const [r] = findFloatInterruptions(doc);
      expect(r.anchor?.mode).toBe('before-list');
      expect(r.anchor?.afterRef.objectNumber).toBe(lead.objectNumber);
      applyAll(doc);
      expect(kidsOf(doc, story)).toEqual([earlier, lead, float, list, next].map((x) => x.objectNumber));
      const flagged = findFloatInterruptions(doc);
      expect(flagged).toHaveLength(1);
      expect(flagged[0].misplacedRef.objectNumber).toBe(float.objectNumber);
      expect(flagged[0].anchor).toBeNull();
      expect(flagged[0].reviewReason).toBe('list-runs-past-page');
    });

    it('unchanged: any other lead-in still takes the float before the list', async () => {
      const { doc, lead } = await buildList('A complete paragraph.');
      const [r] = findFloatInterruptions(doc);
      expect(r.anchor?.mode).toBe('before-list');
      expect(r.anchor?.afterRef.objectNumber).toBe(lead.objectNumber);
    });
  });

  it('unchanged: a paragraph that ends on the float\'s page still takes the float right after it', async () => {
    const { doc, refs: [p1, p2] } = await pages(
      [{ mcid: 0, y: 700, text: 'An earlier paragraph.' }, { mcid: 1, y: 500, text: 'The host paragraph starts and' }],
      [
        { mcid: 2, y: 700, text: 'chart body' },
        { mcid: 3, y: 560, text: 'Figure 3.1 A caption' },
        { mcid: 4, y: 500, text: 'ends here.' },
        { mcid: 5, y: 300, text: 'The next paragraph.' },
      ],
    );
    const host = el(doc, 'P', [[p1, 1], [p2, 4]]);
    const story = wrap(doc, 'Sect', [el(doc, 'P', [[p1, 0]]), host, el(doc, 'P', [[p2, 5]])]);
    const float = wrap(doc, 'Sect', [el(doc, 'Figure', [[p2, 2]]), el(doc, 'Caption', [[p2, 3]])]);
    finish(doc, [story, float]);
    const [r] = findFloatInterruptions(doc);
    expect(r.anchor?.afterRef.objectNumber).toBe(host.objectNumber);
  });
});
