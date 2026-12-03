/**
 * The book's title, read from its title page or half-title (QC Theme D,
 * finding F-01).
 *
 * deriveAndSetTitle used to fall back to the first H1's /ActualText or /Alt,
 * and then to the file name. Real headings rarely carry either, and the first
 * H1 is often not the book title anyway, so a title like "Name_123456_ISBN"
 * ended up in the window title bar. The title page is the better source: in
 * the first few pages, before the Contents, the title is the largest text by
 * a clear margin.
 *
 * Reads pdfjs text items only (no structure tree), so it works the same on
 * tagged and untagged sources. Declines (returns null) rather than guessing
 * when no page has a clearly dominant text block.
 */

import type * as pdfjsLib from 'pdfjs-dist';
import { logger } from '../../lib/logger';
import { isFilenameLikeTitle } from './pdf-modifier.service';
import { pdfParserService } from './pdf-parser.service';

/** Pages scanned from the front: cover, half-title, title page, copyright. */
export const TITLE_PAGE_SCAN_PAGES = 6;
/** The title's font size must be at least this multiple of the body median. */
export const TITLE_MIN_SIZE_RATIO = 1.5;
/** The title starts at the first line within this fraction of the page's largest size. */
const TITLE_SIZE_TOLERANCE = 0.9;
/**
 * Lines following it at no less than this fraction of its size continue the
 * title (a two-line title set in two sizes); smaller ones are a subtitle.
 */
const TITLE_CONTINUATION_RATIO = 0.75;
/** A subtitle is at least this fraction of the title's size... */
const SUBTITLE_MIN_SIZE_RATIO = 0.45;
/** ...and starts within this many title line heights below the title. */
const SUBTITLE_MAX_GAP_LINES = 3;
/** Consecutive title lines are at most this many line heights apart. */
const TITLE_MAX_LINE_GAP = 1.8;
const MAX_TITLE_CHARS = 250;

export const CONTENTS_HEADING = /^\s*(table of )?contents\s*$/i;
/** An edition line ("Sixth Edition") is appended with a comma, not a colon. */
/** A credit line: never part of the title, however large it is set. */
const CREDIT_LINE = /^(by|edited by|written by|compiled by|translated by)\b/i;
const EDITION_LINE = /\b(edition|auflage|édition|edición)\b/i;

export interface TextRun {
  text: string;
  x: number;
  y: number;
  width: number;
  size: number;
  hasEOL: boolean;
}

export interface Line {
  text: string;
  y: number;
  size: number;
}

export interface TitlePageCandidate {
  title: string;
  /** 1-based page number the title was read from. */
  page: number;
  /** Title font size over the body median of the scanned pages. */
  ratio: number;
}

/** pdfjs text items to positioned runs (empty and whitespace-only dropped). */
export function toTextRuns(items: ReadonlyArray<unknown>): TextRun[] {
  const runs: TextRun[] = [];
  for (const raw of items) {
    const item = raw as { str?: string; transform?: number[]; width?: number; hasEOL?: boolean };
    if (typeof item.str !== 'string' || !item.transform) continue;
    const [a, b, , , e, f] = item.transform;
    const size = Math.hypot(a, b);
    if (!item.str.trim() || !(size > 0)) {
      // A bare line break still ends the previous run's line.
      if (item.hasEOL && runs.length > 0) runs[runs.length - 1].hasEOL = true;
      continue;
    }
    // The same text drawn again at (almost) the same spot -- a fake-bold or
    // shadow overprint -- is one run, not two ("RiverRiver").
    const dup = runs.find((r) => r.text === item.str && Math.abs(r.x - e) < size * 0.25 && Math.abs(r.y - f) < size * 0.25);
    if (dup) {
      dup.hasEOL = dup.hasEOL || !!item.hasEOL;
      continue;
    }
    runs.push({ text: item.str, x: e, y: f, width: item.width ?? 0, size, hasEOL: !!item.hasEOL });
  }
  // A run that another, longer run on the same baseline already covers and
  // spells out ("Blue" and "River" under "Blue River") is the same text drawn
  // twice.
  return runs.filter((r) => !runs.some((q) =>
    q !== r &&
    q.text.length > r.text.length &&
    q.text.includes(r.text.trim()) &&
    Math.abs(q.y - r.y) < r.size * 0.25 &&
    q.x <= r.x + r.size * 0.25 &&
    q.x + q.width >= r.x + r.width - r.size * 0.25));
}

/**
 * Groups runs into lines (same baseline within a third of the font size),
 * top to bottom, joining runs with a space where they don't touch -- so a
 * word split across two runs stays whole, and two words never run together
 * (QC finding F-03: adjacent words fused into one).
 */
export function groupLines(runs: TextRun[]): Line[] {
  const sorted = [...runs].sort((p, q) => q.y - p.y || p.x - q.x);
  const lines: { runs: TextRun[]; y: number; size: number }[] = [];
  for (const r of sorted) {
    const line = lines.find((l) => Math.abs(l.y - r.y) <= Math.max(l.size, r.size) / 3);
    if (line) {
      line.runs.push(r);
      line.size = Math.max(line.size, r.size);
    } else {
      lines.push({ runs: [r], y: r.y, size: r.size });
    }
  }
  return lines
    .sort((p, q) => q.y - p.y)
    .map((l) => {
      const ordered = l.runs.sort((p, q) => p.x - q.x);
      let text = '';
      ordered.forEach((r, i) => {
        if (i > 0) {
          const prev = ordered[i - 1];
          const gap = r.x - (prev.x + prev.width);
          const touches = gap < prev.size * 0.15;
          if (!touches && !/\s$/.test(text) && !/^\s/.test(r.text)) text += ' ';
        }
        text += r.text;
      });
      return { text: collapse(text), y: l.y, size: l.size };
    });
}

function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** Joins wrapped title lines, mending a hyphen at a line end ("Water-" + "sheds"). */
function joinLines(lines: string[]): string {
  return lines.reduce((acc, line) => {
    if (!acc) return line;
    if (/[A-Za-z]-$/.test(acc) && /^[a-z]/.test(line)) return acc.slice(0, -1) + line;
    return `${acc} ${line}`;
  }, '');
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((p, q) => p - q);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function looksLikeTitle(text: string): boolean {
  if (text.length < 3 || text.length > MAX_TITLE_CHARS) return false;
  if (!/\p{L}{2,}/u.test(text)) return false;
  if (isFilenameLikeTitle(text)) return false;
  if (CONTENTS_HEADING.test(text)) return false;
  if (/^(copyright|©)/i.test(text)) return false;
  return true;
}

/**
 * The title block on one page: the top-most run of lines at (near) the
 * page's largest size, plus an immediately following subtitle block.
 */
export function titleFromPageLines(lines: Line[]): { title: string; size: number } | null {
  if (lines.length === 0) return null;
  const maxSize = Math.max(...lines.map((l) => l.size));
  const start = lines.findIndex((l) => l.size >= maxSize * TITLE_SIZE_TOLERANCE);
  const titleLines = [lines[start]];
  const titleSize = lines[start].size;
  let i = start + 1;
  while (
    i < lines.length &&
    lines[i].size >= titleSize * TITLE_CONTINUATION_RATIO &&
    !CREDIT_LINE.test(lines[i].text) &&
    titleLines[titleLines.length - 1].y - lines[i].y <= titleSize * TITLE_MAX_LINE_GAP
  ) {
    titleLines.push(lines[i]);
    i++;
  }
  let title = joinLines(titleLines.map((l) => l.text));

  const subtitleLines: Line[] = [];
  let prevY = titleLines[titleLines.length - 1].y;
  while (
    i < lines.length &&
    lines[i].size < titleSize * TITLE_CONTINUATION_RATIO &&
    lines[i].size >= titleSize * SUBTITLE_MIN_SIZE_RATIO &&
    prevY - lines[i].y <= (subtitleLines.length ? lines[i].size * TITLE_MAX_LINE_GAP : titleSize * SUBTITLE_MAX_GAP_LINES) &&
    (subtitleLines.length === 0 || Math.abs(lines[i].size - subtitleLines[0].size) < 0.5)
  ) {
    subtitleLines.push(lines[i]);
    prevY = lines[i].y;
    i++;
  }
  if (subtitleLines.length > 0) {
    const subtitle = joinLines(subtitleLines.map((l) => l.text));
    if (looksLikeTitle(subtitle) && !CREDIT_LINE.test(subtitle)) {
      if (EDITION_LINE.test(subtitle)) title = `${title}, ${subtitle}`;
      else title = /[:.?!]$/.test(title) ? `${title} ${subtitle}` : `${title}: ${subtitle}`;
    }
  }
  return looksLikeTitle(title) ? { title, size: maxSize } : null;
}

function normalized(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * Picks the title from per-page lines (1-based page order). A page needs a
 * title block at least TITLE_MIN_SIZE_RATIO times the body median. Among
 * qualifying pages the largest wins; when another page repeats the same
 * main title with a subtitle (the title page after a half-title), that
 * fuller version is used.
 */
export function chooseTitle(pages: Line[][]): TitlePageCandidate | null {
  const body = median(pages.flat().map((l) => l.size));
  if (!(body > 0)) return null;
  const candidates: TitlePageCandidate[] = [];
  for (let p = 0; p < pages.length; p++) {
    if (pages[p].some((l) => CONTENTS_HEADING.test(l.text))) break; // past the front matter
    const found = titleFromPageLines(pages[p]);
    if (found && found.size / body >= TITLE_MIN_SIZE_RATIO) {
      candidates.push({ title: found.title, page: p + 1, ratio: found.size / body });
    }
  }
  if (candidates.length === 0) return null;
  const best = candidates.reduce((x, y) => (y.ratio > x.ratio ? y : x));
  const head = normalized(best.title);
  const fuller = candidates
    .filter((c) => c !== best && normalized(c.title).startsWith(head) && c.title.length > best.title.length)
    .sort((x, y) => y.title.length - x.title.length)[0];
  return fuller ? { ...fuller, ratio: best.ratio } : best;
}

/** Reads the first TITLE_PAGE_SCAN_PAGES pages and returns the title, or null. */
export async function findTitlePageTitle(pdfjsDoc: pdfjsLib.PDFDocumentProxy): Promise<TitlePageCandidate | null> {
  const pages: Line[][] = [];
  const last = Math.min(TITLE_PAGE_SCAN_PAGES, pdfjsDoc.numPages);
  for (let n = 1; n <= last; n++) {
    let page: Awaited<ReturnType<typeof pdfjsDoc.getPage>> | undefined;
    try {
      page = await pdfjsDoc.getPage(n);
      const content = await page.getTextContent();
      pages.push(groupLines(toTextRuns(content.items)));
    } catch (err) {
      logger.debug(`[TitlePageText] could not read page ${n}: ${err instanceof Error ? err.message : String(err)}`);
      pages.push([]);
    } finally {
      page?.cleanup();
    }
  }
  return chooseTitle(pages);
}

/**
 * findTitlePageTitle on a PDF buffer: opens it with the lightweight parser
 * (pdfjs text only) and always closes it. Never throws: a file it can't
 * read just has no title-page title.
 */
export async function readTitlePageTitle(buffer: Buffer, fileName: string): Promise<string | null> {
  let parsed: Awaited<ReturnType<typeof pdfParserService.parseBuffer>> | undefined;
  try {
    parsed = await pdfParserService.parseBuffer(buffer, fileName);
    const found = await findTitlePageTitle(parsed.pdfjsDoc);
    if (found) logger.info(`[TitlePageText] title read from page ${found.page} (size ratio ${found.ratio.toFixed(2)})`);
    return found?.title ?? null;
  } catch (err) {
    logger.warn(`[TitlePageText] could not read the title page: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    if (parsed) await pdfParserService.close(parsed).catch(() => undefined);
  }
}
