/**
 * Pagination furniture shared by Seam-C's tagging (struct-tree-builder.ts) and
 * the Artifact-unwrap fixes (pdf/artifact-pagination.ts): the page bands running
 * heads and page numbers sit in, and what a page number looks like.
 */

/**
 * Running-head bands: the top 12% and bottom 10% of the visible page
 * (CropBox) -- artifact-marker.ts's HEADER/FOOTER_HEIGHT_RATIO, the bands
 * the header/footer-content validator judges running text by.
 */
export const RUNNING_HEAD_BANDS = { header: 0.12, footer: 0.10 } as const;

/** A page number: up to four digits, or a well-formed roman numeral from i to lxxxix (front matter), in one
 *  case, alone. A lone letter that is not such a numeral (a figure's "c") is not one. */
const ROMAN_1_TO_89 = '(?=[ivxl])(?:xl|l?x{0,3})(?:ix|iv|v?i{0,3})';
export const PAGE_NUMBER_TEXT = new RegExp(`^\\s*(?:\\d{1,4}|${ROMAN_1_TO_89}|${ROMAN_1_TO_89.toUpperCase()})\\s*$`);
