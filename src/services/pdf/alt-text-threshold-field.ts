/**
 * The upload-time alt-text auto-apply threshold override
 * (Job.altTextAutoApplyThreshold), as the upload routes receive it: a
 * multipart string on POST /pdf/audit-upload, a JSON value on
 * POST /pdf/audit-file.
 */
import { AppError } from '../../utils/app-error';
import type { AltTextAutoApplyThreshold } from './ai-analysis.service';

const THRESHOLDS: readonly string[] = ['OFF', 'HIGH', 'HIGH_MEDIUM', 'NEVER'];

/**
 * Omitted, null or empty: null, so the job inherits the tenant's setting.
 * OFF, HIGH, HIGH_MEDIUM or NEVER: that override. Anything else: 400
 * INVALID_ALT_TEXT_AUTO_APPLY_THRESHOLD, before any job exists.
 */
export function parseAltTextAutoApplyThresholdField(raw: unknown): AltTextAutoApplyThreshold | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  if (typeof raw === 'string' && THRESHOLDS.includes(raw.trim())) return raw.trim() as AltTextAutoApplyThreshold;
  throw AppError.badRequest(
    'altTextAutoApplyThreshold must be OFF, HIGH, HIGH_MEDIUM or NEVER (or omitted to use the organisation setting)',
    'INVALID_ALT_TEXT_AUTO_APPLY_THRESHOLD',
  );
}
