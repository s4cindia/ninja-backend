/**
 * Path-only Figures the path-only classifier calls decorative become
 * Artifacts: classifyPathOnlyFigure (the page reader) and
 * artifactDecorativePathOnlyFigures (the per-round sweep), on synthetic
 * one-page documents.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFArray, PDFRef, PDFDict, PDFNumber } from 'pdf-lib';
import { classifyPathOnlyFigure, classifyPathOnlyContentRange, readPathOnlyPage } from '../../../../src/services/pdf/path-only-figure-classifier';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { parentTreePageArray } from '../../../../src/services/pdf/struct-parent-tree';

const BODY_LINES = [0, 1, 2, 3, 4, 5]
  .map((i) => `BT /F1 10 Tf 50 ${400 - i * 14} Td (${'A'.repeat(40)}) Tj ET`)
  .join('\n');

type El = { role: string; mcid: number; actualText?: boolean };

/** One page; `els` become Document kids in order, each owning one MCID, with a ParentTree for the page. */
async function buildDoc(content: string, els: El[]): Promise<{ doc: PDFDocument; refs: PDFRef[] }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  writePageContent(doc, 1, content);
  page.node.set(PDFName.of('StructParents'), PDFNumber.of(0));
  const refs = els.map((e) => {
    const d = doc.context.obj({ S: PDFName.of(e.role), K: e.mcid, Pg: page.ref }) as PDFDict;
    if (e.actualText) d.set(PDFName.of('ActualText'), doc.context.obj('x'));
    return doc.context.register(d);
  });
  const docRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj(refs) }));
  for (const r of refs) (doc.context.lookup(r) as PDFDict).set(PDFName.of('P'), docRef);
  const byMcid: PDFRef[] = [];
  els.forEach((e, i) => { byMcid[e.mcid] = refs[i]; });
  const parentTree = doc.context.obj({ Nums: [0, doc.context.obj(byMcid)] });
  const root = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: docRef, ParentTree: parentTree }));
  (doc.context.lookup(docRef) as PDFDict).set(PDFName.of('P'), root);
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  return { doc, refs };
}

const inKids = (doc: PDFDocument, ref: PDFRef): boolean => {
  const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef) as PDFDict;
  const docEl = doc.context.lookup(root.get(PDFName.of('K')) as PDFRef) as PDFDict;
  return (docEl.get(PDFName.of('K')) as PDFArray).asArray().some((k) => k instanceof PDFRef && k.objectNumber === ref.objectNumber);
};

// Heading at y 704; an icon beside it (MCID 1); body prose (MCID 2) sets the body size to 10.
const ICON_PAGE = [
  '/H1 <</MCID 0>> BDC BT /F1 16 Tf 80 704 Td (BBBBBBBB) Tj ET EMC',
  '/Figure <</MCID 1>> BDC 50 700 20 20 re f EMC',
  `/P <</MCID 2>> BDC\n${BODY_LINES}\nEMC`,
].join('\n');
const ICON_ELS: El[] = [{ role: 'H1', mcid: 0 }, { role: 'Figure', mcid: 1 }, { role: 'P', mcid: 2 }];

// A box with short labels on it (MCID 1 is the drawing, MCID 3 the labels).
const DIAGRAM_PAGE = [
  `/P <</MCID 0>> BDC\n${BODY_LINES}\nEMC`,
  '/Figure <</MCID 1>> BDC 100 500 200 150 re S 120 520 m 280 630 l S EMC',
  '/P <</MCID 3>> BDC BT /F1 8 Tf 130 560 Td (CC) Tj ET BT /F1 8 Tf 200 600 Td (DDD) Tj ET EMC',
].join('\n');
const DIAGRAM_ELS: El[] = [{ role: 'P', mcid: 0 }, { role: 'Figure', mcid: 1 }, { role: 'P', mcid: 3 }];

describe('classifyPathOnlyFigure', () => {
  it('an icon beside a heading is decorative (icon)', async () => {
    const { doc, refs } = await buildDoc(ICON_PAGE, ICON_ELS);
    expect(classifyPathOnlyFigure(doc, refs[1])).toMatchObject({ decorative: true, kind: 'icon' });
  });

  it('a box with labels on it is a drawing', async () => {
    const { doc, refs } = await buildDoc(DIAGRAM_PAGE, DIAGRAM_ELS);
    const v = classifyPathOnlyFigure(doc, refs[1]);
    expect(v?.decorative).toBe(false);
    expect(v?.clusters[0].signals).toContain('labels');
  });

  it('is null for a Figure with an image or text of its own, and for a non-Figure', async () => {
    const content = '/Figure <</MCID 0>> BDC /Im0 Do 10 10 5 5 re f EMC\n/Figure <</MCID 1>> BDC BT /F1 10 Tf 50 50 Td (EE) Tj ET 10 40 5 5 re f EMC';
    const { doc, refs } = await buildDoc(content, [{ role: 'Figure', mcid: 0 }, { role: 'Figure', mcid: 1 }]);
    expect(classifyPathOnlyFigure(doc, refs[0])).toBeNull();
    expect(classifyPathOnlyFigure(doc, refs[1])).toBeNull();
    const { doc: d2, refs: r2 } = await buildDoc(ICON_PAGE, ICON_ELS);
    expect(classifyPathOnlyFigure(d2, r2[0])).toBeNull();
  });

  it('reads a named property list MCID (/Figure /MC0 BDC)', async () => {
    const content = ICON_PAGE.replace('/Figure <</MCID 1>> BDC', '/Figure /MC0 BDC');
    const { doc, refs } = await buildDoc(content, ICON_ELS);
    const page = doc.getPage(0).node;
    page.set(PDFName.of('Resources'), doc.context.obj({ Properties: { MC0: { MCID: 1 } } }));
    expect(classifyPathOnlyFigure(doc, refs[1])).toMatchObject({ decorative: true, kind: 'icon' });
  });

  it('classifies an untagged content range (the /PlacedPDF and Artifact-span callers)', async () => {
    const content = [
      '/H1 <</MCID 0>> BDC BT /F1 16 Tf 80 704 Td (BBBBBBBB) Tj ET EMC',
      '/PlacedPDF BMC 50 700 20 20 re f EMC',
      `/P <</MCID 2>> BDC\n${BODY_LINES}\nEMC`,
    ].join('\n');
    const { doc } = await buildDoc(content, [{ role: 'H1', mcid: 0 }, { role: 'P', mcid: 2 }]);
    const start = content.indexOf('/PlacedPDF BMC') + '/PlacedPDF BMC'.length;
    const end = content.indexOf('EMC', start);
    const page = readPathOnlyPage(doc, 1)!;
    expect(classifyPathOnlyContentRange(doc, 1, { start, end }, { page })).toMatchObject({ decorative: true, kind: 'icon' });
  });
});

describe('a Figure or block whose only art is nested /Artifact', () => {
  // Its own painted content is inside an /Artifact sequence, plus a path that paints no box (a clip).
  const nested = (art: string) => `/Artifact BMC ${art} EMC 0 0 m n`;

  it('an icon beside a heading is decorative', async () => {
    const content = ICON_PAGE.replace('50 700 20 20 re f', nested('50 700 20 20 re f'));
    const { doc, refs } = await buildDoc(content, ICON_ELS);
    expect(classifyPathOnlyFigure(doc, refs[1])).toMatchObject({ decorative: true, kind: 'icon' });
    const results = pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc);
    expect(results.map((r) => [r.success, r.pathOnlyArtifacts])).toEqual([[true, { icon: 1 }]]);
    expect(inKids(doc, refs[1])).toBe(false);
  });

  it('a frame around an image Figure, in an untagged block, is decorative (frame-image)', async () => {
    const content = [
      '/Figure <</MCID 0>> BDC q 200 0 0 200 100 300 cm /Im0 Do Q EMC',
      `/PlacedPDF BMC ${nested('90 290 220 220 re S')} EMC`,
      `/P <</MCID 2>> BDC\n${BODY_LINES}\nEMC`,
    ].join('\n');
    const { doc } = await buildDoc(content, [{ role: 'Figure', mcid: 0 }, { role: 'P', mcid: 2 }]);
    const start = content.indexOf('/PlacedPDF BMC') + '/PlacedPDF BMC'.length;
    const end = content.lastIndexOf('EMC', content.indexOf('/P <</MCID 2>>'));
    expect(classifyPathOnlyContentRange(doc, 1, { start, end }, { skipArtifacts: true })).toMatchObject({ decorative: true, kind: 'frame-image' });
  });

  it('a labelled drawing is kept', async () => {
    const content = DIAGRAM_PAGE.replace('100 500 200 150 re S 120 520 m 280 630 l S', nested('100 500 200 150 re S 120 520 m 280 630 l S'));
    const { doc, refs } = await buildDoc(content, DIAGRAM_ELS);
    const v = classifyPathOnlyFigure(doc, refs[1]);
    expect(v?.decorative).toBe(false);
    expect(v?.clusters[0].signals).toContain('labels');
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc)).toEqual([]);
  });
});

describe('replacement text in marked-content properties is never decoration', () => {
  const expectKept = async (content: string, setup?: (doc: PDFDocument) => void, kept = '/ActualText') => {
    const { doc, refs } = await buildDoc(content, ICON_ELS);
    setup?.(doc);
    expect(classifyPathOnlyFigure(doc, refs[1])).toBeNull();
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc)).toEqual([]);
    expect(inKids(doc, refs[1])).toBe(true);
    expect(decodePageContent(doc, 1)!).toContain(kept);
  };

  it('on the Figure\'s own opener', async () => {
    await expectKept(ICON_PAGE.replace('/Figure <</MCID 1>> BDC', '/Figure <</MCID 1 /ActualText (Z)>> BDC'));
  });

  it('on a span nested inside the Figure', async () => {
    await expectKept(ICON_PAGE.replace('50 700 20 20 re f', '/Span <</ActualText (Z)>> BDC 50 700 20 20 re f EMC'));
  });

  it('through a named property list', async () => {
    await expectKept(ICON_PAGE.replace('/Figure <</MCID 1>> BDC', '/Figure /MC0 BDC'), (doc) => {
      doc.getPage(0).node.set(PDFName.of('Resources'), doc.context.obj({ Properties: { MC0: { MCID: 1, ActualText: 'Z' } } }));
    }, '/Figure /MC0 BDC');
  });
});

describe('content the rule cannot measure keeps the Figure', () => {
  it('a form packaging many strokes counts each stroke, so it stays a drawing', async () => {
    const strokes = Array.from({ length: 45 }, (_, k) => `${2 * k} 0 m ${2 * k} 10 l S`).join(' ');
    const content = ICON_PAGE.replace('50 700 20 20 re f', 'q 1 0 0 1 50 600 cm /Fm0 Do Q');
    const { doc, refs } = await buildDoc(content, ICON_ELS);
    const form = doc.context.register(doc.context.stream(strokes, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 88, 10] }));
    doc.getPage(0).node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Fm0: form } }));
    const v = classifyPathOnlyFigure(doc, refs[1]);
    expect(v?.decorative).toBe(false);
    expect(v?.clusters[0]).toMatchObject({ paths: 45, signals: expect.arrayContaining(['many-paths']) });
  });

  it('a shading beside a rule is not path-only', async () => {
    const content = ICON_PAGE.replace('50 700 20 20 re f', 'q 50 500 200 200 re W n /Sh0 sh Q 50 400 200 1 re f');
    const { doc, refs } = await buildDoc(content, ICON_ELS);
    expect(classifyPathOnlyFigure(doc, refs[1])).toBeNull();
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc)).toEqual([]);
  });

  const formIcon = async (formContent: string, formResources?: Record<string, unknown>) => {
    const { doc, refs } = await buildDoc(ICON_PAGE.replace('50 700 20 20 re f', 'q 1 0 0 1 50 700 cm /Fm0 Do Q'), ICON_ELS);
    const form = doc.context.register(
      doc.context.stream(formContent, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 20, 20], ...(formResources ? { Resources: formResources } : {}) }),
    );
    doc.getPage(0).node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { Fm0: form } }));
    return { doc, refs };
  };

  it('a paths-only form is judged on its paths', async () => {
    const { doc, refs } = await formIcon('0 0 20 20 re f');
    expect(classifyPathOnlyFigure(doc, refs[1])).toMatchObject({ decorative: true, kind: 'icon' });
  });

  it('a form whose paths carry replacement text, inline or through its named property list, is kept', async () => {
    const inline = await formIcon('/Span <</ActualText (Z)>> BDC 0 0 20 20 re f EMC');
    expect(classifyPathOnlyFigure(inline.doc, inline.refs[1])).toBeNull();
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(inline.doc)).toEqual([]);
    const named = await formIcon('/Span /P0 BDC 0 0 20 20 re f EMC', { Properties: { P0: { Alt: 'Z' } } });
    expect(classifyPathOnlyFigure(named.doc, named.refs[1])).toBeNull();
  });

  it('a Figure with a child element carrying replacement text is kept', async () => {
    const content = ['/Figure <</MCID 0>> BDC 50 600 200 2 re f EMC', '/Span <</MCID 1>> BDC 50 560 200 2 re f EMC', `/P <</MCID 2>> BDC\n${BODY_LINES}\nEMC`].join('\n');
    const { doc, refs } = await buildDoc(content, [{ role: 'Figure', mcid: 0 }, { role: 'Span', mcid: 1, actualText: true }, { role: 'P', mcid: 2 }]);
    const fig = doc.context.lookup(refs[0]) as PDFDict;
    fig.set(PDFName.of('K'), doc.context.obj([PDFNumber.of(0), refs[1]]));
    (doc.context.lookup(refs[1]) as PDFDict).set(PDFName.of('P'), refs[0]);
    const before = decodePageContent(doc, 1);
    expect(classifyPathOnlyFigure(doc, refs[0])).toBeNull();
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc)).toEqual([]);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(inKids(doc, refs[0])).toBe(true);
  });

  it('a wide stroke is measured by what it paints, not its points', async () => {
    const { doc, refs } = await buildDoc(ICON_PAGE.replace('50 700 20 20 re f', '100 w 100 500 m 300 500 l S'), ICON_ELS);
    const v = classifyPathOnlyFigure(doc, refs[1]);
    expect(v?.kind).not.toBe('rule');
    expect(v?.clusters[0].box[3] - v!.clusters[0].box[1]).toBe(100);
    // q/Q restores the width: a thin rule after a wide stroke stays a rule.
    const thin = await buildDoc(ICON_PAGE.replace('50 700 20 20 re f', 'q 100 w Q 100 500 m 300 500 l S'), ICON_ELS);
    expect(classifyPathOnlyFigure(thin.doc, thin.refs[1])).toMatchObject({ kind: 'rule' });
  });

  it('a Figure holding an annotation reference (OBJR) is kept', async () => {
    const { doc, refs } = await buildDoc(ICON_PAGE.replace('50 700 20 20 re f', '50 600 200 2 re f'), ICON_ELS);
    const annot = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [50, 600, 250, 602] }));
    const link = doc.context.register(doc.context.obj({ S: 'Link', P: refs[1], K: doc.context.obj({ Type: 'OBJR', Obj: annot, Pg: doc.getPage(0).ref }) }));
    (doc.context.lookup(refs[1]) as PDFDict).set(PDFName.of('K'), doc.context.obj([PDFNumber.of(1), link]));
    expect(classifyPathOnlyFigure(doc, refs[1])).toBeNull();
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc)).toEqual([]);
    expect(inKids(doc, refs[1])).toBe(true);
  });

  it('a path painted with a pattern is not path-only, inline or in a form; a plain colour after it is', async () => {
    const banner = await buildDoc(ICON_PAGE.replace('50 700 20 20 re f', '/Pattern cs /P1 scn 100 500 200 20 re f'), ICON_ELS);
    expect(classifyPathOnlyFigure(banner.doc, banner.refs[1])).toBeNull();
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(banner.doc)).toEqual([]);
    const restored = await buildDoc(ICON_PAGE.replace('50 700 20 20 re f', 'q /Pattern cs /P1 scn Q 0 g 50 700 20 20 re f'), ICON_ELS);
    expect(classifyPathOnlyFigure(restored.doc, restored.refs[1])).toMatchObject({ decorative: true, kind: 'icon' });
    const inForm = await formIcon('/Pattern cs /P1 scn 0 0 20 20 re f');
    expect(classifyPathOnlyFigure(inForm.doc, inForm.refs[1])).toBeNull();
  });

  it('a Figure whose content reference names another stream (/Stm) is never matched to page MCIDs', async () => {
    const { doc, refs } = await buildDoc(ICON_PAGE, ICON_ELS);
    const form = doc.context.register(doc.context.stream('/Figure <</MCID 1>> BDC 0 0 5 5 re f EMC', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 5, 5] }));
    const fig = doc.context.lookup(refs[1]) as PDFDict;
    fig.set(PDFName.of('K'), doc.context.obj({ Type: 'MCR', MCID: 1, Pg: doc.getPage(0).ref, Stm: form }));
    const before = decodePageContent(doc, 1);
    expect(classifyPathOnlyFigure(doc, refs[1])).toBeNull();
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc)).toEqual([]);
    expect(decodePageContent(doc, 1)).toBe(before);
    expect(inKids(doc, refs[1])).toBe(true);
  });

  it('a page with a content stream that does not decode is never read or rewritten', async () => {
    const { doc, refs } = await buildDoc(ICON_PAGE, ICON_ELS);
    const page = doc.getPage(0).node;
    const good = page.get(PDFName.of('Contents'));
    const bad = doc.context.register(doc.context.stream('not deflate data', { Filter: 'FlateDecode' }));
    page.set(PDFName.of('Contents'), doc.context.obj([good, bad] as PDFRef[]));
    expect(classifyPathOnlyFigure(doc, refs[1])).toBeNull();
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc)).toEqual([]);
    expect((page.get(PDFName.of('Contents')) as PDFArray).size()).toBe(2);
    expect(inKids(doc, refs[1])).toBe(true);
  });
});

describe('artifactDecorativePathOnlyFigures', () => {
  it('retags a decorative path-only Figure to /Artifact, removes it from the tree and clears its ParentTree slot', async () => {
    const { doc, refs } = await buildDoc(ICON_PAGE, ICON_ELS);
    const results = pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ success: true, elementId: 'figure_p1_mc1', pathOnlyArtifacts: { icon: 1 } });
    expect(inKids(doc, refs[1])).toBe(false);
    expect(inKids(doc, refs[0])).toBe(true);
    const content = decodePageContent(doc, 1)!;
    expect(content).toContain('/Artifact BMC 50 700 20 20 re f');
    expect(content).toContain('/H1 <</MCID 0>> BDC');
    expect(content).toContain('/P <</MCID 2>> BDC');
    const slots = parentTreePageArray(doc, 1)!;
    expect(slots.get(1)?.toString()).toBe('null');
    expect(slots.get(0)).toBeInstanceOf(PDFRef);
  });

  it('leaves a labelled drawing, and a Figure with /ActualText, as they are', async () => {
    const { doc, refs } = await buildDoc(DIAGRAM_PAGE, DIAGRAM_ELS);
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc)).toEqual([]);
    expect(inKids(doc, refs[1])).toBe(true);
    const { doc: d2, refs: r2 } = await buildDoc(ICON_PAGE, [ICON_ELS[0], { ...ICON_ELS[1], actualText: true }, ICON_ELS[2]]);
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(d2)).toEqual([]);
    expect(inKids(d2, r2[1])).toBe(true);
  });

  it('with elementId, touches only that Figure', async () => {
    const { doc, refs } = await buildDoc(ICON_PAGE, ICON_ELS);
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc, { elementId: 'figure_p1_mc9' })).toEqual([]);
    expect(inKids(doc, refs[1])).toBe(true);
    const r = pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc, { elementId: 'figure_p1_mc1' });
    expect(r.map((x) => x.success)).toEqual([true]);
  });

  it('is a no-op on a second run', async () => {
    const { doc } = await buildDoc(ICON_PAGE, ICON_ELS);
    pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc);
    expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures(doc)).toEqual([]);
  });
});
