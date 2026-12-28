/**
 * A drawn Figure (no image: the struct-tree audit) whose long description
 * was drafted, from its labels, gets ALT-TEXT-LONG-DESCRIPTION-MISSING with
 * the draft waiting, the same as an image Figure; the draft is stored as
 * from the labels. Every alt and description is invented.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';

const db = vi.hoisted(() => {
  type Row = Record<string, any>;
  const tables: Record<string, Row[]> = { figureImageClassification: [], aiAnalysis: [], figureAltEdit: [] };
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'jobId_imageId') return row.jobId === cond.jobId && row.imageId === cond.imageId;
      if (cond && typeof cond === 'object' && 'not' in cond) return row[key] !== cond.not && row[key] !== undefined;
      return row[key] === cond;
    });
  const table = (name: string) => ({
    findMany: async ({ where }: Row = {}) => tables[name].filter((r) => matches(r, where)),
    upsert: async ({ where, create, update }: Row) => {
      const found = tables[name].find((r) => matches(r, where));
      if (found) Object.assign(found, update);
      else tables[name].push({ ...create });
      return {};
    },
  });
  return {
    tables,
    client: {
      figureImageClassification: table('figureImageClassification'),
      aiAnalysis: table('aiAnalysis'),
      figureAltEdit: table('figureAltEdit'),
    },
  };
});
vi.mock('../../../../src/lib/prisma', () => ({ default: db.client }));

import * as aiModule from '../../../../src/services/pdf/ai-analysis.service';
import { loadFigureAltContext } from '../../../../src/services/pdf/figure-image-classification-store';
import { pdfFigureStructTreeValidator } from '../../../../src/services/pdf/validators/pdf-figure-structtree.validator';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

const recordAltTextDrafts = (...args: unknown[]) => (aiModule as any).recordAltTextDrafts(...args);

beforeEach(() => {
  for (const name of Object.keys(db.tables)) db.tables[name] = [];
});
afterEach(() => vi.restoreAllMocks());

async function drawnFigure(alt: string) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([440, 660]);
  const figure = doc.context.register(doc.context.obj({ S: PDFName.of('Figure'), Pg: page.ref, K: 7, Alt: PDFString.of(alt) }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figure] })));
  writePageContent(doc, 1, '/Figure <</MCID 7>>BDC q 1 0 0 1 220 300 cm 0 0 160 100 re f Q EMC');
  return pdfParserService.parseBuffer(Buffer.from(await doc.save()), 'drawn.pdf');
}

describe('a drawn Figure with a label-built long description waiting', () => {
  it('is MISSING with the draft waiting, and the draft is stored as from the labels', async () => {
    const parsed = await drawnFigure('A hub joined to four points.');
    await recordAltTextDrafts('job-1', { element: 'figure_p1_mc7' }, {
      suggestionType: 'alt-text-grounded-text-only',
      value: 'A hub joined to four points.',
      extendedAlt: 'Centre: Hub. Around it, clockwise from the top: North; East; South; West.',
      longDescriptionSource: 'labels',
    });

    const result = await (pdfFigureStructTreeValidator as any).validate(parsed, await loadFigureAltContext('job-1'));

    const missing = result.issues.filter((i: AuditIssue) => i.code === 'ALT-TEXT-LONG-DESCRIPTION-MISSING');
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ element: 'figure_p1_mc7', pageNumber: 1, severity: 'minor', category: 'alt-text' });
    expect(missing[0].message).toContain('waiting in the Figures panel');
    expect(result.issues.filter((i: AuditIssue) => i.code === 'ALT-TEXT-LONG-DESCRIPTION-NEEDED')).toEqual([]);
    expect(db.tables.figureImageClassification[0]).toMatchObject({ imageId: 'figure_p1_mc7', draftLongDescriptionSource: 'labels' });
  });

  it('closes once /Alt holds the drafted long description', async () => {
    const long = 'Centre: Hub. Around it, clockwise from the top: North; East; South; West.';
    const parsed = await drawnFigure(long);
    await recordAltTextDrafts('job-1', { element: 'figure_p1_mc7' }, {
      suggestionType: 'alt-text-grounded-text-only', value: 'A hub joined to four points.', extendedAlt: long, longDescriptionSource: 'labels',
    });

    const result = await (pdfFigureStructTreeValidator as any).validate(parsed, await loadFigureAltContext('job-1'));

    expect(result.issues.filter((i: AuditIssue) => i.code === 'ALT-TEXT-LONG-DESCRIPTION-MISSING')).toEqual([]);
  });

  it('a model-drafted long description is stored as from the model', async () => {
    await recordAltTextDrafts('job-1', { element: 'figure_p1_mc7' }, { suggestionType: 'alt-text', value: 'A loop.', extendedAlt: 'Four shapes in a loop.' });

    expect(db.tables.figureImageClassification[0].draftLongDescriptionSource).toBe('model');
  });

  it('is not raised for a drawn Figure with no draft and no stored type', async () => {
    const parsed = await drawnFigure('Three boxes joined by arrows.');

    const result = await (pdfFigureStructTreeValidator as any).validate(parsed, await loadFigureAltContext('job-1'));

    expect(result.issues.filter((i: AuditIssue) => i.code === 'ALT-TEXT-LONG-DESCRIPTION-MISSING')).toEqual([]);
  });
});
