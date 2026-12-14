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

  it('offsets count UTF-16 units on both sides: a glyph mapped to an astral character before the match does not shift the cut', () => {
    const content = '/P <</MCID 0>> BDC BT\n/F1 12 Tf\n(Xhttps://example.com/a)Tj\nET EMC';
    const resolver = (_font: string, byte: number): string | null => (byte === 0x58 ? '\u{1F600}' : null);
    const runs = findAllTextRuns(content, 'https://example.com/a', resolver, simple);
    expect(runs).toHaveLength(1);
    expect(content.slice(runs[0]!.urlStart)).toMatch(/^https:\/\/example\.com\/a\)Tj/); // starts at the h, not after it
  });

  it('ignoreWhitespace joins the words of one line but never crosses to another baseline', () => {
    const lines = 'BT\n/F1 12 Tf\n(Chapter)Tj\n0 -14 Td\n(one)Tj\nET';
    expect(findAllTextRuns(lines, 'Chapter one', undefined, simple, { ignoreWhitespace: true })).toHaveLength(0);
    const sameLine = 'BT\n/F1 12 Tf\n(Chapter)Tj\n50 0 Td\n(one)Tj\nET';
    expect(findAllTextRuns(sameLine, 'Chapter one', undefined, simple, { ignoreWhitespace: true })).toHaveLength(1);
    const tm = 'BT\n/F1 12 Tf\n1 0 0 1 50 700 Tm\n(Chapter)Tj\n1 0 0 1 50 686 Tm\n(one)Tj\nET';
    expect(findAllTextRuns(tm, 'Chapter one', undefined, simple, { ignoreWhitespace: true })).toHaveLength(0);
  });

  it('excludeArtifact also leaves out text in a span nested inside an Artifact', () => {
    const content = '/Artifact BMC /Span BMC BT\n/F1 12 Tf\n(example.com/x)Tj\nET EMC EMC\n/P <</MCID 0>> BDC BT\n/F1 12 Tf\n(example.com/x)Tj\nET EMC';
    expect(findAllTextRuns(content, 'example.com/x', undefined, simple, { excludeArtifact: true })).toHaveLength(1);
  });
});
