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
  looksLikeChapterTier,
  checkDepthOverflow,
  checkHeadingVolume,
  evaluateHeadingPlanPlausibility,
  CHAPTER_LEVEL,
  CHAPTER_LABEL,
  isChapterLabel,
  type PlanInput,
  type TextBlock,
  type TaggedHeading,
  type OutlineTreeEntry,
  type HeadingPlan,
  type SourceHeadingEntry,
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

describe('isChapterLabel', () => {
  it('matches everything CHAPTER_LABEL matches, normally set', () => {
    for (const t of ['CHAPTER 3', 'Chapter Twelve', 'Part II', '7', 'Unit 4.']) expect(isChapterLabel(t)).toBe(true);
  });

  it('matches the same label typeset with a space after every letter', () => {
    for (const t of ['C H A P T E R 3 1', 'P A R T I I', 'U N I T 4 .']) expect(isChapterLabel(t)).toBe(true);
  });

  it('does not match ordinary text letter-spaced the same way, when it is not actually a label', () => {
    expect(isChapterLabel('A B C D E')).toBe(false);
  });

  it('does not treat ordinary multi-word text containing a short word as letter-spaced', () => {
    for (const t of ['Chapter 3 Rivers', 'Introduction', 'Section Overview', '2026 Floods', 'A Tale of Two Cities']) {
      expect(isChapterLabel(t)).toBe(false);
    }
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

  it('follows a bookmark titled with the label alone to the title even when the label is letter-spaced in print ("C H A P T E R 3 1")', () => {
    const spacedBlocks: TextBlock[] = [];
    const spacedTagged: TaggedHeading[] = [];
    titles.forEach((t, i) => {
      const page = 3 + i * 4;
      const spacedLabel = `CHAPTER${i + 1}`.split('').join(' ');
      spacedBlocks.push({ page, text: spacedLabel, size: 16 }, { page, text: t, size: 24 }, { page, text: 'Body text.', size: 10 });
      spacedTagged.push({ page, text: t, fontSize: 24, level: 1 });
    });
    const outlineTop = titles.map((_, i) => ({ title: `Chapter ${i + 1}`, page: 3 + i * 4 }));
    const plan = buildHeadingPlan(input({ blocks: spacedBlocks, taggedHeadings: spacedTagged, outlineTop }));

    expect(plan.source).toBe('outline');
    // The real titles become the openers, not the letter-spaced labels sitting above them.
    expect(plan.openers.map((o) => o.page)).toEqual([3, 7, 11, 15]);
    expect(plan.openers.map((o) => o.key)).toEqual(titles.map((t) => headingKey(t)));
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

describe('looksLikeChapterTier', () => {
  /** 20 entries, spread through a 200-page book, each starting its own page: a real chapter tier. */
  function wellFormedChapters(): Array<{ page: number; key: string }> {
    return Array.from({ length: 20 }, (_, i) => ({ page: 10 + i * 9, key: headingKey(`Chapter ${i + 1}: Topic ${i + 1}`) }));
  }

  it('passes a well-formed chapter tier: enough entries, each its own page, spread through the body', () => {
    const result = looksLikeChapterTier(wellFormedChapters(), 200);
    expect(result.passes).toBe(true);
    expect(result.reasons).toEqual([]);
    expect(result.metrics.entryCount).toBe(20);
    expect(result.metrics.labelPatternFraction).toBe(1); // every "Chapter N" key strips a leading label.
  });

  it('passes even with no shared label pattern at all -- that signal is advisory, not a hard gate', () => {
    const entries = Array.from({ length: 20 }, (_, i) => ({ page: 10 + i * 9, key: headingKey(`Topic ${i + 1} Untitled`) }));
    const result = looksLikeChapterTier(entries, 200);
    expect(result.passes).toBe(true);
    expect(result.metrics.labelPatternFraction).toBe(0);
  });

  it('fails with too few entries for a chapter tier', () => {
    const result = looksLikeChapterTier([{ page: 10, key: 'a' }, { page: 50, key: 'b' }], 200);
    expect(result.passes).toBe(false);
    expect(result.reasons[0]).toMatch(/only 2 entries/);
  });

  it('fails when most entries cluster in the first or last 10% of pages (front/back matter, not real chapters)', () => {
    // A front-matter-heavy depth-1 shape: a handful of front-matter bookmarks, all in the first few pages.
    const entries = [1, 2, 3, 4].map((page) => ({ page, key: headingKey(`Front Matter ${page}`) }));
    const result = looksLikeChapterTier(entries, 200);
    expect(result.passes).toBe(false);
    expect(result.reasons.some((r) => r.includes('cluster'))).toBe(true);
    expect(result.metrics.edgeClusterFraction).toBe(1);
  });

  it('fails when most entries do not start their own page (several per page: a dense list, not chapter openers)', () => {
    const entries = Array.from({ length: 10 }, (_, i) => ({ page: 50 + Math.floor(i / 2), key: headingKey(`Entry ${i}`) }));
    const result = looksLikeChapterTier(entries, 200);
    expect(result.passes).toBe(false);
    expect(result.reasons.some((r) => r.includes('start their own page'))).toBe(true);
  });

  it('fails when entries average far fewer pages apart than any real chapter (a too-fine sub-section level)', () => {
    // 100 entries over 200 pages averages 2 pages/entry -- right at the floor; one more entry fails it.
    const entries = Array.from({ length: 101 }, (_, i) => ({ page: i + 1, key: headingKey(`Entry ${i}`) }));
    const result = looksLikeChapterTier(entries, 200);
    expect(result.passes).toBe(false);
    expect(result.reasons.some((r) => r.includes('pages/entry'))).toBe(true);
  });

  it('fails when entries average far more pages apart than any real chapter (a "Parts" level spanning several chapters each)', () => {
    const entries = [300, 500, 700].map((page, i) => ({ page, key: headingKey(`Part ${i}`) }));
    const result = looksLikeChapterTier(entries, 1000);
    expect(result.passes).toBe(false);
    expect(result.reasons.some((r) => r.includes('pages/entry'))).toBe(true);
  });

  it('fails without a page count to test against', () => {
    const result = looksLikeChapterTier(wellFormedChapters(), 0);
    expect(result.passes).toBe(false);
    expect(result.reasons).toEqual(['no page count to test against']);
  });
});

describe("buildHeadingPlan: (b) the publisher's outline -- chapter-tier depth selection", () => {
  const PAGE_COUNT = 200;
  /** Front matter at depth 0: two bookmarks print their own heading text (promotable), two are bookmark-only. */
  const frontMatterTitles = ['Front Matter Title', 'Title Page', 'Copyright Page', 'Preface'];
  const frontMatterPages = [1, 2, 3, 4];
  /** Real chapters at depth 1: enough entries, spread through the body, each starting its own page. */
  const chapterCount = 20;
  const chapterTitle = (i: number) => `Chapter ${i + 1}: Topic ${i + 1}`;
  const chapterPage = (i: number) => 10 + i * 9;

  function buildOutlineTree(): OutlineTreeEntry[] {
    const depth0 = frontMatterTitles.map((title, i) => ({ page: frontMatterPages[i], depth: 0, key: headingKey(title), y: null }));
    const depth1 = Array.from({ length: chapterCount }, (_, i) => ({ page: chapterPage(i), depth: 1, key: headingKey(chapterTitle(i)), y: null }));
    return [...depth0, ...depth1];
  }

  /** Heading-sized body text for the two front-matter entries that print their own heading, and every chapter -- nothing for the two bookmark-only entries. */
  function buildBlocks(): TextBlock[] {
    const blocks: TextBlock[] = [
      { page: 1, text: 'Front Matter Title', size: 20 },
      { page: 4, text: 'Preface', size: 20 },
    ];
    for (let i = 0; i < chapterCount; i++) blocks.push({ page: chapterPage(i), text: chapterTitle(i), size: 20 });
    return blocks;
  }

  it("keeps today's behaviour exactly when depth 0 already looks like a chapter tier", () => {
    // A depth-0 tier that itself passes looksLikeChapterTier (same shape as the existing "4 chapters" outline fixture above, now with a tree + pageCount attached).
    const titles = ['Rivers and Streams', 'Lakes and Ponds', 'Coasts and Deltas', 'Glaciers and Ice', 'Wetlands and Marshes', 'Deserts and Dunes'];
    const blocks: TextBlock[] = [];
    titles.forEach((t, i) => blocks.push({ page: 3 + i * 10, text: t, size: 24 }));
    const outlineTop = titles.map((t, i) => ({ title: t, page: 3 + i * 10 }));
    const outlineEntries: OutlineTreeEntry[] = titles.map((t, i) => ({ page: 3 + i * 10, depth: 0, key: headingKey(t), y: null }));

    const withTree = buildHeadingPlan(input({ blocks, outlineTop, outlineEntries, pageCount: 200 }));
    const withoutTree = buildHeadingPlan(input({ blocks, outlineTop }));

    expect(withTree.source).toBe('outline');
    expect(withTree.chapterTierDepth).toBe(0);
    // Identical to what openersFromOutline alone would give (no outlineEntries/pageCount at all).
    expect(withTree.openers).toEqual(withoutTree.openers);
    expect(withTree.labels).toEqual(withoutTree.labels);
  });

  it('falls through exactly as today (no outlineEntries set at all) for old stored plans and callers that never populate the tree', () => {
    const titles = ['Rivers and Streams', 'Lakes and Ponds', 'Coasts and Deltas', 'Glaciers and Ice'];
    const blocks: TextBlock[] = titles.map((t, i) => ({ page: 3 + i * 4, text: t, size: 24 }));
    const outlineTop = titles.map((t, i) => ({ title: t, page: 3 + i * 4 }));
    const plan = buildHeadingPlan(input({ blocks, outlineTop }));
    expect(plan.source).toBe('outline');
    expect(plan.chapterTierDepth).toBe(0);
  });

  it('uses a deeper outline level as the chapter tier when depth 0 is front-matter-heavy, promoting only the front-matter entries that print their own heading text', () => {
    const outlineTop = frontMatterTitles.map((title, i) => ({ title, page: frontMatterPages[i] }));
    const outlineEntries = buildOutlineTree();
    const blocks = buildBlocks();
    const plan = buildHeadingPlan(input({ blocks, outlineTop, outlineEntries, pageCount: PAGE_COUNT }));

    expect(plan.source).toBe('outline');
    expect(plan.chapterTierDepth).toBe(1);
    // 20 real chapters, plus the 2 front-matter entries that visibly print their own heading.
    expect(plan.openers).toHaveLength(chapterCount + 2);
    expect(plan.openers.some((o) => o.page === 1)).toBe(true); // Front Matter Title: visible.
    expect(plan.openers.some((o) => o.page === 4)).toBe(true); // Preface: visible.
    // Title Page / Copyright Page: bookmark-only, never became headings.
    expect(plan.openers.some((o) => o.page === 2)).toBe(false);
    expect(plan.openers.some((o) => o.page === 3)).toBe(false);

    for (let i = 0; i < chapterCount; i++) {
      expect(plannedLevel(plan, { page: chapterPage(i), text: chapterTitle(i), fontSize: 20 })).toEqual({ kind: 'opener', level: CHAPTER_LEVEL });
    }
    expect(plannedLevel(plan, { page: 1, text: 'Front Matter Title', fontSize: 20 })).toEqual({ kind: 'opener', level: CHAPTER_LEVEL });
  });

  it('claims a body block for at most one opener, even when a depth-0 bookmark and the chosen deeper-tier bookmark both resolve to it', () => {
    const outlineTop = frontMatterTitles.map((title, i) => ({ title, page: frontMatterPages[i] }));
    const outlineEntries: OutlineTreeEntry[] = [
      ...buildOutlineTree(),
      // A stray top-level bookmark the publisher also pointed straight at
      // chapter 1's own page and title -- the same body block chapter 1's
      // own depth-1 bookmark already resolves to.
      { page: chapterPage(0), depth: 0, key: headingKey(chapterTitle(0)), y: null },
    ];
    const blocks = buildBlocks();
    const plan = buildHeadingPlan(input({ blocks, outlineTop, outlineEntries, pageCount: PAGE_COUNT }));

    expect(plan.source).toBe('outline');
    expect(plan.chapterTierDepth).toBe(1);
    // 20 real chapters plus the 2 visible front-matter entries -- the stray
    // depth-0 duplicate of chapter 1 must not add a second opener for the
    // same page.
    expect(plan.openers).toHaveLength(chapterCount + 2);
    expect(plan.openers.filter((o) => o.page === chapterPage(0))).toHaveLength(1);
  });

  it("falls back to today's unguarded depth-0 result when neither depth 0 nor any deeper depth passes the chapter-tier test, rather than discarding the outline source entirely", () => {
    // Depth 0: 3 bookmarks, all in the first 10% of a 200-page book --
    // looksLikeChapterTier fails it (edge-clustered, and too close together
    // to be real chapters). Each still has its own heading-sized body text,
    // so plain openersFromOutline (no guard at all, today's behaviour) can
    // match all 3 of them. Only 2 depth-1 entries: below
    // MIN_CHAPTER_TIER_ENTRIES, so depth 1 fails too -- there is no tier
    // anywhere in the tree the guard is willing to use instead.
    const depth0Titles = ['Alpha', 'Beta', 'Gamma'];
    const depth0Pages = [1, 2, 3];
    const outlineTop = depth0Titles.map((title, i) => ({ title, page: depth0Pages[i] }));
    const outlineEntries: OutlineTreeEntry[] = [
      ...depth0Titles.map((title, i) => ({ page: depth0Pages[i], depth: 0, key: headingKey(title), y: null })),
      { page: 50, depth: 1, key: headingKey('Only Chapter A'), y: null },
      { page: 100, depth: 1, key: headingKey('Only Chapter B'), y: null },
    ];
    const blocks: TextBlock[] = depth0Titles.map((title, i) => ({ page: depth0Pages[i], text: title, size: 20 }));
    const plan = buildHeadingPlan(input({ blocks, outlineTop, outlineEntries, pageCount: PAGE_COUNT }));
    const unguarded = buildHeadingPlan(input({ blocks, outlineTop }));

    expect(plan.source).toBe('outline');
    expect(plan.chapterTierDepth).toBe(0);
    // Byte-identical to what openersFromOutline alone (no tree, no guard at all) would give.
    expect(plan.openers).toEqual(unguarded.openers);
    expect(plan.openers).toHaveLength(3);
  });

  it('still lets the plausibility checks fire on a bad result reached by that fallback -- the guard not stepping in here is not the same as nothing catching it', () => {
    const depth0Titles = ['Alpha', 'Beta', 'Gamma'];
    const depth0Pages = [1, 2, 3];
    const outlineTop = depth0Titles.map((title, i) => ({ title, page: depth0Pages[i] }));
    const outlineEntries: OutlineTreeEntry[] = [
      ...depth0Titles.map((title, i) => ({ page: depth0Pages[i], depth: 0, key: headingKey(title), y: null })),
      { page: 50, depth: 1, key: headingKey('Only Chapter A'), y: null },
      { page: 100, depth: 1, key: headingKey('Only Chapter B'), y: null },
    ];
    const blocks: TextBlock[] = depth0Titles.map((title, i) => ({ page: depth0Pages[i], text: title, size: 20 }));
    const plan = buildHeadingPlan(input({ blocks, outlineTop, outlineEntries, pageCount: PAGE_COUNT }));
    expect(plan.source).toBe('outline'); // sanity: this is the same fallback path as above

    // A document that actually tagged 300 headings across these 3 openers
    // -- the fallback result itself doesn't carry that, but the plausibility
    // check applied against it at audit/reapply time still catches it. Pages
    // kept clear of every outline entry above so only headingVolume fires.
    const headings: SourceHeadingEntry[] = Array.from({ length: 300 }, (_, i) => ({
      page: 1000 + i,
      key: `heading${i}`,
      level: 2,
    }));
    const result = evaluateHeadingPlanPlausibility(plan, headings, plan.openers.length);
    expect(result.headingVolume.fires).toBe(true);
    expect(result.anyFired).toBe(true);
  });
});

describe('heading-plan plausibility checks', () => {
  function fakePlan(over: Partial<HeadingPlan> = {}): HeadingPlan {
    return {
      version: 1,
      source: 'outline',
      chapterLevel: CHAPTER_LEVEL,
      bodyFontSize: 10,
      openerFontSize: 20,
      openers: [],
      labels: [],
      sourceHeadings: [],
      sizeLevels: [],
      ...over,
    };
  }

  describe('checkDepthOverflow', () => {
    it('never fires when the document has no outline at all', () => {
      const plan = fakePlan({ outlineEntries: undefined });
      const headings: SourceHeadingEntry[] = [{ page: 1, key: 'x', level: 4 }];
      const result = checkDepthOverflow(plan, headings);
      expect(result.fires).toBe(false);
      expect(result.maxOutlineDepth).toBe(-1);
    });

    it('does not fire merely because real headings nest deeper than the outline bothers to bookmark (two-level outline, three heading levels)', () => {
      // A two-tier outline (depths 0, 1: chapter + one sub-level) over
      // content that genuinely nests a real third heading level (H3)
      // underneath, with no outline entry of its own -- the normal shape of
      // a book whose table of contents is coarser than its body (QC Q2).
      const plan = fakePlan({
        outlineEntries: [
          { page: 1, depth: 0, key: 'chapterone', y: null },
          { page: 5, depth: 1, key: 'sectionone', y: null },
        ],
      });
      const headings: SourceHeadingEntry[] = [
        { page: 1, key: 'chapterone', level: 1 }, // matches its outline entry's implied level (1).
        { page: 5, key: 'sectionone', level: 2 }, // matches its outline entry's implied level (2).
        { page: 6, key: 'subsectionone', level: 3 }, // no outline entry at all -- not a contradiction.
        { page: 7, key: 'subsectiontwo', level: 3 },
      ];
      const result = checkDepthOverflow(plan, headings);
      expect(result.fires).toBe(false);
      expect(result.maxLevelUsed).toBe(3);
      expect(result.maxAllowedLevel).toBe(2);
    });

    it('fires when a heading contradicts the level its own matched outline entry implies', () => {
      const plan = fakePlan({
        outlineEntries: [
          { page: 1, depth: 0, key: 'chapterone', y: null },
          { page: 5, depth: 1, key: 'sectionone', y: null },
        ],
      });
      const headings: SourceHeadingEntry[] = [
        { page: 1, key: 'chapterone', level: 1 },
        // Same page and title as the depth-1 outline entry (implied level
        // chapterLevel(1) + 1 = 2), but tagged a level deeper -- a genuine
        // conflict with what THIS bookmark says, not just extra nesting.
        { page: 5, key: 'sectionone', level: 3 },
      ];
      const result = checkDepthOverflow(plan, headings);
      expect(result.fires).toBe(true);
      expect(result.contradictingPage).toBe(5);
    });

    it('does not fire when no tagged heading matches any outline entry (nothing to compare)', () => {
      const plan = fakePlan({ outlineEntries: [{ page: 1, depth: 0, key: 'chapterone', y: null }] });
      const headings: SourceHeadingEntry[] = [{ page: 9, key: 'unrelated', level: 5 }];
      expect(checkDepthOverflow(plan, headings).fires).toBe(false);
    });

    it('reads the outline\'s own depth relative to the chosen chapter tier, not the raw top of the tree', () => {
      // A 3-outline-level document (0, 1, 2) with the chapter tier chosen at
      // depth 1 -- the real ceiling is chapterLevel(1) + (2 - 1) = H2, not
      // chapterLevel + the raw max depth (2) = H3.
      const plan = fakePlan({
        chapterTierDepth: 1,
        outlineEntries: [
          { page: 1, depth: 0, key: 'a', y: null },
          { page: 5, depth: 1, key: 'b', y: null },
          { page: 6, depth: 2, key: 'c', y: null },
        ],
      });
      // depth 2 entry's relative depth is 2 - chapterTierDepth(1) = 1, so its
      // implied level is chapterLevel(1) + 1 = 2 -- matching that exactly
      // does not fire, contradicting it does.
      expect(checkDepthOverflow(plan, [{ page: 6, key: 'c', level: 2 }]).maxAllowedLevel).toBe(2);
      expect(checkDepthOverflow(plan, [{ page: 6, key: 'c', level: 2 }]).fires).toBe(false);
      expect(checkDepthOverflow(plan, [{ page: 6, key: 'c', level: 3 }]).fires).toBe(true);
    });

    it('prefers an exact same-page key match over a shorter bookmark that only prefix-matches', () => {
      // "heading1" (8 chars, exactly MIN_PREFIX_MATCH_CHARS) is a valid
      // keysMatch prefix of "heading10" -- picking it over the real exact
      // match would compare the heading against the WRONG bookmark's
      // implied level and raise a false contradiction.
      const plan = fakePlan({
        outlineEntries: [
          { page: 5, depth: 0, key: 'heading1', y: null },
          { page: 5, depth: 1, key: 'heading10', y: null },
        ],
      });
      const result = checkDepthOverflow(plan, [{ page: 5, key: 'heading10', level: 2 }]);
      expect(result.fires).toBe(false);
    });

    it('applies keyVariants to the bookmark side too, not only the heading side, via a genuine prefix match (not exact-string-equality)', () => {
      // Bookmark "Chapter 1 Introduction To Rivers" (label fused into the
      // key) vs. the printed heading "Introduction" (bare, and only a
      // PREFIX of the bookmark's own stripped variant, not equal to it) --
      // matching needs keyVariants on the BOOKMARK's key (to strip
      // "chapter1"), the same convention matchOutlineEntry
      // (heading-plan-writer.ts) already applies to both sides, and then a
      // real keysMatch prefix comparison (not the a===b shortcut) since
      // "introduction" (12 chars, clears MIN_PREFIX_MATCH_CHARS) is a
      // strict prefix of "introductiontorivers", not equal to it.
      const plan = fakePlan({
        outlineEntries: [{ page: 5, depth: 1, key: headingKey('Chapter 1 Introduction To Rivers'), y: null }],
      });
      const matchedKey = headingKey('Introduction');
      // Agrees with the matched entry's implied level (chapterLevel(1) + 1 = 2) -- not a contradiction.
      expect(checkDepthOverflow(plan, [{ page: 5, key: matchedKey, level: 2 }]).fires).toBe(false);
      // Tagged far deeper than that bookmark implies -- proves the match (and the contradiction) is actually found.
      const result = checkDepthOverflow(plan, [{ page: 5, key: matchedKey, level: 5 }]);
      expect(result.fires).toBe(true);
      expect(result.contradictingPage).toBe(5);
    });

    it('does not fire when a later same-page bookmark at the same title agrees, even though an earlier one at a different depth does not', () => {
      // Same normalized title bookmarked at two depths on one page (e.g. a
      // chapter and its lone, identically-named section) -- a heading that
      // matches the SECOND entry is not a contradiction just because the
      // FIRST one found disagrees.
      const plan = fakePlan({
        outlineEntries: [
          { page: 5, depth: 0, key: 'overview', y: null },
          { page: 5, depth: 1, key: 'overview', y: null },
        ],
      });
      expect(checkDepthOverflow(plan, [{ page: 5, key: 'overview', level: 2 }]).fires).toBe(false);
      // ...but still fires when NEITHER equally-matching entry agrees.
      expect(checkDepthOverflow(plan, [{ page: 5, key: 'overview', level: 99 }]).fires).toBe(true);
    });

    it('considers every equally-matching entry in the VARIANT path too, not just the exact-match path', () => {
      // Two same-page bookmarks, neither an exact match for the heading,
      // but both reduce to the same stripped variant ("overview") at
      // different depths -- same "don't fire if any equally-matching entry
      // agrees" rule the exact-match path already gets, exercised here via
      // keyVariants instead.
      const plan = fakePlan({
        outlineEntries: [
          { page: 5, depth: 0, key: headingKey('Chapter 1 Overview'), y: null },
          { page: 5, depth: 1, key: headingKey('Section 1 Overview'), y: null },
        ],
      });
      const headingKeyBare = headingKey('Overview');
      // Agrees with the depth-1 entry's implied level (chapterLevel(1) + 1 = 2).
      expect(checkDepthOverflow(plan, [{ page: 5, key: headingKeyBare, level: 2 }]).fires).toBe(false);
      // Agrees with neither entry's implied level (1 or 2).
      expect(checkDepthOverflow(plan, [{ page: 5, key: headingKeyBare, level: 99 }]).fires).toBe(true);
    });

    it('skips a heading entirely, rather than firing, when its only matching entry sits above the chapter tier', () => {
      // The entry exact-matches the heading's key, but its relative depth
      // (0 - chapterTierDepth(1) = -1) is filtered out as not modeled --
      // impliedLevels ends up empty, so this heading is skipped exactly
      // like an unmatched one, never compared against anything.
      const plan = fakePlan({
        chapterTierDepth: 1,
        outlineEntries: [{ page: 1, depth: 0, key: 'a', y: null }],
      });
      const result = checkDepthOverflow(plan, [{ page: 1, key: 'a', level: 99 }]);
      expect(result.fires).toBe(false);
    });

    it('never matches a heading with no real title key, even against an outline entry with an equally empty one', () => {
      const plan = fakePlan({ outlineEntries: [{ page: 1, depth: 0, key: '', y: null }] });
      const result = checkDepthOverflow(plan, [{ page: 1, key: '', level: 99 }]);
      expect(result.fires).toBe(false);
    });
  });

  describe('checkHeadingVolume', () => {
    it('does not fire for known-good baselines (a contents-sourced and an outline-sourced real title)', () => {
      expect(checkHeadingVolume(17, 87).fires).toBe(false); // ~5.1/opener
      expect(checkHeadingVolume(12, 271).fires).toBe(false); // ~22.6/opener
    });

    it('fires for a measured real failure (coarse openers, exploded style-ranked headings)', () => {
      const result = checkHeadingVolume(11, 1872);
      expect(result.fires).toBe(true);
      expect(result.headingsPerOpener).toBeCloseTo(170.2, 1);
    });

    it('does not divide by zero when there are no openers at all', () => {
      const result = checkHeadingVolume(0, 50);
      expect(result.fires).toBe(false);
      expect(result.headingsPerOpener).toBe(0);
    });

    it('does not fire exactly at the threshold, only strictly above it', () => {
      expect(checkHeadingVolume(1, 75).fires).toBe(false);
      expect(checkHeadingVolume(1, 76).fires).toBe(true);
    });
  });

  describe('evaluateHeadingPlanPlausibility', () => {
    it('fires overall when either individual check fires', () => {
      const plan = fakePlan({ outlineEntries: [{ page: 1, depth: 0, key: 'a', y: null }] });
      // depth overflow: the page-1 heading contradicts its own matched
      // outline entry (implied level chapterLevel(1)+0=1, tagged 2).
      const headings: SourceHeadingEntry[] = [{ page: 1, key: 'a', level: 2 }];
      const result = evaluateHeadingPlanPlausibility(plan, headings, 50);
      expect(result.depthOverflow.fires).toBe(true);
      expect(result.anyFired).toBe(true);
    });

    it('does not fire when neither check does', () => {
      const plan = fakePlan({ outlineEntries: [{ page: 1, depth: 0, key: 'a', y: null }, { page: 5, depth: 1, key: 'b', y: null }] });
      const headings: SourceHeadingEntry[] = [
        { page: 1, key: 'a', level: 1 },
        { page: 5, key: 'b', level: 2 },
      ];
      const result = evaluateHeadingPlanPlausibility(plan, headings, 17);
      expect(result.anyFired).toBe(false);
    });
  });
});
