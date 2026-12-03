import FormData from 'form-data';
import { logger } from '../../lib/logger';
import { config } from '../../config';
import { boundedNumberEnv } from '../../config/epub-from-pdf.config';

interface AceViolation {
  rule: string;
  impact: 'critical' | 'serious' | 'moderate' | 'minor';
  description: string;
  wcag?: string[];
  location?: string;
  html?: string;
}

export interface AceResult {
  score: number;
  violations: AceViolation[];
  metadata: {
    conformsTo: string[];
    accessMode: string[];
    accessibilityFeature: string[];
    accessibilityHazard: string[];
    accessibilitySummary?: string;
  };
  outlines: {
    toc: unknown[];
    headings: unknown[];
  };
}

interface AceMicroserviceViolation {
  ruleId: string;
  impact: string;
  description: string;
  wcagCriteria?: string[];
  location?: string;
  html?: string;
}

function validateImpact(impact: string): AceViolation['impact'] {
  const validImpacts = ['critical', 'serious', 'moderate', 'minor'] as const;
  if (validImpacts.includes(impact as typeof validImpacts[number])) {
    return impact as AceViolation['impact'];
  }
  return 'moderate'; // default fallback
}

interface AceMicroserviceResponse {
  success: boolean;
  data?: {
    score: number;
    violations: AceMicroserviceViolation[];
    metadata: {
      conformsTo?: string[];
      accessMode?: string[];
      accessibilityFeature?: string[];
      accessibilityHazard?: string[];
      accessibilitySummary?: string;
    };
    outlines?: {
      toc?: unknown[];
      headings?: unknown[];
    };
  };
  error?: string;
}

/**
 * Client limit for one Ace call (ACE_CLIENT_TIMEOUT_MINUTES, default 11,
 * 1-15). Default: the Ace microservice's own 10-minute limit plus a margin,
 * so the service reports its own timeout (with Ace's stderr) first. Kept
 * well under the 20-minute stale-job watchdog in workers/index.ts.
 */
export const ACE_CLIENT_TIMEOUT_MS = boundedNumberEnv('ACE_CLIENT_TIMEOUT_MINUTES', 11, 1, 15) * 60 * 1000;

/**
 * Large EPUBs: Ace checks content documents on one CPU core, so its time
 * grows with the number of documents (a 55 MB, 548-document EPUB was still
 * checking after 30 minutes). Pairs with the Ace microservice:
 *   - ACE_LARGE_EPUB_BYTES (default 25 MB) is the same threshold on both
 *     sides: a file larger than this is "large".
 *   - ACE_CLIENT_LARGE_TIMEOUT_MINUTES (default 46, 1-90) is the service's
 *     ACE_LARGE_TIMEOUT_MS (default 45 min) plus the same one-minute margin.
 * Only callers that heartbeat their job get it (runAce's allowLargeLimit):
 * the worker's EPUB audit and re-audit, which keep the job's updatedAt and
 * queue lock fresh, so neither the 20-minute watchdog nor BullMQ's stalled
 * check fails a long audit. Synchronous web requests keep the normal limit.
 */
export const ACE_LARGE_EPUB_BYTES = boundedNumberEnv('ACE_LARGE_EPUB_BYTES', 25 * 1024 * 1024, 1, 1024 * 1024 * 1024);
export const ACE_CLIENT_LARGE_TIMEOUT_MS = Math.max(
  ACE_CLIENT_TIMEOUT_MS,
  boundedNumberEnv('ACE_CLIENT_LARGE_TIMEOUT_MINUTES', 46, 1, 90) * 60 * 1000,
);

/** The client limit for an EPUB of `sizeBytes`; the large limit only when the caller allows it. */
export function aceClientTimeoutMs(sizeBytes: number, allowLargeLimit = false): number {
  return allowLargeLimit && sizeBytes > ACE_LARGE_EPUB_BYTES ? ACE_CLIENT_LARGE_TIMEOUT_MS : ACE_CLIENT_TIMEOUT_MS;
}

/** Why Ace produced no result. Never a pass: callers record it and release is blocked. */
export type AceNotRunReason =
  | 'not-configured'   // no ACE_SERVICE_URL
  | 'timeout'          // our client limit fired; the request was aborted
  | 'unreachable'      // connection failed
  | 'service-error'    // the service answered non-2xx or success:false (e.g. Ace's own timeout)
  | 'invalid-response'; // the body wasn't the expected JSON

export type AceRun =
  | { status: 'ran'; result: AceResult; durationMs: number }
  | {
      status: 'not-run';
      reason: AceNotRunReason;
      message: string;
      durationMs: number;
      httpStatus?: number;
      /** The microservice's own failure reason (timeout, exit, no-report...), when it gave one. */
      serviceReason?: string;
    };

class AceCallError extends Error {
  constructor(readonly reason: AceNotRunReason, message: string, readonly httpStatus?: number, readonly serviceReason?: string) {
    super(message);
  }
}

function postEpub(url: string, epubBuffer: Buffer, fileName: string, timeoutMs: number): Promise<{ status: number; body: string }> {
  const formData = new FormData();
  formData.append('epub', epubBuffer, { filename: fileName, contentType: 'application/epub+zip' });

  return new Promise((resolve, reject) => {
    let settled = false;
    let request: ReturnType<FormData['submit']> | undefined;
    const fail = (error: AceCallError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(new AceCallError('timeout', `ACE microservice did not answer within ${Math.round(timeoutMs / 1000)} s`));
      request?.destroy();
    }, timeoutMs);

    request = formData.submit(url, (err, res) => {
      if (err) {
        fail(new AceCallError('unreachable', err.message));
        return;
      }
      let body = '';
      res.on('data', (chunk: Buffer | string) => { body += chunk; });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status: res.statusCode ?? 0, body });
      });
      res.on('error', (e) => fail(new AceCallError('unreachable', e.message)));
    });
  });
}

function toAceResult(data: NonNullable<AceMicroserviceResponse['data']>): AceResult {
  return {
    score: data.score,
    violations: (data.violations || []).map((v) => ({
      rule: v.ruleId,
      impact: validateImpact(v.impact),
      description: v.description,
      wcag: v.wcagCriteria,
      location: v.location,
      html: v.html,
    })),
    metadata: {
      conformsTo: data.metadata?.conformsTo || [],
      accessMode: data.metadata?.accessMode || [],
      accessibilityFeature: data.metadata?.accessibilityFeature || [],
      accessibilityHazard: data.metadata?.accessibilityHazard || [],
      accessibilitySummary: data.metadata?.accessibilitySummary,
    },
    outlines: {
      toc: data.outlines?.toc || [],
      headings: data.outlines?.headings || [],
    },
  };
}

/**
 * Runs Ace on an EPUB through the microservice and says whether it ran.
 * Every failure is a `not-run` with its reason -- never a result with no
 * violations.
 */
export async function runAce(
  epubBuffer: Buffer,
  fileName: string,
  options: {
    timeoutMs?: number;
    /**
     * Use the large-EPUB limit for files over ACE_LARGE_EPUB_BYTES. Only for
     * callers that heartbeat their job while they wait (see above).
     */
    allowLargeLimit?: boolean;
  } = {},
): Promise<AceRun> {
  const started = Date.now();
  const aceServiceUrl = config.aceServiceUrl;
  if (!aceServiceUrl) {
    logger.warn('[ACE Client] ACE_SERVICE_URL not configured: Ace not run');
    return { status: 'not-run', reason: 'not-configured', message: 'ACE_SERVICE_URL is not configured', durationMs: 0 };
  }

  const timeoutMs = options.timeoutMs ?? aceClientTimeoutMs(epubBuffer.length, options.allowLargeLimit);
  if (epubBuffer.length > ACE_LARGE_EPUB_BYTES && !options.allowLargeLimit && options.timeoutMs === undefined) {
    logger.warn(
      `[ACE Client] ${fileName} is a large EPUB (${epubBuffer.length} bytes) on a path without a job heartbeat: ` +
        `keeping the normal ${Math.round(timeoutMs / 1000)} s limit (the Ace service may allow longer)`,
    );
  }
  // The threshold is logged so a mismatch with the Ace service's own ACE_LARGE_EPUB_BYTES shows in the logs.
  logger.info(
    `[ACE Client] Starting audit for ${fileName} (${epubBuffer.length} bytes, limit ${Math.round(timeoutMs / 1000)} s; ` +
      `large over ${ACE_LARGE_EPUB_BYTES} bytes)`,
  );
  try {
    const { status, body } = await postEpub(`${aceServiceUrl}/audit`, epubBuffer, fileName, timeoutMs);
    let parsed: AceMicroserviceResponse | undefined;
    try {
      parsed = JSON.parse(body) as AceMicroserviceResponse;
    } catch {
      parsed = undefined;
    }
    if (status < 200 || status >= 300) {
      const err = (parsed as { error?: { message?: string; reason?: string } } | undefined)?.error;
      throw new AceCallError(
        'service-error',
        `ACE microservice returned status ${status}${err?.message ? `: ${err.message}` : ''}`,
        status,
        typeof err?.reason === 'string' ? err.reason : undefined,
      );
    }
    if (!parsed) throw new AceCallError('invalid-response', 'ACE microservice returned a body that is not JSON', status);
    if (!parsed.success || !parsed.data) {
      throw new AceCallError('service-error', `ACE microservice reported a failure: ${parsed.error || 'unknown error'}`, status);
    }
    const result = toAceResult(parsed.data);
    logger.info(`[ACE Client] Audit completed for ${fileName} - Score: ${result.score}`);
    return { status: 'ran', result, durationMs: Date.now() - started };
  } catch (error) {
    const callError = error instanceof AceCallError
      ? error
      : new AceCallError('invalid-response', error instanceof Error ? error.message : String(error));
    logger.warn(`[ACE Client] Ace not run for ${fileName} (${callError.reason}): ${callError.message}`);
    return {
      status: 'not-run',
      reason: callError.reason,
      message: callError.message,
      durationMs: Date.now() - started,
      ...(callError.httpStatus !== undefined && { httpStatus: callError.httpStatus }),
      ...(callError.serviceReason !== undefined && { serviceReason: callError.serviceReason }),
    };
  }
}

/** Older callers: the result, or null when Ace didn't run (see runAce for why). */
export async function callAceMicroservice(epubBuffer: Buffer, fileName: string): Promise<AceResult | null> {
  const run = await runAce(epubBuffer, fileName);
  return run.status === 'ran' ? run.result : null;
}
