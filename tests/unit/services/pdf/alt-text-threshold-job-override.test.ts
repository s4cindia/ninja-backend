/**
 * The per-job alt-text auto-apply threshold override: how the upload
 * routes and the settings endpoint read it, and how it layers over the
 * tenant's setting.
 */
import { describe, it, expect } from 'vitest';
import { parseAltTextAutoApplyThresholdField } from '../../../../src/services/pdf/alt-text-threshold-field';
import { updateJobSettingsSchema } from '../../../../src/schemas/pdf-auto-mode.schemas';
import {
  jobAltTextAutoApplyThreshold,
  effectiveAltTextAutoApplyThreshold,
  jobAiRemediationOverrides,
  altTextThresholdHolds,
} from '../../../../src/services/pdf/ai-analysis.service';

describe('parseAltTextAutoApplyThresholdField (upload routes)', () => {
  it('reads omitted, null and empty as inherit (null)', () => {
    expect(parseAltTextAutoApplyThresholdField(undefined)).toBeNull();
    expect(parseAltTextAutoApplyThresholdField(null)).toBeNull();
    expect(parseAltTextAutoApplyThresholdField('')).toBeNull();
    expect(parseAltTextAutoApplyThresholdField('  ')).toBeNull();
  });

  it('accepts each threshold, OFF included, from a multipart string or JSON', () => {
    for (const t of ['OFF', 'HIGH', 'HIGH_MEDIUM', 'NEVER']) {
      expect(parseAltTextAutoApplyThresholdField(t)).toBe(t);
    }
    expect(parseAltTextAutoApplyThresholdField(' HIGH ')).toBe('HIGH');
  });

  it('refuses anything else with a 400 and its own code', () => {
    for (const bad of ['high', 'MEDIUM', 'true', 7, true, {}]) {
      expect(() => parseAltTextAutoApplyThresholdField(bad)).toThrow(
        expect.objectContaining({ statusCode: 400, code: 'INVALID_ALT_TEXT_AUTO_APPLY_THRESHOLD' }),
      );
    }
  });
});

describe('updateJobSettingsSchema (PATCH /pdf/:jobId/settings)', () => {
  const body = updateJobSettingsSchema.body;

  it('accepts each threshold, and null to clear the override', () => {
    for (const t of ['OFF', 'HIGH', 'HIGH_MEDIUM', 'NEVER', null]) {
      expect(body.safeParse({ altTextAutoApplyThreshold: t }).success).toBe(true);
    }
    expect(body.safeParse({}).success).toBe(true);
  });

  it('refuses an unknown value or an unknown field', () => {
    expect(body.safeParse({ altTextAutoApplyThreshold: 'MEDIUM' }).success).toBe(false);
    expect(body.safeParse({ altTextAutoApplyThreshold: '' }).success).toBe(false);
    expect(body.safeParse({ altTextThreshold: 'HIGH' }).success).toBe(false);
  });
});

describe('the job override layered over the tenant setting', () => {
  it('reads an unset or unknown job value as inherit, and OFF as an override', () => {
    expect(jobAltTextAutoApplyThreshold(null)).toBeNull();
    expect(jobAltTextAutoApplyThreshold(undefined)).toBeNull();
    expect(jobAltTextAutoApplyThreshold('SOMETIMES')).toBeNull();
    expect(jobAltTextAutoApplyThreshold('OFF')).toBe('OFF');
  });

  it("uses the job's value when set, else the tenant's, else OFF", () => {
    expect(effectiveAltTextAutoApplyThreshold('OFF', 'NEVER')).toBe('OFF');
    expect(effectiveAltTextAutoApplyThreshold('HIGH', 'HIGH_MEDIUM')).toBe('HIGH');
    expect(effectiveAltTextAutoApplyThreshold(null, 'HIGH_MEDIUM')).toBe('HIGH_MEDIUM');
    expect(effectiveAltTextAutoApplyThreshold(null, undefined)).toBe('OFF');
  });

  it('adds the threshold to the config only when the job sets one', () => {
    expect(jobAiRemediationOverrides({ altTextAutoApplyThreshold: 'NEVER' })).toEqual({ altTextAutoApplyThreshold: 'NEVER' });
    expect(jobAiRemediationOverrides({ altTextAutoApplyThreshold: null })).toEqual({});
    expect(jobAiRemediationOverrides(null)).toEqual({});
  });

  it('holds below each cut-off, always under NEVER and never under OFF', () => {
    expect(altTextThresholdHolds('OFF', 0)).toBe(false);
    expect(altTextThresholdHolds('NEVER', 1)).toBe(true);
    expect(altTextThresholdHolds('HIGH', 0.89)).toBe(true);
    expect(altTextThresholdHolds('HIGH', 0.9)).toBe(false);
    expect(altTextThresholdHolds('HIGH_MEDIUM', 0.69)).toBe(true);
    expect(altTextThresholdHolds('HIGH_MEDIUM', 0.7)).toBe(false);
  });
});
