/**
 * PdfContrastValidator measures every text item and reports each visual
 * line once, by its worst item; text on solid fills is also measured by
 * page colours. Synthetic pages only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { pdfAuditService } from '../../../../src/services/pdf/pdf-audit.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { pdfContrastWriterService } from '../../../../src/services/pdf/pdf-contrast-writer.service';

async function auditPage(content: string) {
  const doc = await PDFDocument.create();
  const p = doc.addPage([400, 400]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  p.node.setFontDictionary(PDFName.of('F1'), font.ref);
  writePageContent(doc, 1, content);
  const report = await pdfAuditService.runAuditFromBuffer(
    Buffer.from(await doc.save()), 'per-item-lines-test', 'test.pdf', 'custom', ['contrast'],
  );
  return report.issues.filter((i) => i.code === 'COLOR-CONTRAST');
}

const show = (x: number, y: number, text: string, colour = '1 1 1') =>
  `BT /F1 9 Tf ${colour} rg 1 0 0 1 ${x} ${y} Tm (${text}) Tj ET`;

describe('PdfContrastValidator: every item, worst per line', () => {
  it('reports every cell of a table header row on a grey band, columns apart', async () => {
    // Three header cells, white on mid grey (~3.6:1), ~42 pt apart: within the
    // old fixed 80 px merge distance, so only the first cell(s) were read.
    const issues = await auditPage([
      '0.52 0.53 0.55 rg 40 290 320 20 re f',
      show(50, 296, 'Column one'),
      show(140, 296, 'Column two'),
      show(230, 296, 'Column three'),
    ].join('\n'));
    const texts = issues.map((i) => i.context ?? '');
    expect(issues).toHaveLength(3);
    for (const word of ['Column one', 'Column two', 'Column three']) {
      expect(texts.some((t) => t.includes(`Text: "${word}"`))).toBe(true);
    }
    for (const i of issues) {
      expect(i.contrastData?.measuredBy).toBe('page-colours');
      expect(i.contrastData?.foreground).toBe('#ffffff');
    }
  });

  it('reports a line by its worst item, even when an earlier item on it fails less', async () => {
    // One line, two fragments a word space apart: mid grey, then light grey.
    const issues = await auditPage([
      show(50, 296, 'Moderately', '0.55 0.55 0.55'),
      show(104, 296, 'faint text', '0.82 0.82 0.82'),
    ].join('\n'));
    expect(issues).toHaveLength(1);
    expect(issues[0].context).toContain('Text: "faint text"');
    expect(issues[0].contrastData!.ratio).toBeLessThan(2);
    // The box is the worst item's own, so the fix lands on it (the next
    // round's audit reports the line's other failing item).
    expect(issues[0].boundingBox!.x).toBeCloseTo(104, 0);
  });

  it('fixes the worst item of a line drawn as separate text objects on white, not the item at its left edge', async () => {
    const doc = await PDFDocument.create();
    const p = doc.addPage([400, 400]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    p.node.setFontDictionary(PDFName.of('F1'), font.ref);
    writePageContent(doc, 1, [show(50, 296, 'Moderately', '0.55 0.55 0.55'), show(104, 296, 'faint text', '0.82 0.82 0.82')].join('\n'));
    const report = await pdfAuditService.runAuditFromBuffer(Buffer.from(await doc.save()), 'per-item-fix-test', 'test.pdf', 'custom', ['contrast']);
    const [issue] = report.issues.filter((i) => i.code === 'COLOR-CONTRAST');

    const result = await pdfContrastWriterService.fixColorContrast(doc, issue);
    expect(result.success).toBe(true);
    const after = decodePageContent(doc, 1)!;
    expect(after).toContain('0.55 0.55 0.55 rg 1 0 0 1 50 296 Tm (Moderately) Tj');
    expect(after).not.toMatch(/0\.82 0\.82 0\.82 rg\s+1 0 0 1 104 296 Tm \(faint text\) Tj/);
  });

  it('keeps the no-ink finding for text an opaque box is painted over, though page colours pass', async () => {
    const issues = await auditPage([show(50, 296, 'Covered words here', '0 0 0'), '1 1 1 rg 45 290 120 20 re f'].join('\n'));
    expect(issues).toHaveLength(1);
    expect(issues[0].contrastData).toBeUndefined();
    expect(issues[0].message).toContain('no visually distinguishable ink');
  });

  it('keeps the no-ink finding for low-contrast text an opaque box is painted over, though page colours fail', async () => {
    const issues = await auditPage([show(50, 296, 'Covered faint words', '0.82 0.82 0.82'), '1 1 1 rg 45 290 120 20 re f'].join('\n'));
    expect(issues).toHaveLength(1);
    expect(issues[0].contrastData).toBeUndefined();
    expect(issues[0].message).toContain('no visually distinguishable ink');
  });

  it('flags a two-character label on a grey fill, by page colours, though too short for pixel sampling', async () => {
    const issues = await auditPage(['0.72 0.72 0.74 rg 40 290 60 20 re f', show(50, 296, 'No')].join('\n'));
    expect(issues).toHaveLength(1);
    expect(issues[0].contrastData?.measuredBy).toBe('page-colours');
  });

  it('does not flag lone punctuation in black body text', async () => {
    const issues = await auditPage([show(50, 296, 'Body text ends here', '0 0 0'), show(140, 296, '.', '0 0 0')].join('\n'));
    expect(issues).toHaveLength(0);
  });

  it('flags an item whose pixels pass by its darkest ink when part of it fails by page colours', async () => {
    // One pdfjs item: "Total" in black, then "s due" in very light grey.
    const issues = await auditPage(
      'BT /F1 9 Tf 1 0 0 1 50 296 Tm 0 0 0 rg (Total) Tj 0.85 0.85 0.85 rg (s due) Tj ET'
    );
    expect(issues).toHaveLength(1);
    expect(issues[0].contrastData?.measuredBy).toBe('page-colours');
    expect(issues[0].contrastData?.foreground).toBe('#d9d9d9');
  });
});
