/**
 * D7: "Mark reviewed" on an ALT-TEXT-REVIEW-PENDING issue from an audit that
 * predates the figure's decision (an alt edit already decided it 'edited')
 * leaves that decision standing, and undoing the Mark reviewed does not
 * reopen it. Runs the real store against an in-memory table. Every id and
 * value here is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response, NextFunction } from 'express';

const db = vi.hoisted(() => {
  type Row = Record<string, any>;
  const tables: Record<string, Row[]> = { figureImageClassification: [], aiAnalysis: [], user: [] };
  let nextId = 1;
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'jobId_imageId') return row.jobId === cond.jobId && row.imageId === cond.imageId;
      if (key === 'jobId_issueId') return row.jobId === cond.jobId && row.issueId === cond.issueId;
      if (cond && typeof cond === 'object' && 'not' in cond) return (row[key] ?? null) !== cond.not;
      if (cond && typeof cond === 'object' && 'in' in cond) return cond.in.includes(row[key]);
      return (row[key] ?? null) === cond;
    });
  const table = (name: string) => ({
    findMany: async ({ where }: Row = {}) => tables[name].filter((r) => matches(r, where)),
    findUnique: async ({ where }: Row) => tables[name].find((r) => matches(r, where)) ?? null,
    findFirst: async ({ where }: Row = {}) => tables[name].find((r) => matches(r, where)) ?? null,
    create: async ({ data }: Row) => {
      const row = { id: `row-${nextId++}`, ...data };
      tables[name].push(row);
      return row;
    },
    update: async ({ where, data }: Row) => {
      const found = tables[name].find((r) => matches(r, where));
      if (!found) throw new Error('no row');
      return Object.assign(found, data);
    },
    upsert: async ({ where, create, update }: Row) => {
      const found = tables[name].find((r) => matches(r, where));
      if (found) return Object.assign(found, update);
      const row = { id: `row-${nextId++}`, ...create };
      tables[name].push(row);
      return row;
    },
    updateMany: async ({ where, data }: Row) => {
      const found = tables[name].filter((r) => matches(r, where));
      for (const row of found) Object.assign(row, data);
      return { count: found.length };
    },
  });
  return {
    tables,
    client: { figureImageClassification: table('figureImageClassification'), aiAnalysis: table('aiAnalysis'), user: table('user') },
  };
});
vi.mock('../../../src/lib/prisma', () => ({ default: db.client }));
vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../src/services/pdf/remediation-cycle-lock.service', () => ({
  remediationCycleLockService: { acquireLock: vi.fn(), releaseLock: vi.fn() },
  assertNotLocked: vi.fn().mockResolvedValue(undefined),
}));

import { pdfAiAnalysisController } from '../../../src/controllers/pdf-ai-analysis.controller';
import { ALT_TEXT_REVIEW_PENDING_CODE, recordFigureReviewOpened, recordFigureReviewDecision } from '../../../src/services/pdf/figure-image-classification-store';
import type { AuditIssue } from '../../../src/services/audit/base-audit.service';

const PENDING_ISSUE = {
  id: 'issue-1', code: ALT_TEXT_REVIEW_PENDING_CODE, element: 'img_p3_1', pageNumber: 3,
  message: 'Synthetic finding', severity: 'minor', source: 'pdf-alttext',
} as unknown as AuditIssue;

function makeRes(): Response {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res as Response;
}

function makeReq(body: Record<string, unknown> = {}): Request {
  return {
    params: { issueId: 'issue-1' },
    body,
    user: { id: 'user-1', tenantId: 'tenant-1' },
    job: { id: 'job-1', output: { auditReport: { issues: [PENDING_ISSUE] } } },
  } as unknown as Request;
}

const reviewBody = { decision: 'acknowledged', reason: 'Synthetic review note' };
const figure = () => db.tables.figureImageClassification.find((r) => r.imageId === 'img_p3_1')!;

describe('Mark reviewed on a stale pending issue (D7)', () => {
  let next: NextFunction;

  beforeEach(async () => {
    for (const name of Object.keys(db.tables)) db.tables[name] = [];
    next = vi.fn();
    await recordFigureReviewOpened('job-1', 'img_p3_1', 'PARTIAL_REGION');
  });

  it("keeps an 'edited' decision, and undo does not reopen it", async () => {
    // The alt edit decided it; the audit report still holds the pending issue.
    await recordFigureReviewDecision('job-1', 'img_p3_1', 'edited', 'user-2');

    const markRes = makeRes();
    await pdfAiAnalysisController.markReviewed(makeReq(reviewBody), markRes, next);

    expect(next).not.toHaveBeenCalled();
    expect(markRes.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(figure()).toMatchObject({ reviewDecision: 'edited', reviewDecidedBy: 'user-2' });
    expect(db.tables.aiAnalysis[0]).toMatchObject({ reviewDecision: 'acknowledged', reviewedBy: 'user-1' });

    const undoRes = makeRes();
    await pdfAiAnalysisController.unmarkReviewed(makeReq(), undoRes, next);

    expect(next).not.toHaveBeenCalled();
    expect(undoRes.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    expect(db.tables.aiAnalysis[0].reviewedAt).toBeNull();
    expect(figure()).toMatchObject({ reviewDecision: 'edited', reviewDecidedBy: 'user-2' });
  });

  it("decides an open review 'kept', and undo reopens it", async () => {
    await pdfAiAnalysisController.markReviewed(makeReq(reviewBody), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(figure()).toMatchObject({ reviewDecision: 'kept', reviewDecidedBy: 'user-1' });

    await pdfAiAnalysisController.unmarkReviewed(makeReq(), makeRes(), next);

    expect(next).not.toHaveBeenCalled();
    expect(figure()).toMatchObject({ reviewDecision: null, reviewDecidedBy: null });
  });
});
