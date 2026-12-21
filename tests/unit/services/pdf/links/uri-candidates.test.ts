/**
 * links/page-lines.ts + links/uri-candidates.ts + links/link-placement.ts on
 * synthetic pdfjs-shaped text items (no PDF needed): column-aware lines,
 * wrapped-address joins and their confidence rules, and placement plans.
 */
import { describe, it, expect } from 'vitest';
import { buildPageText, type PdfjsContentItem } from '../../../../../src/services/pdf/links/page-lines';
import { findUriCandidates, checkDoiJoin, extendBalancedParens } from '../../../../../src/services/pdf/links/uri-candidates';
import { planLinkPlacement, stripUnpairedEdgePunctuation } from '../../../../../src/services/pdf/links/link-placement';

const FS = 10;
const CHAR_W = 5; // fixed advance per character, so offsets map to x exactly

/** A text item at (x, y) in one MCID, optionally inside an Artifact. */
function item(str: string, x: number, y: number): PdfjsContentItem {
  return { str, transform: [FS, 0, 0, FS, x, y], width: str.length * CHAR_W };
}
function mc(mcid: number, ...items: PdfjsContentItem[]): PdfjsContentItem[] {
  return [{ type: 'beginMarkedContentProps', tag: 'P', id: `p1R_mc${mcid}` }, ...items, { type: 'endMarkedContent' }];
}
function artifact(...items: PdfjsContentItem[]): PdfjsContentItem[] {
  return [{ type: 'beginMarkedContent', tag: 'Artifact' }, ...items, { type: 'endMarkedContent' }];
}
/** One-column page: each string one line, 14pt apart, all in MCID 0. */
function onePage(lines: string[], width = 600): ReturnType<typeof buildPageText> {
  return buildPageText(mc(0, ...lines.map((l, i) => item(l, 50, 700 - i * 14))), width);
}

describe('findUriCandidates', () => {
  it('a complete mid-line address is auto, with trailing sentence punctuation dropped', () => {
    const c = findUriCandidates(onePage(['See https://example.com/page for details.']));
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ url: 'https://example.com/page', confidence: 'auto', reason: 'complete-mid-line' });
    expect(c[0].fragments).toHaveLength(1);
  });

  it('a www address is given an https scheme', () => {
    const c = findUriCandidates(onePage(['Visit www.example.org/info today']));
    expect(c[0].url).toBe('https://www.example.org/info');
  });

  it('an address ending a line, followed by a new entry, is complete', () => {
    const c = findUriCandidates(onePage(['Online at https://example.com/report', 'Smith, J. (2020). Another work.']));
    expect(c[0]).toMatchObject({ url: 'https://example.com/report', confidence: 'auto', reason: 'complete-before-entry' });
  });

  it('a DOI wrapped over two lines is joined and auto when every check passes', () => {
    const c = findUriCandidates(onePage(['Doe, A. (2019). Title. https://doi.org/10.1234/', 'abcd.5678', 'Roe, B. (2020). Next.']));
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ url: 'https://doi.org/10.1234/abcd.5678', isDoi: true, confidence: 'auto', reason: 'doi-joined' });
    expect(c[0].fragments.map((f) => f.text)).toEqual(['https://doi.org/10.1234/', 'abcd.5678']);
  });

  it('a DOI joined over three lines keeps all three fragments', () => {
    const c = findUriCandidates(onePage(['Doe, A. Title. https://doi.org/10.1234/', 'abc-def-', 'ghi.12', 'Roe, B. Next.']));
    expect(c[0].url).toBe('https://doi.org/10.1234/abc-def-ghi.12');
    expect(c[0].fragments).toHaveLength(3);
    expect(c[0].confidence).toBe('auto');
  });

  it('a wrapped DOI at the end of the column goes to guidance (the rest may be on the next page)', () => {
    const c = findUriCandidates(onePage(['Doe, A. Title. https://doi.org/10.1234/', 'abcd.5678']));
    expect(c[0].confidence).toBe('guidance');
  });

  it('a web address wrapped once after "/" is joined and auto when a new entry follows', () => {
    const c = findUriCandidates(onePage(['Online at https://example.com/some/', 'deeper/path/page', 'Roe, B. Next.']));
    expect(c[0]).toMatchObject({ url: 'https://example.com/some/deeper/path/page', confidence: 'auto', reason: 'web-joined' });
    expect(c[0].fragments.map((f) => f.text)).toEqual(['https://example.com/some/', 'deeper/path/page']);
  });

  it('a join whose next line starts with an address word stays in guidance (the address carries on)', () => {
    const web = findUriCandidates(onePage(['See https://example.com/reports/', 'annual/report/', 'Next/section continues here']));
    expect(web[0]).toMatchObject({ confidence: 'guidance', reason: 'web-join-unclear-end' });
    const doi = findUriCandidates(onePage(['Doe, A. Title. https://doi.org/10.1234/', 'abcd.5678', 'Part/two of the entry']));
    expect(doi[0].confidence).toBe('guidance');
    // A capitalised plain word after the join still confirms the end.
    const plain = findUriCandidates(onePage(['See https://example.com/reports/', 'annual/report/', 'Next section continues here']));
    expect(plain[0]).toMatchObject({ confidence: 'auto', reason: 'web-joined' });
  });

  it('a web address wrapped over three lines stays in guidance', () => {
    const c = findUriCandidates(onePage(['Online at https://example.com/some/', 'deeper/path/', 'page/more', 'Roe, B. Next.']));
    expect(c[0]).toMatchObject({ confidence: 'guidance', reason: 'web-join-needs-review' });
  });

  it('a www address ending its line before an all-capitals word is complete', () => {
    const c = findUriCandidates(onePage(['12 Example Road, Sometown', 'www.example.org', 'ISBN-13: see the back cover (paperback)']));
    expect(c[0]).toMatchObject({ url: 'https://www.example.org', confidence: 'auto', reason: 'complete-before-upper' });
  });

  it('a www address with no TLD, cut at the line end, stays in guidance whatever follows', () => {
    const upper = findUriCandidates(onePage(['Short films on the topic: www.examplefilms', 'FOR CLASSROOM USE']));
    expect(upper[0]).toMatchObject({ confidence: 'guidance', reason: 'www-host-without-tld' });
    const capital = findUriCandidates(onePage(['Resource centre: www.exampleresou', 'Another Centre: www.example.org']));
    expect(capital[0]).toMatchObject({ confidence: 'guidance', reason: 'www-host-without-tld' });
    // A www host with a TLD, and a host with no www., are unaffected.
    expect(findUriCandidates(onePage(['Centre: www.example.org', 'FOR CLASSROOM USE']))[0]).toMatchObject({ confidence: 'auto' });
    expect(findUriCandidates(onePage(['Centre: https://example.org/www', 'FOR CLASSROOM USE']))[0]).toMatchObject({ confidence: 'auto' });
  });

  it('an address ending in a percent-escape stays in guidance', () => {
    const c = findUriCandidates(onePage(['Summary at https://example.org/books/item/#:~:text=The%20term%20', 'Roe, B. Next.']));
    expect(c[0]).toMatchObject({ confidence: 'guidance', reason: 'ends-in-percent-escape' });
    const partial = findUriCandidates(onePage(['Summary at https://example.org/find?q=one%2', 'Roe, B. Next.']));
    expect(partial[0]).toMatchObject({ confidence: 'guidance', reason: 'ends-in-percent-escape' });
  });

  it('a next line whose first word holds address-only characters is a continuation, not a new start', () => {
    for (const nextLine of ['TERM%20two,more text', 'PATH/Next part', 'KEY=value then text', 'A&B next', 'WHY?q=1 text', 'TOP#part text']) {
      const c = findUriCandidates(onePage(['Summary at https://example.org/books/item1', nextLine]));
      expect(c[0]).toMatchObject({ confidence: 'guidance', reason: 'continues-into-address-word' });
    }
    // An address-only character later in the line, not in the first word, does not count.
    const later = findUriCandidates(onePage(['Summary at https://example.org/books/item1', 'NEXT section, see a/b']));
    expect(later[0]).toMatchObject({ confidence: 'auto', reason: 'complete-before-upper' });
  });

  it('an address ending its line at "/" before a capital stays in guidance (it may continue)', () => {
    const c = findUriCandidates(onePage(['Online at https://example.com/reports/', 'ANNUAL 2020 edition']));
    expect(c[0]).toMatchObject({ confidence: 'guidance', reason: 'unclear-continuation' });
  });

  it('a wrapped address in brackets, closed by ")." on the next line, is joined and auto', () => {
    const after = findUriCandidates(onePage(['as reported (https://www.example.', 'com/news/stories/item-one/).', 'More text follows here.']));
    expect(after[0]).toMatchObject({ url: 'https://www.example.com/news/stories/item-one/', confidence: 'auto', reason: 'web-joined' });
    expect(after[0].fragments.map((f) => f.text)).toEqual(['https://www.example.', 'com/news/stories/item-one/']);
    const slash = findUriCandidates(onePage(['as reported (https://example.net/surveys/', 'item-two-survey-2022).', 'more text follows here.']));
    expect(slash[0]).toMatchObject({ url: 'https://example.net/surveys/item-two-survey-2022', confidence: 'auto', reason: 'web-joined' });
  });

  it('a bracketed address holding its own "(" is not joined at a ")" (whose bracket it is is unclear)', () => {
    for (const lines of [
      ['as noted (https://example.com/a(/', 'b/c)).', 'More text.'],
      ['as noted (https://example.com/a/', 'b(c)/d)).', 'More text.'],
    ]) {
      const c = findUriCandidates(onePage(lines));
      expect(c[0].confidence).toBe('guidance');
      expect(c[0].fragments).toHaveLength(1);
    }
  });

  it('a closing bracket with no "(" before the address is not taken as the end', () => {
    const c = findUriCandidates(onePage(['as reported at https://example.net/surveys/', 'item-two-survey-2022).', 'more text follows here.']));
    expect(c[0].confidence).toBe('guidance');
    expect(c[0].url).toBe('https://example.net/surveys/');
  });

  it('a web join broken at a hyphen stays in guidance', () => {
    const c = findUriCandidates(onePage(['as reported (https://example.net/surveys-', 'item-two-survey-2022).', 'More text follows here.']));
    expect(c[0]).toMatchObject({ confidence: 'guidance', reason: 'web-join-needs-review' });
  });

  it('a web join with no evidence of its end stays in guidance', () => {
    const c = findUriCandidates(onePage(['Online at https://example.com/some/', 'deeper/path/page', 'and more lower-case text']));
    expect(c[0]).toMatchObject({ confidence: 'guidance', reason: 'web-join-unclear-end' });
  });

  it('an address on the last line of a page is complete when the next page starts a new entry', () => {
    const page = onePage(['Doe, A. 2019. Title. Journal 23 (4): 645-662.', 'Pages 1-2. https://doi.org/10.1234/abcd.5678.']);
    const next = onePage(['Roe, B. 2020. Next title.']).lines[0];
    expect(findUriCandidates(page, next)[0]).toMatchObject({ url: 'https://doi.org/10.1234/abcd.5678', confidence: 'auto', reason: 'complete-before-next-page-entry' });
  });

  it('an address on the last line of a page stays in guidance without a new entry on the next page', () => {
    const page = onePage(['Doe, A. 2019. Title.', 'Pages 1-2. https://doi.org/10.1234/abcd.5678.']);
    expect(findUriCandidates(page)[0]).toMatchObject({ confidence: 'guidance', reason: 'last-line-of-column' });
    expect(findUriCandidates(page, null)[0].confidence).toBe('guidance');
    expect(findUriCandidates(page, onePage(['continued text in lower case']).lines[0])[0].confidence).toBe('guidance');
    expect(findUriCandidates(page, onePage(['Chapter Five']).lines[0])[0].confidence).toBe('guidance');
  });

  it('the next-page rule does not apply to the last line of the left column', () => {
    const left = Array.from({ length: 12 }, (_, i) => item(`left line ${i} text`, 40, 700 - i * 14));
    left.push(item('Pages 1-2. https://doi.org/10.1234/abcd.5678.', 40, 700 - 12 * 14));
    const right = Array.from({ length: 12 }, (_, i) => item(`right line ${i} text`, 320, 700 - i * 14));
    const page = buildPageText(mc(0, ...left, ...right), 600);
    const next = onePage(['Roe, B. 2020. Next title.']).lines[0];
    expect(findUriCandidates(page, next)[0]).toMatchObject({ confidence: 'guidance', reason: 'last-line-of-column' });
  });

  it('a DOI cut before its suffix goes to guidance, never to an auto link', () => {
    const c = findUriCandidates(onePage(['Doe, A. Title. https://doi.org/10.1234', 'Roe, B. Next.']));
    expect(c[0]).toMatchObject({ confidence: 'guidance', reason: 'doi-incomplete' });
  });

  it('text in Artifact content is not matched', () => {
    const page = buildPageText([...artifact(item('https://example.com/running-head', 50, 760)), ...mc(0, item('Body text only here', 50, 700))], 600);
    expect(findUriCandidates(page)).toHaveLength(0);
  });

  it('on a two-column page a line is split at the gutter, so the left address does not swallow the right column', () => {
    const items: PdfjsContentItem[] = [];
    for (let i = 0; i < 12; i++) {
      items.push(item(i === 0 ? 'See https://example.com/left' : `Left column line ${i}`, 40, 700 - i * 14));
      items.push(item(`right column words ${i}`, 330, 700 - i * 14));
    }
    const c = findUriCandidates(buildPageText(mc(0, ...items), 600));
    expect(c).toHaveLength(1);
    expect(c[0].url).toBe('https://example.com/left');
  });
});

describe('DOI helpers', () => {
  it('checkDoiJoin accepts a whole DOI name and rejects a registrant-only one', () => {
    // The joined address and the continuation pieces that were joined on.
    expect(checkDoiJoin('https://doi.org/10.1234/abc.1', ['abc.1'])).toBeNull();
    expect(checkDoiJoin('https://doi.org/10.12345', ['5'])).not.toBeNull();
  });

  it('extendBalancedParens keeps a DOI suffix with balanced parentheses', () => {
    const t = 'x https://doi.org/10.1000/abc(12)def y';
    const start = t.indexOf('https');
    const cut = t.indexOf(')'); // the matcher stops at ")"
    expect(t.slice(start, extendBalancedParens(t, start, cut))).toBe('https://doi.org/10.1000/abc(12)def');
  });
});

describe('planLinkPlacement', () => {
  const urlLine = 'See https://example.com/page now';
  const x0 = 50 + urlLine.indexOf('https') * CHAR_W;
  const x1 = x0 + 'https://example.com/page'.length * CHAR_W;
  const rect: [number, number, number, number] = [x0, 698, x1, 709];

  it('splices the text under the annotation when it is part of a larger span', () => {
    const plan = planLinkPlacement(onePage([urlLine]), rect);
    expect(plan).toEqual({ mode: 'splice', fragments: [{ text: 'https://example.com/page', mcid: 0, ordinal: 0, occurrences: 1 }] });
  });

  it('moves whole MCIDs when the annotation covers them exactly', () => {
    const page = buildPageText([...mc(0, item('See ', 50, 700)), ...mc(1, item('https://example.com/page', 70, 700)), ...mc(2, item(' now', 190, 700))], 600);
    const plan = planLinkPlacement(page, [70, 698, 190, 709]);
    expect(plan).toEqual({ mode: 'whole-mcid', mcids: [1], chars: [24] });
  });

  it('declines when the text under the annotation is an Artifact', () => {
    const page = buildPageText([...artifact(item('https://example.com/page', 50, 700))], 600);
    expect(planLinkPlacement(page, [50, 698, 170, 709])).toEqual({ mode: 'decline', reason: 'text-in-artifact' });
  });

  it('declines when there is no text under the annotation', () => {
    expect(planLinkPlacement(onePage([urlLine]), [400, 100, 450, 110]).mode).toBe('decline');
  });
});

describe('second review round', () => {
  it('a narrow gutter (under three font sizes) still splits two columns', () => {
    const items: PdfjsContentItem[] = [];
    for (let i = 0; i < 12; i++) {
      items.push({ str: 'L'.repeat(50), transform: [FS, 0, 0, FS, 40, 700 - i * 14], width: 250 });
      items.push({ str: 'R'.repeat(50), transform: [FS, 0, 0, FS, 310, 700 - i * 14], width: 250 });
    }
    const page = buildPageText(mc(0, ...items), 600);
    expect(page.lines).toHaveLength(24);
    expect(page.lines.every((l) => !/L/.test(l.text) || !/R/.test(l.text))).toBe(true);
    expect(page.lines.filter((l) => l.column === 1)).toHaveLength(12);
  });

  it('a placement fragment keeps a bracket that is paired inside the label', () => {
    expect(stripUnpairedEdgePunctuation('API(v2)')).toBe('API(v2)');
    expect(stripUnpairedEdgePunctuation('(see example.com/x).')).toBe('(see example.com/x)');
    expect(stripUnpairedEdgePunctuation('[Table 2],')).toBe('[Table 2]');
    expect(stripUnpairedEdgePunctuation('example.com/x)')).toBe('example.com/x');
  });
});
