/**
 * D7 endpoints: the Figures list's review state and orphan list, PUT
 * .../figure-reviews/:imageId/decision, the alt editor recording 'applied'
 * or 'edited', and Mark reviewed on ALT-TEXT-REVIEW-PENDING recording
 * 'kept'. The PDF load and the struct-tree walk are mocked; every text is
 * invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response, NextFunction } from 'express';

vi.mock('../../../src/lib/prisma', () => ({
  default: {
    aiAnalysis: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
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
    getAllFigureElements: vi.fn().mockReturnValue([]),
    resolveFigureForImage: vi.fn().mockReturnValue(null),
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
vi.mock('../../../src/services/pdf/figure-image-classification-store', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  loadFigureAltDrafts: vi.fn(),
  loadFigureClassifications: vi.fn().mockResolvedValue([]),
  loadFigureReviewStates: vi.fn(),
  recordFigureReviewDecision: vi.fn().mockResolvedValue(true),
}));

import prisma from '../../../src/lib/prisma';
import { logger } from '../../../src/lib/logger';
import { assertNotLocked } from '../../../src/services/pdf/remediation-cycle-lock.service';
import { listFiguresInDoc, writeFigureAlt } from '../../../src/services/pdf/figure-review.service';
import { pdfModifierService } from '../../../src/services/pdf/pdf-modifier.service';
import {
  loadFigureAltDrafts,
  loadFigureReviewStates,
  recordFigureReviewDecision,
} from '../../../src/services/pdf/figure-image-classification-store';
import { pdfFiguresController } from '../../../src/controllers/pdf-figures.controller';
import { pdfAiAnalysisController } from '../../../src/controllers/pdf-ai-analysis.controller';
import { AppError } from '../../../src/utils/app-error';

const BBOX = { x: 0, y: 0, width: 1, height: 1, pageWidth: 1, pageHeight: 1 };
/** One figure in the PDF (page 5, MCID 42); its review is stored under its MCID-form id. */
const FIGURE = { ref: '10-0', pageNumber: 5, bbox: BBOX, alt: 'A square.', caption: null, mcids: [42], ownMcids: [42] };
const OPEN = { imageId: 'figure_p5_mc42', reviewCause: 'SIBLING_LABEL', reviewOpenedAt: new Date('2026-12-20T00:00:00Z'), reviewDecision: null, reviewDecidedAt: null, reviewDecidedBy: null };
/** A review whose figure (page 9) is no longer in the PDF. */
const ORPHAN = { imageId: 'figure_p9_mc3', reviewCause: 'PARTIAL_REGION', reviewOpenedAt: new Date('2026-12-19T00:00:00Z'), reviewDecision: null, reviewDecidedAt: null, reviewDecidedBy: null };
/** One Figure shared by two image placements (MCIDs 42 and 43), each with its own review. */
const SHARED_FIGURE = { ...FIGURE, mcids: [42, 43], ownMcids: [42, 43] };
/** A Figure (/K [42 child]) with a nested Figure (/K 43): each owns one MCID; the parent's leaf MCIDs include the child's. */
const PARENT_FIGURE = { ...FIGURE, mcids: [42, 43], ownMcids: [42] };
const CHILD_FIGURE = { ...FIGURE, ref: '11-0', mcids: [43], ownMcids: [43] };
const OPEN_SECOND = { ...OPEN, imageId: 'figure_p5_mc43' };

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

let next: NextFunction;
beforeEach(() => {
  vi.clearAllMocks();
  next = vi.fn();
  vi.mocked(listFiguresInDoc).mockReturnValue([FIGURE] as any);
  vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue([] as any);
  vi.mocked(prisma.figureAltEdit.findMany).mockResolvedValue([] as any);
  vi.mocked(prisma.user.findMany).mockResolvedValue([] as any);
  vi.mocked(loadFigureAltDrafts).mockResolvedValue([{ imageId: 'figure_p5_mc42', shortAlt: 'A square beside a circle.', longDescription: null }] as any);
  vi.mocked(loadFigureReviewStates).mockResolvedValue([OPEN, ORPHAN] as any);
  vi.mocked(assertNotLocked).mockResolvedValue(undefined);
  vi.mocked(pdfModifierService.resolveFigureForImage).mockReturnValue(null);
});

describe('GET /pdf/:jobId/figures', () => {
  it('returns each figure\'s review and pending flag, and lists orphaned reviews with their page', async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([
      OPEN, ORPHAN,
      { ...ORPHAN, imageId: 'figure_p8_mc1', reviewDecision: 'dismissed', reviewDecidedBy: 'user-2' }, // decided: not listed
    ] as any);
    vi.mocked(prisma.user.findMany).mockResolvedValue([{ id: 'user-2', firstName: 'Ana', lastName: 'Reviewer', email: 'a@example.com' }] as any);
    const res = makeRes();

    await pdfFiguresController.listFigures(makeReq(), res, next);

    expect(next).not.toHaveBeenCalled();
    const { figures, orphanedReviews } = (res.json as any).mock.calls[0][0].data;
    expect(figures[0].review).toMatchObject({ imageId: 'figure_p5_mc42', cause: 'SIBLING_LABEL', pending: true, decision: null });
    expect(figures[0].flags.reviewPending).toBe(true);
    expect(orphanedReviews).toEqual([expect.objectContaining({ imageId: 'figure_p9_mc3', cause: 'PARTIAL_REGION', pageNumber: 9, pending: true })]);
  });

  it('shows a decided review with who decided it, and no pending flag', async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([{ ...OPEN, reviewDecision: 'kept', reviewDecidedAt: new Date('2026-12-21T00:00:00Z'), reviewDecidedBy: 'user-2' }] as any);
    vi.mocked(prisma.user.findMany).mockResolvedValue([{ id: 'user-2', firstName: 'Ana', lastName: 'Reviewer', email: 'a@example.com' }] as any);
    const res = makeRes();

    await pdfFiguresController.listFigures(makeReq(), res, next);

    const { figures, orphanedReviews } = (res.json as any).mock.calls[0][0].data;
    expect(figures[0].review).toMatchObject({ decision: 'kept', decidedBy: 'Ana Reviewer', pending: false });
    expect(figures[0].flags.reviewPending).toBe(false);
    expect(orphanedReviews).toEqual([]);
  });
});

describe('a Figure shared by several image placements', () => {
  beforeEach(() => {
    vi.mocked(listFiguresInDoc).mockReturnValue([SHARED_FIGURE] as any);
  });

  it('matches every placement\'s review to the Figure: none is listed as orphaned', async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([OPEN, OPEN_SECOND] as any);
    const res = makeRes();

    await pdfFiguresController.listFigures(makeReq(), res, next);

    const { figures, orphanedReviews } = (res.json as any).mock.calls[0][0].data;
    expect(figures[0].flags.reviewPending).toBe(true);
    expect(orphanedReviews).toEqual([]);
  });

  it('shows the Figure pending while any placement\'s review is open, even after the first is decided', async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([{ ...OPEN, reviewDecision: 'kept', reviewDecidedBy: 'user-2' }, OPEN_SECOND] as any);
    const res = makeRes();

    await pdfFiguresController.listFigures(makeReq(), res, next);

    const { figures, orphanedReviews } = (res.json as any).mock.calls[0][0].data;
    expect(figures[0].review).toMatchObject({ imageId: 'figure_p5_mc43', pending: true });
    expect(figures[0].flags.reviewPending).toBe(true);
    expect(orphanedReviews).toEqual([]);
  });

  it('keeps the Figure from a later placement\'s review, and decides every placement\'s open review', async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([OPEN, OPEN_SECOND] as any);
    const res = makeRes();

    await pdfFiguresController.decideFigureReview(makeReq({ params: { jobId: 'job-1', imageId: 'figure_p5_mc43' }, body: { decision: 'kept' } }), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc43', 'kept', 'user-1');
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc42', 'kept', 'user-1', { onlyIfOpen: true });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { imageId: 'figure_p5_mc43', decision: 'kept', decidedImageIds: ['figure_p5_mc43', 'figure_p5_mc42'] } });
  });

  it('refuses to dismiss a later placement\'s review while its Figure is in the PDF (409)', async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([OPEN, OPEN_SECOND] as any);

    await pdfFiguresController.decideFigureReview(makeReq({ params: { jobId: 'job-1', imageId: 'figure_p5_mc43' }, body: { decision: 'dismissed' } }), makeRes(), next);

    expect(vi.mocked(next).mock.calls[0]?.[0]).toMatchObject({ statusCode: 409, code: 'REVIEW_FIGURE_PRESENT' });
    expect(recordFigureReviewDecision).not.toHaveBeenCalled();
  });

  it('an alt edit decides every placement\'s open review', async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([OPEN, OPEN_SECOND, { ...OPEN, imageId: 'figure_p5_mc44' }] as any);
    vi.mocked(writeFigureAlt).mockReturnValue({ success: true, before: 'A square.' });
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: {} } as any);
    vi.mocked(prisma.figureAltEdit.create).mockResolvedValue({ editedAt: new Date('2026-12-22T00:00:00Z') } as any);

    await pdfFiguresController.updateFigureAlt(makeReq({ body: { alt: 'A small square to the left of a circle.' } }), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc42', 'edited', 'user-1');
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc43', 'edited', 'user-1');
    // MCID 44 is not one of this Figure's: its review is not touched.
    expect(recordFigureReviewDecision).toHaveBeenCalledTimes(2);
  });
});

describe('a Figure with a nested Figure', () => {
  beforeEach(() => {
    vi.mocked(listFiguresInDoc).mockReturnValue([PARENT_FIGURE, CHILD_FIGURE] as any);
    vi.mocked(loadFigureReviewStates).mockResolvedValue([OPEN, OPEN_SECOND] as any);
  });
  const decide = async (imageId: string) => {
    const res = makeRes();
    await pdfFiguresController.decideFigureReview(makeReq({ params: { jobId: 'job-1', imageId }, body: { decision: 'kept' } }), res, next);
    return res;
  };

  it('lists each review on the Figure that owns its MCID, none orphaned', async () => {
    const res = makeRes();
    await pdfFiguresController.listFigures(makeReq(), res, next);

    const { figures, orphanedReviews } = (res.json as any).mock.calls[0][0].data;
    expect(figures.map((f: any) => [f.ref, f.review?.imageId])).toEqual([['10-0', 'figure_p5_mc42'], ['11-0', 'figure_p5_mc43']]);
    expect(orphanedReviews).toEqual([]);
  });

  it('deciding the parent closes only its own review', async () => {
    const res = await decide('figure_p5_mc42');

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledTimes(1);
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc42', 'kept', 'user-1');
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { imageId: 'figure_p5_mc42', decision: 'kept', decidedImageIds: ['figure_p5_mc42'] } });
  });

  it('deciding the child closes only its own review', async () => {
    const res = await decide('figure_p5_mc43');

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledTimes(1);
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc43', 'kept', 'user-1');
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { imageId: 'figure_p5_mc43', decision: 'kept', decidedImageIds: ['figure_p5_mc43'] } });
  });

  it('an alt edit of the parent decides only the parent\'s review', async () => {
    vi.mocked(writeFigureAlt).mockReturnValue({ success: true, before: 'A square.' });
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: {} } as any);
    vi.mocked(prisma.figureAltEdit.create).mockResolvedValue({ editedAt: new Date('2026-12-22T00:00:00Z') } as any);

    await pdfFiguresController.updateFigureAlt(makeReq({ body: { alt: 'A small square to the left of a circle.' } }), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledTimes(1);
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc42', 'edited', 'user-1');
  });
});

describe('PUT /pdf/:jobId/figure-reviews/:imageId/decision', () => {
  const decide = async (imageId: string, decision: string) => {
    const res = makeRes();
    await pdfFiguresController.decideFigureReview(makeReq({ params: { jobId: 'job-1', imageId }, body: { decision } }), res, next);
    return res;
  };
  const errorOf = () => vi.mocked(next).mock.calls[0]?.[0] as unknown as AppError | undefined;

  it('records "kept" for a figure in the PDF, by the person deciding', async () => {
    const res = await decide('figure_p5_mc42', 'kept');

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc42', 'kept', 'user-1');
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { imageId: 'figure_p5_mc42', decision: 'kept', decidedImageIds: ['figure_p5_mc42'] } });
  });

  it('records "dismissed" for an orphaned review', async () => {
    await decide('figure_p9_mc3', 'dismissed');

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p9_mc3', 'dismissed', 'user-1');
  });

  it('refuses to dismiss a figure still in the PDF (409)', async () => {
    await decide('figure_p5_mc42', 'dismissed');

    expect(errorOf()).toMatchObject({ statusCode: 409, code: 'REVIEW_FIGURE_PRESENT' });
    expect(recordFigureReviewDecision).not.toHaveBeenCalled();
  });

  it('refuses to keep an orphan (409)', async () => {
    await decide('figure_p9_mc3', 'kept');

    expect(errorOf()).toMatchObject({ statusCode: 409, code: 'REVIEW_FIGURE_GONE' });
    expect(recordFigureReviewDecision).not.toHaveBeenCalled();
  });

  it('is 404 for a figure with no open review (none, or already decided)', async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([{ ...OPEN, reviewDecision: 'kept' }] as any);
    await decide('figure_p5_mc42', 'kept');

    expect(errorOf()).toMatchObject({ statusCode: 404 });
    expect(recordFigureReviewDecision).not.toHaveBeenCalled();
  });

  it('records nothing while a remediation cycle holds the lock', async () => {
    vi.mocked(assertNotLocked).mockRejectedValueOnce(AppError.conflict('locked', 'REMEDIATION_CYCLE_IN_PROGRESS'));
    await decide('figure_p5_mc42', 'kept');

    expect(errorOf()).toMatchObject({ statusCode: 409, code: 'REMEDIATION_CYCLE_IN_PROGRESS' });
    expect(recordFigureReviewDecision).not.toHaveBeenCalled();
  });
});

describe('PUT /pdf/:jobId/figures/:ref/alt on a figure with an open review', () => {
  beforeEach(() => {
    vi.mocked(writeFigureAlt).mockReturnValue({ success: true, before: 'A square.' });
    vi.mocked(prisma.job.findUnique).mockResolvedValue({ id: 'job-1', output: {} } as any);
    vi.mocked(prisma.figureAltEdit.create).mockResolvedValue({ editedAt: new Date('2026-12-22T00:00:00Z') } as any);
  });

  it('records "applied" when the alt written is the held draft', async () => {
    await pdfFiguresController.updateFigureAlt(makeReq({ body: { alt: 'A square beside a circle.' } }), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc42', 'applied', 'user-1');
  });

  it('records "edited" when the person writes their own', async () => {
    await pdfFiguresController.updateFigureAlt(makeReq({ body: { alt: 'A small square to the left of a circle.' } }), makeRes(), next);

    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc42', 'edited', 'user-1');
  });

  it('still reports the saved edit as a success when its decision cannot be recorded', async () => {
    vi.mocked(recordFigureReviewDecision).mockRejectedValueOnce(new Error('DB hiccup'));
    const res = makeRes();

    await pdfFiguresController.updateFigureAlt(makeReq({ body: { alt: 'A square beside a circle.' } }), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(prisma.figureAltEdit.create).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('review decision could not be recorded'));
  });

  it('records no decision for a figure with no open review', async () => {
    vi.mocked(loadFigureReviewStates).mockResolvedValue([] as any);
    await pdfFiguresController.updateFigureAlt(makeReq({ body: { alt: 'A square beside a circle.' } }), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).not.toHaveBeenCalled();
  });
});

describe('Mark reviewed on ALT-TEXT-REVIEW-PENDING', () => {
  const markReq = (code: string) => ({
    params: { issueId: 'issue-1' },
    user: { id: 'user-1', tenantId: 'tenant-1' },
    body: { decision: 'acknowledged', reason: 'Checked; the alt text stays' },
    job: { id: 'job-1', output: { auditReport: { issues: [{ id: 'issue-1', code, pageNumber: 5, element: 'figure_p5_mc42' }] } } },
  } as unknown as Request);

  beforeEach(() => {
    vi.mocked(prisma.aiAnalysis.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.aiAnalysis.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.aiAnalysis.create).mockResolvedValue({ id: 'row-1' } as any);
  });

  it('records the figure\'s review as "kept", by the person marking it', async () => {
    const res = makeRes();
    await pdfAiAnalysisController.markReviewed(markReq('ALT-TEXT-REVIEW-PENDING'), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc42', 'kept', 'user-1', { onlyIfOpen: true });
    expect(prisma.aiAnalysis.create).toHaveBeenCalled(); // the usual review row too
  });

  it('also decides the open review of another placement sharing the Figure, but not another Figure\'s on the page', async () => {
    const shared = { figure: 'A' };
    vi.mocked(loadFigureReviewStates).mockResolvedValue([OPEN, OPEN_SECOND, { ...OPEN, imageId: 'figure_p5_mc50' }] as any);
    vi.mocked(pdfModifierService.resolveFigureForImage).mockImplementation(((_doc: unknown, id: string) =>
      (id === 'figure_p5_mc42' || id === 'figure_p5_mc43' ? shared : { figure: 'B' })) as any);

    await pdfAiAnalysisController.markReviewed(markReq('ALT-TEXT-REVIEW-PENDING'), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc42', 'kept', 'user-1', { onlyIfOpen: true });
    expect(recordFigureReviewDecision).toHaveBeenCalledWith('job-1', 'figure_p5_mc43', 'kept', 'user-1', { onlyIfOpen: true });
    expect(recordFigureReviewDecision).not.toHaveBeenCalledWith('job-1', 'figure_p5_mc50', expect.anything(), expect.anything(), expect.anything());
  });

  it('records no figure decision for another guidance-only code', async () => {
    await pdfAiAnalysisController.markReviewed(markReq('ALT-TEXT-LONG-DESCRIPTION-NEEDED'), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(recordFigureReviewDecision).not.toHaveBeenCalled();
  });
});
