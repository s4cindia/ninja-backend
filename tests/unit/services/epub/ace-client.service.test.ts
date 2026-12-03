/**
 * runAce says whether Ace ran (5b-2): every failure is a `not-run` with its
 * reason, never a result with no violations. Driven against a real local
 * HTTP server standing in for the Ace microservice.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';

const cfg = vi.hoisted(() => ({ aceServiceUrl: '' as string | undefined }));
vi.mock('../../../../src/config', () => ({ config: cfg }));
vi.mock('../../../../src/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import {
  runAce, callAceMicroservice, aceClientTimeoutMs, ACE_CLIENT_TIMEOUT_MS, ACE_CLIENT_LARGE_TIMEOUT_MS, ACE_LARGE_EPUB_BYTES,
} from '../../../../src/services/epub/ace-client.service';
import { logger } from '../../../../src/lib/logger';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
let handler: Handler;
let requestClosed: Promise<void>;
let server: http.Server;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    requestClosed = new Promise((resolve) => req.socket.once('close', () => resolve()));
    req.resume(); // consume the upload
    req.once('end', () => handler(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => { cfg.aceServiceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ace`; });

const EPUB = Buffer.from('PK synthetic');
const json = (status: number, body: unknown): Handler => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

describe('runAce', () => {
  it('defaults to an 11-minute limit: the service\'s own 10 minutes plus a margin, under the 20-minute watchdog', () => {
    expect(ACE_CLIENT_TIMEOUT_MS).toBe(11 * 60 * 1000);
  });

  it('returns the mapped result when Ace ran', async () => {
    handler = json(200, {
      success: true,
      data: {
        score: 77,
        violations: [{ ruleId: 'IMAGE-ALT', impact: 'critical', description: 'Images must have alternate text', wcagCriteria: ['1.1.1'], location: 'ch1.xhtml' }],
        metadata: { conformsTo: ['EPUB Accessibility 1.1 - WCAG 2.2 Level AA'], accessMode: ['textual'] },
        outlines: {},
      },
    });
    const run = await runAce(EPUB, 'book.epub');
    expect(run.status).toBe('ran');
    if (run.status !== 'ran') return;
    expect(run.result.score).toBe(77);
    expect(run.result.violations).toEqual([
      { rule: 'IMAGE-ALT', impact: 'critical', description: 'Images must have alternate text', wcag: ['1.1.1'], location: 'ch1.xhtml', html: undefined },
    ]);
    expect(run.result.metadata.conformsTo).toEqual(['EPUB Accessibility 1.1 - WCAG 2.2 Level AA']);
  });

  it('reports a service error with the HTTP status and the service\'s own reason (e.g. Ace timed out there)', async () => {
    handler = json(500, { success: false, error: { message: 'ACE did not finish within 600000 ms', reason: 'timeout', stderrTail: '...' } });
    expect(await runAce(EPUB, 'book.epub')).toMatchObject({
      status: 'not-run', reason: 'service-error', httpStatus: 500, serviceReason: 'timeout',
      message: expect.stringContaining('ACE did not finish'),
    });
  });

  it('reports a gateway error with no body as a service error', async () => {
    handler = json(504, '<html>Gateway Timeout</html>');
    expect(await runAce(EPUB, 'book.epub')).toMatchObject({ status: 'not-run', reason: 'service-error', httpStatus: 504 });
  });

  it('treats success:false on a 200 as not run', async () => {
    handler = json(200, { success: false, error: 'boom' });
    expect(await runAce(EPUB, 'book.epub')).toMatchObject({ status: 'not-run', reason: 'service-error' });
  });

  it('treats a body that is not JSON as not run', async () => {
    handler = json(200, 'not json');
    expect(await runAce(EPUB, 'book.epub')).toMatchObject({ status: 'not-run', reason: 'invalid-response' });
  });

  it('aborts the request at its limit and reports a timeout', async () => {
    handler = () => { /* never answers */ };
    const run = await runAce(EPUB, 'book.epub', { timeoutMs: 300 });
    expect(run).toMatchObject({ status: 'not-run', reason: 'timeout' });
    expect(run.durationMs).toBeGreaterThanOrEqual(250);
    await expect(requestClosed).resolves.toBeUndefined(); // the connection was torn down, not left open
  });

  it('reports an unreachable service', async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    cfg.aceServiceUrl = `http://127.0.0.1:${port}/ace`;

    expect(await runAce(EPUB, 'book.epub')).toMatchObject({ status: 'not-run', reason: 'unreachable' });
  });

  it('reports not-configured without calling anything', async () => {
    cfg.aceServiceUrl = undefined;
    expect(await runAce(EPUB, 'book.epub')).toEqual({ status: 'not-run', reason: 'not-configured', message: expect.any(String), durationMs: 0 });
  });
});

describe('size-based limit', () => {
  const MB = 1024 * 1024;

  it('pairs with the Ace service: 25 MB threshold, 46 minutes (its 45 plus the same margin) for large EPUBs', () => {
    expect(ACE_LARGE_EPUB_BYTES).toBe(25 * MB);
    expect(ACE_CLIENT_LARGE_TIMEOUT_MS).toBe(46 * 60 * 1000);
  });

  it('gives the large limit only to a large EPUB on a path that allows it', () => {
    expect(aceClientTimeoutMs(1 * MB, true)).toBe(ACE_CLIENT_TIMEOUT_MS);
    expect(aceClientTimeoutMs(25 * MB, true)).toBe(ACE_CLIENT_TIMEOUT_MS);
    expect(aceClientTimeoutMs(25 * MB + 1, true)).toBe(ACE_CLIENT_LARGE_TIMEOUT_MS);
    expect(aceClientTimeoutMs(55 * MB, false)).toBe(ACE_CLIENT_TIMEOUT_MS);
    expect(aceClientTimeoutMs(55 * MB)).toBe(ACE_CLIENT_TIMEOUT_MS);
  });

  it('uses and logs the chosen limit; a large EPUB without a heartbeat keeps the normal one, with a warning', async () => {
    handler = json(200, { success: true, data: { score: 90, violations: [], metadata: {}, outlines: {} } });
    const large = Buffer.alloc(ACE_LARGE_EPUB_BYTES + 1);

    vi.mocked(logger.info).mockClear();
    vi.mocked(logger.warn).mockClear();
    expect((await runAce(large, 'large.epub', { allowLargeLimit: true })).status).toBe('ran');
    expect(vi.mocked(logger.info).mock.calls.map(([m]) => String(m))).toContainEqual(expect.stringContaining('limit 2760 s'));
    expect(logger.warn).not.toHaveBeenCalled();

    vi.mocked(logger.info).mockClear();
    expect((await runAce(large, 'large.epub')).status).toBe('ran');
    expect(vi.mocked(logger.info).mock.calls.map(([m]) => String(m))).toContainEqual(expect.stringContaining('limit 660 s'));
    expect(vi.mocked(logger.warn).mock.calls.map(([m]) => String(m))).toContainEqual(expect.stringContaining('without a job heartbeat'));
  });
});

describe('callAceMicroservice (older callers)', () => {
  it('returns null, not an empty result, when Ace did not run', async () => {
    handler = json(500, { success: false, error: { message: 'x', reason: 'no-report' } });
    expect(await callAceMicroservice(EPUB, 'book.epub')).toBeNull();
  });
});
