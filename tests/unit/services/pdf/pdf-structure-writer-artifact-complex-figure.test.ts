/**
 * Regression coverage for fixComplexArtifactAsFigure -- Tier 2 of
 * ARTIFACT-SWALLOWS-CONTENT-COMPLEX's routing. Retags the complex oversized
 * /Artifact span(s) ai-analysis.service.ts's analyzeComplexArtifactAsFigure
 * confirmed (via one AI vision call per span) to be a meaningful diagram, as
 * a real /Figure struct element -- no /Alt set, same deliberate hand-off to
 * the existing alt-text pipeline's next pass as retagPlacedPdfAsFigure.
 */
import { describe, it, expect, vi } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFArray, PDFNumber, PDFString } from 'pdf-lib';
import { pdfStructureWriterService, NINJA_ALT_BEFORE_JOIN, NINJA_FRAGMENT_JOINED, figureHasJoinedFragment, hostDeclinesFragmentJoin } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { findOversizedArtifactSpans } from '../../../../src/services/pdf/pdf-artifact-tagger';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

function issueForPage(pageNumber: number | undefined): AuditIssue {
  return {
    id: `issue-page-${pageNumber ?? 'none'}`,
    source: 'pdf-structure',
    severity: 'serious',
    code: 'ARTIFACT-SWALLOWS-CONTENT-COMPLEX',
    message: 'Oversized /Artifact span(s) likely swallowing real content, including vector graphics',
    wcagCriteria: ['1.3.1'],
    location: pageNumber ? `Page ${pageNumber}` : 'Document',
    category: 'structure',
    pageNumber,
    matterhornCheckpoint: '01-005',
    matterhornHow: 'M',
  } as AuditIssue;
}

function kidsOf(doc: PDFDocument, ref: PDFRef): unknown[] {
  const dict = doc.context.lookup(ref, PDFDict);
  const k = dict.get(PDFName.of('K'));
  return k instanceof PDFArray ? k.asArray() : [];
}

function setFlatParentTree(doc: PDFDocument, structTreeRootRef: PDFRef, entries: PDFRef[]): void {
  const pageArr = doc.context.obj(entries);
  const parentTree = doc.context.obj({ Nums: [0, pageArr] });
  doc.context.lookup(structTreeRootRef, PDFDict).set(PDFName.of('ParentTree'), parentTree);
}

/** Same one-page, two-neighbor document shape as the sibling fixers' own test files. */
async function buildDoc(content: string): Promise<{
  doc: PDFDocument;
  flowParentRef: PDFRef;
  leftRef: PDFRef;
  rightRef: PDFRef;
}> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
  writePageContent(doc, 1, content);

  const leftRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 0 }));
  const rightRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 1 }));
  const flowParentRef = doc.context.register(
    doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [leftRef, rightRef] }),
  );
  doc.context.lookup(leftRef, PDFDict).set(PDFName.of('P'), flowParentRef);
  doc.context.lookup(rightRef, PDFDict).set(PDFName.of('P'), flowParentRef);

  const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [flowParentRef] }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
  setFlatParentTree(doc, structTreeRootRef, [leftRef, rightRef]);

  return { doc, flowParentRef, leftRef, rightRef };
}

const GRID_LINE = '0 0 m\n100 0 l\nS\n';
const PATH_FILLER = Array.from({ length: 17 }, () => GRID_LINE).join(''); // 17 path-paint ops, zero text

/** Same normalization analyzeComplexArtifactAsFigure uses to build `value`,
 *  and fixComplexArtifactAsFigure uses to re-match at apply time -- computed
 *  from the real span rather than duplicated by hand, so a test can never
 *  silently drift out of sync with the production normalization. */
function signatureOf(content: string, spanIndex = 0): string {
  const span = findOversizedArtifactSpans(content).filter((s) => s.hasPathOps)[spanIndex];
  return content.slice(span.contentStart, span.closeOpStart).replace(/\s+/g, ' ').trim();
}

describe('fixComplexArtifactAsFigure', () => {
  it('retags the confirmed span as a real /Figure, spliced between its confirmed neighbors, with no /Alt set', async () => {
    const artifactContent = `${PATH_FILLER}`;
    const content =
      `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n` +
      `/Artifact BMC\n${artifactContent}EMC\n` +
      `/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    const { doc, flowParentRef, leftRef, rightRef } = await buildDoc(content);
    const storedValue = JSON.stringify([signatureOf(content)]);

    const result = pdfStructureWriterService.fixComplexArtifactAsFigure(doc, issueForPage(1), storedValue);

    expect(result.success).toBe(true);
    expect(result.after).toContain('1 real /Figure');

    const kids = kidsOf(doc, flowParentRef).filter((k): k is PDFRef => k instanceof PDFRef);
    expect(kids).toHaveLength(3);
    expect(kids[0].objectNumber).toBe(leftRef.objectNumber);
    expect(kids[2].objectNumber).toBe(rightRef.objectNumber);

    const figureRef = kids[1];
    const figureDict = doc.context.lookup(figureRef, PDFDict);
    expect(figureDict.get(PDFName.of('S'))?.toString()).toBe('/Figure');
    expect(figureDict.get(PDFName.of('P'))?.toString()).toBe(flowParentRef.toString());
    expect(figureDict.get(PDFName.of('Alt'))).toBeUndefined();
    const mcid = figureDict.get(PDFName.of('K'));
    expect(mcid).toBeInstanceOf(PDFNumber);

    const fixedContent = decodePageContent(doc, 1)!;
    expect(fixedContent).toContain(`/Figure <</MCID ${(mcid as PDFNumber).asNumber()}>> BDC`);
    // The pre-existing closing EMC is untouched -- still exactly 3 EMCs
    // total (Before's, the retagged Figure's, After's).
    expect((fixedContent.match(/EMC/g) ?? []).length).toBe(3);
  });

  it('fails cleanly when storedValue is missing or not valid JSON', async () => {
    const content = `/Artifact BMC\n${PATH_FILLER}EMC\n`;
    const { doc } = await buildDoc(content);

    const resultNull = pdfStructureWriterService.fixComplexArtifactAsFigure(doc, issueForPage(1), null);
    expect(resultNull.success).toBe(false);
    expect(resultNull.error).toContain('no valid confirmed-span value');

    const resultGarbage = pdfStructureWriterService.fixComplexArtifactAsFigure(doc, issueForPage(1), 'not json');
    expect(resultGarbage.success).toBe(false);
    expect(resultGarbage.error).toContain('no valid confirmed-span value');
  });

  it('fails cleanly when storedValue is an empty array', async () => {
    const content = `/Artifact BMC\n${PATH_FILLER}EMC\n`;
    const { doc } = await buildDoc(content);
    const result = pdfStructureWriterService.fixComplexArtifactAsFigure(doc, issueForPage(1), JSON.stringify([]));
    expect(result.success).toBe(false);
    expect(result.error).toContain('empty confirmed-span list');
  });

  it('fails cleanly when no complex span on the page still matches the confirmed signature (already fixed or moved)', async () => {
    const content = `/Artifact BMC\n${PATH_FILLER}EMC\n`;
    const { doc } = await buildDoc(content);
    const result = pdfStructureWriterService.fixComplexArtifactAsFigure(doc, issueForPage(1), JSON.stringify(['a signature that was never really on this page']));
    expect(result.success).toBe(false);
    expect(result.error).toContain('already fixed, or the page changed');
  });

  it('fails cleanly when the issue has no pageNumber', async () => {
    const content = `/Artifact BMC\n${PATH_FILLER}EMC\n`;
    const { doc } = await buildDoc(content);
    const result = pdfStructureWriterService.fixComplexArtifactAsFigure(doc, issueForPage(undefined), JSON.stringify([signatureOf(content)]));
    expect(result.success).toBe(false);
    expect(result.error).toContain('no pageNumber');
  });

  it('declines when neither MCID neighbor resolves to a usable document-flow parent', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    const content = `/Artifact BMC\n${PATH_FILLER}EMC\n`;
    writePageContent(doc, 1, content);

    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
    setFlatParentTree(doc, structTreeRootRef, []);

    const result = pdfStructureWriterService.fixComplexArtifactAsFigure(doc, issueForPage(1), JSON.stringify([signatureOf(content)]));
    expect(result.success).toBe(false);
    expect(result.error).toContain('no usable tagged neighbor');
  });

  it('uses the real ParentTree array length as the next MCID, not a content-stream scan, when the array is padded beyond the content stream\'s own MCIDs', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    const content =
      `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n/Artifact BMC\n${PATH_FILLER}EMC\n/P <</MCID 1 >>BDC\n(After)Tj\nEMC\n`;
    writePageContent(doc, 1, content);

    const leftRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 0 }));
    const rightRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), Pg: page.ref, K: 1 }));
    const flowParentRef = doc.context.register(
      doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [leftRef, rightRef] }),
    );
    doc.context.lookup(leftRef, PDFDict).set(PDFName.of('P'), flowParentRef);
    doc.context.lookup(rightRef, PDFDict).set(PDFName.of('P'), flowParentRef);

    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [flowParentRef] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
    // Length 5, not 2 -- mirrors a real Form-XObject-shared-MCID-space page;
    // same padding shape as the sibling fixers' own equivalent regression tests.
    setFlatParentTree(doc, structTreeRootRef, [leftRef, rightRef, leftRef, leftRef, leftRef]);

    const result = pdfStructureWriterService.fixComplexArtifactAsFigure(doc, issueForPage(1), JSON.stringify([signatureOf(content)]));

    expect(result.success).toBe(true);
    const kids = kidsOf(doc, flowParentRef).filter((k): k is PDFRef => k instanceof PDFRef);
    expect(kids).toHaveLength(3);
    expect(kids[0].objectNumber).toBe(leftRef.objectNumber);
    expect(kids[2].objectNumber).toBe(rightRef.objectNumber);

    const figureRef = kids[1];
    const figureDict = doc.context.lookup(figureRef, PDFDict);
    expect(figureDict.get(PDFName.of('S'))?.toString()).toBe('/Figure');
    const mcid = figureDict.get(PDFName.of('K'));
    expect(mcid).toBeInstanceOf(PDFNumber);
    // MCID 5 (the padded array's real length), not 2 (what a content-stream
    // scan of MCIDs 0/1 would have wrongly computed).
    expect((mcid as PDFNumber).asNumber()).toBe(5);

    const structRoot = doc.context.lookup(structTreeRootRef, PDFDict);
    const parentTree = doc.context.lookup(structRoot.get(PDFName.of('ParentTree')), PDFDict);
    const nums = doc.context.lookup(parentTree.get(PDFName.of('Nums')), PDFArray);
    const pageArr = doc.context.lookup(nums.get(1), PDFArray);
    expect(pageArr.size()).toBe(6);
    expect((pageArr.get(5) as PDFRef).toString()).toBe(figureRef.toString());
  });

  describe('a span lying over a tagged Figure', () => {
    // A tagged image Figure (MCID 1) drawn at 100-300 x 400-600, then an Artifact span of paths.
    const image = '/Figure <</MCID 1 >>BDC\nq 200 0 0 200 100 400 cm /Im0 Do Q\nEMC\n';
    const lines = (x0: number, y0: number, w: number) =>
      Array.from({ length: 9 }, (_, k) => `${x0} ${y0 + k * 10} m\n${x0 + w} ${y0 + k * 10} l\nS\n${x0} ${y0} m\n${x0} ${y0 + 80} l\nS\n`).join('');
    async function withImageFigure(span: string, images = image, alt?: string, actualText?: string) {
      const content = `/P <</MCID 0 >>BDC\n(Before)Tj\nEMC\n${images}/Artifact BMC\n${span}EMC\n/P <</MCID 2 >>BDC\n(After)Tj\nEMC\n`;
      const { doc, flowParentRef, leftRef, rightRef } = await buildDoc(content);
      const page = doc.getPage(0);
      // A 1x1 grey image as /Im0, and a Figure element for MCID 1 between the two P elements.
      const im = doc.context.register(doc.context.stream(new Uint8Array([128]), { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
      page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Im0: im } }));
      const figRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Figure'), P: flowParentRef, Pg: page.ref, K: 1 }));
      if (alt !== undefined) doc.context.lookup(figRef, PDFDict).set(PDFName.of('Alt'), PDFString.of(alt));
      if (actualText !== undefined) doc.context.lookup(figRef, PDFDict).set(PDFName.of('ActualText'), PDFString.of(actualText));
      const right2 = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), P: flowParentRef, Pg: page.ref, K: 2 }));
      doc.context.lookup(flowParentRef, PDFDict).set(PDFName.of('K'), doc.context.obj([leftRef, figRef, right2]));
      const root = doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef;
      setFlatParentTree(doc, root, [leftRef, figRef, right2]);
      void rightRef;
      return { doc, content, flowParentRef, figRef };
    }

    it('joins the Figure it lies mostly inside, instead of becoming a Figure beside it', async () => {
      const { doc, content, flowParentRef, figRef } = await withImageFigure(lines(120, 420, 150));
      const result = pdfStructureWriterService.fixComplexArtifactAsFigure(doc, issueForPage(1), JSON.stringify([signatureOf(content)]));

      expect(result.success).toBe(true);
      expect(result.after).toContain('joined the image Figure');
      expect(result.after).not.toContain('Retagged as 0');
      expect(kidsOf(doc, flowParentRef)).toHaveLength(3);
      const k = kidsOf(doc, figRef).map((x) => (x as PDFNumber).asNumber());
      expect(k).toEqual([1, 3]);
      expect(decodePageContent(doc, 1)!).toContain('/Figure <</MCID 3>> BDC');
      const nums = (doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef, PDFDict).get(PDFName.of('ParentTree')) as PDFDict).get(PDFName.of('Nums')) as PDFArray;
      expect((doc.context.lookup(nums.get(1), PDFArray).get(3) as PDFRef).toString()).toBe(figRef.toString());
    });

    it('still becomes its own Figure when it lies outside the Figure', async () => {
      const { doc, content, flowParentRef, figRef } = await withImageFigure(lines(350, 100, 150));
      const result = pdfStructureWriterService.fixComplexArtifactAsFigure(doc, issueForPage(1), JSON.stringify([signatureOf(content)]));

      expect(result.success).toBe(true);
      expect(kidsOf(doc, flowParentRef)).toHaveLength(4);
      expect(doc.context.lookup(figRef, PDFDict).get(PDFName.of('K'))).toBeInstanceOf(PDFNumber);
    });

    // Two images of one Figure, side by side with a gap: 100-300 and 400-600 across, 400-600 up.
    const twoImages = '/Figure <</MCID 1 >>BDC\nq 200 0 0 200 100 400 cm /Im0 Do Q\nq 200 0 0 200 400 400 cm /Im0 Do Q\nEMC\n';
    const apply = (doc: PDFDocument, content: string) =>
      pdfStructureWriterService.fixComplexArtifactAsFigure(doc, issueForPage(1), JSON.stringify([signatureOf(content)]));

    it('stays a Figure of its own in the gap between two images of one Figure', async () => {
      const { doc, content, flowParentRef, figRef } = await withImageFigure(lines(310, 420, 80), twoImages);
      expect(apply(doc, content).success).toBe(true);
      expect(kidsOf(doc, flowParentRef)).toHaveLength(4);
      expect(doc.context.lookup(figRef, PDFDict).get(PDFName.of('K'))).toBeInstanceOf(PDFNumber);
    });

    it('stays a Figure of its own when split between two images', async () => {
      const { doc, content, flowParentRef } = await withImageFigure(lines(220, 420, 260), twoImages);
      expect(apply(doc, content).success).toBe(true);
      expect(kidsOf(doc, flowParentRef)).toHaveLength(4);
    });

    it('joins one of two images when it lies over that image only', async () => {
      const { doc, content, figRef } = await withImageFigure(lines(420, 420, 150), twoImages);
      expect(apply(doc, content).success).toBe(true);
      expect(kidsOf(doc, figRef).map((x) => (x as PDFNumber).asNumber())).toEqual([1, 3]);
    });

    it('does not join a decorative Figure (empty /Alt)', async () => {
      const { doc, content, flowParentRef, figRef } = await withImageFigure(lines(120, 420, 150), image, '');
      const result = apply(doc, content);
      expect(result.success).toBe(true);
      expect(result.after).toContain('1 real /Figure');
      expect(kidsOf(doc, flowParentRef)).toHaveLength(4);
      expect(doc.context.lookup(figRef, PDFDict).get(PDFName.of('K'))).toBeInstanceOf(PDFNumber);
    });

    it('does not join a host with /ActualText: the fragment stays a Figure of its own', async () => {
      const { doc, content, flowParentRef, figRef } = await withImageFigure(lines(120, 420, 150), image, 'An old description', 'Replacement text');
      const result = apply(doc, content);
      expect(result.success).toBe(true);
      expect(result.after).toContain('1 real /Figure');
      expect(kidsOf(doc, flowParentRef)).toHaveLength(4);
      const host = doc.context.lookup(figRef, PDFDict);
      expect(host.get(PDFName.of('K'))).toBeInstanceOf(PDFNumber);
      expect((host.get(PDFName.of('ActualText')) as PDFString).decodeText()).toBe('Replacement text');
      expect((host.get(PDFName.of('Alt')) as PDFString).decodeText()).toBe('An old description');
      expect(host.get(NINJA_ALT_BEFORE_JOIN)).toBeUndefined();
    });

    it('does not join a host the image extractor reads as decorative (/Placement /Artifact, alone or in an /A array)', async () => {
      for (const asArray of [false, true]) {
        const { doc, content, flowParentRef, figRef } = await withImageFigure(lines(120, 420, 150));
        const attr = doc.context.obj({ O: PDFName.of('Layout'), Placement: PDFName.of('Artifact') });
        const host = doc.context.lookup(figRef, PDFDict);
        host.set(PDFName.of('A'), asArray ? doc.context.obj([doc.context.obj({ O: PDFName.of('Layout') }), doc.context.register(attr)]) : attr);
        const result = apply(doc, content);
        expect(result.success).toBe(true);
        expect(result.after).toContain('1 real /Figure');
        expect(kidsOf(doc, flowParentRef)).toHaveLength(4);
        expect(host.get(PDFName.of('K'))).toBeInstanceOf(PDFNumber);
      }
    });

    it('hostDeclinesFragmentJoin: decorative, empty-alt and /ActualText hosts decline; /Alt-only and no-alt hosts take it', async () => {
      const doc = await PDFDocument.create();
      const fig = (extra: Record<string, unknown>) => doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Figure'), ...extra }) as PDFDict;
      expect(hostDeclinesFragmentJoin(fig({}))).toBe(false);
      expect(hostDeclinesFragmentJoin(fig({ Alt: PDFString.of('A photo') }))).toBe(false);
      expect(hostDeclinesFragmentJoin(fig({ Alt: PDFString.of('  ') }))).toBe(true);
      expect(hostDeclinesFragmentJoin(fig({ ActualText: PDFString.of('Text') }))).toBe(true);
      expect(hostDeclinesFragmentJoin(fig({ ActualText: PDFString.of('') }))).toBe(true);
      expect(hostDeclinesFragmentJoin(fig({ A: doc.context.obj({ O: PDFName.of('Layout'), Placement: PDFName.of('Artifact') }) }))).toBe(true);
    });

    it('hostDeclinesFragmentJoin: an indirect empty /Alt declines, after a save and reload, as a direct one does', async () => {
      const doc = await PDFDocument.create();
      const figRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Figure'), Alt: doc.context.register(PDFString.of('')) }));
      const reloaded = await PDFDocument.load(await doc.save());
      const fig = reloaded.context.lookup(figRef, PDFDict);
      expect(fig.get(PDFName.of('Alt'))).toBeInstanceOf(PDFRef);
      expect(hostDeclinesFragmentJoin(fig)).toBe(true);
    });

    it('sends the host back to alt review on a join, keeping its old /Alt aside', async () => {
      const { doc, content, figRef } = await withImageFigure(lines(120, 420, 150), image, 'An old description');
      expect(apply(doc, content).success).toBe(true);
      const host = doc.context.lookup(figRef, PDFDict);
      expect(host.get(PDFName.of('Alt'))).toBeUndefined();
      expect((host.get(NINJA_ALT_BEFORE_JOIN) as PDFString).decodeText()).toBe('An old description');
    });

    it('marks a joined host, so drafting renders the whole Figure; a fragment of its own leaves the image Figure unmarked', async () => {
      const joined = await withImageFigure(lines(120, 420, 150));
      expect(apply(joined.doc, joined.content).success).toBe(true);
      expect(figureHasJoinedFragment(joined.doc.context.lookup(joined.figRef, PDFDict))).toBe(true);

      const apart = await withImageFigure(lines(350, 100, 150));
      expect(apply(apart.doc, apart.content).success).toBe(true);
      expect(figureHasJoinedFragment(apart.doc.context.lookup(apart.figRef, PDFDict))).toBe(false);
    });

    it('a failed join leaves the host as it was: no MCID added, its /Alt back, no join mark', async () => {
      const { doc, content, figRef } = await withImageFigure(lines(120, 420, 150), image, 'An old description');
      const spy = vi.spyOn(pdfStructureWriterService as unknown as { extendParentTree: () => void }, 'extendParentTree').mockImplementation(() => {
        throw new Error('parent tree write failed');
      });
      try {
        expect(apply(doc, content).success).toBe(false);
      } finally {
        spy.mockRestore();
      }
      const host = doc.context.lookup(figRef, PDFDict);
      expect(host.get(PDFName.of('K'))).toBeInstanceOf(PDFNumber);
      expect((host.get(PDFName.of('Alt')) as PDFString).decodeText()).toBe('An old description');
      expect(host.get(NINJA_ALT_BEFORE_JOIN)).toBeUndefined();
      expect(host.get(NINJA_FRAGMENT_JOINED)).toBeUndefined();
      expect(decodePageContent(doc, 1)!).not.toContain('MCID 3');
    });
  });
});
