/**
 * Seam-C: painted paths mostly inside a figure zone that holds a drawing join that zone's Figure (with its labels),
 * instead of always becoming Artifacts; a form XObject is placed by its /BBox under its /Matrix, not as the unit
 * square at the transform. Synthetic PDFs only.
 */
import { describe, it, expect } from 'vitest';
import {
  PDFDocument, PDFName, PDFArray, PDFRawStream, StandardFonts, decodePDFRawStream, drawObject,
  moveTo, appendBezierCurve, stroke, pushGraphicsState, popGraphicsState, PDFOperator, PDFString,
  type PDFFont, type PDFPage, type PDFObject,
} from 'pdf-lib';
import type { OrderableZone } from '../../../../../src/services/zone-extractor/seam-c/reading-order';
import { buildStructTreeFromZones } from '../../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import { serializeStructTreeAsync } from '../../../../../src/services/zone-extractor/struct-tree-serializer';

// A 1x1 grey PNG, generated, not taken from any document.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
// 54 characters: pdf-lib writes them hex-encoded, which the glyph estimate counts as 27, over the 20 a paragraph line needs.
const LINE = 'aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj kkkk';

/** The figure zone used below: page space x 76-516, y 570-700. */
const FIGURE: OrderableZone = { pageNumber: 1, zoneType: 'figure', bbox: { x: 76, y: 100, w: 440, h: 130 } };

/** A curved stroke (a drawing, not a rule) whose first point is the marker x, so it can be found in the content. */
function curve(page: PDFPage, x: number, y: number): void {
  page.pushOperators(pushGraphicsState(), moveTo(x, y), appendBezierCurve(x + 10, y + 30, x + 40, y + 30, x + 50, y), stroke(), popGraphicsState());
}

function textLines(page: PDFPage, font: PDFFont, x: number, top: number, lines: string[], size = 10): void {
  lines.forEach((t, k) => page.drawText(t, { x, y: top - k * 12, size, font }));
}

/** The page's content after tagging, as one string. */
function contentOf(doc: PDFDocument): string {
  const node = doc.getPage(0).node;
  const look = (o: PDFObject | undefined) => (o ? doc.context.lookup(o) : undefined);
  const raw = look(node.get(PDFName.of('Contents')));
  const streams = raw instanceof PDFArray ? raw.asArray().map(look) : [raw];
  return streams.map((s) => {
    if (!s) return '';
    const anyS = s as unknown as { getContents?: () => Uint8Array };
    const bytes = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : anyS.getContents?.() ?? new Uint8Array();
    return Buffer.from(bytes).toString('latin1');
  }).join('\n');
}

/** The tag of the innermost marked-content sequence open where `needle` first appears. */
function tagAround(content: string, needle: string): string | null {
  const at = content.indexOf(needle);
  if (at < 0) return null;
  const stack: string[] = [];
  const re = /(\/[A-Za-z]+)\s*(?:<<[^]*?>>|\/[A-Za-z0-9]+)?\s*BDC|(\/[A-Za-z]+)\s+BMC|\bEMC\b/g;
  for (let m = re.exec(content); m && m.index < at; m = re.exec(content)) {
    if (m[0] === 'EMC') stack.pop();
    else stack.push(m[1] ?? m[2]);
  }
  return stack.length ? stack[stack.length - 1] : null;
}

async function build(draw: (page: PDFPage, font: PDFFont, doc: PDFDocument) => Promise<void> | void) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 800]);
  await draw(page, font, doc);
  const loaded = await PDFDocument.load(await doc.save());
  const result = buildStructTreeFromZones(loaded, [FIGURE]);
  const content = contentOf(loaded);
  const { tree } = await serializeStructTreeAsync((await loaded.save()) as unknown as Parameters<typeof serializeStructTreeAsync>[0]);
  const els = (tree[0].children || []).map((c) => ({ tag: c.tag, mcids: (c.mcids ?? []).length }));
  return { result, els, content };
}

describe('figure zone art', () => {
  it('puts a drawing\'s paths in its Figure, beside its labels', async () => {
    const { result, els, content } = await build((page, font) => {
      curve(page, 111.25, 620);
      textLines(page, font, 300, 640, ['aaaa']);
    });
    expect(result.figuresWithArt).toBe(1);
    expect(els.map((e) => e.tag)).toEqual(['Figure']);
    expect(els[0].mcids).toBe(2);
    expect(tagAround(content, '111.25')).toBe('/Figure');
  });

  it('leaves a path outside the figure zone an Artifact', async () => {
    const { els, content } = await build((page, font) => {
      curve(page, 111.25, 620);
      textLines(page, font, 300, 640, ['aaaa']);
      curve(page, 333.25, 300);
    });
    expect(els.map((e) => e.tag)).toEqual(['Figure']);
    expect(els[0].mcids).toBe(2);
    expect(tagAround(content, '111.25')).toBe('/Figure');
    expect(tagAround(content, '333.25')).toBe('/Artifact');
  });

  it('releases the art to Artifact when the zone\'s text is all prose (a panel with an icon beside it)', async () => {
    const { result, els, content } = await build((page, font) => {
      curve(page, 81.25, 640);
      textLines(page, font, 160, 680, [LINE, LINE, LINE]);
    });
    expect(result.figuresWithArt ?? 0).toBe(0);
    expect(els.map((e) => e.tag)).toEqual(['P']);
    expect(tagAround(content, '81.25')).toBe('/Artifact');
  });

  it('places a form by its /BBox, so a drawing in a form at the identity transform joins its Figure', async () => {
    const { result, els, content } = await build((page, font) => {
      const form = page.doc.context.stream('100 620 m 110 650 140 650 150 620 c S', { Type: 'XObject', Subtype: 'Form', BBox: [95, 615, 155, 655] });
      page.node.setXObject(PDFName.of('Fm0'), page.doc.context.register(form));
      page.pushOperators(drawObject('Fm0'));
      textLines(page, font, 300, 640, ['aaaa']);
    });
    expect(result.figuresWithDrawings).toBe(1);
    expect(els.map((e) => e.tag)).toEqual(['Figure']);
    expect(tagAround(content, '/Fm0 Do')).toBe('/Figure');
  });

  it('places a form\'s /BBox under its /Matrix', async () => {
    const { result, content } = await build((page, font) => {
      // Drawn in form space at the origin; the /Matrix moves it into the zone.
      const form = page.doc.context.stream('0 0 m 10 30 40 30 50 0 c S', { Type: 'XObject', Subtype: 'Form', BBox: [-5, -5, 55, 35], Matrix: [1, 0, 0, 1, 100, 620] });
      page.node.setXObject(PDFName.of('Fm0'), page.doc.context.register(form));
      page.pushOperators(drawObject('Fm0'));
      textLines(page, font, 300, 640, ['aaaa']);
    });
    expect(result.figuresWithDrawings).toBe(1);
    expect(tagAround(content, '/Fm0 Do')).toBe('/Figure');
  });

  it('puts a small form holding an image in the figure zone it sits in, like an image', async () => {
    const { els, content } = await build(async (page, font, doc) => {
      const img = await doc.embedPng(PNG);
      const fm = doc.context.stream('q 100 0 0 80 80 590 cm /Im0 Do Q', {
        Type: 'XObject', Subtype: 'Form', BBox: [80, 590, 180, 670], Resources: { XObject: { Im0: img.ref } },
      });
      page.node.setXObject(PDFName.of('Fm0'), doc.context.register(fm));
      page.pushOperators(drawObject('Fm0'));
      textLines(page, font, 300, 640, ['aaaa']);
    });
    expect(els.map((e) => e.tag)).toEqual(['Figure']);
    expect(tagAround(content, '/Fm0 Do')).toBe('/Figure');
  });

  it('keeps a form holding an inline image a Figure beside prose (an image, not art to release)', async () => {
    const { els, content } = await build((page, font) => {
      const form = page.doc.context.stream('q 100 0 0 80 80 590 cm BI /W 1 /H 1 /CS /G /BPC 8 ID a EI Q', { Type: 'XObject', Subtype: 'Form', BBox: [80, 590, 180, 670] });
      page.node.setXObject(PDFName.of('Fm0'), page.doc.context.register(form));
      page.pushOperators(drawObject('Fm0'));
      textLines(page, font, 200, 680, [LINE, LINE, LINE]);
    });
    expect(els.map((e) => e.tag)).toContain('Figure');
    expect(tagAround(content, '/Fm0 Do')).toBe('/Figure');
  });

  it('reads a form\'s text operator after a comment as text, so the form is never released as art', async () => {
    const { els, content } = await build((page, font) => {
      const form = page.doc.context.stream('BT% note\n/F1 10 Tf 90 600 Td (aaaa) Tj ET 85 595 m 170 660 l S', { Type: 'XObject', Subtype: 'Form', BBox: [80, 590, 180, 670] });
      page.node.setXObject(PDFName.of('Fm0'), page.doc.context.register(form));
      page.pushOperators(drawObject('Fm0'));
      textLines(page, font, 200, 680, [LINE, LINE, LINE]);
    });
    expect(els.map((e) => e.tag)).toContain('Figure');
    expect(tagAround(content, '/Fm0 Do')).toBe('/Figure');
  });

  it('leaves a form that paints nothing an Artifact, its box no drawing', async () => {
    const { result, content } = await build((page, font) => {
      const form = page.doc.context.stream('95 615 60 40 re W n', { Type: 'XObject', Subtype: 'Form', BBox: [95, 615, 155, 655] });
      page.node.setXObject(PDFName.of('Fm0'), page.doc.context.register(form));
      page.pushOperators(drawObject('Fm0'));
      textLines(page, font, 300, 640, ['aaaa']);
    });
    expect(result.figuresWithDrawings ?? 0).toBe(0);
    expect(tagAround(content, '/Fm0 Do')).toBe('/Artifact');
  });

  it('keeps a large background form holding an image out of the figure zone, even with its centre inside it', async () => {
    const { content } = await build(async (page, font, doc) => {
      const img = await doc.embedPng(PNG);
      // Centre (300, 635) inside the zone, but most of the form lies outside it.
      const bg = doc.context.stream('q 600 0 0 600 0 335 cm /Im0 Do Q', {
        Type: 'XObject', Subtype: 'Form', BBox: [0, 335, 600, 935], Resources: { XObject: { Im0: img.ref } },
      });
      page.node.setXObject(PDFName.of('Bg0'), doc.context.register(bg));
      page.pushOperators(drawObject('Bg0'));
      page.drawImage(img, { x: 80, y: 590, width: 100, height: 80 });
      textLines(page, font, 300, 640, ['aaaa']);
    });
    expect(tagAround(content, '/Bg0 Do')).toBe('/Artifact');
  });
  it('makes a figure zone holding only a decorative rule an Artifact, with no element, and counts it', async () => {
    const { result, els, content } = await build((page) => {
      // A nearly flat curve: a drawn rule, 2 pt tall.
      page.pushOperators(pushGraphicsState(), moveTo(111.25, 620), appendBezierCurve(200, 623, 300, 623, 400, 620), stroke(), popGraphicsState());
    });
    expect(result.pathOnlyFiguresToArtifact).toEqual({ rule: 1 });
    expect(els.map((e) => e.tag)).not.toContain('Figure');
    expect(tagAround(content, '111.25 620 m')).toBe('/Artifact');
  });

  it('keeps a rule-only figure zone whose rule carries replacement text, inline or through a named list', async () => {
    const rule = (page: PDFPage, opener: PDFOperator) => {
      page.pushOperators(opener, pushGraphicsState(), moveTo(111.25, 620), appendBezierCurve(200, 623, 300, 623, 400, 620), stroke(), popGraphicsState(), PDFOperator.of('EMC' as never));
    };
    for (const named of [false, true]) {
      const { result, els, content } = await build((page, _font, doc) => {
        if (named) {
          page.node.set(PDFName.of('Resources'), doc.context.obj({ Properties: { P0: { ActualText: PDFString.of('Z') } } }));
          rule(page, PDFOperator.of('BDC' as never, [PDFName.of('Span'), PDFName.of('P0')]));
        } else {
          rule(page, PDFOperator.of('BDC' as never, [PDFName.of('Span'), doc.context.obj({ ActualText: PDFString.of('Z') })]));
        }
      });
      expect(result.pathOnlyFiguresToArtifact).toBeUndefined();
      expect(els.map((e) => e.tag)).toContain('Figure');
      expect(content).toContain(named ? '/P0' : '/ActualText');
    }
  });

  it('keeps a figure zone holding only a drawing a Figure, with no path-only count', async () => {
    const { result, els } = await build((page) => {
      curve(page, 111.25, 620);
    });
    expect(result.pathOnlyFiguresToArtifact).toBeUndefined();
    expect(els.map((e) => e.tag)).toEqual(['Figure']);
  });
});
