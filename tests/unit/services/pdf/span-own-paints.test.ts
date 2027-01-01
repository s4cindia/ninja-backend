import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName } from 'pdf-lib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { isNearUniform, ownPaintsContent, pageUsesOptionalContent, renderSpanOwnPaints } from '../../../../src/services/pdf/span-own-paints';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { findOversizedArtifactSpans, spanPaintColourHash } from '../../../../src/services/pdf/pdf-artifact-tagger';

const between = (content: string, open: string, close = 'EMC') => {
  const start = content.indexOf(open) + open.length;
  return { start, end: content.indexOf(close, start) };
};

describe('ownPaintsContent', () => {
  const content = [
    'q 0 0 1 rg 0 0 50 50 re f Q',
    'BT /F1 10 Tf 10 10 Td (AA) Tj (BB) \' ET',
    '/Im0 Do /Sh0 sh',
    '10 10 100 100 re W n',
    '/Artifact BMC 1 0 0 RG 5 5 m 60 60 l S /Im1 Do EMC',
    '0 0 m 9 9 l S % a comment',
  ].join('\n');
  const out = ownPaintsContent(content, between(content, '/Artifact BMC'));

  it('keeps every operator inside the span as is', () => {
    expect(out).toContain('1 0 0 RG');
    expect(out).toContain('5 5 m');
    expect(out).toContain('60 60 l\nS');
    expect(out).toContain('/Im1 Do');
  });

  it('ends paths outside the span unpainted, keeping their clip', () => {
    expect(out).toContain('0 0 50 50 re\nn');
    expect(out).toContain('10 10 100 100 re\nW\nn');
    expect(out).not.toMatch(/0 0 50 50 re\nf/);
    expect(out.match(/\bS\b/g)).toHaveLength(1);
  });

  it('drops text, images and shadings outside the span, keeping state and line moves', () => {
    expect(out).not.toContain('Tj');
    expect(out).not.toContain('(AA)');
    expect(out).not.toContain('/Im0');
    expect(out).not.toContain('sh');
    expect(out).toContain('/F1 10 Tf');
    expect(out).toContain('10 10 Td');
    expect(out).toContain('T*');
    expect(out).toContain('q\n0 0 1 rg');
    expect(out).not.toContain('comment');
  });

  it('keeps an inline image only inside the span', () => {
    const c = 'BI /W 1 /H 1 ID x EI\n/Artifact BMC BI /W 2 /H 2 ID y EI 0 0 m 1 1 l S EMC';
    const o = ownPaintsContent(c, between(c, '/Artifact BMC'));
    expect(o).not.toContain('/W 1');
    expect(o).toContain('BI /W 2 /H 2 ID y EI');
  });

  it('drops a comment between operands and their operator, so the operator is kept, inside the span and out', () => {
    const c = '0 0 % a note\nm 9 9 l n\n/Artifact BMC 1 % a note\n0 0 RG 5 5 % a note\nm 60 60 l S EMC';
    const o = ownPaintsContent(c, between(c, '/Artifact BMC'));
    expect(o).not.toContain('%');
    expect(o.split('\n')).toEqual(expect.arrayContaining(['0 0 m', '1 0 0 RG', '5 5 m', 'S']));
  });
});

describe('pageUsesOptionalContent', () => {
  it('the document has /OCProperties, or the stream names /OC', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    expect(pageUsesOptionalContent(doc, '/Artifact BMC 0 0 9 9 re f EMC')).toBe(false);
    expect(pageUsesOptionalContent(doc, '/OC /MC0 BDC 0 0 9 9 re f EMC')).toBe(true);
    expect(pageUsesOptionalContent(doc, '/OCX BMC EMC /OCs BMC EMC')).toBe(false);
    doc.catalog.set(PDFName.of('OCProperties'), doc.context.obj({ OCGs: [] }));
    expect(pageUsesOptionalContent(doc, '/Artifact BMC 0 0 9 9 re f EMC')).toBe(true);
  });
});

describe('renderSpanOwnPaints', () => {
  it('draws no annotation: an empty span under a red stamp renders white', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([200, 200]);
    const content = '/Artifact BMC 0 0 1 RG EMC\n';
    writePageContent(doc, 1, content);
    const appearance = doc.context.register(doc.context.stream('1 0 0 rg 0 0 200 200 re f', {
      Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 200],
    }));
    const stamp = doc.context.register(doc.context.obj({
      Type: 'Annot', Subtype: 'Stamp', Rect: [0, 0, 200, 200], F: 4, AP: doc.context.obj({ N: appearance }),
    }));
    page.node.set(PDFName.of('Annots'), doc.context.obj([stamp]));

    const start = content.indexOf('/Artifact BMC') + '/Artifact BMC'.length;
    const rendered = await renderSpanOwnPaints(doc, 1, { start, end: content.indexOf('EMC') }, { x: 50, y: 50, width: 100, height: 100 }, { scale: 1 });

    expect(rendered).not.toBeNull();
    // Nothing of the span shows, so the picture is flagged for the caller's fallback.
    expect(rendered!.nearUniform).toBe(true);
    const image = await loadImage(Buffer.from(rendered!.base64, 'base64'));
    const canvas = createCanvas(image.width, image.height);
    const ctx = canvas.getContext('2d');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ctx.drawImage(image as any, 0, 0);
    expect(Array.from(ctx.getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1).data.slice(0, 3))).toEqual([255, 255, 255]);
    // The source page still has its annotation: only the isolated copy drops it.
    expect(page.node.get(PDFName.of('Annots'))).toBeDefined();
  });
});

describe('renderSpanOwnPaints pixelHash', () => {
  const region = { x: 190, y: 792 - 330, width: 120, height: 40 };
  async function hashOf(content: string): Promise<string> {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    writePageContent(doc, 1, content);
    const start = content.indexOf('/Artifact');
    const pic = await renderSpanOwnPaints(doc, 1, { start, end: content.indexOf('EMC') }, region, { scale: 1, withPixelHash: true });
    expect(pic).not.toBeNull();
    return pic!.pixelHash!;
  }
  const art = (state: string) => `q 1 0 0 1 200 300 cm ${state}\n/Artifact BMC\n0 0 0 RG 0 0 m 100 0 l S 0 0 m 0 20 l S\nEMC\nQ\n`;

  it('is not worked out unless asked for', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const content = art('3 w');
    writePageContent(doc, 1, content);
    const pic = await renderSpanOwnPaints(doc, 1, { start: content.indexOf('/Artifact'), end: content.indexOf('EMC') }, region, { scale: 1 });
    expect(pic).toMatchObject({ nearUniform: false, pixelHash: null });
  });

  it('is the same for the same page drawn twice', async () => {
    expect(await hashOf(art('3 w'))).toBe(await hashOf(art('3 w')));
  });

  it('changes with inherited state the span\'s own operators never set', async () => {
    const base = await hashOf(art('3 w'));
    expect(await hashOf(art('6 w'))).not.toBe(base);
    expect(await hashOf(art('3 w [4 3] 0 d'))).not.toBe(base);
  });

  it('ignores paints outside the span', async () => {
    expect(await hashOf(`0 0 1 rg 400 600 50 50 re f\n${art('3 w')}`)).toBe(await hashOf(art('3 w')));
  });
});

describe('isNearUniform', () => {
  const pixels = (n: number, dark: number) => {
    const data = new Uint8ClampedArray(n * 4).fill(255);
    for (let i = 0; i < dark; i++) data.set([0, 0, 0, 255], i * 4);
    return data;
  };
  it('over 99% of pixels near white is near-uniform; 1% or more drawn is not', () => {
    expect(isNearUniform(pixels(1000, 0))).toBe(true);
    expect(isNearUniform(pixels(1000, 9))).toBe(true);
    expect(isNearUniform(pixels(1000, 10))).toBe(false);
    expect(isNearUniform(new Uint8ClampedArray(1000 * 4).fill(245))).toBe(true);
    expect(isNearUniform(new Uint8ClampedArray(1000 * 4).fill(200))).toBe(false);
  });
});

describe('spanPaintColourHash', () => {
  const art = '/Artifact BMC\n' + Array.from({ length: 18 }, () => '0 0 m 10 10 l S').join('\n') + '\nEMC\n';
  const hash = (content: string) => spanPaintColourHash(content, findOversizedArtifactSpans(content).filter((s) => s.hasPathOps)[0]);

  it('is the same for the same colours, set or inherited', () => {
    expect(hash(`0 G\n${art}`)).toBe(hash(`0 G\n${art}`));
    expect(hash(art)).toBe(hash(`q 1 0 0 RG Q\n${art}`));
  });

  it('changes with an inherited stroke colour, not with a fill colour the span never uses', () => {
    expect(hash(`1 0 0 RG\n${art}`)).not.toBe(hash(`0 0 1 RG\n${art}`));
    expect(hash(`1 0 0 rg\n${art}`)).toBe(hash(art));
  });
});
