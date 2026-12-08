import { describe, it, expect, beforeAll } from 'vitest';

// run-corpus.ts is a CLI script: it reads QC_CORPUS_DIR/QC_AUTH_TOKEN at
// module-load time (requireEnv calls process.exit(2) if unset) and the
// guarded `if (require.main === module)` block at the bottom only skips
// actually RUNNING the CLI, not those top-level reads. Harmless
// placeholders, set before the dynamic import below -- none of the
// functions this file tests (computeBaseline, checkPageIdentity,
// checkMustBeZeroMetrics, knownNondeterminismCause) touch either value.
process.env.QC_CORPUS_DIR ??= '/tmp/qc-regression-test-fixture';
process.env.QC_AUTH_TOKEN ??= 'test-token-not-a-real-secret';

type RunCorpusModule = typeof import('../../../scripts/qc-regression/run-corpus');
type RunnerResult = import('../../../scripts/qc-regression/run-corpus').RunnerResult;

let mod: RunCorpusModule;

beforeAll(async () => {
  mod = await import('../../../scripts/qc-regression/run-corpus');
});

function makeResult(
  metrics: Record<string, number>,
  details: Record<string, unknown> = {},
  overrides: Partial<RunnerResult> = {}
): RunnerResult {
  return {
    id: 'T_TEST',
    axis: 'test axis',
    jobId: 'job-1',
    wallSeconds: 100,
    aiCostUsd: 0.1,
    rounds: 1,
    stopReason: 'stalled',
    measured: { metrics, details },
    deployedCommitSha: 'f183c455',
    ...overrides,
  };
}

describe('knownNondeterminismCause', () => {
  it('attributes every heading-level key to the same cause regardless of title', () => {
    for (const key of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) {
      expect(mod.knownNondeterminismCause('T2', key)).toMatch(/heading-level decision/);
      expect(mod.knownNondeterminismCause('T6', key)).toMatch(/heading-level decision/);
    }
  });

  it('attributes T4, T6, T2, T5 non-heading metrics to their own recorded cause', () => {
    expect(mod.knownNondeterminismCause('T4', 'pages_more_figures_than_source')).toMatch(/zone-detection/);
    expect(mod.knownNondeterminismCause('T6', 'figures_with_alt')).toMatch(/alt-text language/);
    expect(mod.knownNondeterminismCause('T2', 'struct_elements')).toMatch(/formula-transcription/);
    expect(mod.knownNondeterminismCause('T5', 'figures')).toMatch(/figure\/image-to-figure matching/);
  });

  it('returns null (not a fabricated cause) for a title/metric with no recorded finding', () => {
    expect(mod.knownNondeterminismCause('T1', 'figures')).toBeNull();
    expect(mod.knownNondeterminismCause('T3', 'bookmarks')).toBeNull();
  });
});

describe('checkMustBeZeroMetrics (correction 1: must-be-zero metrics stay gated)', () => {
  it('passes when both captures report 0', () => {
    expect(() => mod.checkMustBeZeroMetrics('T1', { figures_content_empty: 0 }, { figures_content_empty: 0 })).not.toThrow();
  });

  it('throws when capture1 alone reports a nonzero figures_content_empty', () => {
    expect(() => mod.checkMustBeZeroMetrics('T1', { figures_content_empty: 1 }, { figures_content_empty: 0 })).toThrow(/must-be-zero/);
  });

  it('throws when capture2 alone reports a nonzero mcrs_page_unresolved', () => {
    expect(() => mod.checkMustBeZeroMetrics('T1', { mcrs_page_unresolved: 0 }, { mcrs_page_unresolved: 3 })).toThrow(/must-be-zero/);
  });
});

describe('checkPageIdentity (correction 2: page-identity exception only with a recorded cause)', () => {
  it('refuses when the metric has no recorded cause for this title', () => {
    const d1 = { top_level_floats: [{ page: 10 }] };
    const d2 = { top_level_floats: [{ page: 20 }] };
    expect(() => mod.checkPageIdentity('T1', d1, d2)).toThrow(/refusing to finalize a baseline on nondeterministic page identity/);
  });

  it('tolerates and records the pages when the metric already has a recorded cause (T4 pages_more_figures_than_source, page 75)', () => {
    const d1 = { pages_more_figures_than_source: [{ page: 75 }] };
    const d2 = { pages_more_figures_than_source: [{ page: 80 }] };
    const result = mod.checkPageIdentity('T4', d1, d2);
    expect(result.pages_more_figures_than_source?.cause).toMatch(/zone-detection/);
    expect(result.pages_more_figures_than_source?.capture1Pages).toEqual([75]);
    expect(result.pages_more_figures_than_source?.capture2Pages).toEqual([80]);
  });

  it('maps the li_not_in_l_pages detail key to its li_not_in_l metric key when looking up the cause', () => {
    const d1 = { li_not_in_l_pages: [12] };
    const d2 = { li_not_in_l_pages: [34] };
    // T2 has a recorded (non-heading) cause for every non-heading metric via
    // the per-title fallback -- this confirms the detail-key-to-metric-key
    // mapping is actually consulted, not the raw (wrong) detail key name,
    // which would otherwise find no cause and refuse instead.
    const result = mod.checkPageIdentity('T2', d1, d2);
    expect(result.li_not_in_l_pages?.cause).toMatch(/formula-transcription/);
  });

  it('returns no entries and does not throw when pages agree', () => {
    const d1 = { top_level_floats: [{ page: 5 }] };
    const d2 = { top_level_floats: [{ page: 5 }] };
    expect(mod.checkPageIdentity('T1', d1, d2)).toEqual({});
  });
});

describe('computeBaseline (both corrections together, as finalize-baseline actually runs them)', () => {
  it('tolerates a structural metric difference with a known cause and records tolerance = max(1, 2*diff)', () => {
    const r1 = makeResult({ figures: 517 });
    const r2 = makeResult({ figures: 518 });
    const { baseline } = mod.computeBaseline('T2', r1, r2, null);
    expect(baseline.structural.figures).toBeUndefined();
    expect(baseline.knownNondeterministic?.figures).toEqual({
      value: 517,
      capture2Value: 518,
      tolerance: 2, // max(1, 2*1)
      cause: expect.stringMatching(/formula-transcription/),
    });
  });

  it('tolerates an unexplained structural difference too, but labels it unexplained rather than inventing a cause', () => {
    const r1 = makeResult({ figures: 10 });
    const r2 = makeResult({ figures: 13 });
    const { baseline } = mod.computeBaseline('T1', r1, r2, null);
    expect(baseline.knownNondeterministic?.figures?.tolerance).toBe(6); // max(1, 2*3)
    expect(baseline.knownNondeterministic?.figures?.cause).toBe(mod.UNEXPLAINED_NONDETERMINISM_CAUSE);
  });

  it('keeps an identical structural metric exact, not tolerant', () => {
    const r1 = makeResult({ figures: 42 });
    const r2 = makeResult({ figures: 42 });
    const { baseline } = mod.computeBaseline('T5', r1, r2, null);
    expect(baseline.structural.figures).toBe(42);
    expect(baseline.knownNondeterministic).toBeUndefined();
  });

  it('tolerates a page-identity difference with a recorded cause (T4) and records the pages in the baseline', () => {
    const r1 = makeResult({}, { pages_more_figures_than_source: [{ page: 75 }] });
    const r2 = makeResult({}, { pages_more_figures_than_source: [{ page: 80 }] });
    const { baseline } = mod.computeBaseline('T4', r1, r2, null);
    expect(baseline.knownNondeterministicPages?.pages_more_figures_than_source?.capture1Pages).toEqual([75]);
    expect(baseline.knownNondeterministicPages?.pages_more_figures_than_source?.capture2Pages).toEqual([80]);
  });

  it('still refuses a page-identity difference with no recorded cause', () => {
    const r1 = makeResult({}, { top_level_floats: [{ page: 1 }] });
    const r2 = makeResult({}, { top_level_floats: [{ page: 2 }] });
    expect(() => mod.computeBaseline('T1', r1, r2, null)).toThrow(/page identity/);
  });

  it('correction 1 regression: a must-be-zero violation still refuses even when a structural diff AND a page-identity diff on the SAME title are both tolerated', () => {
    const r1 = makeResult(
      { figures: 500, figures_content_empty: 0 },
      { pages_more_figures_than_source: [{ page: 75 }] }
    );
    const r2 = makeResult(
      { figures: 505, figures_content_empty: 1 }, // the violation
      { pages_more_figures_than_source: [{ page: 80 }] }
    );
    expect(() => mod.computeBaseline('T4', r1, r2, null)).toThrow(/must-be-zero/);
  });
});
