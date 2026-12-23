/**
 * Re-audit runs the audit as `${jobId}-reaudit` (the report's own id), but the
 * state the audit reads -- the job's heading plan and its figure
 * classifications, long-description drafts and flags -- is only ever stored
 * under the job's own id. Read under the suffixed id it was empty, so the
 * findings it keeps open (a long description still needed) were reported
 * resolved. The audit now reads that state under contextJobId, which re-audit
 * sets to the real job id. The database is mocked; all content is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';

const db = vi.hoisted(() => {
  const state = {
    classifications: [] as Array<Record<string, unknown>>,
    jobs: new Map<string, Record<string, unknown>>(),
  };
  const client = {
    job: {
      findUnique: async ({ where }: any) => state.jobs.get(where.id) ?? null,
      update: async () => ({}),
    },
    aiAnalysis: {
      updateMany: async () => ({ count: 0 }),
      findMany: async () => [],
    },
    figureAltEdit: { findMany: async () => [] },
    figureImageClassification: {
      findMany: async ({ where }: any) => state.classifications.filter((r) => r.jobId === where.jobId),
    },
  };
  return { state, client };
});
vi.mock('../../../../src/lib/prisma', () => ({ default: db.client }));
vi.mock('../../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: { saveRemediatedFile: async () => '/remediated.pdf' },
}));

import prisma from '../../../../src/lib/prisma';
import { pdfReauditService } from '../../../../src/services/pdf/pdf-reaudit.service';
import { pdfAuditService } from '../../../../src/services/pdf/pdf-audit.service';
import { veraPdfService } from '../../../../src/services/pdf/verapdf.service';
import { pdfa11yService } from '../../../../src/services/pdf/pdfa11y.service';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { pdfFigureStructTreeValidator } from '../../../../src/services/pdf/validators/pdf-figure-structtree.validator';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import { HEADING_PLAN_VERSION } from '../../../../src/services/pdf/heading-plan';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const svc = pdfAuditService as any;
const JOB = 'job-1';
const PLAN = { version: HEADING_PLAN_VERSION, openers: [], sizeLevels: [] };
const NEEDED = 'ALT-TEXT-LONG-DESCRIPTION-NEEDED';

/** A tagged page with one drawn Figure (MCID 7) whose short alt went in without its long description. */
async function drawnFigurePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([440, 660]);
  const figure = doc.context.register(doc.context.obj({
    S: PDFName.of('Figure'), Pg: page.ref, K: 7, Alt: PDFString.of('Three boxes joined by arrows.'),
  }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figure] })));
  writePageContent(doc, 1, '/Figure <</MCID 7>>BDC q 1 0 0 1 220 300 cm 0 0 160 100 re f Q EMC');
  return Buffer.from(await doc.save());
}

/**
 * Runs the real runAuditFromBuffer with parsing done by the PDF parser, and
 * validation narrowed to the struct-tree Figure validator fed the context the
 * audit itself loaded. Returns what validate() was given.
 */
function auditThroughStructTreeValidator(): { seen: { headingPlan?: unknown; figureAltContext?: any } } {
  const seen: { headingPlan?: unknown; figureAltContext?: any } = {};
  vi.spyOn(veraPdfService, 'isAvailable').mockReturnValue(false);
  vi.spyOn(pdfa11yService, 'isAvailable').mockReturnValue(false);
  vi.spyOn(svc, 'parseBuffer').mockImplementation(async (buffer: any, fileName: any) => ({
    isTagged: true, pages: [], parsedPdf: await pdfParserService.parseBuffer(buffer, fileName),
  }));
  vi.spyOn(svc, 'validate').mockImplementation(async (...args: any[]) => {
    const [parseResult, , , , , , , headingPlan, figureAltContext] = args;
    seen.headingPlan = headingPlan;
    seen.figureAltContext = figureAltContext;
    const result = await (pdfFigureStructTreeValidator as any).validate(parseResult.parsedPdf, figureAltContext);
    return { issues: result.issues };
  });
  vi.spyOn(svc, 'generateReport').mockImplementation(async (validation: any, jobId: any, fileName: any) => ({
    jobId, fileName, issues: validation.issues, summary: { critical: 0, serious: 0, moderate: 0, minor: 0, total: validation.issues.length }, score: 0,
  }));
  return { seen };
}

beforeEach(() => {
  db.state.classifications = [];
  db.state.jobs = new Map();
});
afterEach(() => vi.restoreAllMocks());

describe('re-audit reads the job\'s stored state under the real job id', () => {
  it('passes the real job id as the audit\'s context job id', async () => {
    db.state.jobs.set(JOB, { id: JOB, output: { auditReport: { jobId: JOB, issues: [] } } });
    const run = vi.spyOn(pdfAuditService, 'runAuditFromBuffer').mockResolvedValue({ jobId: `${JOB}-reaudit`, issues: [] } as any);

    await pdfReauditService.reauditAndCompare(JOB, Buffer.from('x'), 'doc.pdf');

    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][1]).toBe(`${JOB}-reaudit`); // the report keeps its own id
    expect(run.mock.calls[0][11]).toBe(JOB);
  });

  it('runAuditFromBuffer loads the figure context and heading plan under contextJobId, and its own id without one', async () => {
    const findUnique = vi.spyOn(prisma.job, 'findUnique');
    const findMany = vi.spyOn(prisma.figureImageClassification, 'findMany');
    auditThroughStructTreeValidator();
    const pdf = await drawnFigurePdf();
    const args = [undefined, undefined, undefined, undefined, undefined, undefined, true] as const;

    const report = await pdfAuditService.runAuditFromBuffer(pdf, `${JOB}-reaudit`, 'doc.pdf', 'comprehensive', ...args, JOB);
    expect(report.jobId).toBe(`${JOB}-reaudit`);
    expect(findUnique.mock.calls.map((c: any) => c[0].where.id)).toEqual([JOB]);
    expect(findMany.mock.calls.map((c: any) => c[0].where.jobId)).toEqual([JOB]);

    findUnique.mockClear();
    findMany.mockClear();
    await pdfAuditService.runAuditFromBuffer(pdf, JOB, 'doc.pdf', 'comprehensive');
    expect(findUnique.mock.calls.map((c: any) => c[0].where.id)).toEqual([JOB]);
    expect(findMany.mock.calls.map((c: any) => c[0].where.jobId)).toEqual([JOB]);
  });

  it('gives the re-audit the heading plan stored for the real job', async () => {
    db.state.jobs.set(JOB, { id: JOB, headingPlan: PLAN, output: { auditReport: { jobId: JOB, issues: [] } } });
    const { seen } = auditThroughStructTreeValidator();

    await pdfReauditService.reauditAndCompare(JOB, await drawnFigurePdf(), 'doc.pdf');

    expect(seen.headingPlan).toEqual(PLAN);
  });

  it('keeps a long description still needed open through re-audit, rather than reporting it resolved', async () => {
    // Stored by AI analysis under the job's own id: the short alt went in without its long description.
    db.state.classifications.push({ jobId: JOB, imageId: 'figure_p1_mc7', type: 'diagram', draftLongDescription: null, longDescriptionNeeded: true });
    const pdf = await drawnFigurePdf();
    const { seen } = auditThroughStructTreeValidator();
    // The job's own audit raised it.
    const original = await pdfAuditService.runAuditFromBuffer(pdf, JOB, 'doc.pdf', 'comprehensive');
    const neededIssues = original.issues.filter((i: AuditIssue) => i.code === NEEDED);
    expect(neededIssues).toHaveLength(1);
    db.state.jobs.set(JOB, { id: JOB, output: { auditReport: { jobId: JOB, issues: neededIssues } } });

    const result = await pdfReauditService.reauditAndCompare(JOB, pdf, 'doc.pdf');

    expect(result.comparison.resolved.map((i: AuditIssue) => i.code)).not.toContain(NEEDED);
    expect(result.comparison.remaining.map((i: AuditIssue) => i.code)).toContain(NEEDED);
    expect(seen.figureAltContext.longDescriptionNeeded.has('figure_p1_mc7')).toBe(true);
  });
});
