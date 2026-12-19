/**
 * buildRegressionDetailsJson: page-level detail for a re-audit's cycle
 * event (R02-F01). Synthetic issues only.
 */
import { describe, it, expect } from 'vitest';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';
import {
  buildRegressionDetailsJson,
  REGRESSION_DETAILS_CAP,
  REGRESSION_DETAIL_MESSAGE_MAX,
} from '../../../../src/services/pdf/regression-details';

const issue = (id: string, extra: Partial<AuditIssue> = {}): AuditIssue => ({
  id, source: 'test', severity: 'serious', code: 'SYNTH-CODE', message: `Message ${id}`, pageNumber: 2, ...extra,
});

describe('buildRegressionDetailsJson', () => {
  it('is undefined when there were no regressions', () => {
    expect(buildRegressionDetailsJson({ regressions: [] })).toBeUndefined();
    expect(buildRegressionDetailsJson(undefined)).toBeUndefined();
  });

  it('marks each regression true or newly revealed, with the matched earlier issue for a true one', () => {
    const back = issue('a', { matterhornCheckpoint: '28-002', pageNumber: 7 });
    const fresh = issue('b', { pageNumber: undefined });
    const details = buildRegressionDetailsJson({
      regressions: [back, fresh],
      trueRegressions: [back],
      newlyRevealed: [fresh],
      trueRegressionPriors: [{ message: 'Earlier message', pageNumber: 6 }],
    });
    expect(details).toEqual({
      regressions: [
        { code: 'SYNTH-CODE', matterhornCheckpoint: '28-002', page: 7, message: 'Message a', kind: 'true_regression', before: { message: 'Earlier message', page: 6 } },
        { code: 'SYNTH-CODE', matterhornCheckpoint: null, page: null, message: 'Message b', kind: 'newly_revealed', before: null },
      ],
      totalRegressions: 2,
      truncated: false,
    });
  });

  it('uses the caller\'s kind when the comparison carries no split, matching its tallies', () => {
    const only = issue('a');
    expect(buildRegressionDetailsJson({ regressions: [only] }, 'true_regression')!.regressions[0]).toMatchObject({ kind: 'true_regression', before: null });
    expect(buildRegressionDetailsJson({ regressions: [only] })!.regressions[0].kind).toBe('newly_revealed');
  });

  it('caps the list and keeps the real count, like applyErrorsJson', () => {
    const many = Array.from({ length: REGRESSION_DETAILS_CAP + 7 }, (_, i) => issue(`i${i}`));
    const details = buildRegressionDetailsJson({ regressions: many, trueRegressions: [], newlyRevealed: many })!;
    expect(details.regressions).toHaveLength(REGRESSION_DETAILS_CAP);
    expect(details.totalRegressions).toBe(REGRESSION_DETAILS_CAP + 7);
    expect(details.truncated).toBe(true);
  });

  it('cuts an over-long message', () => {
    const long = issue('a', { message: 'x'.repeat(REGRESSION_DETAIL_MESSAGE_MAX + 50) });
    const msg = buildRegressionDetailsJson({ regressions: [long] })!.regressions[0].message;
    expect(msg).toHaveLength(REGRESSION_DETAIL_MESSAGE_MAX);
    expect(msg.endsWith('…')).toBe(true);
  });
});
