/**
 * The fragment-based link writers: fixLinkMissingAnnotation with matcher
 * fragments (a printed web address, possibly wrapped over several lines,
 * becomes one Link element with one annotation per line) and
 * fixLinkAnnotPlacement (an existing Link element holding only its OBJR is
 * moved to its text -- Matterhorn 28-001). Synthetic pdf-lib fixtures only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFArray, PDFNumber, PDFString } from 'pdf-lib';
import { pdfStructureWriterService, isLinkFixDeclined } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent, mcidSpanFingerprints } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const LINE1 = 'https://example.com/a-rather-';
const LINE2 = 'long/path/item';
const URL = LINE1 + LINE2;

interface Fixture { doc: PDFDocument; pRef: PDFRef; rootRef: PDFRef; docElRef: PDFRef }

/** One page; a Document element holding one /P whose /K is `pK` MCIDs. */
async function buildDoc(content: string, pMcids: number[], tag = 'P'): Promise<Fixture> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  page.node.set(PDFName.of('StructParents'), doc.context.obj(0));
  // A simple (Type1) font: the writer only cuts inside a string when it
  // knows one byte is one glyph.
  const font = doc.context.register(doc.context.obj({ Type: PDFName.of('Font'), Subtype: PDFName.of('Type1'), BaseFont: PDFName.of('Helvetica') }));
  page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: { F1: font } }));
  writePageContent(doc, 1, content.replace(/BT\n/g, 'BT\n/F1 12 Tf\n'));
  const pRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of(tag), Pg: page.ref, K: pMcids }));
  const docElRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Document'), K: [pRef] }));
  doc.context.lookup(pRef, PDFDict).set(PDFName.of('P'), docElRef);
  const rootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [docElRef] }));
  doc.context.lookup(docElRef, PDFDict).set(PDFName.of('P'), rootRef);
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  const pageArr = doc.context.obj(pMcids.map(() => pRef));
  doc.context.lookup(rootRef, PDFDict).set(PDFName.of('ParentTree'), doc.context.obj({ Nums: [0, pageArr] }));
  return { doc, pRef, rootRef, docElRef };
}

/**
 * The auto-tagger shape: an existing URI annotation whose Link element
 * holds only its OBJR and sits at the end of the Document element.
 */
function addObjrOnlyLink(f: Fixture, key = 1, url = URL): { linkRef: PDFRef; annotRef: PDFRef } {
  const { doc } = f;
  const page = doc.getPage(0);
  const annotRef = doc.context.register(doc.context.obj({
    Type: PDFName.of('Annot'), Subtype: PDFName.of('Link'), Rect: [100, 600, 300, 612],
    A: { S: PDFName.of('URI'), URI: PDFString.of(url) }, StructParent: key,
  }));
  const annots = page.node.get(PDFName.of('Annots'));
  page.node.set(PDFName.of('Annots'), doc.context.obj([...(annots instanceof PDFArray ? annots.asArray() : []), annotRef]));
  const objrRef = doc.context.register(doc.context.obj({ Type: PDFName.of('OBJR'), Obj: annotRef, Pg: page.ref }));
  const linkRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Link'), P: f.docElRef, K: [objrRef] }));
  const docEl = doc.context.lookup(f.docElRef, PDFDict);
  docEl.set(PDFName.of('K'), doc.context.obj([...(docEl.get(PDFName.of('K')) as PDFArray).asArray(), linkRef]));
  const pt = doc.context.lookup(f.rootRef, PDFDict).get(PDFName.of('ParentTree')) as PDFDict;
  const nums = (pt.get(PDFName.of('Nums')) as PDFArray).asArray();
  pt.set(PDFName.of('Nums'), doc.context.obj([...nums, PDFNumber.of(key), linkRef]));
  return { linkRef, annotRef };
}

function kids(doc: PDFDocument, ref: PDFRef): unknown[] {
  const k = doc.context.lookup(ref, PDFDict).get(PDFName.of('K'));
  return k instanceof PDFArray ? k.asArray() : k !== undefined ? [k] : [];
}
const refStr = (x: unknown): string => String(x);

function uriIssue(fragments: Array<{ text: string; ordinal?: number; occurrences?: number }>): AuditIssue {
  return {
    id: 'link-completeness-1', source: 'link-completeness-validator', severity: 'minor', code: 'LINK-MISSING-ANNOTATION',
    message: 'm', category: 'links', pageNumber: 1,
    linkCompletenessData: {
      url: URL, confidence: 'auto', reason: 'doi-joined', key: `uri:${URL}#0`,
      fragments: fragments.map((f, i) => ({ text: f.text, ordinal: f.ordinal ?? 0, occurrences: f.occurrences ?? 1, rect: [100, 600 - i * 14, 300, 612 - i * 14] as [number, number, number, number] })),
    },
  } as AuditIssue;
}

/** A whole-MCID plan as the audit makes it: with the spans' fingerprints from the page as it is now. */
function wm(f: Fixture, mcids: number[], chars?: number[], page = 1): NonNullable<AuditIssue['linkPlacementData']> {
  return { mode: 'whole-mcid', mcids, ...(chars && { chars }), spanFingerprints: mcidSpanFingerprints(decodePageContent(f.doc, page)!, mcids) };
}

function placementIssue(annotRef: PDFRef, plan: AuditIssue['linkPlacementData']): AuditIssue {
  return {
    id: 'link-tagging-1', source: 'link-tagging-validator', severity: 'minor', code: 'LINK-ANNOT-READING-ORDER',
    message: 'm', category: 'links', pageNumber: 1,
    linkAnnotRef: { annotIndex: 0, objNum: annotRef.objectNumber, gen: annotRef.generationNumber },
    linkPlacementData: plan,
  } as AuditIssue;
}

const WRAPPED = `/P <</MCID 0>> BDC BT\n[(See ${LINE1})]TJ\n0 -14 Td\n[(${LINE2} for more.)]TJ\nET EMC`;

describe('fixLinkMissingAnnotation with fragments (wrapped address)', () => {
  it('makes one Link element over both lines, with one annotation per line, in the /P', async () => {
    const f = await buildDoc(WRAPPED, [0]);
    const r = pdfStructureWriterService.fixLinkMissingAnnotation(f.doc, uriIssue([{ text: LINE1 }, { text: LINE2 }]));
    expect(r.success).toBe(true);

    const pK = kids(f.doc, f.pRef);
    const linkRef = pK.find((k) => k instanceof PDFRef) as PDFRef;
    expect(pK.filter((k) => k instanceof PDFRef)).toHaveLength(1);
    expect(refStr(pK[0])).toBe('0'); // the original MCID stays first
    expect(refStr(pK[1])).toBe(refStr(linkRef)); // Link right after it, in reading order

    const linkDict = f.doc.context.lookup(linkRef, PDFDict);
    expect(linkDict.get(PDFName.of('P'))?.toString()).toBe(f.pRef.toString());
    const lk = kids(f.doc, linkRef);
    expect(lk.filter((k) => k instanceof PDFNumber)).toHaveLength(2); // both lines' text
    expect(lk.filter((k) => k instanceof PDFRef)).toHaveLength(2); // two OBJRs

    const annots = f.doc.context.lookup(f.doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray);
    expect(annots.size()).toBe(2);
    for (const a of annots.asArray()) {
      const d = f.doc.context.lookup(a as PDFRef, PDFDict);
      const action = d.get(PDFName.of('A')) as PDFDict;
      expect((action.get(PDFName.of('URI')) as PDFString).decodeText()).toBe(URL);
      expect(d.get(PDFName.of('StructParent'))).toBeInstanceOf(PDFNumber);
    }
    expect(f.doc.getPage(0).node.get(PDFName.of('Tabs'))?.toString()).toBe('/S');

    // The text is now inside Link spans, and nothing was lost.
    const out = decodePageContent(f.doc, 1)!;
    expect(out.match(/\/Link <<\/MCID \d+>> BDC/g)).toHaveLength(2);
    expect(out).toContain(LINE2);
  });

  it('declines, leaving the page untouched, when the text appears a different number of times than the audit saw', async () => {
    const f = await buildDoc(WRAPPED, [0]);
    const before = decodePageContent(f.doc, 1);
    const r = pdfStructureWriterService.fixLinkMissingAnnotation(f.doc, uriIssue([{ text: LINE1, occurrences: 2 }, { text: LINE2 }]));
    expect(r.success).toBe(false);
    expect(r.declined).toBe(true);
    expect(isLinkFixDeclined(r.error)).toBe(true);
    expect(decodePageContent(f.doc, 1)).toBe(before);
    expect(f.doc.getPage(0).node.get(PDFName.of('Annots'))).toBeUndefined();
    expect(kids(f.doc, f.pRef).map(refStr)).toEqual(['0']);
  });

  it('rolls back the first line when the second line is in a different structure element', async () => {
    const content = `/P <</MCID 0>> BDC BT\n[(See ${LINE1})]TJ\nET EMC\n/P <</MCID 1>> BDC BT\n0 -14 Td\n[(${LINE2} for more.)]TJ\nET EMC`;
    const f = await buildDoc(content, [0]);
    // A second /P owning MCID 1.
    const p2 = f.doc.context.register(f.doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), P: f.docElRef, Pg: f.doc.getPage(0).ref, K: [1] }));
    const docEl = f.doc.context.lookup(f.docElRef, PDFDict);
    docEl.set(PDFName.of('K'), f.doc.context.obj([f.pRef, p2]));
    const pt = f.doc.context.lookup(f.rootRef, PDFDict).get(PDFName.of('ParentTree')) as PDFDict;
    pt.set(PDFName.of('Nums'), f.doc.context.obj([0, f.doc.context.obj([f.pRef, p2])]));
    const before = decodePageContent(f.doc, 1);

    const r = pdfStructureWriterService.fixLinkMissingAnnotation(f.doc, uriIssue([{ text: LINE1 }, { text: LINE2 }]));
    expect(r.success).toBe(false);
    expect(r.declined).toBe(true);
    expect(decodePageContent(f.doc, 1)).toBe(before);
    expect(kids(f.doc, f.pRef).map(refStr)).toEqual(['0']);
    expect(kids(f.doc, p2).map(refStr)).toEqual(['1']);
    // ParentTree page array trimmed back: no trailing slots left behind.
    const ptArr = f.doc.context.lookup((pt.get(PDFName.of('Nums')) as PDFArray).get(1), PDFArray);
    expect(ptArr.size()).toBe(2);
  });
});

describe('fixLinkAnnotPlacement (Link element holding only its OBJR)', () => {
  it('splice: moves the existing Link element out of the Document element and into the /P, around its text', async () => {
    const content = `/P <</MCID 0>> BDC BT\n[(See ${URL} for more.)]TJ\nET EMC`;
    const f = await buildDoc(content, [0]);
    const { linkRef, annotRef } = addObjrOnlyLink(f);

    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(annotRef, {
      mode: 'splice', fragments: [{ text: URL, mcid: 0, ordinal: 0, occurrences: 1 }],
    }));
    expect(r.success).toBe(true);

    expect(kids(f.doc, f.docElRef).map(refStr)).toEqual([refStr(f.pRef)]); // detached from the Document element
    const pK = kids(f.doc, f.pRef).map(refStr);
    expect(pK.filter((k) => k === refStr(linkRef))).toHaveLength(1);
    expect(pK[1]).toBe(refStr(linkRef));
    const linkDict = f.doc.context.lookup(linkRef, PDFDict);
    expect(linkDict.get(PDFName.of('P'))?.toString()).toBe(f.pRef.toString());
    const lk = kids(f.doc, linkRef);
    expect(lk[0]).toBeInstanceOf(PDFNumber); // the text first
    expect(lk[lk.length - 1]).toBeInstanceOf(PDFRef); // the same OBJR kept
    // The existing annotation is untouched; no new one is made.
    expect(f.doc.context.lookup(f.doc.getPage(0).node.get(PDFName.of('Annots')), PDFArray).size()).toBe(1);
  });

  it('whole-mcid: the link text MCID moves into the Link element, which takes its place; the ParentTree re-points', async () => {
    const content = `/P <</MCID 0>> BDC BT\n[(See )]TJ\nET EMC\n/P <</MCID 1>> BDC BT\n[(${URL})]TJ\nET EMC\n/P <</MCID 2>> BDC BT\n[( for more.)]TJ\nET EMC`;
    const f = await buildDoc(content, [0, 1, 2]);
    const { linkRef, annotRef } = addObjrOnlyLink(f);
    const before = decodePageContent(f.doc, 1);

    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(annotRef, wm(f, [1])));
    expect(r.success).toBe(true);
    expect(decodePageContent(f.doc, 1)).toBe(before); // no content-stream change
    expect(kids(f.doc, f.pRef).map(refStr)).toEqual(['0', refStr(linkRef), '2']);
    expect(kids(f.doc, linkRef).map(refStr)[0]).toBe('1');
    expect(kids(f.doc, f.docElRef).map(refStr)).toEqual([refStr(f.pRef)]);
    const pt = f.doc.context.lookup(f.rootRef, PDFDict).get(PDFName.of('ParentTree')) as PDFDict;
    const pageArr = f.doc.context.lookup((pt.get(PDFName.of('Nums')) as PDFArray).get(1), PDFArray);
    expect(refStr(pageArr.get(1))).toBe(refStr(linkRef));
    expect(refStr(pageArr.get(0))).toBe(refStr(f.pRef));
  });

  it('whole-mcid: declines without changes when the MCIDs are not adjacent in their element', async () => {
    const content = `/P <</MCID 0>> BDC BT\n[(a)]TJ\nET EMC\n/P <</MCID 1>> BDC BT\n[(b)]TJ\nET EMC\n/P <</MCID 2>> BDC BT\n[(c)]TJ\nET EMC`;
    const f = await buildDoc(content, [0, 1, 2]);
    const { linkRef, annotRef } = addObjrOnlyLink(f);
    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(annotRef, wm(f, [0, 2])));
    expect(r.success).toBe(false);
    expect(r.declined).toBe(true);
    expect(kids(f.doc, f.pRef).map(refStr)).toEqual(['0', '1', '2']);
    expect(kids(f.doc, f.docElRef).map(refStr)).toEqual([refStr(f.pRef), refStr(linkRef)]);
  });

  it('declines a plan the audit could not make, as a no-op decline', async () => {
    const f = await buildDoc(`/P <</MCID 0>> BDC BT\n[(x)]TJ\nET EMC`, [0]);
    const { annotRef } = addObjrOnlyLink(f);
    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(annotRef, { mode: 'decline', reason: 'text-in-artifact' }));
    expect(r.success).toBe(false);
    expect(isLinkFixDeclined(r.error)).toBe(true);
    expect(r.error).toContain('text-in-artifact');
  });
});

const THREE = `/P <</MCID 0>> BDC BT\n[(See )]TJ\nET EMC\n/P <</MCID 1>> BDC BT\n[(${URL})]TJ\nET EMC\n/P <</MCID 2>> BDC BT\n[( for more.)]TJ\nET EMC`;
const parentTreePageArr = (f: Fixture): PDFArray => {
  const pt = f.doc.context.lookup(f.rootRef, PDFDict).get(PDFName.of('ParentTree')) as PDFDict;
  return f.doc.context.lookup((pt.get(PDFName.of('Nums')) as PDFArray).get(1), PDFArray);
};

describe('fixLinkAnnotPlacement: contents entries and shared text', () => {
  it('a contents entry (TOCI) the splice cannot cut declines; the whole entry is never taken instead', async () => {
    const f = await buildDoc(`/TOCI <</MCID 0>> BDC BT\n[(Chapter one)]TJ\n200 0 Td\n[(7)]TJ\nET EMC`, [0], 'TOCI');
    const { linkRef, annotRef } = addObjrOnlyLink(f);
    // occurrences: 2 makes the text splice decline, as a mis-cut entry would.
    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(annotRef, {
      mode: 'splice', fragments: [{ text: 'Chapter one', mcid: 0, ordinal: 0, occurrences: 2 }],
    }));
    expect(r.declined).toBe(true);
    expect(kids(f.doc, f.pRef).map(refStr)).toEqual(['0']);
    expect(kids(f.doc, f.docElRef).map(refStr)).toEqual([refStr(f.pRef), refStr(linkRef)]);
  });

  it('a second annotation over text already in a Link element declines, even with the same target (no automatic join)', async () => {
    const f = await buildDoc(THREE, [0, 1, 2]);
    const a = addObjrOnlyLink(f, 1);
    const b = addObjrOnlyLink(f, 2);
    expect(pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(a.annotRef, wm(f, [1]))).success).toBe(true);
    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(b.annotRef, wm(f, [1])));
    expect(r.declined).toBe(true);
    expect(kids(f.doc, a.linkRef).filter((k) => k instanceof PDFRef)).toHaveLength(1);
    expect(kids(f.doc, f.docElRef).map(refStr)).toEqual([refStr(f.pRef), refStr(b.linkRef)]);
  });

  it('a second annotation over the same text with a different target declines; a Link never nests in a Link', async () => {
    const f = await buildDoc(THREE, [0, 1, 2]);
    const a = addObjrOnlyLink(f, 1);
    const b = addObjrOnlyLink(f, 2, 'https://example.org/elsewhere');
    pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(a.annotRef, wm(f, [1])));
    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(b.annotRef, {
      mode: 'splice', fragments: [{ text: 'example', mcid: 1, ordinal: 0, occurrences: 1 }],
    }));
    expect(r.declined).toBe(true);
    expect(kids(f.doc, a.linkRef).some((k) => k instanceof PDFRef && refStr(k) === refStr(b.linkRef))).toBe(false);
    expect(kids(f.doc, a.linkRef).filter((k) => k instanceof PDFRef)).toHaveLength(1);
  });

  it('text split across two elements: the element with most of it (>= 60%) gets the Link; no clear majority declines', async () => {
    const f = await buildDoc(THREE, [0, 1, 2]);
    // Give MCID 2 its own element.
    const other = f.doc.context.register(f.doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('P'), P: f.docElRef, K: [2] }));
    f.doc.context.lookup(f.pRef, PDFDict).set(PDFName.of('K'), f.doc.context.obj([0, 1]));
    parentTreePageArr(f).set(2, other);
    const docEl = f.doc.context.lookup(f.docElRef, PDFDict);
    docEl.set(PDFName.of('K'), f.doc.context.obj([f.pRef, other]));
    const a = addObjrOnlyLink(f, 1);
    const even = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(a.annotRef, wm(f, [1, 2], [10, 10])));
    expect(even.declined).toBe(true);
    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(a.annotRef, wm(f, [1, 2], [24, 3])));
    expect(r.success).toBe(true);
    expect(kids(f.doc, f.pRef).map(refStr)).toEqual(['0', refStr(a.linkRef)]);
    expect(kids(f.doc, other).map(refStr)).toEqual(['2']); // the minority text stays where it was
  });
});

describe('fixLinkAnnotPlacement: review cases', () => {
  it('moving a Link element within its own parent leaves exactly one entry, at its text', async () => {
    const content = `/P <</MCID 0>> BDC BT\n[(Intro)]TJ\nET EMC\n/P <</MCID 1>> BDC BT\n[(Middle)]TJ\nET EMC\n/P <</MCID 2>> BDC BT\n[(See ${URL} now)]TJ\nET EMC`;
    const f = await buildDoc(content, [0, 1, 2]);
    const { linkRef, annotRef } = addObjrOnlyLink(f);
    // The OBJR-only Link sits in the same /P, after MCID 0: /K [0 Link 1 2].
    f.doc.context.lookup(f.docElRef, PDFDict).set(PDFName.of('K'), f.doc.context.obj([f.pRef]));
    f.doc.context.lookup(f.pRef, PDFDict).set(PDFName.of('K'), f.doc.context.obj([0, linkRef, 1, 2]));
    f.doc.context.lookup(linkRef, PDFDict).set(PDFName.of('P'), f.pRef);

    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(annotRef, {
      mode: 'splice', fragments: [{ text: URL, mcid: 2, ordinal: 0, occurrences: 1 }],
    }));
    expect(r.success).toBe(true);
    const pK = kids(f.doc, f.pRef).map(refStr);
    expect(pK.filter((k) => k === refStr(linkRef))).toHaveLength(1);
    expect(pK.slice(0, 4)).toEqual(['0', '1', '2', refStr(linkRef)]);
  });

});

describe('fixLinkAnnotPlacement / fragments: second review round', () => {
  it('a decline puts back the original /Contents entry (a multi-stream array stays an array)', async () => {
    const f = await buildDoc(WRAPPED, [0]);
    const page = f.doc.getPage(0);
    const one = decodePageContent(f.doc, 1)!;
    const cut = one.indexOf('0 -14 Td');
    const s1 = f.doc.context.register(f.doc.context.flateStream(Buffer.from(one.slice(0, cut), 'latin1')));
    const s2 = f.doc.context.register(f.doc.context.flateStream(Buffer.from(one.slice(cut), 'latin1')));
    const contents = f.doc.context.obj([s1, s2]);
    page.node.set(PDFName.of('Contents'), contents);
    const r = pdfStructureWriterService.fixLinkMissingAnnotation(f.doc, uriIssue([{ text: LINE1, occurrences: 2 }, { text: LINE2 }]));
    expect(r.declined).toBe(true);
    expect(page.node.get(PDFName.of('Contents'))).toBe(contents);
  });

  it('a decline after the annotations were keyed removes their ParentTree keys and keeps /ParentTreeNextKey', async () => {
    const f = await buildDoc(WRAPPED, [0]);
    // The Document element is not under the root: the reachability check fails last.
    f.doc.context.lookup(f.rootRef, PDFDict).set(PDFName.of('K'), f.doc.context.obj([]));
    const root = f.doc.context.lookup(f.rootRef, PDFDict);
    root.set(PDFName.of('ParentTreeNextKey'), PDFNumber.of(1));
    const nums = (root.get(PDFName.of('ParentTree')) as PDFDict).get(PDFName.of('Nums')) as PDFArray;
    const before = nums.asArray().map(refStr);
    const r = pdfStructureWriterService.fixLinkMissingAnnotation(f.doc, uriIssue([{ text: LINE1 }, { text: LINE2 }]));
    expect(r.success).toBe(false);
    expect(nums.asArray().map(refStr)).toEqual(before);
    expect(refStr(root.get(PDFName.of('ParentTreeNextKey')))).toBe('1');
    expect(f.doc.getPage(0).node.get(PDFName.of('Annots'))).toBeUndefined();
  });

  it('whole-mcid matches the /K entry by page as well as MCID number', async () => {
    const f = await buildDoc(`/P <</MCID 0>> BDC BT\n[(Intro)]TJ\nET EMC`, [0]);
    const page2 = f.doc.addPage([612, 792]);
    page2.node.set(PDFName.of('StructParents'), f.doc.context.obj(7));
    page2.node.set(PDFName.of('Resources'), f.doc.getPage(0).node.get(PDFName.of('Resources'))!);
    writePageContent(f.doc, 2, `/P <</MCID 0>> BDC BT\n/F1 12 Tf\n[(${URL})]TJ\nET EMC`);
    const p1 = f.doc.getPage(0).ref;
    // One /P owning MCID 0 on both pages; page 1's MCR comes first.
    const mcr1 = f.doc.context.obj({ Type: PDFName.of('MCR'), MCID: 0, Pg: p1 });
    const mcr2 = f.doc.context.obj({ Type: PDFName.of('MCR'), MCID: 0, Pg: page2.ref });
    f.doc.context.lookup(f.pRef, PDFDict).set(PDFName.of('K'), f.doc.context.obj([mcr1, mcr2]));
    const pt = f.doc.context.lookup(f.rootRef, PDFDict).get(PDFName.of('ParentTree')) as PDFDict;
    pt.set(PDFName.of('Nums'), f.doc.context.obj([0, f.doc.context.obj([f.pRef]), 7, f.doc.context.obj([f.pRef])]));
    const { linkRef, annotRef } = addObjrOnlyLink(f, 9);
    const issue = { ...placementIssue(annotRef, wm(f, [0], undefined, 2)), pageNumber: 2 };
    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, issue);
    expect(r.success).toBe(true);
    expect(kids(f.doc, f.pRef)[0]).toBe(mcr1); // page 1's text stays in the /P
    expect(kids(f.doc, linkRef)[0]).toBe(mcr2); // page 2's moves into the Link
  });

  it('declines when the text is in another Link element through a child Span', async () => {
    const f = await buildDoc(THREE, [0, 1, 2]);
    const page = f.doc.getPage(0);
    // An existing Link holding MCID 1 through a Span: /P -> Link -> Span -> 1.
    const linkA = f.doc.context.register(f.doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Link'), P: f.pRef, Pg: page.ref }));
    const span = f.doc.context.register(f.doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of('Span'), P: linkA, Pg: page.ref, K: [1] }));
    f.doc.context.lookup(linkA, PDFDict).set(PDFName.of('K'), f.doc.context.obj([span]));
    f.doc.context.lookup(f.pRef, PDFDict).set(PDFName.of('K'), f.doc.context.obj([0, linkA, 2]));
    parentTreePageArr(f).set(1, span);
    const b = addObjrOnlyLink(f, 2);
    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(b.annotRef, wm(f, [1])));
    expect(r.declined).toBe(true);
    expect(kids(f.doc, span).map(refStr)).toEqual(['1']);
  });

  it('accepts a Link element whose role is mapped (/WebLink -> /Link)', async () => {
    const f = await buildDoc(THREE, [0, 1, 2]);
    const { linkRef, annotRef } = addObjrOnlyLink(f);
    f.doc.context.lookup(linkRef, PDFDict).set(PDFName.of('S'), PDFName.of('WebLink'));
    f.doc.context.lookup(f.rootRef, PDFDict).set(PDFName.of('RoleMap'), f.doc.context.obj({ WebLink: PDFName.of('Link') }));
    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(annotRef, wm(f, [1])));
    expect(r.success).toBe(true);
  });

  it('declines a whole-mcid plan whose MCID number is also used inside a Form XObject on the page', async () => {
    const f = await buildDoc(THREE + '\n/Fm0 Do', [0, 1, 2]);
    const form = f.doc.context.register(f.doc.context.flateStream(Buffer.from('/Span <</MCID 1>> BDC BT\n/F1 12 Tf\n(x)Tj\nET EMC', 'latin1'), {
      Type: PDFName.of('XObject'), Subtype: PDFName.of('Form'), BBox: [0, 0, 612, 792],
    }));
    const res = f.doc.context.lookup(f.doc.getPage(0).node.get(PDFName.of('Resources')), PDFDict);
    res.set(PDFName.of('XObject'), f.doc.context.obj({ Fm0: form }));
    const { annotRef } = addObjrOnlyLink(f);
    const r = pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(annotRef, wm(f, [1])));
    expect(r.declined).toBe(true);
    expect(kids(f.doc, f.pRef).map(refStr)).toEqual(['0', '1', '2']);
  });

  it('declines a whole-mcid plan whose span changed after the audit (an earlier rewrite), and one without a fingerprint', async () => {
    const f = await buildDoc(THREE, [0, 1, 2]);
    const { annotRef } = addObjrOnlyLink(f);
    const plan = wm(f, [1]);
    writePageContent(f.doc, 1, decodePageContent(f.doc, 1)!.replace(`[(${URL})]TJ`, '[(https://example.com/a)]TJ'));
    expect(pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(annotRef, plan)).declined).toBe(true);
    expect(pdfStructureWriterService.fixLinkAnnotPlacement(f.doc, placementIssue(annotRef, { mode: 'whole-mcid', mcids: [1] })).declined).toBe(true);
    expect(kids(f.doc, f.pRef).map(refStr)).toEqual(['0', '1', '2']);
  });
});
