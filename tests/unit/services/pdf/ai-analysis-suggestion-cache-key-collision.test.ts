import { describe, it, expect } from 'vitest';
import {
  buildSuggestionCacheKey,
  buildIssueFingerprint,
} from '../../../../src/services/pdf/ai-analysis.service';
import type { AuditIssue } from '../../../../src/services/audit/base-audit.service';

/**
 * Regression coverage for the #999 real-world finding: several issues of
 * the same code, on the same page, with no `element` set, all collapsed
 * onto buildSuggestionCacheKey's generic `${code}:${pageNumber}` fallback.
 * analyzeJob's suggestion cache (ai-analysis.service.ts) is a
 * Map<cacheKey, Promise> keyed by this function -- the first issue to
 * reach a shared key triggers the real dispatchIssue call and caches its
 * promise; every other issue sharing that key silently reuses that SAME
 * result (including a decline) without ever being independently analyzed.
 * Confirmed on a real multi-link page (anonymized as T6 in this repo's own
 * QC tooling): one undescribable link's decline silently became every
 * other same-page link's result too, with zero log trace distinguishing
 * them. See buildSuggestionCacheKey's own doc comment for the full shape.
 */

function baseIssue(overrides: Partial<AuditIssue>): AuditIssue {
  return {
    id: 'base-1',
    source: 'test',
    severity: 'serious',
    code: 'TEST-CODE',
    message: 'test',
    pageNumber: 4,
    ...overrides,
  } as AuditIssue;
}

function linkMissingContentsIssue(id: string, objNum?: number, gen?: number): AuditIssue {
  return baseIssue({
    id,
    code: 'MATTERHORN-28-004',
    boundingBox: { x: 100, y: 200, width: 50, height: 12, pageWidth: 612, pageHeight: 792 },
    linkMissingContentsRef: objNum !== undefined ? { annotIndex: 0, objNum, gen } : { annotIndex: 0 },
  });
}

function tocLinkMissingIssue(id: string, x: number, y: number): AuditIssue {
  return baseIssue({
    id,
    code: 'TOC-LINK-MISSING',
    boundingBox: { x, y, width: 50, height: 12, pageWidth: 612, pageHeight: 792 },
  });
}

function linkNotDescriptiveIssue(id: string, x: number, y: number): AuditIssue {
  return baseIssue({
    id,
    code: 'LINK-NOT-DESCRIPTIVE',
    boundingBox: { x, y, width: 50, height: 12, pageWidth: 612, pageHeight: 792 },
  });
}

function formFieldIssue(id: string, x: number, y: number): AuditIssue {
  return baseIssue({
    id,
    code: 'FORM-FIELD-NO-LABEL',
    boundingBox: { x, y, width: 50, height: 12, pageWidth: 612, pageHeight: 792 },
  });
}

function linkMissingAnnotationIssue(id: string, x: number, y: number): AuditIssue {
  return baseIssue({
    id,
    code: 'LINK-MISSING-ANNOTATION',
    boundingBox: { x, y, width: 50, height: 12, pageWidth: 612, pageHeight: 792 },
  });
}

function hyphenatedLineBreakIssue(id: string, pageNumber: number): AuditIssue {
  return baseIssue({
    id,
    code: 'HYPHENATED-LINE-BREAK',
    pageNumber,
  });
}

describe('buildSuggestionCacheKey: per-issue keys for codes that can have several independent instances per page', () => {
  it('MATTERHORN-28-004: two undescribed links on the same page get distinct cache keys', () => {
    const a = buildSuggestionCacheKey(linkMissingContentsIssue('link-1'));
    const b = buildSuggestionCacheKey(linkMissingContentsIssue('link-2'));
    expect(a).not.toBe(b);
    expect(a).toBe('MATTERHORN-28-004:link-1');
    expect(b).toBe('MATTERHORN-28-004:link-2');
  });

  it('TOC-LINK-MISSING: two TOC entries on the same page get distinct cache keys', () => {
    const a = buildSuggestionCacheKey(tocLinkMissingIssue('toc-1', 100, 200));
    const b = buildSuggestionCacheKey(tocLinkMissingIssue('toc-2', 100, 260));
    expect(a).not.toBe(b);
  });

  it('HYPHENATED-LINE-BREAK: two hyphenated-word pairs on the same page get distinct cache keys (Q1 rerun, 2026-12-24: page 744 had 10, page 763 had 11)', () => {
    const a = buildSuggestionCacheKey(hyphenatedLineBreakIssue('hyphen-1', 744));
    const b = buildSuggestionCacheKey(hyphenatedLineBreakIssue('hyphen-2', 744));
    expect(a).not.toBe(b);
    expect(a).toBe('HYPHENATED-LINE-BREAK:hyphen-1');
    expect(b).toBe('HYPHENATED-LINE-BREAK:hyphen-2');
  });

  it('LINK-NOT-DESCRIPTIVE, FORM-FIELD-NO-LABEL, LINK-MISSING-ANNOTATION: already per-issue (unchanged by this fix), still distinct per page', () => {
    expect(buildSuggestionCacheKey(linkNotDescriptiveIssue('a', 0, 0))).not.toBe(
      buildSuggestionCacheKey(linkNotDescriptiveIssue('b', 0, 0))
    );
    expect(buildSuggestionCacheKey(formFieldIssue('a', 0, 0))).not.toBe(buildSuggestionCacheKey(formFieldIssue('b', 0, 0)));
    expect(buildSuggestionCacheKey(linkMissingAnnotationIssue('a', 0, 0))).not.toBe(
      buildSuggestionCacheKey(linkMissingAnnotationIssue('b', 0, 0))
    );
  });
});

describe('buildIssueFingerprint: stable per-issue identity for codes that can have several independent instances per page', () => {
  it('MATTERHORN-28-004: two links on the same page with different annotation object numbers get distinct fingerprints', () => {
    const a = buildIssueFingerprint(linkMissingContentsIssue('link-1', 11, 0));
    const b = buildIssueFingerprint(linkMissingContentsIssue('link-2', 12, 0));
    expect(a).not.toBe(b);
    expect(a).toBe('MATTERHORN-28-004:4:11:0');
    expect(b).toBe('MATTERHORN-28-004:4:12:0');
  });

  it('MATTERHORN-28-004: the same annotation keeps the same fingerprint across a re-audit (objNum unchanged), independent of a reassigned issue.id', () => {
    const roundOne = buildIssueFingerprint(linkMissingContentsIssue('link-completeness-7', 11, 0));
    const roundTwo = buildIssueFingerprint(linkMissingContentsIssue('link-completeness-42', 11, 0));
    expect(roundOne).toBe(roundTwo);
  });

  it('MATTERHORN-28-004: falls back to the boundingBox-based fingerprint when no object reference was captured (inline /Annots entry)', () => {
    const issue = linkMissingContentsIssue('link-1');
    delete (issue.linkMissingContentsRef as { objNum?: number }).objNum;
    const fp = buildIssueFingerprint(issue);
    expect(fp).toBe('MATTERHORN-28-004:4:100:200');
  });

  it('TOC-LINK-MISSING: two TOC entries on the same page at different positions get distinct fingerprints', () => {
    const a = buildIssueFingerprint(tocLinkMissingIssue('toc-1', 100, 200));
    const b = buildIssueFingerprint(tocLinkMissingIssue('toc-2', 100, 260));
    expect(a).not.toBe(b);
  });

  it('LINK-NOT-DESCRIPTIVE: two low-quality links on the same page at different positions get distinct fingerprints (previously collapsed onto the page-level fallback)', () => {
    const a = buildIssueFingerprint(linkNotDescriptiveIssue('a', 100, 200));
    const b = buildIssueFingerprint(linkNotDescriptiveIssue('b', 300, 400));
    expect(a).not.toBe(b);
  });

  it('FORM-FIELD-NO-LABEL: two unlabeled fields on the same page at different positions get distinct fingerprints', () => {
    const a = buildIssueFingerprint(formFieldIssue('a', 100, 200));
    const b = buildIssueFingerprint(formFieldIssue('b', 300, 400));
    expect(a).not.toBe(b);
  });

  it('LINK-MISSING-ANNOTATION: two link-shaped text spans on the same page at different positions get distinct fingerprints', () => {
    const a = buildIssueFingerprint(linkMissingAnnotationIssue('a', 100, 200));
    const b = buildIssueFingerprint(linkMissingAnnotationIssue('b', 300, 400));
    expect(a).not.toBe(b);
  });
});

/**
 * Behavioral reproduction of analyzeJob's real suggestion-cache mechanism
 * (ai-analysis.service.ts, Map<cacheKey, Promise<result>> with first-wins
 * memoization) against a synthetic page shaped exactly like the real
 * finding: 3 undescribed links, where the first candidate dispatchIssue
 * resolves for happens to have no derivable destination (declines, i.e.
 * returns null) and the other two are independently resolvable.
 */
describe('suggestion cache collision reproduction (MATTERHORN-28-004 shape)', () => {
  async function runSimulatedCachedDispatch(
    issues: AuditIssue[],
    dispatch: (issue: AuditIssue) => Promise<string | null>
  ): Promise<{ results: Map<string, string | null>; dispatchCallCount: number }> {
    const cache = new Map<string, Promise<string | null>>();
    const results = new Map<string, string | null>();
    let dispatchCallCount = 0;

    // Mirrors analyzeJob's real loop: Promise.all over every issue,
    // sharing one cache keyed by buildSuggestionCacheKey.
    await Promise.all(
      issues.map(async (issue) => {
        const cacheKey = buildSuggestionCacheKey(issue);
        let promise = cache.get(cacheKey);
        if (!promise) {
          promise = (async () => {
            dispatchCallCount++;
            return dispatch(issue);
          })();
          cache.set(cacheKey, promise);
        }
        results.set(issue.id, await promise);
      })
    );

    return { results, dispatchCallCount };
  }

  it('before this fix\'s key shape (simulated with a shared page-level key): one link\'s decline silently becomes every sibling\'s result', async () => {
    const issues = [
      linkMissingContentsIssue('link-1'),
      linkMissingContentsIssue('link-2'),
      linkMissingContentsIssue('link-3'),
    ];
    const dispatch = async (issue: AuditIssue) => (issue.id === 'link-1' ? null : `Link to destination for ${issue.id}`);

    // Simulates the OLD cache-key shape this fix replaces: every issue on
    // a page sharing one key, regardless of issue.id.
    const oldPageLevelKey = () => 'MATTERHORN-28-004:4';
    const cache = new Map<string, Promise<string | null>>();
    const results = new Map<string, string | null>();
    let dispatchCallCount = 0;
    await Promise.all(
      issues.map(async (issue) => {
        const cacheKey = oldPageLevelKey();
        let promise = cache.get(cacheKey);
        if (!promise) {
          promise = (async () => {
            dispatchCallCount++;
            return dispatch(issue);
          })();
          cache.set(cacheKey, promise);
        }
        results.set(issue.id, await promise);
      })
    );

    // Demonstrates the bug this PR fixes: only one dispatch call for all 3
    // issues, and the first one's decline wins for every sibling.
    expect(dispatchCallCount).toBe(1);
    expect(results.get('link-1')).toBeNull();
    expect(results.get('link-2')).toBeNull();
    expect(results.get('link-3')).toBeNull();
  });

  it('after this fix: each link is independently dispatched, so one declining link never affects its siblings', async () => {
    const issues = [
      linkMissingContentsIssue('link-1'),
      linkMissingContentsIssue('link-2'),
      linkMissingContentsIssue('link-3'),
    ];
    const dispatch = async (issue: AuditIssue) => (issue.id === 'link-1' ? null : `Link to destination for ${issue.id}`);

    const { results, dispatchCallCount } = await runSimulatedCachedDispatch(issues, dispatch);

    expect(dispatchCallCount).toBe(3);
    expect(results.get('link-1')).toBeNull();
    expect(results.get('link-2')).toBe('Link to destination for link-2');
    expect(results.get('link-3')).toBe('Link to destination for link-3');
  });

  it('after this fix: the same reproduction holds for TOC-LINK-MISSING', async () => {
    const issues = [
      tocLinkMissingIssue('toc-1', 100, 100),
      tocLinkMissingIssue('toc-2', 100, 160),
      tocLinkMissingIssue('toc-3', 100, 220),
    ];
    const dispatch = async (issue: AuditIssue) => (issue.id === 'toc-1' ? null : `Link added for ${issue.id}`);

    const { results, dispatchCallCount } = await runSimulatedCachedDispatch(issues, dispatch);

    expect(dispatchCallCount).toBe(3);
    expect(results.get('toc-1')).toBeNull();
    expect(results.get('toc-2')).toBe('Link added for toc-2');
    expect(results.get('toc-3')).toBe('Link added for toc-3');
  });
});
