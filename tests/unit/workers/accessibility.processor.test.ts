/**
 * Accessibility Worker — Auto-Tag / Strip-and-Retag Wiring Tests
 *
 * Covers processPdfAccessibility's tagging control flow, focused on the
 * strip-and-retag path (structure-tree-completeness.ts +
 * strip-marked-content.ts wired together): when an existing structure tree
 * is a semantically empty shell or carries zero heading tags, the worker
 * should strip old marked content and retry tagging — falling back safely
 * to the existing structure/buffer whenever any step of that isn't
 * possible. Reachable on every job now (2026-10-21 fix), not just
 * forceAutoTag (Comparison Study trials) -- forceAutoTag's own remaining
 * role is forcing a retag even over genuinely good structure, exercised
 * separately below.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Job } from 'bullmq';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import { decodePageContent, writePageContent } from '../../../src/services/pdf/pdf-content-stream-io';
import { processAccessibilityJob } from '../../../src/workers/processors/accessibility.processor';
import { JOB_TYPES, JobData, JobResult } from '../../../src/queues';
import { queueService } from '../../../src/services/queue.service';
import { pdfAuditService } from '../../../src/services/pdf/pdf-audit.service';
import { pdfParserService } from '../../../src/services/pdf/pdf-parser.service';
import { adobeAutoTagService } from '../../../src/services/pdf/adobe-autotag.service';
import { seamCTagService } from '../../../src/services/pdf/seam-c-tag.service';
import { fileStorageService } from '../../../src/services/storage/file-storage.service';
import prisma from '../../../src/lib/prisma';
import { aiConfig } from '../../../src/config/ai.config';

vi.mock('../../../src/services/queue.service');
vi.mock('../../../src/services/pdf/pdf-audit.service');
vi.mock('../../../src/services/pdf/pdf-parser.service');
vi.mock('../../../src/services/pdf/adobe-autotag.service');
vi.mock('../../../src/services/pdf/seam-c-tag.service');
vi.mock('../../../src/services/pdf/ai-analysis.service');
vi.mock('../../../src/services/pdf/pdf-modifier.service');
vi.mock('../../../src/services/pdf/pdf-structure-writer.service');
vi.mock('../../../src/services/storage/file-storage.service');

vi.mock('../../../src/config/ai.config', () => ({
  aiConfig: { seamC: { enabled: true }, adobe: { enabled: false } },
}));

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    job: { findUnique: vi.fn(), update: vi.fn() },
    acrJob: { create: vi.fn() },
  },
}));

vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

/** A plain untagged document — no /StructTreeRoot at all. */
async function buildUntaggedDoc(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]);
  return Buffer.from(await doc.save());
}

/**
 * A document with a real StructTreeRoot but at least one semantic (/Figure)
 * element — and, deliberately, zero heading (/H1-9) elements. Named for what
 * it was originally written to represent (semantic content clears the
 * isEmptyShell bar), but that alone is no longer "genuinely tagged" from a
 * heading-hierarchy standpoint — see isHeadingShell in
 * structure-tree-completeness.ts and the test below that exercises exactly
 * this gap.
 */
async function buildGenuinelyTaggedDoc(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]);
  const figRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), K: 0 }));
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: figRef }));
  const rootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  return Buffer.from(await doc.save());
}

/**
 * A document with real semantic content AND at least one heading element —
 * clears both isEmptyShell and isHeadingShell, so neither retag trigger
 * should fire. This is the fixture that actually represents "nothing to
 * fix here"; buildGenuinelyTaggedDoc above (Figure-only) does not.
 */
async function buildFullyTaggedDoc(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]);
  const figRef = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), K: 0 }));
  const h1Ref = doc.context.register(doc.context.obj({ S: PDFName.of('H1'), K: 1 }));
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: doc.context.obj([figRef, h1Ref]) }));
  const rootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  return Buffer.from(await doc.save());
}

/**
 * A document whose StructTreeRoot is a semantically empty shell (only
 * grouping-only /S types — see structure-tree-completeness.ts), optionally
 * with its page content wrapped in a real MCID BDC…EMC pair (see
 * strip-marked-content.ts) to simulate what prepareDocumentForRetag needs
 * to find and strip.
 */
async function buildEmptyShellTaggedDoc(opts: { withMarkedContent: boolean }): Promise<Buffer> {
  const src = await PDFDocument.create();
  const font = await src.embedFont(StandardFonts.Helvetica);
  const page = src.addPage([400, 600]);
  page.drawText('Body text', { x: 50, y: 500, size: 14, font });
  // pdf-lib buffers drawText internally — save+reload before decodePageContent can see it.
  const doc = await PDFDocument.load(await src.save());

  if (opts.withMarkedContent) {
    const content = decodePageContent(doc, 1)!;
    writePageContent(doc, 1, `/Part <</MCID 0>> BDC\n${content}\nEMC`);
  }

  const partRef = doc.context.register(doc.context.obj({ S: PDFName.of('Part'), K: 0 }));
  const documentRef = doc.context.register(doc.context.obj({ S: PDFName.of('Document'), K: partRef }));
  const rootRef = doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: documentRef }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  doc.catalog.set(PDFName.of('MarkInfo'), doc.context.obj({ Marked: true }));

  return Buffer.from(await doc.save());
}

function makeJob(options: Record<string, unknown> = {}): Job<JobData, JobResult> {
  return {
    id: 'job-1',
    name: 'accessibility-job',
    data: {
      type: JOB_TYPES.PDF_ACCESSIBILITY,
      tenantId: 'tenant-1',
      userId: 'user-1',
      fileId: 'file-1',
      options: { dbJobId: 'job-1', fileName: 'test.pdf', ...options },
    },
    updateProgress: vi.fn().mockResolvedValue(undefined),
  } as unknown as Job<JobData, JobResult>;
}

describe('processPdfAccessibility — auto-tag / strip-and-retag wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();

    vi.mocked(prisma.job.findUnique).mockResolvedValue({ input: {} } as any);
    vi.mocked(prisma.job.update).mockResolvedValue({} as any);
    vi.mocked(prisma.acrJob.create).mockResolvedValue({} as any);

    vi.mocked(queueService.updateJobProgress).mockResolvedValue(undefined as any);

    vi.mocked(pdfParserService.close).mockResolvedValue(undefined as any);
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue(undefined as any);
    vi.mocked(fileStorageService.saveFile).mockResolvedValue(undefined as any);

    vi.mocked(pdfAuditService.runAuditFromBuffer).mockResolvedValue({ issues: [] } as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('tags an untagged document normally — no retag logic involved', async () => {
    const originalBuffer = await buildUntaggedDoc();
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: false } } } as any);
    vi.mocked(seamCTagService.tagPdf).mockResolvedValue({
      taggedPdfBuffer: Buffer.from('tagged-pdf'),
      reportBuffer: null,
      wordBuffer: null,
      elementCounts: { Figure: 2 },
      parsedFlags: {},
    } as any);

    const result = await processAccessibilityJob(makeJob());

    expect(seamCTagService.tagPdf).toHaveBeenCalledTimes(1);
    expect(adobeAutoTagService.tagPdf).not.toHaveBeenCalled();
    expect(result.data?.autoTagStatus).toBe('complete');
    expect(result.data?.taggerSource).toBe('seam-c');
    expect(result.data?.retagOutcome).toBeUndefined();
  });

  /**
   * Real incident (X1.pdf, 2026-10-21): the strip-and-retag
   * trigger for isEmptyShell/isHeadingShell used to require forceAutoTag,
   * which is only ever true for Comparison Study trials -- a regular
   * production job like this one (no forceAutoTag) never got a real retag
   * attempt no matter how incomplete its claimed structure was. Now that
   * gate is gone for both shell types: a retag is attempted here too, even
   * without forceAutoTag. This fixture has no real page content to strip,
   * so the attempt bails the same way "falls back to the existing structure
   * when there is nothing to strip" does (below) -- the point is that a
   * retag is attempted at all now, not that it succeeds.
   */
  it('attempts a strip-and-retag even without forceAutoTag now that isHeadingShell is no longer gated behind it', async () => {
    const originalBuffer = await buildGenuinelyTaggedDoc();
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: true } } } as any);
    vi.mocked(seamCTagService.tagPdf).mockRejectedValue(new Error('SEAM_C_ALREADY_TAGGED: document already has a /StructTreeRoot'));

    const result = await processAccessibilityJob(makeJob());

    expect(seamCTagService.tagPdf).not.toHaveBeenCalled(); // stripped first, which bailed (nothing to strip)
    expect(result.data?.autoTagStatus).toBe('skipped');
    expect(result.data?.autoTagSkipReason).toBe('already-tagged');
    expect(result.data?.retagOutcome).toBe('failed-strip-bailed');
    expect(result.data?.autoTagError).toBe('strip-and-retag aborted: no marked content to strip');
    expect((result.data?.structureTreeCompleteness as any)?.isEmptyShell).toBe(false);
    expect((result.data?.structureTreeCompleteness as any)?.isHeadingShell).toBe(true);
  });

  it('does NOT attempt tagging at all for a genuinely well-tagged document without forceAutoTag -- no regression', async () => {
    const originalBuffer = await buildFullyTaggedDoc();
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: true } } } as any);

    const result = await processAccessibilityJob(makeJob());

    expect(seamCTagService.tagPdf).not.toHaveBeenCalled();
    expect(result.data?.autoTagStatus).toBe('skipped');
    expect(result.data?.autoTagSkipReason).toBe('already-tagged');
  });

  it('does not attempt a retag when the existing structure has real semantic content, including headings', async () => {
    const originalBuffer = await buildFullyTaggedDoc();
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: true } } } as any);
    vi.mocked(seamCTagService.tagPdf).mockRejectedValue(new Error('SEAM_C_ALREADY_TAGGED: document already has a /StructTreeRoot'));

    const result = await processAccessibilityJob(makeJob({ forceAutoTag: true }));

    expect(seamCTagService.tagPdf).toHaveBeenCalledTimes(1); // primary attempt only — no retry
    expect(result.data?.autoTagStatus).toBe('skipped');
    expect(result.data?.retagOutcome).toBeUndefined();
    expect((result.data?.structureTreeCompleteness as any)?.isEmptyShell).toBe(false);
    expect((result.data?.structureTreeCompleteness as any)?.isHeadingShell).toBe(false);
  });

  it('attempts a retag when the existing structure has semantic content but zero heading tags', async () => {
    // Real pilot case (see structure-tree-completeness.ts's isHeadingShell
    // doc comment): a tree can clear isEmptyShell on a couple of Figure/P
    // tags while carrying no Hn elements at all, which fixHeadingHierarchy
    // can never fix regardless of how many heading-skip issues detection
    // reports. This fixture has no real page content to strip, so the
    // attempt bails the same way "falls back to the existing structure
    // when there is nothing to strip" does — the point here is that a
    // retag is attempted at all, not that it succeeds.
    const originalBuffer = await buildGenuinelyTaggedDoc();
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: true } } } as any);
    vi.mocked(seamCTagService.tagPdf).mockRejectedValue(new Error('SEAM_C_ALREADY_TAGGED: document already has a /StructTreeRoot'));

    const result = await processAccessibilityJob(makeJob({ forceAutoTag: true }));

    expect((result.data?.structureTreeCompleteness as any)?.isEmptyShell).toBe(false);
    expect((result.data?.structureTreeCompleteness as any)?.isHeadingShell).toBe(true);
    expect(result.data?.retagOutcome).toBe('failed-strip-bailed');
  });

  it('strips and retags when the existing structure is an empty shell and forceAutoTag is set', async () => {
    const originalBuffer = await buildEmptyShellTaggedDoc({ withMarkedContent: true });
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: true } } } as any);
    vi.mocked(seamCTagService.tagPdf).mockResolvedValueOnce({
      taggedPdfBuffer: Buffer.from('retagged-pdf'),
      reportBuffer: null,
      wordBuffer: null,
      elementCounts: { Figure: 4, P: 12 },
      parsedFlags: {},
    } as any);

    const result = await processAccessibilityJob(makeJob({ forceAutoTag: true }));

    // Stripped first and tagged once: the claimed-tagged original is never sent to Seam C.
    expect(seamCTagService.tagPdf).toHaveBeenCalledTimes(1);
    const retryBuffer = vi.mocked(seamCTagService.tagPdf).mock.calls[0][0] as Buffer;
    expect(retryBuffer.toString('latin1')).not.toContain('BDC');
    // Zone detection is keyed by the original bytes, so the original's cached detection is reused.
    expect(vi.mocked(seamCTagService.tagPdf).mock.calls[0][4]).toEqual({ cacheKeyBuffer: originalBuffer });

    expect(result.data?.autoTagStatus).toBe('complete');
    expect(result.data?.taggerSource).toBe('seam-c');
    expect(result.data?.retagOutcome).toBe('success');
    expect((result.data?.structureTreeCompleteness as any)?.isEmptyShell).toBe(true);

    // The audit must run against the newly retagged buffer, not the original.
    expect(pdfAuditService.runAuditFromBuffer).toHaveBeenCalledWith(
      Buffer.from('retagged-pdf'), 'job-1', 'test.pdf', 'comprehensive', undefined, expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function),
    );
  });

  it('falls back to the existing structure when there is nothing to strip', async () => {
    const originalBuffer = await buildEmptyShellTaggedDoc({ withMarkedContent: false });
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: true } } } as any);
    vi.mocked(seamCTagService.tagPdf).mockRejectedValue(new Error('SEAM_C_ALREADY_TAGGED: document already has a /StructTreeRoot'));

    const result = await processAccessibilityJob(makeJob({ forceAutoTag: true }));

    expect(seamCTagService.tagPdf).not.toHaveBeenCalled(); // no marked content found — never tags
    expect(result.data?.autoTagStatus).toBe('skipped');
    expect(result.data?.autoTagSkipReason).toBe('already-tagged');
    expect(result.data?.retagOutcome).toBe('failed-strip-bailed');

    expect(pdfAuditService.runAuditFromBuffer).toHaveBeenCalledWith(
      originalBuffer, 'job-1', 'test.pdf', 'comprehensive', undefined, expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function),
    );
  });

  it('still gives Adobe the original when the strip cannot proceed and Adobe is enabled', async () => {
    const originalBuffer = await buildGenuinelyTaggedDoc(); // heading shell, nothing to strip
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: true } } } as any);
    vi.mocked(adobeAutoTagService.tagPdf).mockResolvedValueOnce({
      taggedPdfBuffer: Buffer.from('adobe-pdf'), reportBuffer: null, wordBuffer: null, elementCounts: {}, parsedFlags: [],
    } as any);
    (aiConfig as any).adobe.enabled = true;
    try {
      const result = await processAccessibilityJob(makeJob());
      expect(seamCTagService.tagPdf).not.toHaveBeenCalled();
      expect(vi.mocked(adobeAutoTagService.tagPdf).mock.calls[0][0]).toBe(originalBuffer);
      expect(result.data?.autoTagStatus).toBe('complete');
      expect(result.data?.taggerSource).toBe('adobe');
    } finally {
      (aiConfig as any).adobe.enabled = false;
    }
  });

  it('records Adobe\'s error too when the strip cannot proceed and Adobe then fails', async () => {
    const originalBuffer = await buildGenuinelyTaggedDoc();
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: true } } } as any);
    vi.mocked(adobeAutoTagService.tagPdf).mockRejectedValueOnce(new Error('Adobe quota exceeded'));
    (aiConfig as any).adobe.enabled = true;
    try {
      const result = await processAccessibilityJob(makeJob());
      expect(result.data?.autoTagStatus).toBe('skipped');
      expect(result.data?.retagOutcome).toBe('failed-strip-bailed');
      expect(result.data?.autoTagError).toBe('strip-and-retag aborted: no marked content to strip; Adobe AutoTag failed: Adobe quota exceeded');
    } finally {
      (aiConfig as any).adobe.enabled = false;
    }
  });

  it('still strips and retags a shell Seam C refuses when the pre-check did not see it as tagged, keyed by the original bytes', async () => {
    const originalBuffer = await buildEmptyShellTaggedDoc({ withMarkedContent: true });
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: false } } } as any);
    vi.mocked(seamCTagService.tagPdf)
      .mockRejectedValueOnce(new Error('SEAM_C_ALREADY_TAGGED: document already has a /StructTreeRoot'))
      .mockResolvedValueOnce({ taggedPdfBuffer: Buffer.from('retagged-pdf'), reportBuffer: null, wordBuffer: null, elementCounts: { P: 1 }, parsedFlags: {} } as any);

    const result = await processAccessibilityJob(makeJob());

    expect(seamCTagService.tagPdf).toHaveBeenCalledTimes(2);
    expect(vi.mocked(seamCTagService.tagPdf).mock.calls[1][4]).toEqual({ cacheKeyBuffer: originalBuffer });
    expect(result.data?.retagOutcome).toBe('success');
  });

  it('keeps Seam C\'s error as seamCError when Adobe then tags the document', async () => {
    const originalBuffer = await buildUntaggedDoc();
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: false } } } as any);
    vi.mocked(seamCTagService.tagPdf).mockRejectedValueOnce(new Error('YOLO_SCALE_TIMEOUT: zone-detector not healthy within 600s (after one retry)'));
    vi.mocked(adobeAutoTagService.tagPdf).mockResolvedValueOnce({
      taggedPdfBuffer: Buffer.from('adobe-pdf'), reportBuffer: null, wordBuffer: null, elementCounts: {}, parsedFlags: [],
    } as any);
    (aiConfig as any).adobe.enabled = true;
    try {
      const result = await processAccessibilityJob(makeJob());
      expect(result.data?.taggerSource).toBe('adobe');
      expect(result.data?.seamCError).toBe('YOLO_SCALE_TIMEOUT: zone-detector not healthy within 600s (after one retry)');
    } finally {
      (aiConfig as any).adobe.enabled = false;
    }
  });

  it('falls back to the original buffer when strip succeeds but the retag retry itself fails', async () => {
    const originalBuffer = await buildEmptyShellTaggedDoc({ withMarkedContent: true });
    vi.mocked(fileStorageService.getFile).mockResolvedValue(originalBuffer);
    vi.mocked(pdfParserService.parseBuffer).mockResolvedValue({ structure: { metadata: { isTagged: true } } } as any);
    vi.mocked(seamCTagService.tagPdf).mockRejectedValueOnce(new Error('YOLO_SCALE_TIMEOUT: zone-detector not healthy within 600s (after one retry)'));

    const result = await processAccessibilityJob(makeJob({ forceAutoTag: true }));

    expect(seamCTagService.tagPdf).toHaveBeenCalledTimes(1); // the stripped copy only
    expect(result.data?.autoTagStatus).toBe('skipped');
    expect(result.data?.retagOutcome).toBe('failed-retag-error');
    // The retag's error is kept on the job, not only in the worker log.
    expect(result.data?.autoTagError).toBe('YOLO_SCALE_TIMEOUT: zone-detector not healthy within 600s (after one retry)');
    const progressWrites = vi.mocked(prisma.job.update).mock.calls.map((c) => (c[0] as any).data?.input?.autoTagProgress).filter(Boolean);
    expect(progressWrites[progressWrites.length - 1]).toMatchObject({ status: 'skipped', error: 'YOLO_SCALE_TIMEOUT: zone-detector not healthy within 600s (after one retry)' });

    // Never ships a stripped-but-not-retagged document — the audit must see
    // the ORIGINAL (un-stripped) buffer, exactly like today's existing behavior.
    expect(pdfAuditService.runAuditFromBuffer).toHaveBeenCalledWith(
      originalBuffer, 'job-1', 'test.pdf', 'comprehensive', undefined, expect.any(Function), expect.any(Function), expect.any(Function), expect.any(Function),
    );
  });
});
