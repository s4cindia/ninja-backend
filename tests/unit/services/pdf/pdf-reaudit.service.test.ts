/**
 * PDF Re-Audit Service Tests
 *
 * Unit tests for PDF re-audit and comparison functionality.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { pdfReauditService } from '../../../../src/services/pdf/pdf-reaudit.service';
import { pdfAuditService } from '../../../../src/services/pdf/pdf-audit.service';
import { fileStorageService } from '../../../../src/services/storage/file-storage.service';
import prisma from '../../../../src/lib/prisma';
import { AuditIssue, AuditReport } from '../../../../src/services/audit/base-audit.service';

// Mock dependencies
vi.mock('../../../../src/services/pdf/pdf-audit.service');
vi.mock('../../../../src/services/storage/file-storage.service');
vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    aiAnalysis: {
      updateMany: vi.fn(),
    },
  },
}));

// Mock logger to suppress expected error logs during tests
vi.mock('../../../../src/lib/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

describe('PdfReauditService', () => {
  // Test data setup
  const mockJobId = 'test-job-123';
  const mockFileName = 'test-document.pdf';
  const mockBuffer = Buffer.from('mock-pdf-content');

  const mockOriginalIssues: AuditIssue[] = [
    {
      id: 'issue-1',
      source: 'structure-validator',
      severity: 'critical',
      code: 'PDF-UNTAGGED',
      message: 'PDF is not tagged',
      wcagCriteria: ['1.3.1'],
      category: 'structure',
    },
    {
      id: 'issue-2',
      source: 'alt-text-validator',
      severity: 'critical',
      code: 'PDF-IMAGE-NO-ALT',
      message: 'Image missing alt text',
      wcagCriteria: ['1.1.1'],
      location: 'Page 1, Image img-1',
      pageNumber: 1,
      category: 'alt-text',
    },
    {
      id: 'issue-3',
      source: 'structure-validator',
      severity: 'serious',
      code: 'PDF-NO-TITLE',
      message: 'PDF has no title',
      wcagCriteria: ['2.4.2'],
      category: 'structure',
    },
    {
      id: 'issue-4',
      source: 'contrast-validator',
      severity: 'moderate',
      code: 'PDF-LOW-CONTRAST',
      message: 'Low contrast detected',
      wcagCriteria: ['1.4.3'],
      location: 'Page 2',
      pageNumber: 2,
      category: 'contrast',
    },
    {
      id: 'issue-5',
      source: 'table-validator',
      severity: 'minor',
      code: 'PDF-TABLE-INACCESSIBLE',
      message: 'Table not accessible',
      wcagCriteria: ['1.3.1'],
      location: 'Page 3, Table table-1',
      pageNumber: 3,
      category: 'table',
    },
  ];

  const mockOriginalAuditReport: AuditReport = {
    jobId: mockJobId,
    fileName: mockFileName,
    score: 45,
    scoreBreakdown: {
      score: 45,
      formula: '100 - (critical × 15) - (serious × 8) - (moderate × 4) - (minor × 1)',
      weights: { critical: 15, serious: 8, moderate: 4, minor: 1 },
      deductions: {
        critical: { count: 2, points: 30 },
        serious: { count: 1, points: 8 },
        moderate: { count: 1, points: 4 },
        minor: { count: 1, points: 1 },
      },
      totalDeduction: 43,
      maxScore: 100,
    },
    issues: mockOriginalIssues,
    summary: { critical: 2, serious: 1, moderate: 1, minor: 1, total: 5 },
    wcagMappings: [],
    metadata: {},
    auditedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('reauditAndCompare', () => {
    it('should run re-audit and compare results successfully', async () => {
      // Setup: Original audit had 5 issues, new audit has 2 issues (3 resolved)
      const mockNewIssues: AuditIssue[] = [
        {
          id: 'new-issue-1',
          source: 'alt-text-validator',
          severity: 'critical',
          code: 'PDF-IMAGE-NO-ALT',
          message: 'Image missing alt text',
          wcagCriteria: ['1.1.1'],
          location: 'Page 1, Image img-1',
          pageNumber: 1,
          category: 'alt-text',
        },
        {
          id: 'new-issue-2',
          source: 'table-validator',
          severity: 'minor',
          code: 'PDF-TABLE-INACCESSIBLE',
          message: 'Table not accessible',
          wcagCriteria: ['1.3.1'],
          location: 'Page 3, Table table-1',
          pageNumber: 3,
          category: 'table',
        },
      ];

      const mockReauditReport: AuditReport = {
        ...mockOriginalAuditReport,
        jobId: `${mockJobId}-reaudit`,
        issues: mockNewIssues,
        summary: { critical: 1, serious: 0, moderate: 0, minor: 1, total: 2 },
      };

      // Mock job lookup
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);

      // Mock re-audit
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue(mockReauditReport);

      // Mock file storage
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      // Execute
      const result = await pdfReauditService.reauditAndCompare(
        mockJobId,
        mockBuffer,
        mockFileName
      );

      // Verify
      expect(result.success).toBe(true);
      expect(result.jobId).toBe(mockJobId);
      expect(result.comparison.resolved.length).toBe(3); // 3 issues fixed
      expect(result.comparison.remaining.length).toBe(2); // 2 issues still present
      expect(result.comparison.regressions.length).toBe(0); // No new issues
      expect(result.metrics.resolutionRate).toBe(60); // 3/5 = 60%
    });

    it('should identify resolved issues correctly', async () => {
      // Setup: Original has 5 issues, new has 2 issues
      const mockNewIssues: AuditIssue[] = [
        // Only remaining: issue-2 and issue-5
        mockOriginalIssues[1], // issue-2 (alt-text)
        mockOriginalIssues[4], // issue-5 (table)
      ];

      const mockReauditReport: AuditReport = {
        ...mockOriginalAuditReport,
        jobId: `${mockJobId}-reaudit`,
        issues: mockNewIssues,
      };

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);

      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue(mockReauditReport);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      // Execute
      const result = await pdfReauditService.reauditAndCompare(
        mockJobId,
        mockBuffer,
        mockFileName
      );

      // Verify resolved issues
      expect(result.comparison.resolved.length).toBe(3);
      expect(result.comparison.resolved.map(i => i.code)).toEqual([
        'PDF-UNTAGGED',
        'PDF-NO-TITLE',
        'PDF-LOW-CONTRAST',
      ]);
    });

    it('should identify regressions (new issues introduced)', async () => {
      // Setup: Original has 3 issues, new has 5 issues (2 new regressions)
      const mockNewIssues: AuditIssue[] = [
        // 3 original issues remain
        mockOriginalIssues[0],
        mockOriginalIssues[1],
        mockOriginalIssues[2],
        // 2 new issues (regressions)
        {
          id: 'regression-1',
          source: 'structure-validator',
          severity: 'critical',
          code: 'PDF-HEADING-SKIPPED',
          message: 'Heading hierarchy broken',
          wcagCriteria: ['1.3.1'],
          category: 'structure',
        },
        {
          id: 'regression-2',
          source: 'contrast-validator',
          severity: 'serious',
          code: 'PDF-LOW-CONTRAST',
          message: 'New contrast issue',
          wcagCriteria: ['1.4.3'],
          location: 'Page 5',
          pageNumber: 5,
          category: 'contrast',
        },
      ];

      const mockReauditReport: AuditReport = {
        ...mockOriginalAuditReport,
        jobId: `${mockJobId}-reaudit`,
        issues: mockNewIssues,
      };

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);

      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue(mockReauditReport);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      // Execute
      const result = await pdfReauditService.reauditAndCompare(
        mockJobId,
        mockBuffer,
        mockFileName
      );

      // Verify
      expect(result.comparison.resolved.length).toBe(2); // 2 fixed
      expect(result.comparison.remaining.length).toBe(3); // 3 still present
      expect(result.comparison.regressions.length).toBe(2); // 2 new issues
      expect(result.comparison.regressions.map(i => i.code)).toEqual([
        'PDF-HEADING-SKIPPED',
        'PDF-LOW-CONTRAST',
      ]);
    });

    it('should calculate success metrics correctly', async () => {
      // Setup: 10 original, 3 remaining = 70% resolution rate
      const originalIssues: AuditIssue[] = Array.from({ length: 10 }, (_, i) => ({
        id: `issue-${i + 1}`,
        source: 'test-validator',
        severity: i < 2 ? 'critical' : i < 5 ? 'serious' : 'moderate',
        code: `TEST-${i + 1}`,
        message: `Test issue ${i + 1}`,
        wcagCriteria: ['1.1.1'],
        category: 'test',
      })) as AuditIssue[];

      const newIssues: AuditIssue[] = [
        originalIssues[0], // 1 critical remains
        originalIssues[2], // 1 serious remains
        originalIssues[5], // 1 moderate remains
      ];

      const auditReport: AuditReport = {
        ...mockOriginalAuditReport,
        issues: originalIssues,
      };

      const reauditReport: AuditReport = {
        ...mockOriginalAuditReport,
        jobId: `${mockJobId}-reaudit`,
        issues: newIssues,
      };

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport },
      } as any);

      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue(reauditReport);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      // Execute
      const result = await pdfReauditService.reauditAndCompare(
        mockJobId,
        mockBuffer,
        mockFileName
      );

      // Verify metrics
      expect(result.metrics.totalOriginal).toBe(10);
      expect(result.metrics.totalNew).toBe(3);
      expect(result.metrics.resolvedCount).toBe(7);
      expect(result.metrics.remainingCount).toBe(3);
      expect(result.metrics.resolutionRate).toBe(70);
      expect(result.metrics.criticalResolved).toBe(1); // 2 critical - 1 remaining = 1 resolved
      expect(result.metrics.criticalRemaining).toBe(1);

      // The fresh report must be returned so callers can persist it as the
      // job's new auditReport — otherwise score/Matterhorn/issues would
      // stay stuck at the pre-remediation values forever.
      expect(result.reauditReport).toBe(reauditReport);
      expect(result.reauditReport?.issues).toBe(newIssues);
    });

    it('should handle job not found error', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue(null);

      const result = await pdfReauditService.reauditAndCompare(
        mockJobId,
        mockBuffer,
        mockFileName
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
      expect(result.comparison.resolved.length).toBe(0);
      expect(result.comparison.remaining.length).toBe(0);
      expect(result.comparison.regressions.length).toBe(0);
      expect(result.reauditReport).toBeUndefined();
    });

    it('should handle missing audit report error', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: {}, // No auditReport
      } as any);

      const result = await pdfReauditService.reauditAndCompare(
        mockJobId,
        mockBuffer,
        mockFileName
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('No audit report found');
    });

    it('re-audits at the comprehensive scan level (not the basic default)', async () => {
      // Regression coverage: reauditAndCompare must not rely on
      // runAuditFromBuffer's own default ('basic'), which excludes 'contrast'
      // and several other validators — a fix whose validator isn't in 'basic'
      // would always misreport as resolved, since the validator that could
      // catch a lingering problem would never re-run.
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({
        ...mockOriginalAuditReport,
        jobId: `${mockJobId}-reaudit`,
        issues: [],
      });
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(pdfAuditService.runAuditFromBuffer).toHaveBeenCalledWith(
        mockBuffer,
        `${mockJobId}-reaudit`,
        mockFileName,
        'comprehensive',
        undefined,
        expect.any(Function),
        expect.any(Function),
        expect.any(Function),
        expect.any(Function),
        expect.any(Function),
        // altTextDetectOnly: re-audit's own comparison only needs to know
        // an alt-text issue still exists, never a freshly-drafted AI
        // suggestion -- see pdf-audit.service.ts's altTextDetectOnly doc
        // comment for the real incident (T6, 2026-12-06).
        true,
        // contextJobId: the job's own stored state (heading plan, figure
        // context) is read under the real job id, not the report's.
        mockJobId
      );
    });

    it('writes page and validator progress into job.output.postRemediationProgress as the re-audit runs', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(prisma.job.update).mockResolvedValue({} as any);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      // Simulate runAuditFromBuffer actually driving the progress callbacks
      // mid-run, the way the real implementation does.
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockImplementation(
        async (_buffer, _jobId, _fileName, _scanLevel, _customValidators, onProgress, onValidatorComplete) => {
          onProgress?.(207, 414);
          onValidatorComplete?.('Tables', 39, 4, 8, new Date());
          return { ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: [] };
        }
      );

      await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      const progressWrites = vi.mocked(prisma.job.update).mock.calls
        .map(([args]) => (args.data as any).output?.postRemediationProgress)
        .filter(Boolean);

      expect(progressWrites).toContainEqual(
        expect.objectContaining({ currentPage: 207, totalPages: 414 })
      );
      expect(progressWrites).toContainEqual(
        expect.objectContaining({ completedValidators: 4, totalValidators: 8, currentValidator: 'Tables' })
      );
    });

    // Real incident, 2026-11-28: T2's own re-audit stage saw max
    // event-loop lag up to 81.5s with no visibility into which part was
    // responsible -- onValidatorComplete's own startedAt param was already
    // being passed by runAuditFromBuffer, just never read by this service.
    it('accumulates parseMs and per-validator-lane timing and attaches both to the result', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      vi.mocked(pdfAuditService.runAuditFromBuffer).mockImplementation(
        async (_buffer, _jobId, _fileName, _scanLevel, _customValidators, _onProgress, onValidatorComplete, _onAltTextImageProgress, _onContrastPageProgress, onParseComplete) => {
          onParseComplete?.(1234);
          const t0 = new Date(Date.now() - 500);
          onValidatorComplete?.('Structure & Tags', 0, 1, 2, t0);
          const t1 = new Date(Date.now() - 300);
          onValidatorComplete?.('Alt Text', 0, 2, 2, t1);
          return { ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: [] };
        }
      );

      const result = await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(result.parseMs).toBe(1234);
      expect(result.timingByValidatorLaneMs).toHaveProperty('Structure & Tags');
      expect(result.timingByValidatorLaneMs).toHaveProperty('Alt Text');
      expect(result.timingByValidatorLaneMs!['Structure & Tags']).toBeGreaterThanOrEqual(490);
      expect(result.timingByValidatorLaneMs!['Alt Text']).toBeGreaterThanOrEqual(290);
    });

    it('logs immediately when a single validator lane or the parse itself exceeds the slow threshold', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');
      const { logger } = await import('../../../../src/lib/logger');

      vi.mocked(pdfAuditService.runAuditFromBuffer).mockImplementation(
        async (_buffer, _jobId, _fileName, _scanLevel, _customValidators, _onProgress, onValidatorComplete, _onAltTextImageProgress, _onContrastPageProgress, onParseComplete) => {
          onParseComplete?.(6000);
          onValidatorComplete?.('Color Contrast', 0, 1, 1, new Date(Date.now() - 7000));
          return { ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: [] };
        }
      );

      await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('slow parse'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('slow validator lane'));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Color Contrast'));
    });

    it('writes per-image Alt Text progress into job.output.postRemediationProgress (real gap fixed 2026-09-27)', async () => {
      // Real incident: this call site never passed the 8th
      // runAuditFromBuffer argument at all, so once Alt Text started,
      // postRemediationProgress stayed frozen on whatever the last-completed
      // NAMED validator was for the full 3.5+ hour duration of Alt Text on a
      // large image-heavy document -- indistinguishable from a genuine hang.
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(prisma.job.update).mockResolvedValue({} as any);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      vi.mocked(pdfAuditService.runAuditFromBuffer).mockImplementation(
        async (_buffer, _jobId, _fileName, _scanLevel, _customValidators, _onProgress, _onValidatorComplete, onAltTextImageProgress) => {
          await onAltTextImageProgress?.(1200, 3843);
          return { ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: [] };
        }
      );

      await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      const progressWrites = vi.mocked(prisma.job.update).mock.calls
        .map(([args]) => (args.data as any).output?.postRemediationProgress)
        .filter(Boolean);

      expect(progressWrites).toContainEqual(
        expect.objectContaining({ altTextImageProgress: { completed: 1200, total: 3843 } })
      );
    });

    it('writes contrast re-verification progress into job.output.postRemediationProgress (real gap fixed 2026-11-13)', async () => {
      // Real incident: T6.pdf
      // (321 pages, 618 high-contrast issues) -- this call site never passed
      // the 9th runAuditFromBuffer argument at all, so contrast
      // re-verification reported zero progress to withAuditTimeout's
      // resetTimeout, and a legitimately-slow-but-working contrast pass got
      // killed by the 15-minute no-progress watchdog and misreported as
      // "the parser or a validator likely hung." Same class of gap as the
      // Alt Text one above, just for a callback added to runAuditFromBuffer
      // later and never mirrored to this second call site.
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(prisma.job.update).mockResolvedValue({} as any);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      vi.mocked(pdfAuditService.runAuditFromBuffer).mockImplementation(
        async (_buffer, _jobId, _fileName, _scanLevel, _customValidators, _onProgress, _onValidatorComplete, _onAltTextImageProgress, onContrastPageProgress) => {
          await onContrastPageProgress?.(412, 618);
          return { ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: [] };
        }
      );

      await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      const progressWrites = vi.mocked(prisma.job.update).mock.calls
        .map(([args]) => (args.data as any).output?.postRemediationProgress)
        .filter(Boolean);

      expect(progressWrites).toContainEqual(
        expect.objectContaining({ contrastPageProgress: { completed: 412, total: 618 } })
      );
    });

    it('resets contrastPageProgress to null at the start of a new round, same reasoning as altTextImageProgress (PR #625)', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: {
          auditReport: mockOriginalAuditReport,
          // Stale value left over from a completed prior round.
          postRemediationProgress: { contrastPageProgress: { completed: 618, total: 618 } },
        },
      } as any);
      vi.mocked(prisma.job.update).mockResolvedValue({} as any);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({
        ...mockOriginalAuditReport,
        jobId: `${mockJobId}-reaudit`,
        issues: [],
      });

      await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      const firstProgressWrite = vi.mocked(prisma.job.update).mock.calls[0][0].data as any;
      expect(firstProgressWrite.output.postRemediationProgress.contrastPageProgress).toBeNull();
    });

    it('resets altTextImageProgress to null at the start of a new round (CodeRabbit catch, PR #625)', async () => {
      // A second Auto Mode round's re-audit reuses the same job row.
      // updateReauditProgress merges into the EXISTING postRemediationProgress,
      // so without an explicit reset, this round would keep showing the
      // PREVIOUS round's final Alt Text count (often completed === total)
      // until this round's own Alt Text validator gets around to firing its
      // own upfront (0, total) call -- misleadingly reading as "already done"
      // during a potentially long extraction phase.
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: {
          auditReport: mockOriginalAuditReport,
          // Stale value left over from a completed prior round.
          postRemediationProgress: { altTextImageProgress: { completed: 3843, total: 3843 } },
        },
      } as any);
      vi.mocked(prisma.job.update).mockResolvedValue({} as any);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({
        ...mockOriginalAuditReport,
        jobId: `${mockJobId}-reaudit`,
        issues: [],
      });

      await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      const firstProgressWrite = vi.mocked(prisma.job.update).mock.calls[0][0].data as any;
      expect(firstProgressWrite.output.postRemediationProgress.altTextImageProgress).toBeNull();
    });

    it('should handle re-audit failure gracefully', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);

      vi.mocked(pdfAuditService.runAuditFromBuffer).mockRejectedValue(
        new Error('Re-audit failed')
      );

      const result = await pdfReauditService.reauditAndCompare(
        mockJobId,
        mockBuffer,
        mockFileName
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain('Re-audit failed');
    });

    /**
     * Real incident (T3, 2026-11-20): the fresh audit pass
     * failed twice, weeks apart, with pdfjs-dist's own raw "Invalid page
     * request." (PDFDocumentProxy.getPage rejecting an out-of-range page
     * number against its internal #pagesMapper), both times during a
     * re-audit right after a round applied a large batch of fixes.
     * Confirmed not a persistent corruption -- the job's own stored file
     * parses and walks its /Pages tree with zero inconsistency -- so this
     * is treated as a transient, non-deterministic parse hiccup worth one
     * retry rather than failing the whole round outright.
     */
    it('retries once on pdfjs\'s transient "Invalid page request." error and succeeds the second time', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');
      vi.mocked(pdfAuditService.runAuditFromBuffer)
        .mockRejectedValueOnce(new Error('Invalid page request.'))
        .mockResolvedValueOnce({
          ...mockOriginalAuditReport,
          jobId: `${mockJobId}-reaudit`,
          issues: [],
        });

      const result = await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(pdfAuditService.runAuditFromBuffer).toHaveBeenCalledTimes(2);
      expect(result.success).toBe(true);
      expect(result.comparison.resolved.length).toBe(5);
    });

    it('does not retry a second time -- fails for real if the transient error recurs', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockRejectedValue(new Error('Invalid page request.'));

      const result = await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(pdfAuditService.runAuditFromBuffer).toHaveBeenCalledTimes(2);
      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid page request.');
    });

    /**
     * Real incident (X5.pdf and T3, both
     * 2026-11-20): this exact failure recurred identically on the retry
     * both times -- revertUnpersistedApplies discards the failing buffer on
     * every failure, so every past occurrence destroyed its own evidence
     * before anyone could inspect it. Saves a diagnostic copy under a
     * clearly-marked key (never the original/remediated-file slot) so a
     * future occurrence can finally be root-caused.
     */
    it('saves a diagnostic copy of the failing buffer when the transient error recurs after the retry', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockRejectedValue(new Error('Invalid page request.'));
      vi.mocked(fileStorageService.saveFile).mockResolvedValue('job-storage/test-job-123/diagnostic-reaudit-failure-123-test-document.pdf');

      await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(fileStorageService.saveFile).toHaveBeenCalledTimes(1);
      const [jobIdArg, fileNameArg, bufferArg] = vi.mocked(fileStorageService.saveFile).mock.calls[0];
      expect(jobIdArg).toBe(mockJobId);
      expect(fileNameArg).toMatch(/^diagnostic-reaudit-failure-\d+-test-document\.pdf$/);
      expect(bufferArg).toBe(mockBuffer);
    });

    it('does not save a diagnostic copy for a non-transient failure, or when the retry itself succeeds', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');
      vi.mocked(pdfAuditService.runAuditFromBuffer)
        .mockRejectedValueOnce(new Error('Invalid page request.'))
        .mockResolvedValueOnce({ ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: [] });

      await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(fileStorageService.saveFile).not.toHaveBeenCalled();
    });

    it('a diagnostic-save failure is non-fatal and does not mask the real audit error', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockRejectedValue(new Error('Invalid page request.'));
      vi.mocked(fileStorageService.saveFile).mockRejectedValue(new Error('S3 unreachable'));

      const result = await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid page request.');
    });

    it('does not retry a non-transient audit failure', async () => {
      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: mockOriginalAuditReport },
      } as any);
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockRejectedValue(new Error('Some other failure'));

      const result = await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(pdfAuditService.runAuditFromBuffer).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(false);
      expect(result.error).toContain('Some other failure');
    });
  });

  describe('revertUnpersistedApplies', () => {
    // Real incident (2026-11-13): applyApprovedSuggestions commits each
    // suggestion's 'applied' status durably and immediately, well before
    // reauditAndCompare's own file-save step ever runs -- when that re-audit
    // then fails, the database is left claiming those rows are done while
    // the actual file never got the fixes. This reverts exactly the rows
    // this specific apply pass touched back to 'approved' so a resumed
    // round correctly retries them.
    beforeEach(() => {
      vi.mocked(prisma.aiAnalysis.updateMany).mockReset();
    });

    it('reverts applied rows updated at or after applyStartedAt, scoped to this job', async () => {
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 569 } as any);
      const applyStartedAt = new Date('2026-11-13T01:17:36.000Z');

      const reverted = await pdfReauditService.revertUnpersistedApplies(mockJobId, applyStartedAt);

      expect(reverted).toBe(569);
      expect(prisma.aiAnalysis.updateMany).toHaveBeenCalledWith({
        where: { jobId: mockJobId, status: 'applied', updatedAt: { gte: applyStartedAt } },
        data: { status: 'approved', appliedAt: null },
      });
    });

    it('returns 0 without error when nothing matches (the common, successful-round case)', async () => {
      vi.mocked(prisma.aiAnalysis.updateMany).mockResolvedValue({ count: 0 } as any);

      const reverted = await pdfReauditService.revertUnpersistedApplies(mockJobId, new Date());

      expect(reverted).toBe(0);
    });

    it('is best-effort -- a database error is swallowed and reported as 0 reverted, never thrown', async () => {
      vi.mocked(prisma.aiAnalysis.updateMany).mockRejectedValue(new Error('connection reset'));

      const reverted = await pdfReauditService.revertUnpersistedApplies(mockJobId, new Date());

      expect(reverted).toBe(0);
    });
  });

  describe('Issue matching algorithm', () => {
    it('should match issues by code and location (strict match)', async () => {
      const originalIssues: AuditIssue[] = [
        {
          id: 'orig-1',
          source: 'test',
          severity: 'critical',
          code: 'TEST-001',
          message: 'Test issue',
          wcagCriteria: ['1.1.1'],
          location: 'Page 1, Element A',
          pageNumber: 1,
          category: 'test',
        },
      ];

      const newIssues: AuditIssue[] = [
        {
          id: 'new-1',
          source: 'test',
          severity: 'critical',
          code: 'TEST-001',
          message: 'Test issue',
          wcagCriteria: ['1.1.1'],
          location: 'Page 1, Element A',
          pageNumber: 1,
          category: 'test',
        },
      ];

      const auditReport: AuditReport = {
        ...mockOriginalAuditReport,
        issues: originalIssues,
      };

      const reauditReport: AuditReport = {
        ...mockOriginalAuditReport,
        jobId: `${mockJobId}-reaudit`,
        issues: newIssues,
      };

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport },
      } as any);

      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue(reauditReport);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      const result = await pdfReauditService.reauditAndCompare(
        mockJobId,
        mockBuffer,
        mockFileName
      );

      // Should match by strict location
      expect(result.comparison.remaining.length).toBe(1);
      expect(result.comparison.resolved.length).toBe(0);
    });

    it('should handle issues with changed locations (fuzzy match)', async () => {
      // Scenario: Page reflow changed location but issue still exists
      const originalIssues: AuditIssue[] = [
        {
          id: 'orig-1',
          source: 'test',
          severity: 'critical',
          code: 'TEST-001',
          message: 'Test issue',
          wcagCriteria: ['1.1.1'],
          location: 'Page 1, Element A',
          pageNumber: 1,
          category: 'test',
        },
      ];

      const newIssues: AuditIssue[] = [
        {
          id: 'new-1',
          source: 'test',
          severity: 'critical',
          code: 'TEST-001',
          message: 'Test issue',
          wcagCriteria: ['1.1.1'],
          location: 'Page 2, Element A', // Location changed
          pageNumber: 2,
          category: 'test',
        },
      ];

      const auditReport: AuditReport = {
        ...mockOriginalAuditReport,
        issues: originalIssues,
      };

      const reauditReport: AuditReport = {
        ...mockOriginalAuditReport,
        jobId: `${mockJobId}-reaudit`,
        issues: newIssues,
      };

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport },
      } as any);

      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue(reauditReport);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      const result = await pdfReauditService.reauditAndCompare(
        mockJobId,
        mockBuffer,
        mockFileName
      );

      // Should match by code (fuzzy match) since location changed
      expect(result.comparison.remaining.length).toBe(1);
      expect(result.comparison.resolved.length).toBe(0);
    });

    it('does not cross-match two distinct same-code/same-severity issues that have different bounding boxes', async () => {
      // The bug this tier exists to prevent: the OLD code+severity-only
      // fallback would happily pair these up just because they share a
      // code and severity, even though they're two unrelated elements at
      // different positions -- silently crediting the wrong one as
      // "resolved" and hiding the other's true "regression" status.
      const originalIssues: AuditIssue[] = [
        {
          id: 'orig-1', source: 'test', severity: 'serious', code: 'PDF-LOW-CONTRAST',
          message: 'Low contrast', wcagCriteria: ['1.4.3'], pageNumber: 1,
          // Realistic contrast-issue location string (always includes
          // rounded x/y, per pdf-contrast.validator.ts) -- distinct per
          // element, so tier 1's strict match correctly fails here rather
          // than falling through to isSameLocation's own "same page, no
          // location" degenerate case, which this test isn't about.
          location: 'Page 1 at (100, 100)',
          boundingBox: { x: 100, y: 100, width: 50, height: 12, pageWidth: 612, pageHeight: 792 },
        },
      ];

      const newIssues: AuditIssue[] = [
        {
          id: 'new-1', source: 'test', severity: 'serious', code: 'PDF-LOW-CONTRAST',
          message: 'Low contrast', wcagCriteria: ['1.4.3'], pageNumber: 1,
          // Same code/severity/page, but a clearly different element (far away).
          location: 'Page 1 at (400, 600)',
          boundingBox: { x: 400, y: 600, width: 50, height: 12, pageWidth: 612, pageHeight: 792 },
        },
      ];

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: { ...mockOriginalAuditReport, issues: originalIssues } },
      } as any);
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({
        ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: newIssues,
      });
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      const result = await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      // The original issue was NOT found at its own position -> resolved.
      expect(result.comparison.resolved).toHaveLength(1);
      expect(result.comparison.resolved[0].id).toBe('orig-1');
      // The new issue is a genuinely different element -> a regression, not silently absorbed.
      expect(result.comparison.regressions).toHaveLength(1);
      expect(result.comparison.regressions[0].id).toBe('new-1');
      expect(result.comparison.remaining).toHaveLength(0);
    });

    it('matches by bounding-box position across a page-reflow page-number change', async () => {
      // Same element, same on-page geometry, but shifted to a different
      // page number (e.g. an earlier fix added a page) -- must still match.
      const originalIssues: AuditIssue[] = [
        {
          id: 'orig-1', source: 'test', severity: 'serious', code: 'PDF-LOW-CONTRAST',
          message: 'Low contrast', wcagCriteria: ['1.4.3'], pageNumber: 5,
          boundingBox: { x: 100, y: 100, width: 50, height: 12, pageWidth: 612, pageHeight: 792 },
        },
      ];

      const newIssues: AuditIssue[] = [
        {
          id: 'new-1', source: 'test', severity: 'serious', code: 'PDF-LOW-CONTRAST',
          message: 'Low contrast', wcagCriteria: ['1.4.3'], pageNumber: 6, // shifted by 1
          boundingBox: { x: 101, y: 99, width: 50, height: 12, pageWidth: 612, pageHeight: 792 }, // within tolerance
        },
      ];

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: { ...mockOriginalAuditReport, issues: originalIssues } },
      } as any);
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({
        ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: newIssues,
      });
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      const result = await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(result.comparison.remaining).toHaveLength(1);
      expect(result.comparison.resolved).toHaveLength(0);
      expect(result.comparison.regressions).toHaveLength(0);
    });

    it('still falls back to code+severity matching when only one side has bounding-box data', async () => {
      // Mixed availability (e.g. an older audit report predating boundingBox
      // on this issue type) must not be treated as "compared and failed" --
      // tier 3 should still apply here, same as when neither side has one.
      const originalIssues: AuditIssue[] = [
        {
          id: 'orig-1', source: 'test', severity: 'serious', code: 'PDF-LOW-CONTRAST',
          message: 'Low contrast', wcagCriteria: ['1.4.3'], pageNumber: 1,
          // No boundingBox on this side.
        },
      ];

      const newIssues: AuditIssue[] = [
        {
          id: 'new-1', source: 'test', severity: 'serious', code: 'PDF-LOW-CONTRAST',
          message: 'Low contrast', wcagCriteria: ['1.4.3'], pageNumber: 2,
          boundingBox: { x: 100, y: 100, width: 50, height: 12, pageWidth: 612, pageHeight: 792 },
        },
      ];

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: { ...mockOriginalAuditReport, issues: originalIssues } },
      } as any);
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({
        ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: newIssues,
      });
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      const result = await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(result.comparison.remaining).toHaveLength(1);
      expect(result.comparison.resolved).toHaveLength(0);
      expect(result.comparison.regressions).toHaveLength(0);
    });

    it('reports a regression on the same code+location as an earlier-resolved issue as a true regression', async () => {
      // resolvedHistory simulates "this run already resolved this exact
      // finding in an earlier round" -- a fix breaking something that used
      // to work, not a different problem the fixes exposed.
      const newIssues: AuditIssue[] = [
        {
          id: 'new-1', source: 'test', severity: 'serious', code: 'SYNTH-LINK-NO-TEXT',
          message: 'Link has no accessible text', wcagCriteria: ['2.4.4'], pageNumber: 3,
          location: 'Page 3, Link A',
        },
      ];
      const resolvedHistory: AuditIssue[] = [
        {
          id: 'hist-1', source: 'test', severity: 'serious', code: 'SYNTH-LINK-NO-TEXT',
          message: 'Link text missing (earlier round)', wcagCriteria: ['2.4.4'], pageNumber: 3,
          location: 'Page 3, Link A',
        },
      ];

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: { ...mockOriginalAuditReport, issues: [] } },
      } as any);
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({
        ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: newIssues,
      });
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      const result = await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName, resolvedHistory);

      expect(result.comparison.regressions).toHaveLength(1);
      expect(result.comparison.trueRegressions).toHaveLength(1);
      expect(result.comparison.trueRegressions?.[0].id).toBe('new-1');
      expect(result.comparison.newlyRevealed).toHaveLength(0);
      // The earlier-resolved issue it matched, for the cycle event's detail.
      expect(result.comparison.trueRegressionPriors).toEqual([{ message: 'Link text missing (earlier round)', pageNumber: 3 }]);
    });

    it('reports a regression on a different code than any earlier-resolved issue at the same location as newly revealed', async () => {
      // Real pattern this exists to catch: an earlier round's fix resolved
      // the outer-layer issue on this element, and the current round's
      // re-audit surfaces a DIFFERENT, previously-masked problem on the
      // same element -- not something the fixes broke.
      const newIssues: AuditIssue[] = [
        {
          id: 'new-1', source: 'test', severity: 'serious', code: 'SYNTH-TABLE-MISSING-SUMMARY',
          message: 'Table missing summary', wcagCriteria: ['1.3.1'], pageNumber: 3,
          location: 'Page 3, Table A',
        },
      ];
      const resolvedHistory: AuditIssue[] = [
        {
          id: 'hist-1', source: 'test', severity: 'serious', code: 'SYNTH-TABLE-STRUCT-ERROR',
          message: 'Table structure error', wcagCriteria: ['1.3.1'], pageNumber: 3,
          location: 'Page 3, Table A',
        },
      ];

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: { ...mockOriginalAuditReport, issues: [] } },
      } as any);
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({
        ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: newIssues,
      });
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      const result = await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName, resolvedHistory);

      expect(result.comparison.regressions).toHaveLength(1);
      expect(result.comparison.newlyRevealed).toHaveLength(1);
      expect(result.comparison.newlyRevealed?.[0].id).toBe('new-1');
      expect(result.comparison.trueRegressions).toHaveLength(0);
    });

    it('reports every regression as newly revealed when no resolvedHistory is given (default)', async () => {
      const newIssues: AuditIssue[] = [
        {
          id: 'new-1', source: 'test', severity: 'serious', code: 'SYNTH-TABLE-MISSING-SUMMARY',
          message: 'Table missing summary', wcagCriteria: ['1.3.1'], pageNumber: 3,
          location: 'Page 3, Table A',
        },
      ];

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport: { ...mockOriginalAuditReport, issues: [] } },
      } as any);
      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({
        ...mockOriginalAuditReport, jobId: `${mockJobId}-reaudit`, issues: newIssues,
      });
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      // No 4th argument -- matches every production call site except the
      // auto-remediation loop's own per-round accumulator.
      const result = await pdfReauditService.reauditAndCompare(mockJobId, mockBuffer, mockFileName);

      expect(result.comparison.regressions).toHaveLength(1);
      expect(result.comparison.newlyRevealed).toHaveLength(1);
      expect(result.comparison.trueRegressions).toHaveLength(0);
    });
  });

  describe('Severity breakdown', () => {
    it('should break down metrics by severity correctly', async () => {
      const originalIssues: AuditIssue[] = [
        { id: '1', source: 'test', severity: 'critical', code: 'C1', message: '', wcagCriteria: [], category: 'test' },
        { id: '2', source: 'test', severity: 'critical', code: 'C2', message: '', wcagCriteria: [], category: 'test' },
        { id: '3', source: 'test', severity: 'serious', code: 'S1', message: '', wcagCriteria: [], category: 'test' },
        { id: '4', source: 'test', severity: 'serious', code: 'S2', message: '', wcagCriteria: [], category: 'test' },
        { id: '5', source: 'test', severity: 'moderate', code: 'M1', message: '', wcagCriteria: [], category: 'test' },
        { id: '6', source: 'test', severity: 'minor', code: 'MIN1', message: '', wcagCriteria: [], category: 'test' },
      ];

      const newIssues: AuditIssue[] = [
        // 1 critical remains
        { id: 'n1', source: 'test', severity: 'critical', code: 'C1', message: '', wcagCriteria: [], category: 'test' },
        // 1 serious remains
        { id: 'n2', source: 'test', severity: 'serious', code: 'S1', message: '', wcagCriteria: [], category: 'test' },
      ];

      const auditReport: AuditReport = {
        ...mockOriginalAuditReport,
        issues: originalIssues,
      };

      const reauditReport: AuditReport = {
        ...mockOriginalAuditReport,
        jobId: `${mockJobId}-reaudit`,
        issues: newIssues,
      };

      vi.mocked(prisma.job.findUnique).mockResolvedValue({
        id: mockJobId,
        output: { auditReport },
      } as any);

      vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue(reauditReport);
      vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('/path/to/remediated.pdf');

      const result = await pdfReauditService.reauditAndCompare(
        mockJobId,
        mockBuffer,
        mockFileName
      );

      // Verify severity breakdown
      expect(result.metrics.severityBreakdown).toEqual({
        critical: { resolved: 1, remaining: 1 }, // 2 total, 1 remaining = 1 resolved
        serious: { resolved: 1, remaining: 1 },  // 2 total, 1 remaining = 1 resolved
        moderate: { resolved: 1, remaining: 0 }, // 1 total, 0 remaining = 1 resolved
        minor: { resolved: 1, remaining: 0 },    // 1 total, 0 remaining = 1 resolved
      });
    });
  });
});
