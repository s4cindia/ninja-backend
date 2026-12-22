/**
 * A figure whose short alt went in without the long description it needs:
 * recorded per figure (FigureImageClassification.longDescriptionNeeded), and
 * kept open by the alt-text audit as ALT-TEXT-LONG-DESCRIPTION-NEEDED, a
 * guidance-only issue, until /Alt holds one of the job's stored long
 * descriptions or a reviewer marks it reviewed. The AI is mocked throughout;
 * every alt and description is invented.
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
      if (key === 'NOT') return !matches(row, cond as Row);
      if (cond && typeof cond === 'object' && 'notIn' in cond) return !(cond.notIn as unknown[]).includes(row[key]);
      if (cond && typeof cond === 'object' && 'in' in cond) return (cond.in as unknown[]).includes(row[key]);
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
    deleteMany: async ({ where }: Row) => {
      const before = tables[name].length;
      tables[name] = tables[name].filter((r) => !matches(r, where));
      return { count: before - tables[name].length };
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
import { aiAnalysisService, staleSuggestionPruneWhere, buildIssueFingerprint } from '../../../../src/services/pdf/ai-analysis.service';
import { geminiService } from '../../../../src/services/ai/gemini.service';
import { loadFigureAltContext } from '../../../../src/services/pdf/figure-image-classification-store';
import { pdfAltTextValidator } from '../../../../src/services/pdf/validators/pdf-alttext.validator';
import { pdfFigureStructTreeValidator } from '../../../../src/services/pdf/validators/pdf-figure-structtree.validator';
import { pdfParserService } from '../../../../src/services/pdf/pdf-parser.service';
import { writePageContent } from '../../../../src/services/pdf/pdf-content-stream-io';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import type { ImageInfo } from '../../../../src/services/pdf/image-extractor.service';

const CODE = 'ALT-TEXT-LONG-DESCRIPTION-NEEDED';
const svc = aiAnalysisService as any;
const validator = pdfAltTextValidator as any;
// Looked up at call time, so each test reports its own failure on code that lacks one.
const recordAltTextDrafts = (...args: unknown[]) => (aiModule as any).recordAltTextDrafts(...args);
const canReviewIssue = (...args: unknown[]) => (aiModule as any).canReviewIssue(...args);

const ISSUE: AuditIssue = {
  id: 'alt-1',
  source: 'pdf-alttext',
  severity: 'serious',
  code: 'MATTERHORN-13-001',
  message: 'Image has no alt text',
  pageNumber: 4,
  element: 'img_p4_0_Im0',
};

const IMAGE: ImageInfo = {
  id: 'img_p4_0_Im0',
  pageNumber: 4,
  index: 0,
  position: { x: 60, y: 100, width: 90, height: 120 },
  dimensions: { width: 90, height: 120 },
  format: 'png',
  colorSpace: 'DeviceRGB',
  bitsPerComponent: 8,
  hasAlpha: false,
  fileSizeBytes: 100,
  base64: 'ZmFrZQ==',
  mimeType: 'image/png',
};

const USAGE = { promptTokens: 10, completionTokens: 5 };

/** Mocks the drafting calls in order, each returning `data`. */
function mockDrafts(...drafts: Array<Record<string, unknown>>) {
  const spy = vi.spyOn(geminiService, 'analyzeImageWithSchema');
  for (const data of drafts) {
    spy.mockResolvedValueOnce({ data: { isDecorative: false, confidence: 0.9, rationale: 'r', ...data }, usage: USAGE, attempts: 1 } as never);
  }
  return spy;
}

/** The new issues the image path raises for `image` (with alt text) under the job's stored context. */
async function longDescriptionIssues(image: ImageInfo): Promise<AuditIssue[]> {
  const ctx = await loadFigureAltContext('job-1');
  const issues: AuditIssue[] = await validator.validateImage(image, false, { width: 440, height: 660 }, undefined, true, 1, undefined, ctx);
  return issues.filter((i) => i.code === CODE);
}

/** A diagram's short alt drafted without the long description it needs, recorded as analysis would, its row then pruned. */
async function draftDiagramWithoutLongDescription(): Promise<string> {
  vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'diagram', complexity: 'simple' });
  mockDrafts({ altText: 'A loop of four shapes.' }, { altText: 'Four shapes in a loop.' });
  const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');
  expect(res.applyMode).toBe('apply-to-pdf'); // the short alt is applied
  expect(res.extendedAlt).toBeUndefined();
  await recordAltTextDrafts('job-1', ISSUE, res);
  // Applied, the missing-alt issue resolves: the next analysis prunes the row.
  db.tables.aiAnalysis.push({ jobId: 'job-1', issueId: ISSUE.id, suggestionType: res.suggestionType, requiresManualReview: true, manualReviewCompletedAt: null });
  await db.client.aiAnalysis.deleteMany({ where: staleSuggestionPruneWhere('job-1', []) });
  expect(db.tables.aiAnalysis).toHaveLength(0);
  return res.value;
}

beforeEach(() => {
  for (const name of Object.keys(db.tables)) db.tables[name] = [];
});
afterEach(() => vi.restoreAllMocks());

describe('a figure whose short alt went in without its long description', () => {
  it('stays open for review after its row is pruned, on its figure and page', async () => {
    const appliedAlt = await draftDiagramWithoutLongDescription();

    const issues = await longDescriptionIssues({ ...IMAGE, altText: appliedAlt });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ element: 'img_p4_0_Im0', pageNumber: 4, severity: 'minor', category: 'alt-text' });
    expect(issues[0].message).toBe('Long description still needed for the Figure on page 4');
  });

  it('stays open for a drawn Figure too (the struct-tree audit)', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([440, 660]);
    const figure = doc.context.register(doc.context.obj({
      S: PDFName.of('Figure'), Pg: page.ref, K: 7, Alt: PDFString.of('Three boxes joined by arrows.'),
    }));
    doc.catalog.set(PDFName.of('StructTreeRoot'), doc.context.register(doc.context.obj({ Type: PDFName.of('StructTreeRoot'), K: [figure] })));
    writePageContent(doc, 1, '/Figure <</MCID 7>>BDC q 1 0 0 1 220 300 cm 0 0 160 100 re f Q EMC');
    const parsed = await pdfParserService.parseBuffer(Buffer.from(await doc.save()), 'drawn.pdf');
    await recordAltTextDrafts('job-1', { element: 'figure_p1_mc7' }, {
      suggestionType: 'alt-text', value: 'Three boxes joined by arrows.', longDescriptionMissing: true,
    });

    const result = await (pdfFigureStructTreeValidator as any).validate(parsed, await loadFigureAltContext('job-1'));

    const issues = result.issues.filter((i: AuditIssue) => i.code === CODE);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ element: 'figure_p1_mc7', pageNumber: 1 });
    expect(result.metadata.figuresMissingAlternate).toBe(0); // it has alt text: not counted as missing
  });

  it('closes once /Alt holds the stored long description', async () => {
    const appliedAlt = await draftDiagramWithoutLongDescription();
    expect(await longDescriptionIssues({ ...IMAGE, altText: appliedAlt })).toHaveLength(1);
    const long = 'Square, circle, triangle and star in a loop, each leading to the next and back to the square.';
    // A later round drafted one, and it was written to /Alt from the Figures panel.
    await recordAltTextDrafts('job-1', ISSUE, { suggestionType: 'alt-text', value: 'A loop of four shapes.', extendedAlt: long });

    expect(await longDescriptionIssues({ ...IMAGE, altText: long })).toEqual([]);
  });

  it('is never raised for a figure that did not need a long description (a plain photo)', async () => {
    vi.spyOn(svc, 'classifyImageType').mockResolvedValue({ type: 'photo', complexity: 'simple' });
    mockDrafts({ altText: 'A red apple on a table.' });
    const res = await svc.analyzeAltText(ISSUE, IMAGE, 'apply-to-pdf', 'job-1', 'tenant-1');
    await recordAltTextDrafts('job-1', ISSUE, res);

    expect(await longDescriptionIssues({ ...IMAGE, altText: res.value })).toEqual([]);
  });

  it('does not count a 130-character short alt as a long description when it matches no stored draft', async () => {
    await draftDiagramWithoutLongDescription();
    const longShortAlt = ('A loop of four shapes, square, circle, triangle and star, each joined to the next by a curved arrow ' +
      'that points the same way round the loop').slice(0, 129) + '.';
    expect(longShortAlt).toHaveLength(130);

    const issues = await longDescriptionIssues({ ...IMAGE, altText: longShortAlt });

    expect(issues).toHaveLength(1);
  });
});

describe('reviewing it', () => {
  it('can be marked reviewed, and the review stays with it across a re-audit', async () => {
    const appliedAlt = await draftDiagramWithoutLongDescription();
    const [first] = await longDescriptionIssues({ ...IMAGE, altText: appliedAlt });
    // A re-audit numbers its issues afresh; the finding is the same.
    const [second] = await longDescriptionIssues({ ...IMAGE, altText: appliedAlt });

    expect(canReviewIssue(null, CODE)).toBe(true); // no row: reviewable by its code
    expect(buildIssueFingerprint(second)).toBe(buildIssueFingerprint(first));
    const reviewed = new Map([[buildIssueFingerprint(first), { reviewedAt: new Date(0), reviewedBy: 'u1', reviewReason: 'written in the authoring tool', reviewDecision: 'reviewed' }]]);
    expect((aiModule as any).resolveCarriedReviewFields(reviewed, buildIssueFingerprint(second))).toMatchObject({ reviewedBy: 'u1' });
  });

  it('gets no AI call and no suggestion row in analysis, so Auto Mode has nothing to apply and can converge', async () => {
    const analyze = vi.spyOn(geminiService, 'analyzeImageWithSchema');
    const generate = vi.spyOn(geminiService, 'generateWithSchema');
    const issue: AuditIssue = { ...ISSUE, id: 'ld-1', code: CODE, severity: 'minor', message: 'Long description still needed for the Figure on page 4' };

    const suggestion = await svc.dispatchIssue(
      issue, { pages: [] }, {}, new Map(), new Map(), new Map(), new Map(), 'job-1', 'tenant-1', 'doc.pdf', async () => undefined, new Map(),
    );

    expect(suggestion).toBeNull();
    expect((aiModule as any).isIssueCodeOutsideAiCoverage(CODE)).toBe(true);
    expect(analyze).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });
});
