/**
 * Detects a leaked form/field-label prefix on a document title (e.g. a
 * metadata-entry tool left "Description: " or "Title: " in front of the
 * real title -- found on a real title whose Info /Title and XMP dc:title
 * both read "Description: <the actual book title>"). Shared between
 * pdf-structure.validator.ts's detection checks and pdf-modifier.service.ts's
 * auto-fix, so both agree on what counts as "a label prefix" and on what
 * "the rest matches the first H1 or the cover" means.
 */

// A short word/phrase (not the whole title) immediately followed by a colon
// and then real content -- "Description: Real Title", "Title: Real Title",
// "Document Title: Real Title". Capped at 30 chars so a title that merely
// CONTAINS a colon further in (e.g. a subtitle, "Real Title: A Subtitle")
// isn't misread as a label -- a field label is always short.
const FIELD_LABEL_PREFIX_RE = /^\s*([A-Za-z][A-Za-z ''-]{0,29}):\s*(\S.*)$/;

export interface TitleFieldLabelMatch {
  label: string;
  rest: string;
}

/** If `title` starts with a short "Label:" prefix, returns the label and the rest; otherwise null. */
export function detectTitleFieldLabel(title: string): TitleFieldLabelMatch | null {
  const m = FIELD_LABEL_PREFIX_RE.exec(title);
  if (!m) return null;
  const rest = m[2].trim();
  if (!rest) return null;
  return { label: m[1].trim(), rest };
}

/** Case/whitespace-insensitive normalization for comparing two title-ish strings. */
export function normalizeTitleForMatch(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.,;:!?]+$/, '');
}

/**
 * Loose match: equal once normalized, or one contains the other (so a cover
 * that adds a subtitle, or a title with a trailing subtitle the H1 omits,
 * still counts as matching).
 */
export function titleLooselyMatches(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const na = normalizeTitleForMatch(a);
  const nb = normalizeTitleForMatch(b);
  if (!na || !nb) return false;
  return na === nb || na.includes(nb) || nb.includes(na);
}
