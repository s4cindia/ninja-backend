/**
 * Three tables inside paragraphs, none with a page of its own: the audit
 * reports three issues (the de-duplication key includes the element), and
 * one apply round fixes all three. Before, the three shared one key (no
 * page, same message, same location) and the audit kept one of them, so
 * Auto Mode fixed one table per round.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PDFDocument, PDFName, PDFDict, PDFRef } from 'pdf-lib';

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: { findUnique: vi.fn(), update: vi.fn() },
    aiAnalysis: { findMany: vi.fn(), update: vi.fn() },
  },
}));
vi.mock('../../../../src/services/storage/file-storage.service');
vi.mock('../../../../src/services/pdf/pdf-modifier.service');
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
import { computeStuckSuggestionTypes } from '../../../../src/services/pdf/remediation-cycle-history.service';
import { pdfTableInParagraphValidator } from '../../../../src/services/pdf/validators/pdf-table-in-paragraph.validator';
import { findTablesInParagraphs } from '../../../../src/services/pdf/table-in-paragraph';
import { BaseAuditService } from '../../../../src/services/audit/base-audit.service';
import type { AuditIssue, AuditReport } from '../../../../src/services/audit/base-audit.service';

/** The audit's own de-duplication (BaseAuditService.deduplicateIssues, protected), nothing else. */
class Dedupe extends BaseAuditService<null, AuditIssue[]> {
  protected async parse(): Promise<null> { return null; }
  protected async validate(): Promise<AuditIssue[]> { return []; }
  protected async generateReport(): Promise<AuditReport> { throw new Error('not used'); }
  run(issues: AuditIssue[]): AuditIssue[] { return this.deduplicateIssues(issues); }
}

function el(doc: PDFDocument, s: string, parent: PDFRef, extra: Record<string, unknown> = {}): { ref: PDFRef; dict: PDFDict } {
  const dict = doc.context.obj({ Type: 'StructElem', S: s, P: parent, ...extra }) as PDFDict;
  return { ref: doc.context.register(dict), dict };
}

/** Root > Document > three Sects, each holding a P wrapper around one Table. No wrapper or table has a /Pg. */
async function build(): Promise<{ doc: PDFDocument; sects: PDFDict[]; tables: PDFRef[] }> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 400]);
  const rootDict = doc.context.obj({ Type: 'StructTreeRoot' }) as PDFDict;
  const rootRef = doc.context.register(rootDict);
  doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
  const document = el(doc, 'Document', rootRef);
  rootDict.set(PDFName.of('K'), doc.context.obj([document.ref]));
  const sects: PDFDict[] = [];
  const tables: PDFRef[] = [];
  const sectRefs: PDFRef[] = [];
  for (let i = 0; i < 3; i++) {
    const sect = el(doc, 'Sect', document.ref);
    const wrapper = el(doc, 'P', sect.ref);
    const table = el(doc, 'Table', wrapper.ref);
    const tr = el(doc, 'TR', table.ref);
    const td = el(doc, 'TD', tr.ref, { Pg: page.ref, K: i });
    table.dict.set(PDFName.of('K'), doc.context.obj([tr.ref]));
    tr.dict.set(PDFName.of('K'), doc.context.obj([td.ref]));
    wrapper.dict.set(PDFName.of('K'), doc.context.obj([table.ref]));
    sect.dict.set(PDFName.of('K'), doc.context.obj([wrapper.ref]));
    sects.push(sect.dict);
    sectRefs.push(sect.ref);
    tables.push(table.ref);
  }
  document.dict.set(PDFName.of('K'), doc.context.obj(sectRefs));
  return { doc, sects, tables };
}

describe('tables inside paragraphs with no page: one issue each, all fixed in one round', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(computeStuckSuggestionTypes).mockResolvedValue([]);
  });

  it('the audit keeps 3 issues, and one apply round fixes all 3', async () => {
    const { doc, sects, tables } = await build();

    const { issues: found } = await pdfTableInParagraphValidator.validate({ pdfLibDoc: doc } as any);
    expect(found).toHaveLength(3);
    // The shape that collapsed: no page, one location, one message.
    expect(new Set(found.map((i) => JSON.stringify([i.pageNumber ?? null, i.location, i.message]))).size).toBe(1);
    expect(found.every((i) => i.code === 'TABLE-IN-PARAGRAPH')).toBe(true);

    const issues = new Dedupe().run(found);
    expect(issues).toHaveLength(3);

    vi.mocked(prisma.job.findUnique).mockResolvedValue({
      id: 'job-1',
      output: { fileName: 'doc.pdf', auditReport: { issues } },
    } as any);
    vi.mocked(prisma.aiAnalysis.findMany).mockResolvedValue(
      issues.map((i) => ({ issueId: i.id, suggestionType: 'table-in-paragraph-fix' })) as any,
    );
    vi.mocked(fileStorageService.getRemediatedFile).mockResolvedValue(Buffer.from('pdf'));
    vi.mocked(pdfModifierService.loadPDF).mockResolvedValue(doc as any);
    vi.mocked(pdfModifierService.savePDF).mockResolvedValue(Buffer.from('modified-pdf'));
    vi.mocked(fileStorageService.saveRemediatedFile).mockResolvedValue('s3://remediated/doc.pdf');

    const result = await aiAnalysisService.applyApprovedSuggestions('job-1', 1, 'user-1', 'apply_all');

    expect(result).toMatchObject({ applied: 3, failed: 0 });
    expect(findTablesInParagraphs(doc)).toHaveLength(0);
    // Each table now sits directly under its own section.
    sects.forEach((sect, i) => {
      const kids = sect.get(PDFName.of('K'));
      const first = (kids as any).asArray()[0] as PDFRef;
      expect(first.objectNumber).toBe(tables[i].objectNumber);
    });
  });
});
