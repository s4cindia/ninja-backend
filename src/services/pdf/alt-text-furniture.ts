/**
 * Text printed inside a Figure that is never its alt text: a production slug
 * the layout software leaves on the page, and a photo credit. The alt-text
 * drafter grounds a Figure's alt in the Figure's own text when it has no
 * image to look at (or the image was judged decorative), and copies short
 * text in as-is, so without these checks a slug or a credit became the
 * Figure's whole alt. Also the math-evidence check the inline-math
 * (formula-transcript) drafting step needs before it treats a Figure's text
 * as an expression.
 */
import { looksLikeProductionStamp } from './pdf-content-stream-io';

/**
 * A production slug in a header or footer (a job/author/file-code line the
 * layout software leaves in the margin, often hidden): four or more
 * slash-separated parts, each one or two words of letters, digits, dots,
 * hyphens or underscores. Wider than looksLikeProductionStamp (which allows no
 * spaces or underscores). A URL or web path (a part starting with a dot, or a
 * part with a domain-like "letters.letters") is never one: a reference list
 * running into the footer wraps URLs onto lines of their own.
 */
const HEADER_FOOTER_STAMP = /^[\w.-]+(?: [\w.-]+)?(?:\/[\w.-]+(?: [\w.-]+)?){3,}$/;
const WEB_PATH = /(?:^|\/)\.|[A-Za-z]{2,}\.[A-Za-z]{2,}/;

/** Seam-C's header/footer slug rule (struct-tree-builder.ts): see HEADER_FOOTER_STAMP. */
export function isHeaderFooterStamp(text: string): boolean {
  return HEADER_FOOTER_STAMP.test(text) && !WEB_PATH.test(text);
}

/**
 * Text drawn one glyph at a time comes back with a space between every
 * letter. When most of the words are single characters, runs of them are
 * joined back into words (the gaps between the real words are lost with the
 * spacing, so each run becomes one word); a dot, hyphen or underscore joins
 * the run it sits in, a slash or other mark stands alone. Other text is
 * returned unchanged.
 */
const RUN_CHAR = /^[\p{L}\p{N}._-]$/u;
export function collapseLetterSpacing(text: string): string {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 4) return text.trim();
  const single = tokens.filter((t) => t.length === 1).length;
  if (single / tokens.length < 0.7) return text.trim();
  const out: string[] = [];
  let run = '';
  for (const t of tokens) {
    if (RUN_CHAR.test(t)) {
      run += t;
      continue;
    }
    if (run) out.push(run);
    run = '';
    out.push(t);
  }
  if (run) out.push(run);
  return out.join(' ');
}

/** Shortest letter-digit word that counts as a job or file code ("Q1" is a label). */
const SLUG_CODE_MIN_CHARS = 4;

/**
 * A production slug, in either shape: Seam-C's figure-zone rule
 * (looksLikeProductionStamp: three or more parts, no spaces) or its
 * header/footer rule (four or more parts, one or two words each). Letter
 * spacing is undone first, and spaces around the slashes are dropped.
 * Inside a Figure the text must also carry a code: one word of at least
 * SLUG_CODE_MIN_CHARS characters mixing letters and digits (a job, file or
 * figure code such as "Q1234" or "ch02.04"). A slug-only Figure is retagged
 * as an Artifact, so anything a reader needs stays content: labels joined by
 * slashes ("Yes/No/Maybe/Unsure"), a date ("12/25/2026"), a run of numbers
 * ("10/20/30"), numbered labels ("Step 1/Step 2/Step 3/Step 4") or short
 * letter-digit labels ("Q1/Q2/Q3/Q4"). A web path is never a slug, in either
 * shape.
 */
export function looksLikeProductionSlug(text: string): boolean {
  const t = collapseLetterSpacing(text).replace(/\s*\/\s*/g, '/').trim();
  if (t.length === 0 || WEB_PATH.test(t)) return false;
  if (!t.split(/[\s/]+/).some((w) => w.length >= SLUG_CODE_MIN_CHARS && /\p{L}/u.test(w) && /\d/.test(w))) return false;
  return looksLikeProductionStamp(t) || isHeaderFooterStamp(t);
}

/** Longest text still read as a credit line: a credit is one short line. */
const PHOTO_CREDIT_MAX_LENGTH = 120;

/** A stock or news picture agency, as credit lines name them. */
const PICTURE_AGENCY_NAMES =
  '(?:getty\\s*images|shutter\\s*stock|istock(?:\\s*photo)?|alamy|adobe\\s*stock|dreamstime|depositphotos|123rf|corbis|reuters|ap\\s*photo|associated\\s*press|science\\s*photo\\s*library|superstock|masterfile|age\\s*fotostock)';

/**
 * An agency named the way a credit names it: standing alone, or set off by
 * a credit separator ("/", "|", ",", ":", "\u00a9", a dash, "via") before it and
 * a separator or the end after it ("Jane Doe/Studio/Shutterstock",
 * "Getty Images"). An agency in running words ("Reuters headquarters in
 * London") is a label, not a credit.
 */
const AGENCY_CREDIT = new RegExp(
  `(?:^|[/|,:\u00a9\u2013\u2014-]\\s*|\\bvia\\s+)${PICTURE_AGENCY_NAMES}(?:\\.com)?\\s*(?:[/|,;.)]|$)`,
  'i'
);

/**
 * The same agency test with every space removed, for a credit whose spacing
 * is broken at random inside its words ("i St oc kphot o/Get t y Images",
 * as text pieces split for kerning come back): undoing letter spacing can't
 * mend it, because most of its pieces are longer than one letter. The
 * agency must still be set off as a credit sets it: a separator before it
 * and a separator or the end after it, or, at the start of the text, a
 * separator after it. Alone, a squeezed agency name may be an ordinary
 * label ("Master file" squeezes to an agency's name).
 */
const SQUEEZED_AGENCY = PICTURE_AGENCY_NAMES.replace(/\\s\*/g, '');
const SQUEEZED_AGENCY_CREDIT = new RegExp(
  `(?:[/|,:\u00a9\u2013\u2014-]${SQUEEZED_AGENCY}(?:\\.com)?(?:[/|,;.)]|$)|^${SQUEEZED_AGENCY}(?:\\.com)?[/|,;])`,
  'i'
);

/** How a credit line starts: "Photo by", "Photo:", "Credit:", "Courtesy of", a copyright sign. */
const CREDIT_LEAD =
  /^(?:(?:photo(?:graph)?|image|picture)\s+(?:by|credit|courtesy)\b|photo(?:graph)?\s*:|credits?\s*:|courtesy\s+of\b|©|\(c\)\s|copyright\b)/i;

/**
 * The same openings with the spaces gone, as undoing letter spacing leaves
 * them ("P h o t o b y S a m" collapses to "PhotobySam").
 */
const COMPACT_CREDIT_LEAD = /^(?:(?:photo(?:graph)?|image|picture)(?:by|credit|courtesy)|courtesyof)/i;

/**
 * A photo credit line: short, and naming a picture agency the way a credit
 * does, or opening the way a credit does. Letter spacing is undone first;
 * spacing broken inside words is checked with the spaces removed.
 */
export function looksLikePhotoCredit(text: string): boolean {
  const t = collapseLetterSpacing(text);
  if (t.length === 0 || t.length > PHOTO_CREDIT_MAX_LENGTH) return false;
  if (AGENCY_CREDIT.test(t) || CREDIT_LEAD.test(t)) return true;
  if (t !== text.trim() && COMPACT_CREDIT_LEAD.test(t)) return true;
  const squeezed = t.replace(/\s+/g, '');
  return squeezed !== t && SQUEEZED_AGENCY_CREDIT.test(squeezed);
}

/** A slug or a credit: Figure text that is never alt text. */
export function isAltFurniture(text: string): boolean {
  return looksLikeProductionSlug(text) || looksLikePhotoCredit(text);
}

/** A math operator as the ASCII-only transcript can carry it. */
const MATH_OPERATOR = /[=+<>^]/;
/** A raised/lowered/smaller-script piece this short reads as a sub- or superscript. */
const SCRIPT_PIECE_MAX_CHARS = 3;

/**
 * Whether a buildFormulaTranscript transcript ('[label] "text"' per fragment
 * line, after a header line; an undecodable glyph is [symbol]) shows any sign of math: an undecodable symbol,
 * a math operator, or a raised, lowered or smaller-script piece of at most
 * three characters. A label set in two type sizes reads as "lowered" and
 * "smaller-script" too, and the drafting prompt says those mark subscripts,
 * so ordinary words with none of these signs are not drafted as math.
 */
export function transcriptHasMathEvidence(transcript: string): boolean {
  for (const line of transcript.split('\n')) {
    const m = /^\[(main|raised|lowered|smaller-script)\]\s?(.*)$/.exec(line.trim());
    if (!m) continue;
    const [, label, text] = m;
    if (text.includes('[symbol]')) return true;
    if (MATH_OPERATOR.test(text)) return true;
    if (label !== 'main') {
      // Each readable piece is quoted ("XL"): count only its characters.
      const chars = text.replace(/["\s]/g, '');
      if (chars.length > 0 && chars.length <= SCRIPT_PIECE_MAX_CHARS) return true;
    }
  }
  return false;
}
