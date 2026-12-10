/**
 * The document-level heading plan (QC Theme C2): one H1 per chapter, with
 * openers from the Contents page, else the source's tagged H1s, else the
 * layout. Synthetic inputs only.
 */
import { describe, it, expect } from 'vitest';
import {
  buildHeadingPlan,
  plannedLevel,
  headingKey,
  CHAPTER_LEVEL,
  CHAPTER_LABEL,
  type PlanInput,
  type TextBlock,
  type TaggedHeading,
} from '../../../../src/services/pdf/heading-plan';

const RIVERS = ['Sources', 'Springs', 'Streams', 'Meanders', 'Floodplains', 'Deltas', 'Estuaries', 'Wetlands', 'Dams', 'Restoration'];

/** A 10-chapter book: Contents on page 3, each chapter a "CHAPTER n" label above its title, then a section and body. */
function tenChapterBook(): { blocks: TextBlock[]; tagged: TaggedHeading[] } {
  const blocks: TextBlock[] = [{ page: 3, text: 'Contents', size: 20 }];
  const tagged: TaggedHeading[] = [];
  RIVERS.forEach((name, i) => {
    const page = 5 + i * 4;
    blocks.push(
      { page, text: `CHAPTER ${i + 1}`, size: 14 },
      { page, text: `${name} of the World`, size: 24 },
      { page, text: `Body text about ${name.toLowerCase()} that runs for a while.`, size: 10 },
      { page: page + 1, text: `Measuring ${name}`, size: 16 },
      { page: page + 1, text: 'More ordinary body text on this page.', size: 10 },
    );
    tagged.push(
      { page, text: `CHAPTER ${i + 1}`, fontSize: 14, level: 1 },
      { page, text: `${name} of the World`, fontSize: 24, level: 1 },
      { page: page + 1, text: `Measuring ${name}`, fontSize: 16, level: 2 },
    );
  });
  return { blocks, tagged };
}

function input(over: Partial<PlanInput>): PlanInput {
  return { bodyFontSize: 10, blocks: [], taggedHeadings: [], contentsRows: [], contentsLastPage: 0, ...over };
}

describe('CHAPTER_LABEL', () => {
  it('matches chapter-number labels only', () => {
    for (const t of ['CHAPTER 3', 'Chapter Twelve', 'Part II', '7', 'Unit 4.']) expect(CHAPTER_LABEL.test(t)).toBe(true);
    for (const t of ['Chapter 3 Rivers', 'Introduction', 'Section Overview', '2026 Floods']) expect(CHAPTER_LABEL.test(t)).toBe(false);
  });
});

describe('buildHeadingPlan: (a) Contents rows', () => {
  it('a 10-chapter book gives 10 openers at the chapter level and its 10 labels as P', () => {
    const { blocks, tagged } = tenChapterBook();
    const rows = RIVERS.flatMap((n, i) => [`Chapter ${i + 1} ${n} of the World`, `Measuring ${n}`]);
    const plan = buildHeadingPlan(input({ blocks, taggedHeadings: tagged, contentsRows: rows, contentsLastPage: 3 }));

    expect(plan.source).toBe('contents');
    expect(plan.openers).toHaveLength(10);
    expect(plan.labels).toHaveLength(10);
    RIVERS.forEach((name, i) => {
      const page = 5 + i * 4;
      expect(plannedLevel(plan, { page, text: `${name} of the World`, fontSize: 24 })).toEqual({ kind: 'opener', level: CHAPTER_LEVEL });
      expect(plannedLevel(plan, { page, text: `CHAPTER ${i + 1}`, fontSize: 14 })).toEqual({ kind: 'label' });
      // Sections listed in the Contents are set smaller: below the chapter, not openers.
      expect(plannedLevel(plan, { page: page + 1, text: `Measuring ${name}`, fontSize: 16 })?.kind).not.toBe('opener');
    });
  });

  // QC T5: rows read from text-layer geometry rank below the outline and the
  // tagged H1s, above the plain layout.
  it('uses Contents rows read from layout only when the outline and tagged H1s give nothing', () => {
    const { blocks, tagged } = tenChapterBook();
    const rows = RIVERS.map((n) => `${n} of the World`);
    const fromLayout = { blocks, contentsRows: rows, contentsLastPage: 3, contentsFromLayout: true };

    expect(buildHeadingPlan(input({ ...fromLayout, taggedHeadings: tagged })).source).toBe('tagged-h1');
    // The publisher's outline also outranks them: its entries point at the same chapter titles.
    const outlineTop = RIVERS.map((n, i) => ({ title: `${n} of the World`, page: 5 + i * 4 }));
    expect(buildHeadingPlan(input({ ...fromLayout, outlineTop })).source).toBe('outline');
    const plan = buildHeadingPlan(input(fromLayout));
    expect(plan.source).toBe('contents-layout');
    // The ten chapters, plus the Contents page's own title (front matter).
    expect(plan.openers).toHaveLength(11);
    expect(plannedLevel(plan, { page: 3, text: 'Contents', fontSize: 20 })).toEqual({ kind: 'opener', level: CHAPTER_LEVEL });
  });

  // QC T5: the Contents rows list the chapters, not the Contents itself, so a
  // plan read from them lost the "Contents" title's H1.
  it('keeps the Contents title as an opener only for Contents read from layout', () => {
    const { blocks } = tenChapterBook();
    const rows = RIVERS.map((n) => `${n} of the World`);
    const tagged = buildHeadingPlan(input({ blocks, contentsRows: rows, contentsLastPage: 3 }));
    expect(tagged.source).toBe('contents');
    expect(tagged.openers.some((o) => o.page === 3)).toBe(false);
  });

  it('wins over the tagged H1s when it can be read', () => {
    const { blocks, tagged } = tenChapterBook();
    const rows = RIVERS.map((n) => `${n} of the World`);
    expect(buildHeadingPlan(input({ blocks, taggedHeadings: tagged, contentsRows: rows, contentsLastPage: 3 })).source).toBe('contents');
  });
});

// QC T1: a "Chapter N" label's own title sometimes never matches its
// Contents row at all -- the printed title and the Contents' own wording
// for it genuinely diverge. Reachable only once the label-numbering
// pattern is already established on several other chapters.
describe('buildHeadingPlan: (a) Contents rows -- label-numbering fallback', () => {
  it('promotes a chapter opener whose Contents row wording diverges completely from its printed title, once the label-numbering pattern is established', () => {
    const { blocks, tagged } = tenChapterBook();
    const rows = RIVERS.flatMap((n, i) => [
      i === 2 ? 'A Completely Different Heading For This Chapter' : `Chapter ${i + 1} ${n} of the World`,
      `Measuring ${n}`,
    ]);
    const plan = buildHeadingPlan(input({ blocks, taggedHeadings: tagged, contentsRows: rows, contentsLastPage: 3 }));

    expect(plan.source).toBe('contents');
    expect(plan.openers).toHaveLength(10);
    expect(plan.labels).toHaveLength(10);
    const page = 5 + 2 * 4; // the third chapter's page
    expect(plannedLevel(plan, { page, text: `${RIVERS[2]} of the World`, fontSize: 24 })).toEqual({ kind: 'opener', level: CHAPTER_LEVEL });
    expect(plannedLevel(plan, { page, text: 'CHAPTER 3', fontSize: 14 })).toEqual({ kind: 'label' });
  });

  it('does not promote a divergent chapter opener when fewer than 3 chapters already show the label-numbering pattern', () => {
    const { blocks, tagged } = tenChapterBook();
    // Only chapters 1 and 10 keep their real Contents wording; every other
    // chapter's row is unrelated to its own printed title, so only 2
    // established matches carry the "CHAPTER N" label pattern -- below
    // the fallback's own guard.
    const rows = RIVERS.flatMap((n, i) => [
      i === 0 || i === 9 ? `Chapter ${i + 1} ${n} of the World` : `Some Unrelated Row ${i}`,
      `Measuring ${n}`,
    ]);
    const plan = buildHeadingPlan(input({ blocks, taggedHeadings: tagged, contentsRows: rows, contentsLastPage: 3 }));

    expect(plan.source).toBe('contents');
    expect(plan.openers).toHaveLength(2);
    const page = 5 + 2 * 4; // the third chapter's page: never promoted
    expect(plannedLevel(plan, { page, text: `${RIVERS[2]} of the World`, fontSize: 24 })?.kind).not.toBe('opener');
  });
});

// QC T1: a back/front-matter section head (e.g. "Conclusion") is routinely
// a size or two smaller than the numbered chapters, so it fails the
// single global OPENER_SIZE_FRACTION cutoff even when its Contents row
// matches cleanly. A second, smaller cluster outside the numbered-chapter
// range is accepted on corroborating evidence instead.
describe('buildHeadingPlan: (a) Contents rows -- front/back-matter second cluster', () => {
  it('accepts a single known front/back-matter word even alone in its own size cluster', () => {
    const { blocks, tagged } = tenChapterBook();
    const rows = RIVERS.flatMap((n, i) => [`Chapter ${i + 1} ${n} of the World`, `Measuring ${n}`]);
    const plan = buildHeadingPlan(input({
      blocks: [...blocks, { page: 44, text: 'Conclusion', size: 17 }],
      taggedHeadings: tagged,
      contentsRows: [...rows, 'Conclusion'],
      contentsLastPage: 3,
    }));

    expect(plan.openers).toHaveLength(11);
    expect(plannedLevel(plan, { page: 44, text: 'Conclusion', fontSize: 17 })?.kind).toBe('opener');
  });

  it('accepts two unlabeled back-matter rows agreeing on the same (smaller) size, even when neither is a recognized word', () => {
    const { blocks, tagged } = tenChapterBook();
    const rows = RIVERS.flatMap((n, i) => [`Chapter ${i + 1} ${n} of the World`, `Measuring ${n}`]);
    // Size 18 is distinct from both the chapter titles (24) and the
    // book's own ordinary "Measuring X" subsection level (16) -- a genuine
    // second cluster, not a collision with an existing within-chapter
    // level (see the next test for that case).
    const plan = buildHeadingPlan(input({
      blocks: [...blocks, { page: 44, text: "Author's Note", size: 18 }, { page: 45, text: 'Permissions', size: 18 }],
      taggedHeadings: tagged,
      contentsRows: [...rows, "Author's Note", 'Permissions'],
      contentsLastPage: 3,
    }));

    expect(plan.openers).toHaveLength(12);
    expect(plannedLevel(plan, { page: 44, text: "Author's Note", fontSize: 18 })?.kind).toBe('opener');
    expect(plannedLevel(plan, { page: 45, text: 'Permissions', fontSize: 18 })?.kind).toBe('opener');
  });

  it('does not let a back-matter cluster drag along the LAST chapter\'s own trailing subsection, when they coincidentally share a size already established inside the numbered-chapter range', () => {
    const { blocks, tagged } = tenChapterBook();
    const rows = RIVERS.flatMap((n, i) => [`Chapter ${i + 1} ${n} of the World`, `Measuring ${n}`]);
    // "Author's Note" and "Permissions" share the book's own ordinary
    // "Measuring X" subsection size (16) -- which includes the LAST
    // chapter's own "Measuring Restoration" entry, sitting just past
    // lastChapterIdx with nothing to bound it the way every other
    // chapter's trailing entries already are. Neither back-matter word is
    // itself recognized, so the whole cluster (including the innocent
    // "Measuring Restoration") would wrongly ride along without the
    // collision guard.
    const plan = buildHeadingPlan(input({
      blocks: [...blocks, { page: 44, text: "Author's Note", size: 16 }, { page: 45, text: 'Permissions', size: 16 }],
      taggedHeadings: tagged,
      contentsRows: [...rows, "Author's Note", 'Permissions'],
      contentsLastPage: 3,
    }));

    expect(plan.openers).toHaveLength(10);
    expect(plannedLevel(plan, { page: 44, text: "Author's Note", fontSize: 16 })?.kind).not.toBe('opener');
    expect(plannedLevel(plan, { page: 45, text: 'Permissions', fontSize: 16 })?.kind).not.toBe('opener');
    expect(plannedLevel(plan, { page: 42, text: 'Measuring Restoration', fontSize: 16 })?.kind).not.toBe('opener');
  });

  it('does not let an already-matched LATER back-matter heading hide an earlier, smaller one from the fringe scan', () => {
    const { blocks, tagged } = tenChapterBook();
    const rows = RIVERS.flatMap((n, i) => [`Chapter ${i + 1} ${n} of the World`, `Measuring ${n}`]);
    // "Index" clears the ordinary 90%-of-max cutoff on its own (22 >=
    // 24*0.9) and is already `chosen` before the fringe scan ever runs.
    // Using ITS (later) block index as lastChapterIdx would wrongly pull
    // "Conclusion" -- sitting between the last chapter and "Index" --
    // back "inside" the numbered-chapter range and out of the fringe
    // scan entirely, even though it's a recognized word (QC T1: this is
    // exactly why a real "Conclusion" row was silently dropped).
    const plan = buildHeadingPlan(input({
      blocks: [...blocks, { page: 44, text: 'Conclusion', size: 17 }, { page: 50, text: 'Index', size: 22 }],
      taggedHeadings: tagged,
      contentsRows: [...rows, 'Conclusion', 'Index'],
      contentsLastPage: 3,
    }));

    expect(plan.openers).toHaveLength(12);
    expect(plannedLevel(plan, { page: 44, text: 'Conclusion', fontSize: 17 })?.kind).toBe('opener');
    expect(plannedLevel(plan, { page: 50, text: 'Index', fontSize: 22 })?.kind).toBe('opener');
  });

  it('does not promote a lone back-matter row that is neither a recognized word nor corroborated by a same-size sibling', () => {
    const { blocks, tagged } = tenChapterBook();
    const rows = RIVERS.flatMap((n, i) => [`Chapter ${i + 1} ${n} of the World`, `Measuring ${n}`]);
    const plan = buildHeadingPlan(input({
      blocks: [...blocks, { page: 44, text: 'Errata', size: 13.5 }],
      taggedHeadings: tagged,
      contentsRows: [...rows, 'Errata'],
      contentsLastPage: 3,
    }));

    expect(plan.openers).toHaveLength(10);
    expect(plannedLevel(plan, { page: 44, text: 'Errata', fontSize: 13.5 })?.kind).not.toBe('opener');
  });
});

describe('buildHeadingPlan: (b) the publisher\'s outline', () => {
  /** Four chapters, each a "CHAPTER n" label over its title, body below; also tagged with every title as H1. */
  const titles = ['Rivers and Streams', 'Lakes and Ponds', 'Coasts and Deltas', 'Glaciers and Ice'];
  const blocks: TextBlock[] = [];
  const taggedHeadings: TaggedHeading[] = [];
  titles.forEach((t, i) => {
    const page = 3 + i * 4;
    blocks.push({ page, text: `CHAPTER ${i + 1}`, size: 16 }, { page, text: t, size: 24 }, { page, text: 'Body text.', size: 10 });
    blocks.push({ page: page + 1, text: `Measuring ${t}`, size: 16 }, { page: page + 1, text: 'Body text.', size: 10 });
    taggedHeadings.push({ page, text: t, fontSize: 24, level: 1 }, { page: page + 1, text: `Measuring ${t}`, fontSize: 16, level: 1 });
  });

  it('uses the top-level bookmarks, matched to the heading text on their page, ahead of the tagged H1s', () => {
    const outlineTop = [{ title: 'Cover', page: 1 }, ...titles.map((t, i) => ({ title: `Chapter ${i + 1}: ${t}`, page: 3 + i * 4 }))];
    const plan = buildHeadingPlan(input({ blocks, taggedHeadings, outlineTop }));

    expect(plan.source).toBe('outline');
    expect(plan.openers.map((o) => o.page)).toEqual([3, 7, 11, 15]);
    expect(plan.labels).toHaveLength(4);
    // The tagged H1s that are not chapters stay below the chapter level.
    expect(plannedLevel(plan, { page: 4, text: 'Measuring Rivers and Streams', fontSize: 16 })).toEqual({ kind: 'source', level: 2 });
    expect(plannedLevel(plan, { page: 7, text: 'Lakes and Ponds', fontSize: 24 })?.kind).toBe('opener');
  });

  it('follows a bookmark titled with the label alone, or pointing at the page before, to the title', () => {
    const outlineTop = titles.map((_, i) => ({ title: `Chapter ${i + 1}`, page: 3 + i * 4 - (i % 2) }));
    const plan = buildHeadingPlan(input({ blocks, taggedHeadings, outlineTop }));

    expect(plan.source).toBe('outline');
    expect(plan.openers.map((o) => o.page)).toEqual([3, 7, 11, 15]);
    expect(plan.labels.map((l) => l.page)).toEqual([3, 7, 11, 15]);
  });

  it("moves the source's own levels down one when the bookmarked openers sit above its H1s (parts over chapters)", () => {
    const partBlocks: TextBlock[] = [];
    const tagged: TaggedHeading[] = [];
    ['Water', 'Ice', 'Air'].forEach((part, i) => {
      const page = 2 + i * 10;
      partBlocks.push({ page, text: `Part ${i + 1} ${part}`, size: 30 }, { page, text: 'Body text.', size: 10 });
      tagged.push({ page: page + 1, text: `${part} chapter one`, fontSize: 24, level: 1 }, { page: page + 2, text: `${part} section`, fontSize: 16, level: 2 });
    });
    const plan = buildHeadingPlan(input({
      blocks: partBlocks,
      taggedHeadings: tagged,
      outlineTop: ['Water', 'Ice', 'Air'].map((p, i) => ({ title: `Part ${i + 1} ${p}`, page: 2 + i * 10 })),
    }));

    expect(plan.source).toBe('outline');
    expect(plannedLevel(plan, { page: 2, text: 'Part 1 Water', fontSize: 30 })?.kind).toBe('opener');
    expect(plannedLevel(plan, { page: 3, text: 'Water chapter one', fontSize: 24 })).toEqual({ kind: 'source', level: 2 });
    expect(plannedLevel(plan, { page: 4, text: 'Water section', fontSize: 16 })).toEqual({ kind: 'source', level: 3 });
  });

  it('records whether the source has an outline of its own (QC C3 keeps a publisher outline)', () => {
    expect(buildHeadingPlan(input({ blocks, taggedHeadings })).sourceHasOutline).toBe(false);
    expect(buildHeadingPlan(input({ blocks, taggedHeadings, outlineTop: [{ title: 'Cover', page: 1 }] })).sourceHasOutline).toBe(true);
    expect(buildHeadingPlan(input({ blocks, taggedHeadings, sourceHasOutline: true })).sourceHasOutline).toBe(true);
  });

  it('falls back to the tagged H1s when too few bookmarks match heading text', () => {
    const outlineTop = [{ title: 'Cover', page: 1 }, { title: 'Rivers and Streams', page: 3 }, { title: 'Index', page: 19 }];
    expect(buildHeadingPlan(input({ blocks, taggedHeadings, outlineTop })).source).toBe('tagged-h1');
  });
});

describe('buildHeadingPlan: (c) the source\'s tagged H1s', () => {
  it('uses tagged H1s as openers when there are no Contents rows, and a label hands the opener role to the title after it', () => {
    const { blocks, tagged } = tenChapterBook();
    const plan = buildHeadingPlan(input({ blocks, taggedHeadings: tagged }));

    expect(plan.source).toBe('tagged-h1');
    expect(plan.openers).toHaveLength(10);
    expect(plan.labels).toHaveLength(10);
    expect(plannedLevel(plan, { page: 5, text: 'Sources of the World', fontSize: 24 })).toEqual({ kind: 'opener', level: 1 });
    expect(plannedLevel(plan, { page: 5, text: 'CHAPTER 1', fontSize: 14 })).toEqual({ kind: 'label' });
    expect(plannedLevel(plan, { page: 6, text: 'Measuring Sources', fontSize: 16 })).toEqual({ kind: 'source', level: 2 });
  });

  it('keeps a non-opener source H1 below the chapter level', () => {
    const tagged: TaggedHeading[] = [
      { page: 2, text: 'Rivers', fontSize: 30, level: 1 },
      { page: 4, text: 'Lakes', fontSize: 30, level: 1 },
      { page: 4, text: 'Note on Units', fontSize: 30, level: 1 },
    ];
    // "Note on Units" shares a page with an opener but is not a label: both H1s become openers.
    const plan = buildHeadingPlan(input({ taggedHeadings: tagged }));
    expect(plan.openers).toHaveLength(3);
    const withLabel = buildHeadingPlan(input({ taggedHeadings: [{ page: 2, text: 'Part 1', fontSize: 30, level: 1 }, ...tagged] }));
    expect(withLabel.labels).toEqual([{ page: 2, key: headingKey('Part 1') }]);
  });
});

describe('buildHeadingPlan: (d) the layout', () => {
  it('uses the largest text at the top of a page, repeated on several pages, for an untagged source', () => {
    const blocks: TextBlock[] = [{ page: 1, text: 'A Field Guide to Rivers', size: 40 }];
    RIVERS.slice(0, 4).forEach((name, i) => {
      const page = 3 + i * 5;
      blocks.push(
        { page, text: '12', size: 8 }, // folio above the title
        { page, text: name, size: 26 },
        { page, text: 'Body text for this chapter, set at the body size.', size: 10 },
        { page: page + 1, text: `${name}: an overview`, size: 15 },
        { page: page + 1, text: 'Body text.', size: 10 },
        { page: page + 2, text: `${name}: in detail`, size: 15 },
      );
    });
    const plan = buildHeadingPlan(input({ blocks }));

    expect(plan.source).toBe('layout');
    expect(plan.openers.map((o) => o.page)).toEqual([3, 8, 13, 18]);
    // The one-off title page is not a chapter.
    expect(plannedLevel(plan, { page: 1, text: 'A Field Guide to Rivers', fontSize: 40 })).toEqual({ kind: 'size', level: 2 });
    expect(plannedLevel(plan, { page: 3, text: 'Sources', fontSize: 26 })).toEqual({ kind: 'opener', level: 1 });
    expect(plannedLevel(plan, { page: 4, text: 'Sources: an overview', fontSize: 15 })).toEqual({ kind: 'size', level: 2 });
  });

  it('has no openers when nothing repeats at the top of pages', () => {
    const plan = buildHeadingPlan(input({ blocks: [{ page: 1, text: 'Rivers', size: 30 }, { page: 2, text: 'body', size: 10 }] }));
    expect(plan.source).toBe('none');
    expect(plan.openers).toHaveLength(0);
  });
});

describe('the same plan every time', () => {
  it('two builds from the same input are identical, and a stored (JSON round-tripped) plan answers the same', () => {
    const { blocks, tagged } = tenChapterBook();
    const a = buildHeadingPlan(input({ blocks, taggedHeadings: tagged }));
    const b = buildHeadingPlan(input({ blocks: [...blocks], taggedHeadings: [...tagged] }));
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));

    const stored = JSON.parse(JSON.stringify(a));
    for (const h of tagged) {
      const q = { page: h.page, text: h.text, fontSize: h.fontSize };
      expect(plannedLevel(stored, q)).toEqual(plannedLevel(a, q));
    }
  });

  it('a heading\'s planned level does not depend on other headings (no current-tree input)', () => {
    const { blocks, tagged } = tenChapterBook();
    const plan = buildHeadingPlan(input({ blocks, taggedHeadings: tagged }));
    // A promoted heading the source never had, at the section size: the level comes from the size table alone.
    const q = { page: 30, text: 'A new section', fontSize: 16 };
    const before = plannedLevel(plan, q);
    expect(before).toEqual({ kind: 'size', level: 2 });
    expect(plannedLevel(plan, q)).toEqual(before);
  });

  it('matches a heading whose text the tagger read with an overprinted line twice, or with the chapter number fused on', () => {
    const blocks: TextBlock[] = [];
    ['Rivers and Streams', 'Lakes and Ponds', 'Coasts and Deltas'].forEach((t, i) => blocks.push({ page: 2 + i * 3, text: t, size: 30 }, { page: 2 + i * 3, text: 'body', size: 10 }));
    const plan = buildHeadingPlan(input({ blocks }));
    expect(plan.source).toBe('layout');

    expect(plannedLevel(plan, { page: 2, text: 'Rivers and Rivers and Streams', fontSize: 30 })?.kind).toBe('opener');
    expect(plannedLevel(plan, { page: 5, text: '2Lakes and Ponds', fontSize: 30 })?.kind).toBe('opener');
    expect(plannedLevel(plan, { page: 8, text: 'Chapter 3Coasts and Deltas', fontSize: 30 })?.kind).toBe('opener');
    // Not on another page, and not a different title on the same page.
    expect(plannedLevel(plan, { page: 3, text: 'Rivers and Streams', fontSize: 30 })?.kind).not.toBe('opener');
    expect(plannedLevel(plan, { page: 2, text: 'Rainfall Records', fontSize: 30 })?.kind).not.toBe('opener');
  });

  it('matches text whose spacing differs between the text layer and the structure tree', () => {
    expect(headingKey('Upper  Tributaries')).toBe(headingKey('UpperTributaries'));
  });
});
