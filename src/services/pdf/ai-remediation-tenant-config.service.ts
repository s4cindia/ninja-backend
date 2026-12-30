/**
 * AI remediation tenant-wide config -- the `settings.aiRemediation` bucket
 * in `Tenant.settings` JSON (tableFixMode, altTextMode, colorContrastMode,
 * etc., plus fullAutoModeDefault). Read/write validation and the
 * admin-gated PATCH endpoint live in tenant-config.controller.ts; this file
 * holds only the DEFAULT config + the effective-config read, extracted out
 * so accessibility.processor.ts's Full Auto Mode trigger can read the exact
 * same resolution the GET endpoint reports, without a worker/processor
 * importing a controller module (no other file under src/workers does this
 * today -- deliberately keeping that separation).
 */

import prisma from '../../lib/prisma';

export const DEFAULT_AI_REMEDIATION_CONFIG = {
  tableFixMode: 'summaries-to-pdf-headers-as-guidance' as const,
  altTextMode: 'apply-to-pdf' as const,
  listMode: 'auto-resolve-decorative' as const,
  languageMode: 'apply-to-pdf' as const,
  colorContrastMode: 'guidance-only' as const,
  linkTextMode: 'guidance-only' as const,
  formFieldMode: 'guidance-only' as const,
  bookmarkMode: 'guidance-only' as const,
  // Per-type link switches (decision D1), off until each type passes on the
  // measured corpus title -- see AiRemediationConfig in ai-analysis.service.ts.
  linkAutoUri: false,
  linkAutoPlacement: false,
  confidenceThreshold: 0.75,
  autoApplyHighConfidence: false,
  // Alt-text auto-apply threshold: OFF (today's behaviour), HIGH (>= 0.90),
  // HIGH_MEDIUM (>= 0.70) or NEVER -- see holdBelowAltAutoApplyThreshold in
  // ai-analysis.service.ts.
  altTextAutoApplyThreshold: 'OFF' as 'OFF' | 'HIGH' | 'HIGH_MEDIUM' | 'NEVER',
  // Tenant-wide default for "Full Auto Mode" -- when true, a newly uploaded
  // job (with no Job.fullAutoMode override) auto-starts the existing Auto
  // Mode loop itself once its initial audit + AI analysis complete, instead
  // of waiting for an operator to click "Start Auto Remediation". See
  // resolveFullAutoMode in auto-remediation-loop.service.ts.
  fullAutoModeDefault: false,
  // Tenant-wide default for "auto-escalate on stall" -- when true, an Auto
  // Mode run (manual or Full-Auto-triggered) that would otherwise stop
  // 'stalled' escalates guidance-only colorContrastMode/linkTextMode to
  // apply-to-pdf for one more pass before actually stopping. See
  // resolveEscalateOnStall in auto-remediation-loop.service.ts.
  autoEscalateOnStallDefault: false,
  // Tenant-wide default for "skip retrying stuck suggestion types" -- when
  // true, an Auto Mode round excludes any suggestionType whose applied
  // count has been identical and non-zero for
  // STUCK_SUGGESTION_TYPE_ROUND_LIMIT consecutive prior rounds (never
  // resolving despite reapplying) from that round's own actionable/approve
  // queries, instead of retrying it again. OFF by default -- detection
  // (the stuckSuggestionTypes round-report field + log line) always runs
  // regardless of this setting; this only controls whether the loop acts
  // on it. See computeStuckSuggestionTypes in
  // remediation-cycle-history.service.ts and its use in
  // auto-remediation-loop.service.ts's runRound.
  autoSkipStuckSuggestionTypesDefault: false,
  // Tenant-wide default for the percentage half of the magnitude-aware
  // stall threshold: a round counts as stalled when (resolvedCount -
  // trueRegressionCount) is below max(STALL_MIN_NET_PROGRESS_FLOOR,
  // remainingAtRoundStart * autoStallMinProgressPercentDefault / 100). The
  // absolute floor itself is not tenant-configurable (see
  // STALL_MIN_NET_PROGRESS_FLOOR's own doc comment in
  // auto-remediation-loop.service.ts). 0.5% chosen to match the real
  // incident that prompted this: a run stuck re-applying the same ~540
  // issues/round against ~3,700 remaining for 9 rounds before the old
  // sign-only check finally caught it.
  autoStallMinProgressPercentDefault: 0.5,
  // Tenant-wide default for "Full QC" -- when true, the page-by-page
  // structure-tag review mode (GET/PATCH /pdf/:jobId/structure-tags) is
  // visible on a job's Audit Results page unless the individual file's own
  // upload-time fullQC override says otherwise. See resolveFullQC in
  // auto-remediation-loop.service.ts.
  fullQCDefault: false,
  // Tenant-wide default for "Also produce accessible EPUB" on a PDF job --
  // see resolveProduceAccessibleEpub in epub-from-pdf/epub-settings.ts.
  epubFromPdfDefault: false,
  // When true (the default), an EPUB generated from a certified PDF needs a
  // Team Leader's release before delivery; a tenant can switch it off.
  epubTlReleaseRequired: true,
  // EPUB-from-certified-PDF (5b-3): who certifies a released EPUB, written as
  // a11y:certifiedBy (and, optionally, a11y:certifierCredential) at release.
  // No default: release is blocked until an admin sets the organisation.
  epubCertifyingOrganisation: null as string | null,
  epubCertifierCredential: null as string | null,
  // EPUB-from-certified-PDF Phase 2 (PR E): dc:publisher prefilled on every
  // EPUB built for this tenant; a job can override it. No default.
  epubDefaultPublisher: null as string | null,
};

/**
 * Effective AI-remediation config for a tenant: stored `settings.aiRemediation`
 * merged with `DEFAULT_AI_REMEDIATION_CONFIG`. Returns the defaults when the
 * tenant has never touched this bucket, or doesn't exist.
 */
export async function getEffectiveAiRemediationConfig(tenantId: string): Promise<typeof DEFAULT_AI_REMEDIATION_CONFIG> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { settings: true },
  });

  const settings = (tenant?.settings && typeof tenant.settings === 'object')
    ? (tenant.settings as Record<string, unknown>)
    : {};
  const stored = (settings.aiRemediation && typeof settings.aiRemediation === 'object')
    ? (settings.aiRemediation as Record<string, unknown>)
    : {};

  return {
    ...DEFAULT_AI_REMEDIATION_CONFIG,
    ...stored,
  };
}
