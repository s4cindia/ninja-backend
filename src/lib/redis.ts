import Redis from 'ioredis';
import { getRedisUrl, isRedisConfigured as checkRedisConfigured, redisConfig } from '../config/redis.config';
import { logger } from './logger';

let redisClient: Redis | null = null;

export { checkRedisConfigured as isRedisConfigured };

// Real incident (2026-10-17): with maxRetriesPerRequest: null, a command
// issued while this client is mid-reconnect just queues forever waiting
// for the connection to come back -- no error, no rejection, nothing. A
// Gemini-audit alt-text call hung for 14+ minutes because of exactly
// this, inside geminiRateLimiter's redis.multi().exec(), with no
// downstream timeout able to catch it since the promise never settled.
// commandTimeout bounds every command on THIS client (not the separate
// BullMQ connection in queues/index.ts, which legitimately needs
// maxRetriesPerRequest: null for its blocking commands) so a stuck
// reconnect rejects instead of hanging -- callers' existing
// try/catch-and-fail-open logic (e.g. RedisRateLimiter.acquire,
// checkRateLimit) can then actually run. Applied to BOTH construction
// paths below (URL and host/port), not just one, since a stuck reconnect
// is the same risk either way.
const RESILIENCE_OPTIONS = {
  maxRetriesPerRequest: null as null,
  enableReadyCheck: false,
  connectTimeout: 10_000,
  commandTimeout: 10_000,
  keepAlive: 30_000,
  retryStrategy: (times: number) => {
    if (times > 20) {
      console.error('Redis connection failed after 20 retries — giving up');
      return null;
    }
    const jitter = Math.floor(Math.random() * 500);
    return Math.min(times * 500, 10_000) + jitter;
  },
};

export function getRedisClient(): Redis {
  if (!redisClient) {
    const redisUrl = getRedisUrl();

    if (redisUrl) {
      const useTls = redisUrl.startsWith('rediss://') || redisUrl.includes('upstash');
      const options: Record<string, unknown> = { ...RESILIENCE_OPTIONS };

      let connectionUrl = redisUrl;
      if (useTls) {
        // ioredis parses rediss:// itself, but production's own composed
        // URL (main.tf's app_command) plus Upstash-style URLs both need the
        // relaxed cert check below, so route both through the same options.tls
        // path rather than relying on ioredis's own rediss:// handling.
        connectionUrl = redisUrl.replace('rediss://', 'redis://');
        options.tls = { rejectUnauthorized: false };
      }

      redisClient = new Redis(connectionUrl, options);
    } else if (process.env.REDIS_HOST) {
      // isRedisConfigured() (src/config/redis.config.ts) treats REDIS_HOST
      // alone (no REDIS_URL/KV_URL) as "configured" -- host+port style,
      // distinct from production's own URL composition (main.tf's
      // app_command exports a composed REDIS_URL before node even starts,
      // so that path never reaches here). Without this branch, any caller
      // for whom only REDIS_HOST/REDIS_PORT end up set would have
      // isRedisConfigured() say yes while this function threw the moment
      // it was actually used -- every yolo-service-scaler caller would then
      // silently fail closed on every Redis op, forever, despite Redis
      // genuinely being configured. redisConfig already reads
      // REDIS_HOST/REDIS_PORT/REDIS_PASSWORD directly.
      redisClient = new Redis({ ...redisConfig, ...RESILIENCE_OPTIONS });
    } else {
      throw new Error('Redis URL not configured');
    }

    redisClient.on('connect', () => {
      logger.info('📦 Redis connected');
    });

    redisClient.on('error', (err) => {
      logger.error('Redis error:', err);
    });

    redisClient.on('close', () => {
      logger.info('Redis connection closed');
    });
  }

  return redisClient;
}

export async function closeRedisConnection(): Promise<void> {
  if (redisClient) {
    await redisClient.quit();
    redisClient = null;
  }
}
