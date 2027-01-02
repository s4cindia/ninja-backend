/**
 * Caps the PDF score while a conformance-blocking issue remains, so the
 * score can't read as "nearly done" while the document still fails PDF/UA.
 * Real incident (U1): scored 99 with a critical issue (a Figure with no
 * alt, Matterhorn 13-001) and two serious ones (disconnected Figures,
 * 01-005) that fail PAC -- a reviewer reading 99 would reasonably assume
 * the document is essentially compliant.
 *
 * PDF-specific (not in base-audit.service.ts's calculateScore): EPUB audits
 * have no Matterhorn-checkpoint concept, so this only ever runs from
 * pdf-audit.service.ts, as a post-processing step on calculateScore's
 * output.
 */

import type { AuditIssue, ScoreBreakdown } from '../audit/base-audit.service';

/** The ceiling while a blocking issue remains (see isPdfUaBlockingIssue). */
export const SCORE_CAP_WHEN_BLOCKING = 89;

/**
 * "Any critical issue, or any PDF/UA-blocking issue (a Matterhorn failure
 * checkpoint)". Not "any issue with a matterhornCheckpoint": that field is
 * also set on moderate-severity quality findings (e.g. ALT-TEXT-QUALITY
 * carries checkpoint 13-004 even though it's "alt text could be better",
 * not "alt text missing") -- capping on any checkpoint-bearing issue would
 * cap almost every real document. Restricting the checkpoint clause to
 * serious (in addition to critical, which already blocks on its own)
 * matches the real incident this guards: 13-001 was already critical, and
 * 01-005 -- the checkpoint that needed this second clause at all -- is
 * serious, not critical.
 */
export function isPdfUaBlockingIssue(issue: AuditIssue): boolean {
  if (issue.severity === 'critical') return true;
  return issue.severity === 'serious' && !!issue.matterhornCheckpoint;
}

function describeBlockingReason(blocking: AuditIssue[]): string {
  const criticalCount = blocking.filter((i) => i.severity === 'critical').length;
  const seriousCount = blocking.filter((i) => i.severity === 'serious').length;
  const parts: string[] = [];
  if (criticalCount > 0) parts.push(`${criticalCount} critical issue${criticalCount === 1 ? '' : 's'}`);
  if (seriousCount > 0) parts.push(`${seriousCount} PDF/UA-blocking serious issue${seriousCount === 1 ? '' : 's'}`);
  const verb = criticalCount + seriousCount === 1 ? 'remains' : 'remain';
  return `Capped at ${SCORE_CAP_WHEN_BLOCKING}: ${parts.join(' and ')} ${verb}`;
}

/**
 * Applies the cap to an already-computed ScoreBreakdown. A no-op (same
 * object) when no blocking issue is present -- once every critical and
 * PDF/UA-blocking issue is resolved, the score is uncapped again.
 */
export function applyPdfScoreCap(scoreBreakdown: ScoreBreakdown, issues: AuditIssue[]): ScoreBreakdown {
  const blocking = issues.filter(isPdfUaBlockingIssue);
  if (blocking.length === 0) return scoreBreakdown;

  return {
    ...scoreBreakdown,
    score: Math.min(scoreBreakdown.score, SCORE_CAP_WHEN_BLOCKING),
    capped: {
      at: SCORE_CAP_WHEN_BLOCKING,
      reason: describeBlockingReason(blocking),
    },
  };
}
