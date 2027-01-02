/**
 * Detects a leaked form/field-label prefix on a document title (e.g. a
 * metadata-entry tool left "Description: " or "Title: " in front of the
 * real title -- found on a real title whose Info /Title and XMP dc:title
 * both read "Description: <the actual book title>"). Shared between
 * pdf-structure.validator.ts's detection checks and pdf-modifier.service.ts's
 * auto-fix, so both agree on what counts as "a label prefix" and on what
 * "the rest matches the first H1 or the cover" means.
 */

// Fixed list of known field-label names left by metadata-entry tools or
// Word's PDF export, never inferred from shape/length -- a length- or
// shape-based rule (e.g. "any short word before a colon") also catches a
// real title with a subtitle, such as "The Silent Orchard: A Novel",
// which must never be split into a label + rest.
const FIELD_LABEL_NAMES = [
  'Description',
  'Title',
  'Subject',
  'Keywords',
  'Author',
  'Document title',
  'Untitled',
  'Microsoft Word',
];

const FIELD_LABEL_PREFIX_RE = new RegExp(
  `^\\s*(${FIELD_LABEL_NAMES.map((name) => name.replace(/\s+/g, '\\s+')).join('|')})\\s*[:-]\\s*(\\S.*)$`,
  'i'
);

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
