/**
 * list-structure-legality.ts -- a nested /L belongs inside its /LI's
 * /LBody, never directly in the /LI (QC Theme E item 5). Synthetic
 * structure trees built in-test with pdf-lib.
 */
import { describe, it, expect, vi } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRef } from 'pdf-lib';
import {
  findNestedListsInItems,
  repairNestedListsInItems,
  LIST_NESTED_L_IN_LI_CODE,
} from '../../../../src/services/pdf/list-structure-legality';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

type Kid = number | PDFRef;

interface Built {
  doc: PDFDocument;
  root: PDFRef;
  el: (tag: string, kids: Kid[], parent?: PDFRef) => PDFRef;
  setKids: (parent: PDFRef, kids: Kid[]) => void;
}

/** A document whose StructTreeRoot holds one /Document element; elements are built bottom-up. */
async function build(roleMap?: Record<string, string>): Promise<Built> {
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]);
  doc.addPage([400, 600]);
  const root = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot') }));
  if (roleMap) {
    const rm = doc.context.obj({});
    for (const [k, v] of Object.entries(roleMap)) rm.set(PDFName.of(k), PDFName.of(v));
    doc.context.lookup(root, PDFDict).set(PDFName.of('RoleMap'), rm);
  }
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  const setKids = (parent: PDFRef, kids: Kid[]) => {
    doc.context.lookup(parent, PDFDict).set(PDFName.of('K'), doc.context.obj(kids));
    for (const k of kids) if (k instanceof PDFRef) doc.context.lookup(k, PDFDict).set(PDFName.of('P'), parent);
  };
  const el = (tag: string, kids: Kid[], parent?: PDFRef) => {
    const ref = doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of(tag) }));
    if (kids.length === 1 && typeof kids[0] === 'number') {
      doc.context.lookup(ref, PDFDict).set(PDFName.of('K'), doc.context.obj(kids[0]));
    } else if (kids.length > 0) {
      setKids(ref, kids);
    }
    if (parent) doc.context.lookup(ref, PDFDict).set(PDFName.of('P'), parent);
    return ref;
  };
  return { doc, root, el, setKids };
}

const tag = (doc: PDFDocument, r: PDFRef) => doc.context.lookup(r, PDFDict).get(PDFName.of('S'))!.toString().slice(1);
const parent = (doc: PDFDocument, r: PDFRef) => doc.context.lookup(r, PDFDict).get(PDFName.of('P')) as PDFRef;
function kids(doc: PDFDocument, r: PDFRef): Array<number | PDFRef> {
  const k = doc.context.lookup(r, PDFDict).get(PDFName.of('K'));
  const entries = k instanceof PDFArray ? k.asArray() : k !== undefined ? [k] : [];
  return entries.map((e) => (e instanceof PDFRef ? e : (e as unknown as { asNumber: () => number }).asNumber()));
}
const refKids = (doc: PDFDocument, r: PDFRef) => kids(doc, r).filter((e): e is PDFRef => e instanceof PDFRef);
function mcidOrder(doc: PDFDocument, r: PDFRef): number[] {
  return kids(doc, r).flatMap((e) => (e instanceof PDFRef ? mcidOrder(doc, e) : [e]));
}

/** Document > L > LI [Lbl(0), LBody(1), L > LI > LBody(2)], plus a legal sibling LI. */
async function nativeShape(roleMap?: Record<string, string>, names = { L: 'L', LI: 'LI', LBody: 'LBody' }) {
  const b = await build(roleMap);
  const innerBody = b.el(names.LBody, [2]);
  const innerLi = b.el(names.LI, [innerBody]);
  const nested = b.el(names.L, [innerLi]);
  const lbl = b.el('Lbl', [0]);
  const body = b.el(names.LBody, [1]);
  const li = b.el(names.LI, [lbl, body, nested]);
  const okBody = b.el(names.LBody, [3]);
  const okLi = b.el(names.LI, [okBody]);
  const list = b.el(names.L, [li, okLi]);
  const docEl = b.el('Document', [list]);
  b.setKids(b.root, [docEl]);
  return { ...b, li, lbl, body, nested, okLi, docEl };
}

describe('findNestedListsInItems', () => {
  it('finds an /LI holding an /L directly, and not a legal /LI', async () => {
    const { doc, li } = await nativeShape();
    const found = findNestedListsInItems(doc);
    expect(found.map((f) => f.liRef.objectNumber)).toEqual([li.objectNumber]);
  });

  it('resolves custom tags through /RoleMap', async () => {
    const { doc, li } = await nativeShape({ ListX: 'L', ItemX: 'LI', BodyX: 'LBody' }, { L: 'ListX', LI: 'ItemX', LBody: 'BodyX' });
    expect(findNestedListsInItems(doc).map((f) => f.liRef.objectNumber)).toEqual([li.objectNumber]);
  });

  it('reports the /LI page from its own or an inherited /Pg', async () => {
    const { doc, docEl } = await nativeShape();
    doc.context.lookup(docEl, PDFDict).set(PDFName.of('Pg'), doc.getPages()[1].ref);
    expect(findNestedListsInItems(doc)[0].pageNumber).toBe(2);
  });

  it('returns nothing for a document with no structure tree', async () => {
    const doc = await PDFDocument.create();
    expect(findNestedListsInItems(doc)).toEqual([]);
  });
});

describe('repairNestedListsInItems', () => {
  it('[Lbl, LBody, L]: moves the /L to the end of the preceding /LBody; reading order unchanged', async () => {
    const { doc, li, lbl, body, nested, docEl } = await nativeShape();
    const before = mcidOrder(doc, docEl);

    const r = repairNestedListsInItems(doc);

    expect(r.success).toBe(true);
    expect(r.repaired).toBe(1);
    expect(r.bodiesCreated).toBe(0);
    expect(refKids(doc, li).map((k) => k.objectNumber)).toEqual([lbl.objectNumber, body.objectNumber]);
    // The body had a bare-MCID /K; it is now [1, nested L].
    expect(kids(doc, body)).toEqual([1, nested]);
    expect(parent(doc, nested).objectNumber).toBe(body.objectNumber);
    expect(mcidOrder(doc, docEl)).toEqual(before);
    expect(findNestedListsInItems(doc)).toEqual([]);
  });

  it('is idempotent: a second run finds nothing and changes nothing', async () => {
    const { doc, docEl } = await nativeShape();
    repairNestedListsInItems(doc);
    const after = mcidOrder(doc, docEl);
    const again = repairNestedListsInItems(doc);
    expect(again.success).toBe(false);
    expect(again.repaired).toBe(0);
    expect(mcidOrder(doc, docEl)).toEqual(after);
  });

  it('[Lbl, L] with no /LBody: wraps the /L in a new /LBody at its position', async () => {
    const b = await build();
    const nested = b.el('L', [b.el('LI', [b.el('LBody', [1])])]);
    const lbl = b.el('Lbl', [0]);
    const li = b.el('LI', [lbl, nested]);
    const list = b.el('L', [li]);
    b.setKids(b.root, [list]);
    b.doc.context.lookup(li, PDFDict).set(PDFName.of('Pg'), b.doc.getPages()[0].ref);

    const r = repairNestedListsInItems(b.doc);

    expect(r.success).toBe(true);
    expect(r.bodiesCreated).toBe(1);
    const liKids = refKids(b.doc, li);
    expect(liKids).toHaveLength(2);
    expect(liKids[0].objectNumber).toBe(lbl.objectNumber);
    const newBody = liKids[1];
    expect(tag(b.doc, newBody)).toBe('LBody');
    expect(parent(b.doc, newBody).objectNumber).toBe(li.objectNumber);
    expect(refKids(b.doc, newBody).map((k) => k.objectNumber)).toEqual([nested.objectNumber]);
    expect(parent(b.doc, nested).objectNumber).toBe(newBody.objectNumber);
    expect(b.doc.context.lookup(newBody, PDFDict).get(PDFName.of('Pg'))).toBeInstanceOf(PDFRef);
    expect(mcidOrder(b.doc, list)).toEqual([0, 1]);
    expect(findNestedListsInItems(b.doc)).toEqual([]);
  });

  it('[L, LBody]: an /L before the only body goes at the START of that body (order kept)', async () => {
    const b = await build();
    const nested = b.el('L', [b.el('LI', [b.el('LBody', [0])])]);
    const body = b.el('LBody', [1, 2] as Kid[]);
    const li = b.el('LI', [nested, body]);
    b.setKids(b.root, [b.el('L', [li])]);

    expect(repairNestedListsInItems(b.doc).success).toBe(true);
    expect(refKids(b.doc, li).map((k) => k.objectNumber)).toEqual([body.objectNumber]);
    expect(kids(b.doc, body)).toEqual([nested, 1, 2]);
    expect(mcidOrder(b.doc, li)).toEqual([0, 1, 2]);
  });

  it('two nested /L after one body both go into it, in order', async () => {
    const b = await build();
    const l1 = b.el('L', [b.el('LI', [b.el('LBody', [1])])]);
    const l2 = b.el('L', [b.el('LI', [b.el('LBody', [2])])]);
    const body = b.el('LBody', [0]);
    const li = b.el('LI', [body, l1, l2]);
    b.setKids(b.root, [b.el('L', [li])]);

    expect(repairNestedListsInItems(b.doc).repaired).toBe(1);
    expect(kids(b.doc, body)).toEqual([0, l1, l2]);
    expect(mcidOrder(b.doc, li)).toEqual([0, 1, 2]);
  });

  it('repairs every affected /LI, including nested levels, and leaves MCIDs untouched', async () => {
    const b = await build();
    const deepest = b.el('L', [b.el('LI', [b.el('LBody', [2])])]);
    const midLi = b.el('LI', [b.el('LBody', [1]), deepest]);
    const mid = b.el('L', [midLi]);
    const topLi = b.el('LI', [b.el('LBody', [0]), mid]);
    const list = b.el('L', [topLi]);
    b.setKids(b.root, [list]);

    expect(findNestedListsInItems(b.doc)).toHaveLength(2);
    const r = repairNestedListsInItems(b.doc);
    expect(r).toMatchObject({ success: true, repaired: 2 });
    expect(findNestedListsInItems(b.doc)).toEqual([]);
    expect(mcidOrder(b.doc, list)).toEqual([0, 1, 2]);
  });

  it('declines (and leaves untouched) an /LI whose nested /L is a direct dictionary', async () => {
    const b = await build();
    const body = b.el('LBody', [0]);
    const li = b.el('LI', [body]);
    const directL = b.doc.context.obj({ S: PDFName.of('L'), K: 1 });
    b.doc.context.lookup(li, PDFDict).set(PDFName.of('K'), b.doc.context.obj([body, directL]));
    b.setKids(b.root, [b.el('L', [li])]);

    const r = repairNestedListsInItems(b.doc);
    expect(r.success).toBe(false);
    expect(r.error).toContain('direct object');
    expect(kids(b.doc, body)).toEqual([0]);
    expect(findNestedListsInItems(b.doc)).toHaveLength(1);
  });

  it('restores every /K and /P when a write fails part-way', async () => {
    const { doc, li, body, nested, docEl } = await nativeShape();
    const liKBefore = refKids(doc, li).map((k) => k.objectNumber);
    const orderBefore = mcidOrder(doc, docEl);

    // Fail once, on the /LI's own /K write -- after the body was already
    // edited (the rollback's own restore of the /LI's /K then succeeds).
    const liDict = doc.context.lookup(li, PDFDict);
    const realSet = liDict.set.bind(liDict);
    let thrown = false;
    const spy = vi.spyOn(liDict, 'set').mockImplementation((key, value) => {
      if (key === PDFName.of('K') && !thrown) {
        thrown = true;
        throw new Error('injected');
      }
      return realSet(key, value);
    });
    const r = repairNestedListsInItems(doc);
    spy.mockRestore();

    expect(r.success).toBe(false);
    expect(r.error).toContain('injected');
    expect(refKids(doc, li).map((k) => k.objectNumber)).toEqual(liKBefore);
    expect(kids(doc, body)).toEqual([1]);
    expect(doc.context.lookup(body, PDFDict).get(PDFName.of('K'))).not.toBeInstanceOf(PDFArray);
    expect(parent(doc, nested).objectNumber).toBe(li.objectNumber);
    expect(mcidOrder(doc, docEl)).toEqual(orderBefore);
  });
});

describe('dispatchIssue: LIST-NESTED-L-IN-LI routing', () => {
  const CONFIG = {
    tableFixMode: 'apply-to-pdf',
    altTextMode: 'apply-to-pdf',
    listMode: 'auto-resolve-decorative',
    languageMode: 'apply-to-pdf',
    colorContrastMode: 'guidance-only',
    linkTextMode: 'guidance-only',
    formFieldMode: 'guidance-only',
    bookmarkMode: 'guidance-only',
    confidenceThreshold: 0.75,
    autoApplyHighConfidence: false,
  } as AiRemediationConfig;

  it('routes to the rule-based list-nested-l-fix, applied to the PDF', async () => {
    const issue = {
      id: 'list-nested-1', source: 'pdf-structure', severity: 'moderate', code: LIST_NESTED_L_IN_LI_CODE,
      message: '3 list item(s) hold a nested list directly', location: 'Pages 4', pageNumber: 4,
    } as AuditIssue;
    const parsed = { isTagged: true, pages: [{}] } as unknown as PdfParseResult;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await (aiAnalysisService as any).dispatchIssue(issue, parsed, CONFIG, new Map(), new Map(), new Map());
    expect(res).toMatchObject({ suggestionType: 'list-nested-l-fix', applyMode: 'apply-to-pdf', model: 'rule-based', confidence: 1.0 });
  });
});
