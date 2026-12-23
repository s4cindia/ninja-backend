/**
 * Pagination inside an Artifact: the page numbers and running heads an
 * Artifact-unwrap fix must never free (pdf-artifact-tagger.ts's
 * findRealTextSegmentsInSpan, and the fixes and checks built on it).
 *
 * An oversized Artifact often opens over a page's real pagination and runs on
 * over body text; the unwrap fixes free the body text, and freeing the page
 * number or running head with it would put pagination into the reading flow.
 * Position in the page's top or bottom band alone is not enough -- a body line
 * low on a page can sit in the footer band, and freeing it is what the fixes
 * are for -- so a line in a band is pagination only when it is a page number
 * alone, or when the same text (digits ignored) sits in the same band on at
 * least RUNNING_HEAD_OTHER_PAGES other pages: a running head.
 */
import type { PDFDocument } from 'pdf-lib';
import { decodePageContent } from './pdf-content-stream-io';
import { extractArtifactTextRuns, type ArtifactTextRun } from './pdf-artifact-tagger';
import { RUNNING_HEAD_BANDS, PAGE_NUMBER_TEXT } from '../zone-extractor/seam-c/pagination-text';

/** Other pages a band line's text must also sit in that band on to be a running head. */
const RUNNING_HEAD_OTHER_PAGES = 2;
/** Shows whose baseline y values differ by at most this many points, one after another, are one line. */
const LINE_Y_TOLERANCE_PT = 2;
/** A running head has words: a line with fewer letters (a lone bullet or symbol) is never one. */
const RUNNING_HEAD_MIN_LETTERS = 2;

type Region = 'header' | 'footer';
interface BandLine { region: Region; text: string; starts: number[]; y: number }

const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase().replace(/\d+/g, '#');

/** The page's text lines (consecutive shows on one baseline, in content order) that sit in its top or bottom band. */
function bandLines(doc: PDFDocument, pageNumber: number, content: string): BandLine[] {
  const page = doc.getPages()[pageNumber - 1];
  if (!page) return [];
  const crop = page.getCropBox();
  const headerFloor = crop.y + crop.height - RUNNING_HEAD_BANDS.header * crop.height;
  const footerCeiling = crop.y + RUNNING_HEAD_BANDS.footer * crop.height;
  const lines: Array<{ y: number; runs: ArtifactTextRun[] }> = [];
  for (const run of extractArtifactTextRuns(content, 0, content.length)) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(run.y - last.y) <= LINE_Y_TOLERANCE_PT) last.runs.push(run);
    else lines.push({ y: run.y, runs: [run] });
  }
  const out: BandLine[] = [];
  for (const line of lines) {
    const region: Region | null = line.y >= headerFloor ? 'header' : line.y <= footerCeiling ? 'footer' : null;
    if (region) out.push({ region, text: line.runs.map((r) => r.text).join(''), starts: line.runs.map((r) => r.start), y: line.y });
  }
  return out;
}

/** Per document: each band's normalized line texts and the pages they sit on. Text a fix never rewrites, so kept for the document's life. */
const recurrenceCache = new WeakMap<PDFDocument, Map<string, Set<number>>>();

function bandTextPages(doc: PDFDocument): Map<string, Set<number>> {
  const cached = recurrenceCache.get(doc);
  if (cached) return cached;
  const pages = new Map<string, Set<number>>();
  const count = doc.getPageCount();
  for (let pageNumber = 1; pageNumber <= count; pageNumber++) {
    let content: string | null = null;
    try { content = decodePageContent(doc, pageNumber); } catch { content = null; }
    if (!content) continue;
    for (const line of bandLines(doc, pageNumber, content)) {
      const key = `${line.region}:${normalize(line.text)}`;
      const set = pages.get(key);
      if (set) set.add(pageNumber); else pages.set(key, new Set([pageNumber]));
    }
  }
  recurrenceCache.set(doc, pages);
  return pages;
}

/**
 * The start offsets (extractArtifactTextRuns' `start`) of every text show on
 * this page that is pagination: in a band line that is a page number alone, or
 * a running head. `content` is the page's current decoded content.
 */
export function paginationShowStarts(doc: PDFDocument, pageNumber: number, content: string): ReadonlySet<number> {
  const out = new Set<number>();
  for (const line of bandLineVerdicts(doc, pageNumber, content)) {
    if (line.kind !== 'text') for (const s of line.starts) out.add(s);
  }
  return out;
}

/** A band line and what makes it pagination: a page number alone, a running head (its text in the same band on other pages), or neither. */
export interface BandLineVerdict {
  region: Region;
  /** Device-space baseline y (bottom-left origin). */
  y: number;
  kind: 'page-number' | 'running-head' | 'text';
  /** extractArtifactTextRuns' `start` of each show on the line. */
  starts: number[];
  /** The line's text, normalized as the running-head rule compares it (whitespace collapsed, lower case, digits as #). */
  text: string;
}

/**
 * Each line in the page's top or bottom band with its verdict, by the rule
 * above: a page number alone, or text (digits ignored, RUNNING_HEAD_MIN_LETTERS
 * letters or more) that sits in the same band on RUNNING_HEAD_OTHER_PAGES or
 * more other pages. Seam-C's header/footer zones are judged by these lines.
 */
export function bandLineVerdicts(doc: PDFDocument, pageNumber: number, content: string): BandLineVerdict[] {
  const lines = bandLines(doc, pageNumber, content);
  let recurrence: Map<string, Set<number>> | null = null;
  return lines.map((line) => {
    let kind: BandLineVerdict['kind'] = PAGE_NUMBER_TEXT.test(line.text) ? 'page-number' : 'text';
    if (kind === 'text') {
      const text = normalize(line.text);
      if ((text.match(/[a-z]/g)?.length ?? 0) >= RUNNING_HEAD_MIN_LETTERS) {
        recurrence ??= bandTextPages(doc);
        const others = [...(recurrence.get(`${line.region}:${text}`) ?? [])].filter((p) => p !== pageNumber);
        if (others.length >= RUNNING_HEAD_OTHER_PAGES) kind = 'running-head';
      }
    }
    return { region: line.region, y: line.y, kind, starts: line.starts, text: normalize(line.text) };
  });
}
