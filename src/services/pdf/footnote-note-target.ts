/**
 * Footnote structure type by the document's declared PDF/UA part
 * (QC Theme E, PR (f) part iii).
 *
 * fixFootnoteStructure retargeted a flattened footnote style (e.g.
 * /TFN -> /P) to /FENote, which is a PDF 2.0 / PDF/UA-2 type. Ninja's
 * output declares PDF/UA-1 (pdfuaid:part=1) on a PDF 1.7 file, where
 * /FENote is not a standard type at all: checkers treat it as an unmapped
 * custom tag (measure.py nonstandard_roles_unmapped). For PDF/UA-1 the
 * standard type is /Note, and PDF/UA-1 7.9 requires every /Note to carry
 * a document-unique /ID (Matterhorn 19-003 / 19-004), which ISO 32000-1
 * 14.7.2 then requires to be indexed in the StructTreeRoot's /IDTree.
 *
 * So for anything but a declared PDF/UA-2 document: /RoleMap -> /Note,
 * a unique /ID per instance merged into /IDTree, and no NoteType attribute
 * or /Lbl+/LBody split (both are PDF 2.0 FENote shapes; an /Lbl or /LBody
 * outside an /LI is itself flagged under PDF 1.7). A PDF/UA-2 document
 * keeps the existing /FENote path.
 */
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFObject, PDFRef, PDFString } from 'pdf-lib';
import { readXmp } from './pdfx-claim';

const ID = PDFName.of('ID');
const K = PDFName.of('K');
const S = PDFName.of('S');
const ID_TREE = PDFName.of('IDTree');

/** The pdfuaid:part declared in the document's XMP (element or attribute form, any prefix), or undefined. */
export function declaredPdfUaPart(doc: PDFDocument): number | undefined {
  let xml: string;
  try {
    const xmp = readXmp(doc);
    if (!xmp) return undefined;
    xml = xmp.xml;
  } catch {
    return undefined;
  }
  const prefixes = new Set(['pdfuaid']);
  for (const m of xml.matchAll(/xmlns:([\w.-]+)\s*=\s*["']http:\/\/www\.aiim\.org\/pdfua\/ns\/id\/["']/g)) prefixes.add(m[1]);
  for (const prefix of prefixes) {
    const p = prefix.replace(/[.-]/g, '\\$&');
    const m = new RegExp(`${p}:part\\s*(?:=\\s*["']\\s*(\\d+)|>\\s*(\\d+))`).exec(xml);
    if (m) return Number(m[1] ?? m[2]);
  }
  return undefined;
}

function idText(v: PDFObject | undefined): string | undefined {
  return v instanceof PDFString || v instanceof PDFHexString ? v.decodeText() : undefined;
}

/** Every key -> value pair of a name tree (/Names leaves and /Kids), cycle-safe. */
function readNameTree(doc: PDFDocument, node: PDFObject | undefined, out: Map<string, PDFObject>, seen = new Set<PDFDict>()): void {
  const d = node instanceof PDFRef ? doc.context.lookup(node) : node;
  if (!(d instanceof PDFDict) || seen.has(d)) return;
  seen.add(d);
  const names = d.get(PDFName.of('Names'));
  const arr = names instanceof PDFRef ? doc.context.lookup(names) : names;
  if (arr instanceof PDFArray) {
    const items = arr.asArray();
    for (let i = 0; i + 1 < items.length; i += 2) {
      const key = idText(items[i]);
      if (key !== undefined) out.set(key, items[i + 1]);
    }
  }
  const kids = d.get(PDFName.of('Kids'));
  const kidArr = kids instanceof PDFRef ? doc.context.lookup(kids) : kids;
  if (kidArr instanceof PDFArray) for (const kid of kidArr.asArray()) readNameTree(doc, kid, out, seen);
}

/** How many structure elements carry each /ID value. */
function countElementIds(doc: PDFDocument, structRoot: PDFDict): Map<string, number> {
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  const rec = (k: PDFObject | undefined) => {
    const entries = k instanceof PDFArray ? k.asArray() : k !== undefined ? [k] : [];
    for (const e of entries) {
      if (e instanceof PDFRef) {
        if (seen.has(e.toString())) continue;
        seen.add(e.toString());
      }
      const d = e instanceof PDFRef ? doc.context.lookup(e) : e;
      if (!(d instanceof PDFDict) || !d.has(S)) continue;
      const id = idText(d.get(ID));
      if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
      rec(d.get(K));
    }
  };
  rec(structRoot.get(K));
  return counts;
}

/**
 * Gives every element in `refs` a document-unique /ID (an existing unique
 * one is kept) and writes a /IDTree holding every earlier entry plus these.
 */
export function assignNoteIds(doc: PDFDocument, structRoot: PDFDict, refs: PDFRef[]): { assigned: number; kept: number } {
  const tree = new Map<string, PDFObject>();
  readNameTree(doc, structRoot.get(ID_TREE), tree);
  const counts = countElementIds(doc, structRoot);
  const taken = (id: string) => tree.has(id) || (counts.get(id) ?? 0) > 0;

  let assigned = 0;
  let kept = 0;
  for (const ref of refs) {
    const dict = doc.context.lookup(ref);
    if (!(dict instanceof PDFDict)) continue;
    const current = idText(dict.get(ID));
    const treeTarget = current !== undefined ? tree.get(current) : undefined;
    const ownsTreeEntry = treeTarget === undefined || (treeTarget instanceof PDFRef && treeTarget.objectNumber === ref.objectNumber);
    if (current !== undefined && current !== '' && counts.get(current) === 1 && ownsTreeEntry) {
      tree.set(current, ref);
      kept++;
      continue;
    }
    if (current !== undefined) {
      counts.set(current, (counts.get(current) ?? 1) - 1);
      // Drop a tree entry that named this element under the ID it is losing.
      if (treeTarget instanceof PDFRef && treeTarget.objectNumber === ref.objectNumber) tree.delete(current);
    }
    let id = `note-${ref.objectNumber}`;
    for (let n = 2; taken(id); n++) id = `note-${ref.objectNumber}-${n}`;
    dict.set(ID, PDFString.of(id));
    counts.set(id, 1);
    tree.set(id, ref);
    assigned++;
  }

  // One flat leaf, keys in sorted order as a name tree requires.
  const flat: PDFObject[] = [];
  for (const key of [...tree.keys()].sort()) flat.push(PDFString.of(key), tree.get(key) as PDFObject);
  structRoot.set(ID_TREE, doc.context.register(doc.context.obj({ Names: doc.context.obj(flat) })));
  return { assigned, kept };
}

/** /RoleMap customTag -> /Note plus a unique /ID on every instance (see the header comment). */
export function retargetFootnotesToNote(
  doc: PDFDocument,
  structRoot: PDFDict,
  roleMap: PDFDict,
  customTag: string,
  refs: PDFRef[],
): { before: string; after: string } {
  const previous = roleMap.get(PDFName.of(customTag))?.toString() ?? 'missing';
  roleMap.set(PDFName.of(customTag), PDFName.of('Note'));
  const { assigned, kept } = assignNoteIds(doc, structRoot, refs);
  return {
    before: `/${customTag} -> ${previous}, ${refs.length} footnote element(s) with no /Note type and no /ID`,
    after: `/${customTag} -> /Note (PDF/UA-1); unique /ID on all ${refs.length} element(s) ` +
      `(${assigned} assigned, ${kept} existing kept), indexed in /IDTree`,
  };
}
