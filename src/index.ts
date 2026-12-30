import express, { Express } from 'express';
import http from 'http';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import { config } from './config';
import { requestLogger } from './middleware/request-logger.middleware';
import { errorHandler } from './middleware/error-handler.middleware';
import { notFoundHandler } from './middleware/not-found.middleware';
import routes from './routes';
import { closeQueues } from './queues';
import { closeRedisConnection } from './lib/redis';
import { startBackgroundWorkers, stopBackgroundWorkers, startWorkflowQueueWorker, stopWorkflowQueueWorker, failActiveJobsBeforeShutdown, failActiveAutoRemediationBeforeShutdown, interruptActiveEpubBuildsBeforeShutdown, pauseBackgroundWorkersForDrain } from './workers';
import { resyncIdleTimerOnStartup } from './services/zone-extractor/yolo-service-scaler';
import { beginDrain } from './workers/drain';
import { startWorkflowRecovery, stopWorkflowRecovery } from './services/workflow/workflow-recovery.service';
import { isRedisConfigured } from './config/redis.config';
import { sseService } from './sse/sse.service';
import { websocketService } from './services/workflow/websocket.service';
import { logger } from './lib/logger';
import { integrityCheckService } from './services/integrity/integrity-check.service';
import { plagiarismCheckService } from './services/plagiarism/plagiarism-check.service';
import { getWorkerFlags } from './config/process-role';
import { ensureCanvasFontAliases } from './lib/canvas-font-aliases';
import { registerRemediatedFileSaveHook } from './services/certification/remediated-file-save-hook';
import { setEpubConverter } from './services/epub-from-pdf/epub-generation.service';
import { epubBuildConverter } from './services/epub-from-pdf/epub-build.service';
import { setEpubBuildStatusProvider } from './services/epub-from-pdf/epub-release.service';
import { epubBuildStatusProvider } from './services/epub-from-pdf/epub-build-status';

// Must run before any PDF page render (contrast detection/verification,
// alt-text page-render-crop) -- see canvas-font-aliases.ts's own doc
// comment for why this is required on Linux, including in production.
ensureCanvasFontAliases();

// Both roles save remediated files (web: manual apply; worker: Auto Mode),
// so both register the EPUB-from-PDF certification's post-save hook.
registerRemediatedFileSaveHook();

// EPUB-from-certified-PDF: builds are requested from the web role (certify,
// settings, Generate EPUB) and run on the worker's epub-build queue.
setEpubConverter(epubBuildConverter);
// Release asks whether the built EPUB passed its checks (Ace must have run).
setEpubBuildStatusProvider(epubBuildStatusProvider);

// Web/worker process split -- see the doc comment on config.processRole.
// null (unset) is the legacy/monolith default: runs both the HTTP server
// AND every BullMQ worker, exactly like before this split existed.
const processRole = config.processRole;
const { runsBackgroundWorkers, runsWorkflowWorker } = getWorkerFlags(processRole);

const app: Express = express();

const corsOptions = {
  origin: (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
    logger.debug(`CORS check - Origin: ${origin}, Allowed origins: ${config.corsOrigins.join(', ')}`);
    if (!origin) return callback(null, true);

    // Check against configured origins from CORS_ORIGINS env var
    if (config.corsOrigins.includes(origin)) {
      logger.debug('CORS - Origin allowed via config.corsOrigins');
      return callback(null, true);
    }

    // Also allow Replit development domains, localhost, and CloudFront
    const allowedPatterns = [
      /\.replit\.dev\/?$/,
      /\.replit\.app\/?$/,
      /\.repl\.co\/?$/,
      /\.cloudfront\.net\/?$/,
      /^https?:\/\/localhost(:\d+)?$/,
      /^https?:\/\/127\.0\.0\.1(:\d+)?$/
    ];
    if (allowedPatterns.some(pattern => pattern.test(origin))) {
      return callback(null, true);
    }

    logger.warn(`CORS blocked origin: ${origin}`);
    callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'Origin', 'X-Requested-With'],
  exposedHeaders: ['Content-Disposition', 'Content-Length', 'Content-Type'],
  // Cap preflight cache at 10 minutes so a bad preflight during an ECS task
  // swap can't poison browser caches for the UA default (Chrome 2h, FF 24h).
  maxAge: 600,
};

app.options('*', cors(corsOptions));
app.use(cors(corsOptions));

app.use(helmet({
  crossOriginResourcePolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      connectSrc: ["'self'", 'ws:', 'wss:', 'http:', 'https:'],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'https:'],
    },
  },
}));

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

app.use(compression());

app.use(requestLogger);

app.get('/health', (req, res) => {
  const redisAvailable = isRedisConfigured();
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    environment: config.nodeEnv,
    version: config.version,
    commitSha: process.env.COMMIT_SHA || 'unknown',
    role: processRole ?? 'legacy',
    redis: redisAvailable ? 'connected' : 'not_configured',
    workers: redisAvailable ? 'enabled' : 'disabled',
    websocket: {
      enabled: config.features.enableWebSocket,
      connections: config.features.enableWebSocket ? websocketService.getConnectionCount() : 0,
      rooms: config.features.enableWebSocket ? websocketService.getRoomCount() : 0,
    },
  });
});

app.use('/api/v1', routes);

app.use(notFoundHandler);
app.use(errorHandler);

let server: http.Server;

if (processRole === 'worker') {
  // Worker role: the full Express app above is built (cheap, declarative)
  // but deliberately never given a listening socket -- none of its routes
  // are reachable over the network from this process. A minimal raw HTTP
  // listener exists ONLY so the ECS task definition's container health
  // check (infrastructure/terraform/modules/ecs-service) keeps working. No
  // ALB is ever attached to this service's task definition, so nothing but
  // that local probe ever reaches this port.
  //
  // Must accept HEAD, not just GET: GNU wget's `--spider` (what the health
  // check actually runs) sends a HEAD request first and only falls back to
  // GET on a 500/501 response. Rejecting HEAD here with a 404 meant every
  // single health check failed from the moment wget replaced curl (#660) --
  // the task ran cleanly and was simply killed as "unhealthy" on a fixed
  // ~11-minute cycle. Content-Length is set explicitly too, rather than
  // relying on chunked encoding, since some HTTP clients' success heuristics
  // (older wget --spider versions included) key off it.
  server = http.createServer((req, res) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && req.url === '/health') {
      const body = JSON.stringify({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        environment: config.nodeEnv,
        version: config.version,
        commitSha: process.env.COMMIT_SHA || 'unknown',
        role: 'worker',
        redis: isRedisConfigured() ? 'connected' : 'not_configured',
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'This is the worker process -- it serves no API routes' } }));
  });

  server.listen(config.port, '0.0.0.0', () => {
    logger.info(`🚀 Ninja Backend Worker v${config.version} running on port ${config.port} (PROCESS_ROLE=worker)`);
    logger.info(`❤️  Health check: http://localhost:${config.port}/health`);

    if (isRedisConfigured()) {
      logger.info('✅ Redis configured - BullMQ workers enabled');
    } else {
      logger.warn('⚠️  Redis not configured - running in sync mode');
    }

    // Needed for its Redis-subscribe side effect even though this process
    // never serves an SSE HTTP route itself -- batch-remediation/
    // batch-processing publish progress via sseService.broadcastToChannel,
    // which silently falls back to a useless local-only broadcast unless
    // initialize() ran in this process too.
    sseService.initialize().catch(err => {
      logger.error('Failed to initialize SSE service', err as Error);
    });

    startBackgroundWorkers();

    // Non-fatal: the zone-detector may have been left warm by whatever
    // process ran before this one restarted (deploy, crash, mid-cooldown) --
    // this re-arms the idle timer so it still times out normally instead of
    // waiting on the next real detection job. See that function's own
    // doc comment.
    resyncIdleTimerOnStartup().catch((err) => {
      logger.warn(`Failed to resync zone-detector idle timer on startup (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    });

    if (isRedisConfigured()) {
      startWorkflowRecovery();
      logger.info('✅ Workflow recovery scanner started');
    }
  });
} else {
  server = app.listen(config.port, '0.0.0.0', () => {
    // Extend timeout for large PDF processing (default 120s is too short)
    server.timeout = parseInt(process.env.SERVER_TIMEOUT_MS || '120000', 10);
    server.keepAliveTimeout = parseInt(process.env.SERVER_TIMEOUT_MS || '120000', 10);
    logger.info(`🚀 Ninja Backend v${config.version} running on port ${config.port}${processRole ? ` (PROCESS_ROLE=${processRole})` : ''}`);
    logger.info(`📍 Environment: ${config.nodeEnv}`);
    logger.info(`❤️  Health check: http://localhost:${config.port}/health`);
    logger.info(`📚 API Base: http://localhost:${config.port}/api/v1`);

    if (isRedisConfigured()) {
      logger.info('✅ Redis configured - BullMQ workers enabled');
    } else {
      logger.warn('⚠️  Redis not configured - running in sync mode');
    }

    sseService.initialize().catch(err => {
      logger.error('Failed to initialize SSE service', err as Error);
    });

    if (config.features.enableWebSocket) {
      websocketService.initialize(server);
      logger.info('✅ WebSocket service initialized');
    } else {
      logger.info('⚠️  WebSocket service disabled (ENABLE_WEBSOCKET=false)');
    }

    // workflow-processing's worker stays on this (web/legacy) process --
    // its processor calls websocketService directly, and websocketService.io
    // is only ever set here, where initialize(server) just ran above.
    if (runsWorkflowWorker) {
      startWorkflowQueueWorker();
    }

    // 'web' role explicitly does NOT run background workers -- that's the
    // whole point of the split (see PROCESS_ROLE doc comment on config).
    // Only legacy (unset) still runs everything in one process.
    if (runsBackgroundWorkers) {
      startBackgroundWorkers();

      // See the worker-role branch above for why this runs here too.
      resyncIdleTimerOnStartup().catch((err) => {
        logger.warn(`Failed to resync zone-detector idle timer on startup (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
      });

      if (isRedisConfigured()) {
        startWorkflowRecovery();
        logger.info('✅ Workflow recovery scanner started');
      }
    }

    // Startup health check: make a real Claude API call to verify connectivity
    (async () => {
      try {
        const { claudeService } = await import('./services/ai/claude.service');
        const result = await claudeService.healthCheck();
        if (result.healthy) {
          logger.info(`✅ Claude API health check passed: ${JSON.stringify(result.details)}`);
        } else {
          logger.error(`❌ Claude API health check FAILED: ${JSON.stringify(result.details)}`);
        }
      } catch (err) {
        logger.error(`❌ Claude API health check error: ${err}`);
      }
    })();

    // Recover stale jobs left in PROCESSING/QUEUED from previous crashes/deploys
    integrityCheckService.cleanupStaleJobs().catch(err => {
      logger.error('Failed to clean up stale integrity check jobs', err as Error);
    });
    plagiarismCheckService.cleanupStaleJobs().catch(err => {
      logger.error('Failed to clean up stale plagiarism check jobs', err as Error);
    });
  });
}

let shuttingDown = false;

const gracefulShutdown = async () => {
  // SIGTERM and SIGINT can both arrive; the shutdown runs once.
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Shutting down gracefully...');

  // Drain first (workers/drain.ts): stop taking new jobs at once, before
  // server.close() waits for open HTTP connections.
  if (runsBackgroundWorkers) {
    beginDrain();
    await pauseBackgroundWorkersForDrain();
  }

  server.close(async () => {
    logger.info(processRole === 'worker' ? 'Worker HTTP listener closed' : 'HTTP server closed');

    if (runsBackgroundWorkers) {
      stopWorkflowRecovery();
      // Fail any currently-active accessibility job immediately rather than
      // letting worker.close() wait for it — ECS Fargate's stopTimeout caps
      // at 120s regardless of the task definition, far short of a real PDF
      // job's runtime, so that wait can never finish before SIGKILL anyway.
      // See failActiveJobsBeforeShutdown()'s own doc comment for the incident
      // this fixes. failActiveAutoRemediationBeforeShutdown is the same fix
      // for the auto-remediation queue (2026-10-14 incident).
      // Each acts only on this process's own jobs (workers/drain.ts registry).
      await failActiveJobsBeforeShutdown();
      await interruptActiveEpubBuildsBeforeShutdown();
      await failActiveAutoRemediationBeforeShutdown();
      await stopBackgroundWorkers({ force: true });
    }
    if (runsWorkflowWorker) {
      await stopWorkflowQueueWorker();
    }

    await closeQueues();
    logger.info('Queues closed');

    await closeRedisConnection();
    logger.info('Redis connection closed');

    process.exit(0);
  });
};

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

// Safety net: confirmed live that a rejected promise with no attached
// .catch() anywhere in the call chain (e.g. a fire-and-forget progress
// callback whose Prisma/Redis call fails transiently -- see
// accessibility.processor.ts's onProgress/onValidatorComplete for the actual
// bug this caught) crashes the ENTIRE process on Node 15+, taking down the
// API and every other in-flight job, not just the one promise. That
// crash-and-restart is exactly what src/workers/index.ts's
// cleanupStaleActiveJobs() records as "Server restarted while job was
// processing" on the next boot.
//
// unhandledRejection: log and keep running -- deliberately, not an
// oversight. CodeRabbit flagged this on the PR that introduced it, arguing
// ECS could keep serving a process after an "uncontained failure" since
// /health doesn't check worker state; the suggested fix was to exit(1) here
// too. Not applied: a rejected promise doesn't leave the process in a
// known-corrupted state the way a synchronous throw does (Node's own
// unhandledException guidance doesn't extend to it), so it's a fundamentally
// different risk than uncaughtException below. Exiting on every unhandled
// rejection would reintroduce exactly the failure mode this handler exists
// to fix: the NEXT unguarded fire-and-forget call anywhere in this large
// codebase would still take down every other in-flight job and the whole
// API, just with a clean log line first instead of a silent crash. Logging
// and continuing costs nothing when the rejection really was isolated (the
// common case), and still surfaces every occurrence for investigation.
//
// uncaughtException: different risk profile, different response. Node's own
// guidance is that resuming after a genuine synchronous throw escaping every
// try/catch is unsafe -- some part of the stack may be in an inconsistent
// state. Log it and exit deliberately so ECS replaces the task with a clean
// one, instead of crashing silently with no log line at all (which is what
// made the original incident hard to diagnose).
process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled promise rejection (process continuing)', {
    reason: reason instanceof Error ? reason.stack ?? reason.message : reason,
    promise: String(promise),
  });
});

process.on('uncaughtException', (err) => {
  logger.error(`Uncaught exception — exiting for a clean restart: ${err.message}`, err);
  process.exit(1);
});

export default app;
