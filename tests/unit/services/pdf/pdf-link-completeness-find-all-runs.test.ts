/**
 * findAllTextRuns' options: ignoreWhitespace (words set by TJ offsets or Td
 * with no space glyph, as pdfjs reports them with spaces) and
 * excludeArtifact (counts that match pdfjs text read without Artifacts).
 */
import { describe, it, expect } from 'vitest';
import { findAllTextRuns } from '../../../../src/services/pdf/pdf-link-completeness-writer';

const simple = (): boolean => true;

describe('findAllTextRuns options', () => {
  it('ignoreWhitespace finds words set one by one, and cuts at the real first and last characters', () => {
    const content = '/P <</MCID 0>> BDC BT\n/F1 12 Tf\n( )Tj\nEMC /P <</MCID 1>> BDC 30 0 Td\n(Chapter)Tj\n40 0 Td\n(one)Tj\nET EMC';
    expect(findAllTextRuns(content, 'Chapter one', undefined, simple)).toHaveLength(0);
    const runs = findAllTextRuns(content, 'Chapter one', undefined, simple, { ignoreWhitespace: true });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.matchedText).toBe('Chapterone');
    // The start is in the second span, after its BDC -- not at the end of the lone-space op before it.
    expect(content.slice(runs[0]!.urlStart)).toMatch(/^\(?Chapter/);
  });

  it('ignoreWhitespace never crosses a text object (BT/ET)', () => {
    const content = 'BT\n/F1 12 Tf\n(Chapter)Tj\nET\nBT\n(one)Tj\nET';
    expect(findAllTextRuns(content, 'Chapter one', undefined, simple, { ignoreWhitespace: true })).toHaveLength(0);
  });

  it('excludeArtifact leaves out copies inside an Artifact span', () => {
    const content = '/Artifact BMC BT\n/F1 12 Tf\n(example.com/x)Tj\nET EMC\n/P <</MCID 0>> BDC BT\n/F1 12 Tf\n(example.com/x)Tj\nET EMC';
    expect(findAllTextRuns(content, 'example.com/x', undefined, simple)).toHaveLength(2);
    expect(findAllTextRuns(content, 'example.com/x', undefined, simple, { excludeArtifact: true })).toHaveLength(1);
  });
});
