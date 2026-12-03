import { describe, it, expect } from 'vitest';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

/**
 * QC F-15: TABLE-IN-PARAGRAPH always routes to the deterministic, rule-based
 * table-in-paragraph-fix; the -MANUAL code gets no suggestion.
 */

// dispatchIssue is private; exercised via cast, same pattern as every other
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

const issue = (code: string): AuditIssue => ({
  id: 'table-in-paragraph-1', source: 'pdf-table-in-paragraph', severity: 'moderate', code,
  message: 'm', location: 'Page 1', pageNumber: 1, element: 'table-in-paragraph_r12',
} as AuditIssue);

const parsed = { isTagged: true, pages: [{}] } as unknown as PdfParseResult;
const dispatch = (code: string) =>
  svc.dispatchIssue(issue(code), parsed, CONFIG, new Map(), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'book.pdf', async () => undefined);

describe('dispatchIssue: TABLE-IN-PARAGRAPH routing', () => {
  it('returns a deterministic rule-based apply-to-pdf fix', async () => {
    expect(await dispatch('TABLE-IN-PARAGRAPH')).toMatchObject({
      suggestionType: 'table-in-paragraph-fix', confidence: 1.0, model: 'rule-based', applyMode: 'apply-to-pdf',
    });
  });

  it('gives the manual shape no automatic suggestion', async () => {
    const res = await dispatch('TABLE-IN-PARAGRAPH-MANUAL');
    expect(res?.suggestionType).not.toBe('table-in-paragraph-fix');
  });
});
