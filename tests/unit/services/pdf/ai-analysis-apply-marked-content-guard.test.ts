/**
 * applyApprovedSuggestions' marked-content guard: a fix whose write would
 * leave its page's marked content unbalanced is rolled back on that page
 * (including what the same fix wrote earlier) and recorded as failed,
 * whether the fix lets the refusal throw or catches it and reports success.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';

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
vi.mock('../../../../src/services/pdf/duplicate-figure-tiles', () => ({ findDuplicateFigureTiles: vi.fn() }));
vi.mock('../../../../src/services/pdf/header-footer-varying-content', () => ({ findVaryingHeaderFooterCandidates: vi.fn() }));

import prisma from '../../../../src/lib/prisma';
import { aiAnalysisService } from '../../../../src/services/pdf/ai-analysis.service';
import { fileStorageService } from '../../../../src/services/storage/file-storage.service';
import { pdfModifierService } from '../../../../src/services/pdf/pdf-modifier.service';
import { pdfStructureWriterService } from '../../../../src/services/pdf/pdf-structure-writer.service';
import { computeStuckSuggestionTypes } from '../../../../src/services/pdf/remediation-cycle-history.service';
import { decodePageContent, writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { MARKED_CONTENT_IMBALANCE_MARKER } from '../../../../src/services/pdf/marked-content-balance';

const ORIGINAL =
  '/Artifact BMC\nBT /F1 9 Tf 300 40 Td (7) Tj ET\nEMC\n' +
  '/P <</MCID 0>> BDC\nBT /F1 10 Tf 72 700 Td (Alpha) Tj ET\nEMC\n';
/** The fix's first write: balanced. */
const FIRST_WRITE = ORIGINAL.replace('Alpha', 'Beta');
/** The fix's second write: the page-number Artifact never closes. */
const SECOND_WRITE = FIRST_WRITE.replace('(7) Tj ET\nEMC\n', '(7) Tj ET\n');

async function setUp(): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]);
  writePageContent(doc, 1, ORIGINAL);
  vi.mocked(prisma.job.findUnique).mockResolvedValue({
    id: 'job-1',
    output: { fileName: 'doc.pdf', auditReport: { issues: [{ id: 'nested-1', code: 'TAGGED-CONTENT-INSIDE-ARTIFACT', pageNumber: 1 }] } },
  } as any);
  vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
    { issueId: 'nested-1', suggestionType: 'tagged-content-artifact-split-fix' },
  ] as any);
  vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
  vi.mocked(pdfModifierService.loadPDF).mockResolvedValue(doc as any);
  vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
  vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');
  return doc;
}

describe('applyApprovedSuggestions: marked-content guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(computeStuckSuggestionTypes).mockResolvedValue([]);
    vi.mocked(pdfStructureWriterService.artifactDecorativePathOnlyFigures).mockReturnValue([]);
  });

  it('a fix that catches the refused write and reports success is rolled back on its page and counted failed', async () => {
    const doc = await setUp();
    vi.mocked(pdfStructureWriterService.fixTaggedContentInsideArtifact).mockImplementation((d: any) => {
      writePageContent(d, 1, FIRST_WRITE);
      try { writePageContent(d, 1, SECOND_WRITE); } catch { /* the fix carries on */ }
      return [{ issueId: 'nested-1', success: true, before: 'a', after: 'b' }];
    });

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(result.applied).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.errors[0].reason).toContain(MARKED_CONTENT_IMBALANCE_MARKER);
    // The fix's own first (balanced) write is undone too: the page is as it was.
    expect(decodePageContent(doc, 1)).toBe(ORIGINAL);
    expect(prisma.aiAnalysis.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'applied' }) }));
  });

  it('a fix that lets the refusal throw is rolled back on its page and counted failed', async () => {
    const doc = await setUp();
    vi.mocked(pdfStructureWriterService.fixTaggedContentInsideArtifact).mockImplementation((d: any) => {
      writePageContent(d, 1, FIRST_WRITE);
      writePageContent(d, 1, SECOND_WRITE);
      return [{ issueId: 'nested-1', success: true, before: 'a', after: 'b' }];
    });

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(result.failed).toBe(1);
    expect(result.errors[0].reason).toContain(MARKED_CONTENT_IMBALANCE_MARKER);
    expect(decodePageContent(doc, 1)).toBe(ORIGINAL);
  });

  it('guard: a fix whose writes stay balanced is applied and kept', async () => {
    const doc = await setUp();
    vi.mocked(pdfStructureWriterService.fixTaggedContentInsideArtifact).mockImplementation((d: any) => {
      writePageContent(d, 1, FIRST_WRITE);
      return [{ issueId: 'nested-1', success: true, before: 'a', after: 'b' }];
    });

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(result).toMatchObject({ applied: 1, failed: 0 });
    expect(decodePageContent(doc, 1)).toBe(FIRST_WRITE);
  });
});
