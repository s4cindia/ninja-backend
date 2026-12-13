import { describe, it, expect } from 'vitest';
import { aiAnalysisService, buildSuggestionCacheKey, buildIssueFingerprint } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';

// dispatchIssue is private; exercise via cast, same pattern as the other
// ai-analysis-*-routing tests.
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

function tagIssue(code: string, overrides: Partial<AuditIssue> = {}): AuditIssue {
  return {
    id: 'link-tagging-1',
    source: 'link-tagging-validator',
    severity: code === 'LINK-ANNOT-NOT-IN-LINK-TAG' ? 'serious' : 'moderate',
    code,
    message: 'synthetic',
    pageNumber: 4,
    linkAnnotRef: { annotIndex: 0, objNum: 41, gen: 0 },
    boundingBox: { x: 100, y: 80, width: 100, height: 12, pageWidth: 612, pageHeight: 792 },
    ...overrides,
  };
}

describe('dispatchIssue: link annotation tagging codes', () => {
  for (const code of ['LINK-ANNOT-NOT-IN-LINK-TAG', 'LINK-ANNOT-READING-ORDER']) {
    it(`${code}: rule-based guidance-only, no AI call`, async () => {
      const parsed = { isTagged: true, pages: [{}, {}, {}, {}] } as unknown as PdfParseResult;
      const res = await svc.dispatchIssue(tagIssue(code), parsed, CONFIG, new Map(), new Map(), new Map());
      expect(res).toMatchObject({
        suggestionType: 'link-annot-tagging-review',
        applyMode: 'guidance-only',
        requiresManualReview: true,
        model: 'rule-based',
      });
    });
  }
});

describe('cache key and fingerprint: link annotation tagging codes', () => {
  it('keys each issue separately, even on the same page', () => {
    const a = tagIssue('LINK-ANNOT-READING-ORDER', { id: 'link-tagging-1' });
    const b = tagIssue('LINK-ANNOT-READING-ORDER', { id: 'link-tagging-2' });
    expect(buildSuggestionCacheKey(a)).not.toBe(buildSuggestionCacheKey(b));
  });

  it('fingerprints on the annotation object, else on position', () => {
    expect(buildIssueFingerprint(tagIssue('LINK-ANNOT-NOT-IN-LINK-TAG'))).toBe('LINK-ANNOT-NOT-IN-LINK-TAG:4:41:0');
    const inline = tagIssue('LINK-ANNOT-NOT-IN-LINK-TAG', { linkAnnotRef: { annotIndex: 2 } });
    expect(buildIssueFingerprint(inline)).toBe('LINK-ANNOT-NOT-IN-LINK-TAG:4:100:80');
  });
});
