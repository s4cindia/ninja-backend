import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Must be a real `function` (not an arrow fn) -- it's invoked with `new`, and
// arrow functions cannot be constructors.
const RedisMock = vi.fn().mockImplementation(function () {
  return { on: vi.fn() };
});

vi.mock('ioredis', () => ({
  default: RedisMock,
}));

vi.mock('../../../src/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

describe('getRedisClient', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    vi.resetModules();
    RedisMock.mockClear();
    process.env = { ...ORIGINAL_ENV, REDIS_URL: 'redis://localhost:6379' };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  it('sets commandTimeout so a stuck mid-reconnect command rejects instead of hanging forever', async () => {
    const { getRedisClient } = await import('../../../src/lib/redis');

    getRedisClient();

    expect(RedisMock).toHaveBeenCalledTimes(1);
    const [, options] = RedisMock.mock.calls[0];
    expect(options.commandTimeout).toBe(10_000);
    // maxRetriesPerRequest: null is what makes a stuck reconnect hang
    // forever without commandTimeout -- guard that the combination that
    // caused the real incident is exactly what's still configured here.
    expect(options.maxRetriesPerRequest).toBeNull();
  });

  it('reuses the same client instance across calls (singleton)', async () => {
    const { getRedisClient } = await import('../../../src/lib/redis');

    const first = getRedisClient();
    const second = getRedisClient();

    expect(first).toBe(second);
    expect(RedisMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to host/port construction when only REDIS_HOST is set, no REDIS_URL/KV_URL (R05, point 3)', async () => {
    process.env = { ...ORIGINAL_ENV, REDIS_HOST: 'my-redis-host', REDIS_PORT: '6380', REDIS_PASSWORD: 'secret' };
    delete process.env.REDIS_URL;
    delete process.env.KV_URL;
    const { getRedisClient } = await import('../../../src/lib/redis');

    getRedisClient();

    // isRedisConfigured() (src/config/redis.config.ts) already treats
    // REDIS_HOST alone as configured -- this is the construction path that
    // must actually honour that, instead of throwing "Redis URL not
    // configured" the moment it's used.
    expect(RedisMock).toHaveBeenCalledTimes(1);
    const [options] = RedisMock.mock.calls[0]; // single options-object form, not (url, options)
    expect(options.host).toBe('my-redis-host');
    expect(options.port).toBe(6380);
    expect(options.password).toBe('secret');
    expect(options.commandTimeout).toBe(10_000); // same resilience options as the URL path
    expect(options.maxRetriesPerRequest).toBeNull();
  });

  it('throws when neither a URL nor REDIS_HOST is configured', async () => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.REDIS_URL;
    delete process.env.KV_URL;
    delete process.env.REDIS_HOST;
    const { getRedisClient } = await import('../../../src/lib/redis');

    expect(() => getRedisClient()).toThrow('Redis URL not configured');
  });
});
