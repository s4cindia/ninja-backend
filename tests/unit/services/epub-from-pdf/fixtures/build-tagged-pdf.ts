/**
 * Builds small synthetic tagged PDFs in-test (pdf-lib), for the EPUB
 * converter's unit tests. Never real content: these repos are public.
 *
 * Page content is raw content-stream text; {F1} {F2} {F3} are replaced by
 * the resource names of Helvetica, Helvetica-Bold and Helvetica-Oblique.
 * Use mc(tag, mcid, text, font) for a marked-content text run.
 *
 * `xobjects` adds image and form XObjects to every page's resources, drawn
 * from page content with `/Name Do` (see figureImage()).
 */

import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString, StandardFonts,
  type PDFObject, PDFBool,
} from 'pdf-lib';

export type SynthKid =
  | SynthElement
  | { mcid: number; page?: number }
  | { link: { uri?: string; destPage?: number; namedDest?: string }; page: number };

export interface SynthElement {
  tag: string;
  page?: number;
  kids?: SynthKid[];
  alt?: string;
  actualText?: string;
  lang?: string;
  id?: string;
  title?: string;
  expansion?: string;
  /** /A: one attribute dict, or several (a number in the list is a revision number). */
  attrs?: Record<string, unknown> | (Record<string, unknown> | number)[];
  classes?: string[];
  /** A name other elements' `refs` can use (/Ref, PDF 2.0). */
  name?: string;
  /** /Ref: the named elements this one refers to. */
  refs?: string[];
}

export interface SynthOutline { title: string; page: number; children?: SynthOutline[] }

/** An image XObject: raw samples, 8 bits per component. */
export interface SynthImage {
  image: {
    width: number;
    height: number;
    colorSpace: 'DeviceRGB' | 'DeviceGray' | 'DeviceCMYK';
    data: Uint8Array;
    /** A DeviceGray soft mask, width x height bytes. */
    smask?: Uint8Array;
  };
}

/** A form XObject: content (which may hold its own marked content) and its BBox. */
export interface SynthForm { form: { content: string; bbox: [number, number, number, number] } }

export interface SynthPdf {
  pages: string[];
  tree?: SynthElement[];
  roleMap?: Record<string, string>;
  classMap?: Record<string, Record<string, unknown>>;
  lang?: string;
  title?: string;
  xmpTitle?: string;
  /** XMP xmpMM ids, written as attributes of rdf:Description (or as elements). */
  xmpIds?: { documentId?: string; instanceId?: string; asElements?: boolean };
  /** XMP dc:creator entries (an rdf:Seq). */
  xmpCreators?: string[];
  /** PageLabels ranges: start page index, style (D, r, R, a, A), optional prefix and start number. */
  pageLabels?: { start: number; style?: string; prefix?: string; st?: number }[];
  outline?: SynthOutline[];
  namedDests?: Record<string, number>;
  /** Omit StructTreeRoot and MarkInfo entirely (an untagged PDF). */
  untagged?: boolean;
  /** Make the first element's first child point back at the element (a cycle). */
  cycle?: boolean;
  /** Image and form XObjects, by resource name, available on every page. */
  xobjects?: Record<string, SynthImage | SynthForm>;
}

export const mc = (tag: string, mcid: number, text: string, font = '{F1}', y = 700) =>
  `/${tag} <</MCID ${mcid}>> BDC BT ${font} 12 Tf 72 ${y} Td (${text}) Tj ET EMC\n`;

/** Draws XObject `name` as marked content `mcid`, scaled to w x h at (x, y). */
export const figureImage = (name: string, mcid: number, x: number, y: number, w: number, h: number, tag = 'Figure') =>
  `/${tag} <</MCID ${mcid}>> BDC q ${w} 0 0 ${h} ${x} ${y} cm /${name} Do Q EMC\n`;

export const artifact = (text: string, y = 760) =>
  `/Artifact BMC BT {F1} 9 Tf 72 ${y} Td (${text}) Tj ET EMC\n`;

/** Converts plain JS attribute values: strings starting with "/" are names, others PDF strings. */
function attrValue(doc: PDFDocument, v: unknown): PDFObject {
  if (typeof v === 'number') return PDFNumber.of(v);
  if (typeof v === 'boolean') return PDFBool.of(v);
  if (typeof v === 'string') return v.startsWith('/') ? PDFName.of(v.slice(1)) : PDFString.of(v);
  if (Array.isArray(v)) return doc.context.obj(v.map((x) => attrValue(doc, x)));
  throw new Error(`unsupported attribute value ${String(v)}`);
}

function attrDict(doc: PDFDocument, attrs: Record<string, unknown>): PDFDict {
  const d = doc.context.obj({});
  for (const [k, v] of Object.entries(attrs)) d.set(PDFName.of(k), attrValue(doc, v));
  return d;
}

const text = (s: string) => PDFHexString.fromText(s);

export async function buildTaggedPdf(spec: SynthPdf): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const fonts = [
    await doc.embedFont(StandardFonts.Helvetica),
    await doc.embedFont(StandardFonts.HelveticaBold),
    await doc.embedFont(StandardFonts.HelveticaOblique),
  ];
  const pageRefs: PDFRef[] = [];

  const xobjectRefs: Record<string, PDFRef> = {};
  for (const [name, x] of Object.entries(spec.xobjects ?? {})) {
    if ('image' in x) {
      const { width, height, colorSpace, data, smask } = x.image;
      const dict: Record<string, unknown> = { Type: 'XObject', Subtype: 'Image', Width: width, Height: height, ColorSpace: colorSpace, BitsPerComponent: 8 };
      if (smask) {
        dict.SMask = doc.context.register(doc.context.stream(smask, {
          Type: 'XObject', Subtype: 'Image', Width: width, Height: height, ColorSpace: 'DeviceGray', BitsPerComponent: 8,
        }));
      }
      xobjectRefs[name] = doc.context.register(doc.context.stream(data, dict as never));
    }
    // Forms are registered per page below, once that page's font names exist.
  }

  for (const content of spec.pages) {
    const page = doc.addPage([612, 792]);
    const keys = fonts.map((f, i) => page.node.newFontDictionary(`F${i + 1}`, f.ref).decodeText());
    if (spec.xobjects) {
      const xdict = doc.context.obj({});
      for (const [name, x] of Object.entries(spec.xobjects)) {
        if ('form' in x) {
          const body = x.form.content.replace(/\{F([123])\}/g, (_m, k) => `/${keys[Number(k) - 1]}`);
          const res = doc.context.obj({});
          res.set(PDFName.of('Font'), page.node.Resources()!.lookup(PDFName.of('Font'))!);
          xdict.set(PDFName.of(name), doc.context.register(doc.context.stream(body, {
            Type: 'XObject', Subtype: 'Form', BBox: x.form.bbox, Resources: res,
          } as never)));
        } else {
          xdict.set(PDFName.of(name), xobjectRefs[name]);
        }
      }
      page.node.Resources()!.set(PDFName.of('XObject'), xdict);
    }
    const body = content.replace(/\{F([123])\}/g, (_m, n) => `/${keys[Number(n) - 1]}`);
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(body)));
    pageRefs.push(page.ref);
  }

  const catalog = doc.catalog;
  if (spec.lang) catalog.set(PDFName.of('Lang'), PDFString.of(spec.lang));
  if (spec.title) doc.setTitle(spec.title);

  if (spec.xmpTitle || spec.xmpIds || spec.xmpCreators) {
    const ids = spec.xmpIds ?? {};
    const idList: [string, string | undefined][] = [['DocumentID', ids.documentId], ['InstanceID', ids.instanceId]];
    const idAttrs = ids.asElements ? '' : idList.filter(([, v]) => v).map(([k, v]) => ` xmpMM:${k}="${v}"`).join('');
    const idElements = ids.asElements ? idList.filter(([, v]) => v).map(([k, v]) => `<xmpMM:${k}>${v}</xmpMM:${k}>`).join('') : '';
    const title = (spec.xmpTitle ? `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${spec.xmpTitle}</rdf:li></rdf:Alt></dc:title>` : '')
      + (spec.xmpCreators ? `<dc:creator><rdf:Seq>${spec.xmpCreators.map((c) => `<rdf:li>${c}</rdf:li>`).join('')}</rdf:Seq></dc:creator>` : '');
    const xmp = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"${idAttrs}>${title}${idElements}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
    const stream = doc.context.stream(xmp, { Type: 'Metadata', Subtype: 'XML' });
    catalog.set(PDFName.of('Metadata'), doc.context.register(stream));
  }

  if (spec.pageLabels) {
    const nums: PDFObject[] = [];
    for (const r of spec.pageLabels) {
      const d = doc.context.obj({});
      if (r.style) d.set(PDFName.of('S'), PDFName.of(r.style));
      if (r.prefix) d.set(PDFName.of('P'), PDFString.of(r.prefix));
      if (r.st) d.set(PDFName.of('St'), PDFNumber.of(r.st));
      nums.push(PDFNumber.of(r.start), d);
    }
    catalog.set(PDFName.of('PageLabels'), doc.context.obj({ Nums: doc.context.obj(nums) }));
  }

  const destArray = (page: number) => doc.context.obj([pageRefs[page], PDFName.of('Fit')]);

  if (spec.namedDests) {
    const names: PDFObject[] = [];
    for (const [name, page] of Object.entries(spec.namedDests).sort(([a], [b]) => a.localeCompare(b))) {
      names.push(PDFString.of(name), destArray(page));
    }
    catalog.set(PDFName.of('Names'), doc.context.obj({ Dests: doc.context.obj({ Names: doc.context.obj(names) }) }));
  }

  if (spec.outline) {
    const outlinesRef = doc.context.nextRef();
    const build = (items: SynthOutline[], parent: PDFRef): PDFRef[] => {
      const refs = items.map(() => doc.context.nextRef());
      items.forEach((item, i) => {
        const d = doc.context.obj({});
        d.set(PDFName.of('Title'), text(item.title));
        d.set(PDFName.of('Parent'), parent);
        d.set(PDFName.of('Dest'), destArray(item.page));
        if (i > 0) d.set(PDFName.of('Prev'), refs[i - 1]);
        if (i < items.length - 1) d.set(PDFName.of('Next'), refs[i + 1]);
        if (item.children?.length) {
          const kids = build(item.children, refs[i]);
          d.set(PDFName.of('First'), kids[0]);
          d.set(PDFName.of('Last'), kids[kids.length - 1]);
          d.set(PDFName.of('Count'), PDFNumber.of(kids.length));
        }
        doc.context.assign(refs[i], d);
      });
      return refs;
    };
    const top = build(spec.outline, outlinesRef);
    doc.context.assign(outlinesRef, doc.context.obj({ Type: 'Outlines', First: top[0], Last: top[top.length - 1], Count: top.length }));
    catalog.set(PDFName.of('Outlines'), outlinesRef);
  }

  if (spec.untagged) return doc.save({ useObjectStreams: false });

  catalog.set(PDFName.of('MarkInfo'), doc.context.obj({ Marked: true }));
  const rootRef = doc.context.nextRef();

  const named = new Map<string, PDFRef>();
  const withRefs: { dict: PDFDict; refs: string[] }[] = [];
  const buildElement = (el: SynthElement, parentRef: PDFRef, inheritedPage: number): PDFRef => {
    const ref = doc.context.nextRef();
    if (el.name) named.set(el.name, ref);
    const page = el.page ?? inheritedPage;
    const d = doc.context.obj({ Type: 'StructElem', S: el.tag });
    d.set(PDFName.of('P'), parentRef);
    d.set(PDFName.of('Pg'), pageRefs[page]);
    if (el.alt !== undefined) d.set(PDFName.of('Alt'), text(el.alt));
    if (el.actualText !== undefined) d.set(PDFName.of('ActualText'), text(el.actualText));
    if (el.lang) d.set(PDFName.of('Lang'), PDFString.of(el.lang));
    if (el.id) d.set(PDFName.of('ID'), PDFString.of(el.id));
    if (el.title) d.set(PDFName.of('T'), text(el.title));
    if (el.expansion) d.set(PDFName.of('E'), text(el.expansion));
    if (el.attrs) {
      d.set(PDFName.of('A'), Array.isArray(el.attrs)
        ? doc.context.obj(el.attrs.map((a) => (typeof a === 'number' ? PDFNumber.of(a) : attrDict(doc, a))))
        : attrDict(doc, el.attrs));
    }
    if (el.classes) {
      d.set(PDFName.of('C'), el.classes.length === 1 ? PDFName.of(el.classes[0]) : doc.context.obj(el.classes.map((c) => PDFName.of(c))));
    }
    const kids: PDFObject[] = [];
    for (const kid of el.kids ?? []) {
      if ('tag' in kid) {
        kids.push(buildElement(kid, ref, page));
      } else if ('mcid' in kid) {
        const kidPage = kid.page ?? page;
        kids.push(kidPage === page
          ? PDFNumber.of(kid.mcid)
          : doc.context.obj({ Type: 'MCR', Pg: pageRefs[kidPage], MCID: kid.mcid }));
      } else {
        const annot = doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [72, 690, 200, 710] });
        if (kid.link.uri) annot.set(PDFName.of('A'), doc.context.obj({ S: 'URI', URI: PDFString.of(kid.link.uri) }));
        if (kid.link.destPage !== undefined) annot.set(PDFName.of('Dest'), destArray(kid.link.destPage));
        if (kid.link.namedDest) annot.set(PDFName.of('A'), doc.context.obj({ S: 'GoTo', D: PDFString.of(kid.link.namedDest) }));
        const annotRef = doc.context.register(annot);
        const pageNode = doc.getPages()[kid.page].node;
        const annots = pageNode.lookup(PDFName.of('Annots'));
        if (annots instanceof PDFArray) annots.push(annotRef);
        else pageNode.set(PDFName.of('Annots'), doc.context.obj([annotRef]));
        kids.push(doc.context.obj({ Type: 'OBJR', Obj: annotRef, Pg: pageRefs[kid.page] }));
      }
    }
    if (spec.cycle && el === spec.tree?.[0]) kids.unshift(ref);
    if (el.refs) withRefs.push({ dict: d, refs: el.refs });
    d.set(PDFName.of('K'), kids.length === 1 ? kids[0] : doc.context.obj(kids));
    doc.context.assign(ref, d);
    return ref;
  };

  const top = (spec.tree ?? []).map((el) => buildElement(el, rootRef, 0));
  for (const { dict, refs } of withRefs) dict.set(PDFName.of('Ref'), doc.context.obj(refs.map((n) => named.get(n)!)));
  const root = doc.context.obj({ Type: 'StructTreeRoot', K: doc.context.obj(top) });
  if (spec.roleMap) {
    const rm = doc.context.obj({});
    for (const [k, v] of Object.entries(spec.roleMap)) rm.set(PDFName.of(k), PDFName.of(v));
    root.set(PDFName.of('RoleMap'), rm);
  }
  if (spec.classMap) {
    const cm = doc.context.obj({});
    for (const [k, v] of Object.entries(spec.classMap)) cm.set(PDFName.of(k), attrDict(doc, v));
    root.set(PDFName.of('ClassMap'), cm);
  }
  doc.context.assign(rootRef, root);
  catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  return doc.save({ useObjectStreams: false });
}
