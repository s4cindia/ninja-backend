import { describe, it, expect, vi, afterEach } from 'vitest';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { pdfModifierService } from '../../../../src/services/pdf/pdf-modifier.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult, PdfPage } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

/**
 * Regression coverage for MATTERHORN-28-004's dispatch routing -- pdfa11y-
 * sourced (UA-28-025): a Link annotation with neither a /Contents entry nor
 * an /Alt on its enclosing structure element.
 *
 * Deterministic, not AI-drafted (ai-analysis.service.ts's own
 * analyzeLinkMissingContents doc comment): the link's own destination (a
 * URI's host/path, an internal GoTo's own target page number, or a GoToR
 * cross-reference's own target file name) is already fully known from the
 * annotation itself, so there's nothing for Gemini to add except cost and a
 * non-exact paraphrase. Always applyMode
 * 'apply-to-pdf' and confidence 1.0, independent of the tenant's own
 * linkTextMode guidance-only/apply-to-pdf choice (DEFAULT_CONFIG's own
 * default is 'guidance-only' -- this code must still apply unattended under
 * that default, unlike LINK_CODES' genuinely AI-drafted replacement-wording
 * case, which does respect guidance-only). Still gated by 'disabled'.
 */

// dispatchIssue is private; exercise via cast, same pattern as every other
// *-routing.test.ts in this suite.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = aiAnalysisService as any;

const CONFIG: AiRemediationConfig = {
  tableFixMode: 'apply-to-pdf',
  altTextMode: 'apply-to-pdf',
  listMode: 'auto-resolve-decorative',
  languageMode: 'apply-to-pdf',
  colorContrastMode: 'guidance-only',
  linkTextMode: 'guidance-only',
  formFieldMode: 'guidance-only',
  bookmarkMode: 'guidance-only',
  confidenceThreshold: 0.75,
  autoApplyHighConfidence: false,
};

function buildPage(): PdfPage {
  return {
    pageNumber: 4,
    width: 612,
    height: 792,
    rotation: 0,
    content: [{ text: 'See the enrollment form for details.', position: { x: 50, y: 100, width: 200, height: 20 } }],
    images: [],
    links: [],
    formFields: [],
    headings: [],
    tables: [],
    lists: [],
  } as unknown as PdfPage;
}

function buildParsed(): PdfParseResult {
  return {
    isTagged: true,
    pages: [{}, {}, {}, buildPage()],
    parsedPdf: { pdfLibDoc: {} },
  } as unknown as PdfParseResult;
}

function pdfa11yLinkIssue(): AuditIssue {
  return {
    id: 'pdfa11y-28-004',
    source: 'pdfa11y',
    severity: 'serious',
    code: 'MATTERHORN-28-004',
    message: 'An annotation, other than of subtype Widget, does not have a Contents entry and does not have an alternative description (in the form of an Alt entry in the enclosing structure element).',
    matterhornCheckpoint: '28-004',
    matterhornHow: 'M',
    category: 'pdf-ua',
    pageNumber: 4,
    context: '/Document/Sect[1]/Link[1]',
  } as AuditIssue;
}

/** pdf-link-completeness.validator.ts's own native issue -- carries a real boundingBox from the annotation's own /Rect, unlike the legacy pdfa11y-sourced fixture above. */
function linkCompletenessIssue(): AuditIssue {
  return {
    ...pdfa11yLinkIssue(),
    id: 'link-completeness-1',
    source: 'link-completeness-validator',
    boundingBox: { x: 100, y: 200, width: 50, height: 12, pageWidth: 612, pageHeight: 792 },
  } as AuditIssue;
}

/** Same native issue, but also carrying the direct /Annots-index reference pdf-link-completeness.validator.ts attaches. */
function linkCompletenessIssueWithRef(annotIndex: number): AuditIssue {
  return {
    ...linkCompletenessIssue(),
    linkMissingContentsRef: { annotIndex },
  } as AuditIssue;
}

describe('dispatchIssue: MATTERHORN-28-004 routing', () => {
  afterEach(() => vi.restoreAllMocks());

  it('resolves the sole undescribed Link annotation and builds a deterministic description from its URI -- apply-to-pdf even though linkTextMode is guidance-only', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(pdfModifierService, 'findLinksMissingContents').mockReturnValue([{}] as any);
    vi.spyOn(pdfModifierService, 'getLinkUri').mockReturnValue('https://example.com/enroll');
    const geminiSpy = vi.spyOn(geminiService, 'generateWithSchema');

    const res = await svc.dispatchIssue(pdfa11yLinkIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());

    expect(res).not.toBeNull();
    expect(res.suggestionType).toBe('link-text');
    expect(res.value).toBe('Link to example.com/enroll');
    expect(res.applyMode).toBe('apply-to-pdf');
    expect(res.confidence).toBe(1.0);
    expect(res.model).toBe('rule-based');
    expect(pdfModifierService.findLinksMissingContents).toHaveBeenCalledWith(expect.anything(), 4);
    // Deterministic -- never calls out to Gemini at all.
    expect(geminiSpy).not.toHaveBeenCalled();
  });

  it('omits a bare root path from the URI description', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(pdfModifierService, 'findLinksMissingContents').mockReturnValue([{}] as any);
    vi.spyOn(pdfModifierService, 'getLinkUri').mockReturnValue('https://example.com/');

    const res = await svc.dispatchIssue(pdfa11yLinkIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());

    expect(res?.value).toBe('Link to example.com');
  });

  it('resolves via positional match against the boundingBox even when the page has several undescribed links', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const matched = {} as any;
    const matchSpy = vi
      .spyOn(pdfModifierService, 'matchUndescribedLinkByPosition')
      .mockReturnValue(matched);
    vi.spyOn(pdfModifierService, 'getLinkUri').mockReturnValue('https://example.com/enroll');
    const findSpy = vi.spyOn(pdfModifierService, 'findLinksMissingContents');

    const res = await svc.dispatchIssue(linkCompletenessIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());

    expect(res).not.toBeNull();
    expect(res.value).toBe('Link to example.com/enroll');
    expect(matchSpy).toHaveBeenCalledWith(expect.anything(), 4, linkCompletenessIssue().boundingBox);
    // The exactly-1-on-the-page bbox-less fallback is never consulted once a positional match succeeds.
    expect(findSpy).not.toHaveBeenCalled();
  });

  it('resolves via linkMissingContentsRef directly, never calling matchUndescribedLinkByPosition at all, when the ref is present', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const direct = {} as any;
    const resolveSpy = vi.spyOn(pdfModifierService, 'resolveLinkAnnotationByIndex').mockReturnValue(direct);
    const matchSpy = vi.spyOn(pdfModifierService, 'matchUndescribedLinkByPosition');
    vi.spyOn(pdfModifierService, 'getLinkUri').mockReturnValue('https://example.com/enroll');

    const res = await svc.dispatchIssue(linkCompletenessIssueWithRef(3), buildParsed(), CONFIG, new Map(), new Map(), new Map());

    expect(res).not.toBeNull();
    expect(res.value).toBe('Link to example.com/enroll');
    expect(resolveSpy).toHaveBeenCalledWith(expect.anything(), 4, 3);
    // No proximity guess needed at all once a direct reference resolves --
    // this is the whole point of carrying it (real T6 dense-page gap).
    expect(matchSpy).not.toHaveBeenCalled();
  });

  it('falls back to positional matching when linkMissingContentsRef.annotIndex no longer resolves', async () => {
    vi.spyOn(pdfModifierService, 'resolveLinkAnnotationByIndex').mockReturnValue(null);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const matched = {} as any;
    const matchSpy = vi.spyOn(pdfModifierService, 'matchUndescribedLinkByPosition').mockReturnValue(matched);
    vi.spyOn(pdfModifierService, 'getLinkUri').mockReturnValue('https://example.com/enroll');

    const res = await svc.dispatchIssue(linkCompletenessIssueWithRef(9), buildParsed(), CONFIG, new Map(), new Map(), new Map());

    expect(res).not.toBeNull();
    expect(res.value).toBe('Link to example.com/enroll');
    expect(matchSpy).toHaveBeenCalledWith(expect.anything(), 4, linkCompletenessIssueWithRef(9).boundingBox);
  });

  it('declines when the boundingBox has no close/unambiguous positional match, even though undescribed links exist on the page', async () => {
    vi.spyOn(pdfModifierService, 'matchUndescribedLinkByPosition').mockReturnValue(null);
    // Must NOT fall back to the bbox-less "exactly 1" heuristic once a boundingBox was present but didn't match --
    // falling back could silently resolve the wrong annotation.
    const findSpy = vi.spyOn(pdfModifierService, 'findLinksMissingContents');

    const res = await svc.dispatchIssue(linkCompletenessIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());

    expect(res).toBeNull();
    expect(findSpy).not.toHaveBeenCalled();
  });

  it('falls back to the raw URI verbatim for a scheme with no real host (e.g. mailto:)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(pdfModifierService, 'findLinksMissingContents').mockReturnValue([{}] as any);
    vi.spyOn(pdfModifierService, 'getLinkUri').mockReturnValue('mailto:info@example.com');

    const res = await svc.dispatchIssue(pdfa11yLinkIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());

    expect(res?.value).toBe('Link to mailto:info@example.com');
  });

  it('falls back to the internal GoTo destination page number when the link has no URI', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(pdfModifierService, 'findLinksMissingContents').mockReturnValue([{}] as any);
    vi.spyOn(pdfModifierService, 'getLinkUri').mockReturnValue(null);
    vi.spyOn(pdfModifierService, 'getLinkDestinationPageNumber').mockReturnValue(12);

    const res = await svc.dispatchIssue(pdfa11yLinkIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());

    expect(res).not.toBeNull();
    expect(res.value).toBe('Link to page 12');
    expect(res.applyMode).toBe('apply-to-pdf');
  });

  it('falls back to the cross-reference file name for a /GoToR (external file) action when there is no URI or internal page', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(pdfModifierService, 'findLinksMissingContents').mockReturnValue([{}] as any);
    vi.spyOn(pdfModifierService, 'getLinkUri').mockReturnValue(null);
    vi.spyOn(pdfModifierService, 'getLinkDestinationPageNumber').mockReturnValue(null);
    vi.spyOn(pdfModifierService, 'getLinkExternalFileName').mockReturnValue('companion-title.pdf');

    const res = await svc.dispatchIssue(pdfa11yLinkIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());

    expect(res?.value).toBe('Link to companion-title.pdf');
    expect(res?.applyMode).toBe('apply-to-pdf');
  });

  it('falls back to a generic "companion title" description when the /GoToR file name is ISBN/product-code-like, not a real word (synthetic digits, not a real ISBN)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(pdfModifierService, 'findLinksMissingContents').mockReturnValue([{}] as any);
    vi.spyOn(pdfModifierService, 'getLinkUri').mockReturnValue(null);
    vi.spyOn(pdfModifierService, 'getLinkDestinationPageNumber').mockReturnValue(null);
    vi.spyOn(pdfModifierService, 'getLinkExternalFileName').mockReturnValue('9780000000000.pdf');

    const res = await svc.dispatchIssue(pdfa11yLinkIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());

    expect(res?.value).toBe('Link to companion title');
  });

  it('falls back to a generic "companion title" description for a word-free hyphenated /GoToR file name (low digit ratio, but no real word either)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(pdfModifierService, 'findLinksMissingContents').mockReturnValue([{}] as any);
    vi.spyOn(pdfModifierService, 'getLinkUri').mockReturnValue(null);
    vi.spyOn(pdfModifierService, 'getLinkDestinationPageNumber').mockReturnValue(null);
    vi.spyOn(pdfModifierService, 'getLinkExternalFileName').mockReturnValue('x-y-z-w-v-u.pdf');

    const res = await svc.dispatchIssue(pdfa11yLinkIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());

    expect(res?.value).toBe('Link to companion title');
  });

  it('declines when neither a URI, a resolvable internal destination, nor a cross-reference file name exists', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(pdfModifierService, 'findLinksMissingContents').mockReturnValue([{}] as any);
    vi.spyOn(pdfModifierService, 'getLinkUri').mockReturnValue(null);
    vi.spyOn(pdfModifierService, 'getLinkDestinationPageNumber').mockReturnValue(null);
    vi.spyOn(pdfModifierService, 'getLinkExternalFileName').mockReturnValue(null);

    const res = await svc.dispatchIssue(pdfa11yLinkIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());
    expect(res).toBeNull();
  });

  it('declines when zero undescribed Link annotations resolve on the page', async () => {
    vi.spyOn(pdfModifierService, 'findLinksMissingContents').mockReturnValue([]);

    const res = await svc.dispatchIssue(pdfa11yLinkIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());
    expect(res).toBeNull();
  });

  it('declines when more than one undescribed Link annotation resolves on the page (ambiguous)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(pdfModifierService, 'findLinksMissingContents').mockReturnValue([{}, {}] as any);

    const res = await svc.dispatchIssue(pdfa11yLinkIssue(), buildParsed(), CONFIG, new Map(), new Map(), new Map());
    expect(res).toBeNull();
  });

  it('is disabled when linkTextMode is disabled', async () => {
    const res = await svc.dispatchIssue(
      pdfa11yLinkIssue(),
      buildParsed(),
      { ...CONFIG, linkTextMode: 'disabled' },
      new Map(),
      new Map(),
      new Map()
    );
    expect(res).toBeNull();
  });
});
