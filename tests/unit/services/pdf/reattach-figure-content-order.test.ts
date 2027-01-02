/**
 * reattachInlineFigure's content-order fallback (disconnected-figure-anchor.ts):
 * a Figure that is MCID-tagged and in /ParentTree but in no parent's /K, whose
 * MCID was appended after the page's other MCIDs, so the numeric neighbours
 * (mcid - 1, mcid + 1) give no anchor. Synthetic documents only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, PDFDict, PDFArray, PDFNumber } from 'pdf-lib';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { pdfInlineFigureTreeValidator } from '../../../../src/services/pdf/validators/pdf-inline-figure-tree.validator';
import { contentOrderAnchorForFigure, figureMcidsOnPage } from '../../../../src/services/pdf/disconnected-figure-anchor';
import { aiAnalysisService, CONTENT_ORDER_PLACEMENT_GUIDANCE, staleSuggestionPruneWhere } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ParsedPDF } from '../../../../src/services/pdf/pdf-parser.service';

function issueFor(element: string, pageNumber = Number(/^figure_p(\d+)_/.exec(element)?.[1] ?? 1)): AuditIssue {
  return {
    id: `issue-${element}`,
    source: 'pdf-inline-figure-tree',
    severity: 'serious',
    code: 'INLINE-FIGURE-DISCONNECTED',
    message: 'Figure not reachable from the structure tree',
    wcagCriteria: ['1.3.1'],
    location: `Page ${pageNumber}`,
    suggestion: 'Reattach the figure',
    category: 'structure',
    element,
    pageNumber,
  } as AuditIssue;
}

const text = (mcid: number, tag = 'P') => `/${tag} <</MCID ${mcid}>> BDC BT /F1 12 Tf 72 ${700 - mcid * 20} Td (x) Tj ET EMC\n`;
const drawing = (mcid: number) => `/Figure <</MCID ${mcid}>> BDC 100 100 m 200 200 l S 100 200 m 200 100 l S EMC\n`;

interface Built {
  doc: PDFDocument;
  ref: (name: string) => PDFRef;
  kids: (name: string) => unknown[];
}

/**
 * A page spec: `content`, and a tree from `elements`: each element has a
 * role, a parent name ('root' for the top), and /K items (MCIDs or child
 * names). `orphan` elements get no /P and are listed in no /K. `pageArr`
 * maps each MCID to the element that owns it.
 */
/** A marked-content reference in /K: an MCID, its own /Pg (a page number; omitted: none), and /Stm (a Form XObject) when set. */
interface Mcr { mcr: number; page?: number; stm?: boolean }

interface Spec {
  content: string;
  /**
   * `indirectK`: /K is an indirect reference to its array. `p`: sets /P to
   * this element (or 'root') whatever lists it -- a stale /P.
   */
  elements: Array<{ name: string; role: string; parent?: string; k: Array<number | string | Mcr>; orphan?: boolean; page?: number; indirectK?: boolean; p?: string }>;
  pageArr: string[];
  /** Pages 2, 3, ... after the first (content and MCID owners, as above). */
  morePages?: Array<{ content: string; pageArr: string[] }>;
  roleMap?: Record<string, string>;
  /**
   * Page 1's /Resources /Properties: name to property list (a number value
   * becomes a number, a string a name). `inherited`: put them on the page
   * tree root instead, with page 1 carrying no /Resources of its own.
   */
  properties?: Record<string, Record<string, number | string>>;
  inherited?: boolean;
}

async function buildDoc(spec: Spec): Promise<Built> {
  const doc = await PDFDocument.create();
  const pageSpecs = [{ content: spec.content, pageArr: spec.pageArr }, ...(spec.morePages ?? [])];
  const pages = pageSpecs.map((ps, i) => {
    const page = doc.addPage([612, 792]);
    page.node.set(PDFName.of('StructParents'), PDFNumber.of(i));
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(ps.content)));
    return page;
  });

  if (spec.properties) {
    const props = doc.context.obj(Object.fromEntries(Object.entries(spec.properties).map(([name, list]) => [
      name,
      doc.context.obj(Object.fromEntries(Object.entries(list).map(([k, v]) => [k, typeof v === 'number' ? PDFNumber.of(v) : PDFName.of(v)]))),
    ])));
    const resources = doc.context.obj({ Properties: props });
    if (spec.inherited) {
      pages[0].node.delete(PDFName.of('Resources'));
      doc.catalog.Pages().set(PDFName.of('Resources'), resources);
    } else {
      pages[0].node.set(PDFName.of('Resources'), resources);
    }
  }

  const refs = new Map<string, PDFRef>();
  for (const el of spec.elements) {
    refs.set(el.name, doc.context.register(doc.context.obj({ S: PDFName.of(el.role), Pg: pages[(el.page ?? 1) - 1].ref })));
  }
  const rootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot') }));
  const rootKids: PDFRef[] = [];
  for (const el of spec.elements) {
    const dict = doc.context.lookup(refs.get(el.name)!, PDFDict);
    const k = el.k.map((item) => {
      if (typeof item === 'number') return PDFNumber.of(item);
      if (typeof item === 'string') return refs.get(item)!;
      const mcr = doc.context.obj({ Type: PDFName.of('MCR'), MCID: item.mcr });
      if (item.page !== undefined) mcr.set(PDFName.of('Pg'), pages[item.page - 1].ref);
      if (item.stm) mcr.set(PDFName.of('Stm'), doc.context.register(doc.context.stream('')));
      return mcr;
    });
    const kArray = doc.context.obj(k);
    dict.set(PDFName.of('K'), el.indirectK ? doc.context.register(kArray) : kArray);
    if (!el.orphan) {
      if (!el.parent || el.parent === 'root') {
        dict.set(PDFName.of('P'), rootRef);
        rootKids.push(refs.get(el.name)!);
      } else {
        dict.set(PDFName.of('P'), refs.get(el.parent)!);
      }
    }
    if (el.p) dict.set(PDFName.of('P'), el.p === 'root' ? rootRef : refs.get(el.p)!);
  }
  const root = doc.context.lookup(rootRef, PDFDict);
  root.set(PDFName.of('K'), doc.context.obj(rootKids));
  root.set(PDFName.of('ParentTree'), doc.context.obj({ Nums: pageSpecs.flatMap((ps, i) => [i, doc.context.obj(ps.pageArr.map(n => refs.get(n)!))]) }));
  if (spec.roleMap) {
    const rm: Record<string, PDFName> = {};
    for (const [from, to] of Object.entries(spec.roleMap)) rm[from] = PDFName.of(to);
    root.set(PDFName.of('RoleMap'), doc.context.obj(rm));
  }
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);

  return {
    doc,
    ref: (name) => refs.get(name)!,
    kids: (name) => {
      const raw = doc.context.lookup(refs.get(name)!, PDFDict).get(PDFName.of('K'));
      const k = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
      return k instanceof PDFArray ? k.asArray() : [];
    },
  };
}

const isRef = (x: unknown, r: PDFRef) => x instanceof PDFRef && x.objectNumber === r.objectNumber;
const numbersOf = (kids: unknown[]) => kids.map(x => (x instanceof PDFNumber ? x.asNumber() : 'ref'));

/** The page's /ParentTree array (index = MCID), for the read-only anchor calls. */
function parentTreeArray(doc: PDFDocument, pageIndex: number): PDFArray {
  const root = doc.context.lookup(doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef, PDFDict);
  const nums = (root.get(PDFName.of('ParentTree')) as PDFDict).get(PDFName.of('Nums')) as PDFArray;
  return nums.get(pageIndex * 2 + 1) as PDFArray;
}

async function disconnectedCount(doc: PDFDocument): Promise<number> {
  const r = await pdfInlineFigureTreeValidator.validate({ pdfLibDoc: doc } as unknown as ParsedPDF);
  return r.metadata.disconnectedFigures;
}

describe('reattachInlineFigure: content-order fallback', () => {
  it('puts the Figure between two paragraphs that share a parent, when its MCID was appended last', async () => {
    // Stream order: P(0), Figure(2), P(1). Numbered order puts the Figure last.
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['sect'] },
        { name: 'sect', role: 'Sect', parent: 'doc', k: ['p1', 'p2'] },
        { name: 'p1', role: 'P', parent: 'sect', k: [0] },
        { name: 'p2', role: 'P', parent: 'sect', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p1', 'p2', 'fig'],
    });
    expect(await disconnectedCount(b.doc)).toBe(1);

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(true);
    expect(r.after).toContain('by content order');
    const kids = b.kids('sect');
    expect(kids).toHaveLength(3);
    expect(isRef(kids[0], b.ref('p1'))).toBe(true);
    expect(isRef(kids[1], b.ref('fig'))).toBe(true);
    expect(isRef(kids[2], b.ref('p2'))).toBe(true);
    expect(b.doc.context.lookup(b.ref('fig'), PDFDict).get(PDFName.of('P'))?.toString()).toBe(b.ref('sect').toString());
    expect(await disconnectedCount(b.doc)).toBe(0);
  });

  it('puts the Figure inside one element between its two MCIDs when that element owns the content on both sides', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['p'] },
        { name: 'p', role: 'P', parent: 'doc', k: [0, 1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p', 'p', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(true);
    const kids = b.kids('p');
    expect(numbersOf(kids)).toEqual([0, 'ref', 1]);
    expect(isRef(kids[1], b.ref('fig'))).toBe(true);
    expect(await disconnectedCount(b.doc)).toBe(0);
  });

  it('reattaches a Figure with several consecutive MCIDs', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(2) + drawing(3) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['p1', 'p2'] },
        { name: 'p1', role: 'P', parent: 'doc', k: [0] },
        { name: 'p2', role: 'P', parent: 'doc', k: [1] },
        { name: 'fig', role: 'Figure', k: [2, 3], orphan: true },
      ],
      pageArr: ['p1', 'p2', 'fig', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(true);
    expect(isRef(b.kids('doc')[1], b.ref('fig'))).toBe(true);
  });

  it('skips marked content whose owner is itself disconnected when looking for the neighbours', async () => {
    // Stream: P(0), other orphan(3), Figure(2), P(1).
    const b = await buildDoc({
      content: text(0) + text(3, 'Span') + drawing(2) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['p1', 'p2'] },
        { name: 'p1', role: 'P', parent: 'doc', k: [0] },
        { name: 'p2', role: 'P', parent: 'doc', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
        { name: 'lost', role: 'Span', k: [3], orphan: true },
      ],
      pageArr: ['p1', 'p2', 'fig', 'lost'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(true);
    expect(isRef(b.kids('doc')[1], b.ref('fig'))).toBe(true);
  });

  it('puts the Figure in the nearest shared ancestor when the owners have different parents', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['s1', 's2'] },
        { name: 's1', role: 'Sect', parent: 'doc', k: ['p1'] },
        { name: 's2', role: 'Sect', parent: 'doc', k: ['p2'] },
        { name: 'p1', role: 'P', parent: 's1', k: [0] },
        { name: 'p2', role: 'P', parent: 's2', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p1', 'p2', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(true);
    const kids = b.kids('doc');
    expect(kids.map((k) => (isRef(k, b.ref('s1')) ? 's1' : isRef(k, b.ref('fig')) ? 'fig' : isRef(k, b.ref('s2')) ? 's2' : '?'))).toEqual(['s1', 'fig', 's2']);
    expect(b.kids('s1')).toHaveLength(1);
    expect(await disconnectedCount(b.doc)).toBe(0);
  });

  it('places the Figure between a shallow left branch and a deeper right branch of their shared ancestor', async () => {
    // Left owner is a direct child of the group; the right owner sits three levels down.
    const b = await buildDoc({
      content: text(0, 'EXT') + drawing(2) + text(1),
      elements: [
        { name: 'group', role: 'Div', k: ['ext', 'sect'] },
        { name: 'ext', role: 'Span', parent: 'group', k: [0] },
        { name: 'sect', role: 'Sect', parent: 'group', k: ['story'] },
        { name: 'story', role: 'Div', parent: 'sect', k: ['p'] },
        { name: 'p', role: 'P', parent: 'story', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['ext', 'p', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(true);
    const kids = b.kids('group');
    expect(kids).toHaveLength(3);
    expect(isRef(kids[1], b.ref('fig'))).toBe(true);
    expect(b.doc.context.lookup(b.ref('fig'), PDFDict).get(PDFName.of('P'))?.toString()).toBe(b.ref('group').toString());
  });

  it('puts the Figure inside the left owner when it is the ancestor of the right owner', async () => {
    // P owns MCID 0 and holds a Span owning MCID 1: the Figure goes between them in P.
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1, 'Span'),
      elements: [
        { name: 'doc', role: 'Document', k: ['p'] },
        { name: 'p', role: 'P', parent: 'doc', k: [0, 'span'] },
        { name: 'span', role: 'Span', parent: 'p', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p', 'span', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(true);
    const kids = b.kids('p');
    expect(numbersOf(kids)).toEqual([0, 'ref', 'ref']);
    expect(isRef(kids[1], b.ref('fig'))).toBe(true);
    expect(isRef(kids[2], b.ref('span'))).toBe(true);
  });

  it('declines when the owners only meet at the structure tree root, and changes nothing', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1),
      elements: [
        { name: 'p1', role: 'P', k: [0] },
        { name: 'p2', role: 'P', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p1', 'p2', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('only meet at the structure tree root');
    expect(b.doc.context.lookup(b.ref('fig'), PDFDict).get(PDFName.of('P'))).toBeUndefined();
    expect(await disconnectedCount(b.doc)).toBe(1);
  });

  it('uses the previous page\'s last tagged content when the Figure is first on its page', async () => {
    // Page 1 ends inside a list in the first group; page 2 draws the Figure, then a paragraph in a section.
    const b = await buildDoc({
      content: text(0, 'LBody'),
      pageArr: ['lbody'],
      morePages: [{ content: drawing(0) + text(1), pageArr: ['fig', 'p'] }],
      elements: [
        { name: 'article', role: 'Art', k: ['group', 'sect'] },
        { name: 'group', role: 'Div', parent: 'article', k: ['list'] },
        { name: 'list', role: 'L', parent: 'group', k: ['li'] },
        { name: 'li', role: 'LI', parent: 'list', k: ['lbody'] },
        { name: 'lbody', role: 'LBody', parent: 'li', k: [0] },
        { name: 'sect', role: 'Sect', parent: 'article', k: ['p'], page: 2 },
        { name: 'p', role: 'P', parent: 'sect', k: [1], page: 2 },
        { name: 'fig', role: 'Figure', k: [0], orphan: true, page: 2 },
      ],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p2_mc0')]);

    expect(r.success).toBe(true);
    expect(r.after).toContain('(page 1)');
    const kids = b.kids('article');
    expect(kids).toHaveLength(3);
    expect(isRef(kids[1], b.ref('fig'))).toBe(true);
    expect(b.kids('list')).toHaveLength(1);
    expect(await disconnectedCount(b.doc)).toBe(0);
  });

  it('uses the next page\'s first tagged content when the Figure is last on its page', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(1),
      pageArr: ['p1', 'fig'],
      morePages: [{ content: text(0), pageArr: ['p2'] }],
      elements: [
        { name: 'doc', role: 'Document', k: ['p1', 'p2'] },
        { name: 'p1', role: 'P', parent: 'doc', k: [0] },
        { name: 'p2', role: 'P', parent: 'doc', k: [0], page: 2 },
        { name: 'fig', role: 'Figure', k: [1], orphan: true },
      ],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc1')]);

    expect(r.success).toBe(true);
    expect(isRef(b.kids('doc')[1], b.ref('fig'))).toBe(true);
  });

  it('looks one page over only, not further', async () => {
    const b = await buildDoc({
      content: text(0),
      pageArr: ['p1'],
      morePages: [
        { content: '', pageArr: [] },
        { content: drawing(0) + text(1), pageArr: ['fig', 'p2'] },
      ],
      elements: [
        { name: 'doc', role: 'Document', k: ['p1', 'p2'] },
        { name: 'p1', role: 'P', parent: 'doc', k: [0] },
        { name: 'p2', role: 'P', parent: 'doc', k: [1], page: 3 },
        { name: 'fig', role: 'Figure', k: [0], orphan: true, page: 3 },
      ],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p3_mc0')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('next one over');
  });

  it('declines when the shared parent is a table row, where a Figure child would break the table', async () => {
    const b = await buildDoc({
      content: text(0, 'TD') + drawing(2) + text(1, 'TD'),
      elements: [
        { name: 'table', role: 'Table', k: ['tr'] },
        { name: 'tr', role: 'TR', parent: 'table', k: ['td1', 'td2'] },
        { name: 'td1', role: 'TD', parent: 'tr', k: [0] },
        { name: 'td2', role: 'TD', parent: 'tr', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['td1', 'td2', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('/TR');
    expect(b.kids('tr')).toHaveLength(2);
  });

  it('resolves the parent through /RoleMap before the table check', async () => {
    const b = await buildDoc({
      content: text(0, 'LI') + drawing(2) + text(1, 'LI'),
      elements: [
        { name: 'list', role: 'MyList', k: ['li1', 'li2'] },
        { name: 'li1', role: 'LI', parent: 'list', k: [0] },
        { name: 'li2', role: 'LI', parent: 'list', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['li1', 'li2', 'fig'],
      roleMap: { MyList: 'L' },
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('/L,');
  });

  it('declines when the Figure is the first tagged content on the page', async () => {
    const b = await buildDoc({
      content: drawing(2) + text(0) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['p1', 'p2'] },
        { name: 'p1', role: 'P', parent: 'doc', k: [0] },
        { name: 'p2', role: 'P', parent: 'doc', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p1', 'p2', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('No left and/or right MCID neighbor');
    expect(r.error).toContain('before and after the Figure');
    expect(b.kids('doc')).toHaveLength(2);
  });

  it('declines when other tagged content is drawn between the Figure\'s own MCIDs', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1) + drawing(3) + text(4),
      elements: [
        { name: 'doc', role: 'Document', k: ['p1', 'p2', 'p3'] },
        { name: 'p1', role: 'P', parent: 'doc', k: [0] },
        { name: 'p2', role: 'P', parent: 'doc', k: [1] },
        { name: 'p3', role: 'P', parent: 'doc', k: [4] },
        { name: 'fig', role: 'Figure', k: [2, 3], orphan: true },
      ],
      pageArr: ['p1', 'p2', 'fig', 'fig', 'p3'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('drawn between');
  });

  it('declines when the owning element lists its MCIDs in the opposite order to the content', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['p'] },
        { name: 'p', role: 'P', parent: 'doc', k: [1, 0] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p', 'p', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('opposite order');
    expect(numbersOf(b.kids('p'))).toEqual([1, 0]);
  });

  it('declines when the Figure\'s MCID is opened through a named property list it cannot read', async () => {
    const b = await buildDoc({
      content: text(0) + '/Figure /MC0 BDC 100 100 m 200 200 l S EMC\n' + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['p1', 'p2'] },
        { name: 'p1', role: 'P', parent: 'doc', k: [0] },
        { name: 'p2', role: 'P', parent: 'doc', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p1', 'p2', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('named property lists');
  });

  it('keeps the numeric-neighbour anchor when it works, without reading content order', async () => {
    // The Figure's MCID sits between two MCIDs of the same element, and the
    // page draws nothing: the old path must still succeed on its own.
    const b = await buildDoc({
      content: '',
      elements: [
        { name: 'doc', role: 'Document', k: ['p'] },
        { name: 'p', role: 'P', parent: 'doc', k: [0, 2] },
        { name: 'fig', role: 'Figure', k: [1], orphan: true },
      ],
      pageArr: ['p', 'fig', 'p'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc1')]);

    expect(r.success).toBe(true);
    expect(r.after).toContain('immediately after MCID 0');
  });

  it('returns the anchor without writing anything', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['p1', 'p2'] },
        { name: 'p1', role: 'P', parent: 'doc', k: [0] },
        { name: 'p2', role: 'P', parent: 'doc', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p1', 'p2', 'fig'],
    });
    const root = b.doc.context.lookup(b.doc.catalog.get(PDFName.of('StructTreeRoot')) as PDFRef, PDFDict);
    const pt = root.get(PDFName.of('ParentTree')) as PDFDict;
    const pageArr = (pt.get(PDFName.of('Nums')) as PDFArray).get(1) as PDFArray;

    const result = contentOrderAnchorForFigure(b.doc, 1, b.ref('fig'), [2], pageArr);

    expect(result).toEqual({ anchor: expect.objectContaining({ kind: 'common-ancestor', insertIndex: 1, leftMcid: 0, rightMcid: 1, leftPage: 1, rightPage: 1 }) });
    expect(b.kids('doc')).toHaveLength(2);
  });
});

// dispatchIssue is private; exercised through a cast, as in the other ai-analysis tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const analysis = aiAnalysisService as any;
const CONFIG = { tableFixMode: 'guidance-only', altTextMode: 'apply-to-pdf', listMode: 'auto-resolve-decorative', languageMode: 'apply-to-pdf', colorContrastMode: 'guidance-only', linkTextMode: 'guidance-only', formFieldMode: 'guidance-only', bookmarkMode: 'guidance-only', confidenceThreshold: 0.75, autoApplyHighConfidence: false } as AiRemediationConfig;

describe('the reattach suggestion', () => {
  it('flags a content-order placement for review and still applies it', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['p1', 'p2'] },
        { name: 'p1', role: 'P', parent: 'doc', k: [0] },
        { name: 'p2', role: 'P', parent: 'doc', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p1', 'p2', 'fig'],
    });

    expect(pdfStructureWriterService.inlineFigureAnchorKind(b.doc, 'figure_p1_mc2')).toBe('content-order');
    const res = await analysis.dispatchIssue(issueFor('figure_p1_mc2'), { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: b.doc } }, CONFIG, new Map(), new Map(), new Map(), new Map(), 'job', 'tenant', 'file.pdf');

    expect(res.suggestionType).toBe('inline-figure-reattach-fix');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.requiresManualReview).toBe(true);
    expect(res.guidance.startsWith(CONTENT_ORDER_PLACEMENT_GUIDANCE)).toBe(true);
    expect(CONTENT_ORDER_PLACEMENT_GUIDANCE).toBe('Placed by content order: check reading order.');
  });

  it('does not flag a placement by MCID neighbours', async () => {
    const b = await buildDoc({
      content: '',
      elements: [
        { name: 'doc', role: 'Document', k: ['p'] },
        { name: 'p', role: 'P', parent: 'doc', k: [0, 2] },
        { name: 'fig', role: 'Figure', k: [1], orphan: true },
      ],
      pageArr: ['p', 'fig', 'p'],
    });

    expect(pdfStructureWriterService.inlineFigureAnchorKind(b.doc, 'figure_p1_mc1')).toBe('mcid-neighbours');
    const res = await analysis.dispatchIssue(issueFor('figure_p1_mc1'), { isTagged: true, pages: [], parsedPdf: { pdfLibDoc: b.doc } }, CONFIG, new Map(), new Map(), new Map(), new Map(), 'job', 'tenant', 'file.pdf');

    expect(res.suggestionType).toBe('inline-figure-reattach-fix');
    expect(res.requiresManualReview).toBeUndefined();
  });

  it('reports no anchor when the fix would decline', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1),
      elements: [
        { name: 'p1', role: 'P', k: [0] },
        { name: 'p2', role: 'P', k: [1] },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p1', 'p2', 'fig'],
    });
    expect(pdfStructureWriterService.inlineFigureAnchorKind(b.doc, 'figure_p1_mc2')).toBeNull();
  });
});

describe('review findings: content order the fallback cannot read, MCR pages, reachability, indirect /K', () => {
  const namedText = (mcid: number) => `/P /MC${mcid} BDC BT /F1 12 Tf 72 ${700 - mcid * 20} Td (y) Tj ET EMC\n`;

  it('declines when a neighbour on the page is opened through a named property list (drawn P0, P2 named, Figure, P1)', async () => {
    const b = await buildDoc({
      content: text(0) + namedText(2) + drawing(3) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['p0', 'p2', 'p1'] },
        { name: 'p0', role: 'P', parent: 'doc', k: [0] },
        { name: 'p2', role: 'P', parent: 'doc', k: [2] },
        { name: 'p1', role: 'P', parent: 'doc', k: [1] },
        { name: 'fig', role: 'Figure', k: [3], orphan: true },
      ],
      pageArr: ['p0', 'p1', 'p2', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc3')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('named property lists');
    expect(b.kids('doc')).toHaveLength(3);
  });

  it('declines for a named neighbour before the Figure too (drawn 0, 1 named, Figure, 2)', async () => {
    const b = await buildDoc({
      content: text(0) + namedText(1) + drawing(3) + text(2),
      elements: [
        { name: 'doc', role: 'Document', k: ['p0', 'p1', 'p2'] },
        { name: 'p0', role: 'P', parent: 'doc', k: [0] },
        { name: 'p1', role: 'P', parent: 'doc', k: [1] },
        { name: 'p2', role: 'P', parent: 'doc', k: [2] },
        { name: 'fig', role: 'Figure', k: [3], orphan: true },
      ],
      pageArr: ['p0', 'p1', 'p2', 'fig'],
    });
    const res = contentOrderAnchorForFigure(b.doc, 1, b.ref('fig'), [3], parentTreeArray(b.doc, 0));
    expect(res).toEqual({ decline: expect.stringContaining('named property lists') });
  });

  it('declines when the neighbouring page it would read marks content with named property lists', async () => {
    const b = await buildDoc({
      content: text(0) + namedText(1),
      pageArr: ['p0', 'p1'],
      morePages: [{ content: drawing(0) + text(1), pageArr: ['fig', 'p2'] }],
      elements: [
        { name: 'doc', role: 'Document', k: ['p0', 'p1', 'p2'] },
        { name: 'p0', role: 'P', parent: 'doc', k: [0] },
        { name: 'p1', role: 'P', parent: 'doc', k: [1] },
        { name: 'p2', role: 'P', parent: 'doc', k: [1], page: 2 },
        { name: 'fig', role: 'Figure', k: [0], orphan: true, page: 2 },
      ],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p2_mc0')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('neighbouring page marks content with named property lists');
  });

  it('never matches an MCR into a Form XObject (/Stm) as a page MCID (/K [MCR(form, 0), 0, 1])', async () => {
    const b = await buildDoc({
      content: '/Fm0 Do\n' + text(0) + drawing(3) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['p'] },
        { name: 'p', role: 'P', parent: 'doc', k: [{ mcr: 0, stm: true }, 0, 1] },
        { name: 'fig', role: 'Figure', k: [3], orphan: true },
      ],
      pageArr: ['p', 'p', 'p', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc3')]);

    expect(r.success).toBe(true);
    const kids = b.kids('p');
    expect(kids).toHaveLength(4);
    expect(isRef(kids[2], b.ref('fig'))).toBe(true);
  });

  it('leaves a Figure\'s /Stm MCRs out of its page MCIDs', async () => {
    const b = await buildDoc({
      content: drawing(3),
      elements: [{ name: 'fig', role: 'Figure', k: [{ mcr: 0, stm: true }, 3, { mcr: 5 }], orphan: true }],
      pageArr: ['fig', 'fig', 'fig', 'fig', 'fig', 'fig'],
    });
    const figure = b.doc.context.lookup(b.ref('fig'), PDFDict);
    expect(figureMcidsOnPage(b.doc, figure, b.doc.getPage(0).ref)).toEqual([3, 5]);
  });

  it('reads an MCR with no /Pg as on its owner\'s page, not on every page', async () => {
    // Owner on page 1 with /K [MCR(0), MCR(0, page 2), MCR(1, page 2)]; page 2 draws 0, Figure(3), 1.
    const b = await buildDoc({
      content: text(0),
      pageArr: ['p'],
      morePages: [{ content: text(0) + drawing(3) + text(1), pageArr: ['p', 'p', 'p', 'fig'] }],
      elements: [
        { name: 'doc', role: 'Document', k: ['p'] },
        { name: 'p', role: 'P', parent: 'doc', k: [{ mcr: 0 }, { mcr: 0, page: 2 }, { mcr: 1, page: 2 }] },
        { name: 'fig', role: 'Figure', k: [3], orphan: true, page: 2 },
      ],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p2_mc3')]);

    expect(r.success).toBe(true);
    const kids = b.kids('p');
    expect(kids).toHaveLength(4);
    expect(isRef(kids[2], b.ref('fig'))).toBe(true);
  });

  it('declines an ancestor the root does not reach (both owners\' /P name an unlisted element), and reports no success', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1),
      elements: [
        // /P names the root, but the root's /K does not list it.
        { name: 'a', role: 'Div', k: ['l', 'r'], orphan: true, p: 'root' },
        { name: 'l', role: 'P', parent: 'root', k: [0], p: 'a' },
        { name: 'r', role: 'P', parent: 'root', k: [1], p: 'a' },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['l', 'r', 'fig'],
    });

    expect(contentOrderAnchorForFigure(b.doc, 1, b.ref('fig'), [2], parentTreeArray(b.doc, 0)))
      .toEqual({ decline: expect.stringContaining('nearest element holding the content on both sides is not reachable') });
    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(false);
    expect(r.error).toContain('not reachable from the structure tree root');
    expect(b.kids('a')).toHaveLength(2);
    expect(await disconnectedCount(b.doc)).toBe(1);
  });

  it('inserts into an owner whose /K is an indirect reference to its array', async () => {
    const b = await buildDoc({
      content: text(0) + drawing(2) + text(1),
      elements: [
        { name: 'doc', role: 'Document', k: ['p'] },
        { name: 'p', role: 'P', parent: 'doc', k: [0, 1], indirectK: true },
        { name: 'fig', role: 'Figure', k: [2], orphan: true },
      ],
      pageArr: ['p', 'p', 'fig'],
    });

    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc2')]);

    expect(r.success).toBe(true);
    expect(numbersOf(b.kids('p'))).toEqual([0, 'ref', 1]);
    expect(await disconnectedCount(b.doc)).toBe(0);
  });

  it('keeps a pending "check reading order" review when the disconnected-Figure issue is gone, until a person decides it', () => {
    const where = staleSuggestionPruneWhere('job-1', ['other-issue']);
    const pruned = (row: { suggestionType: string; requiresManualReview: boolean; manualReviewCompletedAt: Date | null }) =>
      !(where.NOT.suggestionType.in.includes(row.suggestionType) && row.requiresManualReview === where.NOT.requiresManualReview && row.manualReviewCompletedAt === where.NOT.manualReviewCompletedAt);
    expect(pruned({ suggestionType: 'inline-figure-reattach-fix', requiresManualReview: true, manualReviewCompletedAt: null })).toBe(false);
    expect(pruned({ suggestionType: 'inline-figure-reattach-fix', requiresManualReview: true, manualReviewCompletedAt: new Date() })).toBe(true);
    // A placement by MCID neighbours carries no review, and is pruned as before.
    expect(pruned({ suggestionType: 'inline-figure-reattach-fix', requiresManualReview: false, manualReviewCompletedAt: null })).toBe(true);
  });

  // Named property lists resolved through /Resources /Properties.
  const namedSpec = (named: string, properties?: Spec['properties'], inherited?: boolean): Spec => ({
    content: text(0) + named + drawing(3) + text(1),
    elements: [
      { name: 'doc', role: 'Document', k: ['p0', 'p1'] },
      { name: 'p0', role: 'P', parent: 'doc', k: [0] },
      { name: 'p1', role: 'P', parent: 'doc', k: [1] },
      { name: 'fig', role: 'Figure', k: [3], orphan: true },
    ],
    pageArr: ['p0', 'p1', 'p0', 'fig'],
    properties,
    inherited,
  });

  it('declines when a named property list carries an /MCID', async () => {
    const b = await buildDoc(namedSpec('/P /MC9 BDC BT /F1 12 Tf 72 500 Td (y) Tj ET EMC\n', { MC9: { MCID: 2 } }));
    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc3')]);
    expect(r.success).toBe(false);
    expect(r.error).toContain('marks tagged content with named property lists');
    expect(b.kids('doc')).toHaveLength(2);
  });

  it('ignores a named property list with no /MCID (an optional-content layer) and reattaches', async () => {
    const b = await buildDoc(namedSpec('/OC /oc1 BDC 0 0 m 10 10 l S EMC\n', { oc1: { Type: 'OCG' } }));
    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc3')]);
    expect(r.success).toBe(true);
    expect(isRef(b.kids('doc')[1], b.ref('fig'))).toBe(true);
    expect(await disconnectedCount(b.doc)).toBe(0);
  });

  it('declines when a named property list cannot be resolved', async () => {
    const b = await buildDoc(namedSpec('/OC /missing BDC 0 0 m 10 10 l S EMC\n', { oc1: { Type: 'OCG' } }));
    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc3')]);
    expect(r.success).toBe(false);
    expect(r.error).toContain('cannot resolve');
  });

  it('resolves named property lists through resources inherited from the page tree', async () => {
    const b = await buildDoc(namedSpec('/OC /oc1 BDC 0 0 m 10 10 l S EMC\n', { oc1: { Type: 'OCG' } }, true));
    expect(b.doc.getPage(0).node.get(PDFName.of('Resources'))).toBeUndefined();
    const [r] = pdfStructureWriterService.reattachInlineFigure(b.doc, [issueFor('figure_p1_mc3')]);
    expect(r.success).toBe(true);
  });
});
