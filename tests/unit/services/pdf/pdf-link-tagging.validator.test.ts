import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFRef, PDFNumber, PDFString } from 'pdf-lib';
import { pdfLinkTaggingValidator } from '../../../../src/services/pdf/validators/pdf-link-tagging.validator';

// Synthetic fixtures only: a one-page document whose Link annotations and
// structure tree are built by hand.

type KidSpec = { mcid?: number; objrFor?: number; child?: ElemSpec };
interface ElemSpec { role: string; kids: KidSpec[] }

interface Fixture {
  annots?: Array<{ rect?: number[]; subtype?: string; hidden?: boolean; inline?: boolean }>;
  /** Top-level elements under a Document element. Omit for an untagged file. */
  elements?: ElemSpec[];
  roleMap?: Record<string, string>;
}

async function build(f: Fixture): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const ctx = doc.context;

  const annotRefs: PDFRef[] = [];
  const annotEntries: Array<PDFRef | PDFDict> = [];
  for (const a of f.annots ?? []) {
    const dict = ctx.obj({
      Type: 'Annot',
      Subtype: a.subtype ?? 'Link',
      Rect: a.rect ?? [100, 700, 200, 712],
      Border: [0, 0, 0],
      A: { S: 'URI', URI: PDFString.of('https://example.com/') },
      ...(a.hidden ? { F: 2 } : {}),
    });
    if (a.inline) {
      annotEntries.push(dict);
      annotRefs.push(PDFRef.of(0));
    } else {
      const ref = ctx.register(dict);
      annotRefs.push(ref);
      annotEntries.push(ref);
    }
  }
  if (annotEntries.length) page.node.set(PDFName.of('Annots'), ctx.obj(annotEntries));

  if (f.elements) {
    const root = ctx.obj({ Type: 'StructTreeRoot' }) as PDFDict;
    const rootRef = ctx.register(root);
    const makeElem = (spec: ElemSpec, parent: PDFRef): PDFRef => {
      const elem = ctx.obj({ Type: 'StructElem', S: spec.role, P: parent, Pg: page.ref }) as PDFDict;
      const ref = ctx.register(elem);
      const kids = spec.kids.map((k) => {
        if (k.mcid !== undefined) return PDFNumber.of(k.mcid);
        if (k.objrFor !== undefined) return ctx.obj({ Type: 'OBJR', Obj: annotRefs[k.objrFor], Pg: page.ref });
        return makeElem(k.child!, ref);
      });
      elem.set(PDFName.of('K'), kids.length === 1 ? kids[0] : ctx.obj(kids));
      return ref;
    };
    const docElem = ctx.obj({ Type: 'StructElem', S: 'Document', P: rootRef }) as PDFDict;
    const docRef = ctx.register(docElem);
    docElem.set(PDFName.of('K'), ctx.obj(f.elements.map((e) => makeElem(e, docRef))));
    root.set(PDFName.of('K'), docRef);
    if (f.roleMap) {
      const rm = ctx.obj({}) as PDFDict;
      for (const [k, v] of Object.entries(f.roleMap)) rm.set(PDFName.of(k), PDFName.of(v));
      root.set(PDFName.of('RoleMap'), rm);
    }
    doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  }
  return doc;
}

const check = async (f: Fixture) => pdfLinkTaggingValidator.check(await build(f));

describe('PdfLinkTaggingValidator', () => {
  it('passes a Link element holding the link text and the annotation', async () => {
    const issues = await check({
      annots: [{}],
      elements: [{ role: 'P', kids: [{ mcid: 0 }, { child: { role: 'Link', kids: [{ mcid: 1 }, { objrFor: 0 }] } }] }],
    });
    expect(issues).toEqual([]);
  });

  it('counts a child element inside the Link as its content', async () => {
    const issues = await check({
      annots: [{}],
      elements: [{ role: 'Link', kids: [{ child: { role: 'Span', kids: [{ mcid: 0 }] } }, { objrFor: 0 }] }],
    });
    expect(issues).toEqual([]);
  });

  it('flags 28-011 when no structure element references the annotation', async () => {
    const issues = await check({ annots: [{}], elements: [{ role: 'P', kids: [{ mcid: 0 }] }] });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: 'LINK-ANNOT-NOT-IN-LINK-TAG',
      severity: 'serious',
      matterhornCheckpoint: '28-011',
      matterhornHow: 'M',
      pageNumber: 1,
      linkAnnotRef: { annotIndex: 0 },
    });
    expect(issues[0].linkAnnotRef?.objNum).toBeGreaterThan(0);
  });

  it('flags 28-011 and names the role when the annotation sits in a non-Link element', async () => {
    const issues = await check({ annots: [{}], elements: [{ role: 'P', kids: [{ mcid: 0 }, { objrFor: 0 }] }] });
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe('LINK-ANNOT-NOT-IN-LINK-TAG');
    expect(issues[0].message).toContain('nested in a structure element with role P');
  });

  it('flags 28-011 for an annotation held by an Annot element', async () => {
    const issues = await check({ annots: [{}], elements: [{ role: 'Annot', kids: [{ objrFor: 0 }] }] });
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe('LINK-ANNOT-NOT-IN-LINK-TAG');
    expect(issues[0].message).toContain('with role Annot');
  });

  it('lets a Link owner win when two OBJRs point at one annotation, in either order', async () => {
    const link = { role: 'Link', kids: [{ mcid: 1 }, { objrFor: 0 }] };
    const para = { role: 'P', kids: [{ mcid: 0 }, { objrFor: 0 }] };
    expect(await check({ annots: [{}], elements: [para, link] })).toEqual([]);
    expect(await check({ annots: [{}], elements: [link, para] })).toEqual([]);
  });

  it('stops on a /RoleMap cycle and judges the last role reached', async () => {
    const issues = await check({
      annots: [{}],
      elements: [{ role: 'RoleA', kids: [{ mcid: 0 }, { objrFor: 0 }] }],
      roleMap: { RoleA: 'RoleB', RoleB: 'RoleA' },
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe('LINK-ANNOT-NOT-IN-LINK-TAG');
  });

  it('follows /RoleMap to Link', async () => {
    const issues = await check({
      annots: [{}],
      elements: [{ role: 'WebRef', kids: [{ mcid: 0 }, { objrFor: 0 }] }],
      roleMap: { WebRef: 'Link' },
    });
    expect(issues).toEqual([]);
  });

  it('flags 28-001 (Human, moderate) for a Link element holding only the annotation', async () => {
    const issues = await check({
      annots: [{}, {}],
      elements: [
        { role: 'P', kids: [{ mcid: 0 }] },
        { role: 'Link', kids: [{ objrFor: 0 }] },
        { role: 'Link', kids: [{ mcid: 1 }, { objrFor: 1 }] },
      ],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      code: 'LINK-ANNOT-READING-ORDER',
      severity: 'moderate',
      matterhornCheckpoint: '28-001',
      matterhornHow: 'H',
      linkAnnotRef: { annotIndex: 0 },
    });
  });

  it('converts /Rect to a top-left-origin bounding box', async () => {
    const issues = await check({ annots: [{ rect: [100, 700, 200, 712] }], elements: [{ role: 'P', kids: [{ mcid: 0 }] }] });
    expect(issues[0].boundingBox).toEqual({ x: 100, y: 80, width: 100, height: 12, pageWidth: 612, pageHeight: 792 });
  });

  it('flags an inline (direct) annotation, which no /OBJR can point at', async () => {
    const issues = await check({ annots: [{ inline: true }], elements: [{ role: 'P', kids: [{ mcid: 0 }] }] });
    expect(issues).toHaveLength(1);
    expect(issues[0].code).toBe('LINK-ANNOT-NOT-IN-LINK-TAG');
    expect(issues[0].linkAnnotRef).toEqual({ annotIndex: 0, objNum: undefined, gen: undefined });
  });

  it('ignores hidden and non-Link annotations', async () => {
    const issues = await check({
      annots: [{ hidden: true }, { subtype: 'Text' }],
      elements: [{ role: 'P', kids: [{ mcid: 0 }] }],
    });
    expect(issues).toEqual([]);
  });

  it('reports one document-level 28-011 issue for an untagged document with links', async () => {
    const issues = await check({ annots: [{}, {}, {}] });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'LINK-ANNOT-NOT-IN-LINK-TAG', matterhornCheckpoint: '28-011' });
    expect(issues[0].message).toContain('3 link annotations');
    expect(issues[0].pageNumber).toBeUndefined();
  });

  it('validate() reports ran: false without a pdf-lib document, ran: true with one', async () => {
    const none = await pdfLinkTaggingValidator.validate({ pages: [], isTagged: false, metadata: {} } as never);
    expect(none).toEqual({ ran: false, issues: [] });
    const doc = await build({ annots: [{}], elements: [{ role: 'P', kids: [{ mcid: 0 }] }] });
    const res = await pdfLinkTaggingValidator.validate({ pages: [], isTagged: true, metadata: {}, parsedPdf: { pdfLibDoc: doc } } as never);
    expect(res.ran).toBe(true);
    expect(res.issues).toHaveLength(1);
  });

  it('reports nothing for a document with no links', async () => {
    expect(await check({})).toEqual([]);
    expect(await check({ elements: [{ role: 'P', kids: [{ mcid: 0 }] }] })).toEqual([]);
  });
});
