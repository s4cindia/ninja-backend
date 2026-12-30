/**
 * Contrast audit: a line drawn as one text run whose colour changes part-way
 * (dark words, then a word in the page's own white, then a dark full stop,
 * with no positioning op between them). pdfjs reports the dark words and the
 * white word as separate items; the dark words must be judged by their own
 * ink, not by the white word's colour. Synthetic pages only.
 */
import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { pdfAuditService } from '../../../../src/services/pdf/pdf-audit.service';

async function pageWith(content: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  page.node.setFontDictionary(PDFName.of('F1'), font.ref);
  writePageContent(doc, 1, content);
  return Buffer.from(await doc.save());
}

// The dark words start at x 40; the white word sits well to their right.
const line = (dark: string): string =>
  `BT /F1 11 Tf 1 0 0 1 40 200 Tm ${dark} rg (Write the name) Tj 1 1 1 rg (                    XXXXX) Tj ${dark} rg (.) Tj ET`;

async function contrastIssues(buf: Buffer) {
  const report = await pdfAuditService.runAuditFromBuffer(buf, 'shared-run-test', 'test.pdf', 'custom', ['contrast']);
  return report.issues.filter((i) => i.code === 'COLOR-CONTRAST');
}

const atDarkWords = (i: { boundingBox?: { x: number } }): boolean => Math.abs((i.boundingBox?.x ?? -1) - 40) < 1;

describe('contrast audit: a run shared by several items', () => {
  it('raises no issue for dark text on white beside an invisible word in the same run', async () => {
    const issues = await contrastIssues(await pageWith(line('0 0 0')));
    expect(issues.filter(atDarkWords)).toEqual([]);
  });

  it('still flags an invisible word that starts the line, at its own position', async () => {
    const buf = await pageWith(
      'BT /F1 11 Tf 1 0 0 1 40 200 Tm 1 1 1 rg (XXXXX) Tj 0 0 0 rg (                    Write the name) Tj ET'
    );
    const issues = (await contrastIssues(buf)).filter(atDarkWords);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/no visually distinguishable ink/);
  });

  it('still flags light text in the same layout, by its measured ratio', async () => {
    const issues = (await contrastIssues(await pageWith(line('0.8 0.8 0.8')))).filter(atDarkWords);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/contrast ratio/);
  });

  it('still flags a white word when a later black word in the same run is drawn back over it', async () => {
    // White (XXXXX) Tj at x 50, then black [3435 (XXXXX)] TJ at about x 49.
    const buf = await pageWith('BT /F1 10 Tf 1 0 0 1 50 200 Tm 1 1 1 rg (XXXXX) Tj 0 0 0 rg [3435 (XXXXX)] TJ ET');
    const issues = await contrastIssues(buf);
    expect(issues.some((i) => Math.abs((i.boundingBox?.x ?? -1) - 50) < 1)).toBe(true);
  });
});
