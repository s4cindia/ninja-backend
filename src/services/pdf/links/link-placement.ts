/**
 * Where an existing Link annotation's text sits in the page's marked
 * content, so its Link structure element can be moved there (Matterhorn
 * 28-001: a Link element must hold the link's text, not only its OBJR).
 *
 * Pure: page text (page-lines.ts) and the annotation /Rect in, a plan out.
 *
 *   whole-mcid  every marked-content span the annotation covers is covered
 *               completely; the fixer moves those MCIDs into the Link
 *               element and puts the Link element where they were.
 *   splice      otherwise: one fragment per line and marked-content span
 *               covered; the fixer cuts each fragment out into its own MCID
 *               (the same splice as the link-creation fixer), all inside
 *               the Link element, which goes where the first fragment was.
 *               The fixer declines if the fragments belong to different
 *               structure elements.
 *   decline     no text under the annotation, or text in an Artifact or
 *               without an MCID.
 *
 * Characters count as under the annotation when their interpolated centre
 * lies inside the /Rect and their baseline is within it; the choice is
 * then snapped to whole whitespace-separated tokens (a token counts when
 * at least half its characters are under the rect), so a /Rect drawn a
 * little wider or narrower than its text still selects the whole words.
 */

import { PageLine, PageText, spanAt, textOccurrence } from './page-lines';

export type LinkPlacementPlan =
  | {
    mode: 'whole-mcid';
    mcids: number[];
    /** Covered non-space characters per MCID, same order. */
    chars?: number[];
    /** Per MCID, same order: its span's fingerprint (mcidSpanFingerprints), set by the audit. */
    spanFingerprints?: Array<string | null>;
  }
  | { mode: 'splice'; fragments: PlacementFragment[] }
  | { mode: 'decline'; reason: string };

export interface PlacementFragment {
  text: string;
  mcid: number;
  /** Occurrence of `text` on the page in content-stream order, and the count (see textOccurrence). */
  ordinal: number;
  occurrences: number;
}

const RECT_SLACK = 0.5;

interface Token { line: PageLine; start: number; end: number }

function tokensOf(line: PageLine): Token[] {
  const out: Token[] = [];
  for (const m of line.text.matchAll(/\S+/g)) out.push({ line, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  return out;
}

function charCentreX(line: PageLine, offset: number): number | null {
  const s = spanAt(line, offset);
  if (!s) return null;
  const len = s.end - s.start || 1;
  return s.x + (s.width * (offset - s.start + 0.5)) / len;
}

function lineInRect(line: PageLine, rect: [number, number, number, number]): boolean {
  const fs = line.fontSize;
  return line.y >= rect[1] - 0.3 * fs && line.y <= rect[3] - 0.1 * fs;
}


/** Trailing .,;: and edge brackets without a partner inside the text are removed. */
export function stripUnpairedEdgePunctuation(raw: string): string {
  let t = raw.trim();
  const count = (s: string, c: string): number => s.split(c).length - 1;
  for (let changed = true; changed && t;) {
    changed = false;
    const last = t[t.length - 1];
    const first = t[0];
    if (/[.,;:]/.test(last)) { t = t.slice(0, -1).trimEnd(); changed = true; continue; }
    if ((last === ')' && count(t, ')') > count(t, '(')) || (last === ']' && count(t, ']') > count(t, '['))) { t = t.slice(0, -1).trimEnd(); changed = true; continue; }
    if ((first === '(' && count(t, '(') > count(t, ')')) || (first === '[' && count(t, '[') > count(t, ']'))) { t = t.slice(1).trimStart(); changed = true; }
  }
  return t;
}

export function planLinkPlacement(page: PageText, rect: [number, number, number, number]): LinkPlacementPlan {
  const [x0, , x1] = rect;
  const chosen: Token[] = [];
  for (const line of page.lines) {
    if (!lineInRect(line, rect)) continue;
    for (const t of tokensOf(line)) {
      let inside = 0;
      for (let i = t.start; i < t.end; i++) {
        const cx = charCentreX(line, i);
        if (cx !== null && cx >= x0 - RECT_SLACK && cx <= x1 + RECT_SLACK) inside++;
      }
      if (inside > 0 && inside * 2 >= t.end - t.start) chosen.push(t);
    }
  }

  if (chosen.length === 0) {
    const inArtifact = page.artifactItems.some((a) => {
      const yb = a.y;
      return a.x < x1 && a.x + a.width > x0 && yb >= rect[1] - 0.3 * a.fontSize && yb <= rect[3];
    });
    return { mode: 'decline', reason: inArtifact ? 'text-in-artifact' : 'no-text-under-annotation' };
  }

  // MCIDs the chosen characters belong to.
  const touched = new Map<number, number>();
  for (const t of chosen) {
    for (let i = t.start; i < t.end; i++) {
      const s = spanAt(t.line, i);
      if (!s) continue;
      if (s.mcid === null) return { mode: 'decline', reason: 'text-without-mcid' };
      touched.set(s.mcid, (touched.get(s.mcid) ?? 0) + 1);
    }
  }

  // Every non-space character on the page per MCID, to tell whole from partial coverage.
  const totals = new Map<number, number>();
  for (const line of page.lines) {
    for (const s of line.spans) {
      if (s.mcid === null || !touched.has(s.mcid)) continue;
      const n = line.text.slice(s.start, s.end).replace(/\s/g, '').length;
      totals.set(s.mcid, (totals.get(s.mcid) ?? 0) + n);
    }
  }
  const partial = [...touched.keys()].filter((m) => (touched.get(m) ?? 0) < (totals.get(m) ?? 0));

  if (partial.length === 0) {
    const order = new Map<number, number>();
    for (const line of page.lines) for (const s of line.spans) if (s.mcid !== null && touched.has(s.mcid) && !order.has(s.mcid)) order.set(s.mcid, s.streamIndex);
    const mcids = [...touched.keys()].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    return { mode: 'whole-mcid', mcids, chars: mcids.map((m) => totals.get(m) ?? 0) };
  }
  // One fragment per (line, MCID): the covered characters of that span on that line.
  const fragments: PlacementFragment[] = [];
  const byLine = new Map<PageLine, Token[]>();
  for (const t of chosen) byLine.set(t.line, [...(byLine.get(t.line) ?? []), t]);
  for (const [line, toks] of byLine) {
    const ranges: Array<{ mcid: number; start: number; end: number }> = [];
    for (const t of toks) {
      for (let i = t.start; i < t.end; i++) {
        const sp = spanAt(line, i);
        if (!sp || sp.mcid === null) continue;
        const last = ranges[ranges.length - 1];
        if (last && last.mcid === sp.mcid && i <= last.end + 1) last.end = i + 1;
        else ranges.push({ mcid: sp.mcid, start: i, end: i + 1 });
      }
    }
    for (const r of ranges) {
      const raw = line.text.slice(r.start, r.end);
      // Sentence punctuation the rect barely touched is left out; a bracket
      // only when it has no partner inside the label ("API(v2)" keeps its ")").
      const text = stripUnpairedEdgePunctuation(raw);
      if (!text) continue;
      const at = r.start + raw.indexOf(text);
      fragments.push({ text, mcid: r.mcid, ...textOccurrence(page, line, at, text) });
    }
  }
  if (fragments.length === 0) return { mode: 'decline', reason: 'no-text-under-annotation' };
  return { mode: 'splice', fragments };
}
