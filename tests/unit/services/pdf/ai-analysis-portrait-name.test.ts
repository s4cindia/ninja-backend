/**
 * QC cert review, option 2 (rule 1): a photo sitting in an author-bio-style
 * section ("About the Author(s)", "Contributors", "Author biography") gets
 * a deterministic "Portrait of <Name>" alt, with the name coming ONLY from
 * the adjacent printed text -- never inferred from the image itself (see
 * resolvePortraitName's own doc comment). Exercised through analyzeAltText
 * (the real caller), same convention as the other alt-text test files in
 * this suite. Synthetic names/headings only -- invented, not real book
 * text.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

// analyzeAltText/classifyImageType are private; exercise via cast, same
// pattern as every other *-decorative/*-routing test in this suite.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = aiAnalysisService as any;

const BBOX = { x: 100, y: 400, width: 200, height: 150, pageWidth: 612, pageHeight: 792 };

const ISSUE: AuditIssue = {
  id: 'alt-1',
  source: 'pdf-alttext',
  severity: 'serious',
  code: 'MATTERHORN-13-001',
  message: 'Image has no alt text',
  pageNumber: 1,
  element: 'img_p1_0_Im0',
  boundingBox: BBOX,
};

const IMAGE: ImageInfo = {
  id: 'img_p1_0_Im0',
  pageNumber: 1,
  index: 0,
  position: { x: 0, y: 0, width: 10, height: 10 },
  dimensions: { width: 10, height: 10 },
  format: 'png',
  colorSpace: 'DeviceRGB',
  bitsPerComponent: 8,
  hasAlpha: false,
  fileSizeBytes: 100,
  base64: 'ZmFrZQ==',
  mimeType: 'image/png',
};

/**
 * `headingText` (optional) is placed ABOVE BBOX -- native-space Tm y=442
 * flips to top-left y=350 (pageHeight 792 - nativeY, the same flip
 * ai-analysis-complex-image-baseline.test.ts's own tests already rely on),
 * above BBOX.y=400. `bodyText` (optional) reuses that same file's proven
 * overlap anchor (150,342 -> top-left y~450, inside BBOX) so it counts as
 * "adjacent" without needing a second, separately-tuned position.
 */
async function docWithHeadingAndBody(headingText: string | null, bodyText: string | null): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const page = doc.getPage(0);
  const kids: unknown[] = [];
  let content = '';
  if (headingText) {
    const ref = doc.context.register(doc.context.obj({ S: PDFName.of('H2'), Pg: page.ref, K: 20 }));
    kids.push(ref);
    content += `<</MCID 20>>BDC BT 14 0 0 14 100 442 Tm (${headingText}) Tj ET EMC `;
  }
  if (bodyText) {
    const ref = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: 21 }));
    kids.push(ref);
    content += `<</MCID 21>>BDC BT 10 0 0 10 150 342 Tm (${bodyText}) Tj ET EMC `;
  }
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: kids });
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  if (content) writePageContent(doc, 1, content.trim());
  return doc;
}

// Same anchors as docWithHeadingAndBody above, but the heading's own /S is
// a CUSTOM tag name (not H/H1-H6) that only resolves to a real heading
// through the document's /RoleMap -- the fix this helper exists for
// (findEnclosingHeadingText resolving through resolveStructureTag, not a
// raw-tag check). `customTag` is deliberately an invented, arbitrary name
// (never a real document's own tag name) -- this proves the RoleMap chain
// itself is followed generically, not special-cased to any one example.
async function docWithRoleMappedHeading(customTag: string, headingText: string, bodyText: string): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const page = doc.getPage(0);
  const headingRef = doc.context.register(doc.context.obj({ S: PDFName.of(customTag), Pg: page.ref, K: 20 }));
  const bodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: 21 }));
  const content =
    `<</MCID 20>>BDC BT 14 0 0 14 100 442 Tm (${headingText}) Tj ET EMC ` +
    `<</MCID 21>>BDC BT 10 0 0 10 150 342 Tm (${bodyText}) Tj ET EMC `;
  const roleMap = doc.context.obj({ [customTag]: PDFName.of('H1') });
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [headingRef, bodyRef], RoleMap: roleMap });
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  writePageContent(doc, 1, content.trim());
  return doc;
}

describe('analyzeAltText: "Portrait of <Name>" for a photo in an author-bio section (option 2, rule 1)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('composes "Portrait of <Name>" from the adjacent bio text, with zero AI vision calls', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    const doc = await docWithHeadingAndBody(
      'About the Author',
      'Jordan Castellane is a researcher who has spent the last decade studying invented widget assembly lines.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).not.toHaveBeenCalled();
    expect(res.suggestionType).toBe('alt-text');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.value).toBe('Portrait of Jordan Castellane.');
    expect(res.model).toBe('rule-based');
    expect(res.rationale).toContain('not inferred from the image');
  });

  it('recognizes "Contributors" and "Author biography" headings too, and strips a title prefix from the name', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const docContributors = await docWithHeadingAndBody(
      'Contributors',
      'Dr. Ravi Oyelaran-Smith contributed the chapter on invented alloy fatigue testing.'
    );
    const res1 = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', docContributors);
    expect(res1.value).toBe('Portrait of Ravi Oyelaran-Smith.');

    const docBiography = await docWithHeadingAndBody(
      'Author biography',
      'Priya N. Lindqvist is the founder of an invented nonprofit focused on clean-water access.'
    );
    const res2 = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', docBiography);
    expect(res2.value).toBe('Portrait of Priya N. Lindqvist.');
  });

  it('does not mistake a middle initial for the end of the opening sentence, and still stops at a real second sentence', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const doc = await docWithHeadingAndBody(
      'About the Author',
      'John A. Watson is an invented-industry researcher. Okafor Benali now continues his work.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    // "Watson" must survive (the middle-initial period isn't a sentence
    // break), and "Okafor Benali" (the second, unrelated sentence) must
    // never be picked up instead.
    expect(res.value).toBe('Portrait of John A. Watson.');
  });

  it('recognizes a heading role-mapped through a custom tag name (not hard-coded to any one real tag)', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const doc = await docWithRoleMappedHeading(
      'MyCustomHeadingStyle',
      'About the Author',
      'Jordan Castellane is a researcher who has spent the last decade studying invented widget assembly lines.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(res.value).toBe('Portrait of Jordan Castellane.');
    expect(res.model).toBe('rule-based');
  });

  it('falls through to the ordinary vision-described path when the heading is not an author-bio heading, even with a capitalized phrase nearby', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { isDecorative: false, altText: 'A person standing in an invented factory setting', confidence: 0.7, rationale: 'r' },
    } as never);
    const doc = await docWithHeadingAndBody(
      'Chapter 5: Market Overview',
      'Morgan Albrechtsen led the invented market expansion described in this chapter.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).toHaveBeenCalledTimes(1);
    expect(res.value).toBe('A person standing in an invented factory setting');
    expect(res.model).not.toBe('rule-based');
  });

  it('falls through to the ordinary vision-described path when the heading matches but no proper name is found nearby', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { isDecorative: false, altText: 'A person smiling in an outdoor setting', confidence: 0.6, rationale: 'r' },
    } as never);
    const doc = await docWithHeadingAndBody(
      'About the Authors',
      'our team brings decades of combined invented industry experience to this project.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).toHaveBeenCalledTimes(1);
    expect(res.value).toBe('A person smiling in an outdoor setting');
  });

  it('falls through to the ordinary vision-described path for a non-photo classification even inside an author-bio section', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'illustration', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { isDecorative: false, altText: 'A stylized line-art illustration', confidence: 0.6, rationale: 'r' },
    } as never);
    const doc = await docWithHeadingAndBody(
      'About the Author',
      'Jordan Castellane is a researcher who has spent the last decade studying invented widget assembly lines.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).toHaveBeenCalledTimes(1);
    expect(res.value).toBe('A stylized line-art illustration');
  });
});
