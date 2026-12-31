/**
 * PdfFiguresController -- GET /pdf/:jobId/figures and PUT
 * /pdf/:jobId/figures/:ref/alt. See figure-review.service.ts's header
 * comment for why this feature exists. authz (wrong owner / no access) is
 * enforced entirely by the authorizeJob/authorizeJobForReview middleware
 * (pdf-figures.routes.ts) before either handler runs -- req.job!/req.user!
 * mirror every sibling PDF controller's own convention of trusting that
 * middleware rather than re-checking here.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response, NextFunction } from 'express';

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    aiAnalysis: { findMany: vi.fn() },
    figureAltEdit: { findMany: vi.fn(), create: vi.fn() },
    user: { findMany: vi.fn() },
    job: { findUnique: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../src/services/pdf/remediation-cycle-lock.service', () => ({
  remediationCycleLockService: {
    acquireLock: vi.fn().mockResolvedValue({ acquired: true, cycleNumber: 1 }),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  },
  assertNotLocked: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: {
    getRemediatedFile: vi.fn().mockRejectedValue(new Error('no remediated file')),
    getFile: vi.fn().mockResolvedValue(Buffer.from('fake-pdf-bytes')),
    saveRemediatedFile: vi.fn().mockResolvedValue('s3://fake/path.pdf'),
  },
}));
vi.mock('../../../src/services/pdf/pdf-modifier.service', () => ({
  pdfModifierService: {
    loadPDF: vi.fn().mockResolvedValue({ fake: 'doc' } as any),
    savePDF: vi.fn().mockResolvedValue(Buffer.from('new-pdf-bytes')),
  },
}));
vi.mock('../../../src/services/pdf/figure-review.service', () => ({
  listFiguresInDoc: vi.fn(),
  writeFigureAlt: vi.fn(),
}));
vi.mock('../../../src/services/pdf/structure-tag-inventory.service', () => ({
  resolveElementPageNumber: vi.fn().mockReturnValue(5),
  buildPageByRef: vi.fn().mockReturnValue(new Map()),
  resolveElementRef: vi.fn().mockReturnValue({ objectNumber: 10, generationNumber: 0 }),
}));
vi.mock('../../../src/services/pdf/ai-analysis.service', () => ({
  isGenericAltText: (text: string) => ['image', 'figure', 'photo', 'picture', 'diagram', 'chart', 'graphic'].includes(text.trim().toLowerCase()),
  buildIssueFingerprint: (issue: { code?: string; element?: string; pageNumber?: number }) => `${issue.code}:${issue.element}:${issue.pageNumber}`,
  SHORT_ALT_MAX_LENGTH: 125,
  LONG_DESCRIPTION_MAX_LENGTH: 1000,
}));
vi.mock('../../../src/services/pdf/validators/pdf-alttext.validator', () => ({
  MIN_ALT_TEXT_LENGTH: 3,
}));

import prisma from '../../../src/lib/prisma';
import { remediationCycleLockService, assertNotLocked } from '../../../src/services/pdf/remediation-cycle-lock.service';
import { fileStorageService } from '../../../src/services/storage/file-storage.service';
import { listFiguresInDoc, writeFigureAlt } from '../../../src/services/pdf/figure-review.service';
import { pdfFiguresController } from '../../../src/controllers/pdf-figures.controller';
import { AppError } from '../../../src/utils/app-error';

function makeRes(): Response {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res as Response;
}

function makeReq(overrides: Record<string, unknown> = {}): Request {
  return {
    params: { jobId: 'job-1', ref: '10-0' },
    body: {},
    user: { id: 'user-1', tenantId: 'tenant-1' },
    job: { id: 'job-1', output: {} },
    ...overrides,
  } as unknown as Request;
}

describe('PdfFiguresController.listFigures', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
  });

  it('merges struct-tree figures with AiAnalysis flags and edit history', async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([
      { ref: '10-0', pageNumber: 5, bbox: { x: 0, y: 0, width: 1, height: 1, pageWidth: 1, pageHeight: 1 }, alt: null, caption: null, mcids: [42], ownMcids: [42] },
      { ref: '11-0', pageNumber: 6, bbox: { x: 0, y: 0, width: 1, height: 1, pageWidth: 1, pageHeight: 1 }, alt: 'figure', caption: null, mcids: [], ownMcids: [] },
      { ref: '12-0', pageNumber: 7, bbox: { x: 0, y: 0, width: 1, height: 1, pageWidth: 1, pageHeight: 1 }, alt: 'ok', caption: null, mcids: [], ownMcids: [] },
    ] as any);

    const req = makeReq({
      job: {
        id: 'job-1',
        output: {
          auditReport: {
            issues: [{ id: 'i1', code: 'MATTERHORN-13-001', element: 'figure_p5_mc42', pageNumber: 5 }],
          },
        },
      },
    });
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueFingerprint: 'MATTERHORN-13-001:figure_p5_mc42:5', extendedAlt: 'A fuller drafted description', requiresManualReview: true, manualReviewCompletedAt: null },
    ] as any);
    vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([
      { elementRef: '12-0', editedById: 'user-2', editedAt: new Date('2026-12-01T00:00:00Z') },
    ] as any);
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: 'user-2', email: 'reviewer@example.com', firstName: 'Ana', lastName: 'Reviewer' },
    ] as any);

    const res = makeRes();
    await pdfFiguresController.listFigures(req, res, next);

    expect(next).not.toHaveBeenCalled();
    const { figures } = (res.json as any).mock.calls[0][0].data;

    const missing = figures.find((f: any) => f.ref === '10-0');
    expect(missing.flags).toEqual({ missing: true, generic: false, short: false, onManualReviewList: true, reviewPending: false });
    expect(missing.hasLongDescription).toBe(true);
    expect(missing.longDescription).toBe('A fuller drafted description');

    const generic = figures.find((f: any) => f.ref === '11-0');
    expect(generic.flags).toEqual({ missing: false, generic: true, short: false, onManualReviewList: false, reviewPending: false });

    const edited = figures.find((f: any) => f.ref === '12-0');
    expect(edited.flags.short).toBe(true); // 'ok'.length === 2 < MIN_ALT_TEXT_LENGTH (3)
    expect(edited.lastEditedBy).toBe('Ana Reviewer');
    expect(edited.lastEditedAt).toEqual(new Date('2026-12-01T00:00:00Z'));
  });

  it('propagates a storage failure to next() rather than throwing', async () => {
    vi.mocked(fileStorageService.getFile).mockRejectedValueOnce(new Error('boom'));
    const res = makeRes();

    await pdfFiguresController.listFigures(makeReq(), res, next);

    expect(next).toHaveBeenCalledWith(expect.any(Error));
    expect(res.json).not.toHaveBeenCalled();
  });
});

describe('PdfFiguresController.updateFigureAlt', () => {
  let next: NextFunction;

  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({ acquired: true, cycleNumber: 7 } as any);
    vi.mocked(writeFigureAlt).mockReturnValue({ success: true, before: 'old alt' });
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: { fileName: 'doc.pdf' } } as any);
    vi.mocked(prisma.figureAltEdit.create).mockResolvedValue({ editedAt: new Date('2026-12-10T00:00:00Z') } as any);
  });

  it('writes the short alt, saves the PDF, and records an audit row', async () => {
    const req = makeReq({ body: { alt: 'A corrected description' } });
    const res = makeRes();

    await pdfFiguresController.updateFigureAlt(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(writeFigureAlt).toHaveBeenCalledWith(expect.anything(), '10-0', 'A corrected description');
    expect(fileStorageService.saveRemediatedFile).toHaveBeenCalled();
    expect(prisma.figureAltEdit.create).toHaveBeenCalledWith({
      data: {
        jobId: 'job-1',
        elementRef: '10-0',
        pageNumber: 5,
        oldAlt: 'old alt',
        newAlt: 'A corrected description',
        longDescription: null,
        shortAlt: 'A corrected description',
        editedById: 'user-1',
      },
    });
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 7);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: {
        ref: '10-0', pageNumber: 5, alt: 'A corrected description', shortAlt: 'A corrected description', longDescription: null,
        before: 'old alt', editedAt: new Date('2026-12-10T00:00:00Z'),
      },
    });
  });

  it('writes the long description (not the short alt) to /Alt when both are given', async () => {
    const req = makeReq({ body: { alt: 'short form', longDescription: 'A much fuller structural description of the figure' } });
    const res = makeRes();

    await pdfFiguresController.updateFigureAlt(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(writeFigureAlt).toHaveBeenCalledWith(expect.anything(), '10-0', 'A much fuller structural description of the figure');
    expect(prisma.figureAltEdit.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        newAlt: 'A much fuller structural description of the figure',
        longDescription: 'A much fuller structural description of the figure',
        // The short alt the operator typed is kept, though /Alt holds the long text (PR J).
        shortAlt: 'short form',
      }),
    }));
  });

  it('rejects with a conflict, never touching the PDF, while a remediation cycle is in progress', async () => {
    vi.mocked(remediationCycleLockService.acquireLock).mockResolvedValue({
      acquired: false, lockedAt: new Date(), lockedBy: 'user-9', source: 'auto_loop',
    } as any);
    const req = makeReq({ body: { alt: 'A corrected description' } });
    const res = makeRes();

    await pdfFiguresController.updateFigureAlt(req, res, next);

    expect(writeFigureAlt).not.toHaveBeenCalled();
    expect(fileStorageService.saveRemediatedFile).not.toHaveBeenCalled();
    expect(remediationCycleLockService.releaseLock).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
  });

  it('rejects generic alt text before ever acquiring the lock', async () => {
    const req = makeReq({ body: { alt: 'figure' } });
    const res = makeRes();

    await pdfFiguresController.updateFigureAlt(req, res, next);

    expect(remediationCycleLockService.acquireLock).not.toHaveBeenCalled();
    expect(writeFigureAlt).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('rejects alt text over the max length before ever acquiring the lock', async () => {
    const req = makeReq({ body: { alt: 'x'.repeat(126) } });
    const res = makeRes();

    await pdfFiguresController.updateFigureAlt(req, res, next);

    expect(remediationCycleLockService.acquireLock).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('rejects empty alt text', async () => {
    const req = makeReq({ body: { alt: '   ' } });
    const res = makeRes();

    await pdfFiguresController.updateFigureAlt(req, res, next);

    expect(remediationCycleLockService.acquireLock).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('rejects a long description over its own max length', async () => {
    const req = makeReq({ body: { alt: 'short form', longDescription: 'x'.repeat(1001) } });
    const res = makeRes();

    await pdfFiguresController.updateFigureAlt(req, res, next);

    expect(remediationCycleLockService.acquireLock).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('releases the lock and reports failure when writeFigureAlt itself declines', async () => {
    vi.mocked(writeFigureAlt).mockReturnValue({ success: false, before: null, error: '"10-0" is a /P element, not a Figure' });
    const req = makeReq({ body: { alt: 'A corrected description' } });
    const res = makeRes();

    await pdfFiguresController.updateFigureAlt(req, res, next);

    expect(fileStorageService.saveRemediatedFile).not.toHaveBeenCalled();
    expect(remediationCycleLockService.releaseLock).toHaveBeenCalledWith('job-1', 7);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });
});

// ─── Short alt and long description (EPUB-from-PDF Phase 2, PR J) ───────

const BBOX = { x: 0, y: 0, width: 1, height: 1, pageWidth: 1, pageHeight: 1 };
const LONG = 'A synthetic long description: three bars rise from left to right, the last one twice the height of the first.';
const SHORT = 'Bar chart of three rising bars';

function figureWithAlt(alt: string | null, mcids: number[] = []) {
  return { ref: '10-0', pageNumber: 5, bbox: BBOX, alt, caption: null, mcids, ownMcids: mcids };
}

describe('PdfFiguresController.listFigures -- short alt and long description', () => {
  let next: NextFunction;
  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([]);
    vi.mocked(prisma.user.findMany).mockResolvedValue([]);
  });

  async function list() {
    const res = makeRes();
    await pdfFiguresController.listFigures(makeReq(), res, next);
    expect(next).not.toHaveBeenCalled();
    return (res.json as any).mock.calls[0][0].data.figures[0];
  }

  it('returns the stored short alt as alt, and the long description from the edit (the reload bug)', async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([figureWithAlt(LONG)] as any);
    vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([
      { elementRef: '10-0', editedById: 'user-1', editedAt: new Date(), newAlt: LONG, longDescription: LONG, shortAlt: SHORT },
    ] as any);
    const f = await list();
    expect(f.alt).toBe(SHORT);
    expect(f.shortAlt).toBe(SHORT);
    expect(f.pdfAlt).toBe(LONG);
    expect(f.longDescription).toBe(LONG);
    expect(f.longDescriptionSource).toBe('edit');
    expect(f.altIsLongDescription).toBe(true);
  });

  it("falls back to the AI's long description, with no short alt", async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([figureWithAlt(LONG, [42])] as any);
    vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([]);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueFingerprint: 'C:figure_p5_mc42:5', extendedAlt: LONG, requiresManualReview: false, manualReviewCompletedAt: null },
    ] as any);
    const res = makeRes();
    await pdfFiguresController.listFigures(makeReq({ job: { id: 'job-1', output: { auditReport: { issues: [{ code: 'C', element: 'figure_p5_mc42', pageNumber: 5 }] } } } }), res, next);
    const f = (res.json as any).mock.calls[0][0].data.figures[0];
    expect(f.alt).toBe(LONG);
    expect(f.shortAlt).toBeNull();
    expect(f.longDescriptionSource).toBe('ai');
    expect(f.altIsLongDescription).toBe(true);
  });

  it('ignores a stale edit once /Alt has changed since', async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([figureWithAlt('A different alt written later')] as any);
    vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([
      { elementRef: '10-0', editedById: 'user-1', editedAt: new Date(), newAlt: LONG, longDescription: LONG, shortAlt: SHORT },
    ] as any);
    const f = await list();
    expect(f.alt).toBe('A different alt written later');
    expect(f.shortAlt).toBeNull();
    expect(f.longDescription).toBeNull();
    expect(f.altIsLongDescription).toBe(false);
  });

  it('reports a plain alt edit (no long description) as it is', async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([figureWithAlt(SHORT)] as any);
    vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([
      { elementRef: '10-0', editedById: 'user-1', editedAt: new Date(), newAlt: SHORT, longDescription: null, shortAlt: SHORT },
    ] as any);
    const f = await list();
    expect(f.alt).toBe(SHORT);
    expect(f.shortAlt).toBeNull();
    expect(f.longDescription).toBeNull();
    expect(f.altIsLongDescription).toBe(false);
  });
});

describe('PdfFiguresController.updateFigureShortAlt (database only)', () => {
  let next: NextFunction;
  beforeEach(() => {
    vi.clearAllMocks();
    next = vi.fn();
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([]);
    vi.mocked(prisma.figureAltEdit.create).mockResolvedValue({ editedAt: new Date('2026-12-13T00:00:00Z') } as any);
  });

  it('stores the short alt without writing the PDF or taking the remediation lock', async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([figureWithAlt(LONG)] as any);
    vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([
      { elementRef: '10-0', editedById: 'user-2', editedAt: new Date(), newAlt: LONG, longDescription: LONG, shortAlt: null },
    ] as any);
    const res = makeRes();
    await pdfFiguresController.updateFigureShortAlt(makeReq({ body: { shortAlt: `  ${SHORT} ` } }), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(prisma.figureAltEdit.create).toHaveBeenCalledWith({
      data: { jobId: 'job-1', elementRef: '10-0', pageNumber: 5, oldAlt: LONG, newAlt: LONG, longDescription: LONG, shortAlt: SHORT, editedById: 'user-1' },
    });
    expect(writeFigureAlt).not.toHaveBeenCalled();
    expect(fileStorageService.saveRemediatedFile).not.toHaveBeenCalled();
    expect(remediationCycleLockService.acquireLock).not.toHaveBeenCalled();
    expect(prisma.job.update).not.toHaveBeenCalled();
    expect((res.json as any).mock.calls[0][0].data).toMatchObject({ ref: '10-0', shortAlt: SHORT, longDescription: LONG, pdfWritten: false });
  });

  it("works for an AI long description applied as /Alt", async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([figureWithAlt(LONG, [42])] as any);
    vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([]);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([
      { issueFingerprint: 'C:figure_p5_mc42:5', extendedAlt: LONG, requiresManualReview: false, manualReviewCompletedAt: null },
    ] as any);
    const req = makeReq({
      body: { shortAlt: SHORT },
      job: { id: 'job-1', output: { auditReport: { issues: [{ code: 'C', element: 'figure_p5_mc42', pageNumber: 5 }] } } },
    });
    await pdfFiguresController.updateFigureShortAlt(req, makeRes(), next);
    expect(next).not.toHaveBeenCalled();
    expect(prisma.figureAltEdit.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ longDescription: LONG, shortAlt: SHORT }) }));
  });

  it('refuses (409) when /Alt is no longer the stored long description', async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([figureWithAlt('Changed since')] as any);
    vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([
      { elementRef: '10-0', editedById: 'user-2', editedAt: new Date(), newAlt: LONG, longDescription: LONG, shortAlt: null },
    ] as any);
    await pdfFiguresController.updateFigureShortAlt(makeReq({ body: { shortAlt: SHORT } }), makeRes(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'ALT_NOT_LONG_DESCRIPTION' }));
    expect(prisma.figureAltEdit.create).not.toHaveBeenCalled();
  });

  it('refuses (409) a figure with no long description at all', async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([figureWithAlt(SHORT)] as any);
    vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([]);
    await pdfFiguresController.updateFigureShortAlt(makeReq({ body: { shortAlt: SHORT } }), makeRes(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
  });

  it.each([
    ['empty', '   '],
    ['generic', 'figure'],
    ['too long', 'x'.repeat(126)],
  ])('rejects a %s short alt before loading the PDF', async (_what, shortAlt) => {
    await pdfFiguresController.updateFigureShortAlt(makeReq({ body: { shortAlt } }), makeRes(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    expect(listFiguresInDoc).not.toHaveBeenCalled();
  });

  it('rejects a short alt identical to the long description', async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([figureWithAlt('Two bars side by side')] as any);
    vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([
      { elementRef: '10-0', editedById: 'user-2', editedAt: new Date(), newAlt: 'Two bars side by side', longDescription: 'Two bars side by side', shortAlt: null },
    ] as any);
    await pdfFiguresController.updateFigureShortAlt(makeReq({ body: { shortAlt: 'Two bars side by side' } }), makeRes(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });

  it('404s a ref that is not a figure in the current PDF', async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([]);
    await pdfFiguresController.updateFigureShortAlt(makeReq({ body: { shortAlt: SHORT } }), makeRes(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }));
  });

  it('refuses (409) a short-alt write while Auto Mode holds the job lock', async () => {
    vi.mocked(listFiguresInDoc).mockReturnValue([figureWithAlt(LONG)] as any);
    vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([
      { elementRef: '10-0', editedById: 'user-2', editedAt: new Date(), newAlt: LONG, longDescription: LONG, shortAlt: null },
    ] as any);
    vi.mocked(assertNotLocked).mockRejectedValueOnce(
      AppError.conflict("Another remediation cycle (source: auto_loop) currently holds this job's lock.", 'REMEDIATION_CYCLE_LOCK_HELD'),
    );

    await pdfFiguresController.updateFigureShortAlt(makeReq({ body: { shortAlt: SHORT } }), makeRes(), next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'REMEDIATION_CYCLE_LOCK_HELD' }));
    expect(prisma.figureAltEdit.create).not.toHaveBeenCalled();
  });
});
