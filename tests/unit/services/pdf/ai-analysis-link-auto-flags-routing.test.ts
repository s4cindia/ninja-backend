/**
 * The per-type link switches (linkAutoUri, linkAutoPlacement): off by
 * default, so routing stays guidance-only; on, only matcher-rated 'auto'
 * addresses and placeable Link elements become apply-to-pdf fixes.
 */
import { describe, it, expect } from 'vitest';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import type { AiRemediationConfig } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { PdfParseResult } from '../../../../src/services/pdf/pdf-comprehensive-parser.service';
import { DEFAULT_AI_REMEDIATION_CONFIG } from '../../../../src/services/pdf/ai-remediation-tenant-config.service';

// dispatchIssue is private; exercise via cast, same pattern as the other routing tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const svc = aiAnalysisService as any;

const BASE: AiRemediationConfig = {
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
const parsed = { isTagged: true, pages: [{}, {}] } as unknown as PdfParseResult;
const dispatch = (issue: AuditIssue, config: AiRemediationConfig) =>
  svc.dispatchIssue(issue, parsed, config, new Map(), new Map(), new Map());

const URL = 'https://doi.org/10.1234/abcd.5678';
function uriIssue(confidence: 'auto' | 'guidance', reason: string): AuditIssue {
  return {
    id: 'link-completeness-1', source: 'link-completeness-validator', severity: 'minor', code: 'LINK-MISSING-ANNOTATION',
    message: 'synthetic', category: 'links', pageNumber: 2,
    boundingBox: { x: 50, y: 80, width: 120, height: 12, pageWidth: 612, pageHeight: 792 },
    linkCompletenessData: {
      url: URL, confidence, reason, key: `uri:${URL}#0`,
      fragments: [
        { text: 'https://doi.org/10.1234/', rect: [50, 700, 170, 712], ordinal: 0, occurrences: 1 },
        { text: 'abcd.5678', rect: [50, 686, 95, 698], ordinal: 0, occurrences: 1 },
      ],
    },
  } as AuditIssue;
}
function placementIssue(plan: AuditIssue['linkPlacementData']): AuditIssue {
  return {
    id: 'link-tagging-1', source: 'link-tagging-validator', severity: 'moderate', code: 'LINK-ANNOT-READING-ORDER',
    message: 'synthetic', pageNumber: 2, linkAnnotRef: { annotIndex: 0, objNum: 41, gen: 0 },
    boundingBox: { x: 50, y: 80, width: 120, height: 12, pageWidth: 612, pageHeight: 792 },
    linkPlacementData: plan,
  } as AuditIssue;
}

describe('link switches default off', () => {
  it('the tenant defaults have both switches off', () => {
    expect(DEFAULT_AI_REMEDIATION_CONFIG.linkAutoUri).toBe(false);
    expect(DEFAULT_AI_REMEDIATION_CONFIG.linkAutoPlacement).toBe(false);
  });

  it('LINK-MISSING-ANNOTATION stays guidance-only with the switch off, even when auto-rated', async () => {
    const res = await dispatch(uriIssue('auto', 'doi-joined'), BASE);
    expect(res).toMatchObject({ suggestionType: 'link-missing-annotation-fix', applyMode: 'guidance-only' });
  });

  it('LINK-ANNOT-READING-ORDER stays guidance-only with the switch off', async () => {
    const res = await dispatch(placementIssue({ mode: 'whole-mcid', mcids: [3] }), BASE);
    expect(res).toMatchObject({ suggestionType: 'link-annot-tagging-review', applyMode: 'guidance-only' });
  });
});

describe('linkAutoUri on', () => {
  const ON = { ...BASE, linkAutoUri: true };
  it('an auto-rated address is applied', async () => {
    const res = await dispatch(uriIssue('auto', 'doi-joined'), ON);
    expect(res).toMatchObject({ suggestionType: 'link-missing-annotation-fix', applyMode: 'apply-to-pdf', model: 'rule-based' });
  });

  it('a guidance-rated address stays guidance, naming the reason and the proposed target', async () => {
    const res = await dispatch(uriIssue('guidance', 'doi-join-at-column-end'), ON);
    expect(res.applyMode).toBe('guidance-only');
    expect(res.guidance).toContain('doi-join-at-column-end');
    expect(res.guidance).toContain(URL);
  });
});

describe('linkAutoPlacement on', () => {
  const ON = { ...BASE, linkAutoPlacement: true };
  it('a placeable Link element is applied', async () => {
    const res = await dispatch(placementIssue({ mode: 'splice', fragments: [{ text: 'x', mcid: 0, ordinal: 0, occurrences: 1 }] }), ON);
    expect(res).toMatchObject({ suggestionType: 'link-annot-placement-fix', applyMode: 'apply-to-pdf' });
  });

  it('a decline plan stays guidance, with its reason', async () => {
    const res = await dispatch(placementIssue({ mode: 'decline', reason: 'text-in-artifact' }), ON);
    expect(res).toMatchObject({ suggestionType: 'link-annot-tagging-review', applyMode: 'guidance-only' });
    expect(res.rationale).toContain('text-in-artifact');
  });

  it('an issue without a plan stays guidance', async () => {
    const res = await dispatch(placementIssue(undefined), ON);
    expect(res.applyMode).toBe('guidance-only');
  });
});
