/**
 * The comprehensive parser's structure tree now (a) dereferences the
 * indirect StructTreeRoot and indirect elements a real file uses, and
 * (b) records each element's role resolved through /RoleMap, so the
 * Matterhorn 19-003/004 Note-ID checks actually see the document's Notes,
 * including custom tags mapped to /Note (e.g. /TFN). Synthetic trees built
 * in-test with pdf-lib.
 */
import { describe, it, expect } from 'vitest';
import { PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from 'pdf-lib';
import { pdfComprehensiveParserService } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import type { PdfParseResult, PdfStructureNode } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import { pdfSupplementalValidator } from '../../../../src/services/pdf/validators/pdf-supplemental.validator';
import { resolveStructureRole } from '../../../../src/services/pdf/structure-role';

// Private methods, exercised via cast like the other suites here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const parser = pdfComprehensiveParserService as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const supplemental = pdfSupplementalValidator as any;

type Kid = number | PDFRef;

/** A doc whose StructTreeRoot is an indirect object holding indirect elements, as real files do. */
async function build(roleMap: Record<string, string> = {}) {
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]);
  const el = (tag: string, kids: Kid[], extra: Record<string, unknown> = {}) =>
    doc.context.register(doc.context.obj({ Type: PDFName.of('StructElem'), S: PDFName.of(tag), K: kids, ...extra } as never));
  const finish = (top: PDFRef[]) => {
    const rm = doc.context.obj({});
    for (const [k, v] of Object.entries(roleMap)) rm.set(PDFName.of(k), PDFName.of(v));
    const root = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: top, RoleMap: rm }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), root);
    return doc;
  };
  return { doc, el, finish };
}

const tree = (doc: PDFDocument): PdfStructureNode[] => parser.extractStructureTree(doc);
const flatten = (nodes: PdfStructureNode[]): PdfStructureNode[] => nodes.flatMap((n) => [n, ...flatten(n.children ?? [])]);
const noteIssues = (nodes: PdfStructureNode[]) =>
  supplemental.checkNoteIds({ structureTree: nodes } as PdfParseResult) as Array<{ code: string; message: string }>;

describe('parser structure tree: indirect objects and RoleMap roles', () => {
  it('reads an indirect StructTreeRoot and indirect elements (it used to return an empty tree)', async () => {
    const { el, finish } = await build();
    const p = el('P', [0]);
    const sect = el('Sect', [p]);
    const doc = finish([el('Document', [sect])]);

    const nodes = tree(doc);
    expect(flatten(nodes).map((n) => n.type)).toEqual(['Document', 'Sect', 'P']);
  });

  it('keeps the raw tag as type and records the resolved standard role', async () => {
    const { el, finish } = await build({ TFN: 'Note', Side: 'Aside2', Aside2: 'Note', ParaX: 'P' });
    const doc = finish([el('Document', [el('TFN', [0]), el('Side', [1]), el('ParaX', [2]), el('Unmapped', [3])])]);

    const byType = new Map(flatten(tree(doc)).map((n) => [n.type, n.role]));
    expect(byType.get('TFN')).toBe('Note');
    expect(byType.get('Side')).toBe('Note'); // through a chain of custom tags
    expect(byType.get('ParaX')).toBe('P');
    expect(byType.get('Unmapped')).toBe('Unmapped');
    expect(byType.get('Document')).toBe('Document');
  });

  it('reads an /ID written as a hex string as well as a literal one', async () => {
    const { el, finish } = await build();
    const doc = finish([
      el('Note', [0], { ID: PDFHexString.fromText('fn-hex') }),
      el('Note', [1], { ID: PDFString.of('fn-lit') }),
    ]);
    expect(flatten(tree(doc)).map((n) => n.id)).toEqual(['fn-hex', 'fn-lit']);
  });

  it('terminates on a cyclic tree (an element listing its own ancestor as a kid)', async () => {
    const { doc, el, finish } = await build();
    const child = el('P', [0]);
    const parent = el('Sect', [child]);
    (doc.context.lookup(child, PDFDict)).set(PDFName.of('K'), doc.context.obj([parent]));
    finish([parent]);

    expect(flatten(tree(doc)).map((n) => n.type)).toEqual(['Sect', 'P']);
  });
});

describe('resolveStructureRole', () => {
  it('stops at a standard type, an unmapped tag, or a cycle', () => {
    const rm = new Map([['A', 'B'], ['B', 'A'], ['P', 'H1'], ['X', 'Figure']]);
    expect(resolveStructureRole('X', rm)).toBe('Figure');
    expect(resolveStructureRole('P', rm)).toBe('P'); // a standard type is never remapped
    expect(['A', 'B']).toContain(resolveStructureRole('A', rm));
    expect(resolveStructureRole('Z', rm)).toBe('Z');
  });
});

describe('Matterhorn 19-003/004 on the parsed tree', () => {
  it('flags a custom tag mapped to /Note that has no /ID (19-003), one issue per such Note', async () => {
    const { el, finish } = await build({ TFN: 'Note' });
    const doc = finish([el('Document', [el('TFN', [0]), el('TFN', [1]), el('P', [2])])]);

    const issues = noteIssues(tree(doc));
    expect(issues.map((i) => i.code)).toEqual(['MATTERHORN-19-003', 'MATTERHORN-19-003']);
  });

  it('flags a duplicated ID across role-mapped and standard Notes (19-004)', async () => {
    const { el, finish } = await build({ TFN: 'Note' });
    const doc = finish([el('Document', [
      el('TFN', [0], { ID: PDFString.of('dup') }),
      el('Note', [1], { ID: PDFString.of('dup') }),
    ])]);

    const issues = noteIssues(tree(doc));
    expect(issues.map((i) => i.code)).toEqual(['MATTERHORN-19-004']);
    expect(issues[0].message).toContain('"dup"');
  });

  it('raises nothing when every Note has a unique ID, and ignores non-Note elements without one', async () => {
    const { el, finish } = await build({ TFN: 'Note' });
    const doc = finish([el('Document', [
      el('TFN', [0], { ID: PDFString.of('fn-1') }),
      el('Note', [1], { ID: PDFHexString.fromText('fn-2') }),
      el('P', [2]),
    ])]);

    expect(noteIssues(tree(doc))).toEqual([]);
  });
});
