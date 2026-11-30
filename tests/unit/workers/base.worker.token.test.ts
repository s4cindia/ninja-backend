/**
 * 5b-2: createWorker passes BullMQ's lock token to the processor, so a long
 * EPUB audit can renew its own lock (job.extendLock) while it waits for Ace.
 */
import { describe, it, expect, vi } from 'vitest';

const captured = vi.hoisted(() => ({ fn: undefined as undefined | ((job: unknown, token?: string) => Promise<unknown>), opts: undefined as unknown }));

vi.mock('bullmq', () => ({
  // A constructible stand-in (createWorker calls `new Worker(...)`).
  Worker: vi.fn().mockImplementation(function (_name: string, fn: (job: unknown, token?: string) => Promise<unknown>, opts: unknown) {
    captured.fn = fn;
    captured.opts = opts;
    return { on: vi.fn() };
  }),
}));
vi.mock('../../../src/lib/redis', () => ({ isRedisConfigured: () => true }));
vi.mock('../../../src/queues', () => ({ getBullMQConnection: () => ({}), QUEUE_PREFIX: 'test' }));
vi.mock('../../../src/services/queue.service', () => ({ queueService: { updateJobStatus: vi.fn(async () => undefined) } }));
vi.mock('../../../src/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../../../src/lib/prisma', () => ({ default: { file: { update: vi.fn(async () => ({})) } } }));
vi.mock('../../../src/services/notification/notification.service', () => ({ notificationService: {} }));

import { createWorker } from '../../../src/workers/base.worker';

describe('createWorker', () => {
  it('hands the job\'s lock token to the processor', async () => {
    const processor = vi.fn(async () => ({ success: true, data: {} }));
    createWorker({ queueName: 'accessibility-validation', processor, lockDuration: 600000 });

    const job = { id: 'job-1', name: 'epub-audit', data: { type: 'EPUB_ACCESSIBILITY' } };
    await captured.fn!(job, 'lock-token-1');

    expect(processor).toHaveBeenCalledWith(job, 'lock-token-1');
    expect(captured.opts).toMatchObject({ lockDuration: 600000 });
  });
});
