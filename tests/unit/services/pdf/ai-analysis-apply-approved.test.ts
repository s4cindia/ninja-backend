/**
 * aiAnalysisService.applyApprovedSuggestions
 *
 * Extracted from pdf-ai-analysis.controller.ts's applyAll so the
 * auto-remediation loop can drive the same apply logic without going
 * through that endpoint's own lock acquisition. These tests cover the
 * extraction itself (eligibility filtering, includePending, success/failure
 * bookkeeping, history logging) -- not a full re-derivation of every
 * suggestionType branch, since that switch is a faithful, unmodified port.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: { findUnique: vi.fn(), update: vi.fn() },
    aiAnalysis: { findMany: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../../../../src/services/storage/file-storage.service');
vi.mock('../../../../src/services/pdf/pdf-modifier.service');
vi.mock('../../../../src/services/pdf/pdf-structure-writer.service');
vi.mock('../../../../src/services/pdf/table-struct-check');
vi.mock('../../../../src/services/pdf/pdf-contrast-writer.service');
vi.mock('../../../../src/services/pdf/font-tounicode.service');
vi.mock('../../../../src/services/pdf/remediation-cycle-history.service');
vi.mock('../../../../src/services/pdf/pdf-comprehensive-parser.service');
vi.mock('../../../../src/services/pdf/pdf-parser.service');
vi.mock('../../../../src/services/pdf/image-extractor.service');
vi.mock('../../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const mockFindDuplicateFigureTiles = vi.fn();
vi.mock('../../../../src/services/pdf/duplicate-figure-tiles', () => ({
  findDuplicateFigureTiles: (...args: unknown[]) => mockFindDuplicateFigureTiles(...args),
}));
const mockFindVaryingHeaderFooterCandidates = vi.fn();
vi.mock('../../../../src/services/pdf/header-footer-varying-content', () => ({
  findVaryingHeaderFooterCandidates: (...args: unknown[]) => mockFindVaryingHeaderFooterCandidates(...args),
}));

import prisma from '../../../../src/lib/prisma';
import { aiAnalysisService, buildIssueFingerprint } from '../../../../src/services/pdf/ai-analysis.service';
import { fileStorageService } from '../../../../src/services/storage/file-storage.service';
import { pdfModifierService } from '../../../../src/services/pdf/pdf-modifier.service';
import { pdfStructureWriterService, isDecorativeFigureHasText, isDecorativeFigurePlacedPdfOrigin, isLinkFixDeclined } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { remediationCycleHistoryService, computeStuckSuggestionTypes } from '../../../../src/services/pdf/remediation-cycle-history.service';
import { fontToUnicodeService } from '../../../../src/services/pdf/font-tounicode.service';
import { logger } from '../../../../src/lib/logger';
import { NO_DATA_CELLS_ERROR } from '../../../../src/services/pdf/table-header-decline';
import { nestedMcidDeclineError } from '../../../../src/services/pdf/table-nested-mcid-decline';

const jobRow = { id: 'job-1', output: { fileName: 'doc.pdf', auditReport: { issues: [] } } };

describe('aiAnalysisService.applyApprovedSuggestions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobRow as any);
    // Auto-mocked module default (undefined) would make every success-path
    // apply throw on `.length` below -- the "stuck suggestion type"
    // detection itself is covered by its own describe block further down.
    vi.mocked(computeStuckSuggestionTypes).mockResolvedValue([]);
    // The round's path-only Figure sweep runs on every apply; auto-mocked it would return undefined.
    vi.mocked(pdfStructureWriterService.artifactDecorativePathOnlyFigures).mockReturnValue([]);
  });

  it('returns applied:0/failed:0 with no PDF load and no history log when nothing is eligible', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([] as any);

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

    expect(result).toEqual({ applied: 0, failed: 0, errors: [] });
    expect(fileStorageService.getRemediatedFile).not.toHaveBeenCalled();
    expect(remediationCycleHistoryService.logEvent).not.toHaveBeenCalled();
  });

  it('applies an eligible alt-text suggestion, saves the PDF, and logs a completed history event under the given source', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    // A Figure already resolves for this image -- ensureFigureForImages's
    // buildFigureFromImage prerequisite is a no-op, not exercised by this test.
    vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.modifiedBuffer).toEqual(Buffer.from('modified-pdf'));
    expect(result.fileName).toBe('doc.pdf');
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: { status: 'applied', appliedAt: expect.any(Date), updatedAt: expect.any(Date) },
    });
    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', cycleNumber: 5, action: 'apply_fixes', source: 'apply_all', status: 'completed', appliedCount: 1, failedCount: 0 })
    );
  });

  it.each(['alt-text-grounded-text-only', 'alt-text-grounded-text-only-literal'])(
    'applies the %s draft as the Figure\'s alt text, never replacing existing alt text',
    async (suggestionType) => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'figure_p4_mc2', suggestionType, value: 'Alpha leads to beta' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(result).toMatchObject({ applied: 1, failed: 0, errors: [] });
      expect(pdfModifierService.setAltText).toHaveBeenCalledWith(
        expect.anything(), 'figure_p4_mc2', 'Alpha leads to beta', { allowReplaceExisting: false },
      );
      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'figure_p4_mc2' } },
        data: { status: 'applied', appliedAt: expect.any(Date), updatedAt: expect.any(Date) },
      });
    },
  );

  it('ends a decorative retag refused for a Figure with its own text as not-applicable, without writing an empty /Alt', async () => {
    const reason = 'Figure has text of its own (MCID 3 on page 7), so it is kept tagged (declining to overwrite automatically)';
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', suggestionType: 'alt-text-decorative', value: null, element: 'img_p7_0_Im0' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
    // The module is auto-mocked; this predicate needs its real behavior.
    vi.mocked(isDecorativeFigureHasText).mockImplementation((e) => e?.startsWith('Figure has text of its own') ?? false);
    vi.mocked(pdfStructureWriterService.retagDecorativeFigureAsArtifact).mockReturnValue(
      { issueId: 'issue-1', success: false, before: 'unknown', after: 'unknown', error: reason } as any,
    );

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

    expect(pdfModifierService.setAltText).not.toHaveBeenCalled();
    expect(result.failed).toBe(0);
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: expect.objectContaining({ status: 'not-applicable', lastErrorReason: reason }),
    }));
  });

  it('ends a stored table header fix that would leave no data cells as not-applicable (manual), never failed', async () => {
    // A suggestion stored as apply-to-pdf before the header fixers learned
    // to decline: the decline is deliberate, not a retryable failure.
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      ...jobRow,
      output: { ...jobRow.output, auditReport: { issues: [
        { id: 'th-row', code: 'MATTERHORN-15-002', element: 'table_p1_0', pageNumber: 1 },
        { id: 'th-col', code: 'MATTERHORN-15-002', element: 'table_p2_0', pageNumber: 2 },
      ] } },
    } as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'th-row', suggestionType: 'table-header-fix', value: null, applyMode: 'apply-to-pdf', failedAttempts: 1 },
      { issueId: 'th-col', suggestionType: 'table-header-fix-column', value: null, applyMode: 'apply-to-pdf', failedAttempts: 1 },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfStructureWriterService.resolveTableTargets).mockReturnValueOnce(new Map());
    const decline = (issueId: string) => [{ issueId, success: false, before: 'no data cells after promotion', after: 'unchanged', error: NO_DATA_CELLS_ERROR }];
    vi.mocked(pdfStructureWriterService.fixSimpleTableHeaders).mockReturnValueOnce(decline('th-row'));
    vi.mocked(pdfStructureWriterService.fixSimpleTableColumnHeaders).mockReturnValueOnce(decline('th-col'));
    const recordFailure = vi.spyOn(aiAnalysisService, 'recordApplyFailure');

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.fixSimpleTableHeaders).toHaveBeenCalledTimes(1);
    expect(pdfStructureWriterService.fixSimpleTableColumnHeaders).toHaveBeenCalledTimes(1);
    expect(result.failed).toBe(0);
    expect(recordFailure).not.toHaveBeenCalled();
    for (const issueId of ['th-row', 'th-col']) {
      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { jobId_issueId: { jobId: 'job-1', issueId } },
        data: expect.objectContaining({ status: 'not-applicable', lastErrorReason: NO_DATA_CELLS_ERROR }),
      }));
    }
    recordFailure.mockRestore();
  });

  it('ends a table rebuild that would nest marked content as not-applicable (manual), never failed (QC D-24)', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      ...jobRow,
      output: { ...jobRow.output, auditReport: { issues: [
        { id: 'layout-1', code: 'MATTERHORN-15-001', element: 'table_p1_0', pageNumber: 1 },
      ] } },
    } as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'layout-1', suggestionType: 'table-from-layout-fix', value: null, applyMode: 'apply-to-pdf', failedAttempts: 1 },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    const { pdfComprehensiveParserService } = await import('../../../../src/services/pdf/pdf-comprehensive-parser.service');
    vi.mocked(pdfComprehensiveParserService.parseBuffer).mockResolvedValue({
      pages: [{ tables: [{ id: 'table_p1_0', pageNumber: 1, cells: [] }] }],
      parsedPdf: undefined,
    } as any);
    const reason = nestedMcidDeclineError('one tagged marked-content sequence (MCID 0) holds the text of several cells');
    vi.mocked(pdfStructureWriterService.buildTableFromLayout).mockReturnValueOnce([
      { issueId: 'layout-1', success: false, before: 'nested marked content', after: 'unchanged', error: reason },
    ]);
    const recordFailure = vi.spyOn(aiAnalysisService, 'recordApplyFailure');

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.buildTableFromLayout).toHaveBeenCalledTimes(1);
    expect(result.failed).toBe(0);
    expect(result.applied).toBe(0);
    expect(recordFailure).not.toHaveBeenCalled();
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'layout-1' } },
      data: expect.objectContaining({ status: 'not-applicable', lastErrorReason: reason }),
    }));
    expect(prisma.aiAnalysis.update).not.toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'failed' }),
    }));
    // A round whose only fix declined (manual) is a completed no-op, not a failed round.
    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'apply_fixes', status: 'completed', appliedCount: 0, failedCount: 0,
    }));
    recordFailure.mockRestore();
  });

  describe('table rebuild outcome (QC D-24)', () => {
    const setUp = async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        ...jobRow,
        output: { ...jobRow.output, auditReport: { issues: [
          { id: 'layout-1', code: 'MATTERHORN-15-001', element: 'table_p1_0', pageNumber: 1 },
        ] } },
      } as any);
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'layout-1', suggestionType: 'table-from-layout-fix', value: null, applyMode: 'apply-to-pdf', failedAttempts: 0 },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      const { pdfComprehensiveParserService } = await import('../../../../src/services/pdf/pdf-comprehensive-parser.service');
      vi.mocked(pdfComprehensiveParserService.parseBuffer).mockResolvedValue({
        pages: [{ tables: [{ id: 'table_p1_0', pageNumber: 1, cells: [] }] }],
        parsedPdf: undefined,
      } as any);
    };

    it('recognises the typed decline kind even when the message is reworded: not-applicable, never failed', async () => {
      await setUp();
      vi.mocked(pdfStructureWriterService.buildTableFromLayout).mockReturnValueOnce([
        { issueId: 'layout-1', success: false, declined: true, declineKind: 'table-rebuild-manual', before: 'x', after: 'unchanged', error: 'reworded decline text' },
      ]);
      const recordFailure = vi.spyOn(aiAnalysisService, 'recordApplyFailure');
      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');
      expect(result.failed).toBe(0);
      expect(recordFailure).not.toHaveBeenCalled();
      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ status: 'not-applicable', lastErrorReason: 'reworded decline text' }),
      }));
      recordFailure.mockRestore();
    });

    it('stores a built table\'s manual-review list: applied, requiresManualReview, guidance with the runs', async () => {
      await setUp();
      vi.mocked(pdfStructureWriterService.buildTableFromLayout).mockReturnValueOnce([
        { issueId: 'layout-1', success: true, before: 'x', after: 'Built Table', manualReview: { reason: '1 text run(s) of this table could not be placed in a cell and stay with their original element outside the table; move them into the right cells', runs: [{ page: 1, row: 2, column: 1, sample: 'kg' }] } },
      ]);
      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');
      expect(result.applied).toBe(1);
      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'layout-1' } },
        data: expect.objectContaining({ status: 'applied', requiresManualReview: true, manualReviewCompletedAt: null, guidance: 'Manual review: 1 text run(s) of this table could not be placed in a cell and stay with their original element outside the table; move them into the right cells. Runs: "kg" (page 1, row 3, column 2).' }),
      }));
    });
  });

  it('applies a stored automatic link fix only while its tenant switch is still on', async () => {
    const issues = [
      { id: 'place-1', code: 'LINK-ANNOT-READING-ORDER', pageNumber: 1, linkAnnotRef: { annotIndex: 0, objNum: 5, gen: 0 }, linkPlacementData: { mode: 'whole-mcid', mcids: [1] } },
      { id: 'uri-1', code: 'LINK-MISSING-ANNOTATION', pageNumber: 1, linkCompletenessData: { url: 'https://example.com/a', confidence: 'auto', fragments: [] } },
    ];
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ ...jobRow, tenantId: 'tenant-1', output: { ...jobRow.output, auditReport: { issues } } } as any);
    // linkAutoPlacement was turned off after the analysis; linkAutoUri is still on.
    (prisma as unknown as { tenant: unknown }).tenant = {
      findUnique: vi.fn().mockResolvedValue({ settings: { aiRemediation: { linkAutoUri: true, linkAutoPlacement: false } } }),
    };
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'place-1', suggestionType: 'link-annot-placement-fix', value: null, applyMode: 'apply-to-pdf', issueFingerprint: buildIssueFingerprint(issues[0] as any) },
      { issueId: 'uri-1', suggestionType: 'link-missing-annotation-fix', value: null, applyMode: 'apply-to-pdf', issueFingerprint: buildIssueFingerprint(issues[1] as any) },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');
    vi.mocked(isLinkFixDeclined).mockImplementation((e) => e?.startsWith('Link fix declined, left as guidance') ?? false);
    vi.mocked(pdfStructureWriterService.fixLinkMissingAnnotation).mockReturnValue({ issueId: 'uri-1', success: true, before: 'x', after: 'linked' } as any);

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.fixLinkAnnotPlacement).not.toHaveBeenCalled();
    expect(pdfStructureWriterService.fixLinkMissingAnnotation).toHaveBeenCalledTimes(1);
    expect(result.failed).toBe(0);
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'place-1' } },
      data: expect.objectContaining({ status: 'not-applicable', issueFingerprint: null, lastErrorReason: expect.stringContaining('linkAutoPlacement switch is now off') }),
    }));
    delete (prisma as unknown as { tenant?: unknown }).tenant;
  });

  it('ends a decorative retag refused for a Figure that came from a /PlacedPDF span as not-applicable, without writing an empty /Alt', async () => {
    const reason = 'Figure came from a /PlacedPDF span (retagPlacedPdfAsFigure), with no image XObject for a decorative verdict to have actually judged, so it is kept tagged for manual alt-text review (declining to overwrite automatically)';
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', suggestionType: 'alt-text-decorative', value: null, element: 'img_p22_0_Im0' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
    // The module is auto-mocked; these predicates need their real behavior.
    vi.mocked(isDecorativeFigureHasText).mockImplementation((e) => e?.startsWith('Figure has text of its own') ?? false);
    vi.mocked(isDecorativeFigurePlacedPdfOrigin).mockImplementation((e) => e?.startsWith('Figure came from a /PlacedPDF span') ?? false);
    vi.mocked(pdfStructureWriterService.retagDecorativeFigureAsArtifact).mockReturnValue(
      { issueId: 'issue-1', success: false, before: 'unknown', after: 'unknown', error: reason } as any,
    );

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

    expect(pdfModifierService.setAltText).not.toHaveBeenCalled();
    expect(result.failed).toBe(0);
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
      data: expect.objectContaining({ status: 'not-applicable', lastErrorReason: reason }),
    }));
  });

  it('applies suggestions in deterministic page order (by issueFingerprint), regardless of the order the DB query returned them in', async () => {
    // Real bug, 2026-11-25 (see git log): apply order used to be `createdAt
    // asc`, but concurrent suggestion generation makes createdAt order
    // effectively "whichever AI network call happened to finish first" --
    // confirmed live, two runs of the identical job applied their first
    // fix to two different findings and diverged from there. Fed here in
    // deliberately scrambled page order (10, 2, 5) to prove the fix sorts
    // by the fingerprint's own page number before applying, not DB order.
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'alt-page10', suggestionType: 'alt-text', value: 'ten', issueFingerprint: 'ALT-TEXT-QUALITY:img_p10_0_Im1' },
      { issueId: 'alt-page2', suggestionType: 'alt-text', value: 'two', issueFingerprint: 'ALT-TEXT-QUALITY:img_p2_0_Im1' },
      { issueId: 'alt-page5', suggestionType: 'alt-text', value: 'five', issueFingerprint: 'ALT-TEXT-QUALITY:img_p5_0_Im1' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

    expect(result.applied).toBe(3);
    // elementId falls back to issueId when no audit-report issue resolves
    // one -- each call's own 2nd argument is this suggestion's issueId, so
    // the ORDER of calls directly reveals apply order.
    const elementIdsInCallOrder = vi.mocked(pdfModifierService.setAltText).mock.calls.map((c) => c[1]);
    expect(elementIdsInCallOrder).toEqual(['alt-page2', 'alt-page5', 'alt-page10']);
  });

  it('falls back to issueId then id as a final tie-break when two rows share the exact same issueFingerprint', async () => {
    // Real gap, 2026-11-25: the findMany query has no `orderBy`, so
    // Postgres can hand rows back in an arbitrary order that differs run
    // to run. When two rows' fingerprints are ALSO identical (a real, if
    // rare, case), the fingerprint-based tie-break ties too, and without a
    // further tie-break the apply order would just mirror whatever
    // arbitrary order this mock (standing in for Postgres) returned --
    // reintroducing the nondeterminism this sort exists to remove. Fed in
    // deliberately reversed issueId/id order to prove the sort imposes its
    // own order rather than preserving input order.
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { id: 'row-b', issueId: 'issue-b', suggestionType: 'alt-text', value: 'b', issueFingerprint: 'ALT-TEXT-QUALITY:img_p1_0_Im1' },
      { id: 'row-a', issueId: 'issue-a', suggestionType: 'alt-text', value: 'a', issueFingerprint: 'ALT-TEXT-QUALITY:img_p1_0_Im1' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

    expect(result.applied).toBe(2);
    const issueIdsInCallOrder = vi.mocked(pdfModifierService.setAltText).mock.calls.map((c) => c[1]);
    expect(issueIdsInCallOrder).toEqual(['issue-a', 'issue-b']);
  });

  it('queries only approved rows by default, and both approved+pending when includePending is set', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([] as any);

    await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');
    expect(prisma.aiAnalysis.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: 'approved', applyMode: 'apply-to-pdf' }) })
    );

    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([] as any);
    await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'auto_loop', { includePending: true });
    expect(prisma.aiAnalysis.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: { in: ['approved', 'pending'] } }) })
    );
  });

  it('dispatches the three Tier 1 manual-fix suggestion types to their writer methods with the (possibly operator-edited) value', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'link-1', suggestionType: 'link-text', value: 'Download the 2024 annual report' },
      { issueId: 'form-1', suggestionType: 'form-field-label', value: 'Enter your email address' },
      { issueId: 'bookmark-1', suggestionType: 'bookmark-title', value: 'Introduction to Market Structure' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.setLinkAltText).mockResolvedValue({ success: true, description: 'set' } as any);
    vi.mocked(pdfModifierService.setFormFieldTooltip).mockResolvedValue({ success: true, description: 'set' } as any);
    vi.mocked(pdfModifierService.renameBookmark).mockResolvedValue({ success: true, description: 'set' } as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(result.applied).toBe(3);
    expect(result.failed).toBe(0);
    expect(pdfModifierService.setLinkAltText).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ id: 'link-1' }),
      'Download the 2024 annual report'
    );
    expect(pdfModifierService.setFormFieldTooltip).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ id: 'form-1' }),
      'Enter your email address'
    );
    expect(pdfModifierService.renameBookmark).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ id: 'bookmark-1' }),
      'Introduction to Market Structure'
    );
  });

  it('reports failed and logs a failed history event when every eligible suggestion fails to apply, without saving a PDF', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: false, error: 'element not found' } as any);

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

    expect(result.applied).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.modifiedBuffer).toBeUndefined();
    expect(pdfModifierService.savePDF).not.toHaveBeenCalled();
    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', appliedCount: 0, failedCount: 1 })
    );
  });

  describe('suggestionTypeBreakdown / applyErrorsJson (Operational Reports Group 3)', () => {
    it('reports a per-type failed count and capped error detail even on the applied:0 branch', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: false, error: 'element not found' } as any);

      await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          suggestionTypeBreakdown: { 'alt-text': { applied: 0, failed: 1 } },
          applyErrorsJson: {
            errors: [expect.objectContaining({ issueId: 'issue-1', suggestionType: 'alt-text' })],
            totalErrors: 1,
            truncated: false,
          },
        })
      );
    });

    it('splits applied/failed per suggestionType across a mixed batch of different types', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'alt-1', suggestionType: 'alt-text', value: 'A red apple' },
        { issueId: 'alt-2', suggestionType: 'alt-text', value: 'A blue car' },
        { issueId: 'link-1', suggestionType: 'link-text', value: 'Download the report' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText)
        .mockResolvedValueOnce({ success: true, description: 'set' } as any)
        .mockResolvedValueOnce({ success: false, error: 'element not found' } as any);
      vi.mocked(pdfModifierService.setLinkAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(result.applied).toBe(2);
      expect(result.failed).toBe(1);
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          suggestionTypeBreakdown: {
            'alt-text': { applied: 1, failed: 1 },
            'link-text': { applied: 1, failed: 0 },
          },
        })
      );
    });

    // Real incident, 2026-11-28: T2 was killed by the ECS health check
    // mid cycle1_apply_fixes while a second worker reached Redis fine in
    // the same window -- this worker's own event loop blocked. Timed from
    // outside applyOneSuggestion (never touching suggestionTypeBreakdown's
    // own increment sites), so count here must exactly match applied+failed
    // per type, same invariant that test asserts for applied/failed itself.
    it('reports per-suggestion-type apply timing (count matches applied+failed per type)', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
        { issueId: 'issue-2', suggestionType: 'alt-text', value: 'A blue car' },
        { issueId: 'issue-3', suggestionType: 'link-text', value: 'Download the report' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText)
        .mockResolvedValueOnce({ success: true, description: 'set' } as any)
        .mockResolvedValueOnce({ success: false, error: 'element not found' } as any);
      vi.mocked(pdfModifierService.setLinkAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          timingBySuggestionTypeMs: {
            'alt-text': { count: 2, totalMs: expect.any(Number) },
            'link-text': { count: 1, totalMs: expect.any(Number) },
          },
          saveMs: expect.any(Number),
        })
      );
    });

    // Follow-up, 2026-11-29: timingBySuggestionTypeMs's per-type totalMs
    // alone can't say which SINGLE call was slowest -- a type applied
    // under real concurrency (color-contrast-fix) can have a large total
    // with no single call anywhere near it. longestBlock is the direct
    // per-call max instead, and maxEventLoopLagMs is measured with its
    // own histogram scoped to this whole call.
    it('reports the single slowest applyOneSuggestion call as longestBlock, and a maxEventLoopLagMs for the whole call', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
        { issueId: 'issue-2', suggestionType: 'link-text', value: 'Download the report' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { success: true, description: 'set' } as any;
      });
      vi.mocked(pdfModifierService.setLinkAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          longestBlock: { name: 'alt-text', durationMs: expect.any(Number) },
          maxEventLoopLagMs: expect.any(Number),
          concurrentSuggestionTypes: [],
        })
      );
    });

    it('omits applyErrorsJson (undefined, not an empty array) when nothing failed', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({ applyErrorsJson: undefined, suggestionTypeBreakdown: { 'alt-text': { applied: 1, failed: 0 } } })
      );
    });
  });

  describe('declinedIssuesJson / appliedIssuesJson (per-round issue list follow-up)', () => {
    it('reports an untruncated appliedIssuesJson and omits declinedIssuesJson when everything applies', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
        { issueId: 'issue-2', suggestionType: 'alt-text', value: 'A blue car' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          appliedIssuesJson: {
            issues: [
              { issueId: 'issue-1', suggestionType: 'alt-text' },
              { issueId: 'issue-2', suggestionType: 'alt-text' },
            ],
            totalApplied: 2,
            truncated: false,
          },
          declinedIssuesJson: undefined,
        })
      );
    });

    it('caps appliedIssuesJson at 50 and reports truncated:true/totalApplied when more than 50 issues apply in one round', async () => {
      const suggestions = Array.from({ length: 51 }, (_, i) => ({
        issueId: `issue-${i}`,
        suggestionType: 'alt-text',
        value: 'A red apple',
      }));
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue(suggestions as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(result.applied).toBe(51);
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          appliedIssuesJson: expect.objectContaining({ totalApplied: 51, truncated: true }),
        })
      );
      const call = vi.mocked(remediationCycleHistoryService.logEvent).mock.calls[0][0];
      expect(call.appliedIssuesJson?.issues).toHaveLength(50);
    });

    it('caps declinedIssuesJson at 50 and reports truncated:true/totalDeclined when more than 50 issues decline in one round', async () => {
      const suggestions = Array.from({ length: 51 }, (_, i) => ({
        issueId: `issue-${i}`,
        suggestionType: 'alt-text',
        value: 'A red apple',
      }));
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue(suggestions as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      // Carries isDeclinedExistingOverwrite's marker -- the general decline
      // branch, not a failure.
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue(
        { success: false, error: 'A real alt text already exists (declining to overwrite automatically)' } as any
      );

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      // Nothing applied and nothing failed -- every one of the 51 declined,
      // the early-return ("applied === 0") branch's own logEvent call.
      expect(result.applied).toBe(0);
      expect(result.failed).toBe(0);
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          declinedIssuesJson: expect.objectContaining({ totalDeclined: 51, truncated: true }),
          appliedIssuesJson: undefined,
        })
      );
      const call = vi.mocked(remediationCycleHistoryService.logEvent).mock.calls[0][0];
      expect(call.declinedIssuesJson?.issues).toHaveLength(50);
      expect(call.declinedIssuesJson?.issues[0]).toEqual(
        expect.objectContaining({ issueId: 'issue-0', suggestionType: 'alt-text' })
      );
    });
  });

  describe('stuckSuggestionTypes', () => {
    const applySingleAltText = async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');
      return aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');
    };

    it("passes this round's own suggestionTypeBreakdown through to computeStuckSuggestionTypes", async () => {
      vi.mocked(computeStuckSuggestionTypes).mockResolvedValue([]);

      await applySingleAltText();

      expect(computeStuckSuggestionTypes).toHaveBeenCalledWith('job-1', { 'alt-text': { applied: 1, failed: 0 } });
    });

    it('includes a non-empty stuckSuggestionTypes in the logged event and warns, when detection flags one', async () => {
      vi.mocked(computeStuckSuggestionTypes).mockResolvedValue(['alt-text']);

      await applySingleAltText();

      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({ stuckSuggestionTypes: ['alt-text'] })
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('stuck suggestion type(s)'));
    });

    it('omits stuckSuggestionTypes (undefined, not an empty array) when nothing is stuck', async () => {
      vi.mocked(computeStuckSuggestionTypes).mockResolvedValue([]);

      await applySingleAltText();

      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({ stuckSuggestionTypes: undefined })
      );
    });
  });

  // Real incident, 2026-11-28: T2 (T2.pdf) had 81 TocDetector
  // false-positive TOC pages whose toc-structure-fix suggestions ALL
  // correctly declined, but each decline still cost real time -- a round
  // with no circuit breaker kept attempting every remaining one regardless.
  describe('circuit breaker for repeated same-type failures', () => {
    it('skips the rest of a suggestionType after CIRCUIT_BREAKER_CONSECUTIVE_FAILURES (20) consecutive failures, leaving them for operator review', async () => {
      const rows = Array.from({ length: 25 }, (_, i) => ({
        issueId: `toc-${i}`,
        suggestionType: 'alt-text',
        value: 'placeholder',
        issueFingerprint: `ALT-TEXT-QUALITY:img_p${i}_0_Im1`,
      }));
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue(rows as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: false, error: 'declined' } as any);

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      // 20 real attempts (each calling setAltText), then 5 skipped by the
      // breaker -- all 25 still count as failed, just not all real attempts.
      expect(pdfModifierService.setAltText).toHaveBeenCalledTimes(20);
      expect(result.failed).toBe(25);
      const skippedErrors = result.errors.filter(e => e.reason.includes('Skipped'));
      expect(skippedErrors).toHaveLength(5);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('circuit breaker tripped for suggestionType=alt-text'));

      // A skipped suggestion is left exactly as queried (approved/pending)
      // for the next round or operator review -- never marked 'failed',
      // unlike a REAL attempt (which calls recordApplyFailure, bumping
      // failedAttempts and only reaching 'failed' after MAX_APPLY_ATTEMPTS).
      // No prisma.aiAnalysis.update call at all for a skipped issueId proves
      // its DB row's status was never touched.
      const skippedIssueIds = new Set(skippedErrors.map(e => e.issueId));
      expect(skippedIssueIds.size).toBe(5);
      for (const call of vi.mocked(prisma.aiAnalysis.update).mock.calls) {
        expect(skippedIssueIds.has(call[0].where.jobId_issueId.issueId)).toBe(false);
      }
    });

    it('does not cross-contaminate: a different suggestionType is unaffected by another type tripping the breaker', async () => {
      const failingRows = Array.from({ length: 21 }, (_, i) => ({
        issueId: `alt-${i}`,
        suggestionType: 'alt-text',
        value: 'placeholder',
      }));
      const rows = [
        ...failingRows,
        { issueId: 'link-1', suggestionType: 'link-text', value: 'Download the report' },
      ];
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue(rows as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: false, error: 'declined' } as any);
      vi.mocked(pdfModifierService.setLinkAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(pdfModifierService.setLinkAltText).toHaveBeenCalledTimes(1);
      expect(result.applied).toBe(1);
    });

    it('a success resets the consecutive-failure streak for that suggestionType', async () => {
      // Explicit page-number-ordered issueFingerprints -- the apply loop
      // sorts deterministically by fingerprint/page (see the "deterministic
      // page order" test above), so without these the plain issueId strings
      // ("fail-*" / "succeed-1" / "fail2-*") would sort alphabetically and
      // "succeed-1" would land at the very end, not in the middle.
      const rows = [
        ...Array.from({ length: 19 }, (_, i) => ({
          issueId: `fail-${i}`, suggestionType: 'alt-text', value: 'x',
          issueFingerprint: `ALT-TEXT-QUALITY:img_p${i + 1}_0_Im1`,
        })),
        { issueId: 'succeed-1', suggestionType: 'alt-text', value: 'y', issueFingerprint: 'ALT-TEXT-QUALITY:img_p20_0_Im1' },
        ...Array.from({ length: 19 }, (_, i) => ({
          issueId: `fail2-${i}`, suggestionType: 'alt-text', value: 'z',
          issueFingerprint: `ALT-TEXT-QUALITY:img_p${i + 21}_0_Im1`,
        })),
      ];
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue(rows as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockImplementation(async (_doc: any, elementId: string) =>
        elementId === 'succeed-1'
          ? ({ success: true, description: 'set' } as any)
          : ({ success: false, error: 'declined' } as any)
      );
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      // 19 failures (streak=19, below threshold) + 1 success (resets to 0) +
      // 19 more failures (streak=19 again) = 39 real attempts, 0 skipped --
      // the breaker never trips since no run of 20 consecutive failures
      // actually occurs.
      await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');
      expect(pdfModifierService.setAltText).toHaveBeenCalledTimes(39);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('circuit breaker tripped'));
    });

    it('an image already inside tagged content is a no-op skip: not applied, not failed, not counted by the breaker or the retry cap (QC Theme E item 7)', async () => {
      // 15 real failures, then 25 already-tagged images, then 4 more real
      // failures: 19 consecutive real failures in total. Counting the 25
      // skips as failures would trip the breaker (and mark them failed).
      const fail = (i: number, page: number) => ({
        issueId: `fail-${i}`, suggestionType: 'alt-text', value: 'x', failedAttempts: 0,
        issueFingerprint: `ALT-TEXT-QUALITY:img_p${page}_0_Im1`,
      });
      const rows = [
        ...Array.from({ length: 15 }, (_, i) => fail(i, i + 1)),
        ...Array.from({ length: 25 }, (_, i) => ({
          issueId: `tagged-${i}`, suggestionType: i % 5 === 0 ? 'alt-text-decorative' : 'alt-text', value: 'y', failedAttempts: 0,
          issueFingerprint: `ALT-TEXT-QUALITY:img_p${i + 16}_0_Im1`,
        })),
        ...Array.from({ length: 4 }, (_, i) => fail(15 + i, i + 41)),
      ];
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue(rows as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockImplementation(
        (_doc: any, id: string) => (id.startsWith('tagged-') ? null : ({} as any)),
      );
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: false, error: 'declined' } as any);

      const { pdfParserService: parser } = await import('../../../../src/services/pdf/pdf-parser.service');
      const { imageExtractorService } = await import('../../../../src/services/pdf/image-extractor.service');
      const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
      vi.mocked(parser.parseBuffer).mockResolvedValue({ fake: 'parsed' } as any);
      vi.mocked(parser.close).mockResolvedValue(undefined as any);
      const taggedIds = rows.filter(r => r.issueId.startsWith('tagged-')).map(r => r.issueId);
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue({
        pages: [{ pageNumber: 1, totalImages: 25, images: taggedIds.map((id, k) => ({ id, pageNumber: 1, index: k, position: { x: 0, y: 0, width: 1, height: 1 } })) }],
      } as any);
      vi.mocked(pdfStructureWriterService.buildFigureFromImage).mockResolvedValue(
        taggedIds.map(id => ({ issueId: id, success: true, skipped: true, before: 'already tagged', after: 'unchanged' })),
      );

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      // Only the 19 real ones were attempted; no skip reached setAltText or
      // the decorative retag.
      expect(pdfModifierService.setAltText).toHaveBeenCalledTimes(19);
      for (const call of vi.mocked(pdfModifierService.setAltText).mock.calls) {
        expect(String(call[1]).startsWith('tagged-')).toBe(false);
      }
      expect(pdfStructureWriterService.retagDecorativeFigureAsArtifact).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('circuit breaker tripped'));
      expect(result.applied).toBe(0);
      expect(result.failed).toBe(19);
      expect(result.errors.some(e => e.issueId.startsWith('tagged-'))).toBe(false);
      // Exactly one DB write per skipped row: terminal 'not-applicable' with
      // the reason -- no recordApplyFailure (failedAttempts / 'failed'), no
      // 'applied'.
      const taggedUpdates = vi.mocked(prisma.aiAnalysis.update).mock.calls
        .filter(call => call[0].where.jobId_issueId.issueId.startsWith('tagged-'));
      expect(taggedUpdates).toHaveLength(25);
      for (const [arg] of taggedUpdates) {
        expect(arg.data).toEqual({ status: 'not-applicable', lastErrorReason: expect.stringContaining('already inside tagged content'), updatedAt: expect.any(Date) });
      }
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('alreadyTaggedSkipped={"alt-text-decorative":5,"alt-text":20}'));
      // Persisted into the cycle history too (RemediationCycleEvent.
      // alreadyTaggedSkippedByType), not just logged -- the baseline run's
      // own report reads this back via /admin/reports/apply-timing.
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({ alreadyTaggedSkippedByType: { 'alt-text-decorative': 5, 'alt-text': 20 } })
      );
    });

    // Review request, 2026-11-29 (alt-text/link-description overwrite
    // fix): setAltText/setLinkAltText's own never-replace-existing-content
    // guard (pdf-modifier.service.ts) returns success:false with a
    // "declining to overwrite automatically" reason -- same shape as any
    // other modification failure. Counting those as real failures would (a)
    // trip the circuit breaker on a title with many pre-existing real alt
    // texts, even though nothing is actually broken, and (b) leave the row
    // 'approved' forever if left untouched, which Auto Mode's convergence
    // check counts as outstanding work -- stalling the job on something it
    // will never auto-resolve. Must be a third, no-op bucket: not applied,
    // not failed, not counted by the breaker or recordApplyFailure's retry
    // cap, and terminal (not-applicable) so the round -- and the job -- can
    // converge.
    it('a declined existing-content overwrite is a no-op skip: not applied, not failed, not counted by the breaker or the retry cap, and the job converges', async () => {
      const declinedReason = 'Figure (img_p1_0_Im1) already has non-empty alt text ("A publisher-written description") -- declining to overwrite automatically; needs operator review';
      const realFailureReason = 'PDF has no structure tree — alt text cannot be applied programmatically';
      const rows = [
        ...Array.from({ length: 25 }, (_, i) => ({
          issueId: `declined-${i}`, suggestionType: 'alt-text-improvement', value: 'AI-guessed replacement',
          issueFingerprint: `ALT-TEXT-QUALITY:img_p${i + 1}_0_Im1`,
        })),
        ...Array.from({ length: 3 }, (_, i) => ({
          issueId: `fail-${i}`, suggestionType: 'alt-text-improvement', value: 'AI-guessed replacement', failedAttempts: 0,
          issueFingerprint: `ALT-TEXT-QUALITY:img_p${i + 26}_0_Im1`,
        })),
      ];
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue(rows as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockImplementation(async (_doc: any, elementId: string) =>
        String(elementId).startsWith('fail-')
          ? ({ success: false, error: realFailureReason } as any)
          : ({ success: false, error: declinedReason } as any)
      );

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      // All 28 were genuinely attempted -- the breaker never tripped, so
      // nothing was skipped before even calling setAltText.
      expect(pdfModifierService.setAltText).toHaveBeenCalledTimes(28);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('circuit breaker tripped'));

      // Only the 3 real failures count as failed; the 25 declines count as
      // neither applied nor failed.
      expect(result.applied).toBe(0);
      expect(result.failed).toBe(3);
      expect(result.errors).toHaveLength(3);
      expect(result.errors.every(e => e.issueId.startsWith('fail-'))).toBe(true);

      // Each declined row ends terminal not-applicable with its reason --
      // never left 'approved' (which would stall Auto Mode's convergence
      // check) and never routed through recordApplyFailure (no
      // failedAttempts bump, no retry-cap pressure).
      const declinedUpdates = vi.mocked(prisma.aiAnalysis.update).mock.calls
        .filter(call => call[0].where.jobId_issueId.issueId.startsWith('declined-'));
      expect(declinedUpdates).toHaveLength(25);
      for (const [arg] of declinedUpdates) {
        expect(arg.data).toEqual({ status: 'not-applicable', lastErrorReason: declinedReason, updatedAt: expect.any(Date) });
      }
      // The 3 real failures go through the ordinary failedAttempts path
      // instead -- never marked not-applicable.
      const failureUpdates = vi.mocked(prisma.aiAnalysis.update).mock.calls
        .filter(call => call[0].where.jobId_issueId.issueId.startsWith('fail-'));
      expect(failureUpdates).toHaveLength(3);
      for (const [arg] of failureUpdates) {
        expect(arg.data).toMatchObject({ failedAttempts: 1, lastErrorReason: realFailureReason });
        expect(arg.data.status).toBeUndefined();
      }
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('declinedExistingContent={"alt-text-improvement":25}'));
      // Persisted into the cycle history too (RemediationCycleEvent.
      // declinedExistingContentByType), not just logged -- the baseline
      // run's own report reads this back via /admin/reports/apply-timing.
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({ declinedExistingContentByType: { 'alt-text-improvement': 25 } })
      );
    });
  });

  describe('font-tounicode-extend-fix: genuine no-op vs. real extension', () => {
    // Real T2/T3/T4/T6 QC-regression evidence, 2026-12-08: extendPartialToUnicode
    // (font-tounicode.service.ts) legitimately returns fontsExtended: 0 for a
    // font it can never safely touch (composite/Type0, unmappable symbol/math
    // encoding, unparseable CMap, or no safe insertion point), but the apply
    // handler reported success:true unconditionally anyway -- so
    // computeStuckSuggestionTypes saw the SAME nonzero "applied" count every
    // round and flagged a permanently-unfixable font stuck forever.
    it('reports not-applicable (not applied, not failed) when fontsExtended is 0', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'noop-1', suggestionType: 'font-tounicode-extend-fix', value: null, issueFingerprint: 'MATTERHORN-10-001:font1' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(fontToUnicodeService.extendPartialToUnicode).mockReturnValue({ fontsExtended: 0, codesAdded: 0 } as any);

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(result.applied).toBe(0);
      expect(result.failed).toBe(0);
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('circuit breaker tripped'));
      const update = vi.mocked(prisma.aiAnalysis.update).mock.calls.find(
        call => call[0].where.jobId_issueId.issueId === 'noop-1'
      );
      expect(update?.[0].data).toEqual({
        status: 'not-applicable',
        lastErrorReason: expect.stringContaining('no font had a /ToUnicode CMap needing extension'),
        updatedAt: expect.any(Date),
      });
    });

    it('still reports applied when a font is genuinely extended', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'real-1', suggestionType: 'font-tounicode-extend-fix', value: null, issueFingerprint: 'MATTERHORN-10-001:font1' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(fontToUnicodeService.extendPartialToUnicode).mockReturnValue({ fontsExtended: 1, codesAdded: 4 } as any);

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(result.applied).toBe(1);
      expect(result.failed).toBe(0);
      const update = vi.mocked(prisma.aiAnalysis.update).mock.calls.find(
        call => call[0].where.jobId_issueId.issueId === 'real-1'
      );
      expect(update?.[0].data).toMatchObject({ status: 'applied' });
    });
  });

  describe('slow-apply logging (>5s, immediate)', () => {
    it('logs a single slow applyOneSuggestion call immediately, with suggestionType/issueId/duration', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'slow-1', suggestionType: 'alt-text', value: 'A red apple' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve({ success: true, description: 'set' } as any), 5010))
      );
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/slow apply.*suggestionType=alt-text issueId=slow-1 took \d+ms/)
      );
    }, 10000);

    it('does not log when every call stays under the 5s threshold', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'fast-1', suggestionType: 'alt-text', value: 'A red apple' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('slow apply'));
    });
  });

  /**
   * Regression for a real bug found live against X2: markTableAsArtifact
   * renames the /Table struct element itself, which findTargetTable's
   * positional "Nth /Table on this page" indexing depends on staying stable
   * across the whole batch. Calling it once PER ISSUE (as every other
   * structure-writer suggestion type here does) let an earlier same-page fix
   * silently shift the index every later same-page lookup resolved against
   * -- 6 of 49 real cases failed this way. Fixed by collecting every
   * table-artifact-fix issue in this approval run and calling
   * markTableAsArtifact exactly ONCE with all of them, before the main
   * per-suggestion loop processes anything.
   */
  it('batches every table-artifact-fix suggestion into a single markTableAsArtifact call, not one per issue', async () => {
    const jobWithIssues = {
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'table-artifact-1', code: 'MATTERHORN-15-005', element: 'table_p1_0' },
            { id: 'table-artifact-2', code: 'MATTERHORN-15-005', element: 'table_p1_1' },
          ],
        },
      },
    };
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobWithIssues as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'table-artifact-1', suggestionType: 'table-artifact-fix' },
      { issueId: 'table-artifact-2', suggestionType: 'table-artifact-fix' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    vi.mocked(pdfStructureWriterService.markTableAsArtifact).mockReturnValue([
      { issueId: 'table-artifact-1', success: true, before: 'Table', after: 'Retagged as Artifact' },
      { issueId: 'table-artifact-2', success: true, before: 'Table', after: 'Retagged as Artifact' },
    ]);

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.markTableAsArtifact).toHaveBeenCalledTimes(1);
    // resolveTableTargets isn't mocked with an explicit return value in this
    // test (it's not what this test is about -- see the mixed-same-page
    // test below for that), so the auto-mock returns undefined; asserted
    // explicitly here so this test still documents the real 3-argument call
    // shape rather than silently passing on an unchecked extra argument.
    expect(pdfStructureWriterService.markTableAsArtifact).toHaveBeenCalledWith(
      {},
      expect.arrayContaining([
        expect.objectContaining({ id: 'table-artifact-1' }),
        expect.objectContaining({ id: 'table-artifact-2' }),
      ]),
      undefined
    );
    expect(result.applied).toBe(2);
    expect(result.failed).toBe(0);
  });

  /**
   * Regression for the analogous batching requirement buildTableFromLayout
   * has (Slice 2d, PR #552): calling it once per issue would violate its
   * own single-combined-/ParentTree-commit contract, not just risk index
   * drift the way markTableAsArtifact's did. Also covers the real
   * architectural difference from table-artifact-fix: this batching needs
   * each issue's TableInfo, freshly re-parsed via
   * pdfComprehensiveParserService (not already available from the stored
   * audit report), matched by table.id === issue.element.
   */
  it('batches every table-from-layout-fix suggestion into a single buildTableFromLayout call, not one per issue', async () => {
    const jobWithIssues = {
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'table-layout-1', code: 'MATTERHORN-15-001', element: 'table_p1_0' },
            { id: 'table-layout-2', code: 'MATTERHORN-15-001', element: 'table_p1_1' },
          ],
        },
      },
    };
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobWithIssues as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'table-layout-1', suggestionType: 'table-from-layout-fix' },
      { issueId: 'table-layout-2', suggestionType: 'table-from-layout-fix' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    const { pdfComprehensiveParserService } = await import('../../../../src/services/pdf/pdf-comprehensive-parser.service');
    const table1 = { id: 'table_p1_0', pageNumber: 1, cells: [] } as any;
    const table2 = { id: 'table_p1_1', pageNumber: 1, cells: [] } as any;
    vi.mocked(pdfComprehensiveParserService.parseBuffer).mockResolvedValue({
      pages: [{ tables: [table1, table2] }],
      parsedPdf: undefined,
    } as any);
    vi.mocked(pdfStructureWriterService.buildTableFromLayout).mockReturnValue([
      { issueId: 'table-layout-1', success: true, before: 'Untagged', after: 'Built Table' },
      { issueId: 'table-layout-2', success: true, before: 'Untagged', after: 'Built Table' },
    ]);

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.buildTableFromLayout).toHaveBeenCalledTimes(1);
    // See the mixed-same-page test below for the actual preResolvedTargets
    // behavior -- this test isn't about that, so resolveTableTargets is left
    // on its auto-mock default (undefined), asserted explicitly rather than
    // silently passing on an unchecked extra argument.
    expect(pdfStructureWriterService.buildTableFromLayout).toHaveBeenCalledWith(
      {},
      expect.arrayContaining([
        expect.objectContaining({ issue: expect.objectContaining({ id: 'table-layout-1' }), table: table1 }),
        expect.objectContaining({ issue: expect.objectContaining({ id: 'table-layout-2' }), table: table2 }),
      ]),
      undefined
    );
    expect(result.applied).toBe(2);
    expect(result.failed).toBe(0);
  });

  /**
   * Regression for a real cross-batch finding on PR #554: markTableAsArtifact
   * and buildTableFromLayout each independently rename some /Table element to
   * /Artifact as part of their own operation. Both batches used to resolve
   * their own targets via their own internal findTargetTable call, at
   * whatever moment each batch ran -- so a page with BOTH suggestion types
   * would have its table-from-layout-fix entries resolved against a tree
   * table-artifact-fix's own batch had already shifted (or vice versa, since
   * both writers eventually rename something -- reordering doesn't fix it).
   * Fixed by resolving both batches' targets together, in ONE
   * resolveTableTargets call, before either writer runs, then passing that
   * SAME resolved map into both.
   */
  it('resolves table-artifact-fix and table-from-layout-fix targets together, from the same pre-mutation tree, before either writer runs', async () => {
    const jobWithIssues = {
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'table-artifact-1', code: 'MATTERHORN-15-005', element: 'table_p1_0' },
            { id: 'table-layout-1', code: 'MATTERHORN-15-001', element: 'table_p1_1' },
          ],
        },
      },
    };
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobWithIssues as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'table-artifact-1', suggestionType: 'table-artifact-fix' },
      { issueId: 'table-layout-1', suggestionType: 'table-from-layout-fix' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    const { pdfComprehensiveParserService } = await import('../../../../src/services/pdf/pdf-comprehensive-parser.service');
    const table1 = { id: 'table_p1_1', pageNumber: 1, cells: [] } as any;
    vi.mocked(pdfComprehensiveParserService.parseBuffer).mockResolvedValue({
      pages: [{ tables: [table1] }],
      parsedPdf: undefined,
    } as any);

    const preResolved = new Map([
      ['table-artifact-1', { dict: 'artifact-target-dict', ref: 'artifact-target-ref' }],
      ['table-layout-1', { dict: 'layout-target-dict', ref: 'layout-target-ref' }],
    ]) as any;
    vi.mocked(pdfStructureWriterService.resolveTableTargets).mockReturnValue(preResolved);
    vi.mocked(pdfStructureWriterService.markTableAsArtifact).mockReturnValue([
      { issueId: 'table-artifact-1', success: true, before: 'Table', after: 'Retagged as Artifact' },
    ]);
    vi.mocked(pdfStructureWriterService.buildTableFromLayout).mockReturnValue([
      { issueId: 'table-layout-1', success: true, before: 'Untagged', after: 'Built Table' },
    ]);

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    // resolveTableTargets got BOTH issues, combined, in one call.
    expect(pdfStructureWriterService.resolveTableTargets).toHaveBeenCalledTimes(1);
    expect(pdfStructureWriterService.resolveTableTargets).toHaveBeenCalledWith(
      {},
      expect.arrayContaining([
        expect.objectContaining({ id: 'table-artifact-1' }),
        expect.objectContaining({ id: 'table-layout-1' }),
      ])
    );

    // Both writers received the SAME pre-resolved map as their third arg.
    expect(pdfStructureWriterService.markTableAsArtifact).toHaveBeenCalledWith(
      {},
      expect.arrayContaining([expect.objectContaining({ id: 'table-artifact-1' })]),
      preResolved
    );
    expect(pdfStructureWriterService.buildTableFromLayout).toHaveBeenCalledWith(
      {},
      expect.arrayContaining([expect.objectContaining({ issue: expect.objectContaining({ id: 'table-layout-1' }) })]),
      preResolved
    );

    expect(result.applied).toBe(2);
    expect(result.failed).toBe(0);
  });

  it('includes table-header-fix and table-header-fix-column issues in the SAME pre-resolution pass as table-artifact-fix/table-from-layout-fix', async () => {
    // CodeRabbit finding on PR #560, confirmed real: the two new
    // suggestion types this PR adds also resolve their target /Table
    // positionally (findTargetTable), so they're exposed to the identical
    // cross-batch drift risk PR #554 already fixed for the artifact/layout
    // pair -- they must be resolved from the SAME pre-mutation tree too.
    const jobWithIssues = {
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'table-artifact-1', code: 'MATTERHORN-15-005', element: 'table_p1_0' },
            { id: 'table-header-1', code: 'MATTERHORN-15-002', element: 'table_p1_1' },
            { id: 'table-header-col-1', code: 'MATTERHORN-15-002', element: 'table_p1_2' },
          ],
        },
      },
    };
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobWithIssues as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'table-artifact-1', suggestionType: 'table-artifact-fix' },
      { issueId: 'table-header-1', suggestionType: 'table-header-fix' },
      { issueId: 'table-header-col-1', suggestionType: 'table-header-fix-column' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');

    const preResolved = new Map([
      ['table-artifact-1', { dict: 'artifact-target-dict', ref: 'artifact-target-ref' }],
      ['table-header-1', { dict: 'header-target-dict', ref: 'header-target-ref' }],
      ['table-header-col-1', { dict: 'header-col-target-dict', ref: 'header-col-target-ref' }],
    ]) as any;
    vi.mocked(pdfStructureWriterService.resolveTableTargets).mockReturnValue(preResolved);
    vi.mocked(pdfStructureWriterService.markTableAsArtifact).mockReturnValue([
      { issueId: 'table-artifact-1', success: true, before: 'Table', after: 'Retagged as Artifact' },
    ]);
    vi.mocked(pdfStructureWriterService.fixSimpleTableHeaders).mockReturnValue([
      { issueId: 'table-header-1', success: true, before: 'TD', after: 'Promoted to TH' },
    ]);
    vi.mocked(pdfStructureWriterService.fixSimpleTableColumnHeaders).mockReturnValue([
      { issueId: 'table-header-col-1', success: true, before: 'TD', after: 'Promoted to TH' },
    ]);

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    // resolveTableTargets got ALL THREE issues, combined, in one call.
    expect(pdfStructureWriterService.resolveTableTargets).toHaveBeenCalledTimes(1);
    expect(pdfStructureWriterService.resolveTableTargets).toHaveBeenCalledWith(
      {},
      expect.arrayContaining([
        expect.objectContaining({ id: 'table-artifact-1' }),
        expect.objectContaining({ id: 'table-header-1' }),
        expect.objectContaining({ id: 'table-header-col-1' }),
      ])
    );

    // Both new writers received the SAME pre-resolved map as their third arg.
    expect(pdfStructureWriterService.fixSimpleTableHeaders).toHaveBeenCalledWith(
      {},
      expect.arrayContaining([expect.objectContaining({ id: 'table-header-1' })]),
      preResolved
    );
    expect(pdfStructureWriterService.fixSimpleTableColumnHeaders).toHaveBeenCalledWith(
      {},
      expect.arrayContaining([expect.objectContaining({ id: 'table-header-col-1' })]),
      preResolved
    );

    expect(result.applied).toBe(3);
    expect(result.failed).toBe(0);
  });

  // CodeRabbit finding on PR #563, confirmed real: resolveColorContrastTargets's
  // ordinal-pairing mechanism needs to see every issue mapped to a shared
  // run/line-cluster, not just the ones a user happened to approve in this
  // run -- rebuilding the batch from only "approved" issues means approving
  // one half of a two-issue cluster leaves the resolver seeing 1 target
  // against 2 real slots, a genuine count mismatch that silently fails an
  // approval the suggestion step already confirmed was eligible.
  it('resolves color-contrast-fix using ALL sibling contrast issues from the audit report, not just the approved subset', async () => {
    const jobWithIssues = {
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'contrast-1', code: 'COLOR-CONTRAST', pageNumber: 1, contrastData: { foreground: '#ff0000', background: '#ffffff', ratio: 3.7, requiredRatio: 4.5, isLargeText: false } },
            { id: 'contrast-2', code: 'COLOR-CONTRAST', pageNumber: 1, contrastData: { foreground: '#000000', background: '#ffffff', ratio: 2.1, requiredRatio: 4.5, isLargeText: false } },
          ],
        },
      },
    };
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobWithIssues as any);
    // Only contrast-1 is approved -- contrast-2 is its sibling on the same
    // page/cluster but was never approved in this run.
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'contrast-1', suggestionType: 'color-contrast-fix', value: '#cc0000' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfContrastWriterService, resolveColorContrastTargets } = await import('../../../../src/services/pdf/pdf-contrast-writer.service');
    vi.mocked(resolveColorContrastTargets).mockResolvedValue(new Map());
    vi.mocked(pdfContrastWriterService.fixColorContrast).mockResolvedValue({ issueId: 'contrast-1', success: true, before: 'a', after: 'b' });

    await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(resolveColorContrastTargets).toHaveBeenCalledWith(
      {},
      expect.arrayContaining([
        expect.objectContaining({ id: 'contrast-1' }),
        expect.objectContaining({ id: 'contrast-2' }),
      ])
    );
  });

  // A contrast issue whose text already meets the ratio against its solid
  // fill (by the fill colours) is held for a visual check: not applied, not
  // failed, not closed -- on the manual review list with the reason -- and
  // counted under its own key in declinedExistingContentByType.
  it('holds a contrast issue that passes by Ninja\'s colours for manual review, counted apart from fixes and failures', async () => {
    const jobWithIssues = {
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'contrast-1', code: 'COLOR-CONTRAST', pageNumber: 1, contrastData: { foreground: '#8a8a8a', background: '#d0d0d0', ratio: 2.4, requiredRatio: 4.5, isLargeText: false } },
          ],
        },
      },
    };
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobWithIssues as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'contrast-1', suggestionType: 'color-contrast-fix', value: '#000000' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const writer = await import('../../../../src/services/pdf/pdf-contrast-writer.service');
    const reason = "Ninja's colour computation says this passes; audit disagrees. Check visually. Text #231f20 on solid fill #d0d2d3 is 12.10:1 by fill colours (required 4.5:1; audit measured #8a8a8a on #d0d0d0)";
    vi.mocked(writer.resolveColorContrastTargets).mockResolvedValue(new Map());
    vi.mocked(writer.isContrastDetectionFalsePositive).mockImplementation((r) => r?.startsWith("Ninja's colour computation says this passes") ?? false);
    vi.mocked(writer.pdfContrastWriterService.fixColorContrast).mockResolvedValue({
      issueId: 'contrast-1', success: false, declined: true, before: 'a', after: 'unchanged', error: reason,
    });

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(result.applied).toBe(0);
    expect(result.failed).toBe(0);
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: 'not-applicable', lastErrorReason: reason,
        requiresManualReview: true, manualReviewCompletedAt: null, guidance: reason,
      }),
    }));
    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ declinedExistingContentByType: { 'color-contrast-fix:detection-false-positive': 1 } })
    );
  });

  // A fix the damage guard reverted leaves the text unchanged: held for
  // review with the guard's reason (never applied, and not a retryable
  // failure that would compute the same fix again), under its own key.
  it('holds a contrast issue whose fix the damage guard reverted for manual review, under its own key', async () => {
    const jobWithIssues = {
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'contrast-1', code: 'COLOR-CONTRAST', pageNumber: 1, contrastData: { foreground: '#8a8a8a', background: '#d0d0d0', ratio: 2.4, requiredRatio: 4.5, isLargeText: false } },
          ],
        },
      },
    };
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobWithIssues as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'contrast-1', suggestionType: 'color-contrast-fix', value: '#000000' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const writer = await import('../../../../src/services/pdf/pdf-contrast-writer.service');
    const reason = "Contrast fix reverted, it lowered contrast against the text's real surroundings (1.90:1 after vs 2.40:1 before); the flagged text is unchanged, though 1 sibling run(s) nearby were recoloured: x";
    vi.mocked(writer.resolveColorContrastTargets).mockResolvedValue(new Map());
    vi.mocked(writer.isContrastDetectionFalsePositive).mockReturnValue(false);
    vi.mocked(writer.isContrastFixRevertedForReview).mockImplementation((r) => r?.includes('Contrast fix reverted, it lowered contrast') ?? false);
    vi.mocked(writer.pdfContrastWriterService.fixColorContrast).mockResolvedValue({
      issueId: 'contrast-1', success: false, before: 'a', after: 'unknown', error: reason,
    });

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(result.applied).toBe(0);
    expect(result.failed).toBe(0);
    expect(prisma.aiAnalysis.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        status: 'not-applicable', lastErrorReason: reason,
        requiresManualReview: true, manualReviewCompletedAt: null, guidance: reason,
      }),
    }));
    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ declinedExistingContentByType: { 'color-contrast-fix:fix-reverted': 1 } })
    );
  });

  // See RemediationCycleEvent.concurrentSuggestionTypes' own doc comment:
  // color-contrast-fix is the one type applied under real Promise.all/
  // pLimit concurrency (the page-grouped "Phase 2" pass below the main
  // sequential loop), so a reader of timingBySuggestionTypeMs needs to
  // know not to compare its totalMs against the round's own wall-clock.
  it('flags color-contrast-fix as concurrentSuggestionTypes when any is approved this round', async () => {
    const jobWithIssues = {
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'contrast-1', code: 'COLOR-CONTRAST', pageNumber: 1, contrastData: { foreground: '#ff0000', background: '#ffffff', ratio: 3.7, requiredRatio: 4.5, isLargeText: false } },
          ],
        },
      },
    };
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobWithIssues as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'contrast-1', suggestionType: 'color-contrast-fix', value: '#cc0000' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfContrastWriterService, resolveColorContrastTargets } = await import('../../../../src/services/pdf/pdf-contrast-writer.service');
    vi.mocked(resolveColorContrastTargets).mockResolvedValue(new Map());
    vi.mocked(pdfContrastWriterService.fixColorContrast).mockResolvedValue({ issueId: 'contrast-1', success: true, before: 'a', after: 'b' });

    await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
      expect.objectContaining({ concurrentSuggestionTypes: ['color-contrast-fix'] })
    );
  });

  // CodeRabbit finding on PR #563, confirmed real: a successful contrast fix
  // rewrites the page's content stream (spliceColorFix inserts/replaces
  // bytes, commonly changing length), silently invalidating every OTHER
  // same-page match's precomputed byte offsets for the rest of the batch.
  it('re-resolves color-contrast matches after a successful same-page fix, instead of reusing stale offsets for the next one', async () => {
    const jobWithIssues = {
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'contrast-1', code: 'COLOR-CONTRAST', pageNumber: 1, contrastData: { foreground: '#ff0000', background: '#ffffff', ratio: 3.7, requiredRatio: 4.5, isLargeText: false } },
            { id: 'contrast-2', code: 'COLOR-CONTRAST', pageNumber: 1, contrastData: { foreground: '#000000', background: '#ffffff', ratio: 2.1, requiredRatio: 4.5, isLargeText: false } },
          ],
        },
      },
    };
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobWithIssues as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'contrast-1', suggestionType: 'color-contrast-fix', value: '#cc0000' },
      { issueId: 'contrast-2', suggestionType: 'color-contrast-fix', value: '#111111' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfContrastWriterService, resolveColorContrastTargets } = await import('../../../../src/services/pdf/pdf-contrast-writer.service');
    vi.mocked(resolveColorContrastTargets).mockResolvedValue(new Map());
    vi.mocked(pdfContrastWriterService.fixColorContrast)
      .mockResolvedValueOnce({ issueId: 'contrast-1', success: true, before: 'a', after: 'b' })
      .mockResolvedValueOnce({ issueId: 'contrast-2', success: true, before: 'c', after: 'd' });

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    // Once upfront, then again before the SECOND same-page fix (which comes
    // after the first one already succeeded) -- never reusing offsets
    // computed against a page that's since been rewritten.
    expect(resolveColorContrastTargets).toHaveBeenCalledTimes(2);
    expect(result.applied).toBe(2);
    expect(result.failed).toBe(0);
  });

  // CodeRabbit finding on this feature's own PR, confirmed real: ANY
  // successful content-stream rewrite invalidates a page's precomputed byte
  // offsets, not just another contrast fix -- untagged-content-fix
  // (fixUntaggedContent) splices /Artifact BMC…EMC into the page, which
  // shifts every later offset on it exactly like a same-page contrast fix
  // would. A pending color-contrast-fix on that same page must re-resolve
  // rather than reuse offsets computed before the untagged-content fix ran.
  it('re-resolves color-contrast matches after a same-page untagged-content-fix, not just after another contrast fix', async () => {
    const jobWithIssues = {
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'untagged-1', code: 'UNTAGGED-CONTENT', pageNumber: 1 },
            { id: 'contrast-1', code: 'COLOR-CONTRAST', pageNumber: 1, contrastData: { foreground: '#ff0000', background: '#ffffff', ratio: 3.7, requiredRatio: 4.5, isLargeText: false } },
          ],
        },
      },
    };
    vi.mocked(prisma.job.findUnique).mockResolvedValue(jobWithIssues as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'untagged-1', suggestionType: 'untagged-content-fix' },
      { issueId: 'contrast-1', suggestionType: 'color-contrast-fix', value: '#cc0000' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    vi.mocked(pdfStructureWriterService.fixUntaggedContent).mockReturnValue([
      { issueId: 'untagged-1', success: true, before: '1 untagged region', after: 'marked as /Artifact' },
    ]);

    const { pdfContrastWriterService, resolveColorContrastTargets } = await import('../../../../src/services/pdf/pdf-contrast-writer.service');
    vi.mocked(resolveColorContrastTargets).mockResolvedValue(new Map());
    vi.mocked(pdfContrastWriterService.fixColorContrast).mockResolvedValue({ issueId: 'contrast-1', success: true, before: 'a', after: 'b' });

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    // Once upfront, then again before the contrast fix -- because the
    // untagged-content-fix on the SAME page ran first in this batch.
    expect(resolveColorContrastTargets).toHaveBeenCalledTimes(2);
    expect(result.applied).toBe(2);
    expect(result.failed).toBe(0);
  });

  // PR #949 review finding: the per-page isolation backstop added for the
  // T3 "Invalid page request" investigation calls recordApplyFailure
  // (prisma.aiAnalysis.update) in its own catch -- if THAT write itself
  // throws (a transient DB error, not exotic), it used to escape the
  // backstop entirely, defeating the whole point of adding it. Confirmed
  // live here that a failing recordApplyFailure write doesn't need an
  // exotic trigger: applyOneSuggestion's own ordinary failure branch
  // already calls it unprotected, so a normal fixColorContrast failure is
  // enough to reach it. The fix wraps the backstop's own call in a second
  // try/catch; this proves the round still completes (and a sibling page's
  // suggestion still applies) instead of the whole Promise.all rejecting.
  it('does not let recordApplyFailure itself throwing escape the per-page backstop or take down a sibling page', async () => {
    // Distinct pages (1 and 2) -- resolveColorContrastTargets' own
    // page-grouping puts these in SEPARATE Promise.all entries, so this
    // genuinely exercises "one page's failure doesn't cost a DIFFERENT
    // page's own closure", not just "the next suggestion in the same
    // page's sequential for-loop still runs".
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'contrast-fails', code: 'COLOR-CONTRAST', pageNumber: 1, contrastData: { foreground: '#ff0000', background: '#ffffff', ratio: 3.7, requiredRatio: 4.5, isLargeText: false } },
            { id: 'contrast-succeeds', code: 'COLOR-CONTRAST', pageNumber: 2, contrastData: { foreground: '#ff0000', background: '#ffffff', ratio: 3.7, requiredRatio: 4.5, isLargeText: false } },
          ],
        },
      },
    } as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'contrast-fails', suggestionType: 'color-contrast-fix', value: '#cc0000' },
      { issueId: 'contrast-succeeds', suggestionType: 'color-contrast-fix', value: '#111111' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');
    // recordApplyFailure's own write for contrast-fails throws every time
    // (simulating a transient DB error reaching it from either
    // applyOneSuggestion's own ordinary failure branch or the backstop's
    // own now-protected retry) -- scoped to that one issueId specifically
    // so contrast-succeeds' own unrelated "mark applied" write still
    // succeeds normally, matching what this test is actually isolating.
    // This mockImplementation persists on this SHARED mock beyond this
    // test -- this file's own beforeEach only clearAllMocks (call
    // history), not resetAllMocks (implementations) -- so it's explicitly
    // restored at the end of this test, below.
    vi.mocked(prisma.aiAnalysis.update).mockImplementation(async (args: any) => {
      if (args?.where?.jobId_issueId?.issueId === 'contrast-fails') {
        throw new Error('transient DB error');
      }
      return {} as any;
    });

    const { pdfContrastWriterService, resolveColorContrastTargets } = await import('../../../../src/services/pdf/pdf-contrast-writer.service');
    vi.mocked(resolveColorContrastTargets).mockResolvedValue(new Map());
    // Keyed by issueId (not call order) -- contrast-fails' own
    // applyOneSuggestion attempt can legitimately call fixColorContrast
    // more than once (its own catch's recordApplyFailure throwing turns
    // into a SECOND, escaped attempt via the backstop's own retry logic),
    // so a plain mockResolvedValueOnce sequence would desync from which
    // issue is actually being retried.
    vi.mocked(pdfContrastWriterService.fixColorContrast).mockImplementation(async (_doc: any, issue: any) =>
      issue.id === 'contrast-fails'
        ? { issueId: 'contrast-fails', success: false, before: 'a', after: 'unknown', error: 'simulated fixer failure' }
        : { issueId: 'contrast-succeeds', success: true, before: 'c', after: 'd' }
    );

    try {
      // Must resolve, not reject -- a recordApplyFailure throw escaping the
      // backstop would reject this whole call instead.
      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

      // contrast-fails may be counted failed more than once (its own
      // escape-then-backstop-retry shape double-counts under this
      // artificial always-throws mock) -- the real assertion is that it
      // never masks itself as a clean success, and that it never costs
      // the DIFFERENT page's own sibling suggestion.
      expect(result.failed).toBeGreaterThanOrEqual(1);
      expect(result.applied).toBe(1);
      expect(result.errors.some(e => e.issueId === 'contrast-fails')).toBe(true);
      expect(result.errors.every(e => e.issueId !== 'contrast-succeeds')).toBe(true);
    } finally {
      vi.mocked(prisma.aiAnalysis.update).mockReset();
    }
  });

  // Real incident, 2026-12-24: this cross-page concurrent branch never got
  // the sequential pass's own 2026-11-28 yield fix (see timedApply's call
  // site in the sequential loop above) -- a document with many
  // color-contrast-fix suggestions spread across many pages could still
  // block the event loop for its own long, unbroken stretch here. A
  // macrotask scheduled before the call can only run DURING it if something
  // inside yields first (every mock below resolves via microtasks, which
  // always fully drain before Node visits the macrotask/check phase).
  it('yields the event loop in the concurrent color-contrast-fix branch (distinct pages)', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1',
      output: {
        fileName: 'doc.pdf',
        auditReport: {
          issues: [
            { id: 'contrast-1', code: 'COLOR-CONTRAST', pageNumber: 1, contrastData: { foreground: '#ff0000', background: '#ffffff', ratio: 3.7, requiredRatio: 4.5, isLargeText: false } },
            { id: 'contrast-2', code: 'COLOR-CONTRAST', pageNumber: 2, contrastData: { foreground: '#ff0000', background: '#ffffff', ratio: 3.7, requiredRatio: 4.5, isLargeText: false } },
          ],
        },
      },
    } as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'contrast-1', suggestionType: 'color-contrast-fix', value: '#cc0000' },
      { issueId: 'contrast-2', suggestionType: 'color-contrast-fix', value: '#cc0000' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfContrastWriterService, resolveColorContrastTargets } = await import('../../../../src/services/pdf/pdf-contrast-writer.service');
    vi.mocked(resolveColorContrastTargets).mockResolvedValue(new Map());
    vi.mocked(pdfContrastWriterService.fixColorContrast).mockResolvedValue({ issueId: 'contrast-1', success: true, before: 'a', after: 'b' });

    let markerFired = false;
    setImmediate(() => { markerFired = true; });

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(result.applied).toBe(2);
    expect(markerFired).toBe(true);
  });

  it('dispatches a tagged-content-artifact-split-fix suggestion (no value, rule-based) to fixTaggedContentInsideArtifact', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'nested-1', suggestionType: 'tagged-content-artifact-split-fix' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    vi.mocked(pdfStructureWriterService.fixTaggedContentInsideArtifact).mockReturnValue([
      { issueId: 'nested-1', success: true, before: '1 real structure element(s) nested inside an /Artifact span', after: '1 element(s) excised' },
    ]);

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.fixTaggedContentInsideArtifact).toHaveBeenCalled();
    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);
  });

  it('dispatches a table-cell-reattach-fix suggestion (no value, rule-based) to reattachTableCell', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'cell-1', suggestionType: 'table-cell-reattach-fix' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    vi.mocked(pdfStructureWriterService.reattachTableCell).mockReturnValue([
      { issueId: 'cell-1', success: true, before: 'disconnected from the structure tree', after: 'reattached into its containing /TR' },
    ]);

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.reattachTableCell).toHaveBeenCalled();
    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);
  });

  it('dispatches a table-row-reattach-fix suggestion (no value, rule-based) to reattachTableRow', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'row-1', suggestionType: 'table-row-reattach-fix' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    vi.mocked(pdfStructureWriterService.reattachTableRow).mockReturnValue([
      { issueId: 'row-1', success: true, before: 'disconnected from the structure tree', after: 'reattached into its containing /Table' },
    ]);

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.reattachTableRow).toHaveBeenCalled();
    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);
  });

  /**
   * Regression: both suggestion types dispatch with no `value` (see their
   * own dispatchIssue branches) and were missing from STRUCTURE_WRITER_TYPES
   * when each was first added -- a real production bug confirmed live on
   * T4.pdf (347 placedpdf-retag-fix failures, 11/11
   * artifact-unwrap-complex-fix failures in a single round), where every
   * attempt failed with "No value and not a structure-writer type" before
   * ever reaching the real writer call below.
   */
  it('dispatches an artifact-unwrap-complex-fix suggestion (no value, rule-based) to fixArtifactSwallowsContentComplex', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'complex-1', suggestionType: 'artifact-unwrap-complex-fix' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    vi.mocked(pdfStructureWriterService.fixArtifactSwallowsContentComplex).mockReturnValue(
      { issueId: 'complex-1', success: true, before: 'real text swallowed alongside decorative drawing', after: 'real text split out' },
    );

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.fixArtifactSwallowsContentComplex).toHaveBeenCalled();
    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);
  });

  it('dispatches a placedpdf-retag-fix suggestion (no value, rule-based) to retagPlacedPdfAsFigure', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'placed-1', suggestionType: 'placedpdf-retag-fix' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    vi.mocked(pdfStructureWriterService.retagPlacedPdfAsFigure).mockReturnValue(
      { issueId: 'placed-1', success: true, before: '/PlacedPDF content unreachable from the structure tree', after: 'retagged as /Figure' },
    );

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.retagPlacedPdfAsFigure).toHaveBeenCalled();
    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);
  });

  /**
   * Same real bug class as the artifact-unwrap-complex-fix/placedpdf-retag-fix
   * regression above (both missing from STRUCTURE_WRITER_TYPES when first
   * added) -- link-missing-annotation-fix ALSO dispatches with no `value`
   * (deterministic, rule-based, apply-to-pdf -- see its own dispatchIssue
   * branch), so it needed the same registration. Added proactively here
   * rather than discovered live.
   */
  it('dispatches a link-missing-annotation-fix suggestion (no value, rule-based) to fixLinkMissingAnnotation', async () => {
    // Applied only while the tenant's linkAutoUri switch is on (linkAutoSwitchOffReason).
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ ...jobRow, tenantId: 'tenant-1' } as any);
    (prisma as unknown as { tenant: unknown }).tenant = {
      findUnique: vi.fn().mockResolvedValue({ settings: { aiRemediation: { linkAutoUri: true } } }),
    };
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'link-missing-1', suggestionType: 'link-missing-annotation-fix' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    vi.mocked(pdfStructureWriterService.fixLinkMissingAnnotation).mockReturnValue(
      { issueId: 'link-missing-1', success: true, before: 'URL-shaped text with no Link annotation', after: 'Created a /Link annotation + structure element' },
    );

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.fixLinkMissingAnnotation).toHaveBeenCalled();
    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);    delete (prisma as unknown as { tenant?: unknown }).tenant;
  });

  /**
   * Same real bug class as the three regressions above, but caught as a
   * PRE-EXISTING gap rather than a new addition: toc-structure-fix's own
   * dispatch branch and fixTocStructure writer call shipped with no
   * `value` (same rule-based/no-value shape as every case above), but
   * 'toc-structure-fix' was never added to STRUCTURE_WRITER_TYPES -- every
   * real apply attempt for it would have failed with "No value and not a
   * structure-writer type" before ever reaching fixTocStructure below.
   */
  it('dispatches a toc-structure-fix suggestion (no value, rule-based) to fixTocStructure', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'toc-structure-1', suggestionType: 'toc-structure-fix' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    vi.mocked(pdfStructureWriterService.fixTocStructure).mockReturnValue(
      { issueId: 'toc-structure-1', success: true, before: 'TOC rows tagged as plain custom styles', after: 'Built 1 new /TOC > /TOCI container(s)' },
    );

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.fixTocStructure).toHaveBeenCalled();
    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);
  });

  /**
   * Same real bug class as the three regressions above: table-struct-
   * trailing-note-move's own dispatch branch and applyTrailingSourceNoteMove
   * call were added alongside the no-headers/no-summary table-struct-*
   * fixes, but -- same pre-existing-gap shape as toc-structure-fix above --
   * the new suggestionType was never added to STRUCTURE_WRITER_TYPES.
   * applyTrailingSourceNoteMove itself was fully implemented and unit-
   * tested in isolation (table-struct-check.test.ts) and the validator
   * code existed too, but nothing in the codebase ever called the fixer
   * from a real apply attempt -- confirmed live on T1's own certification
   * run: the fixer never fired even though its target table matched.
   * Unlike the three regressions above, there was never even a dispatch
   * branch or a validator issue code for this one before this fix --
   * both were added together with this test.
   */
  it('dispatches a table-struct-trailing-note-move suggestion (no value, rule-based) to applyTrailingSourceNoteMove', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'table-struct_r42', suggestionType: 'table-struct-trailing-note-move' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { applyTrailingSourceNoteMove } = await import('../../../../src/services/pdf/table-struct-check');
    vi.mocked(applyTrailingSourceNoteMove).mockReturnValue(
      { success: true, before: 'Trailing row inside the Table, tagged as a table cell', after: 'Moved out of the Table into a P sibling placed immediately after it' },
    );

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(applyTrailingSourceNoteMove).toHaveBeenCalledWith(expect.anything(), 'table-struct_r42');
    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);
  });

  /**
   * Regression: a suggestion's issueId is a per-audit sequential counter
   * that gets reassigned whenever a re-audit replaces the audit report --
   * a suggestion approved against an older audit pass can carry an issueId
   * that no longer exists in the fresh auditReport.issues even though the
   * underlying finding (same page, same defect) still does, just under a
   * new id. Falling straight back to a bare {id: issueId} placeholder with
   * no pageNumber made every structure-writer fix reject it immediately --
   * confirmed live on a staging corpus job (9 of 11 placedpdf-retag-fix/
   * artifact-unwrap-complex-fix suggestions, all pre-dating the job's most
   * recent re-audit, all failing with "Issue has no pageNumber"). This
   * re-resolves the same real issue via issueFingerprint before giving up.
   */
  it('resolves a suggestion via issueFingerprint when its issueId no longer matches any issue in the fresh audit report', async () => {
    const { buildIssueFingerprint } = await import('../../../../src/services/pdf/ai-analysis.service');
    const freshIssue = {
      id: 'fresh-id-42',
      source: 'structure',
      severity: 'serious',
      code: 'PLACEDPDF-NOT-TAGGED',
      message: 'unused in this test',
      pageNumber: 7,
      element: 'placedpdf_p7_x100_y200',
    };
    const fingerprint = buildIssueFingerprint(freshIssue as any);

    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1',
      output: { fileName: 'doc.pdf', auditReport: { issues: [freshIssue] } },
    } as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'stale-id-999', issueFingerprint: fingerprint, suggestionType: 'placedpdf-retag-fix' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    vi.mocked(pdfStructureWriterService.retagPlacedPdfAsFigure).mockReturnValue(
      { issueId: 'stale-id-999', success: true, before: '/PlacedPDF content unreachable from the structure tree', after: 'retagged as /Figure' },
    );

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfStructureWriterService.retagPlacedPdfAsFigure).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'fresh-id-42', pageNumber: 7, element: 'placedpdf_p7_x100_y200' }),
    );
    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);
  });

  it('does not call pdfComprehensiveParserService when no table-from-layout-fix suggestions are in the batch', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfComprehensiveParserService } = await import('../../../../src/services/pdf/pdf-comprehensive-parser.service');

    await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfComprehensiveParserService.parseBuffer).not.toHaveBeenCalled();
  });

  /**
   * Part 2 of the alt-text correlation/dispatch fix: a genuinely-untagged
   * image has no /Figure for setAltText to target at all. Before this,
   * setAltText would just fail honestly ("No Figure element..."), leaving
   * the suggestion permanently inapplicable. Now buildFigureFromImage runs
   * FIRST (batched, via ensureFigureForImages), building the missing Figure
   * so setAltText's own existing resolution can find it.
   */
  it('builds a missing Figure via buildFigureFromImage before applying an alt-text suggestion whose image has none', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    // No Figure resolves for this image yet -- must trigger the prerequisite build.
    vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue(null);
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfParserService } = await import('../../../../src/services/pdf/pdf-parser.service');
    const { imageExtractorService } = await import('../../../../src/services/pdf/image-extractor.service');
    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
    const parsedPdf = { fake: 'parsed-pdf' } as any;
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue(parsedPdf);
    vi.mocked(pdfParserService.close).mockResolvedValue(undefined as any);
    vi.mocked(imageExtractorService.extractImages).mockResolvedValue({
      pages: [{
        pageNumber: 1,
        totalImages: 1,
        images: [{ id: 'issue-1', pageNumber: 1, index: 0, position: { x: 10, y: 20, width: 30, height: 40 } } as any],
      }],
      totalImages: 1,
      imageFormats: {},
      imagesWithAltText: 0,
      imagesWithoutAltText: 1,
      decorativeImages: 0,
    } as any);
    vi.mocked(pdfStructureWriterService.buildFigureFromImage).mockResolvedValue([
      { issueId: 'issue-1', success: true, before: 'Untagged', after: 'Built Figure' },
    ]);

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfParserService.parseBuffer).toHaveBeenCalledTimes(1);
    expect(imageExtractorService.extractImages).toHaveBeenCalledWith(parsedPdf, expect.objectContaining({ minWidth: 1, minHeight: 1 }));
    expect(pdfStructureWriterService.buildFigureFromImage).toHaveBeenCalledTimes(1);
    expect(pdfStructureWriterService.buildFigureFromImage).toHaveBeenCalledWith(
      {},
      parsedPdf,
      [{ imageId: 'issue-1', pageNumber: 1, position: { x: 10, y: 20, width: 30, height: 40 } }]
    );
    expect(pdfParserService.close).toHaveBeenCalledWith(parsedPdf);
    // buildFigureFromImage ran BEFORE setAltText, and setAltText still went ahead.
    // allowReplaceExisting: false -- plain 'alt-text' only ever fires for a
    // Figure the validator found missing alt, so no override is needed.
    expect(pdfModifierService.setAltText).toHaveBeenCalledWith({}, 'issue-1', 'A red apple', { allowReplaceExisting: false });
    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);
  });

  it('does not call buildFigureFromImage when the alt-text suggestion\'s image already has a resolvable Figure', async () => {
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
    ] as any);
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
    vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({ fake: 'figure-dict' } as any);
    vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const { pdfParserService } = await import('../../../../src/services/pdf/pdf-parser.service');
    const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(pdfParserService.parseBuffer).not.toHaveBeenCalled();
    expect(pdfStructureWriterService.buildFigureFromImage).not.toHaveBeenCalled();
    expect(result.applied).toBe(1);
    expect(result.failed).toBe(0);
  });

  it('throws when the job does not exist', async () => {
    vi.mocked(prisma.job.findUnique).mockResolvedValue(null as any);

    await expect(aiAnalysisService.applyApprovedSuggestions('missing-job', 1, 'user-1', 'apply_all'))
      .rejects.toThrow('Job not found');
  });

  /**
   * Real incident (X1.pdf, 2026-10-20): a suggestion whose
   * apply handler fails for a structural reason that never changes (e.g. the
   * PDF genuinely has no Figure element for this image) stayed 'approved'
   * forever -- nothing ever updated its status on failure -- and was
   * silently re-approved and re-attempted every single auto-mode round, the
   * same ~190 suggestion IDs failing with the identical error message in all
   * 3 rounds, burning that round's AI analysis cost on guaranteed repeats.
   * failedAttempts caps this: below MAX_APPLY_ATTEMPTS (2) a failure just
   * increments the counter (one more real try next round); at the cap, the
   * row is marked 'failed' (terminal) so actionableFound's pending/approved
   * query stops picking it up.
   */
  describe('retry cap for permanently-failing suggestions (failedAttempts)', () => {
    it('increments failedAttempts but leaves status untouched (still approved) below MAX_APPLY_ATTEMPTS', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple', failedAttempts: 0 },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({
        success: false,
        error: 'The PDF structure tree has no Figure elements',
      } as any);

      await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
        data: {
          failedAttempts: 1,
          lastErrorReason: 'The PDF structure tree has no Figure elements',
          updatedAt: expect.any(Date),
        },
      });
    });

    it('marks the suggestion "failed" (terminal) once it reaches MAX_APPLY_ATTEMPTS, instead of leaving it approved to be retried forever', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple', failedAttempts: 1 },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({
        success: false,
        error: 'The PDF structure tree has no Figure elements',
      } as any);

      await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
        data: {
          failedAttempts: 2,
          lastErrorReason: 'The PDF structure tree has no Figure elements',
          status: 'failed',
          updatedAt: expect.any(Date),
        },
      });
    });

    it('counts a thrown error toward the same retry cap as a modification.success:false result, and records its message as lastErrorReason', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple', failedAttempts: 1 },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockRejectedValue(new Error('unexpected crash'));

      await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
        data: {
          failedAttempts: 2,
          lastErrorReason: 'unexpected crash',
          status: 'failed',
          updatedAt: expect.any(Date),
        },
      });
    });

    // Q2 Auto Mode stall follow-up (2026-12-22): a suggestionType genuinely
    // missing from STRUCTURE_WRITER_TYPES used to just bump the round's
    // local `failed` counter here and return -- never calling
    // recordApplyFailure -- so the row stayed 'approved' and got
    // re-approved every single round forever (a pure code gap: no retry
    // ever fixes it). Confirmed live on the Q2 diagnostic rerun: 19 rows
    // failed identically every round from round 1 through round 7.
    it('ages out a suggestionType missing from STRUCTURE_WRITER_TYPES via the retry cap, instead of staying approved forever', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'gap-1', suggestionType: 'totally-made-up-writer-type', value: null, failedAttempts: 1 },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

      expect(result.failed).toBe(1);
      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'gap-1' } },
        data: {
          failedAttempts: 2,
          lastErrorReason: 'No value and not a structure-writer type',
          status: 'failed',
          updatedAt: expect.any(Date),
        },
      });
    });

    // Same follow-up: an independent backstop for the 2 placedpdf-retag-fix
    // + 1 color-contrast-fix rows the Q2 rerun also found stuck 'approved'
    // forever, where failedAttempts itself was NOT reaching the cap (root
    // cause still open -- see the PR's own follow-up note). A suggestion
    // that fails with the IDENTICAL error text two rounds running has
    // already proven itself unfixable regardless of what failedAttempts
    // currently reads, so this goes terminal on reason match alone.
    it('goes terminal on a repeated identical failure reason even when failedAttempts has not reached the cap', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        {
          issueId: 'issue-1',
          suggestionType: 'alt-text',
          value: 'A red apple',
          failedAttempts: 0,
          lastErrorReason: 'The PDF structure tree has no Figure elements',
        },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({
        success: false,
        error: 'The PDF structure tree has no Figure elements',
      } as any);

      await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
        data: {
          failedAttempts: 1,
          lastErrorReason: 'The PDF structure tree has no Figure elements',
          status: 'failed',
          updatedAt: expect.any(Date),
        },
      });
    });

    it('does NOT go terminal early when this round\'s failure reason differs from the stored lastErrorReason', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        {
          issueId: 'issue-1',
          suggestionType: 'alt-text',
          value: 'A red apple',
          failedAttempts: 0,
          lastErrorReason: 'Some earlier, unrelated failure',
        },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({
        success: false,
        error: 'The PDF structure tree has no Figure elements',
      } as any);

      await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
        data: {
          failedAttempts: 1,
          lastErrorReason: 'The PDF structure tree has no Figure elements',
          updatedAt: expect.any(Date),
        },
      });
    });
  });

  // QC brief Theme B (internal 2026-11-23 QC brief): a
  // row already proven not to have resolved its own finding must not be
  // auto-re-applied forever by Auto Mode -- but a human explicitly clicking
  // Apply must still be able to.
  describe('appliedButUnresolved exclusion', () => {
    it('(e) excludes appliedButUnresolved rows from the query when source is auto_loop', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([] as any);

      await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'auto_loop');

      // No orderBy on the query itself any more -- applyApprovedSuggestions
      // now sorts the fetched rows in JS by a deterministic, content-
      // derived key (approvedSortKey), not createdAt (see that function's
      // own doc comment for the real nondeterminism bug this replaced).
      expect(prisma.aiAnalysis.findMany).toHaveBeenCalledWith({
        where: { jobId: 'job-1', status: 'approved', applyMode: 'apply-to-pdf', appliedButUnresolved: { not: true } },
      });
    });

    it('(e) still applies an appliedButUnresolved row when source is apply_all (manual Apply)', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple', appliedButUnresolved: true },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      // No appliedButUnresolved filter for the manual path.
      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

      expect(prisma.aiAnalysis.findMany).toHaveBeenCalledWith({
        where: { jobId: 'job-1', status: 'approved', applyMode: 'apply-to-pdf' },
      });
      expect(result.applied).toBe(1);
      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-1' } },
        data: { status: 'applied', appliedAt: expect.any(Date), updatedAt: expect.any(Date) },
      });
    });
  });

  // Real incident, 2026-11-28: T2 (377 pages) averaged ~40s/call on
  // duplicate-figure-tiles-fix (4 calls) and ~38s/call on
  // header-footer-varying-artifact-fix (2 calls), each re-running a full
  // struct-tree walk fresh every call despite the result being the same
  // document-wide computation every time. Fixed the same way as
  // drop-empty-figure-fix/table-artifact-fix above: batch once upfront.
  describe('path-only-figure-artifact-fix', () => {
    it('matches the first sweep to the suggestion by elementId, and records counts by kind and each retagged Figure', async () => {
      // As in production: the suggestion's issue id is the validator's, its element id the Figure's.
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        ...jobRow,
        output: { ...jobRow.output, auditReport: { issues: [
          { id: 'pdf-figure-structtree-1', code: 'MATTERHORN-13-004', element: 'figure_p3_mc4', pageNumber: 3 },
        ] } },
      } as any);
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'pdf-figure-structtree-1', suggestionType: 'path-only-figure-artifact-fix', value: null },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfStructureWriterService.artifactDecorativePathOnlyFigures).mockReturnValueOnce([
        { issueId: 'path-only-figure-artifact-9', elementId: 'figure_p3_mc4', success: true, before: 'b', after: 'retagged', pathOnlyArtifacts: { icon: 1 } },
        { issueId: 'path-only-figure-artifact-12', elementId: 'figure_p5_mc0', success: true, before: 'b', after: 'retagged', pathOnlyArtifacts: { rule: 1 } },
      ] as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      // once before the applies (matched to suggestions), once after them
      expect(pdfStructureWriterService.artifactDecorativePathOnlyFigures).toHaveBeenCalledTimes(2);
      // the suggestion matched its Figure through the resolved element id (not its issue id)
      expect(result.failed).toBe(0);
      // the approved suggestion + the sweep's other retag (its own Figure isn't counted twice)
      expect(result.applied).toBe(2);
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'apply_fixes',
          pathOnlyArtifactsByKind: {
            byKind: { icon: 1, rule: 1 },
            figures: [
              { page: 3, kind: 'icon', elementId: 'figure_p3_mc4' },
              { page: 5, kind: 'rule', elementId: 'figure_p5_mc0' },
            ],
            total: 2,
            truncated: false,
          },
        })
      );
    });

    it('saves a round where only the sweep changed the document, listing what it retagged', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'figure_p9_mc1', suggestionType: 'path-only-figure-artifact-fix', value: null },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      // the sweep retags a different Figure; the approved suggestion's own Figure isn't retagged, so it fails
      vi.mocked(pdfStructureWriterService.artifactDecorativePathOnlyFigures).mockReturnValueOnce([
        { issueId: 'path-only-figure-artifact-20', elementId: 'figure_p2_mc0', success: true, before: 'b', after: 'retagged', pathOnlyArtifacts: { banner: 1 } },
      ] as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      // the returned count includes the sweep's retag, so the caller re-audits the saved file
      expect(result.applied).toBe(1);
      expect(result.modifiedBuffer).toBeDefined();
      expect(pdfModifierService.savePDF).toHaveBeenCalledTimes(1);
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(expect.objectContaining({ appliedCount: 0 }));
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'apply_fixes',
          pathOnlyArtifactsByKind: expect.objectContaining({ figures: [{ page: 2, kind: 'banner', elementId: 'figure_p2_mc0' }], total: 1 }),
        })
      );
    });

    it('caps the listed Figures, keeping the total', async () => {
      const { pathOnlyArtifactsJson, PATH_ONLY_FIGURES_CAP } = await import('../../../../src/services/pdf/ai-analysis.service');
      const figures = Array.from({ length: PATH_ONLY_FIGURES_CAP + 5 }, (_, i) => ({ page: 1, kind: 'rule', elementId: `figure_p1_mc${i}` }));
      const json = pathOnlyArtifactsJson({ rule: figures.length }, figures);
      expect(json).toMatchObject({ total: PATH_ONLY_FIGURES_CAP + 5, truncated: true });
      expect(json?.figures).toHaveLength(PATH_ONLY_FIGURES_CAP);
      expect(pathOnlyArtifactsJson({}, [])).toBeUndefined();
    });

    it('sweeps a Figure a fix created in the round after that fix and before the save', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'dup-1', suggestionType: 'duplicate-figure-tiles-fix', value: null },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      mockFindDuplicateFigureTiles.mockResolvedValue([{ primaryRef: { objectNumber: 1 } }]);
      vi.mocked(pdfStructureWriterService.fixDuplicateFigureTiles).mockResolvedValue({ issueId: '', success: true, before: '', after: 'merged' } as any);
      // nothing decorative before the fix; the Figure the fix left is decorative after it
      vi.mocked(pdfStructureWriterService.artifactDecorativePathOnlyFigures)
        .mockReturnValueOnce([])
        .mockReturnValueOnce([
          { issueId: 'path-only-figure-artifact-30', elementId: 'figure_p7_mc2', success: true, before: 'b', after: 'retagged', pathOnlyArtifacts: { 'frame-image': 1 } } as any,
        ]);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(result.applied).toBe(2); // the fix + the sweep's retag
      const sweep = vi.mocked(pdfStructureWriterService.artifactDecorativePathOnlyFigures).mock.invocationCallOrder;
      const fix = vi.mocked(pdfStructureWriterService.fixDuplicateFigureTiles).mock.invocationCallOrder[0];
      const save = vi.mocked(pdfModifierService.savePDF).mock.invocationCallOrder[0];
      expect(sweep).toHaveLength(2);
      expect(sweep[1]).toBeGreaterThan(fix);
      expect(sweep[1]).toBeLessThan(save);
      expect(remediationCycleHistoryService.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          pathOnlyArtifactsByKind: expect.objectContaining({ figures: [{ page: 7, kind: 'frame-image', elementId: 'figure_p7_mc2' }], total: 1 }),
        })
      );
    });

    it('fails the suggestion when the sweep no longer retags its Figure', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'figure_p3_mc4', suggestionType: 'path-only-figure-artifact-fix', value: null },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(result.applied).toBe(0);
      expect(result.failed).toBe(1);
    });
  });

  describe('duplicate-figure-tiles-fix / header-footer-varying-artifact-fix batching', () => {
    it('calls findDuplicateFigureTiles exactly once for multiple duplicate-figure-tiles-fix issues in the same round', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'dup-1', suggestionType: 'duplicate-figure-tiles-fix', value: null },
        { issueId: 'dup-2', suggestionType: 'duplicate-figure-tiles-fix', value: null },
        { issueId: 'dup-3', suggestionType: 'duplicate-figure-tiles-fix', value: null },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      mockFindDuplicateFigureTiles.mockResolvedValue([{ primaryRef: { objectNumber: 1 } }]);
      const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
      vi.mocked(pdfStructureWriterService.fixDuplicateFigureTiles).mockResolvedValue({ issueId: '', success: true, before: '', after: 'merged' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(mockFindDuplicateFigureTiles).toHaveBeenCalledTimes(1);
      expect(pdfStructureWriterService.fixDuplicateFigureTiles).toHaveBeenCalledTimes(3);
      // Every call receives the SAME precomputed batch as its 3rd argument.
      const groupsArgs = vi.mocked(pdfStructureWriterService.fixDuplicateFigureTiles).mock.calls.map(c => c[2]);
      expect(groupsArgs[0]).toBe(groupsArgs[1]);
      expect(groupsArgs[1]).toBe(groupsArgs[2]);
      expect(result.applied).toBe(3);
    });

    // Review request, 2026-11-29: confirms what happens to a target that
    // fails re-validation -- skipped cleanly (left 'approved' for the next
    // round's fresh re-detection), counted separately from a real failure
    // (never calls prisma.aiAnalysis.update / recordApplyFailure, never
    // extends the circuit breaker's consecutive-failure streak), and
    // surfaced via a per-round, per-type staleSkipped count a CloudWatch
    // search can find.
    it('exempts a stale batch target from recordApplyFailure and the circuit breaker, counting it separately as staleSkipped', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'dup-1', suggestionType: 'duplicate-figure-tiles-fix', value: null },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      mockFindDuplicateFigureTiles.mockResolvedValue([{ primaryRef: { objectNumber: 1 } }]);
      const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
      vi.mocked(pdfStructureWriterService.fixDuplicateFigureTiles).mockResolvedValue({
        issueId: 'dup-1', success: false, before: 'unknown', after: 'unknown',
        error: 'Stale batch result: a duplicate Figure is no longer a child of the recorded parent -- left for next round',
      } as any);

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(result.failed).toBe(1);
      expect(prisma.aiAnalysis.update).not.toHaveBeenCalled();
      // Pre-seeded with every batch-eligible suggestionType (including the
      // ones that saw zero stale-skips this round), not just the one that
      // actually went stale -- see staleSkippedByType's own doc comment.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('staleSkipped={"duplicate-figure-tiles-fix":1,"header-footer-varying-artifact-fix":0,"header-footer-fixed-artifact-fix":0,"bookmark-title-regenerate":0,"reading-order-float-fix":0}')
      );
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('circuit breaker tripped'));
    });

    it('never calls findDuplicateFigureTiles when no duplicate-figure-tiles-fix issues are approved this round', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'alt-text', value: 'A red apple' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue({} as any);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(mockFindDuplicateFigureTiles).not.toHaveBeenCalled();
    });

    it('calls findVaryingHeaderFooterCandidates exactly once for multiple header-footer-varying-artifact-fix issues in the same round', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'hf-1', suggestionType: 'header-footer-varying-artifact-fix', value: null },
        { issueId: 'hf-2', suggestionType: 'header-footer-varying-artifact-fix', value: null },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      mockFindVaryingHeaderFooterCandidates.mockResolvedValue([]);
      const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
      vi.mocked(pdfStructureWriterService.fixHeaderFooterVaryingTaggedAsContent).mockResolvedValue({ issueId: '', success: true, before: '', after: 'retagged' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(mockFindVaryingHeaderFooterCandidates).toHaveBeenCalledTimes(1);
      expect(pdfStructureWriterService.fixHeaderFooterVaryingTaggedAsContent).toHaveBeenCalledTimes(2);
      expect(result.applied).toBe(2);
    });
  });

  // Real incident, 2026-11-28: T2 averaged ~8.5s/call on
  // bookmark-title-regenerate (19 calls, ~162s total) despite the writer
  // already fixing every qualifying bookmark on its first call -- calls
  // 2-19 redid the full pdf-lib+pdfjs re-parse and struct-tree/outline
  // walks for zero new work.
  describe('bookmark-title-regenerate batching', () => {
    it('calls regenerateGenericBookmarkTitles exactly once for multiple bookmark-title-regenerate issues, reusing the result for all', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'bm-1', suggestionType: 'bookmark-title-regenerate', value: null },
        { issueId: 'bm-2', suggestionType: 'bookmark-title-regenerate', value: null },
        { issueId: 'bm-3', suggestionType: 'bookmark-title-regenerate', value: null },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({} as any);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined as any);
      const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
      vi.mocked(pdfStructureWriterService.regenerateGenericBookmarkTitles).mockResolvedValue({ updated: 3 });
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(pdfStructureWriterService.regenerateGenericBookmarkTitles).toHaveBeenCalledTimes(1);
      expect(pdfParserService.parseBuffer).toHaveBeenCalledTimes(1);
      expect(result.applied).toBe(3);
    });

    it('skips the batch entirely (never calls regenerateGenericBookmarkTitles) when bookmark-generate is also approved this round', async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'bm-1', suggestionType: 'bookmark-title-regenerate', value: null },
        { issueId: 'bg-1', suggestionType: 'bookmark-generate', value: null },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
      vi.mocked(pdfStructureWriterService.generateBookmarksFromHeadings).mockResolvedValue({ generated: 2 } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(pdfStructureWriterService.regenerateGenericBookmarkTitles).not.toHaveBeenCalled();
      expect(pdfParserService.parseBuffer).toHaveBeenCalledTimes(1); // only bookmark-generate's own parse
      // The skipped bookmark-title-regenerate issue fails cleanly, not silently.
      expect(result.failed).toBe(1);
      expect(result.errors[0].reason).toContain('bookmark-generate is also approved');
    });

    // QC Theme C3 (Codex review on #970): on a publisher's own outline,
    // bookmark-generate is declined -- and the in-place title repair still
    // runs instead of being skipped for a rebuild that never happens.
    it("declines bookmark-generate on a publisher's outline as not-applicable, and still repairs its generic titles", async () => {
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'bm-1', suggestionType: 'bookmark-title-regenerate', value: null },
        { issueId: 'bg-1', suggestionType: 'bookmark-generate', value: null },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({} as any);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined as any);
      const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
      vi.mocked(pdfStructureWriterService.isPublisherOutline).mockReturnValue(true);
      vi.mocked(pdfStructureWriterService.regenerateGenericBookmarkTitles).mockResolvedValue({ updated: 1 });
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(pdfStructureWriterService.generateBookmarksFromHeadings).not.toHaveBeenCalled();
      expect(pdfStructureWriterService.regenerateGenericBookmarkTitles).toHaveBeenCalledTimes(1);
      expect(result.applied).toBe(1);
      expect(result.failed).toBe(0);
      const declined = vi.mocked(prisma.aiAnalysis.update).mock.calls
        .filter(call => call[0].where.jobId_issueId.issueId === 'bg-1');
      expect(declined.at(-1)?.[0].data).toMatchObject({ status: 'not-applicable' });
      vi.mocked(pdfStructureWriterService.isPublisherOutline).mockReset();
    });
  });

  // #999 follow-up: issueId is a per-audit sequential counter reassigned
  // fresh on every re-audit, so a suggestion row's stored issueId can
  // coincidentally still be a valid key in a LATER audit pass -- now
  // pointing at a totally different, unrelated issue that also happens to
  // get that id this time. resolveIssue only trusts an issueById hit once
  // its own (current) fingerprint is confirmed to match the row's stored
  // issueFingerprint; a mismatch falls through to issueByFingerprint, and
  // only a bare {id} placeholder if that also misses -- it must never
  // silently return the coincidentally-id-matched wrong issue. Exercised
  // via link-text/setLinkAltText, which (unlike setAltText) receives the
  // fully resolved issue object directly, making the wrong-vs-right issue
  // distinguishable in the assertion. 'TEST-GENERIC-CODE' is a fictional
  // code outside every special-cased Set in buildIssueFingerprint, so these
  // tests exercise the plain `${code}:${element}` fallback every ordinary
  // suggestionType uses -- proving the guard is generic, not link-text-specific.
  describe('resolveIssue: issueId/fingerprint cross-audit collision guard', () => {
    const jobWithCurrentIssues = (issues: Array<{ id: string; code: string; element: string; pageNumber: number }>) => ({
      id: 'job-1',
      output: { fileName: 'doc.pdf', auditReport: { issues } },
    });

    it('uses the issueById hit directly when its fingerprint matches the stored one (no mismatch, no fallback)', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue(
        jobWithCurrentIssues([{ id: 'issue-1', code: 'TEST-GENERIC-CODE', element: 'el-A', pageNumber: 2 }]) as any,
      );
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-1', suggestionType: 'link-text', value: 'Download the report', issueFingerprint: 'TEST-GENERIC-CODE:el-A' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.setLinkAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(result.applied).toBe(1);
      expect(pdfModifierService.setLinkAltText).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ id: 'issue-1', element: 'el-A' }),
        'Download the report',
      );
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('fingerprint mismatch'));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('idFingerprintMismatches'));
    });

    it('falls through to the fingerprint-matched issue -- not the coincidental id match -- when a later audit pass reassigns the stored issueId to a different issue', async () => {
      // Current (re-audited) pass: id 'issue-5' now belongs to an unrelated
      // issue B (element el-B); the real issue A this suggestion was drafted
      // against still exists, just reassigned to id 'issue-9' this pass.
      vi.mocked(prisma.job.findUnique).mockResolvedValue(
        jobWithCurrentIssues([
          { id: 'issue-5', code: 'TEST-GENERIC-CODE', element: 'el-B', pageNumber: 99 },
          { id: 'issue-9', code: 'TEST-GENERIC-CODE', element: 'el-A', pageNumber: 2 },
        ]) as any,
      );
      // This row's issueId ('issue-5') and issueFingerprint were captured
      // when issue A itself held id 'issue-5', in an earlier audit pass.
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-5', suggestionType: 'link-text', value: 'Download the report', issueFingerprint: 'TEST-GENERIC-CODE:el-A' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.setLinkAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(result.applied).toBe(1);
      // Resolved to issue A (now id 'issue-9', element 'el-A') via the
      // fingerprint fallback -- never issue B (id 'issue-5', element 'el-B'),
      // which is what the old `issueById.get(id) ?? ...` logic would have
      // silently returned.
      expect(pdfModifierService.setLinkAltText).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ id: 'issue-9', element: 'el-A' }),
        'Download the report',
      );
      expect(pdfModifierService.setLinkAltText).not.toHaveBeenCalledWith(
        {},
        expect.objectContaining({ element: 'el-B' }),
        expect.anything(),
      );
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('issueId issue-5'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('fingerprint mismatch'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('idFingerprintMismatches=1'));
    });

    it('rejects the row terminally -- never calling the modifier with the coincidentally id-matched issue -- when no fingerprint-matched fallback exists either', async () => {
      // Current pass: only the unrelated issue B exists under id 'issue-5'.
      // Issue A (the real target) is genuinely gone from this pass -- there
      // is nothing left to fall through to by fingerprint.
      vi.mocked(prisma.job.findUnique).mockResolvedValue(
        jobWithCurrentIssues([{ id: 'issue-5', code: 'TEST-GENERIC-CODE', element: 'el-B', pageNumber: 99 }]) as any,
      );
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-5', suggestionType: 'link-text', value: 'Download the report', issueFingerprint: 'TEST-GENERIC-CODE:el-A' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      // Neither applied nor failed -- a terminal no-op, same shape as
      // ALREADY_TAGGED_REASON/declinedExistingContent, not a retryable
      // failure (retrying against the same stale issueId every round would
      // just hit this identical rejection forever).
      expect(result.applied).toBe(0);
      expect(result.failed).toBe(0);
      // The write path is never reached at all -- proves the wrong element
      // (issue B's) never gets a chance to be misapplied.
      expect(pdfModifierService.setLinkAltText).not.toHaveBeenCalled();
      expect(pdfModifierService.savePDF).not.toHaveBeenCalled();
      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-5' } },
        data: {
          status: 'not-applicable',
          lastErrorReason: expect.stringContaining('issue-id-reassigned-no-fingerprint-match'),
          updatedAt: expect.any(Date),
        },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('issueId issue-5'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no fingerprint-based fallback match'));
      // Round-summary canary, keyed by suggestionType.
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('idFingerprintRejected={"link-text":1}'));
    });

    it('trusts an issueById hit with no stored fingerprint as-is (old behaviour preserved for rows predating fingerprint capture)', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue(
        jobWithCurrentIssues([{ id: 'issue-1', code: 'TEST-GENERIC-CODE', element: 'el-A', pageNumber: 2 }]) as any,
      );
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        // No issueFingerprint at all -- nothing to cross-check against, so
        // the id hit must be trusted exactly as it always was.
        { issueId: 'issue-1', suggestionType: 'link-text', value: 'Download the report', issueFingerprint: null },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      vi.mocked(pdfModifierService.setLinkAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 5, 'user-1', 'apply_all');

      expect(result.applied).toBe(1);
      expect(pdfModifierService.setLinkAltText).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ id: 'issue-1', element: 'el-A' }),
        'Download the report',
      );
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('fingerprint mismatch'));
    });

    // The Figure pre-pass (ensureFigureForImages, run before the main
    // per-suggestion loop) used to resolve each alt-text suggestion's image
    // id via a separate, unguarded elementById.get(issueId) lookup -- its
    // own independent bypass of this same guard (real review finding on PR
    // #1008). Proves it now goes through the identical resolveIssue guard:
    // a fingerprint-resolved target gets its Figure built correctly, and a
    // rejected (coincidental id reuse, no fallback) suggestion never gets a
    // Figure built for the WRONG image at all.
    it('routes the Figure pre-pass through the same guard: builds a Figure for the fingerprint-resolved image, never for a coincidentally id-matched or rejected one', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: 'job-1',
        output: {
          fileName: 'doc.pdf',
          auditReport: {
            issues: [
              // Unrelated issue now coincidentally holding id 'issue-5' --
              // NOT the real target of that suggestion below.
              { id: 'issue-5', code: 'ALT-TEXT-QUALITY', element: 'img-B', pageNumber: 50 },
              // The real target of the 'issue-5' suggestion, reassigned to
              // id 'issue-9' this audit pass.
              { id: 'issue-9', code: 'ALT-TEXT-QUALITY', element: 'img-A', pageNumber: 2 },
              // Unrelated issue coincidentally holding id 'issue-20' -- NOT
              // the real target of that suggestion below, which has no
              // fingerprint-matched fallback anywhere in this pass either.
              { id: 'issue-20', code: 'ALT-TEXT-QUALITY', element: 'img-D', pageNumber: 77 },
            ],
          },
        },
      } as any);
      vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
        { issueId: 'issue-5', suggestionType: 'alt-text', value: 'A red apple', issueFingerprint: 'ALT-TEXT-QUALITY:img-A' },
        { issueId: 'issue-20', suggestionType: 'alt-text', value: 'A green tree', issueFingerprint: 'ALT-TEXT-QUALITY:img-GONE' },
      ] as any);
      vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
      vi.mocked(pdfModifierService.loadPDF).mockResolvedValue({} as any);
      // Force every image into ensureFigureForImages' "missing" branch.
      vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue(null);
      vi.mocked(pdfModifierService.setAltText).mockResolvedValue({ success: true, description: 'set' } as any);
      vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

      const { pdfParserService } = await import('../../../../src/services/pdf/pdf-parser.service');
      const { imageExtractorService } = await import('../../../../src/services/pdf/image-extractor.service');
      const { pdfStructureWriterService } = await import('../../../../src/services/pdf/pdf-structure-writer.service');
      vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ fake: 'parsed' } as any);
      vi.mocked(pdfParserService.close).mockResolvedValue(undefined as any);
      // Images exist in the re-extraction for ALL THREE candidate elements
      // -- if the pre-pass's guard were bypassed, 'img-B' and/or 'img-D'
      // would be available to wrongly match.
      vi.mocked(imageExtractorService.extractImages).mockResolvedValue({
        pages: [{
          pageNumber: 1,
          totalImages: 3,
          images: [
            { id: 'img-A', pageNumber: 2, index: 0, position: { x: 0, y: 0, width: 1, height: 1 } },
            { id: 'img-B', pageNumber: 50, index: 0, position: { x: 0, y: 0, width: 1, height: 1 } },
            { id: 'img-D', pageNumber: 77, index: 0, position: { x: 0, y: 0, width: 1, height: 1 } },
          ] as any,
        }],
      } as any);
      vi.mocked(pdfStructureWriterService.buildFigureFromImage).mockResolvedValue([
        { issueId: 'img-A', success: true, before: 'Untagged', after: 'Built Figure' },
      ]);

      const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

      // Only img-A (the fingerprint-resolved real target) was ever asked
      // for -- never img-B (the coincidental id match) or img-D (the
      // rejected row's coincidental id match).
      expect(pdfStructureWriterService.buildFigureFromImage).toHaveBeenCalledWith(
        {}, { fake: 'parsed' },
        [{ imageId: 'img-A', pageNumber: 2, position: { x: 0, y: 0, width: 1, height: 1 } }],
      );

      // The trusted suggestion applies against the correct element.
      expect(pdfModifierService.setAltText).toHaveBeenCalledTimes(1);
      expect(pdfModifierService.setAltText).toHaveBeenCalledWith({}, 'img-A', 'A red apple', expect.anything());

      // The rejected suggestion is a terminal no-op, never dispatched.
      expect(result.applied).toBe(1);
      expect(result.failed).toBe(0);
      expect(prisma.aiAnalysis.update).toHaveBeenCalledWith({
        where: { jobId_issueId: { jobId: 'job-1', issueId: 'issue-20' } },
        data: {
          status: 'not-applicable',
          lastErrorReason: expect.stringContaining('issue-id-reassigned-no-fingerprint-match'),
          updatedAt: expect.any(Date),
        },
      });
    });
  });
});
