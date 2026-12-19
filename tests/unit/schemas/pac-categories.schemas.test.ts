import { describe, it, expect } from 'vitest';
import { PAC_CATEGORY_KEYS, pacCategoriesSchema } from '../../../src/schemas/pac-categories.schemas';
import { jobPacReportConfirmSchema } from '../../../src/schemas/job-pac-report.schemas';

const allRows = PAC_CATEGORY_KEYS.map((key, i) => ({ key, passed: i, warned: 0, failed: i % 2 }));

describe('pacCategoriesSchema', () => {
  it('has the 11 PAC report categories', () => {
    expect(PAC_CATEGORY_KEYS).toHaveLength(11);
  });

  it('accepts a row per category, and a partial list', () => {
    expect(pacCategoriesSchema.safeParse(allRows).success).toBe(true);
    expect(pacCategoriesSchema.safeParse([{ key: 'fonts', passed: 8, warned: 1, failed: 2 }]).success).toBe(true);
    expect(pacCategoriesSchema.safeParse([]).success).toBe(true);
  });

  it('rejects an unknown category key', () => {
    expect(pacCategoriesSchema.safeParse([{ key: 'colour', passed: 1, warned: 0, failed: 0 }]).success).toBe(false);
  });

  it('rejects negative, fractional or missing counts', () => {
    expect(pacCategoriesSchema.safeParse([{ key: 'fonts', passed: -1, warned: 0, failed: 0 }]).success).toBe(false);
    expect(pacCategoriesSchema.safeParse([{ key: 'fonts', passed: 1, warned: 0.5, failed: 0 }]).success).toBe(false);
    expect(pacCategoriesSchema.safeParse([{ key: 'fonts', passed: 1, warned: 0 }]).success).toBe(false);
  });

  it('rejects the same category twice', () => {
    const twice = [
      { key: 'fonts', passed: 1, warned: 0, failed: 0 },
      { key: 'fonts', passed: 0, warned: 0, failed: 4 },
    ];
    expect(pacCategoriesSchema.safeParse(twice).success).toBe(false);
  });
});

describe('jobPacReportConfirmSchema summary.categories', () => {
  const base = { originalFileName: 'pac.pdf', mimeType: 'application/pdf' };

  it('passes categories through with the flat totals', () => {
    const parsed = jobPacReportConfirmSchema.body.parse({ ...base, summary: { fail: 5, pass: 55, categories: allRows } });
    expect(parsed.summary.categories).toEqual(allRows);
    expect(parsed.summary.fail).toBe(5);
  });

  it('stays optional, so a flat-only confirm still validates', () => {
    const parsed = jobPacReportConfirmSchema.body.parse({ ...base, summary: { fail: 0 } });
    expect(parsed.summary.categories).toBeUndefined();
  });

  it('rejects a bad category row', () => {
    const bad = { ...base, summary: { categories: [{ key: 'fonts', passed: -2, warned: 0, failed: 0 }] } };
    expect(jobPacReportConfirmSchema.body.safeParse(bad).success).toBe(false);
  });
});
