/**
 * issue.id is a per-audit counter, so after a re-audit a different finding
 * can take the id an earlier finding's suggestion row still sits under.
 * analyzeJob then updates that row in place. Every field it writes must be
 * this finding's own: Prisma leaves a column unchanged when an update
 * passes undefined for it, so a suggestion with no value (a manual-review
 * result) used to keep the earlier finding's short alt and long
 * description, now shown under the new finding's fingerprint.
 *
 * Runs the real analyzeJob over a tiny synthetic PDF, with the suggestion
 * itself stubbed (dispatchIssue) and an in-memory AiAnalysis table that
 * applies Prisma's undefined-means-unchanged rule. Every text is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { Prisma } from '@prisma/client';

type Row = Record<string, any>;

const db = vi.hoisted(() => ({ rows: [] as Record<string, any>[], issues: [] as Record<string, any>[] }));

/** Prisma's update rule: an undefined field leaves the column as it is; DbNull/JsonNull store null. */
function applyUpdate(row: Row, data: Row): void {
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    row[key] = value === Prisma.DbNull || value === Prisma.JsonNull ? null : value;
  }
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'jobId_issueId') return row.jobId === cond.jobId && row.issueId === cond.issueId;
    if (key === 'NOT') return !matches(row, cond);
    if (cond && typeof cond === 'object' && 'notIn' in cond) return !cond.notIn.includes(row[key]);
    if (cond && typeof cond === 'object' && 'in' in cond) return cond.in.includes(row[key]);
    if (cond && typeof cond === 'object' && 'not' in cond) return row[key] !== cond.not;
    return row[key] === cond;
  });
}

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: {
      findUnique: vi.fn(async () => ({
        id: 'job-1',
        status: 'COMPLETED',
        output: { fileName: 'synthetic.pdf', auditReport: { issues: db.issues } },
      })),
      update: vi.fn(async () => ({})),
    },
    tenant: { findUnique: vi.fn(async () => null) },
    aiAnalysis: {
      findUnique: vi.fn(async ({ where }: Row) => db.rows.find((r) => matches(r, where)) ?? null),
      findFirst: vi.fn(async ({ where }: Row) => db.rows.find((r) => matches(r, where)) ?? null),
      findMany: vi.fn(async ({ where }: Row = {}) => db.rows.filter((r) => matches(r, where ?? {}))),
      upsert: vi.fn(async ({ where, create, update }: Row) => {
        const found = db.rows.find((r) => matches(r, where));
        if (found) applyUpdate(found, update);
        else {
          const row: Row = {};
          applyUpdate(row, create);
          db.rows.push(row);
        }
        return {};
      }),
      deleteMany: vi.fn(async ({ where }: Row) => {
        const before = db.rows.length;
        db.rows = db.rows.filter((r) => !matches(r, where));
        return { count: before - db.rows.length };
      }),
    },
    figureImageClassification: {
      upsert: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 0 })),
      findMany: vi.fn(async () => []),
    },
  },
}));

const storage = vi.hoisted(() => ({ pdf: Buffer.alloc(0) }));
vi.mock('../../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: {
    getRemediatedFile: vi.fn(async () => null),
    getFile: vi.fn(async () => storage.pdf),
  },
}));

import { aiAnalysisService, buildIssueFingerprint } from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const svc = aiAnalysisService as any;

/** The earlier finding: a figure on page 3, drafted with a short alt and a long description. */
const EARLIER: AuditIssue = {
  id: 'pdf-alttext-7', source: 'pdf-alttext', severity: 'serious', code: 'MATTERHORN-13-001',
  message: 'Figure has no alt text', pageNumber: 3, element: 'figure_p3_mc4',
};

/** The later finding that took the same id after a re-audit: a quality issue on another figure, page 5. */
const LATER: AuditIssue = {
  id: 'pdf-alttext-7', source: 'pdf-alttext', severity: 'moderate', code: 'ALT-TEXT-QUALITY',
  message: 'Image has alt text quality issues', pageNumber: 5, element: 'img_p5_0_Im0',
  boundingBox: { x: 40, y: 60, width: 200, height: 120, pageWidth: 400, pageHeight: 600 },
};

/** What the earlier finding's drafting left in the table: approved by Auto Mode, with a guard-rejection history. */
function earlierRow(): Row {
  return {
    jobId: 'job-1',
    issueId: EARLIER.id,
    issueFingerprint: buildIssueFingerprint(EARLIER),
    suggestionType: 'alt-text',
    value: 'A ring of four coloured squares.',
    extendedAlt: 'Red, green, blue and yellow squares in a ring, each joined to the next.',
    guidance: 'This diagram requires a subject matter expert to write an accurate description.',
    confidence: 0.8,
    rationale: 'r',
    model: 'gemini-flash',
    applyMode: 'guidance-only',
    status: 'approved',
    approvedBy: 'auto-mode',
    requiresManualReview: true,
    failedAttempts: 0,
    lastErrorReason: null,
    appliedAt: null,
    appliedButUnresolved: false,
    manualReviewCompletedAt: null,
    rejectedBaselineHistory: [{ alt: 'A shape.', groundingText: 'Square', rejectedAt: '2026-01-01T00:00:00.000Z' }],
  };
}

async function syntheticPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([400, 600]);
  return Buffer.from(await doc.save());
}

describe('a reused issue id: the later finding\'s row holds only its own fields', () => {
  beforeEach(async () => {
    storage.pdf = await syntheticPdf();
    db.issues = [LATER];
    db.rows = [earlierRow()];
  });
  afterEach(() => vi.restoreAllMocks());

  it('a manual-review result with no draft clears the earlier figure\'s short alt and long description', async () => {
    // The improvement step's answer for a figure it judges too complex to rewrite.
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue({
      suggestionType: 'alt-text-improvement',
      guidance: 'This diagram requires a subject matter expert to write an accurate description.',
      confidence: 0,
      rationale: 'Image classified as diagram (complex)',
      model: 'gemini-flash',
      applyMode: 'guidance-only',
      requiresManualReview: true,
    });

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    expect(db.rows).toHaveLength(1);
    const row = db.rows[0];
    expect(row.issueFingerprint).toBe(buildIssueFingerprint(LATER));
    expect(row.requiresManualReview).toBe(true);
    // The card's "Short alt text" and "Long description" boxes: nothing of the earlier figure's.
    expect(row.value).toBeNull();
    expect(row.extendedAlt).toBeNull();
  });

  it('drops the earlier finding\'s approver and guard-rejection history', async () => {
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue({
      suggestionType: 'alt-text-improvement',
      value: 'Two overlapping circles.',
      confidence: 0.7,
      rationale: 'r',
      model: 'gemini-flash',
      applyMode: 'guidance-only',
    });

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    const row = db.rows[0];
    expect(row.value).toBe('Two overlapping circles.');
    expect(row.extendedAlt).toBeNull();
    expect(row.guidance).toBeNull();
    expect(row.status).toBe('pending');
    expect(row.approvedBy).toBeNull();
    expect(row.rejectedBaselineHistory).toBeNull();
  });

  it('keeps a row\'s own history and approver while its finding is unchanged', async () => {
    // Same finding, same id: an applied short alt still detected, carried forward.
    db.issues = [EARLIER];
    db.rows = [{ ...earlierRow(), status: 'applied', applyMode: 'apply-to-pdf', appliedAt: new Date('2026-01-02') }];
    vi.spyOn(svc, 'dispatchIssue').mockResolvedValue({
      suggestionType: 'alt-text',
      value: 'A ring of four coloured squares.',
      confidence: 0.8,
      rationale: 'r',
      model: 'gemini-flash',
      applyMode: 'apply-to-pdf',
    });

    await aiAnalysisService.analyzeJob('job-1', 'tenant-1');

    const row = db.rows[0];
    expect(row.status).toBe('applied');
    expect(row.approvedBy).toBe('auto-mode');
    expect(row.rejectedBaselineHistory).toEqual(earlierRow().rejectedBaselineHistory);
    // This round's own suggestion carries no long description, so none is shown.
    expect(row.extendedAlt).toBeNull();
  });
});
