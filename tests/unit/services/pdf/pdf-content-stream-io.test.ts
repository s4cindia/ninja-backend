import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFRef, StandardFonts } from 'pdf-lib';
import {
  decodePageContent,
  pageContentDecodeIncomplete,
  writePageContent,
  pageContentMcids,
  orderedPageContentMcids,
  mcidHasImageOrVectorContent,
  extractMcidText,
  mcidHasDrawableContent,
  mcidHasAccessibilityOverrideProperty,
  pageHasNamedPropertyListBdc,
} from '../../../../src/services/pdf/pdf-content-stream-io';

// Regression coverage for the exact decode/write logic previously inlined in
// pdf-modifier.service.ts's private decodePageContent — that method now
// delegates here, so this test locks the behavior both share.

async function realPdf(): Promise<PDFDocument> {
  const src = await PDFDocument.create();
  const page = src.addPage([400, 600]);
  const font = await src.embedFont(StandardFonts.Helvetica);
  page.drawText('Hello world', { x: 50, y: 500, size: 14, font });
  // save + reload so the text draw is flushed into a real, loadable content stream
  return PDFDocument.load(await src.save());
}

describe('decodePageContent', () => {
  it('decodes a real content stream to a latin1 string containing the page operators', async () => {
    const doc = await realPdf();
    const content = decodePageContent(doc, 1);
    expect(content).toBeTruthy();
    expect(content).toContain('Tj'); // text-show operator from drawText
    expect(content).toContain('BT');
    expect(content).toContain('ET');
  });

  it('returns null for an out-of-range page rather than throwing', async () => {
    const doc = await realPdf();
    expect(decodePageContent(doc, 99)).toBeNull();
  });

  // Real, confirmed incident (X6.pdf, 2026-11-10):
  // a /Contents array whose boundary falls right between a /Tf operator and
  // the tag that needs it glued the two segments' adjacent tokens into one
  // unrecognized token when concatenated with no separator -- silently
  // losing the font-selection operator from that point on. PDF32000 §7.8.2
  // guarantees each array element is internally a complete token sequence,
  // but says nothing about whitespace AT the boundary, so this is a real,
  // legal shape a conforming producer can emit.
  it('inserts a newline between /Contents array elements, so a token split across the boundary (no trailing/leading whitespace on either side) decodes as two separate tokens, not one glued one', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 600]);

    // Segment 1 ends with "Tf" (no trailing whitespace); segment 2 begins
    // with "BMC" (no leading whitespace) -- naive concatenation would glue
    // them into the single, unrecognized token "TfBMC".
    const seg1 = doc.context.register(doc.context.stream('/F1 12 Tf'));
    const seg2 = doc.context.register(doc.context.stream('BMC'));
    page.node.set(PDFName.of('Contents'), doc.context.obj([seg1, seg2]));

    const content = decodePageContent(doc, 1)!;
    expect(content).toContain('Tf');
    expect(content).toContain('BMC');
    expect(content).not.toContain('TfBMC');
    // The two segments are joined by exactly one inserted newline -- not
    // reproducing any original formatting that genuinely wasn't there, the
    // minimum needed to keep the boundary tokens apart.
    expect(content).toBe('/F1 12 Tf\nBMC');
  });
});

describe('writePageContent', () => {
  it('round-trips: content written back is what gets decoded next', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    const modified = original + '\n% a harmless comment appended for this test\n';

    writePageContent(doc, 1, modified);

    const reDecoded = decodePageContent(doc, 1);
    expect(reDecoded).toBe(modified);
  });

  it('survives a save/reload cycle (the new stream is really persisted, not just in-memory)', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    const appended = original + '\nq 1 0 0 RG 0 0 10 10 re S Q\n';

    writePageContent(doc, 1, appended);
    const reloaded = await PDFDocument.load(await doc.save());

    const finalContent = decodePageContent(reloaded, 1);
    expect(finalContent).toContain('1 0 0 RG');
    expect(finalContent).toContain('Tj'); // original text-show operator preserved
  });
});

describe('pageContentMcids', () => {
  it('collects every MCID opened via a plain << /MCID n >> BDC', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `${original}\n/P << /MCID 3 >> BDC\nq Q\nEMC\n/P << /MCID 5 >> BDC\nq Q\nEMC\n`);

    expect(pageContentMcids(doc, 1)).toEqual(new Set([3, 5]));
  });

  /**
   * CodeRabbit finding on PR #531: the original regex only matched a BDC
   * property dict containing /MCID as its sole entry -- a real, valid
   * sequence like `<< /Lang (en-US) /MCID 7 >> BDC` (other keys alongside
   * /MCID, e.g. a language override) would silently fail to match, making
   * the page-resolution fallback wrongly reject an element that genuinely
   * belongs to the target page.
   */
  it('collects an MCID from a BDC property dict that carries other keys alongside /MCID', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `${original}\n/Span << /Lang (en-US) /MCID 7 /Alt (a note) >> BDC\nq Q\nEMC\n`);

    expect(pageContentMcids(doc, 1)).toEqual(new Set([7]));
  });

  it('ignores a BDC with no /MCID at all (e.g. an Artifact/OC property dict)', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `${original}\n/OC << /Name (Layer1) >> BDC\nq Q\nEMC\n`);

    expect(pageContentMcids(doc, 1)).toEqual(new Set());
  });

  it('returns null for an out-of-range page rather than throwing', async () => {
    const doc = await realPdf();
    expect(pageContentMcids(doc, 99)).toBeNull();
  });

  /**
   * Real, load-bearing bug found live on T1
   * (2026-11-07): a dict ending in a nested `<...>` HEX STRING immediately
   * followed by the dict's own closing `>>` -- e.g.
   * `<</MCID 7 /ActualText<FEFF0041>>>` -- produces three consecutive `>`
   * characters. The naive "any char not followed by >>" loop stopped one
   * character too early (right before the hex string's OWN closing `>`,
   * since the lookahead saw '>>' starting there), then failed to match the
   * required literal `>>` immediately after (what's actually there is a
   * THIRD `>`) -- silently dropping the whole BDC occurrence, MCID
   * included. Confirmed real: this exact shape is how InDesign encodes a
   * multi-byte /ActualText value, and once a real /MCID got written into
   * one of these dicts (pdf-structure-writer.service.ts's own
   * fixActualTextMissingMcid, PR #781), this function's own undercount of
   * "next available MCID" collided with /ParentTree's real, already-
   * correct entry count, causing a real downstream extendParentTree
   * contiguity failure on an unrelated fixer (buildFigureFromImage) that
   * merely happened to run on the same page afterward.
   */
  it('collects an MCID from a dict ending in a nested hex-string value immediately followed by the dict\'s own closing ">>"', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `${original}\n/Span<</MCID 7 /ActualText<FEFF0041>>> BDC\n(A)Tj\nEMC\n`);

    expect(pageContentMcids(doc, 1)).toEqual(new Set([7]));
  });

  it('collects MCIDs from several consecutive hex-ActualText dicts in a row (the real running-header shape)', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    const run =
      '/Span<</MCID 7 /ActualText<FEFF0041>>> BDC\n(A)Tj\nEMC ' +
      '/Span<</MCID 8 /ActualText<FEFF0042>>> BDC\n(B)Tj\nEMC\n';
    writePageContent(doc, 1, `${original}\n${run}`);

    expect(pageContentMcids(doc, 1)).toEqual(new Set([7, 8]));
  });

  it('still correctly stops at the dict\'s own close when a hex string is followed by MORE dict entries, not just the close', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `${original}\n/Span<</ActualText<FEFF0041> /MCID 9>> BDC\n(A)Tj\nEMC\n`);

    expect(pageContentMcids(doc, 1)).toEqual(new Set([9]));
  });
});

describe('mcidHasImageOrVectorContent / extractMcidText -- nested marked content exclusion', () => {
  it('detects direct image/vector/text content under an mcid with no nesting at all', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `${original}\n/Figure <</MCID 10>> BDC\nq 0 0 10 10 re f Q\n(hello)Tj\nEMC\n`);
    const content = decodePageContent(doc, 1)!;

    expect(mcidHasImageOrVectorContent(content, 10)).toBe(true);
    expect(extractMcidText(content, 10)).toBe('hello');
  });

  /**
   * Real bug, 2026-11-25 (T4's own page-90 Figure, MCID 8): the outer
   * Figure opens, then immediately opens a nested `/Artifact BMC` whose
   * matching EMC doesn't appear until AFTER a real image Do and a page's
   * worth of vector-art strokes. measure.py's own _state() correctly
   * attributes all of that to the nested Artifact, not the outer Figure
   * (Artifact content is never part of the accessible structure) --
   * which is how this Figure was confirmed "empty" despite visibly
   * containing an image and vector paint. Before this fix,
   * mcidHasImageOrVectorContent/extractMcidText scanned the WHOLE outer
   * span including nested regions, reporting "has content" for a Figure
   * with nothing actually exposed as its own -- which then got sent to
   * vision for alt text and hallucinated a description for a region with
   * nothing real to look at.
   */
  it('excludes drawing and text nested inside a child /Artifact span, even when that Artifact\'s own EMC is positioned late (after the real content)', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(
      doc,
      1,
      `${original}\n/Figure <</MCID 8>> BDC\nq 357 11 224 306 re W n\n/Artifact BMC\n(credit line)Tj\nq 1 0 0 1 0 0 cm 0 0 m 10 10 l S Q\n/Im0 Do\nEMC\nQ\nEMC\n`
    );
    const content = decodePageContent(doc, 1)!;

    expect(mcidHasImageOrVectorContent(content, 8)).toBe(false);
    expect(extractMcidText(content, 8)).toBe('');
  });

  it('excludes content nested inside a child struct element (another real MCID), attributing it only to the inner one', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `${original}\n/Figure <</MCID 6>> BDC\n/Figure <</MCID 4>> BDC\n/Im0 Do\nEMC\nEMC\n`);
    const content = decodePageContent(doc, 1)!;

    expect(mcidHasImageOrVectorContent(content, 6)).toBe(false);
    expect(mcidHasImageOrVectorContent(content, 4)).toBe(true);
  });

  it('still finds direct content that comes AFTER a nested span closes, within the same outer mcid', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `${original}\n/Figure <</MCID 11>> BDC\n/Artifact BMC\n(stamp)Tj\nEMC\n(real caption)Tj\nEMC\n`);
    const content = decodePageContent(doc, 1)!;

    expect(extractMcidText(content, 11)).toBe('real caption');
  });

  /**
   * Real, destructive bug found live via sweepEmptyStructuralLeaves's own
   * validation (Q1-run1-fixed.pdf, 2026-12-19), right after the dotAll and
   * TJ-array bracket fixes, on the SAME document: a nested BDC/BMC with
   * NEITHER /Artifact NOR its own /MCID (e.g. a /Span carrying only
   * /ActualText, no /MCID at all) used to be excluded unconditionally, the
   * same as a real nested struct element or an Artifact. But measure.py's
   * own _state() skips straight past a plain "other" stack entry to the
   * nearest real MCID underneath -- it's transparent, not a claim. Real
   * text drawn inside such a wrapper, with no other struct element to
   * belong to, was silently discarded, making the OUTER leaf (P, LBody)
   * read as empty and get wrongly removed.
   */
  it('still attributes text drawn inside a nested BDC with no /Artifact and no /MCID of its own to the enclosing mcid', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(
      doc,
      1,
      `${original}\n/P <</MCID 40>> BDC\n/Span<</ActualText<FEFF0041>>> BDC\n(real text)Tj\nEMC\nEMC\n`,
    );
    const content = decodePageContent(doc, 1)!;

    expect(extractMcidText(content, 40)).toBe('real text');
  });

  it('still excludes text drawn inside a nested MCID-bearing struct element even when it sits inside an outer non-MCID wrapper', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(
      doc,
      1,
      `${original}\n/P <</MCID 41>> BDC\n/Span<</ActualText<FEFF0041>>> BDC\n/Span <</MCID 42>> BDC\n(child text)Tj\nEMC\n(own text)Tj\nEMC\nEMC\n`,
    );
    const content = decodePageContent(doc, 1)!;

    // "child text" belongs to the real nested mcid 42, not the outer mcid 41.
    expect(extractMcidText(content, 41)).toBe('own text');
    expect(extractMcidText(content, 42)).toBe('child text');
  });

  it('still excludes everything under an /Artifact even when a real MCID-bearing struct element is nested inside it (matches measure.py: artifact anywhere in the stack wins unconditionally)', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(
      doc,
      1,
      `${original}\n/Figure <</MCID 50>> BDC\n/Artifact BMC\n/Span <</MCID 51>> BDC\n(buried)Tj\nEMC\nEMC\nEMC\n`,
    );
    const content = decodePageContent(doc, 1)!;

    expect(extractMcidText(content, 50)).toBe('');
  });
});

describe('extractMcidText -- backslash-EOL line-continuation escape (PDF32000-1:2008 Table 3)', () => {
  /**
   * Real, destructive bug found live via sweepEmptyStructuralLeaves's own
   * validation (Q1-run1-fixed.pdf, 2026-12-19): a literal string broken
   * across source lines with a bare `\` immediately followed by a raw
   * CR/LF byte (not the two-character `\n`/`\r` escapes) is a legal
   * zero-width continuation, not a real escaped character. Without the `s`
   * (dotAll) flag, `.` in `\\.` can't match that raw CR/LF, so the
   * alternation (?:\\.|[^()\\])* halts right at the backslash (neither
   * alternative matches it), leaving the required closing `)` unmatched --
   * the whole Tj call silently fails to match, and real drawn text reads
   * as empty. On a real 805-page trial document this made
   * sweepEmptyStructuralLeaves wrongly remove 103 content-bearing leaves.
   */
  it('still extracts text from a Tj string broken across lines with a backslash-CR continuation, instead of matching nothing at all', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `${original}\n/Span <</MCID 20>> BDC\n(before\\\rafter)Tj\nEMC\n`);
    const content = decodePageContent(doc, 1)!;

    const text = extractMcidText(content, 20);
    expect(text).not.toBe(''); // pre-fix: the whole Tj call failed to match, returning no text
    expect(text).toContain('before');
    expect(text).toContain('after');
    expect(text.trim().length).toBeGreaterThan(0);
  });

  it('also handles a backslash-LF and a backslash-CRLF continuation the same way', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(
      doc,
      1,
      `${original}\n/Span <</MCID 21>> BDC\n(lf\\\nsplit)Tj\nEMC\n/Span <</MCID 22>> BDC\n(crlf\\\r\nsplit)Tj\nEMC\n`,
    );
    const content = decodePageContent(doc, 1)!;

    const lf = extractMcidText(content, 21);
    const crlf = extractMcidText(content, 22);
    expect(lf).toContain('lf');
    expect(lf).toContain('split');
    expect(lf.trim().length).toBeGreaterThan(0);
    expect(crlf).toContain('crlf');
    expect(crlf).toContain('split');
    expect(crlf.trim().length).toBeGreaterThan(0);
  });
});

describe('extractMcidText -- literal "[" or "]" inside a TJ array\'s own string operand', () => {
  /**
   * Real, destructive bug found live via sweepEmptyStructuralLeaves's own
   * validation (Q1-run1-fixed.pdf, 2026-12-19), found right after the
   * backslash-EOL fix above on the SAME document: a TJ array's string
   * operand can legally contain a literal, unescaped `[` or `]` as part of
   * its own text (PDF32000-1:2008 §7.3.4.2 -- only `(`, `)`, `\` are
   * special inside a literal string). The array-matching alternative's
   * fallback `[^[\]\\]` treated every `[`/`]` byte as array-structural
   * regardless of whether it sat inside a nested `(...)` string, so a
   * bracket in the TEXT -- e.g. `[(Appendix [3)20 (Notes], continued)]TJ`
   * -- made it misread the string's own bracket as the array's
   * opener/closer, failing to find the real one at all. Same "whole
   * operand silently fails to match" failure as the dotAll bug, different
   * trigger byte.
   */
  it('still extracts text from a TJ array whose string operand contains a literal "[" and "]"', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(
      doc,
      1,
      `${original}\n/Span <</MCID 30>> BDC\n[(Appendix [3)20 (Notes], continued)]TJ\nEMC\n`,
    );
    const content = decodePageContent(doc, 1)!;

    const text = extractMcidText(content, 30);
    expect(text).not.toBe(''); // pre-fix: the whole TJ call failed to match, returning no text
    expect(text).toContain('Appendix [3');
    expect(text).toContain('Notes], continued');
  });

  it('still correctly finds the real array close when the string operand has no brackets at all', async () => {
    const doc = await realPdf();
    const original = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `${original}\n/Span <</MCID 31>> BDC\n[(plain)20 (text)]TJ\nEMC\n`);
    const content = decodePageContent(doc, 1)!;

    expect(extractMcidText(content, 31)).toBe('plaintext');
  });
});

describe('orderedPageContentMcids', () => {
  it('returns MCIDs in document order with their own byte offsets, including the hex-ActualText shape', () => {
    const content = '/Span<</MCID 7 /ActualText<FEFF0041>>> BDC\n(A)Tj\nEMC /P <</MCID 8>> BDC\n(B)Tj\nEMC\n';
    const result = orderedPageContentMcids(content);
    expect(result.map((r) => r.mcid)).toEqual([7, 8]);
    expect(result[0].start).toBe(content.indexOf('<<'));
    expect(result[1].start).toBeGreaterThan(result[0].start);
  });
});

describe('mcidHasImageOrVectorContent -- text is not an operator', () => {
  it('ignores stand-alone letters inside a show string that spell a paint operator', () => {
    const content = '/Figure <</MCID 0>> BDC BT /F1 11 Tf 50 700 Td (it s f S B b F) Tj [(a) -20 (s)] TJ <73> Tj ET EMC';
    expect(mcidHasImageOrVectorContent(content, 0)).toBe(false);
  });
  it('still sees real paint operators, and strings with nested or escaped parentheses', () => {
    // An escaped ")" inside the string doesn't close it, so its "s" stays text.
    const textOnly = '/Figure <</MCID 0>> BDC BT (a (nested) \\) s) Tj ET EMC';
    expect(mcidHasImageOrVectorContent(textOnly, 0)).toBe(false);
    expect(mcidHasImageOrVectorContent(textOnly.replace(' EMC', ' 0 0 10 10 re f EMC'), 0)).toBe(true);
  });
  it('still sees an image Do after a dictionary operand', () => {
    expect(mcidHasImageOrVectorContent('/Figure <</MCID 0>> BDC q 10 0 0 10 0 0 cm /Im0 Do Q EMC', 0)).toBe(true);
  });
});

describe('extractMcidText -- visible escaped punctuation (PDF32000-1:2008 7.3.4.2, Table 3)', () => {
  /**
   * Codex finding on PR #1086: collapseEscapes used to replace EVERY
   * backslash escape with a generic space, including `\(`, `\)`, and `\\`,
   * which decode to visible, non-whitespace characters. A paragraph whose
   * only text-show is an escaped punctuation character (e.g. `(\() Tj`,
   * displaying a single open-paren) read as whitespace-only and got
   * removed by sweepEmptyStructuralLeaves. Confirmed real and destructive
   * via a direct repro.
   */
  it('still reads an escaped open-paren as real, non-whitespace content', () => {
    const content = '/P <</MCID 0>> BDC\n(\\() Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('(');
    expect(mcidHasDrawableContent(content, 0)).toBe(true);
  });

  it('still reads an escaped close-paren and backslash as real content', () => {
    const content = '/P <</MCID 0>> BDC\n(\\)\\\\) Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toBe(')\\');
  });

  it('decodes a whitespace escape to real whitespace, not a generic placeholder', () => {
    const content = '/P <</MCID 0>> BDC\n(a\\nb) Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('a\nb');
  });

  it('decodes an octal escape to the byte it represents', () => {
    const content = '/P <</MCID 0>> BDC\n(\\101) Tj\nEMC\n'; // octal 101 = 'A'
    expect(extractMcidText(content, 0)).toBe('A');
  });

  it('still reads a string with ONLY whitespace escapes as whitespace-only (no regression)', () => {
    const content = '/P <</MCID 0>> BDC\n(\\n\\t\\r) Tj\nEMC\n';
    expect(mcidHasDrawableContent(content, 0)).toBe(false);
  });
});

describe('stripNestedMarkedContent -- displayed text that looks like marked-content syntax', () => {
  /**
   * Codex finding on PR #1086: stripNestedMarkedContent's own BDC/BMC/EMC
   * scans didn't skip over literal strings or comments, so a string
   * operand whose TEXT happens to read like a tag (e.g. the word "BMC"
   * inside a sentence) was misread as a real nested Artifact BDC/BMC and
   * had its surrounding real text wrongly excluded. I reproduced
   * `extractMcidText` returning empty for a paragraph literally reading
   * "/Artifact BMC" aloud.
   */
  it('does not mistake a literal string containing marked-content syntax for a real nested tag', () => {
    const content = '/P <</MCID 0>> BDC\n(/Artifact BMC) Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toContain('/Artifact BMC');
    expect(mcidHasDrawableContent(content, 0)).toBe(true);
  });

  it('does not mistake "EMC" inside a comment for a real close, or exclude content after it', () => {
    const content = '/P <</MCID 0>> BDC\n% mentions EMC in a comment\n(Real text) Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toContain('Real text');
  });

  it('still correctly excludes a REAL nested Artifact BDC, unaffected by the string/comment skip', () => {
    const content = '/P <</MCID 0>> BDC\n(Kept) Tj\n/Artifact <</Type /Artifact>> BDC\n(Dropped) Tj\nEMC\n(After) Tj\nEMC\n';
    const text = extractMcidText(content, 0);
    expect(text).toContain('Kept');
    expect(text).toContain('After');
    expect(text).not.toContain('Dropped');
  });

  /**
   * Codex finding on PR #1086: a PDF name token (e.g. a font resource
   * literally named "/EMC") was not recognized as a token distinct from a
   * real EMC operator -- "EMC" is a word-boundary match for the bare
   * MARKED_CONTENT_OPEN_CLOSE_RE regex regardless of what precedes it, and
   * "/" qualifies as a non-word character just as well as whitespace does.
   * I reproduced findMcidContentSpan closing the span (and the sweep
   * removing the paragraph, rootEmptied: true) right before the real text
   * a "/EMC 12 Tf" font-selection operand was invoked to draw.
   */
  it('does not mistake "EMC" inside a resource name for a real close', () => {
    const content = '/P <</MCID 0>> BDC\nBT /EMC 12 Tf (Real text) Tj ET\nEMC\n';
    expect(extractMcidText(content, 0)).toContain('Real text');
    expect(mcidHasDrawableContent(content, 0)).toBe(true);
  });

  it('does not mistake "BDC"/"BMC" inside a resource name for a real nested open, corrupting the depth count', () => {
    const content = '/P <</MCID 0>> BDC\n(Kept) Tj\n/Artifact <</Type /Artifact>> BDC\n/BMC 12 Tf (Dropped) Tj\nEMC\n(After) Tj\nEMC\n';
    const text = extractMcidText(content, 0);
    expect(text).toContain('Kept');
    expect(text).toContain('After');
    expect(text).not.toContain('Dropped');
  });
});

describe('extractMcidText -- a comment between a text operand and its operator (PDF32000-1:2008 7.2)', () => {
  /**
   * Codex finding on PR #1086: whitespace AND a `%`-to-EOL comment both
   * count as a token separator, so a conforming stream can legally place
   * a comment between a string/hex-string/TJ-array operand and the
   * operator that shows it. A bare `\s*` can't consume the comment text,
   * so the whole match failed and extractMcidText returned no text at
   * all. I reproduced the leaf being removed and rootEmptied becoming
   * true for an inline MCID shaped like this.
   */
  it('still extracts text when a comment separates the literal-string operand from Tj', () => {
    const content = '/P <</MCID 0>> BDC\n(Real text) % producer comment\n Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('Real text');
  });

  it('still extracts text when a comment separates the hex-string operand from Tj', () => {
    const content = '/P <</MCID 0>> BDC\n<41> % comment\n Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('A');
  });

  it('still extracts text when a comment separates a TJ array from its operator', () => {
    const content = '/P <</MCID 0>> BDC\n[(Real text)] % comment\n TJ\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('Real text');
  });

  /**
   * Codex finding on PR #1086: a `%` comment appearing INSIDE a TJ array's
   * own body (not just between the array and its operator) is consumed
   * one byte at a time by the array's generic fallback alternative, which
   * deliberately excludes `]` to protect the array's own closing bracket
   * from being swallowed as ordinary content. That means the fallback can
   * never get past a `]` embedded inside the comment's own text, so the
   * overall match fails at the array's real close and extractMcidText
   * returns no text at all. I reproduced the leaf being removed and
   * rootEmptied becoming true.
   */
  it('still extracts text when a comment containing "]" appears inside a TJ array body', () => {
    const content = '/P <</MCID 0>> BDC\n[(Real text) % ] producer comment\n] TJ\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('Real text');
  });
});

describe('extractMcidText -- an odd-length hex string operand (PDF32000-1:2008 7.3.4.3)', () => {
  /**
   * Codex finding on PR #1086: a missing final hex digit is defined by the
   * spec as an implicit trailing 0, not a malformed/empty operand -- "<4>"
   * is the single byte 0x40, not nothing. The decoder used to pair digits
   * two at a time and silently drop an unpaired trailing one, so a leaf
   * whose only text was an odd-length hex string read as empty. I
   * reproduced the leaf being removed and rootEmptied becoming true.
   */
  it('pads a single trailing hex digit with an implicit 0 rather than dropping it', () => {
    const content = '/P <</MCID 0>> BDC\n<4> Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('@');
  });

  it('still decodes the preceding full byte pairs when the final digit is unpaired', () => {
    const content = '/P <</MCID 0>> BDC\n<41424> Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('AB@');
  });
});

describe('extractMcidText -- a NUL byte between a text operand and its operator (PDF32000-1:2008 Table 1)', () => {
  /**
   * Codex finding on PR #1086: PDF32000-1:2008 Table 1 defines NUL (0x00)
   * as legal whitespace alongside space/tab/CR/LF/FF, but JavaScript's
   * `\s` does not include it, so a NUL-separated operand/operator pair
   * (legal, if unusual) failed the match entirely -- a confirmed span with
   * empty extracted text. I reproduced the leaf being removed and
   * rootEmptied becoming true.
   */
  it('still extracts text when a NUL byte separates the literal-string operand from Tj', () => {
    const content = '/P <</MCID 0>> BDC\n(Real text)\x00Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('Real text');
  });

  it('still extracts text when a NUL byte separates the hex-string operand from Tj', () => {
    const content = '/P <</MCID 0>> BDC\n<41>\x00Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('A');
  });

  it('still extracts text when a NUL byte separates a TJ array from its operator', () => {
    const content = '/P <</MCID 0>> BDC\n[(Real text)]\x00TJ\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('Real text');
  });
});

describe('mcidHasImageOrVectorContent -- the sh shading-paint operator (PDF32000-1:2008 8.7.4.3)', () => {
  /**
   * Codex finding on PR #1086: `sh` paints a shading pattern directly --
   * real, visible drawn content, same as a fill/stroke -- but was missing
   * from IMAGE_OR_VECTOR_OPERATOR_RE. An MCID whose only content was a
   * shading-paint invocation (no Do, no fill/stroke path) read as having
   * no image/vector content at all, and (having no text either) got
   * removed by sweepEmptyStructuralLeaves.
   */
  it('recognizes a bare shading-paint invocation as drawable content', () => {
    const content = '/P <</MCID 0>> BDC\n/Sh0 sh\nEMC\n';
    expect(mcidHasImageOrVectorContent(content, 0)).toBe(true);
    expect(mcidHasDrawableContent(content, 0)).toBe(true);
  });
});

describe('extractMcidText -- the "\\"" text-show operator (PDF32000-1:2008 9.4.3, Table 109)', () => {
  /**
   * Codex finding on PR #1086: `"` takes THREE operands (`aw ac string "`,
   * setting word/char spacing then showing `string`) -- previously
   * unrecognized by TEXT_SHOW_RE, which only looked for a trailing `Tj`/`'`.
   * Pre-existing gap, newly destructive via sweepEmptyStructuralLeaves:
   * real text shown only this way read as no text at all.
   */
  it('still extracts text shown via the double-quote operator', () => {
    const content = '/P <</MCID 0>> BDC\n0.1 0.2 (Real text) "\nEMC\n';
    expect(extractMcidText(content, 0)).toContain('Real text');
  });

  it('still extracts text shown via the double-quote operator with a hex string operand', () => {
    const content = '/P <</MCID 0>> BDC\n0.1 0.2 <41>"\nEMC\n';
    expect(extractMcidText(content, 0)).toBe('A');
  });
});

describe('extractMcidText -- BDC property dict spanning a line break', () => {
  /**
   * Codex finding on PR #1086: findBdcTagSpanForMcid cloned BDC_PROPS_RE
   * with a hardcoded `'g'`, discarding its own `s` (dotAll) flag -- the
   * SAME multi-line-dict bug BDC_PROPS_RE's own header comment already
   * documents for its generic fallback, just reintroduced by this specific
   * clone. `pageContentMcids` (which uses BDC_PROPS_RE directly, flags
   * intact) was never affected; only the span-locating path
   * (findMcidContentSpan, used by extractMcidText/mcidHasDrawableContent)
   * was. Confirmed real and destructive: a leaf whose own BDC property dict
   * spans a line break reads as having no span at all, and the sweep
   * removes it.
   */
  it('still extracts text when the BDC property dict itself spans a line break', () => {
    const content = '/P <<\n/MCID 0\n>> BDC\n(Real text) Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toContain('Real text');
  });
});

describe('extractMcidText -- catastrophic backtracking guard in TEXT_SHOW_RE\'s TJ alternative', () => {
  /**
   * claude-review finding on PR #1086: the TJ alternative's fallback
   * `[^[\]\\]` also matched `(` and `<`, so an unterminated or otherwise
   * unmatchable literal string inside a TJ array could be consumed either
   * atomically (the real string alternative) or one byte at a time (the
   * fallback) -- ambiguous, and exponential-backtracking shaped when no
   * valid `]TJ` close is ever found. Runs on untrusted, uploaded PDF
   * content, per MCID, in the request path. Fixed by excluding `(`/`<` from
   * the fallback, so every one always resolves through the atomic
   * alternative, removing the ambiguity outright.
   */
  it('does not hang on a TJ array with many unterminated literal strings', () => {
    const pathological = '/P <</MCID 0>> BDC\n[' + '('.repeat(30) + '\nEMC\n';
    const start = Date.now();
    extractMcidText(pathological, 0);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe('pageHasNamedPropertyListBdc (PDF32000-1:2008 7.8.3.2, Table 320)', () => {
  /**
   * Codex finding on PR #1086: a BDC's own properties operand can be a NAME
   * (resolved via the page's /Resources /Properties), not only an inline
   * dict -- e.g. `/P /P0 BDC`. findBdcTagSpanForMcid/findMcidContentSpan
   * can't locate a span for an MCID opened this way at all (documented,
   * previously-accepted gap). Deliberately page-wide and exported on its
   * own, NOT folded into mcidHasDrawableContent -- claude-review, PR #1086,
   * flagged a prior version that lived inside that shared function as
   * changing the answer for every OTHER caller too (struct-tree-builder's
   * tagging guard, alt-text dispatch). The sweep (empty-leaf-sweep.ts) is
   * the only caller that opts into this page-wide conservative default.
   */
  it('is true when the page has a named property-list BDC', () => {
    expect(pageHasNamedPropertyListBdc('/P /P0 BDC\n(Real text) Tj\nEMC\n')).toBe(true);
  });

  it('is false when the page has none', () => {
    expect(pageHasNamedPropertyListBdc('/P <</MCID 5>> BDC\nEMC\n')).toBe(false);
  });

  it('is false for an ordinary inline-dict BDC, even with other names nearby', () => {
    expect(pageHasNamedPropertyListBdc('/P <</MCID 0>> BDC\n(Real text) Tj\nEMC\n')).toBe(false);
  });
});

describe('mcidHasDrawableContent -- nested balanced parentheses (PDF32000-1:2008 7.3.4.2)', () => {
  /**
   * Codex finding on PR #1086: a literal string can legally contain its own
   * balanced, unescaped parentheses -- e.g. `(Real (nested) text)`. Neither
   * STRING_OPERAND_RE nor TEXT_SHOW_RE's own literal-string alternative can
   * express unbounded nesting depth, so `extractMcidText` returns no text
   * for a span shaped like this -- confirmed real and destructive: without
   * this guard, sweepEmptyStructuralLeaves reads it as empty and removes
   * the leaf.
   */
  it('treats an MCID as having content when its own text has nested balanced parens, even though extractMcidText can\'t read it', () => {
    const content = '/P <</MCID 0>> BDC\n(Real (nested) text) Tj\nEMC\n';
    expect(extractMcidText(content, 0)).toBe(''); // the known limitation, still present
    expect(mcidHasDrawableContent(content, 0)).toBe(true); // but not read as empty
  });

  it('still reports no content for a genuinely empty MCID with no nested parens anywhere', () => {
    const content = '/P <</MCID 0>> BDC\nEMC\n';
    expect(mcidHasDrawableContent(content, 0)).toBe(false);
  });

  it('still finds real content normally for an unnested string, unaffected by the new guard', () => {
    const content = '/P <</MCID 0>> BDC\n(Real text) Tj\nEMC\n';
    expect(mcidHasDrawableContent(content, 0)).toBe(true);
  });
});

describe('mcidHasAccessibilityOverrideProperty -- ActualText/Alt/E on the MCID\'s own properties dict (PDF32000-1:2008 14.9.4/14.9.5)', () => {
  it('recognizes ActualText attached directly to the BDC properties dict', () => {
    const content = '/P <</MCID 0 /ActualText (Replacement)>> BDC\n( ) Tj\nEMC\n';
    expect(mcidHasAccessibilityOverrideProperty(content, 0)).toBe(true);
  });

  it('recognizes Alt attached directly to the BDC properties dict', () => {
    const content = '/Figure <</MCID 0 /Alt (A description)>> BDC\nEMC\n';
    expect(mcidHasAccessibilityOverrideProperty(content, 0)).toBe(true);
  });

  it('recognizes E (abbreviation expansion) attached directly to the BDC properties dict', () => {
    const content = '/Span <</MCID 0 /E (et cetera)>> BDC\n(etc.) Tj\nEMC\n';
    expect(mcidHasAccessibilityOverrideProperty(content, 0)).toBe(true);
  });

  it('returns false when the MCID has none of ActualText/Alt/E of its own', () => {
    const content = '/P <</MCID 0>> BDC\n( ) Tj\nEMC\n';
    expect(mcidHasAccessibilityOverrideProperty(content, 0)).toBe(false);
  });

  it('returns false when no BDC opens the given MCID at all', () => {
    const content = '/P <</MCID 1 /ActualText (Other)>> BDC\nEMC\n';
    expect(mcidHasAccessibilityOverrideProperty(content, 0)).toBe(false);
  });

  it('does not match longer property names that merely start with ActualText, Alt or E', () => {
    const content = '/P <</MCID 0 /ActualTextFoo (Not it) /Altitude (Not it either) /Encoding (Nope)>> BDC\n( ) Tj\nEMC\n';
    expect(mcidHasAccessibilityOverrideProperty(content, 0)).toBe(false);
  });
});

describe('pageContentDecodeIncomplete -- a /Contents segment that fails to decode (Codex review, PR #1086)', () => {
  it('is false for a page whose content decodes fully', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    writePageContent(doc, 1, '(Real text) Tj\n');
    expect(pageContentDecodeIncomplete(doc, 1)).toBe(false);
  });

  it('is true when /Contents is a dangling reference, even though decodePageContent itself returns an empty string rather than null', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([400, 600]);
    const danglingRef = PDFRef.of(99999, 0);
    page.node.set(PDFName.of('Contents'), danglingRef);

    expect(decodePageContent(doc, 1)).toBe('');
    expect(pageContentDecodeIncomplete(doc, 1)).toBe(true);
  });

  it('is true when the page itself is out of range, matching decodePageContent\'s own null return', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([400, 600]);
    expect(decodePageContent(doc, 2)).toBe(null);
    expect(pageContentDecodeIncomplete(doc, 2)).toBe(true);
  });
});
