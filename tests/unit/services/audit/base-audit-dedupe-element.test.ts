/**
 * BaseAuditService.deduplicateIssues keys on the element too: issues from
 * one rule with the same message and position on different elements stay
 * separate; an issue reported twice for the same element still collapses.
 */
import { describe, it, expect } from 'vitest';
import { BaseAuditService } from '../../../../src/services/audit/base-audit.service';
import type { AuditIssue, AuditReport } from '../../../../src/services/audit/base-audit.service';

class Dedupe extends BaseAuditService<null, AuditIssue[]> {
  protected async parse(): Promise<null> { return null; }
  protected async validate(): Promise<AuditIssue[]> { return []; }
  protected async generateReport(): Promise<AuditReport> { throw new Error('not used'); }
  run(issues: AuditIssue[]): AuditIssue[] { return this.deduplicateIssues(issues); }
}

const issue = (id: string, extra: Partial<AuditIssue>): AuditIssue => ({
  id, source: 'test', severity: 'moderate', code: 'TEST-001', message: 'Same message', location: 'Document', ...extra,
});

describe('deduplicateIssues: element in the key', () => {
  it('keeps issues that differ only by element, with no page', () => {
    const issues = ['el_r10', 'el_r20', 'el_r30'].map((element, i) => issue(`issue-${i}`, { element }));
    expect(new Dedupe().run(issues).map((i) => i.id)).toEqual(['issue-0', 'issue-1', 'issue-2']);
  });

  it('keeps issues that differ only by element, on the same page', () => {
    const issues = ['el_a', 'el_b'].map((element, i) => issue(`issue-${i}`, { element, location: 'Page 4', pageNumber: 4 }));
    expect(new Dedupe().run(issues)).toHaveLength(2);
  });

  it('still removes an issue reported twice for the same element', () => {
    const issues = ['issue-1', 'issue-2'].map((id) => issue(id, { element: 'el_r10' }));
    expect(new Dedupe().run(issues)).toHaveLength(1);
  });

  it('still removes exact duplicates with no element', () => {
    const issues = ['issue-1', 'issue-2'].map((id) => issue(id, {}));
    expect(new Dedupe().run(issues)).toHaveLength(1);
  });
});
