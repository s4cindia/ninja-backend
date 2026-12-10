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

// The real T1 shape this fixture reproduces: a Sect containing [H1
// (role-mapped custom tag), P], with the Figure as a SIBLING AFTER that
// Sect -- not inside it, and not geometrically above/near it either (the
// heading/body are placed far down the page, well outside both
// findEnclosingHeadingText's "at or above" filter and
// findNearbyBodyText's 150pt window), so only the READING-ORDER neighbor
// check (findReadingOrderNeighbors) can find them. The Figure's own MCID
// uses the same proven Tm anchor (150,342) every other file in this
// suite relies on to land inside BBOX once flipped to top-left space.
async function docWithSiblingAfterSection(customHeadingTag: string, headingText: string, bodyText: string): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const page = doc.getPage(0);

  const headingRef = doc.context.register(doc.context.obj({ S: PDFName.of(customHeadingTag), Pg: page.ref, K: 30 }));
  const bodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: 31 }));
  const sectRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: [headingRef, bodyRef] }));
  const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 3 }));

  const content =
    `<</MCID 3>>BDC BT 8 0 0 8 150 342 Tm (fig) Tj ET EMC ` +
    `<</MCID 30>>BDC BT 14 0 0 14 100 50 Tm (${headingText}) Tj ET EMC ` +
    `<</MCID 31>>BDC BT 10 0 0 10 100 30 Tm (${bodyText}) Tj ET EMC `;

  const roleMap = doc.context.obj({ [customHeadingTag]: PDFName.of('H1') });
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [sectRef, figureRef], RoleMap: roleMap });
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  writePageContent(doc, 1, content.trim());
  return doc;
}

// Reproduces the case neither the geometric check NOR the role-based
// reading-order check can ever find: a bio section whose own label hasn't
// been promoted to a real heading role at all -- its custom tag
// RoleMaps to P, same as the ordinary body paragraph right after it, so
// resolveStructureTag correctly says "this is just a P" and
// findReadingOrderNeighbors' role-based scan correctly finds nothing.
// Only findReadingOrderTextCueBioSection's own TEXT-content check (no
// role requirement) can recognize the label by its wording alone. The
// label+paragraph pair sits a few elements away from the Figure (not its
// immediate neighbor), inside the +-12 window but outside the old +-1
// adjacency check, to prove the NEW text-cue path is what's firing.
async function docWithTextCueBioSection(customLabelTag: string, labelText: string, bodyText: string): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const page = doc.getPage(0);

  const labelRef = doc.context.register(doc.context.obj({ S: PDFName.of(customLabelTag), Pg: page.ref, K: 40 }));
  const bodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: 41 }));
  const sectRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: [labelRef, bodyRef] }));
  const fillerRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: 42 }));
  const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 4 }));

  const content =
    `<</MCID 4>>BDC BT 8 0 0 8 150 342 Tm (fig) Tj ET EMC ` +
    `<</MCID 40>>BDC BT 14 0 0 14 100 50 Tm (${labelText}) Tj ET EMC ` +
    `<</MCID 41>>BDC BT 10 0 0 10 100 30 Tm (${bodyText}) Tj ET EMC ` +
    `<</MCID 42>>BDC BT 10 0 0 10 100 10 Tm (unrelated filler paragraph) Tj ET EMC `;

  const roleMap = doc.context.obj({ [customLabelTag]: PDFName.of('P') });
  const root = doc.context.obj({
    Type: PDFName.of('StructTreeRoot'),
    K: [sectRef, fillerRef, figureRef],
    RoleMap: roleMap,
  });
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(root));
  writePageContent(doc, 1, content.trim());
  return doc;
}

// Reproduces a real bug found while re-measuring T1: a bio paragraph
// split across several child Span elements under ONE parent P (a common
// real-document shape -- font/style runs each get their own Span). The
// Figure's own immediate reading-order neighbor is the LAST Span, which
// on its own carries only a fragment of the sentence -- the name itself
// sits in an EARLIER Span. Reading that lone Span's own text directly
// (the pre-fix behavior) finds no name at all; resolveBodyTextCandidate's
// walk-up to the enclosing P aggregates every child Span's text via
// readElementText's own collectLeafMcids recursion, restoring the full
// sentence.
async function docWithFragmentedSpanBody(
  customHeadingTag: string,
  headingText: string,
  spanTexts: string[]
): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  const page = doc.getPage(0);

  const headingRef = doc.context.register(doc.context.obj({ S: PDFName.of(customHeadingTag), Pg: page.ref, K: 60 }));
  const spanRefs = spanTexts.map((_, i) =>
    doc.context.register(doc.context.obj({ S: PDFName.of('Span'), Pg: page.ref, K: 61 + i }))
  );
  const bodyRef = doc.context.register(doc.context.obj({ S: PDFName.of('P'), Pg: page.ref, K: spanRefs }));
  const sectRef = doc.context.register(doc.context.obj({ S: PDFName.of('Sect'), K: [headingRef, bodyRef] }));
  const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 6 }));

  const spanContent = spanTexts
    .map((t, i) => `<</MCID ${61 + i}>>BDC BT 10 0 0 10 100 ${40 - i * 5} Tm (${t}) Tj ET EMC `)
    .join('');
  const content =
    `<</MCID 6>>BDC BT 8 0 0 8 150 342 Tm (fig) Tj ET EMC ` +
    `<</MCID 60>>BDC BT 14 0 0 14 100 60 Tm (${headingText}) Tj ET EMC ` +
    spanContent;

  const roleMap = doc.context.obj({ [customHeadingTag]: PDFName.of('H1') });
  const root = doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [sectRef, figureRef], RoleMap: roleMap });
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

  it('finds the heading and body text via READING-ORDER neighbors when the Figure is a sibling after the bio section, not inside or geometrically near it', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    const doc = await docWithSiblingAfterSection(
      'MyCustomSectionHeading',
      'About the Author',
      'Priya Lindqvist is a researcher who has spent the last decade studying invented widget assembly lines.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).not.toHaveBeenCalled();
    expect(res.value).toBe('Portrait of Priya Lindqvist.');
    expect(res.model).toBe('rule-based');
  });

  it('finds the heading and body text via the TEXT-content cue when the bio label has not been promoted to a heading role at all', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    const doc = await docWithTextCueBioSection(
      'MyCustomLabelStyle',
      'About the Author',
      'Tomasz Ferreira-Nakagawa is a researcher who has spent the last decade studying invented widget assembly lines.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).not.toHaveBeenCalled();
    expect(res.value).toBe('Portrait of Tomasz Ferreira-Nakagawa.');
    expect(res.model).toBe('rule-based');
  });

  it('aggregates a bio paragraph split across several child Span elements instead of reading only the one nearest the Figure', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    const doc = await docWithFragmentedSpanBody('MyCustomSectionHeading', 'About the Author', [
      'Astrid Kowalczyk is a researcher who has spent',
      'the last decade studying invented widget',
      'assembly lines only.',
    ]);

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).not.toHaveBeenCalled();
    expect(res.value).toBe('Portrait of Astrid Kowalczyk.');
    expect(res.model).toBe('rule-based');
  });

  it('strips a leading honorific and stops at the comma before post-nominal credentials', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    const doc = await docWithSiblingAfterSection(
      'MyCustomSectionHeading',
      'About the Author',
      'Dr. Marguerite Okonkwo, PhD, MBA, is a researcher who has spent the last decade studying invented widget assembly lines.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).not.toHaveBeenCalled();
    expect(res.value).toBe('Portrait of Marguerite Okonkwo.');
  });

  it('finds the name with no honorific present, stopping at a bio-opening verb other than "is"', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    const doc = await docWithSiblingAfterSection(
      'MyCustomSectionHeading',
      'About the Author',
      'Kwame Oyelaran teaches at an invented university and has published widely on invented topics.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).not.toHaveBeenCalled();
    expect(res.value).toBe('Portrait of Kwame Oyelaran.');
  });

  it('keeps a hyphenated surname intact, and drops a trailing credential with no comma to stop at', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    const doc = await docWithSiblingAfterSection(
      'MyCustomSectionHeading',
      'About the Author',
      'Professor Haruto Delacroix-Nwosu PhD has spent the last decade studying invented widget assembly lines.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).not.toHaveBeenCalled();
    expect(res.value).toBe('Portrait of Haruto Delacroix-Nwosu.');
  });

  it('keeps a lower-case name particle (van der) as part of the surname', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    const doc = await docWithSiblingAfterSection(
      'MyCustomSectionHeading',
      'About the Author',
      'Elena van der Berg is a researcher who has spent the last decade studying invented widget assembly lines.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).not.toHaveBeenCalled();
    expect(res.value).toBe('Portrait of Elena van der Berg.');
  });

  it('returns null (falls through to the vision-described path) when the opening sentence is not shaped like a name at all', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    const visionSpy = vi.spyOn(geminiService, 'analyzeImageWithSchema').mockResolvedValue({
      data: { isDecorative: false, altText: 'An archived black-and-white photograph', confidence: 0.6, rationale: 'r' },
    } as never);
    const doc = await docWithSiblingAfterSection(
      'MyCustomSectionHeading',
      'About the Author',
      'The Annual Report shows record profits across every invented division this quarter.'
    );

    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1', doc);

    expect(visionSpy).toHaveBeenCalledTimes(1);
    expect(res.value).toBe('An archived black-and-white photograph');
  });
});
