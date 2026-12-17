/**
 * The heading plan is built once per job, from the ORIGINAL upload, stored on
 * the job, and read back unchanged afterwards (QC Theme C2).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const store: { headingPlan: unknown } = { headingPlan: null };

vi.mock('../../../../src/lib/prisma', () => ({
  default: {
    job: {
      findUnique: vi.fn(async () => ({ headingPlan: store.headingPlan })),
      updateMany: vi.fn(async ({ data }: { data: { headingPlan: unknown } }) => {
        if (store.headingPlan !== null) return { count: 0 };
        store.headingPlan = JSON.parse(JSON.stringify(data.headingPlan));
        return { count: 1 };
      }),
    },
  },
}));
vi.mock('../../../../src/services/storage/file-storage.service', () => ({
  fileStorageService: { getFile: vi.fn(), getRemediatedFile: vi.fn() },
}));

import prisma from '../../../../src/lib/prisma';
import { fileStorageService } from '../../../../src/services/storage/file-storage.service';
import { getHeadingPlan, peekHeadingPlan } from '../../../../src/services/pdf/heading-plan-store';
import { HEADING_PLAN_VERSION, type HeadingPlan } from '../../../../src/services/pdf/heading-plan';

function fakeStoredPlan(): HeadingPlan {
  return {
    version: HEADING_PLAN_VERSION,
    source: 'outline',
    chapterLevel: 1,
    bodyFontSize: 10,
    openerFontSize: 20,
    openers: [{ page: 3, key: 'chapterone' }],
    labels: [],
    sourceHeadings: [],
    sizeLevels: [],
  };
}

/** Untagged: four chapter titles at the top of their pages, body text below. */
async function originalPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const title of ['Sources', 'Springs', 'Streams', 'Deltas']) {
    const page = doc.addPage([432, 648]);
    page.drawText(title, { x: 48, y: 580, size: 26, font });
    for (let k = 0; k < 12; k++) page.drawText(`Ordinary body text line ${k}.`, { x: 48, y: 520 - k * 16, size: 10, font });
  }
  return Buffer.from(await doc.save());
}

describe('getHeadingPlan', () => {
  beforeEach(async () => {
    store.headingPlan = null;
    vi.mocked(fileStorageService.getFile).mockReset().mockResolvedValue(await originalPdf());
    vi.mocked(fileStorageService.getRemediatedFile).mockReset();
    vi.mocked(prisma.job.updateMany).mockClear();
  });

  it('builds the plan from the original upload once, stores it, and reads the stored plan afterwards', async () => {
    const first = await getHeadingPlan('job-1', 'book.pdf');

    expect(first?.source).toBe('layout');
    expect(first?.openers).toHaveLength(4);
    expect(fileStorageService.getFile).toHaveBeenCalledTimes(1);
    expect(fileStorageService.getRemediatedFile).not.toHaveBeenCalled();
    expect(prisma.job.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'job-1', headingPlan: expect.anything() }),
    }));

    const later = await getHeadingPlan('job-1', 'book.pdf');

    expect(later).toEqual(first);
    expect(fileStorageService.getFile).toHaveBeenCalledTimes(1); // not rebuilt
    expect(prisma.job.updateMany).toHaveBeenCalledTimes(1);
  });

  it('builds once when many issues ask for the plan at the same time', async () => {
    const plans = await Promise.all([1, 2, 3, 4].map(() => getHeadingPlan('job-2', 'book.pdf')));

    expect(fileStorageService.getFile).toHaveBeenCalledTimes(1);
    for (const p of plans) expect(p).toEqual(plans[0]);
  });

  it('returns null, without throwing, when the original upload is gone', async () => {
    vi.mocked(fileStorageService.getFile).mockResolvedValue(null as unknown as Buffer);
    expect(await getHeadingPlan('job-3', 'book.pdf')).toBeNull();
    expect(prisma.job.updateMany).not.toHaveBeenCalled();
  });

  it('returns null, without throwing, when the plan store fails', async () => {
    // Callers (bookmark-generate's publisher-outline check) rely on this:
    // null means the outline is kept, so a DB failure never fails an apply.
    vi.mocked(prisma.job.findUnique).mockRejectedValueOnce(new Error('connection reset'));
    await expect(getHeadingPlan('job-4', 'book.pdf')).resolves.toBeNull();
  });
});

describe('peekHeadingPlan', () => {
  beforeEach(() => {
    store.headingPlan = null;
    vi.mocked(fileStorageService.getFile).mockReset();
  });

  it("returns the stored plan when there is one, without ever building one", async () => {
    store.headingPlan = fakeStoredPlan();

    const plan = await peekHeadingPlan('job-10');

    expect(plan).toEqual(fakeStoredPlan());
    expect(fileStorageService.getFile).not.toHaveBeenCalled();
  });

  it('returns null, without building one, when no plan is stored yet', async () => {
    store.headingPlan = null;

    expect(await peekHeadingPlan('job-11')).toBeNull();
    expect(fileStorageService.getFile).not.toHaveBeenCalled();
  });

  it("returns null for a stored value that doesn't look like a heading plan", async () => {
    store.headingPlan = { unrelated: 'shape' };

    expect(await peekHeadingPlan('job-12')).toBeNull();
  });

  it('returns null, without throwing, when the lookup fails', async () => {
    vi.mocked(prisma.job.findUnique).mockRejectedValueOnce(new Error('connection reset'));

    await expect(peekHeadingPlan('job-13')).resolves.toBeNull();
  });
});
