/**
 * The one set of alt-text length rules. Drafting, the Figures panel and the
 * alt-text audit all read them from here.
 *
 * - Short alt: what /Alt normally holds. At most SHORT_ALT_MAX_LENGTH
 *   characters for every kind of figure. It names what the figure is and its
 *   point.
 * - Long description: the detail of a diagram, chart or multi-panel figure
 *   (labels, values, the order of steps). At most LONG_DESCRIPTION_MAX_LENGTH
 *   characters. When an operator saves one, /Alt holds it and the short alt
 *   is kept in Ninja (see pdf-figures.controller.ts).
 *
 * So the audit accepts an /Alt up to the long-description limit only where a
 * long description belongs there: the figure is complex (a stored diagram or
 * chart classification, or a multi-panel group), or /Alt is one of the job's
 * stored long descriptions. Everywhere else the short-alt limit applies.
 */

/** Shorter than this is "too short" (one or two characters says nothing). */
export const ALT_TEXT_MIN_LENGTH = 3;

/** The longest short alt, for every kind of figure. */
export const SHORT_ALT_MAX_LENGTH = 125;

/** The longest long description. */
export const LONG_DESCRIPTION_MAX_LENGTH = 1000;

/**
 * The longest /Alt the audit accepts for one figure.
 *
 * @param complexFigure - the figure is a diagram, chart or multi-panel figure.
 * @param isLongDescription - /Alt is one of the job's stored long descriptions.
 */
export function maxAltLength(opts: { complexFigure: boolean; isLongDescription: boolean }): number {
  return opts.complexFigure || opts.isLongDescription ? LONG_DESCRIPTION_MAX_LENGTH : SHORT_ALT_MAX_LENGTH;
}

/** What is over a limit in one AI draft, as short phrases (empty when nothing is). */
export function draftLengthProblems(draft: { shortAlt?: string | null; longDescription?: string | null }): string[] {
  const problems: string[] = [];
  const shortLength = draft.shortAlt?.trim().length ?? 0;
  const longLength = draft.longDescription?.trim().length ?? 0;
  if (shortLength > SHORT_ALT_MAX_LENGTH) {
    problems.push(`the short alt text is ${shortLength} characters (limit ${SHORT_ALT_MAX_LENGTH})`);
  }
  if (longLength > LONG_DESCRIPTION_MAX_LENGTH) {
    problems.push(`the long description is ${longLength} characters (limit ${LONG_DESCRIPTION_MAX_LENGTH})`);
  }
  return problems;
}
