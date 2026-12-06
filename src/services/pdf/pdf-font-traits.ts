/**
 * Weight, family and encoding width of a page's font resources, read from the
 * font dictionaries (pdf-lib) rather than from a render pass.
 *
 * - bold: the BaseFont name says so (Bold, Black, Heavy, Semibold, Demi), or
 *   the descriptor's /FontWeight is 600+, or its ForceBold flag is set.
 * - family: the BaseFont name without its subset prefix ("ABCDEF+") and
 *   without its style suffix ("-Bold", ",Italic").
 * - simple: a one-byte font (anything but Type0), whose string bytes can be
 *   read as characters.
 */

import { PDFArray, PDFDict, PDFName, PDFNumber } from 'pdf-lib';

export interface FontTraits { bold: boolean; simple: boolean; family: string }

const BOLD_FONT_NAME = /bold|black|heavy|semibold|demi/i;
const FORCE_BOLD_FLAG = 1 << 18;
const UNKNOWN: FontTraits = { bold: false, simple: true, family: '' };

export function fontFamilyOf(baseFont: string): string {
  return baseFont.replace(/^\//, '').replace(/^[A-Z]{6}\+/, '').split(/[-,]/)[0];
}

/** Traits by font resource name (without the slash) for one page; cached per name. */
export function pageFontTraits(page: { node: { Resources(): PDFDict | undefined } }): (name: string) => FontTraits {
  const cache = new Map<string, FontTraits>();
  let fonts: PDFDict | undefined;
  try {
    const f = page.node.Resources()?.lookup(PDFName.of('Font'));
    fonts = f instanceof PDFDict ? f : undefined;
  } catch { fonts = undefined; }
  return (name: string): FontTraits => {
    const hit = cache.get(name);
    if (hit) return hit;
    let traits = UNKNOWN;
    try {
      const font = fonts?.lookup(PDFName.of(name));
      if (font instanceof PDFDict) {
        const subtype = font.get(PDFName.of('Subtype'))?.toString();
        let desc = font.lookup(PDFName.of('FontDescriptor'));
        if (subtype === '/Type0') {
          const kids = font.lookup(PDFName.of('DescendantFonts'));
          const kid = kids instanceof PDFArray ? kids.lookup(0) : undefined;
          if (kid instanceof PDFDict) desc = kid.lookup(PDFName.of('FontDescriptor'));
        }
        const base = font.get(PDFName.of('BaseFont'))?.toString() ?? '';
        let bold = BOLD_FONT_NAME.test(base);
        if (desc instanceof PDFDict) {
          const weight = desc.lookup(PDFName.of('FontWeight'));
          const flags = desc.lookup(PDFName.of('Flags'));
          if (weight instanceof PDFNumber && weight.asNumber() >= 600) bold = true;
          if (flags instanceof PDFNumber && (flags.asNumber() & FORCE_BOLD_FLAG) !== 0) bold = true;
        }
        traits = { bold, simple: subtype !== '/Type0', family: fontFamilyOf(base) };
      }
    } catch { /* unreadable font: unknown traits */ }
    cache.set(name, traits);
    return traits;
  };
}
