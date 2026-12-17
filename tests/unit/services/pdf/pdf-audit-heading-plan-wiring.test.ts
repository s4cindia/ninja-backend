/**
 * runAuditFromBuffer's heading-plan wiring for PdfHeadingPlanPlausibilityValidator:
 * peekHeadingPlan (never getHeadingPlan -- an audit pass must not take on a
 * full parse-and-build's cost, see heading-plan-store.ts's own doc comment)
 * feeds validate(), which runs the validator only when a plan came back.
 *
 * Scoped narrowly, same as pdf-audit-timeout.test.ts: the first test stubs
 * parseBuffer/validate/generateReport rather than exercising the real
 * parse-and-validate chain (untested elsewhere by design -- see that
 * file's own header comment). The other two call the protected validate()
 * directly, same casting trick as withAuditTimeout's own tests, since
 * validate() is where the headingPlan gate actually lives; every OTHER
 * structure validator it also runs is expected to fail (and does, caught
 * individually) against the deliberately-minimal parsedPdf stub -- that
 * noise is irrelevant to what's being asserted here.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../../../src/services/pdf/heading-plan-store', () => ({
  peekHeadingPlan: vi.fn(),
  getHeadingPlan: vi.fn(),
}));

import { pdfAuditService } from '../../../../src/services/pdf/pdf-audit.service';
import { pdfHeadingPlanPlausibilityValidator } from '../../../../src/services/pdf/validators/pdf-heading-plan-plausibility.validator';
import { peekHeadingPlan, getHeadingPlan } from '../../../../src/services/pdf/heading-plan-store';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import type { HeadingPlan } from '../../../../src/services/pdf/heading-plan';
import type { PdfValidationResult } from '../../../../src/services/pdf/pdf-audit.service';

type ValidateFn = (
  parsed: PdfParseResult,
  scanLevel?: string,
  customValidators?: unknown,
  onValidatorComplete?: unknown,
  onAltTextImageProgress?: unknown,
  onContrastPageProgress?: unknown,
  altTextDetectOnly?: boolean,
  headingPlan?: HeadingPlan | null,
) => Promise<PdfValidationResult>;

function callValidate(headingPlan: HeadingPlan | null | undefined): Promise<PdfValidationResult> {
  const instance = pdfAuditService as unknown as { validate: ValidateFn };
  const minimalParsed = { parsedPdf: {}, metadata: { pageCount: 1 } } as unknown as PdfParseResult;
  return instance.validate(minimalParsed, 'basic', undefined, undefined, undefined, undefined, false, headingPlan);
}

function fakePlan(): HeadingPlan {
  return {
    version: 1,
    source: 'outline',
    chapterLevel: 1,
    bodyFontSize: 10,
    openerFontSize: 20,
    openers: [{ page: 3, key: 'chapterone' }],
    labels: [],
    sourceHeadings: [],
    sizeLevels: [],
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(peekHeadingPlan).mockReset();
  vi.mocked(getHeadingPlan).mockReset();
});

describe("runAuditFromBuffer's heading-plan wiring", () => {
  it("passes peekHeadingPlan's result into validate(), never calling getHeadingPlan", async () => {
    vi.mocked(peekHeadingPlan).mockResolvedValue(fakePlan());
    vi.spyOn(pdfAuditService, 'parseBuffer').mockResolvedValue({ parsedPdf: {}, metadata: { pageCount: 1 } } as unknown as PdfParseResult);
    vi.spyOn(pdfAuditService as unknown as { generateReport: (...args: unknown[]) => Promise<unknown> }, 'generateReport')
      .mockResolvedValue({ score: 100, issues: [] });
    let receivedPlan: HeadingPlan | null | undefined;
    vi.spyOn(pdfAuditService as unknown as { validate: ValidateFn }, 'validate').mockImplementation(
      async (_parsed, _scanLevel, _customValidators, _onValidatorComplete, _onAltTextImageProgress, _onContrastPageProgress, _altTextDetectOnly, headingPlan) => {
        receivedPlan = headingPlan;
        return {
          issues: [], structureIssues: [], altTextIssues: [], contrastIssues: [], tableIssues: [],
          linkIssues: [], formIssues: [], bookmarkIssues: [], matterhornResults: [], validatorErrors: [],
          veraPdfRan: false, pdfa11yRan: false, linkTaggingRan: false,
        };
      },
    );

    await pdfAuditService.runAuditFromBuffer(Buffer.from('x'), 'job-wiring-1', 'test.pdf');

    expect(peekHeadingPlan).toHaveBeenCalledWith('job-wiring-1');
    expect(getHeadingPlan).not.toHaveBeenCalled();
    expect(receivedPlan).toEqual(fakePlan());
  });

  it('lets PdfHeadingPlanPlausibilityValidator actually run when a plan is passed in', async () => {
    const validatorSpy = vi.spyOn(pdfHeadingPlanPlausibilityValidator, 'validate')
      .mockResolvedValue({ issues: [], metadata: { fired: false } });

    await callValidate(fakePlan());

    expect(validatorSpy).toHaveBeenCalledTimes(1);
    expect(validatorSpy.mock.calls[0][1]).toEqual(fakePlan());
  });

  it('never runs PdfHeadingPlanPlausibilityValidator when there is no stored plan', async () => {
    const validatorSpy = vi.spyOn(pdfHeadingPlanPlausibilityValidator, 'validate')
      .mockResolvedValue({ issues: [], metadata: { fired: false } });

    await callValidate(null);
    await callValidate(undefined);

    expect(validatorSpy).not.toHaveBeenCalled();
  });
});
