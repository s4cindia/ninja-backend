/**
 * Long descriptions in the EPUB (Phase 2, PR J).
 *
 * In the certified PDF a figure with a long description has that long text
 * as its /Alt: the PDF has no second place for it. The short alt the
 * operator typed lives only in the database (FigureAltEdit.shortAlt). Here
 * the two are joined back, per figure, by EXACT match: the figure's alt in
 * the model must equal a stored long description, on the same page. Then
 * the EPUB image gets the short alt, and the long text goes in a <details>
 * the image points to (aria-details).
 *
 * Nothing is guessed: no match, no short alt, or two different short alts
 * for the same text and page all keep today's behaviour (the PDF's /Alt as
 * the alt) and are counted in a warning.
 */

import type { Block, BookModel, ConversionIssue, FigureBlock } from './book-model';

/** A FigureAltEdit row, as far as this join needs it. */
export interface FigureAltEditRow {
  elementRef: string;
  /** 1-based; 0 when the edit couldn't resolve it. */
  pageNumber: number;
  newAlt: string;
  longDescription: string | null;
  shortAlt: string | null;
  editedAt: Date;
}

/** A long description the PDF's /Alt was given, with the short alt stored next to it. */
export interface StoredLongDescription {
  pageNumber: number;
  longDescription: string;
  shortAlt: string | null;
}

export interface LongDescriptionStats {
  /** Stored long descriptions (latest edit per figure that wrote one). */
  stored: number;
  /** Figures given a short alt and a <details> description. */
  applied: number;
  /** Figures whose alt is a stored long description with no short alt stored. */
  withoutShortAlt: number;
  /** Figures whose alt and page match stored rows with different short alts. */
  ambiguous: number;
  /** Stored long descriptions no figure's alt matches on that page. */
  unmatched: number;
}

/**
 * The current long description per figure: the latest edit per elementRef,
 * when that edit wrote its long description into /Alt (the only kind the
 * figures panel makes). Older edits of the same figure are history.
 */
export function storedLongDescriptionsOf(edits: FigureAltEditRow[]): StoredLongDescription[] {
  const latest = new Map<string, FigureAltEditRow>();
  for (const e of edits) {
    const seen = latest.get(e.elementRef);
    if (!seen || e.editedAt > seen.editedAt) latest.set(e.elementRef, e);
  }
  const out: StoredLongDescription[] = [];
  for (const e of latest.values()) {
    const long = e.longDescription?.trim();
    if (!long || e.newAlt.trim() !== long || e.pageNumber < 1) continue;
    const short = e.shortAlt?.trim() || null;
    out.push({ pageNumber: e.pageNumber, longDescription: long, shortAlt: short && short !== long ? short : null });
  }
  return out;
}

function figuresIn(blocks: Block[], out: FigureBlock[]): FigureBlock[] {
  for (const b of blocks) {
    if (b.kind === 'figure') out.push(b);
    else if (b.kind === 'table') for (const r of [...b.head, ...b.body, ...b.foot]) for (const c of r.cells) figuresIn(c.blocks, out);
    else if (b.kind === 'list') for (const i of b.items) figuresIn(i.blocks, out);
    else if (b.kind === 'aside' || b.kind === 'blockquote') figuresIn(b.blocks, out);
  }
  return out;
}

const keyOf = (pageNumber: number, text: string) => `${pageNumber}\u0000${text}`;

/**
 * Applies the stored long descriptions to the model's figures (in place):
 * a matched figure's alt becomes the short alt and its longDescription the
 * certified /Alt text. Returns the counts and a warning per kind of miss.
 */
export function applyLongDescriptions(model: BookModel, stored: StoredLongDescription[]): { stats: LongDescriptionStats; issues: ConversionIssue[] } {
  const byKey = new Map<string, StoredLongDescription[]>();
  for (const s of stored) {
    const k = keyOf(s.pageNumber, s.longDescription);
    byKey.set(k, [...(byKey.get(k) ?? []), s]);
  }
  const stats: LongDescriptionStats = { stored: stored.length, applied: 0, withoutShortAlt: 0, ambiguous: 0, unmatched: 0 };
  const samples = { withoutShortAlt: [] as string[], ambiguous: [] as string[], unmatched: [] as string[] };
  const used = new Set<string>();

  for (const fig of model.divisions.flatMap((d) => figuresIn(d.blocks, []))) {
    const alt = fig.alt?.trim();
    if (!alt || fig.pageIndex === null) continue;
    const k = keyOf(fig.pageIndex + 1, alt);
    const rows = byKey.get(k);
    if (!rows) continue;
    used.add(k);
    const shorts = [...new Set(rows.map((r) => r.shortAlt).filter((s): s is string => !!s))];
    const where = `page ${fig.pageIndex + 1}`;
    if (shorts.length === 0) {
      stats.withoutShortAlt++;
      if (samples.withoutShortAlt.length < 5) samples.withoutShortAlt.push(where);
    } else if (shorts.length > 1) {
      stats.ambiguous++;
      if (samples.ambiguous.length < 5) samples.ambiguous.push(where);
    } else {
      fig.longDescription = alt;
      fig.alt = shorts[0];
      stats.applied++;
    }
  }
  for (const s of stored) {
    if (used.has(keyOf(s.pageNumber, s.longDescription))) continue;
    stats.unmatched++;
    if (samples.unmatched.length < 5) samples.unmatched.push(`page ${s.pageNumber}`);
  }

  const issues: ConversionIssue[] = [];
  if (stats.withoutShortAlt) {
    issues.push({
      code: 'LONG_DESCRIPTION_WITHOUT_SHORT_ALT', severity: 'warning', count: stats.withoutShortAlt, samples: samples.withoutShortAlt,
      message: 'Figures whose alt text is a long description, with no short alt stored: the long text is used as the alt. Add a short alt in the Figures panel, then rebuild.',
    });
  }
  if (stats.ambiguous) {
    issues.push({
      code: 'LONG_DESCRIPTION_AMBIGUOUS', severity: 'warning', count: stats.ambiguous, samples: samples.ambiguous,
      message: 'Figures whose long description matches several stored short alts on the same page: none is chosen, and the long text is used as the alt.',
    });
  }
  if (stats.unmatched) {
    issues.push({
      code: 'LONG_DESCRIPTION_UNMATCHED', severity: 'warning', count: stats.unmatched, samples: samples.unmatched,
      message: "Stored long descriptions that no figure's alt text in the certified PDF matches on that page: they are not used.",
    });
  }
  return { stats, issues };
}
