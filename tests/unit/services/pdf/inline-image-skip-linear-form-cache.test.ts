/**
 * Cost fixes, outputs unchanged, all content invented:
 * - the inline-image skipper (marked-content-balance.ts) tokenizes each part
 *   of a page once, not the whole rest of the page per inline image;
 * - a Form drawn many times is decoded and scanned once (figure-own-content
 *   scan, the writer's XObject lookup and the overlap check's Form check).
 * The tokenizer is wrapped to count what it reads; it still tokenizes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PDFDocument, PDFName, PDFDict } from 'pdf-lib';

const read = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../../../../src/services/zone-extractor/seam-c/content-stream', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/services/zone-extractor/seam-c/content-stream')>();
  return {
    ...actual,
    tokenize: (s: string) => {
      read.calls.push(s);
      return actual.tokenize(s);
    },
  };
});

import { tokenize } from '../../../../src/services/zone-extractor/seam-c/content-stream';
import { blankInlineImageData, markedContentBalance, type MarkedContentBalance } from '../../../../src/services/pdf/marked-content-balance';
import { mcidOwnContentKinds, type OwnContentLookup, type OwnContentXObject } from '../../../../src/services/pdf/figure-own-content';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';

beforeEach(() => { read.calls.length = 0; });
const charsRead = () => read.calls.reduce((sum, s) => sum + s.length, 0);

/** The skipper as it was before this change (tokenize the whole rest after each image), to compare against. */
function reference(content: string): { blanked: string; balance: MarkedContentBalance } {
  const END = /[\x00\t\n\f\r ]EI(?=[\x00\t\n\f\r ]|$)/g;
  const tokens: Array<ReturnType<typeof tokenize>[number]> = [];
  const ranges: Array<[number, number]> = [];
  let base = 0;
  outer: for (;;) {
    const part = tokenize(content.slice(base));
    let resumeAt: number | null = null;
    let lastOp: string | null = null;
    for (const tk of part) {
      tokens.push({ ...tk, start: tk.start + base, end: tk.end + base });
      if (tk.t !== 'op') continue;
      if (tk.v === 'ID' && lastOp === 'BI') {
        const dataStart = base + tk.end + 1;
        END.lastIndex = dataStart;
        const ei = END.exec(content);
        if (!ei) { ranges.push([Math.min(dataStart, content.length), content.length]); break outer; }
        const eiStart = ei.index + 1;
        ranges.push([dataStart, eiStart]);
        tokens.push({ t: 'op', v: 'EI', start: eiStart, end: eiStart + 2 });
        resumeAt = eiStart + 2;
        break;
      }
      lastOp = tk.v;
    }
    if (resumeAt === null) break;
    base = resumeAt;
  }
  let blanked = '';
  let at = 0;
  for (const [s, e] of ranges) { blanked += content.slice(at, s) + ' '.repeat(e - s); at = e; }
  blanked = ranges.length ? blanked + content.slice(at) : content;
  let opens = 0; let closes = 0; let depth = 0; let strayCloses = 0; let dictDepth = 0;
  for (const tk of tokens) {
    if (tk.t === '<<') { dictDepth++; continue; }
    if (tk.t === '>>') { if (dictDepth > 0) dictDepth--; continue; }
    if (tk.t !== 'op' || dictDepth > 0) continue;
    if (tk.v === 'BMC' || tk.v === 'BDC') { opens++; depth++; } else if (tk.v === 'EMC') { closes++; if (depth > 0) depth--; else strayCloses++; }
  }
  return { blanked, balance: { opens, closes, unclosed: depth, strayCloses } };
}

const IMAGE = 'BI /W 2 /H 2 /BPC 8 /CS /G ID ';
/** Pieces that land around and across the places the skipper cuts: `ID` in strings, comments, names and longer operators. */
const PIECES = [
  IMAGE, IMAGE, '(', ')', '<', '>', '%', '\n', ' ', ' EI ', '\x00EI ', ' EI', 'ID', 'ID ', '(a ID b) Tj ', '% ID here\n',
  'BID ', 'IDX ', '/ID ', '<4944> ', 'BT (x) Tj ET ', '/P <</MCID 1 >>BDC ', '/Artifact BMC ', 'EMC ', 'q 1 0 0 1 0 0 cm ',
  '<< /K true ID >> ', '\\) ', '((ID)) ',
];

describe('inline-image skipper: same output as before', () => {
  it('blanks the same data and counts the same balance on 3000 mixed streams', () => {
    let seed = 7;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let c = 0; c < 3000; c++) {
      let s = '';
      const len = 1 + rand(40);
      for (let i = 0; i < len; i++) s += PIECES[rand(PIECES.length)];
      const want = reference(s);
      expect(blankInlineImageData(s), JSON.stringify(s)).toBe(want.blanked);
      expect(markedContentBalance(s), JSON.stringify(s)).toEqual(want.balance);
    }
  });

  it('a string holding `ID` that a cut splits, and `ID` running on as `IDX`, are read whole', () => {
    const s = 'BI /W 1 ID (x ID y) Tj IDX ID \x01( EI /P <</MCID 1 >>BDC EMC';
    expect(blankInlineImageData(s)).toBe(reference(s).blanked);
    expect(markedContentBalance(s)).toEqual({ opens: 1, closes: 1, unclosed: 0, strayCloses: 0 });
  });
});

describe('inline-image skipper: stress', () => {
  it('reads a page of 5000 inline images, each followed by text, in one pass', () => {
    const page = Array.from({ length: 5000 }, (_, i) => `/P <</MCID ${i} >>BDC ${IMAGE}(<%\x00 EI BT (word ${i}) Tj ET EMC\n`).join('');
    const started = Date.now();
    const blanked = blankInlineImageData(page);
    const balance = markedContentBalance(page);
    const elapsed = Date.now() - started;
    expect(blanked.length).toBe(page.length);
    expect(tokenize(blanked).filter((tk) => tk.t === 'op' && tk.v === 'EI')).toHaveLength(5000);
    expect(balance).toEqual({ opens: 5000, closes: 5000, unclosed: 0, strayCloses: 0 });
    // Before: the rest of the page was tokenized once per image (about 2500 pages' worth here).
    read.calls.length = 0;
    blankInlineImageData(page);
    expect(charsRead()).toBeLessThanOrEqual(2 * page.length);
    expect(elapsed).toBeLessThan(5000);
  });

  it('a long string full of `ID` is read in a bounded number of passes', () => {
    const page = `BT (${'ID '.repeat(20000)}) Tj ET ${IMAGE}( EI`;
    blankInlineImageData(page);
    expect(charsRead()).toBeLessThanOrEqual(6 * page.length);
    expect(blankInlineImageData(page)).toBe(reference(page).blanked);
  });
});

describe('a Form drawn many times is scanned once', () => {
  /** A lookup that gives back the same object for a name, as the writer's does. */
  function lookupOf(forms: Record<string, string>): OwnContentLookup {
    const objects = new Map<string, OwnContentXObject>();
    const lookup: OwnContentLookup = (name) => {
      if (name.startsWith('Im')) return { kind: 'image' };
      if (!(name in forms)) return null;
      if (!objects.has(name)) objects.set(name, { kind: 'form', content: forms[name], lookup });
      return objects.get(name)!;
    };
    return lookup;
  }

  it('500 placements of a Form that itself places another 500 times read the inner Form once', () => {
    const inner = 'q 1 0 0 1 0 0 cm /Im0 Do Q 0 0 m 1 1 l S';
    const lookup = lookupOf({ Fm0: '/Fm1 Do\n'.repeat(500), Fm1: inner });
    const kinds = mcidOwnContentKinds(`/Figure <</MCID 0 >>BDC\n${'/Fm0 Do\n'.repeat(500)}EMC`, new Set([0]), lookup);
    expect(kinds).toEqual({ raster: true, text: false, drawing: true, unknown: false });
    expect(read.calls.filter((s) => s === inner)).toHaveLength(1);
    expect(read.calls.filter((s) => s === '/Fm1 Do\n'.repeat(500))).toHaveLength(1);
  });

  it('a Form reached at two depths is read at each: past the depth limit it still gives no verdict', () => {
    const forms = { A: '/B Do', B: '/C Do', C: '/X Do', X: '/Y Do', Y: '0 0 m 1 1 l S' };
    for (const order of ['/X Do /A Do', '/A Do /X Do']) {
      const kinds = mcidOwnContentKinds(`/Figure <</MCID 0 >>BDC ${order} EMC`, new Set([0]), lookupOf(forms));
      expect(kinds.unknown, order).toBe(true);
    }
    expect(mcidOwnContentKinds('/Figure <</MCID 0 >>BDC /X Do EMC', new Set([0]), lookupOf(forms)).unknown).toBe(false);
  });
});

describe('figureCoversOtherTaggedContent: a photo Form placed many times is checked once', () => {
  async function pageWithForm(content: string, formContent: string) {
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 800]);
    page.node.setXObject(PDFName.of('Im0'), doc.context.register(doc.context.flateStream(new Uint8Array(100), { Type: 'XObject', Subtype: 'Image', Width: 10, Height: 10, ColorSpace: 'DeviceGray', BitsPerComponent: 8 })));
    page.node.setXObject(PDFName.of('Fm0'), doc.context.register(doc.context.flateStream(new TextEncoder().encode(formContent), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 10, 10] })));
    writePageContent(doc, 1, content);
    const figureRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), K: [0], Pg: page.ref }));
    const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: [figureRef] }));
    (doc.context.lookup(figureRef) as PDFDict).set(PDFName.of('P'), documentRef);
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef })));
    return doc;
  }

  const FRAME = '/Figure <</MCID 0 >>BDC\n10 10 m 300 10 l 300 300 l 10 300 l s\nEMC\n';
  const formContent = 'q 10 0 0 10 0 0 cm /Im0 Do Q';
  const tiles = (n: number, x0: number) => Array.from({ length: n }, (_, i) => `q 1 0 0 1 ${x0 + (i % 10) * 12} ${400 + Math.floor(i / 10) * 12} cm /Fm0 Do Q`).join('\n');

  it('300 tiles outside the frame: not covered, and the Form read once', async () => {
    const doc = await pageWithForm(`${FRAME}/Figure <</MCID 1 >>BDC\n${tiles(300, 320)}\nEMC\n`, formContent);
    read.calls.length = 0;
    expect(pdfStructureWriterService.figureCoversOtherTaggedContent(doc, 'figure_p1_mc0')).toBe(false);
    expect(read.calls.filter((s) => s === formContent)).toHaveLength(1);
  });

  it('the same tiles with one under the frame: covered, as before', async () => {
    const doc = await pageWithForm(`${FRAME}/Figure <</MCID 1 >>BDC\n${tiles(300, 320)}\nq 1 0 0 1 100 100 cm /Fm0 Do Q\nEMC\n`, formContent);
    expect(pdfStructureWriterService.figureCoversOtherTaggedContent(doc, 'figure_p1_mc0')).toBe(true);
  });
});
