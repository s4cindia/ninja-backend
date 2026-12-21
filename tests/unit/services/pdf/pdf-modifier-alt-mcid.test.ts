import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFString, PDFDict, PDFArray, PDFRef, PDFNumber, StandardFonts, decodePDFRawStream, PDFRawStream } from 'pdf-lib';
import { pdfModifierService, isGenericOrPlaceholderAlt } from '../../../../src/services/pdf/pdf-modifier.service';
import { buildStructTreeFromZones } from '../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import type { OrderableZone } from '../../../../src/services/zone-extractor/seam-c/reading-order';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';

// 1×1 PNG (base64 → bytes without Buffer, which isn't in the test tsconfig scope)
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC'),
  (c) => c.charCodeAt(0),
);

function decodeContent(doc: PDFDocument): string {
  const streamObj = doc.context.lookup(doc.getPage(0).node.get(PDFName.of('Contents')));
  const bytes = streamObj instanceof PDFRawStream
    ? decodePDFRawStream(streamObj).decode()
    : (streamObj as unknown as { decode(): Uint8Array }).decode();
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

describe('setAltText — MCID-exact figure targeting', () => {
  it('writes /Alt onto the Figure whose MCID marks the target image', async () => {
    const src = await PDFDocument.create();
    const srcPage = src.addPage([400, 600]);
    const img = await src.embedPng(PNG);
    srcPage.drawImage(img, { x: 100, y: 400, width: 200, height: 100 }); // center (200,450) device
    // save + reload so the image Do is flushed into a real content stream
    const doc = await PDFDocument.load(await src.save());

    // one figure zone covering the image (device band [360,480] ∋ 450; x [80,320] ∋ 200)
    const zones: OrderableZone[] = [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 120 }, zoneType: 'figure' }];
    const built = buildStructTreeFromZones(doc, zones);
    expect(built.elements).toBeGreaterThan(0);

    // the image's XObject name, from the (now MCID-marked) content stream
    const xobj = decodeContent(doc).match(/\/([\w.#+-]+)\s+Do\b/)?.[1];
    expect(xobj).toBeTruthy();

    const res = await pdfModifierService.setAltText(doc, `img_p1_0_${xobj}`, 'A red apple on a table');
    expect(res.success).toBe(true);

    // the Figure StructElem now carries the alt
    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    let figureAlt: string | null = null;
    const walk = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
        const alt = node.get(PDFName.of('Alt'));
        if (alt instanceof PDFString) figureAlt = alt.decodeText();
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(figureAlt).toBe('A red apple on a table');
  });

  /**
   * Real-world regression: Adobe InDesign's /PlacedPDF retagging (PR #748/
   * #749) produces Figures tagged via a direct /OBJR reference, not an
   * MCID binding -- resolveFigureForImage already tries findFigureByObjr
   * as a fallback (added after CodeRabbit caught an MCID-only version as a
   * real regression), but setAltText's own, separate copy of this same
   * lookup never got that fallback added, falling straight through to a
   * positional guess for any OBJR-only Figure. Two Figures, neither MCID-
   * bound, so a wrong (or lucky) positional guess is visible either way.
   */
  it('resolves a Figure tagged via direct /OBJR (no MCID binding) instead of falling through to a positional guess', async () => {
    const src = await PDFDocument.create();
    const srcPage = src.addPage([400, 600]);
    const imgA = await src.embedPng(PNG);
    const imgB = await src.embedPng(PNG);
    srcPage.drawImage(imgA, { x: 50, y: 400, width: 100, height: 100 });
    srcPage.drawImage(imgB, { x: 250, y: 400, width: 100, height: 100 });
    const doc = await PDFDocument.load(await src.save());

    // Read the XObject names straight from /Resources /XObject -- no need
    // to parse the content stream at all (and with two images, pdf-lib may
    // split /Contents across multiple streams, which decodeContent's
    // single-stream helper above doesn't handle). Same /Resources lookup
    // resolveXObjectRef itself uses -- an XObject entry is always stored
    // indirectly by pdf-lib in practice.
    const page = doc.getPage(0);
    const resourcesRaw = page.node.get(PDFName.of('Resources'));
    const resources = (resourcesRaw instanceof PDFRef ? doc.context.lookup(resourcesRaw) : resourcesRaw) as PDFDict;
    const xObjectsRaw = resources.get(PDFName.of('XObject'));
    const xObjects = (xObjectsRaw instanceof PDFRef ? doc.context.lookup(xObjectsRaw) : xObjectsRaw) as PDFDict;
    const xobjNames = xObjects.keys().map((k) => k.decodeText());
    expect(xobjNames.length).toBe(2);
    const [xobjA, xobjB] = xobjNames;
    const xobjARef = xObjects.get(PDFName.of(xobjA)) as PDFRef;
    const xobjBRef = xObjects.get(PDFName.of(xobjB)) as PDFRef;
    expect(xobjARef).toBeInstanceOf(PDFRef);
    expect(xobjBRef).toBeInstanceOf(PDFRef);

    // Two Figures, each tagged via /OBJR only -- no BDC/MCID anywhere in
    // the content stream for either image.
    const makeObjrFigure = (xref: PDFRef) =>
      doc.context.obj({
        S: PDFName.of('Figure'),
        Pg: page.ref,
        K: doc.context.obj({ Type: PDFName.of('OBJR'), Pg: page.ref, Obj: xref }),
      });
    const figARef = doc.context.register(makeObjrFigure(xobjARef));
    const figBRef = doc.context.register(makeObjrFigure(xobjBRef));
    // Tree order [A, B] -- xobjB is invoked exactly once, so its own
    // imageId below is occurrence 0 (see ImageInfo's own doc comment in
    // image-extractor.service.ts: the numeric slot is per-xObjectName
    // occurrence, not a page-wide index), which makes figuresOnPage[0]
    // (the OLD positional fallback) resolve to figA -- the WRONG figure --
    // so this still can't pass by index coincidence: only the real OBJR
    // match (ref identity, not tree position) can correctly land on figB.
    const docNode = doc.context.obj({ S: PDFName.of('Document'), K: [figARef, figBRef] });
    const docRef = doc.context.register(docNode);
    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [docRef] }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);

    const res = await pdfModifierService.setAltText(doc, `img_p1_0_${xobjB}`, 'The second image, OBJR-tagged');
    expect(res.success).toBe(true);

    const altOf = (d: PDFDict): string => {
      const a = d.get(PDFName.of('Alt'));
      return a instanceof PDFString ? a.decodeText() : 'None';
    };
    expect(altOf(doc.context.lookup(figBRef, PDFDict))).toBe('The second image, OBJR-tagged');
    expect(altOf(doc.context.lookup(figARef, PDFDict))).toBe('None'); // untouched -- proves this wasn't a lucky positional-guess hit
  });

  /**
   * resolveFigureForImage is the shared lookup retagDecorativeFigureAsArtifact
   * and figureOwnText both depend on -- but unlike setAltText just above (which
   * has its own, separate figure_p{page}_mc{mcid}/figure_p{page}_{index}
   * branch, added for a real CodeRabbit/Codex finding, see setAltText's own
   * comment), resolveFigureForImage never got that same fix: its only
   * id-parsing path is the img_p{page}_{index}_{xObjectName} regex. A
   * struct-tree-native id from pdf-figure-structtree.validator.ts
   * (figure_p22_mc9, for a Figure with no image XObject at all -- exactly a
   * retagPlacedPdfAsFigure target) doesn't match that regex, doesn't match
   * /img_p(\d+)_(\d+)/ either (no "img_p" substring), so targetPage silently
   * defaults to 1 -- the wrong page unless the figure happens to live there --
   * and the later idMatch check then returns null outright. Any caller gated
   * on a successful resolution (the has-text guard, the PlacedPDF-origin
   * guard) is therefore unreachable for this id shape; a decorative verdict
   * falls through to the generic setAltText(doc, elementId, '') path instead,
   * which *does* resolve this id shape correctly -- so the Figure survives
   * (not reverted to /Artifact) but silently gets marked decorative via an
   * empty /Alt, exactly the outcome both guards exist to prevent.
   */
  async function buildFigureOnPage2(mcid: number): Promise<{ doc: PDFDocument; figureRef: PDFRef }> {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]); // page 1 -- filler, so a wrong page-1 default is visibly wrong
    const page2 = doc.addPage([400, 600]);
    page2.node.set(PDFName.of('StructParents'), doc.context.obj(0));
    writePageContent(doc, 2, `/Figure <</MCID ${mcid}>> BDC\n0 0 m\n10 10 l\n10 0 l\nh\nf\nEMC\n`);

    const figureRef = doc.context.register(
      doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Figure'), Pg: page2.ref, K: mcid }),
    );
    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figureRef] }));
    doc.context.lookup(figureRef, PDFDict).set(PDFName.of('P'), structTreeRootRef);
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);
    const slots = new Array(mcid + 1).fill(null);
    slots[mcid] = figureRef;
    const pageArr = doc.context.obj(slots);
    doc.context.lookup(structTreeRootRef, PDFDict).set(PDFName.of('ParentTree'), doc.context.obj({ Nums: [0, pageArr] }));

    return { doc, figureRef };
  }

  it('resolves a Figure identified by a struct-tree-native id (figure_pN_mcK), the same id shape setAltText already handles', async () => {
    const { doc, figureRef } = await buildFigureOnPage2(9);

    const found = pdfModifierService.resolveFigureForImage(doc, 'figure_p2_mc9');

    expect(found).not.toBeNull();
    expect(found?.get(PDFName.of('S'))?.toString()).toBe('/Figure');
    expect(found).toBe(doc.context.lookup(figureRef, PDFDict));
  });

  it('retagDecorativeFigureAsArtifact resolves the same id shape and can therefore reach its PlacedPDF-origin/has-text guards', async () => {
    const { doc, figureRef } = await buildFigureOnPage2(9);
    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');

    const result = pdfStructureWriterService.retagDecorativeFigureAsArtifact(doc, 'issue-1', 'figure_p2_mc9');

    // An ordinary, unmarked Figure with no drawn text and a single bare MCID
    // -- neither guard applies, so this must actually succeed (not merely
    // "not fail with No Figure element found", which an unresolved id would
    // also satisfy regardless of whether any guard fired).
    expect(result.success).toBe(true);
    // Retagging orphans the struct element (/K and /P removed, dropped from
    // its parent's /K) rather than rewriting its own /S -- the content
    // stream's own BDC tag is what actually becomes /Artifact.
    const figureDict = doc.context.lookup(figureRef, PDFDict);
    expect(figureDict.get(PDFName.of('K'))).toBeUndefined();
    expect(figureDict.get(PDFName.of('P'))).toBeUndefined();
  });

  it('declines a decorative verdict for a struct-tree-native (figure_pN_mcK) Figure marked as PlacedPDF-origin, rather than reverting it', async () => {
    const { doc, figureRef } = await buildFigureOnPage2(9);
    const { pdfStructureWriterService, isDecorativeFigurePlacedPdfOrigin, NINJA_PLACEDPDF_FIGURE_MARK } =
      await import('../../../../src/services/pdf/pdf-structure-writer.service');
    const { PDFBool } = await import('pdf-lib');
    doc.context.lookup(figureRef, PDFDict).set(NINJA_PLACEDPDF_FIGURE_MARK, PDFBool.True);

    const result = pdfStructureWriterService.retagDecorativeFigureAsArtifact(doc, 'issue-1', 'figure_p2_mc9');

    expect(result.success).toBe(false);
    expect(isDecorativeFigurePlacedPdfOrigin(result.error)).toBe(true);
    // Still a /Figure, not reverted to /Artifact.
    expect(doc.context.lookup(figureRef, PDFDict).get(PDFName.of('S'))?.toString()).toBe('/Figure');
  });

  /**
   * Regression for the same class of bug fixed in setTableSummary: found
   * while investigating a real 805-page trial document where some tagged
   * elements have no /Pg anywhere in their own subtree (confirmed genuinely
   * missing tag data, not a search-depth issue). Before this fix,
   * resolveElementPageRef returning nothing made such a Figure invisible to
   * figuresOnPage regardless of its genuine, content-stream-verifiable MCID
   * binding.
   *
   * Uses TWO images so this can't pass by coincidence: with only one figure
   * in the whole document, the OLD code's dangerous global fallback
   * (figures[targetIndex] ?? figures[0]) would also have "succeeded" by
   * grabbing the sole figure regardless of /Pg -- proving nothing about the
   * new MCID fallback specifically. With two, targeting the Pg-stripped one
   * only succeeds (and only touches the right one) if resolvesToPageViaMcid
   * actually worked.
   */
  it('still targets the right Figure via content-stream MCID verification when its /Pg is stripped, leaving the other untouched', async () => {
    const src = await PDFDocument.create();
    const srcPage = src.addPage([400, 600]);
    const imgA = await src.embedPng(PNG);
    const imgB = await src.embedPng(PNG); // distinct XObject despite identical bytes -- pdf-lib doesn't dedupe
    srcPage.drawImage(imgA, { x: 50, y: 400, width: 100, height: 100 });
    srcPage.drawImage(imgB, { x: 250, y: 400, width: 100, height: 100 });
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [
      { pageNumber: 1, bbox: { x: 30, y: 100, w: 140, h: 120 }, zoneType: 'figure' },
      { pageNumber: 1, bbox: { x: 230, y: 100, w: 140, h: 120 }, zoneType: 'figure' },
    ]);

    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    const figures: PDFDict[] = [];
    const findFigures = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Figure') figures.push(node);
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) findFigures(doc.context.lookup(kid));
    };
    findFigures(root);
    expect(figures.length).toBe(2);
    const [figureA, figureB] = figures;
    expect(figureB.get(PDFName.of('Pg'))).toBeDefined(); // sanity: builder set it
    figureB.delete(PDFName.of('Pg'));
    expect(figureB.get(PDFName.of('Pg'))).toBeUndefined();

    // figureB's own bound XObject name, from its own genuine MCID's Do call.
    const mcidB = (figureB.get(PDFName.of('K')) as PDFNumber).asNumber();
    const contentB = decodeContent(doc);
    const doAfterBdc = new RegExp(`<<\\s*/MCID\\s+${mcidB}\\s*>>\\s*BDC[\\s\\S]*?/([\\w.#+-]+)\\s+Do`);
    const xobjB = contentB.match(doAfterBdc)?.[1];
    expect(xobjB).toBeTruthy();

    // Occurrence 0, not 1 -- xobjB is invoked exactly once, so its own
    // numeric slot is its (only) occurrence of that name, not a page-wide
    // index (see ImageInfo's own doc comment in image-extractor.service.ts).
    const res = await pdfModifierService.setAltText(doc, `img_p1_0_${xobjB}`, 'The second image');
    expect(res.success).toBe(true);

    const altA = figureA.get(PDFName.of('Alt'));
    const altB = figureB.get(PDFName.of('Alt'));
    expect(altB instanceof PDFString && altB.decodeText()).toBe('The second image');
    expect(altA instanceof PDFString ? altA.decodeText() : undefined).toBeUndefined(); // untouched
  });

  /**
   * Regression for the dangerous global fallback removed from setAltText
   * (figuresOnPage[0] ?? figures[targetIndex] ?? figures[0]) -- mirrors the
   * identical bug already fixed in setTableSummary. A wrong page/index that
   * can't be resolved via /Pg or MCID must fail honestly, not silently
   * write alt text onto some other, unrelated image.
   */
  it('fails honestly instead of guessing a different image when the target page has none', async () => {
    const src = await PDFDocument.create();
    const srcPage = src.addPage([400, 600]);
    src.addPage([400, 600]); // page 2 — no figure at all
    const img = await src.embedPng(PNG);
    srcPage.drawImage(img, { x: 100, y: 400, width: 200, height: 100 });
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 120 }, zoneType: 'figure' }]);

    // Old code's last-resort fallback (figures[targetIndex] ?? figures[0])
    // would have silently written page 1's figure instead. Must fail now.
    const res = await pdfModifierService.setAltText(doc, 'img_p2_0_whatever', 'wrong page');
    expect(res.success).toBe(false);

    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    let figureAlt: string | null = null;
    const walk = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
        const alt = node.get(PDFName.of('Alt'));
        if (alt instanceof PDFString) figureAlt = alt.decodeText();
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(figureAlt).toBeNull(); // the real figure on page 1 was left alone
  });

  /**
   * Regression coverage for the struct-tree-native id format
   * pdf-figure-structtree.validator.ts emits ("figure_p{page}_mc{mcid}") --
   * bypasses the image/xObject-name matching entirely, mirroring
   * setActualText's identical mc-vs-idx branching for
   * formula_p{page}_mc{mcid}. This id names the exact Figure by its own
   * MCID directly, with no image or XObject involved at all (the whole
   * point: a Figure with no discoverable image, e.g. a vector-drawn or
   * bare-MCID marked-content-only glyph).
   */
  it('writes /Alt onto a Figure via the struct-tree-native figure_p{page}_mc{mcid} id, with no image involved at all', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('X', { x: 100, y: 450, size: 14, font }); // a bare glyph (e.g. a rasterized "X-bar" symbol in real documents), no image XObject
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'figure' }]);

    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    let mcid: number | undefined;
    const findMcid = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
        const k = node.get(PDFName.of('K'));
        if (k instanceof PDFNumber) mcid = k.asNumber();
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) findMcid(doc.context.lookup(kid));
    };
    findMcid(root);
    expect(mcid).toBeDefined();

    const res = await pdfModifierService.setAltText(doc, `figure_p1_mc${mcid}`, 'X-bar, the sample mean symbol');
    expect(res.success).toBe(true);

    let figureAlt: string | null = null;
    const walk = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
        const alt = node.get(PDFName.of('Alt'));
        if (alt instanceof PDFString) figureAlt = alt.decodeText();
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(figureAlt).toBe('X-bar, the sample mean symbol');
  });

  it('picks the right Figure by MCID (struct-tree-native id) when several share a page, leaving the other untouched', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('mu', { x: 100, y: 450, size: 14, font });
    page.drawText('sigma', { x: 100, y: 200, size: 14, font });
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [
      { pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'figure' },
      { pageNumber: 1, bbox: { x: 80, y: 370, w: 240, h: 60 }, zoneType: 'figure' },
    ]);

    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    const figureMcids: number[] = [];
    const findMcids = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
        const k = node.get(PDFName.of('K'));
        if (k instanceof PDFNumber) figureMcids.push(k.asNumber());
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) findMcids(doc.context.lookup(kid));
    };
    findMcids(root);
    expect(figureMcids.length).toBe(2);
    const [firstMcid, secondMcid] = figureMcids;

    const res = await pdfModifierService.setAltText(doc, `figure_p1_mc${secondMcid}`, 'sigma, standard deviation');
    expect(res.success).toBe(true);

    const altsByMcid = new Map<number, string>();
    const walk = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
        const k = node.get(PDFName.of('K'));
        const a = node.get(PDFName.of('Alt'));
        if (k instanceof PDFNumber) altsByMcid.set(k.asNumber(), a instanceof PDFString ? a.decodeText() : 'None');
      }
      const kk = node.get(PDFName.of('K'));
      const kids = kk instanceof PDFArray ? kk.asArray() : [kk];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(altsByMcid.get(secondMcid)).toBe('sigma, standard deviation');
    expect(altsByMcid.get(firstMcid)).toBe('None');
  });

  it('fails instead of guessing when the struct-tree-native MCID does not match any Figure on the page', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('mu', { x: 100, y: 450, size: 14, font });
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'figure' }]);

    const res = await pdfModifierService.setAltText(doc, 'figure_p1_mc99', 'wrong reading');
    expect(res.success).toBe(false);

    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    let figureAlt: string | null = null;
    const walk = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
        const alt = node.get(PDFName.of('Alt'));
        if (alt instanceof PDFString) figureAlt = alt.decodeText();
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(figureAlt).toBeNull();
  });

  /**
   * CodeRabbit/Codex finding, confirmed real: the positional fallback id
   * pdf-figure-structtree.validator.ts emits when it can't resolve an MCID
   * ("figure_p{page}_{index}") wasn't recognized by setAltText's mc-only
   * regex at all -- it fell through to the unrelated img_p{page}_{index}
   * regex below, which ALSO doesn't match "figure_p...", silently
   * defaulting to page 1/index 0 and potentially overwriting an unrelated
   * Figure's /Alt while still reporting success.
   */
  it('writes /Alt via the struct-tree-native positional id (figure_p{page}_{index}), not just the MCID form', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('mu', { x: 100, y: 450, size: 14, font });
    page.drawText('sigma', { x: 100, y: 200, size: 14, font });
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [
      { pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'figure' },
      { pageNumber: 1, bbox: { x: 80, y: 370, w: 240, h: 60 }, zoneType: 'figure' },
    ]);

    // Strip the MCID binding from both Figures so only positional targeting
    // can work — reproduces exactly the shape the validator's own
    // positional fallback exists for (a Figure with no resolvable MCID).
    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    const figures: PDFDict[] = [];
    const findFigures = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Figure') figures.push(node);
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) findFigures(doc.context.lookup(kid));
    };
    findFigures(root);
    expect(figures.length).toBe(2);
    for (const f of figures) f.delete(PDFName.of('K'));

    const res = await pdfModifierService.setAltText(doc, 'figure_p1_1', 'sigma, standard deviation');
    expect(res.success).toBe(true);

    const alts = figures.map(f => {
      const a = f.get(PDFName.of('Alt'));
      return a instanceof PDFString ? a.decodeText() : 'None';
    });
    expect(alts[1]).toBe('sigma, standard deviation');
    expect(alts[0]).toBe('None'); // untouched
  });

  it('rejects an unrecognized figure_p-prefixed id rather than falling through to the image-based path and silently defaulting to page 1/index 0', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('mu', { x: 100, y: 450, size: 14, font });
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'figure' }]);

    const res = await pdfModifierService.setAltText(doc, 'figure_pXYZ_totally_wrong', 'should not apply');
    expect(res.success).toBe(false);
    expect(res.error).toContain('does not match the expected');

    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    let figureAlt: string | null = null;
    const walk = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
        const alt = node.get(PDFName.of('Alt'));
        if (alt instanceof PDFString) figureAlt = alt.decodeText();
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(figureAlt).toBeNull(); // the real figure on page 1 was left alone
  });

  it('writes /ActualText onto a Formula element (MCID-exact)', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('E = mc2', { x: 100, y: 450, size: 14, font }); // baseline 450
    const doc = await PDFDocument.load(await src.save());

    // formula zone covering the text (device band [420,480] ∋ 450; x [80,320] ∋ 100)
    buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'formula' }]);

    const res = await pdfModifierService.setActualText(doc, 'formula_p1_mc0', 'E equals m c squared');
    expect(res.success).toBe(true);

    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    let actual: string | null = null;
    const walk = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Formula') {
        const a = node.get(PDFName.of('ActualText'));
        if (a instanceof PDFString) actual = a.decodeText();
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(actual).toBe('E equals m c squared');
  });

  it('picks the right formula by MCID when several share a page, leaving the other untouched', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('E = mc2', { x: 100, y: 450, size: 14, font });
    page.drawText('a2 + b2 = c2', { x: 100, y: 200, size: 14, font });
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [
      { pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'formula' },
      { pageNumber: 1, bbox: { x: 80, y: 370, w: 240, h: 60 }, zoneType: 'formula' },
    ]);

    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    const formulaMcids: number[] = [];
    const findMcids = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Formula') {
        const k = node.get(PDFName.of('K'));
        if (k instanceof PDFNumber) formulaMcids.push(k.asNumber());
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) findMcids(doc.context.lookup(kid));
    };
    findMcids(root);
    expect(formulaMcids.length).toBe(2);
    const [firstMcid, secondMcid] = formulaMcids;

    const res = await pdfModifierService.setActualText(doc, `formula_p1_mc${secondMcid}`, 'a squared plus b squared equals c squared');
    expect(res.success).toBe(true);

    const actualsByMcid = new Map<number, string>();
    const walk = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Formula') {
        const k = node.get(PDFName.of('K'));
        const a = node.get(PDFName.of('ActualText'));
        if (k instanceof PDFNumber) actualsByMcid.set(k.asNumber(), a instanceof PDFString ? a.decodeText() : 'None');
      }
      const kk = node.get(PDFName.of('K'));
      const kids = kk instanceof PDFArray ? kk.asArray() : [kk];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(actualsByMcid.get(secondMcid)).toBe('a squared plus b squared equals c squared');
    expect(actualsByMcid.get(firstMcid)).toBe('None');
  });

  it('fails instead of guessing when the MCID does not match any formula on the page', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('E = mc2', { x: 100, y: 450, size: 14, font });
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'formula' }]);

    // mc99 does not exist — the old code fell back to formulasOnPage[0] and
    // silently wrote to it; this must now fail explicitly instead.
    const res = await pdfModifierService.setActualText(doc, 'formula_p1_mc99', 'wrong reading');
    expect(res.success).toBe(false);

    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    let actual: string | null = null;
    const walk = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Formula') {
        const a = node.get(PDFName.of('ActualText'));
        if (a instanceof PDFString) actual = a.decodeText();
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(actual).toBeNull(); // the real formula on the page was left alone
  });

  it('fails instead of guessing when the target page has no formulas but another page does', async () => {
    const src = await PDFDocument.create();
    const page1 = src.addPage([400, 600]);
    src.addPage([400, 600]); // page 2: no formula zone
    const font = await src.embedFont(StandardFonts.Helvetica);
    page1.drawText('E = mc2', { x: 100, y: 450, size: 14, font });
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'formula' }]);

    // Old code's last-resort fallback (formulas[targetIndex] ?? formulas[0])
    // searched across ALL pages once page 2 came up empty, and would have
    // silently written page 1's formula instead. Must fail explicitly now.
    const res = await pdfModifierService.setActualText(doc, 'formula_p2_mc0', 'wrong page');
    expect(res.success).toBe(false);

    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    let actual: string | null = null;
    const walk = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Formula') {
        const a = node.get(PDFName.of('ActualText'));
        if (a instanceof PDFString) actual = a.decodeText();
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(actual).toBeNull();
  });

  it('fails instead of guessing on an out-of-range positional index', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('E = mc2', { x: 100, y: 450, size: 14, font });
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'formula' }]);

    const res = await pdfModifierService.setActualText(doc, 'formula_p1_5', 'wrong index');
    expect(res.success).toBe(false);
  });

  it('rejects an id that does not match the expected formula id format', async () => {
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('E = mc2', { x: 100, y: 450, size: 14, font });
    const doc = await PDFDocument.load(await src.save());

    // A real structure tree exists, so this exercises the id-format check
    // specifically, not the earlier "no structure tree" bailout.
    buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'formula' }]);

    const res = await pdfModifierService.setActualText(doc, 'not-a-formula-id', 'text');
    expect(res.success).toBe(false);
    expect(res.error).toContain('does not match the expected');
  });

  it('searches a caller-supplied element type instead of Formula when elementTypes is passed', async () => {
    const src = await PDFDocument.create();
    const srcPage = src.addPage([400, 600]);
    const img = await src.embedPng(PNG);
    srcPage.drawImage(img, { x: 100, y: 400, width: 200, height: 100 });
    const doc = await PDFDocument.load(await src.save());

    // Tag as a Figure, not a Formula — the default Formula-only search must
    // fail, while passing elementTypes for Figure must succeed.
    buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 120 }, zoneType: 'figure' }]);

    const defaultSearch = await pdfModifierService.setActualText(doc, 'formula_p1_mc0', 'ignored');
    expect(defaultSearch.success).toBe(false);

    const widened = await pdfModifierService.setActualText(
      doc,
      'formula_p1_mc0',
      'a red apple on a table',
      new Set(['Figure', 'figure']),
    );
    expect(widened.success).toBe(true);

    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    let actual: string | null = null;
    const walk = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
        const a = node.get(PDFName.of('ActualText'));
        if (a instanceof PDFString) actual = a.decodeText();
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) walk(doc.context.lookup(kid));
    };
    walk(root);
    expect(actual).toBe('a red apple on a table');
  });

  /**
   * Regression for the confirmed root cause of "alt text describes
   * completely unrelated content" / S4 Carlisle's "Duplicate figure tags
   * and alt text" defect (T1.pdf): a reused
   * XObject resource -- the SAME embedded image invoked twice on one page,
   * at different positions, a normal and common authoring pattern -- used
   * to make mcidForXObject return only the FIRST invocation's MCID no
   * matter which Figure a caller actually meant, so setAltText could never
   * correctly target the second (or later) placement's own, genuinely
   * different Figure. Hand-builds the real shape a tagged-PDF authoring
   * tool produces for two separately-tagged placements of one reused
   * resource: the identical `/xobj Do` invocation appears twice, each
   * wrapped in its own /Figure MCID span.
   */
  it('resolves the correct Figure for each occurrence of a reused XObject, not always the first', async () => {
    const src = await PDFDocument.create();
    const srcPage = src.addPage([400, 600]);
    const img = await src.embedPng(PNG);
    srcPage.drawImage(img, { x: 50, y: 400, width: 100, height: 100 });
    srcPage.drawImage(img, { x: 250, y: 400, width: 100, height: 100 }); // SAME embedded image, second placement -- pdf-lib reuses the one XObject resource
    const doc = await PDFDocument.load(await src.save());
    const page = doc.getPage(0);

    const xobj = decodePageContent(doc, 1)!.match(/\/([\w.#+-]+)\s+Do\b/)?.[1]!;
    expect(xobj).toBeTruthy();

    writePageContent(
      doc,
      1,
      `/Figure <</MCID 0>> BDC\nq /${xobj} Do Q\nEMC\n` +
      `/Figure <</MCID 1>> BDC\nq /${xobj} Do Q\nEMC\n`,
    );

    const figure0Ref = doc.context.register(doc.context.obj({ Type: 'StructElem', S: 'Figure', Pg: page.ref, K: PDFNumber.of(0) }));
    const figure1Ref = doc.context.register(doc.context.obj({ Type: 'StructElem', S: 'Figure', Pg: page.ref, K: PDFNumber.of(1) }));
    const docElemRef = doc.context.register(doc.context.obj({ Type: 'StructElem', S: 'Document', K: [figure0Ref, figure1Ref] }));
    const structTreeRootRef = doc.context.register(doc.context.obj({ Type: 'StructTreeRoot', K: docElemRef }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), structTreeRootRef);

    const resFirst = await pdfModifierService.setAltText(doc, `img_p1_0_${xobj}`, 'First placement');
    expect(resFirst.success).toBe(true);
    const resSecond = await pdfModifierService.setAltText(doc, `img_p1_1_${xobj}`, 'Second placement');
    expect(resSecond.success).toBe(true);

    const altOf = (ref: PDFRef): string => {
      const d = doc.context.lookup(ref, PDFDict);
      const a = d.get(PDFName.of('Alt'));
      return a instanceof PDFString ? a.decodeText() : 'None';
    };
    // Each occurrence's imageId resolved to its OWN distinct Figure -- not
    // both colliding onto the first one (the pre-fix behavior) and not
    // swapped.
    expect(altOf(figure0Ref)).toBe('First placement');
    expect(altOf(figure1Ref)).toBe('Second placement');
  });

  it('resolves a Table element positionally (by index, not MCID) when several share a page', async () => {
    // Table elements are containers — buildStructTreeFromZones binds the MCID
    // on the nested TD leaf, not the Table itself, so Table can only be
    // targeted by structureElementIndex (formula_p{page}_{index} format),
    // the same way pdf-formula.validator.ts falls back to a positional id
    // for MCID-less Formula elements. This is what the table-as-formula
    // redirect (pdf-table.validator.ts) relies on to become apply-to-pdf.
    const src = await PDFDocument.create();
    const page = src.addPage([400, 600]);
    const font = await src.embedFont(StandardFonts.Helvetica);
    page.drawText('1   2', { x: 100, y: 450, size: 12, font });
    page.drawText('5   6', { x: 100, y: 200, size: 12, font });
    const doc = await PDFDocument.load(await src.save());

    buildStructTreeFromZones(doc, [
      { pageNumber: 1, bbox: { x: 80, y: 430, w: 200, h: 40 }, zoneType: 'table' },
      { pageNumber: 1, bbox: { x: 80, y: 180, w: 200, h: 40 }, zoneType: 'table' },
    ]);

    // struct-tree-builder.ts doesn't stamp /Pg on the Table container itself
    // (only its TD leaf) — real-world tagged PDFs from other authoring tools
    // typically do, so stamp it here to model that realistically.
    const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
    const pageRef = doc.getPage(0).ref;
    const tableDicts: PDFDict[] = [];
    const collectTables = (node: unknown): void => {
      if (!(node instanceof PDFDict)) return;
      if (node.get(PDFName.of('S'))?.toString() === '/Table') {
        node.set(PDFName.of('Pg'), pageRef);
        tableDicts.push(node);
      }
      const k = node.get(PDFName.of('K'));
      const kids = k instanceof PDFArray ? k.asArray() : [k];
      for (const kid of kids) if (kid instanceof PDFRef) collectTables(doc.context.lookup(kid));
    };
    collectTables(root);
    expect(tableDicts.length).toBe(2);

    const res = await pdfModifierService.setActualText(
      doc,
      'table-as-formula_p1_1',
      'the sum from five to six',
      new Set(['Table', 'table']),
    );
    expect(res.success).toBe(true);

    const actualOf = (d: PDFDict): string => {
      const a = d.get(PDFName.of('ActualText'));
      return a instanceof PDFString ? a.decodeText() : 'None';
    };
    expect(actualOf(tableDicts[0])).toBe('None');
    expect(actualOf(tableDicts[1])).toBe('the sum from five to six');
  });

  /**
   * Real incident, 2026-11-29: T3 (T3, 408pp) lost ~100 of its
   * 311 existing (publisher-authored) alt texts -- confirmed via
   * measure.py's source_alt_lost. Root cause: analyzeAltTextImprovement
   * always asked an AI model to "improve" existing alt and always got a
   * replacement back, auto-applied with no check for whether the existing
   * text was already fine. setAltText is the shared backstop every apply
   * path (ai-analysis.service.ts, pdf-ai-analysis.controller.ts) now goes
   * through -- these cover it directly, independent of that generation-side
   * fix, since "whatever the suggestion path" means this guard can't rely
   * on any one caller getting it right.
   */
  // 2026-11-29: deliberately narrow, per explicit review direction -- only
  // empty/whitespace, the four bare words a real figure description would
  // never consist of on its own (image/figure/photo/picture), and
  // filename-like strings count as "safe to auto-overwrite". Anything else,
  // including other generic-sounding words (e.g. "graphic", "icon", "logo"),
  // is treated as real alt and is never replaced -- a false "this is real"
  // (declining to overwrite junk) only costs an unnecessary manual review;
  // a false "this is generic" (auto-replacing real content) loses the
  // publisher's actual words, which is the whole incident this fix exists
  // to close.
  describe('isGenericOrPlaceholderAlt (narrow placeholder list)', () => {
    it('treats empty and whitespace-only text as generic', () => {
      expect(isGenericOrPlaceholderAlt('')).toBe(true);
      expect(isGenericOrPlaceholderAlt('   ')).toBe(true);
      expect(isGenericOrPlaceholderAlt('\n\t')).toBe(true);
    });

    it('treats the four bare generic words as generic, case-insensitively and with an optional trailing period', () => {
      for (const word of ['image', 'figure', 'photo', 'picture']) {
        expect(isGenericOrPlaceholderAlt(word)).toBe(true);
        expect(isGenericOrPlaceholderAlt(word.toUpperCase())).toBe(true);
        expect(isGenericOrPlaceholderAlt(`${word}.`)).toBe(true);
        expect(isGenericOrPlaceholderAlt(`  ${word}  `)).toBe(true);
      }
    });

    it('treats image-filename-like and document-filename-like strings as generic', () => {
      expect(isGenericOrPlaceholderAlt('DSC_0042.jpg')).toBe(true);
      expect(isGenericOrPlaceholderAlt('chart-export.png')).toBe(true);
      expect(isGenericOrPlaceholderAlt('a1b2c3d4-e5f6-7890-abcd-ef1234567890.docx')).toBe(true);
    });

    it('does NOT treat other generic-sounding words as generic -- narrower than a loose denylist on purpose', () => {
      for (const word of ['graphic', 'icon', 'logo', 'img', 'diagram', 'chart']) {
        expect(isGenericOrPlaceholderAlt(word)).toBe(false);
      }
    });

    it('does NOT treat real, descriptive alt text as generic, even when it contains a generic word', () => {
      expect(isGenericOrPlaceholderAlt('Figure 5.2: quarterly revenue by region')).toBe(false);
      expect(isGenericOrPlaceholderAlt('A publisher-written description of the chart')).toBe(false);
      expect(isGenericOrPlaceholderAlt('Image of a red apple on a wooden table')).toBe(false);
    });
  });

  describe('existing-alt-text guard (never silently replace real existing alt)', () => {
    it('declines to overwrite existing non-generic alt text by default, on the struct-tree-native (figure_p_mc) path', async () => {
      const src = await PDFDocument.create();
      const page = src.addPage([400, 600]);
      const font = await src.embedFont(StandardFonts.Helvetica);
      page.drawText('X', { x: 100, y: 450, size: 14, font });
      const doc = await PDFDocument.load(await src.save());

      buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'figure' }]);

      const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
      let figureDict: PDFDict | undefined;
      let mcid: number | undefined;
      const findFigure = (node: unknown): void => {
        if (!(node instanceof PDFDict)) return;
        if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
          figureDict = node;
          const k = node.get(PDFName.of('K'));
          if (k instanceof PDFNumber) mcid = k.asNumber();
        }
        const k = node.get(PDFName.of('K'));
        const kids = k instanceof PDFArray ? k.asArray() : [k];
        for (const kid of kids) if (kid instanceof PDFRef) findFigure(doc.context.lookup(kid));
      };
      findFigure(root);
      expect(figureDict).toBeDefined();
      figureDict!.set(PDFName.of('Alt'), PDFString.of('A publisher-written description of the chart'));

      const res = await pdfModifierService.setAltText(doc, `figure_p1_mc${mcid}`, 'AI improved caption');
      expect(res.success).toBe(false);
      expect(res.error).toContain('declining to overwrite');

      const alt = figureDict!.get(PDFName.of('Alt'));
      expect(alt instanceof PDFString && alt.decodeText()).toBe('A publisher-written description of the chart');
    });

    it('allows the overwrite when allowReplaceExisting is passed', async () => {
      const src = await PDFDocument.create();
      const page = src.addPage([400, 600]);
      const font = await src.embedFont(StandardFonts.Helvetica);
      page.drawText('X', { x: 100, y: 450, size: 14, font });
      const doc = await PDFDocument.load(await src.save());

      buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'figure' }]);

      const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
      let figureDict: PDFDict | undefined;
      let mcid: number | undefined;
      const findFigure = (node: unknown): void => {
        if (!(node instanceof PDFDict)) return;
        if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
          figureDict = node;
          const k = node.get(PDFName.of('K'));
          if (k instanceof PDFNumber) mcid = k.asNumber();
        }
        const k = node.get(PDFName.of('K'));
        const kids = k instanceof PDFArray ? k.asArray() : [k];
        for (const kid of kids) if (kid instanceof PDFRef) findFigure(doc.context.lookup(kid));
      };
      findFigure(root);
      figureDict!.set(PDFName.of('Alt'), PDFString.of('An earlier draft description'));

      const res = await pdfModifierService.setAltText(doc, `figure_p1_mc${mcid}`, 'A better description', { allowReplaceExisting: true });
      expect(res.success).toBe(true);

      const alt = figureDict!.get(PDFName.of('Alt'));
      expect(alt instanceof PDFString && alt.decodeText()).toBe('A better description');
    });

    it('still allows overwriting a bare generic placeholder (e.g. "Image") without allowReplaceExisting', async () => {
      const src = await PDFDocument.create();
      const page = src.addPage([400, 600]);
      const font = await src.embedFont(StandardFonts.Helvetica);
      page.drawText('X', { x: 100, y: 450, size: 14, font });
      const doc = await PDFDocument.load(await src.save());

      buildStructTreeFromZones(doc, [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 60 }, zoneType: 'figure' }]);

      const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
      let figureDict: PDFDict | undefined;
      let mcid: number | undefined;
      const findFigure = (node: unknown): void => {
        if (!(node instanceof PDFDict)) return;
        if (node.get(PDFName.of('S'))?.toString() === '/Figure') {
          figureDict = node;
          const k = node.get(PDFName.of('K'));
          if (k instanceof PDFNumber) mcid = k.asNumber();
        }
        const k = node.get(PDFName.of('K'));
        const kids = k instanceof PDFArray ? k.asArray() : [k];
        for (const kid of kids) if (kid instanceof PDFRef) findFigure(doc.context.lookup(kid));
      };
      findFigure(root);
      figureDict!.set(PDFName.of('Alt'), PDFString.of('Image'));

      const res = await pdfModifierService.setAltText(doc, `figure_p1_mc${mcid}`, 'A real description');
      expect(res.success).toBe(true);

      const alt = figureDict!.get(PDFName.of('Alt'));
      expect(alt instanceof PDFString && alt.decodeText()).toBe('A real description');
    });

    it('declines to overwrite existing non-generic alt text on the img_p (image-based) path too', async () => {
      const src = await PDFDocument.create();
      const srcPage = src.addPage([400, 600]);
      const img = await src.embedPng(PNG);
      srcPage.drawImage(img, { x: 100, y: 400, width: 200, height: 100 });
      const doc = await PDFDocument.load(await src.save());

      const zones: OrderableZone[] = [{ pageNumber: 1, bbox: { x: 80, y: 120, w: 240, h: 120 }, zoneType: 'figure' }];
      buildStructTreeFromZones(doc, zones);
      const xobj = decodeContent(doc).match(/\/([\w.#+-]+)\s+Do\b/)?.[1];
      expect(xobj).toBeTruthy();

      const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot'))) as PDFDict;
      let figureDict: PDFDict | undefined;
      const findFigure = (node: unknown): void => {
        if (!(node instanceof PDFDict)) return;
        if (node.get(PDFName.of('S'))?.toString() === '/Figure') figureDict = node;
        const k = node.get(PDFName.of('K'));
        const kids = k instanceof PDFArray ? k.asArray() : [k];
        for (const kid of kids) if (kid instanceof PDFRef) findFigure(doc.context.lookup(kid));
      };
      findFigure(root);
      figureDict!.set(PDFName.of('Alt'), PDFString.of('A publisher photo caption'));

      const res = await pdfModifierService.setAltText(doc, `img_p1_0_${xobj}`, 'AI improved caption');
      expect(res.success).toBe(false);
      expect(res.error).toContain('declining to overwrite');

      const alt = figureDict!.get(PDFName.of('Alt'));
      expect(alt instanceof PDFString && alt.decodeText()).toBe('A publisher photo caption');
    });
  });
});
