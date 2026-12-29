/**
 * Alt-text context and review fixes, with invented page text throughout:
 * - the nearest caption, not the first one found;
 * - a whole-region crop never covers another Figure's raster;
 * - page context names each figure's item label, and counts list items;
 * - a drafted alt that names another item's label, or none of its own, is
 *   held for review instead of applied;
 * - a held row's review cause; capped review items for the history;
 * - a long description built from a figure's own labels, on every route;
 * - a photo's long-description need ignores the classifier's label count.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFNumber, type PDFRef } from 'pdf-lib';

vi.mock('../../../../src/services/pdf/pdf-content-stream-io', async () => {
  const actual = await vi.importActual<typeof import('../../../../src/services/pdf/pdf-content-stream-io')>(
    '../../../../src/services/pdf/pdf-content-stream-io'
  );
  return { ...actual, decodePageContent: vi.fn(actual.decodePageContent) };
});
vi.mock('../../../../src/services/pdf/structure-tag-inventory.service', async () => {
  const actual = await vi.importActual<typeof import('../../../../src/services/pdf/structure-tag-inventory.service')>(
    '../../../../src/services/pdf/structure-tag-inventory.service'
  );
  return { ...actual, extractStructureTagsForPage: vi.fn(actual.extractStructureTagsForPage), resolveElementRef: vi.fn(actual.resolveElementRef) };
});

import * as aiModule from '../../../../src/services/pdf/ai-analysis.service';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { extractStructureTagsForPage, resolveElementRef } from '../../../../src/services/pdf/structure-tag-inventory.service';
import { wantsLongDescription } from '../../../../src/services/pdf/image-type-classifier';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

// Looked up at call time, so each test reports its own failure on code that lacks one.
const ai = aiModule as any;

afterEach(() => vi.restoreAllMocks());
beforeEach(async () => {
  const io = await vi.importActual<typeof import('../../../../src/services/pdf/pdf-content-stream-io')>('../../../../src/services/pdf/pdf-content-stream-io');
  const tags = await vi.importActual<typeof import('../../../../src/services/pdf/structure-tag-inventory.service')>('../../../../src/services/pdf/structure-tag-inventory.service');
  vi.mocked(decodePageContent).mockImplementation(io.decodePageContent);
  vi.mocked(extractStructureTagsForPage).mockImplementation(tags.extractStructureTagsForPage);
  vi.mocked(resolveElementRef).mockImplementation(tags.resolveElementRef);
});

type TagSpec = { id: string; tag: string; box: [number, number, number, number]; text: string };

/** A real one-page document plus canned tags with boxes (top-down), whose texts come by MCID. */
async function pageWithTags(tags: TagSpec[]) {
  const doc = await PDFDocument.create();
  doc.addPage([600, 800]);
  const refs = new Map<string, PDFRef>();
  const texts = new Map<number, string>();
  tags.forEach((t, i) => {
    refs.set(t.id, doc.context.register(doc.context.obj({ S: PDFName.of(t.tag), K: i })));
    texts.set(i, t.text);
  });
  vi.mocked(extractStructureTagsForPage).mockReturnValue(
    tags.map((t) => ({ elementId: t.id, tag: t.tag, pageNumber: 1, bbox: { x: t.box[0], y: t.box[1], width: t.box[2], height: t.box[3], pageWidth: 600, pageHeight: 800 } }))
  );
  vi.mocked(resolveElementRef).mockImplementation(((_d: unknown, id: string) => refs.get(id)) as never);
  vi.mocked(decodePageContent).mockReturnValue('BT ET');
  vi.spyOn(pdfStructureWriterService, 'collectLeafMcids').mockImplementation(((_d: unknown, dict: PDFDict) => [(dict.get(PDFName.of('K')) as PDFNumber).asNumber()]) as never);
  vi.spyOn(pdfStructureWriterService, 'extractReadableTextInSpan').mockImplementation(((_c: string, mcid: number) => texts.get(mcid) ?? '') as never);
  return doc;
}

/**
 * Two items stacked in one column, each a short label line over its
 * picture, with a list beside the second.
 */
const STACKED: TagSpec[] = [
  { id: 'label-1', tag: 'P', box: [300, 100, 80, 10], text: 'Paper funnel' },
  { id: 'fig-1', tag: 'Figure', box: [300, 120, 160, 100], text: '' },
  { id: 'label-2', tag: 'P', box: [300, 240, 80, 10], text: 'Glass tube' },
  { id: 'fig-2', tag: 'Figure', box: [300, 260, 160, 100], text: '' },
  { id: 'list', tag: 'LI', box: [60, 280, 220, 60], text: 'Fill the tube to the first mark.' },
];
const FIG_2 = { x: 300, y: 260, width: 160, height: 100 };

describe('findNearbyCaptionText: the nearest caption', () => {
  it('takes the caption nearest the figure, not the first in tag order', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const far = doc.context.register(doc.context.obj({ S: PDFName.of('Caption'), Pg: page.ref, K: 8 }));
    const near = doc.context.register(doc.context.obj({ S: PDFName.of('Caption'), Pg: page.ref, K: 7 }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [far, near] })));
    // Figure spans 400..550 top-down; the near caption 10 pt below it, the far one 35 pt below.
    writePageContent(doc, 1,
      '<</MCID 8>>BDC BT 1 0 0 1 110 207 Tm (Far caption) Tj ET EMC ' +
      '<</MCID 7>>BDC BT 1 0 0 1 110 232 Tm (Near caption) Tj ET EMC');

    expect(ai.findNearbyCaptionText(doc, 1, { x: 100, y: 400, width: 200, height: 150 })).toBe('Near caption');
  });
});

describe('the crop guard', () => {
  const issue = { pageNumber: 2 } as AuditIssue;
  const own = { id: 'own', pageNumber: 2, figureGroupKey: 1, position: { x: 100, y: 100, width: 100, height: 100 } } as ImageInfo;
  const images = new Map<string, ImageInfo>([
    ['own', own],
    ['same-figure', { id: 'same-figure', pageNumber: 2, figureGroupKey: 1, position: { x: 210, y: 100, width: 50, height: 50 } } as ImageInfo],
    ['other', { id: 'other', pageNumber: 2, figureGroupKey: 2, position: { x: 300, y: 100, width: 100, height: 100 } } as ImageInfo],
    ['unresolved', { id: 'unresolved', pageNumber: 2, figureGroupKey: null, position: { x: 0, y: 0, width: 50, height: 50 } } as ImageInfo],
    ['other-page', { id: 'other-page', pageNumber: 3, figureGroupKey: 3, position: { x: 100, y: 100, width: 100, height: 100 } } as ImageInfo],
  ]);

  it("lists only other Figures' rasters on the same page", () => {
    expect(ai.otherFigureRasters(issue, own, images)).toEqual([{ x: 300, y: 100, width: 100, height: 100 }]);
  });

  it('a region covering more than a quarter of another raster is refused', () => {
    const rasters = [{ x: 300, y: 100, width: 100, height: 100 }];
    expect(ai.regionCoversOtherRaster({ x: 90, y: 90, width: 260, height: 120 }, rasters)).toBe(true); // half of it
    expect(ai.regionCoversOtherRaster({ x: 90, y: 90, width: 230, height: 120 }, rasters)).toBe(false); // a fifth
  });

  it('figureDraftRegion keeps the box when the region covers another Figure', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([600, 800]);
    const region = { x: 90, y: 90, width: 400, height: 200, pageWidth: 600, pageHeight: 800 };
    vi.spyOn(pdfStructureWriterService, 'figureOwnRegion').mockReturnValue(region);
    // No other element's text or image in the region, so only the other-raster check decides.
    vi.spyOn(pdfStructureWriterService, 'figureOverlap').mockReturnValue({ covers: false, coversImage: false, textRuns: 0, textWhollyInside: false });
    const box = { x: 100, y: 100, width: 100, height: 100, pageWidth: 600, pageHeight: 800 };
    const other = [{ x: 300, y: 100, width: 100, height: 100 }];

    expect(ai.figureDraftRegion(doc, 'img_p1_0_Im0', box, true)).toEqual(region);
    expect(ai.figureDraftRegion(doc, 'img_p1_0_Im0', box, true, other)).toBeNull();
    // With a raster the refusal is flagged; here the raster is an eighth of the region, so a sliver (sent to review, not drafted).
    expect(ai.figureRegionChoice(doc, 'img_p1_0_Im0', box, true, other)).toEqual({ region: null, regionRefused: true, rasterSliver: true });
    const bigBox = { ...box, width: 250, height: 150 };
    expect(ai.figureRegionChoice(doc, 'img_p1_0_Im0', bigBox, true, other)).toEqual({ region: null, regionRefused: true, rasterSliver: false });
    // With no raster the box is kept, as before.
    expect(ai.figureRegionChoice(doc, 'img_p1_0_Im0', box, false, other)).toEqual({ region: null, regionRefused: false, rasterSliver: false });
  });
});

describe('page context: item label and list items', () => {
  it("names the figure's own item label, and takes a list item as the text beside it", async () => {
    const doc = await pageWithTags(STACKED);

    expect(ai.findFigurePageContext(doc, 1, FIG_2)).toEqual({ itemLabel: 'Glass tube', nearbyText: 'Fill the tube to the first mark.' });
  });

  it('has no item label when the nearest text above is a paragraph', async () => {
    const doc = await pageWithTags([
      { id: 'p', tag: 'P', box: [300, 240, 160, 10], text: 'A long paragraph line that runs on well past what a short item label would ever hold here.' },
    ]);

    expect(ai.findFigurePageContext(doc, 1, FIG_2).itemLabel).toBeUndefined();
  });

  it('leaves the item label out when it is the heading', async () => {
    const doc = await pageWithTags([{ id: 'h', tag: 'H3', box: [300, 240, 80, 10], text: 'Glass tube' }]);

    expect(ai.findFigurePageContext(doc, 1, FIG_2)).toEqual({ heading: 'Glass tube' });
  });

  it('puts the item label in the prompt block', () => {
    const block = ai.pageContextBlock({ itemLabel: 'Glass tube' });
    expect(block).toContain('Item label: Glass tube');
    expect(block).toContain('<<<END_CONTEXT>>>');
  });
});

describe('the item-label check', () => {
  it('compares distinguishing words only', () => {
    expect([...ai.labelWords('Step 3: The glass tubes')]).toEqual(['glass', 'tube']);
  });

  it('flags an alt naming only another item, or none of its own, and passes one naming its own', () => {
    const siblings = ['Paper funnel', 'Glass tube'];
    expect(ai.itemLabelDisagreement('A paper funnel on a stand.', 'Glass tube', siblings)).toBe('SIBLING_LABEL');
    expect(ai.itemLabelDisagreement('A wooden box.', 'Glass tube', siblings)).toBe('LABEL_MISMATCH');
    expect(ai.itemLabelDisagreement('A glass tube with marks.', 'Glass tube', siblings)).toBeNull();
    expect(ai.itemLabelDisagreement('Anything.', 'Step 3', siblings)).toBeNull();
    expect(ai.itemLabelDisagreement('Anything.', undefined, siblings)).toBeNull();
  });

  it('holds a drafted alt that names another item, unapplied, with its draft kept', async () => {
    const doc = await pageWithTags(STACKED);
    const drafted = { suggestionType: 'alt-text', value: 'A paper funnel on a stand.', applyMode: 'apply-to-pdf', confidence: 0.9, rationale: 'r', model: 'm' };

    const held = ai.holdForItemLabel(drafted, doc, { pageNumber: 1, boundingBox: { ...FIG_2, pageWidth: 600, pageHeight: 800 } });

    expect(held).toMatchObject({ value: 'A paper funnel on a stand.', applyMode: 'guidance-only', requiresManualReview: true, reviewCause: 'SIBLING_LABEL' });
    expect(held.guidance).toBe(ai.SIBLING_LABEL_GUIDANCE);
  });

  it('leaves an agreeing alt, and anything but a drafted alt, alone', async () => {
    const doc = await pageWithTags(STACKED);
    const issue = { pageNumber: 1, boundingBox: { ...FIG_2, pageWidth: 600, pageHeight: 800 } };
    const good = { suggestionType: 'alt-text', value: 'A glass tube with marks.', applyMode: 'apply-to-pdf' };
    const decorative = { suggestionType: 'alt-text-decorative', value: 'A paper funnel.', applyMode: 'apply-to-pdf' };

    expect(ai.holdForItemLabel(good, doc, issue)).toBe(good);
    expect(ai.holdForItemLabel(decorative, doc, issue)).toBe(decorative);
  });
});

describe('altReviewCauseFor', () => {
  it("uses the step's own cause, else the guidance, else OTHER", () => {
    expect(ai.altReviewCauseFor({ suggestionType: 'alt-text', requiresManualReview: true, reviewCause: 'LABEL_MISMATCH', guidance: ai.PARTIAL_REGION_GUIDANCE })).toBe('LABEL_MISMATCH');
    expect(ai.altReviewCauseFor({ suggestionType: 'alt-text', requiresManualReview: true, guidance: `Note. ${ai.PARTIAL_REGION_GUIDANCE}` })).toBe('PARTIAL_REGION');
    expect(ai.altReviewCauseFor({ suggestionType: 'alt-text', requiresManualReview: true, guidance: ai.NO_LONG_DESCRIPTION_GUIDANCE })).toBe('LONG_DESCRIPTION_MISSING');
    expect(ai.altReviewCauseFor({ suggestionType: 'alt-text', requiresManualReview: true, guidance: 'Something else.' })).toBe('OTHER');
  });

  it('maps a raster-sliver review item to PARTIAL_REGION, for drafting, long descriptions and judging', () => {
    for (const t of ['alt-text', 'alt-text-long-description', 'alt-text-improvement'] as const) {
      expect(ai.altReviewCauseFor(ai.partialRegionSliverReview(t))).toBe('PARTIAL_REGION');
    }
  });

  it('is null for a row not held, or not an alt-text row', () => {
    expect(ai.altReviewCauseFor({ suggestionType: 'alt-text', requiresManualReview: false, guidance: ai.PARTIAL_REGION_GUIDANCE })).toBeNull();
    expect(ai.altReviewCauseFor({ suggestionType: 'table-summary', requiresManualReview: true, guidance: 'x' })).toBeNull();
  });
});

describe('history entries', () => {
  it('caps the review items and keeps the total', () => {
    const item = { issueId: 'a', code: 'X', suggestionType: 'alt-text', reviewCause: 'OTHER', applied: false };
    expect(ai.reviewItemsJsonFor([])).toBeUndefined();
    const capped = ai.reviewItemsJsonFor(Array.from({ length: 51 }, () => item));
    expect(capped.items).toHaveLength(50);
    expect(capped).toMatchObject({ totalItems: 51, truncated: true });
  });

  it("gives an entry its issue's page, or nothing", () => {
    expect(ai.pageOf({ pageNumber: 4 })).toEqual({ page: 4 });
    expect(ai.pageOf({})).toEqual({});
    expect(ai.pageOf(undefined)).toEqual({});
  });
});

describe('a long description built from the labels', () => {
  /** Four labels around a centre, all inside the Figure's region. */
  const HUB: TagSpec[] = [
    { id: 'c', tag: 'P', box: [300, 300, 0, 0], text: 'Hub' },
    { id: 't', tag: 'P', box: [300, 200, 0, 0], text: 'North' },
    { id: 'r', tag: 'P', box: [400, 300, 0, 0], text: 'East' },
    { id: 'b', tag: 'P', box: [300, 400, 0, 0], text: 'South' },
    { id: 'l', tag: 'P', box: [200, 300, 0, 0], text: 'West' },
  ];
  const issue = { element: 'figure_p1_mc9', pageNumber: 1, boundingBox: { x: 280, y: 280, width: 40, height: 40, pageWidth: 600, pageHeight: 800 } };
  const drafted = {
    suggestionType: 'alt-text-grounded-text-only', value: 'A hub joined to four points.', applyMode: 'apply-to-pdf',
    guidance: 'Kept note.', confidence: 0.9, rationale: 'r', model: 'm',
  };

  async function hubDoc() {
    const doc = await pageWithTags(HUB);
    vi.spyOn(pdfStructureWriterService, 'figureLeafMcids').mockReturnValue([]);
    vi.spyOn(pdfStructureWriterService, 'figureOwnRegion').mockReturnValue({ x: 150, y: 150, width: 300, height: 300, pageWidth: 600, pageHeight: 800 });
    return doc;
  }

  it('is added for review on a route that drafted no long description', async () => {
    const doc = await hubDoc();

    const res = ai.withLabelLongDescription(drafted, doc, issue, 'diagram', undefined);

    expect(res).toMatchObject({
      value: 'A hub joined to four points.',
      extendedAlt: 'Centre: Hub. Around it, clockwise from the top: North; East; South; West.',
      longDescriptionSource: 'labels',
      longDescriptionMissing: false,
      requiresManualReview: true,
      reviewCause: 'LONG_DESCRIPTION_FROM_LABELS',
    });
    expect(res.guidance).toBe(`Kept note. ${ai.LABEL_LONG_DESCRIPTION_GUIDANCE}`);
  });

  it('replaces the "none drafted" note', async () => {
    const doc = await hubDoc();

    const res = ai.withLabelLongDescription({ ...drafted, guidance: ai.NO_LONG_DESCRIPTION_GUIDANCE, longDescriptionMissing: true }, doc, issue, null, undefined);

    expect(res.guidance).toBe(ai.LABEL_LONG_DESCRIPTION_GUIDANCE);
    expect(res.longDescriptionMissing).toBe(false);
  });

  it('is never added to a photo, a group, a draft that has one, or a figure with too few labels', async () => {
    const doc = await hubDoc();

    expect(ai.withLabelLongDescription(drafted, doc, issue, 'photo', undefined)).toBe(drafted);
    const group = { ...drafted, suggestionType: 'alt-text-group' };
    expect(ai.withLabelLongDescription(group, doc, issue, null, undefined)).toBe(group);
    const withLong = { ...drafted, extendedAlt: 'From the model.' };
    expect(ai.withLabelLongDescription(withLong, doc, issue, null, undefined)).toBe(withLong);

    const sparse = await pageWithTags(HUB.slice(0, 2));
    expect(ai.withLabelLongDescription(drafted, sparse, issue, null, undefined)).toBe(drafted);
  });

  it('is not built for a non-English document: the figure keeps its normal path or review', async () => {
    const doc = await hubDoc();

    for (const lang of ['de-DE', 'fr', 'es-419', 'ja']) {
      expect(ai.withLabelLongDescription(drafted, doc, issue, 'diagram', lang)).toBe(drafted);
    }
    // A draft already held because it has no long description stays held, unchanged.
    const held = { ...drafted, guidance: ai.NO_LONG_DESCRIPTION_GUIDANCE, longDescriptionMissing: true, requiresManualReview: true };
    expect(ai.withLabelLongDescription(held, doc, issue, null, 'de')).toBe(held);
  });

  it('is built for an English document, whatever its region or case', async () => {
    const doc = await hubDoc();

    for (const lang of ['en', 'en-GB', 'EN-us', 'en_US']) {
      expect(ai.withLabelLongDescription(drafted, doc, issue, 'diagram', lang).longDescriptionSource).toBe('labels');
    }
  });
});

describe("a photo's long-description need", () => {
  it("ignores the classifier's label count, and counts only its own text", () => {
    expect(wantsLongDescription({ type: 'photo', labelCount: 6 })).toBe(false);
    expect(wantsLongDescription({ type: 'photo', labelCount: 6 }, 'x'.repeat(126))).toBe(true);
    expect(wantsLongDescription({ type: 'illustration', labelCount: 3 })).toBe(true);
  });
});
