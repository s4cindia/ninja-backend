import { describe, it, expect } from 'vitest';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

/**
 * QC Theme C3: BOOKMARK-MISSING-FRONT-MATTER takes the same rule-based
 * 'bookmark-generate' route as BOOKMARK-MISSING/INSUFFICIENT when the PDF has
 * tagged headings: the generated outline covers front matter before the
 * first heading.
 */

// dispatchIssue is private; exercised via cast, same pattern as every other
// *-routing.test.ts in this suite.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = aiAnalysisService as any;

const config = (bookmarkMode: AiRemediationConfig['bookmarkMode']): AiRemediationConfig => ({
  tableFixMode: 'apply-to-pdf',
  altTextMode: 'apply-to-pdf',
  listMode: 'auto-resolve-decorative',
  languageMode: 'apply-to-pdf',
  colorContrastMode: 'guidance-only',
  linkTextMode: 'guidance-only',
  formFieldMode: 'guidance-only',
  bookmarkMode,
  confidenceThreshold: 0.75,
  autoApplyHighConfidence: false,
});

const frontMatterIssue = {
  id: 'bookmark-1',
  source: 'bookmark-validator',
  severity: 'moderate',
  code: 'BOOKMARK-MISSING-FRONT-MATTER',
  message: 'Bookmark outline begins on page 14, leaving the first 13 page(s) without any bookmark coverage',
  pageNumber: 1,
  location: 'Document',
} as AuditIssue;

const parsed = {
  isTagged: true,
  pages: [{ headings: [{ level: 1, text: 'Sources of Rivers', pageNumber: 14, isFromTags: true }], content: [] }],
} as unknown as PdfParseResult;

const dispatch = (mode: AiRemediationConfig['bookmarkMode']) =>
  svc.dispatchIssue(frontMatterIssue, parsed, config(mode), new Map(), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'book.pdf', async () => undefined);

describe('dispatchIssue: BOOKMARK-MISSING-FRONT-MATTER routing', () => {
  it('routes to the rule-based bookmark-generate fix in apply mode', async () => {
    const res = await dispatch('apply-to-pdf');
    expect(res).toMatchObject({ suggestionType: 'bookmark-generate', model: 'rule-based', applyMode: 'apply-to-pdf' });
  });

  it('gets no suggestion when bookmark fixes are disabled', async () => {
    expect(await dispatch('disabled')).toBeNull();
  });
});
