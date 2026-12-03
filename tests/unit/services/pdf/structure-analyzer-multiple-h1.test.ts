/**
 * One H1 per chapter (QC Theme C2): several H1s are no longer an issue. The
 * fact is still reported (multipleH1) but no "multiple-h1" issue is raised,
 * so nothing downstream demotes chapters.
 */
import { describe, it, expect } from 'vitest';
import { structureAnalyzerService } from '../../../../src/services/pdf/structure-analyzer.service';

// analyzeHeadings is private; exercised via cast like the other private-method tests in this suite.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = structureAnalyzerService as any;

function line(text: string, headingLevel: number | null, y: number) {
  return { text, isHeading: headingLevel !== null, headingLevel, boundingBox: { x: 50, y, width: 300, height: 20 } };
}

describe('analyzeHeadings: several H1s', () => {
  it('reports multipleH1 but raises no multiple-h1 issue', async () => {
    const documentText = {
      pages: [
        { pageNumber: 1, lines: [line('Sources of Rivers', 1, 100), line('Measuring Sources', 2, 200)] },
        { pageNumber: 5, lines: [line('Meanders and Bends', 1, 100), line('Measuring Bends', 2, 200)] },
        { pageNumber: 9, lines: [line('Deltas at the Coast', 1, 100)] },
      ],
    };

    const result = await svc.analyzeHeadings({}, documentText, false);

    expect(result.multipleH1).toBe(true);
    expect(result.issues.map((i: { type: string }) => i.type)).not.toContain('multiple-h1');
    expect(result.hasProperHierarchy).toBe(true);
  });
});
