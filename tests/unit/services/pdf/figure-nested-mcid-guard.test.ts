/**
 * QC Theme E, item 7: buildFigureFromImage must not give an image that is
 * already inside marked content a second Figure MCID.
 *
 * The real-world shape (synthetic here) is InDesign's: an existing Figure's
 * sequence wraps a named-property sequence around the placed image,
 *   /Figure <</MCID n>> BDC  /PlacedGraphic /MC0 BDC  ... /Im0 Do ...  EMC EMC
 * A regex walk that misses the named-property BDC still pops on its EMC, so
 * the image looks untagged to the Figure lookup and the writer used to nest
 * a new Figure MCID inside the existing one.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { enclosingMcidAt, markedContentStackAt } from '../../../../src/services/pdf/figure-content-tagger';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { buildStructTreeFromZones } from '../../../../src/services/zone-extractor/seam-c/struct-tree-builder';
import type { OrderableZone } from '../../../../src/services/zone-extractor/seam-c/reading-order';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';

const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC'),
  (c) => c.charCodeAt(0),
);

const at = (content: string, needle: string) => {
  const i = content.indexOf(needle);
  expect(i).toBeGreaterThanOrEqual(0);
  return i;
};

describe('markedContentStackAt / enclosingMcidAt', () => {
  it('sees a Figure MCID through a named-property BDC (the InDesign shape)', () => {
    const c = 'BT (x) Tj ET\n/Figure <</MCID 7 >>BDC \n/PlacedGraphic /MC0 BDC \nq 10 0 0 10 0 0 cm /Im0 Do Q\nEMC \nEMC \n';
    const off = at(c, '/Im0 Do');
    expect(markedContentStackAt(c, off)).toEqual([
      { tag: 'Figure', mcid: 7 },
      { tag: 'PlacedGraphic', mcid: null },
    ]);
    expect(enclosingMcidAt(c, off)).toEqual({ tag: 'Figure', mcid: 7 });
  });

  it('reports nothing for an image after every sequence has closed', () => {
    const c = '/P <</MCID 0>> BDC BT (a) Tj ET EMC /Span /MC1 BDC EMC q /Im0 Do Q';
    expect(enclosingMcidAt(c, at(c, '/Im0 Do'))).toBeNull();
  });

  it('reports no MCID inside an Artifact sequence (left to the caller)', () => {
    const c = '/Artifact <</Type /Pagination /Subtype /Header>> BDC q /Im0 Do Q EMC';
    expect(markedContentStackAt(c, at(c, '/Im0 Do'))).toEqual([{ tag: 'Artifact', mcid: null }]);
    expect(enclosingMcidAt(c, at(c, '/Im0 Do'))).toBeNull();
  });

  it('is not unbalanced by operator names inside strings, comments or nested dictionaries', () => {
    const c = [
      '/Span <</MCID 3 /ActualText (EMC \\) BDC) /Lang (en)>> BDC',
      'BT [(EMC) -20 <454D43>] TJ (BMC (nested EMC) text) Tj ET % EMC in a comment',
      'EMC',
      '/Figure <</MCID 4 /A <</O /Layout>> >> BDC q /Im0 Do Q EMC',
    ].join('\n');
    expect(markedContentStackAt(c, at(c, '/Im0 Do'))).toEqual([{ tag: 'Figure', mcid: 4 }]);
  });

  it('skips inline image data, whatever bytes it holds', () => {
    const c = '/P <</MCID 1>> BDC EMC BI /W 2 /H 1 /BPC 8 /CS /G ID EMC\u0001 EI q /Im0 Do Q';
    expect(enclosingMcidAt(c, at(c, '/Im0 Do'))).toBeNull();
  });

  it('reports the innermost MCID when sequences nest', () => {
    const c = '/Sect <</MCID 1>> BDC /Figure <</MCID 2>> BDC /Im0 Do EMC EMC';
    expect(enclosingMcidAt(c, at(c, '/Im0 Do'))).toEqual({ tag: 'Figure', mcid: 2 });
  });
});

/** Tagged paragraph plus one image whose Do is re-wrapped in `wrap(doLine)`. */
async function buildDoc(wrap: (doLine: string) => string) {
  const src = await PDFDocument.create();
  const page = src.addPage([400, 600]);
  page.drawText('Nearby paragraph text', { x: 50, y: 500, size: 14 });
  page.drawImage(await src.embedPng(PNG), { x: 50, y: 100, width: 100, height: 80 });
  const doc = await PDFDocument.load(await src.save());
  const zones: OrderableZone[] = [{ pageNumber: 1, bbox: { x: 0, y: 0, w: 400, h: 300 }, zoneType: 'paragraph' }];
  expect(buildStructTreeFromZones(doc, zones).elements).toBeGreaterThan(0);

  const content = decodePageContent(doc, 1)!;
  // Seam-C leaves the image as `/Artifact BMC /Name Do EMC`; wrap() replaces that whole sequence.
  const m = /\/Artifact\s+BMC\s+\/([\w.#+-]+)\s+Do\s+EMC/.exec(content)!;
  const xObjectName = m[1];
  writePageContent(doc, 1, content.replace(m[0], wrap(`/${xObjectName} Do`)));

  const tmpPath = path.join(os.tmpdir(), `zzz-figure-guard-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
  fs.writeFileSync(tmpPath, Buffer.from(await doc.save()));
  const parsedPdf = await pdfParserService.parse(tmpPath);
  return { doc, parsedPdf, xObjectName, tmpPath };
}

function nestedMcidSpans(content: string): number {
  let nested = 0;
  const re = /\/MCID\s+\d+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const open = markedContentStackAt(content, m.index).filter(s => s.mcid !== null);
    if (open.length > 0) nested++;
  }
  return nested;
}

describe('buildFigureFromImage nested-MCID guard', () => {
  const run = async (wrap: (doLine: string) => string) => {
    const { doc, parsedPdf, xObjectName, tmpPath } = await buildDoc(wrap);
    try {
      const before = decodePageContent(doc, 1)!;
      const results = await pdfStructureWriterService.buildFigureFromImage(doc, parsedPdf, [
        { imageId: `img_p1_0_${xObjectName}`, pageNumber: 1, position: { x: 50, y: 100, width: 100, height: 80 } },
      ]);
      return { results, before, after: decodePageContent(doc, 1)! };
    } finally {
      await pdfParserService.close(parsedPdf);
      fs.unlinkSync(tmpPath);
    }
  };

  it('gives an image already inside a tagged Figure span no new MCID', async () => {
    const { results, before, after } = await run(
      (d) => `/Figure <</MCID 90 >>BDC \n/PlacedGraphic /MC0 BDC \n${d}\nEMC \nEMC \n`,
    );
    expect(results).toHaveLength(1);
    expect(results[0].success).toBe(false);
    expect(results[0].error).toMatch(/already inside tagged content \(\/Figure MCID 90\)/);
    expect(after).toBe(before);
    expect(nestedMcidSpans(after)).toBe(0);
  }, 30_000);

  it('still builds a Figure for an untagged image (control)', async () => {
    const { results, after } = await run((d) => d);
    expect(results[0].success).toBe(true);
    expect(after).toMatch(/\/Figure\s*<<[^>]*\/MCID/);
    expect(nestedMcidSpans(after)).toBe(0);
  }, 30_000);

  it('still builds a Figure for an image Seam-C marked as an artifact (existing behaviour, unchanged)', async () => {
    const { results, after } = await run((d) => `/Artifact BMC ${d} EMC`);
    expect(results[0].success).toBe(true);
    expect(after).toMatch(/\/Figure\s*<<[^>]*\/MCID/);
    expect(nestedMcidSpans(after)).toBe(0);
  }, 30_000);
});
