import { describe, it, expect, vi } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import {
  markedContentBalance,
  imbalanceOf,
  refusalMark,
  refusalsSince,
  MarkedContentImbalanceError,
  MARKED_CONTENT_IMBALANCE_MARKER,
} from '../../../../src/services/pdf/marked-content-balance';
import {
  decodePageContent,
  writePageContent,
  snapshotPageContents,
  restorePageContents,
} from '../../../../src/services/pdf/pdf-content-stream-io';

vi.mock('../../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const BALANCED =
  '/Artifact BMC\nBT /F1 9 Tf 300 40 Td (7) Tj ET\nEMC\n' +
  '/P <</MCID 0>> BDC\nBT /F1 10 Tf 72 700 Td (Alpha) Tj ET\nEMC\n';

async function pageWith(content: string): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  writePageContent(doc, 1, content);
  return doc;
}

describe('markedContentBalance', () => {
  it('a balanced page', () => {
    const b = markedContentBalance(BALANCED);
    expect(b).toEqual({ opens: 2, closes: 2, unclosed: 0, strayCloses: 0 });
    expect(imbalanceOf(b)).toBe(0);
  });

  it('an Artifact that never closes', () => {
    const b = markedContentBalance(BALANCED.replace('(7) Tj ET\nEMC\n', '(7) Tj ET\n'));
    expect(b.unclosed).toBe(1);
    expect(imbalanceOf(b)).toBe(1);
  });

  it('an EMC with nothing open', () => {
    const b = markedContentBalance(`${BALANCED}EMC\n`);
    expect(b.strayCloses).toBe(1);
    expect(imbalanceOf(b)).toBe(1);
  });

  it('ignores operator names inside a string literal', () => {
    expect(imbalanceOf(markedContentBalance('BT (EMC BDC BMC) Tj ET\n'))).toBe(0);
  });

  it('ignores the bytes of an inline image', () => {
    const content = '/Figure <</MCID 1>> BDC\nq BI /W 1 /H 1 /BPC 8 /CS /G ID \x00EMC\x01 EI Q\nEMC\n';
    expect(markedContentBalance(content)).toEqual({ opens: 1, closes: 1, unclosed: 0, strayCloses: 0 });
  });
});

describe('writePageContent guard', () => {
  it('writes a balanced page', async () => {
    const doc = await pageWith(BALANCED);
    writePageContent(doc, 1, BALANCED.replace('Alpha', 'Beta'));
    expect(decodePageContent(doc, 1)).toContain('Beta');
  });

  it('refuses a write that leaves an Artifact unclosed: nothing is written, and the refusal is recorded', async () => {
    const doc = await pageWith(BALANCED);
    const mark = refusalMark(doc);
    const broken = BALANCED.replace('(7) Tj ET\nEMC\n', '(7) Tj ET\n');
    expect(() => writePageContent(doc, 1, broken)).toThrow(MarkedContentImbalanceError);
    expect(decodePageContent(doc, 1)).toBe(BALANCED);
    const refusals = refusalsSince(doc, mark, 1);
    expect(refusals).toHaveLength(1);
    expect(refusals[0].reason).toContain(MARKED_CONTENT_IMBALANCE_MARKER);
    expect(refusals[0].reason).toContain('1 sequence(s) never closed');
  });

  it('a page already unbalanced can still be written, as long as the write is no worse', async () => {
    const unbalanced = BALANCED.replace('(7) Tj ET\nEMC\n', '(7) Tj ET\n');
    // A page with no content yet takes any write: there is nothing to protect.
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    expect(() => writePageContent(doc, 1, unbalanced)).not.toThrow();
    // Now unbalanced by one: a write no worse is allowed (so is a fix's revert to it) ...
    expect(() => writePageContent(doc, 1, unbalanced.replace('Alpha', 'Gamma'))).not.toThrow();
    // ... a worse one is refused.
    expect(() => writePageContent(doc, 1, `${unbalanced}/Span BMC\n`)).toThrow(MarkedContentImbalanceError);
    expect(decodePageContent(doc, 1)).toContain('Gamma');
  });

  it('restorePageContents puts back the page as it was before a fix', async () => {
    const doc = await pageWith(BALANCED);
    const snapshot = snapshotPageContents(doc);
    writePageContent(doc, 1, BALANCED.replace('Alpha', 'Delta'));
    restorePageContents(doc, snapshot, [1]);
    expect(decodePageContent(doc, 1)).toBe(BALANCED);
  });
});

describe('markedContentBalance: a keyword inside a dictionary', () => {
  it('an EMC inside a property list closes nothing', () => {
    const content =
      '/Artifact <</Type /Pagination>> BDC\n' +
      '/Artifact <</Type /Background /NinjaBackplate true EMC >> BDC\n0 0 0 rg\n300 40 12 10 re\nf\nEMC\n' +
      'BT (7) Tj ET\nEMC\n/P <</MCID 0>> BDC\nBT (Alpha) Tj ET\nEMC\n';
    expect(markedContentBalance(content)).toEqual({ opens: 3, closes: 3, unclosed: 0, strayCloses: 0 });
    const corrupted = content.replace('EMC\nBT (7)', 'EMC /Artifact BMC \nBT (7)');
    expect(markedContentBalance(corrupted).unclosed).toBe(1);
  });
});

describe('markedContentBalance: inline-image data holding ( and <', () => {
  // Two one-byte-per-pixel images whose data bytes are "(" and "<": read as
  // tokens, either one would swallow the rest of the page as a string.
  const IMAGE = 'q 2 0 0 1 72 600 cm\nBI /W 2 /H 1 /BPC 8 /CS /G ID (< EI\nQ\n';
  const PAGE = `/Figure <</MCID 1>> BDC\n${IMAGE}EMC\n/P <</MCID 2>> BDC\nBT (Alpha) Tj ET\nEMC\n`;

  it('a balanced page is balanced', () => {
    expect(markedContentBalance(PAGE)).toEqual({ opens: 2, closes: 2, unclosed: 0, strayCloses: 0 });
  });

  it('the one-byte image from the review is balanced too', () => {
    const content = '/Figure <</MCID 1>> BDC\nBI /W 1 /H 1 /BPC 8 /CS /G ID ( EI\nEMC\n';
    expect(imbalanceOf(markedContentBalance(content))).toBe(0);
  });

  it('an inline-image dictionary with a boolean still finds its ID', () => {
    const content = '/Figure <</MCID 1>> BDC\nBI /W 1 /H 1 /BPC 1 /IM true ID < EI\nEMC\n';
    expect(imbalanceOf(markedContentBalance(content))).toBe(0);
  });

  it('a sequence left open after the image is still found', () => {
    expect(markedContentBalance(`/Figure <</MCID 1>> BDC\n${IMAGE}`).unclosed).toBe(1);
  });

  it('a fix that wraps such an image in a Figure is not refused', async () => {
    const doc = await pageWith(`${IMAGE}/P <</MCID 2>> BDC\nBT (Alpha) Tj ET\nEMC\n`);
    expect(() => writePageContent(doc, 1, PAGE)).not.toThrow();
    expect(decodePageContent(doc, 1)).toBe(PAGE);
  });
});

describe('writePageContent guard: two documents in one process', () => {
  // pdf-lib interns PDFRef objects by number, so two documents' streams can
  // share a ref object. Each document's baseline must be its own.
  const UNCLOSED = BALANCED.replace('(7) Tj ET\nEMC\n', '(7) Tj ET\n');

  async function twoDocsSharingTheFirstStreamRef(): Promise<{ a: PDFDocument; b: PDFDocument }> {
    const a = await PDFDocument.create();
    a.addPage([612, 792]);
    const b = await PDFDocument.create();
    b.addPage([612, 792]);
    return { a, b };
  }

  it('another document\'s unbalanced stream at the same ref does not let an unbalancing write through', async () => {
    const { a, b } = await twoDocsSharingTheFirstStreamRef();
    writePageContent(a, 1, BALANCED);
    writePageContent(b, 1, UNCLOSED); // b's page was empty: any write goes
    expect(a.getPage(0).node.get(PDFName.of('Contents'))).toBe(b.getPage(0).node.get(PDFName.of('Contents')));
    expect(() => writePageContent(a, 1, UNCLOSED)).toThrow(MarkedContentImbalanceError);
    expect(decodePageContent(a, 1)).toBe(BALANCED);
  });

  it('another document\'s balanced stream at the same ref does not refuse a no-worse write', async () => {
    const { a, b } = await twoDocsSharingTheFirstStreamRef();
    writePageContent(b, 1, UNCLOSED); // b: unbalanced by one
    writePageContent(a, 1, BALANCED); // a: balanced, same ref
    expect(a.getPage(0).node.get(PDFName.of('Contents'))).toBe(b.getPage(0).node.get(PDFName.of('Contents')));
    expect(() => writePageContent(b, 1, UNCLOSED.replace('Alpha', 'Gamma'))).not.toThrow();
  });
});

describe('markedContentBalance: PDF white space around EI', () => {
  it('a NUL before and after EI ends the image', () => {
    const content = '/Figure <</MCID 1>> BDC\nBI /W 1 /H 1 /BPC 8 /CS /G ID (\x00EI\x00EMC\n';
    expect(markedContentBalance(content)).toEqual({ opens: 1, closes: 1, unclosed: 0, strayCloses: 0 });
  });

  it('the review\'s example: NUL before EI, then a line feed', () => {
    const content = '/Figure <</MCID 1>> BDC\nBI /W 1 /H 1 /BPC 8 /CS /G ID (\x00EI\nEMC\n';
    expect(imbalanceOf(markedContentBalance(content))).toBe(0);
  });

  it('guard: a non-PDF space (U+00A0) before EI does not end the image', () => {
    // Latin-1 0xA0 is white space to JavaScript's \s but not to PDF, so the
    // image runs on to the real terminator and the EMC in between is data.
    const content = '/Figure <</MCID 1>> BDC\nBI /W 1 /H 1 /BPC 8 /CS /G ID \xa0EI EMC EI\nEMC\n';
    expect(markedContentBalance(content)).toEqual({ opens: 1, closes: 1, unclosed: 0, strayCloses: 0 });
  });
});
