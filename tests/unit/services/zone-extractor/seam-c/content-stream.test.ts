import { describe, it, expect } from 'vitest';
import { tokenize, tagContentStream, findUnzonedTextLines, type ZoneBand } from '../../../../../src/services/zone-extractor/seam-c/content-stream';

// The exact shape pdf-lib emits (verified via PoC): each drawText → q BT … Tm … Tj … ET Q
const twoLineStream = `q
BT
0 0 0 rg
/F1 12 Tf
24 TL
1 0 0 1 50 150 Tm
<48656C6C6F> Tj
T*
ET
Q
q
BT
0 0 0 rg
/F1 12 Tf
24 TL
1 0 0 1 50 120 Tm
<5365636F6E64> Tj
T*
ET
Q
`;

describe('tokenize', () => {
  it('classifies numbers, names, hex strings and operators with offsets', () => {
    const toks = tokenize('1 0 0 1 50 150 Tm\n<48> Tj');
    expect(toks.filter((t) => t.t === 'n').map((t) => t.v)).toEqual(['1', '0', '0', '1', '50', '150']);
    expect(toks.find((t) => t.t === 'op' && t.v === 'Tm')).toBeTruthy();
    expect(toks.find((t) => t.t === 'h')?.v).toBe('<48>');
    const tj = toks.find((t) => t.v === 'Tj')!;
    expect('1 0 0 1 50 150 Tm\n<48> Tj'.slice(tj.start, tj.end)).toBe('Tj');
  });

  it('handles string literals with nested parens and escapes', () => {
    const toks = tokenize('(a\\(b) Tj');
    expect(toks[0].t).toBe('s');
    expect(toks[0].v).toBe('(a\\(b)');
  });

  it('distinguishes negative numbers from operators', () => {
    const toks = tokenize('-12.5 0 Td');
    expect(toks[0]).toMatchObject({ t: 'n', v: '-12.5' });
    expect(toks[2]).toMatchObject({ t: 'op', v: 'Td' });
  });
});

describe('tagContentStream', () => {
  // page height 200; two zones stacked. Line 1 baseline y=150, line 2 y=120.
  const bands: ZoneBand[] = [
    { zoneIndex: 0, yTop: 165, yBottom: 140, xLeft: 0, xRight: 1000, tag: 'H1' },   // contains y=150
    { zoneIndex: 1, yTop: 135, yBottom: 100, xLeft: 0, xRight: 1000, tag: 'P' },    // contains y=120
  ];

  it('wraps each text object in its zone tag with a unique MCID', () => {
    const { content, assignments } = tagContentStream(twoLineStream, bands);
    expect(content).toContain('/H1 <</MCID 0>> BDC');
    expect(content).toContain('/P <</MCID 1>> BDC');
    expect((content.match(/EMC/g) || []).length).toBe(2);
    expect(assignments).toEqual([
      { mcid: 0, zoneIndex: 0 },
      { mcid: 1, zoneIndex: 1 },
    ]);
  });

  it('keeps the original text content intact', () => {
    const { content } = tagContentStream(twoLineStream, bands);
    expect(content).toContain('<48656C6C6F> Tj');
    expect(content).toContain('<5365636F6E64> Tj');
    // BDC precedes the BT it wraps
    expect(content.indexOf('/H1 <</MCID 0>> BDC')).toBeLessThan(content.indexOf('<48656C6C6F>'));
  });

  it('merges consecutive same-zone text objects under one MCID', () => {
    // both lines fall in one wide band
    const oneBand: ZoneBand[] = [{ zoneIndex: 0, yTop: 165, yBottom: 100, xLeft: 0, xRight: 1000, tag: 'P' }];
    const { content, assignments } = tagContentStream(twoLineStream, oneBand);
    expect(assignments).toEqual([{ mcid: 0, zoneIndex: 0 }]);
    expect((content.match(/BDC/g) || []).length).toBe(1);
    expect((content.match(/EMC/g) || []).length).toBe(1);
  });

  it('marks text with no matching zone as Artifact (no MCID)', () => {
    const { content, assignments } = tagContentStream(twoLineStream, [
      { zoneIndex: 0, yTop: 999, yBottom: 900, xLeft: 0, xRight: 1000, tag: 'P' }, // matches neither line
    ]);
    expect(assignments).toEqual([]);
    expect(content).toContain('/Artifact BMC');
    expect(content).not.toContain('MCID');
  });

  it('allocates MCIDs from startMcid', () => {
    const { assignments } = tagContentStream(twoLineStream, bands, 5);
    expect(assignments.map((a) => a.mcid)).toEqual([5, 6]);
  });

  it('respects an artifact band (header/footer) with no MCID', () => {
    const { content, assignments } = tagContentStream(twoLineStream, [
      { zoneIndex: 0, yTop: 165, yBottom: 140, xLeft: 0, xRight: 1000, tag: 'Artifact', isArtifact: true },
      { zoneIndex: 1, yTop: 135, yBottom: 100, xLeft: 0, xRight: 1000, tag: 'P' },
    ]);
    expect(content).toContain('/Artifact BMC');
    expect(content).toContain('/P <</MCID 0>> BDC');
    expect(assignments).toEqual([{ mcid: 0, zoneIndex: 1 }]);
  });

  it('separates columns by X — two lines at the same Y go to different zones', () => {
    // left line at x=50, right line at x=350, both baseline y=150
    const twoCol = 'q BT 1 0 0 1 50 150 Tm <4C> Tj ET Q\nq BT 1 0 0 1 350 150 Tm <52> Tj ET Q\n';
    const colBands: ZoneBand[] = [
      { zoneIndex: 0, yTop: 160, yBottom: 140, xLeft: 30, xRight: 250, tag: 'P' },   // left column
      { zoneIndex: 1, yTop: 160, yBottom: 140, xLeft: 300, xRight: 520, tag: 'P' },  // right column, same Y
    ];
    const { assignments } = tagContentStream(twoCol, colBands);
    // baseline-Y alone would put both in zone 0; the X test splits them
    expect(assignments).toEqual([
      { mcid: 0, zoneIndex: 0 },
      { mcid: 1, zoneIndex: 1 },
    ]);
  });

  it('marks an image inside a figure zone as Figure, and a painted path as Artifact', () => {
    // image drawn by `cm /Im0 Do` at center (100,440); a filled rect; a clip path
    const stream = 'q 100 0 0 80 50 400 cm /Im0 Do Q\n50 50 200 100 re f\n10 10 30 30 re W n\n';
    const bands: ZoneBand[] = [
      { zoneIndex: 3, yTop: 480, yBottom: 400, xLeft: 40, xRight: 160, tag: 'Figure' },
    ];
    const { content, assignments } = tagContentStream(stream, bands);
    expect(content).toContain('/Figure <</MCID 0>> BDC'); // image → Figure, bound to the figure zone
    expect(content).toContain('/Im0 Do');
    expect(assignments).toEqual([{ mcid: 0, zoneIndex: 3 }]);
    expect((content.match(/BMC/g) || []).length).toBe(1); // only the painted fill; the clip (re W n) is not content
  });

  it('marks an image outside any figure zone as Artifact (no MCID)', () => {
    const stream = 'q 100 0 0 80 50 400 cm /Im0 Do Q\n';
    const { content, assignments } = tagContentStream(stream, [
      { zoneIndex: 0, yTop: 480, yBottom: 400, xLeft: 40, xRight: 160, tag: 'P' }, // not a Figure
    ]);
    expect(assignments).toEqual([]);
    expect(content).toContain('/Artifact BMC');
    expect(content).toContain('/Im0 Do');
  });

  it('marks an inline image (BI…ID…EI) inside a figure zone as Figure', () => {
    // inline image at CTM center (100,440); binary bytes between ID and EI
    const stream = 'q 100 0 0 80 50 400 cm BI /W 2 /H 2 /CS /RGB /BPC 8 ID \x00\x01\x02\x03 EI Q\n';
    const bands: ZoneBand[] = [
      { zoneIndex: 2, yTop: 480, yBottom: 400, xLeft: 40, xRight: 160, tag: 'Figure' },
    ];
    const { content, assignments } = tagContentStream(stream, bands);
    expect(assignments).toEqual([{ mcid: 0, zoneIndex: 2 }]); // whole BI…EI bound to the figure
    expect(content).toContain('/Figure <</MCID 0>> BDC');
    expect(content).toContain('EI'); // the inline image is preserved, binary skipped
  });
});

describe('tagContentStream: zones per text-show, not per text object', () => {
  const header: ZoneBand = { zoneIndex: 0, tag: 'Artifact', isArtifact: true, yTop: 590, yBottom: 570, xLeft: 40, xRight: 400 };
  const body: ZoneBand = { zoneIndex: 1, tag: 'P', yTop: 540, yBottom: 480, xLeft: 40, xRight: 400 };
  // One text object: a running head, then two body lines (LaTeX-style).
  const oneObject = 'BT /F1 10 Tf 1 0 0 1 50 580 Tm (Running head) Tj 0 -50 Td (Body line one) Tj 0 -12 Td (Body line two) Tj ET';

  it('splits a text object whose first line is a running head: only that line becomes the Artifact', () => {
    const { content, assignments } = tagContentStream(oneObject, [header, body]);
    expect(assignments).toEqual([{ mcid: 0, zoneIndex: 1 }]);
    // Both runs sit inside the one BT/ET, the Artifact closing before the P opens.
    expect(content).toMatch(/^\/Artifact BMC BT .*\(Running head\) Tj\s+EMC\s+\/P <<\/MCID 0>> BDC 0 -50 Td \(Body line one\) Tj 0 -12 Td \(Body line two\) Tj ET\s+EMC\s*$/);
    const opens = (content.match(/BDC|BMC/g) ?? []).length;
    const closes = (content.match(/\bEMC\b/g) ?? []).length;
    expect(opens).toBe(closes);
  });

  it('keeps a text object whole when all its shows are in one zone', () => {
    const { content } = tagContentStream('BT 1 0 0 1 50 530 Tm (a) Tj 0 -12 Td (b) Tj ET', [body]);
    expect(content).toBe('/P <<\/MCID 0>> BDC BT 1 0 0 1 50 530 Tm (a) Tj 0 -12 Td (b) Tj ET EMC ');
  });

  it("never splits inside the source's own marked content", () => {
    const src = 'BT 1 0 0 1 50 580 Tm /Span <</Lang (en)>> BDC (head) Tj 0 -50 Td (body) Tj EMC ET';
    const { content } = tagContentStream(src, [header, body]);
    expect(content).toBe(`/Artifact BMC ${src} EMC `);
  });

  it('does not merge a split segment with the next text object, even in the same zone', () => {
    const src = `${oneObject}\nBT 1 0 0 1 50 500 Tm (Next object) Tj ET`;
    const { assignments, content } = tagContentStream(src, [header, body]);
    expect(assignments).toEqual([{ mcid: 0, zoneIndex: 1 }, { mcid: 1, zoneIndex: 1 }]);
    // The second run opens at the second BT, not inside the first object.
    expect(content).toContain('ET EMC \n/P <<\/MCID 1>> BDC BT');
  });

  it('still merges whole text objects in the same zone into one run', () => {
    const src = 'BT 1 0 0 1 50 530 Tm (a) Tj ET\nBT 1 0 0 1 50 510 Tm (b) Tj ET';
    const { assignments } = tagContentStream(src, [body]);
    expect(assignments).toEqual([{ mcid: 0, zoneIndex: 1 }]);
  });

  it('places rotated text where it is drawn (a landscape table turned 90°)', () => {
    // [0 1 -1 0 400 100] maps text-space (50, 20) to device (380, 150).
    const zone: ZoneBand = { zoneIndex: 3, tag: 'P', yTop: 160, yBottom: 140, xLeft: 370, xRight: 390 };
    const { assignments } = tagContentStream('q 0 1 -1 0 400 100 cm BT 1 0 0 1 50 20 Tm (Cell) Tj ET Q', [zone]);
    expect(assignments).toEqual([{ mcid: 0, zoneIndex: 3 }]);
  });

  it('gives text inside both a figure box and a text zone to the text zone, whichever is listed first', () => {
    const figure: ZoneBand = { zoneIndex: 0, tag: 'Figure', yTop: 400, yBottom: 100, xLeft: 0, xRight: 500 };
    const para: ZoneBand = { zoneIndex: 1, tag: 'P', yTop: 210, yBottom: 190, xLeft: 40, xRight: 400 };
    const { assignments } = tagContentStream('BT /F1 11 Tf 50 200 Td (Body) Tj ET', [figure, para]);
    expect(assignments).toEqual([{ mcid: 0, zoneIndex: 1 }]);
  });

  it('puts an image in a small figure box on its corner when its centre is in no figure box', () => {
    // Image covers 0..200 x 0..200 (centre 100,100); the label's figure box sits on its top-left corner.
    const label: ZoneBand = { zoneIndex: 2, tag: 'Figure', yTop: 200, yBottom: 160, xLeft: 0, xRight: 60 };
    const { assignments } = tagContentStream('q 200 0 0 200 0 0 cm /Im1 Do Q', [label]);
    expect(assignments).toEqual([{ mcid: 0, zoneIndex: 2 }]);
  });

  it('leaves an image an Artifact when a figure box only grazes it', () => {
    const graze: ZoneBand = { zoneIndex: 2, tag: 'Figure', yTop: 400, yBottom: 190, xLeft: 0, xRight: 300 };
    const { assignments } = tagContentStream('q 200 0 0 200 0 0 cm /Im1 Do Q', [graze]);
    expect(assignments).toEqual([]);
  });

  it('moves Td by the text matrix scale', () => {
    // 10x Tm, then 0 -6 Td: the second line is 60 pt lower (y=520 → 460), outside body.
    const src = 'BT 10 0 0 10 50 520 Tm (a) Tj 0 -6 Td (b) Tj ET';
    const { assignments, content } = tagContentStream(src, [body]);
    expect(assignments).toEqual([{ mcid: 0, zoneIndex: 1 }]);
    expect(content).toMatch(/\(a\) Tj\s+EMC \/Artifact BMC 0 -6 Td \(b\) Tj ET EMC/);
  });
});

describe('findUnzonedTextLines', () => {
  it('returns the text in no zone as lines, joining shows on one baseline', () => {
    const body: ZoneBand = { zoneIndex: 0, tag: 'P', yTop: 540, yBottom: 520, xLeft: 40, xRight: 400 };
    const src = 'BT /F1 10 Tf 1 0 0 1 50 530 Tm (zoned) Tj 0 -100 Td (left) Tj 40 0 Td (right) Tj 0 -12 Td (below) Tj ET';
    const lines = findUnzonedTextLines(src, [body]);
    expect(lines.map((l) => [Math.round(l.x), Math.round(l.y), l.size])).toEqual([[50, 430, 10], [90, 418, 10]]);
    expect(lines[0].endX).toBeGreaterThan(90);
  });
});
