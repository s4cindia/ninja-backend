/**
 * Reads what buildHeadingPlan (heading-plan.ts) needs from a parsed PDF: the
 * text layer as same-size blocks per page, the source's own tagged headings,
 * and the Contents rows. Called once per job, on the ORIGINAL upload.
 */

import type { ParsedPDF } from './pdf-parser.service';
import { logger } from '../../lib/logger';
import { collectHeadingStyleData } from './heading-style-classifier';
import { groupLines, toTextRuns, CONTENTS_HEADING, type Line } from './title-page-text';
import { decodePageContent } from './pdf-content-stream-io';
import { extractTocRowCandidates, extractTocRowsFromLayout, type TocLayoutRun } from './toc-entry-extractor';
import type { PlanInput, TextBlock, TaggedHeading, OutlineEntry } from './heading-plan';

/** A Contents page is looked for in the front matter only. */
const CONTENTS_SCAN_PAGES = 40;
/** A page continues the Contents while it yields at least this many rows. */
const MIN_ROWS_PER_CONTENTS_PAGE = 2;
const PAGE_BATCH_SIZE = 10;
/** Text runs are kept for this many pages, enough for a Contents that starts late and runs long. */
const CONTENTS_RUN_PAGES = CONTENTS_SCAN_PAGES + 20;
/** Consecutive same-size lines this close (in line heights) form one block. */
const BLOCK_MAX_LINE_GAP = 1.8;
const SAME_SIZE_PT = 0.3;

/** Same-size consecutive lines on one page, joined into blocks. */
export function linesToBlocks(page: number, lines: Line[]): TextBlock[] {
  const blocks: Array<TextBlock & { lastY: number }> = [];
  for (const line of lines) {
    const last = blocks[blocks.length - 1];
    if (last && Math.abs(last.size - line.size) <= SAME_SIZE_PT && last.lastY - line.y <= line.size * BLOCK_MAX_LINE_GAP) {
      last.text = `${last.text} ${line.text}`;
      last.lastY = line.y;
    } else {
      blocks.push({ page, text: line.text, size: line.size, lastY: line.y });
    }
  }
  return blocks.map(({ page: p, text, size }) => ({ page: p, text, size }));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((p, q) => p - q);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

async function readPages(parsed: ParsedPDF): Promise<{ blocks: TextBlock[]; bodyFontSize: number; runsByPage: Map<number, TocLayoutRun[]> }> {
  const pdfjsDoc = parsed.pdfjsDoc;
  const sizes: number[] = [];
  const blocks: TextBlock[] = [];
  const runsByPage = new Map<number, TocLayoutRun[]>();
  for (let start = 1; start <= pdfjsDoc.numPages; start += PAGE_BATCH_SIZE) {
    const nums = Array.from({ length: Math.min(PAGE_BATCH_SIZE, pdfjsDoc.numPages - start + 1) }, (_, k) => start + k);
    const pages = await Promise.all(nums.map(async (n) => {
      let page: Awaited<ReturnType<typeof pdfjsDoc.getPage>> | undefined;
      try {
        page = await pdfjsDoc.getPage(n);
        return { n, items: (await page.getTextContent()).items };
      } catch (err) {
        logger.debug(`[HeadingPlan] could not read page ${n}: ${err instanceof Error ? err.message : String(err)}`);
        return { n, items: [] };
      } finally {
        page?.cleanup();
      }
    }));
    for (const { n, items } of pages) {
      const runs = toTextRuns(items);
      if (n <= CONTENTS_RUN_PAGES) runsByPage.set(n, runs);
      for (const r of runs) sizes.push(r.size);
      blocks.push(...linesToBlocks(n, groupLines(runs)));
    }
  }
  return { blocks, bodyFontSize: median(sizes), runsByPage };
}

/**
 * Contents rows from the first page headed "Contents" and the pages after it
 * that still read as rows. Rows come from the pages' marked content. When
 * the first Contents page has none (an untagged source), every Contents page
 * is read from its text-layer geometry instead (QC T5). The choice is made
 * once, so a tagged Contents never runs on into a following untagged page.
 */
function readContents(parsed: ParsedPDF, blocks: TextBlock[], runsByPage: Map<number, TocLayoutRun[]>): { rows: string[]; lastPage: number; fromLayout: boolean } {
  const first = blocks.find((b) => b.page <= CONTENTS_SCAN_PAGES && CONTENTS_HEADING.test(b.text));
  if (!first) return { rows: [], lastPage: 0, fromLayout: false };
  const rows: string[] = [];
  let lastPage = first.page;
  let fromLayout = false;
  for (let page = first.page; page <= parsed.pdfjsDoc.numPages; page++) {
    let found: string[] = [];
    try {
      const content = decodePageContent(parsed.pdfLibDoc, page);
      found = content ? extractTocRowCandidates(content).map((r) => r.titleText) : [];
    } catch (err) {
      logger.debug(`[HeadingPlan] could not read Contents rows on page ${page}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (page === first.page && found.length === 0) {
      fromLayout = true;
      logger.debug(`[HeadingPlan] Contents on page ${page} has no marked-content rows; reading it from text-layer geometry`);
    }
    if (fromLayout) found = extractTocRowsFromLayout(runsByPage.get(page) ?? [], (t) => CONTENTS_HEADING.test(t));
    if (page > first.page && found.length < MIN_ROWS_PER_CONTENTS_PAGE) break;
    rows.push(...found);
    lastPage = page;
  }
  return { rows, lastPage, fromLayout };
}

interface PdfjsOutlineItem { title?: string; dest?: string | unknown[] | null; items?: PdfjsOutlineItem[] }

/**
 * The publisher's own outline/bookmarks, read once from the ORIGINAL upload:
 * the top-level entries (for openersFromOutline) and, over the WHOLE tree,
 * the shallowest depth (0 = top level) that targets each page.
 * rankStyleLevels uses the latter to correct a style-only level -- it must
 * come from here, the original upload, and never from a bookmark Ninja later
 * generates itself (that would be circular: correcting a level from a level
 * derived from it).
 */
async function readOutline(parsed: ParsedPDF): Promise<{ entries: OutlineEntry[]; hasOutline: boolean; depthByPage: Record<number, number> }> {
  const pdfjsDoc = parsed.pdfjsDoc;
  let items: PdfjsOutlineItem[] = [];
  try {
    items = ((await pdfjsDoc.getOutline()) ?? []) as PdfjsOutlineItem[];
  } catch (err) {
    logger.debug(`[HeadingPlan] could not read the outline: ${err instanceof Error ? err.message : String(err)}`);
    return { entries: [], hasOutline: false, depthByPage: {} };
  }
  const resolvePage = async (item: PdfjsOutlineItem): Promise<number | null> => {
    let dest = item.dest ?? null;
    if (typeof dest === 'string') dest = (await pdfjsDoc.getDestination(dest)) as unknown[] | null;
    if (!Array.isArray(dest) || dest.length === 0) return null;
    const target = dest[0];
    const index = typeof target === 'number' ? target : await pdfjsDoc.getPageIndex(target as never);
    return typeof index === 'number' && index >= 0 ? index + 1 : null;
  };
  const entries: OutlineEntry[] = [];
  for (const item of items) {
    try {
      const page = await resolvePage(item);
      if (page !== null) entries.push({ title: item.title ?? '', page });
    } catch (err) {
      logger.debug(`[HeadingPlan] could not resolve a bookmark: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const depthByPage: Record<number, number> = {};
  const visit = async (nodes: PdfjsOutlineItem[], depth: number): Promise<void> => {
    for (const item of nodes) {
      try {
        const page = await resolvePage(item);
        if (page !== null && (depthByPage[page] === undefined || depth < depthByPage[page])) depthByPage[page] = depth;
      } catch (err) {
        logger.debug(`[HeadingPlan] could not resolve a bookmark depth: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (item.items?.length) await visit(item.items, depth + 1);
    }
  };
  await visit(items, 0);
  return { entries, hasOutline: items.length > 0, depthByPage };
}

export async function collectPlanInput(parsed: ParsedPDF): Promise<PlanInput> {
  const { blocks, bodyFontSize, runsByPage } = await readPages(parsed);
  const contents = readContents(parsed, blocks, runsByPage);
  let taggedHeadings: TaggedHeading[] = [];
  if (parsed.structure?.metadata?.isTagged) {
    const { existingHeadings } = await collectHeadingStyleData(parsed);
    taggedHeadings = existingHeadings
      .filter((h) => h.pageNumber !== undefined && h.text)
      .map((h) => ({ page: h.pageNumber!, text: h.text!, fontSize: h.fontSize, level: h.level }));
  }
  const outline = await readOutline(parsed);
  return {
    bodyFontSize,
    blocks,
    taggedHeadings,
    contentsRows: contents.rows,
    contentsLastPage: contents.lastPage,
    contentsFromLayout: contents.fromLayout,
    outlineTop: outline.entries,
    sourceHasOutline: outline.hasOutline,
    outlineDepthByPage: outline.depthByPage,
  };
}
