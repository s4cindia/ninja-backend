import { describe, it, expect } from 'vitest';
import { extractTocSpans, extractTocRowCandidates, extractTocRowsFromLayout, type TocLayoutRun } from '../../../../src/services/pdf/toc-entry-extractor';

// Real, live-confirmed shapes from T1.pdf's own
// page 7 ("Contents") content stream, captured via direct pdf-lib inspection
// (2026-11-13) -- an already-tagged InDesign export with zero TOC/TOCI
// structure and zero Link annotations anywhere in the document (S4 Carlisle
// manual QC, Round 2, item #4). Each row is three flat sibling /P spans
// (title, dot-leader, label), each with its own bare MCID.
const PAGE7_EXCERPT = `
/P <</Lang (en-US)/MCID 35 >>BDC
BT
0 0 0 1 k
/GS1 gs
/T1_0 1 Tf
24 0 0 24 185.0046 555.1201 Tm
(Contents)Tj
ET
EMC
/P <</Lang (en-US)/MCID 36 >>BDC
BT
/T1_1 1 Tf
10.5 0 0 10.5 84 513.1201 Tm
[(L)12 (ist of F)12 (igur)20 (es and )48 (T)130 (ables)]TJ
ET
EMC
/P <</Lang (en-US)/MCID 37 >>BDC
BT
/T1_2 1 Tf
-0.02 Tw /Span<</ActualText<FEFF002E>>> BDC
10.5 0 0 10.5 181.3334 513.1201 Tm
( )Tj
EMC
(.......................................................................)Tj
ET
EMC
/P <</Lang (en-US)/MCID 38 >>BDC
BT
0 Tw 10.5 0 0 10.5 370.7657 513.1201 Tm
(ix)Tj
ET
EMC
/P <</Lang (en-US)/MCID 39 >>BDC
BT
/T1_1 1 Tf
10.5 0 0 10.5 84 498.1201 Tm
[(D)6 (escription)]TJ
ET
EMC
/P <</Lang (en-US)/MCID 40 >>BDC
BT
/T1_2 1 Tf
-0.215 Tw /Span<</ActualText<FEFF002E>>> BDC
10.5 0 0 10.5 128.2569 498.1201 Tm
( )Tj
EMC
(........................................................................)Tj
ET
EMC
/P <</Lang (en-US)/MCID 41 >>BDC
BT
0 Tw 10.5 0 0 10.5 370.7657 498.1201 Tm
(xi)Tj
ET
EMC
/P <</Lang (en-US)/MCID 45 >>BDC
BT
0 Tc 0 Tw 10.5 0 0 10.5 84 459.1201 Tm
(Chapter 1)Tj
/Span<</ActualText<FEFF0009>>> BDC
( )Tj
EMC
5.19 0 Td
[(A)18 (re R)12 (iv)6 (ers All A)12 (bout Rain E)]TJ
ET
EMC
/P <</Lang (en-US)/MCID 46 >>BDC
BT
-0.082 Tw /Span<</ActualText<FEFF002E>>> BDC
10.5 0 0 10.5 300.114 459.1201 Tm
( )Tj
EMC
(...............................)Tj
ET
EMC
/P <</Lang (en-US)/MCID 47 >>BDC
BT
0 Tw 10.5 0 0 10.5 370.7657 459.1201 Tm
(1)Tj
ET
EMC
`;

// Real shape from page 9 ("List of Figures and Tables"): a two-physical-line
// wrapped title ("Figure 5.1" + tab-gap trick + continuation text), still
// followed by one dot-leader span and one bare-label span.
const PAGE9_EXCERPT = `
/P <</Lang (en-US)/MCID 89 >>BDC
BT
/T1_0 1 Tf
24 0 0 24 101.6656 555.1201 Tm
[(List of Figures and T)111.1 (ables)]TJ
ET
EMC
/P <</Lang (en-US)/MCID 91 >>BDC
BT
/T1_1 1 Tf
10.5 0 0 10.5 84 491.1201 Tm
[(F)34 (igur)10 (e 5.1)]TJ
/Span<</ActualText<FEFF0009>>> BDC
( )Tj
EMC
5.048 0 Td
(the five river crossings)Tj
ET
EMC
/P <</Lang (en-US)/MCID 92 >>BDC
BT
-0.216 Tw /Span<</ActualText<FEFF002E>>> BDC
10.5 0 0 10.5 259.5226 491.1201 Tm
( )Tj
EMC
(.........................................)Tj
ET
EMC
/P <</Lang (en-US)/MCID 93 >>BDC
BT
0 Tw 10.5 0 0 10.5 367.5 491.1201 Tm
(52)Tj
ET
EMC
`;

describe('extractTocSpans', () => {
  it('decodes each bare-MCID span\'s own visible text, in content-stream order', () => {
    const spans = extractTocSpans(PAGE7_EXCERPT);
    const byMcid = new Map(spans.map(s => [s.mcid, s.text]));
    expect(byMcid.get(35)).toBe('Contents');
    expect(byMcid.get(38)?.trim()).toBe('ix');
    expect(byMcid.get(41)?.trim()).toBe('xi');
    expect(byMcid.get(47)?.trim()).toBe('1');
  });

  it('does not let a nested untagged /Span (the tab-gap ActualText trick) end the outer span early', () => {
    const spans = extractTocSpans(PAGE7_EXCERPT);
    const titleSpan = spans.find(s => s.mcid === 45);
    expect(titleSpan).toBeDefined();
    // Both "Chapter 1" (before the nested Span) and the TJ array after it
    // must land in the SAME span's own text.
    expect(titleSpan!.text).toContain('Chapter 1');
    expect(titleSpan!.text).toContain('Are Rivers All About Rain E');
  });

  it('decodes a dot-leader span as a long run of literal periods', () => {
    const spans = extractTocSpans(PAGE7_EXCERPT);
    const dotSpan = spans.find(s => s.mcid === 37);
    expect(dotSpan).toBeDefined();
    expect(dotSpan!.text.trim()).toMatch(/^\.+$/);
  });
});

describe('extractTocRowCandidates', () => {
  it('groups page 7\'s real TOC rows into {titleText, label, labelMcid}', () => {
    const rows = extractTocRowCandidates(PAGE7_EXCERPT);
    const labels = rows.map(r => r.label);
    expect(labels).toEqual(['ix', 'xi', '1']);

    const ixRow = rows.find(r => r.label === 'ix');
    expect(ixRow!.labelMcid).toBe(38);
    expect(ixRow!.titleText).toContain('List of Figures and Tables');
    // Real Tm for MCID 38: "0 Tw 10.5 0 0 10.5 370.7657 513.1201 Tm"
    expect(ixRow!.labelOriginX).toBeCloseTo(370.7657, 2);
    expect(ixRow!.labelOriginY).toBeCloseTo(513.1201, 2);
    expect(ixRow!.labelFontSize).toBeCloseTo(10.5, 2);

    const chapterRow = rows.find(r => r.label === '1');
    expect(chapterRow!.labelMcid).toBe(47);
    expect(chapterRow!.titleText).toContain('Chapter 1');
  });

  it('handles page 9\'s wrapped Figure-caption title the same way', () => {
    const rows = extractTocRowCandidates(PAGE9_EXCERPT);
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe('52');
    expect(rows[0].labelMcid).toBe(93);
    expect(rows[0].titleText).toContain('Figure 5.1');
    expect(rows[0].titleText).toContain('the five river crossings');
  });

  it('never classifies a pure dot-leader span as a label or a title', () => {
    const rows = extractTocRowCandidates(PAGE7_EXCERPT);
    for (const row of rows) {
      expect(row.titleText).not.toMatch(/^\.+$/);
    }
  });

  it('returns an empty list for a page with no bare-MCID spans at all', () => {
    expect(extractTocRowCandidates('q /GS0 gs Q')).toEqual([]);
  });

  // Real, confirmed shape: some Contents rows bundle their own title, dot
  // leaders, AND trailing label into ONE marked-content span with no
  // internal MCID break at all -- a span whose FULL text never matches
  // LABEL_RE on its own. Getting this wrong has a real, confirmed cost, not
  // a cosmetic one: left unrecognized, the span never closes a row, so
  // every span since the previous real label gets silently swept into
  // whichever row's label is next recognized, and THAT row's own mcids
  // then spuriously absorb every swallowed entry's MCIDs too.
  it('closes a row from a single span bundling title, dot leaders, and the trailing label together', () => {
    const content =
      '/P <</MCID 0>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 48 600 Tm\n' +
      '(Some Entry Title ..................... 42) Tj\nET EMC\n';
    const rows = extractTocRowCandidates(content);
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe('42');
    expect(rows[0].titleText).toBe('Some Entry Title');
    expect(rows[0].labelMcid).toBe(0);
    expect(rows[0].mcids).toEqual([0]);
  });

  it('closes a row from a single bundled span ending in a roman numeral label too', () => {
    const content =
      '/P <</MCID 0>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 48 600 Tm\n' +
      '(Preface ..................... xi) Tj\nET EMC\n';
    const rows = extractTocRowCandidates(content);
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe('xi');
    expect(rows[0].titleText).toBe('Preface');
  });

  // The real bug shape this fixes: several consecutive bundled-span entries
  // followed by one entry using the ordinary separate-label-span shape --
  // before the fix, ALL of the bundled entries silently vanished into the
  // next (separate-span) row's own titleText and mcids instead of each
  // closing a row of its own.
  it('closes each of several consecutive bundled-span rows on its own, not just the one that happens to end the page', () => {
    const content =
      '/P <</MCID 0>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 48 700 Tm\n(Row A Title ......... 3) Tj\nET EMC\n' +
      '/P <</MCID 1>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 48 689 Tm\n(Row B Title ......... 4) Tj\nET EMC\n' +
      '/P <</MCID 2>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 117 678 Tm\n(Row C Title) Tj\nET EMC\n' +
      '/P <</MCID 3>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 554 678 Tm\n(20) Tj\nET EMC\n';
    const rows = extractTocRowCandidates(content);
    expect(rows.map((r) => r.label)).toEqual(['3', '4', '20']);
    expect(rows[0].titleText).toBe('Row A Title');
    expect(rows[1].titleText).toBe('Row B Title');
    expect(rows[2].titleText).toBe('Row C Title');
    // The separate-label-span row's own mcids are unaffected -- it never
    // absorbs the earlier bundled rows' MCIDs.
    expect(rows[2].mcids).toEqual([2, 3]);
  });

  it('does not mistake an ordinary title ending in a number for a label when there are no dot leaders before it', () => {
    const content =
      '/P <</MCID 0>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 48 600 Tm\n' +
      '(World War 2) Tj\nET EMC\n' +
      '/P <</MCID 1>> BDC BT\n/T1_0 1 Tf\n10.5 0 0 10.5 554 600 Tm\n(15) Tj\nET EMC\n';
    const rows = extractTocRowCandidates(content);
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe('15');
    expect(rows[0].titleText).toBe('World War 2');
  });

  // Real, live-confirmed shape on T1.pdf: a
  // row's own existing struct element bundles title + dot-leader + label
  // MCIDs together in its own /K (e.g. one /CFM element with /K [36,37,38]
  // for the "ix" row below, whose label span alone is MCID 38). mcids must
  // include the dot-leader's MCID (37) even though titleText's own filtering
  // drops its TEXT -- omitting it here would make a struct-tree-match check
  // against that struct element fail for every row, not just this one.
  it('includes the dot-leader span\'s MCID in each row\'s own mcids, not just title+label', () => {
    const rows = extractTocRowCandidates(PAGE7_EXCERPT);

    // The SECOND row onward isn't contaminated by anything before the page's
    // own heading -- see the next test for why the FIRST row is different.
    const xiRow = rows.find(r => r.label === 'xi');
    expect(xiRow!.mcids).toEqual([39, 40, 41]);

    const chapterRow = rows.find(r => r.label === '1');
    expect(chapterRow!.mcids).toEqual([45, 46, 47]);
  });

  // Same documented residual as titleText's own doc comment already accepts
  // ("page heading/section-divider text gets swept into the FIRST row's
  // title") -- mcids inherits the identical sweep, since both accumulators
  // start from page start, not from the first row boundary. This is a
  // PREFIX contamination only (the page heading's MCID is always smaller
  // than, and never interleaved with, the first row's own real MCIDs) --
  // pdf-structure-writer.service.ts's fixTocStructure must match on the
  // SUFFIX of a row's mcids, not full-array equality, specifically to
  // tolerate this for row #1 of every TOC page while still catching a real
  // mismatch (extra TRAILING or interleaved MCIDs, which this prefix-only
  // shape never produces).
  it('sweeps the page heading\'s own MCID into the FIRST row only, as a leading prefix', () => {
    const rows = extractTocRowCandidates(PAGE7_EXCERPT);
    const ixRow = rows.find(r => r.label === 'ix');
    expect(ixRow!.mcids).toEqual([35, 36, 37, 38]);
    // The real row content (title+dot-leader+label) is the trailing suffix.
    expect(ixRow!.mcids.slice(-3)).toEqual([36, 37, 38]);
  });

  it('sweeps page 9\'s own heading MCID into its first (only) row the same way', () => {
    const rows = extractTocRowCandidates(PAGE9_EXCERPT);
    expect(rows[0].mcids).toEqual([89, 91, 92, 93]);
    expect(rows[0].mcids.slice(-3)).toEqual([91, 92, 93]);
  });
});

// Real, confirmed shape on a second real corpus document: several of a
// Contents section's own pages position every row via one `Tm` at the very
// start of a SINGLE BT block, then a plain relative `Td` before each
// subsequent row -- never a fresh `Tm` per row. A reader that only tracked
// `Tm` reported every row on such a page at the exact same (first) Y,
// silently collapsing dozens of distinct rows onto one position and making
// every downstream annotation-to-row geometry match on that page fail.
describe('extractTocSpans / extractTocRowCandidates -- Td/TD/T* line positioning', () => {
  it('advances Y for each row positioned by a plain Td, not just by Tm -- the real bug shape (one BT, many rows, Td between)', () => {
    const content = `
BT
10.5 0 0 10.5 84 700 Tm
/P <</MCID 0 >>BDC
(Row One Title)Tj
EMC
/P <</MCID 1 >>BDC
(..........)Tj
EMC
/P <</MCID 2 >>BDC
(5)Tj
EMC
0 -20 Td
/P <</MCID 3 >>BDC
(Row Two Title)Tj
EMC
/P <</MCID 4 >>BDC
(..........)Tj
EMC
/P <</MCID 5 >>BDC
(6)Tj
EMC
ET
`;
    const rows = extractTocRowCandidates(content);
    expect(rows.map(r => r.label)).toEqual(['5', '6']);
    expect(rows[0].labelOriginY).toBeCloseTo(700, 2);
    // Td's own operands are in TEXT space, scaled by the current Tm's scale
    // (10.5) before being added to the running position -- 700 + 10.5*(-20).
    expect(rows[1].labelOriginY).toBeCloseTo(700 - 10.5 * 20, 2);
    expect(rows[1].labelOriginY).not.toBeCloseTo(rows[0].labelOriginY, 2);
  });

  it('treats TD the same as Td for position, and uses it to set the leading T* relies on', () => {
    const content = `
BT
12 0 0 12 50 500 Tm
/P <</MCID 0 >>BDC
(First)Tj
EMC
0 -15 TD
/P <</MCID 1 >>BDC
(1)Tj
EMC
T*
/P <</MCID 2 >>BDC
(2)Tj
EMC
ET
`;
    const rows = extractTocRowCandidates(content);
    // "First" (not a label shape) accumulates as the FIRST row's own title,
    // closed by the "1" label that follows it.
    expect(rows.map(r => r.label)).toEqual(['1', '2']);
    expect(rows[0].titleText).toBe('First');
    expect(rows[0].labelOriginY).toBeCloseTo(500 - 12 * 15, 2);
    // T* repeats the SAME leading TD just set (12 * -15), one more line down.
    expect(rows[1].labelOriginY).toBeCloseTo(500 - 2 * 12 * 15, 2);
  });

  it('resets the line matrix at each new BT, not carrying position across unrelated text objects', () => {
    const content = `
BT
10 0 0 10 100 600 Tm
/P <</MCID 0 >>BDC
(9)Tj
EMC
ET
BT
10 0 0 10 200 300 Tm
/P <</MCID 1 >>BDC
(9)Tj
EMC
ET
`;
    const rows = extractTocRowCandidates(content);
    expect(rows).toHaveLength(2);
    expect(rows[0].labelOriginX).toBeCloseTo(100, 2);
    expect(rows[0].labelOriginY).toBeCloseTo(600, 2);
    expect(rows[1].labelOriginX).toBeCloseTo(200, 2);
    expect(rows[1].labelOriginY).toBeCloseTo(300, 2);
  });
});

// QC T5: a Contents page with no marked content (untagged source), read from
// text-layer runs. Synthetic geometry: a 400pt-wide page, page numbers
// right-aligned at x=360, 11pt entries, rows 14pt apart.
describe('extractTocRowsFromLayout', () => {
  /** Lines from the top down, 14pt apart, starting at `top`. */
  const page = (top: number, ...lines: Array<Array<[string, number]>>): TocLayoutRun[] =>
    lines.flatMap((parts, i) => parts.map(([text, x]) => ({ text, x, y: top - i * 14, size: 11 })));
  const isHeading = (t: string) => /^contents$/i.test(t);

  it('reads chapters listed without a page number as rows of their own, above their sections', () => {
    const runs = [
      { text: 'Contents', x: 40, y: 740, size: 20 },
      ...page(686,
        [['1', 40], ['Sources', 52]],
        [['1.1', 60], ['Mountain Springs', 80], ['3', 360]],
        [['1.2', 60], ['Glacial Melt', 80], ['9', 360]],
        [['2', 40], ['Streams', 52]],
        [['2.1', 60], ['Riffles and Pools', 80], ['15', 360]]),
    ];
    expect(extractTocRowsFromLayout(runs, isHeading)).toEqual([
      '1 Sources', '1.1 Mountain Springs', '1.2 Glacial Melt', '2 Streams', '2.1 Riffles and Pools',
    ]);
  });

  it('joins a wrapped title, at the same indent or a hanging indent past the number', () => {
    const runs = page(686,
      [['Floodplains and the', 40]],
      [['Shape of Valleys', 40], ['21', 360]],
      [['3.1', 60], ['Meanders, Oxbows and', 80]],
      [['Braided Channels', 80], ['27', 360]]);
    expect(extractTocRowsFromLayout(runs)).toEqual([
      'Floodplains and the Shape of Valleys', '3.1 Meanders, Oxbows and Braided Channels',
    ]);
  });

  it('reads a page label after dot leaders in the same run, and roman-numbered front matter', () => {
    const runs = page(686, [['Preface', 40], ['xi', 360]], [['Deltas ........ 33', 40]]);
    expect(extractTocRowsFromLayout(runs)).toEqual(['Preface', 'Deltas']);
  });

  it('skips the page heading and a running head, even one set like the entries', () => {
    const runs = [
      { text: 'Contents', x: 40, y: 760, size: 11 },
      // Same size and indent as the first entry, but well above it.
      { text: 'Rivers of the World', x: 40, y: 740, size: 11 },
      ...page(690, [['Estuaries', 40], ['40', 360]]),
    ];
    expect(extractTocRowsFromLayout(runs, isHeading)).toEqual(['Estuaries']);
  });

  it('reads nothing from an empty page or from body text', () => {
    expect(extractTocRowsFromLayout([])).toEqual([]);
    expect(extractTocRowsFromLayout(page(686, [['An ordinary paragraph of body text.', 40]]))).toEqual([]);
  });
});
