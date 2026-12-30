import {
  ECSClient,
  UpdateServiceCommand,
  DescribeServicesCommand,
  ListTasksCommand,
  DescribeTasksCommand,
} from '@aws-sdk/client-ecs';
import { randomUUID } from 'crypto';
import { logger } from '../../lib/logger';
import { isRedisConfigured } from '../../config/redis.config';
import { getRedisClient } from '../../lib/redis';
import { MAX_POLL_TIME_MS } from './yolo-client';

// On-demand orchestration for the scale-to-zero YOLO zone-detector service.
//
//   ensureYoloServiceUp()   scale the service to 1 (if down) and wait until a
//                           task is RUNNING + HEALTHY. Idempotent — a no-op when
//                           already warm. Call before a yolo detection; it
//                           registers an active-request lease up front, before
//                           the wait, and releases it again if the wait fails.
//   touchYoloIdleTimer()    releases that lease and (re)arms an idle countdown;
//                           when it elapses with no further use, scale the
//                           service back to 0. REQUIRED pair for every
//                           ensureYoloServiceUp() call, from a `finally` block
//                           so it runs even if the caller's own work throws.
//
// Requires the backend task role to allow ecs:UpdateService, DescribeServices,
// ListTasks, DescribeTasks on the cluster/service.
//
// Concurrency safety (2026-09-27): the worker runs up to 5 accessibility jobs
// at once (src/workers/index.ts), each of which can call into this module
// independently, while the detector itself serializes actual GPU work behind
// its own semaphore. Real incident this fixes: job A finishes its detection
// and arms a 10-minute idle timer; job B is still queued waiting for ITS
// detection when that timer fires outside the warm window, and
// scaleYoloServiceDown() would scale the service to 0 while job B's request
// is in flight, failing its auto-tag. activeRequestCount tracks how many
// callers are currently between "decided to use the detector" and "done with
// it" (not just mid-HTTP-call) -- scaleYoloServiceDown() checks it and skips
// the scale-down if any caller is still active; that caller's own eventual
// touchYoloIdleTimer() call re-arms a fresh countdown from ITS completion
// time, so nothing needs to be manually rescheduled.
//
// Cross-process concurrency safety (2026-12-30, #1170 review): production
// runs 2 worker tasks (var.worker_desired_count at go-live), each its own
// Node process with its own module-level activeRequestCount -- worker A's
// local count tells it nothing about worker B's in-flight detection. A's own
// idle timer firing while B is mid-detection would scale the service to 0
// out from under B, exactly the same failure the comment above describes,
// just one layer up. isSafeToScaleDown() below adds a Redis-backed shared
// active-leases sorted set and last-activity timestamp, visible to every
// process, so scaleYoloServiceDown() (and the startup resync) check real
// cross-process state instead of only this process's own -- in ADDITION to,
// never instead of, the local activeRequestCount check: a failed shared
// acquire (incrementSharedLease()) must still leave a real in-flight request
// in THIS process protected, which only the local count can do. Falls back
// to the local count alone when Redis isn't configured (a genuine
// single-process deployment, where that's already correct); when Redis IS
// configured but a read fails, fails closed (treats it as "still active",
// skips) rather than open -- losing a bit of idle-cost savings is far
// cheaper than killing another worker's in-flight detection on an
// unconfirmed reading.

const region = process.env.AWS_REGION ?? 'ap-south-1';
const ecs = new ECSClient({ region });

const CLUSTER = process.env.YOLO_ECS_CLUSTER ?? 'ninja-cluster';
const SERVICE = process.env.YOLO_ECS_SERVICE ?? 'ninja-zone-detector-service';
// Cold start = GPU instance provisioning + image pull + model load; observed at
// ~6-7 min end-to-end, so allow generous headroom (a too-short timeout throws
// YOLO_SCALE_TIMEOUT while the service is still coming up).
const READY_TIMEOUT_MS = Number(process.env.YOLO_READY_TIMEOUT_MS ?? 10 * 60 * 1000);
const POLL_MS = Number(process.env.YOLO_READY_POLL_MS ?? 10_000);
const IDLE_MS = Number(process.env.YOLO_IDLE_MS ?? 10 * 60 * 1000);

async function hasHealthyTask(): Promise<boolean> {
  const list = await ecs.send(new ListTasksCommand({
    cluster: CLUSTER, serviceName: SERVICE, desiredStatus: 'RUNNING',
  }));
  const taskArns = list.taskArns ?? [];
  if (taskArns.length === 0) return false;
  const desc = await ecs.send(new DescribeTasksCommand({ cluster: CLUSTER, tasks: taskArns }));
  return (desc.tasks ?? []).some(
    (t) => t.lastStatus === 'RUNNING' && t.healthStatus === 'HEALTHY',
  );
}

async function getDesiredCount(): Promise<number> {
  const res = await ecs.send(new DescribeServicesCommand({ cluster: CLUSTER, services: [SERVICE] }));
  return res.services?.[0]?.desiredCount ?? 0;
}

async function setDesiredCount(count: number): Promise<void> {
  await ecs.send(new UpdateServiceCommand({ cluster: CLUSTER, service: SERVICE, desiredCount: count }));
}

async function waitForHealthyTask(): Promise<void> {
  if (await hasHealthyTask()) return;

  if ((await getDesiredCount()) < 1) {
    logger.info('[YoloScaler] scaling zone-detector service to 1 (on-demand)');
    await setDesiredCount(1);
  }

  if (await pollUntilHealthy()) return;
  // One retry: a cold start that runs past READY_TIMEOUT_MS gets a second wait. The desired count is
  // checked again first, in case the service was scaled back to 0 meanwhile.
  const desired = await getDesiredCount();
  logger.warn(
    `[YoloScaler] zone-detector not healthy within ${READY_TIMEOUT_MS / 1000}s (desiredCount ${desired}) -- retrying once`,
  );
  if (desired < 1) {
    logger.info('[YoloScaler] scaling zone-detector service to 1 again (retry)');
    await setDesiredCount(1);
  }
  if (await pollUntilHealthy()) return;
  throw new Error(
    `YOLO_SCALE_TIMEOUT: zone-detector not healthy within ${READY_TIMEOUT_MS / 1000}s (after one retry)`,
  );
}

/** Polls for a healthy task for up to READY_TIMEOUT_MS; true once one is found. */
async function pollUntilHealthy(): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < READY_TIMEOUT_MS) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    if (await hasHealthyTask()) {
      logger.info(`[YoloScaler] zone-detector healthy in ${Date.now() - start}ms`);
      return true;
    }
  }
  return false;
}

// Active-request lease. Incremented once a caller has a confirmed-healthy task
// to use (ensureYoloServiceUp resolved), decremented once that caller is done
// with it (touchYoloIdleTimer, its required matching call — see callers'
// try/finally blocks). scaleYoloServiceDown refuses to scale to 0 while this
// is > 0 -- true regardless of Redis, not just a no-Redis fallback (see
// isSafeToScaleDown(): a failed shared-lease acquire below must not leave a
// real in-flight request with nothing protecting it).
let activeRequestCount = 0;

// Shared (Redis) counterpart to activeRequestCount above, visible across every
// worker process -- see the "Cross-process concurrency safety" comment at the
// top of this file. A sorted set, not a plain counter: each lease is its own
// member, scored by its own expiry (now + LEASE_TTL_SECONDS), so a crashed
// worker's never-released lease expires on its own schedule regardless of
// how much *other* workers' real activity keeps happening -- a single
// shared counter with one whole-key TTL refreshed on every touch does NOT
// have this property (any live worker's own touches keep refreshing that
// TTL forever, masking a dead worker's stale entry indefinitely).
const ACTIVE_LEASES_KEY = 'yolo:zone-detector:active-leases';
const LAST_ACTIVITY_KEY = 'yolo:zone-detector:last-activity';

// Derived from the real worst case, not a flat guess: both readiness waits
// (ensureYoloServiceUp retries once, so up to 2 * READY_TIMEOUT_MS) plus the
// actual detection call (yolo-client.ts's own MAX_POLL_TIME_MS), plus a 20
// minute margin. A shorter TTL risks expiring (and thus ignoring) a real
// in-flight lease, not just a dead one; importing MAX_POLL_TIME_MS rather
// than copying its value also means this can't quietly drift out of sync
// with it.
const LEASE_TTL_SECONDS = Math.ceil((2 * READY_TIMEOUT_MS + MAX_POLL_TIME_MS) / 1000) + 20 * 60;

// How many times to try the lease-set write before falling back (R05):
// cheap insurance against a single transient Redis blip costing this
// caller its only cross-process visibility for the whole lease's lifetime.
const LEASE_WRITE_ATTEMPTS = 3;
const LEASE_WRITE_RETRY_DELAY_MS = 150;

// How often to re-stamp LAST_ACTIVITY_KEY while this caller holds a lease
// that never actually landed in the shared set (R05): the single stamp
// incrementSharedLease() wrote at acquire time goes stale well before this
// caller is done with the service -- waitForHealthyTask() alone can run up
// to ~2*READY_TIMEOUT_MS, and the detection work after it (the caller's own
// span between ensureYoloServiceUp() returning and its matching
// touchYoloIdleTimer()) adds more on top -- both routinely longer than
// IDLE_MS. A stale stamp plus an empty lease set is exactly what
// isSafeToScaleDown() reads as "safe to scale down" on another worker,
// while this caller is still genuinely using the service. Fires at well
// under half of IDLE_MS, so last-activity never goes stale on this
// caller's watch even with one missed tick.
const LEASE_HEARTBEAT_MS = Math.max(POLL_MS, Math.floor(IDLE_MS / 2));

// Tracks the one heartbeat interval per never-written lease (R05), keyed by
// its own leaseId -- worker concurrency is 5 jobs at once (see the top
// comment), so more than one of these can be running concurrently, each its
// own caller's. Started in ensureYoloServiceUp() once incrementSharedLease()
// reports its write never landed; stopped in touchYoloIdleTimer() (the
// caller's own release) or, on a failed wait, right alongside the early
// decrementSharedLease() in ensureYoloServiceUp() itself -- never left to
// outlive either exit path.
const leaseHeartbeats = new Map<string, ReturnType<typeof setInterval>>();

function startLeaseHeartbeat(leaseId: string): void {
  const timer = setInterval(() => { void refreshSharedLastActivity(); }, LEASE_HEARTBEAT_MS);
  if (typeof timer === 'object' && timer && 'unref' in timer) {
    (timer as { unref: () => void }).unref();
  }
  leaseHeartbeats.set(leaseId, timer);
}

function stopLeaseHeartbeat(leaseId: string | null): void {
  if (leaseId === null) return;
  const timer = leaseHeartbeats.get(leaseId);
  if (timer === undefined) return;
  clearInterval(timer);
  leaseHeartbeats.delete(leaseId);
}

// Registers this caller's own lease and returns its id. The caller must
// hold onto that id and pass it back to decrementSharedLease() on release:
// ids are never pooled or guessed at release time, because a per-process
// pool shared by every concurrent caller (worker concurrency: 5 jobs at
// once, see the top comment) has no way to tell whose lease is whose once
// any one acquire fails while others succeed -- releasing a lease that was
// never this caller's would remove a DIFFERENT, genuinely active caller's
// protection instead.
//
// Only returns null when Redis isn't configured at all -- there's no
// shared mechanism to register with (R05: previously also returned null
// whenever the write itself failed, which fails OPEN from every OTHER
// process's point of view: this caller's local activeRequestCount still
// protects it in THIS process, but a lease that never made it into Redis
// is invisible to every other worker's isSafeToScaleDown() check). The
// zadd attempt gets a few retries first (cheap, see above); if it still
// never succeeds, the last-activity write below is tried anyway and
// independently, and the real leaseId is returned regardless -- a fresh
// last-activity stamp is the one thing still giving every other process a
// reason to wait, and returning null here would skip that at release time
// too (decrementSharedLease(null) is a no-op), not just at acquire time.
//
// `written` tells the caller whether the zadd loop above actually landed --
// ensureYoloServiceUp() uses it to decide whether this caller needs to keep
// heartbeating LAST_ACTIVITY_KEY itself for as long as it's waiting (see
// LEASE_HEARTBEAT_MS above): a lease that's really in the sorted set
// already protects itself via isSafeToScaleDown()'s own zcard check,
// regardless of how stale last-activity gets.
async function incrementSharedLease(): Promise<{ leaseId: string; written: boolean } | null> {
  if (!isRedisConfigured()) return null;
  const leaseId = `${process.pid}:${randomUUID()}`;
  const redis = getRedisClient();
  const expiresAt = Date.now() + LEASE_TTL_SECONDS * 1000;

  let written = false;
  for (let attempt = 1; attempt <= LEASE_WRITE_ATTEMPTS; attempt++) {
    try {
      await redis.zadd(ACTIVE_LEASES_KEY, expiresAt, leaseId);
      written = true;
      break;
    } catch (e) {
      if (attempt < LEASE_WRITE_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, LEASE_WRITE_RETRY_DELAY_MS));
      } else {
        logger.warn(
          `[YoloScaler] failed to record shared active-lease after ${LEASE_WRITE_ATTEMPTS} attempts: ${(e as Error).message}`,
        );
      }
    }
  }

  // Independent of whether the loop above ever succeeded -- see the
  // function doc comment for why this still runs either way.
  try {
    await redis.set(LAST_ACTIVITY_KEY, String(Date.now()), 'EX', LEASE_TTL_SECONDS);
  } catch (e) {
    logger.warn(`[YoloScaler] failed to record shared last-activity: ${(e as Error).message}`);
  }

  return { leaseId, written };
}

/** Best-effort re-stamp of LAST_ACTIVITY_KEY, for the heartbeat described at LEASE_HEARTBEAT_MS above. */
async function refreshSharedLastActivity(): Promise<void> {
  try {
    const redis = getRedisClient();
    await redis.set(LAST_ACTIVITY_KEY, String(Date.now()), 'EX', LEASE_TTL_SECONDS);
  } catch (e) {
    logger.warn(`[YoloScaler] heartbeat refresh of shared last-activity failed: ${(e as Error).message}`);
  }
}

async function decrementSharedLease(leaseId: string | null): Promise<void> {
  if (leaseId === null) return; // this caller never held a shared lease to release
  try {
    const redis = getRedisClient();
    await redis.zrem(ACTIVE_LEASES_KEY, leaseId);
    await redis.set(LAST_ACTIVITY_KEY, String(Date.now()), 'EX', LEASE_TTL_SECONDS);
  } catch (e) {
    logger.warn(`[YoloScaler] failed to remove shared active-lease: ${(e as Error).message}`);
  }
}

/**
 * Whether it's safe to scale the service to 0 right now. Two independent
 * gates, both required: the LOCAL active count must be 0 (true regardless
 * of Redis -- a failed shared-lease acquire above must not leave a real
 * in-flight request in this process unprotected), and -- when Redis is
 * configured -- the shared active-leases set must have no unexpired member
 * (pruning expired ones first, so a crashed worker's lease doesn't block
 * this forever) AND the shared last-activity stamp must be at least IDLE_MS
 * old. Fails closed on a Redis read error: reports "not safe" rather than
 * risk a false scale-down of a service another process is actually using.
 *
 * Re-checks the local count after every one of its own awaits (2026-12-30,
 * #1170 review part 3): a new caller's ensureYoloServiceUp() can register
 * itself between any two of these awaits (each a real round trip to Redis),
 * which makes the snapshot this function started with stale the instant
 * that happens. Bailing out as soon as that's noticed narrows the window as
 * far as a single-process check can -- finishing every remaining await on a
 * picture that's already wrong and only noticing at the very end would
 * widen it for no reason.
 */
async function isSafeToScaleDown(): Promise<boolean> {
  if (activeRequestCount > 0) return false;
  if (!isRedisConfigured()) return true;
  try {
    const redis = getRedisClient();
    await redis.zremrangebyscore(ACTIVE_LEASES_KEY, '-inf', Date.now());
    if (activeRequestCount > 0) return false;
    const count = await redis.zcard(ACTIVE_LEASES_KEY);
    if (count > 0) return false;
    if (activeRequestCount > 0) return false;
    const rawLastActivity = await redis.get(LAST_ACTIVITY_KEY);
    if (activeRequestCount > 0) return false;
    const lastActivity = rawLastActivity ? Number(rawLastActivity) : null;
    if (lastActivity === null) return true; // no record at all -- nothing recent enough to matter
    return Date.now() - lastActivity >= IDLE_MS;
  } catch (e) {
    logger.warn(`[YoloScaler] failed to read shared active-lease state, assuming still active: ${(e as Error).message}`);
    return false;
  }
}

/**
 * Ensure the yolo service is up with a HEALTHY task. Scales to 1 if needed and
 * polls until ready (or throws YOLO_SCALE_TIMEOUT). No-op when already warm.
 * Registers this caller as an active user of the service -- both locally and
 * (if configured) in the shared Redis lease set -- BEFORE scaling up and
 * waiting for readiness, not after waitForHealthyTask() resolves: that wait
 * can take up to ~20 minutes, and registering only once it's done would leave
 * that whole window with no record anywhere of this caller's intent to use
 * the service, so a DIFFERENT caller's idle timer firing mid-wait could scale
 * the very task this caller is waiting on down to 0 out from under it.
 *
 * Returns the lease id this call registered (or null only when Redis isn't
 * configured at all -- see incrementSharedLease()'s own doc comment for why
 * a failed shared write still returns a real id rather than null). The
 * caller MUST pass that id back to touchYoloIdleTimer() once done: it
 * identifies exactly this call's own lease, nothing else's, so release can
 * never mistake a different caller's genuinely active lease for its own
 * (see decrementSharedLease()).
 *
 * On failure (timeout or an ECS error), releases what it just registered --
 * callers call this from outside their own try/finally (see callers' finally
 * blocks, which wrap only the work AFTER this resolves), so nothing else
 * will ever release this lease if it throws.
 *
 * R05: when incrementSharedLease() reports its write never landed, this
 * also starts a heartbeat that keeps re-stamping LAST_ACTIVITY_KEY for as
 * long as this lease is held -- not just for this function's own wait, but
 * all the way through the caller's actual use of the service, since that's
 * the whole span this lease is meant to cover. It's stopped either here, on
 * a failed wait (alongside the early release below), or in
 * touchYoloIdleTimer() once the caller is done -- see startLeaseHeartbeat()/
 * stopLeaseHeartbeat() above.
 */
export async function ensureYoloServiceUp(): Promise<string | null> {
  activeRequestCount++;
  const lease = await incrementSharedLease();
  const leaseId = lease?.leaseId ?? null;

  if (lease && !lease.written) {
    startLeaseHeartbeat(lease.leaseId);
  }

  try {
    await waitForHealthyTask();
  } catch (e) {
    activeRequestCount = Math.max(0, activeRequestCount - 1);
    stopLeaseHeartbeat(leaseId);
    await decrementSharedLease(leaseId);
    throw e;
  }
  return leaseId;
}

// Business-hours warm window (IST, Mon-Fri). During it the idle scale-down is
// suppressed, so a scheduled pre-warm (or the day's first request) keeps the GPU
// warm all day and jobs never pay the cold start mid-window. Env is read per-call
// so it can be toggled without a redeploy; unset (either bound) = no window, pure
// on-demand. Off-hours behaviour is unchanged (scale up on demand, down when idle).
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function isWithinWarmWindow(now: Date = new Date()): boolean {
  const startEnv = process.env.YOLO_WARM_START_HOUR_IST;
  const endEnv = process.env.YOLO_WARM_END_HOUR_IST;
  if (!startEnv || !endEnv) return false;
  const start = Number(startEnv);
  const end = Number(endEnv);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const day = ist.getUTCDay();   // 0=Sun..6=Sat on the IST-shifted clock
  const hour = ist.getUTCHours();
  if (day < 1 || day > 5) return false;   // weekdays only
  return hour >= start && hour < end;
}

export async function scaleYoloServiceDown(): Promise<void> {
  if (isWithinWarmWindow()) {
    // Stay warm, and re-arm a re-check so the service self-cools shortly after the
    // window closes even if no further request comes in — no external scheduler needed.
    // This is an internal self-recheck, not a caller finishing up, so it arms the
    // timer directly rather than going through touchYoloIdleTimer() (which would
    // incorrectly release an active-request lease no caller actually released).
    logger.info('[YoloScaler] within business-hours warm window — keeping zone-detector warm');
    armIdleTimer();
    return;
  }
  if (!(await isSafeToScaleDown())) {
    // Either a caller (in this process or another) is still mid-detection, or
    // the shared-state read itself failed and this is failing closed -- either
    // way, re-arm rather than rely solely on some other caller's own eventual
    // touchYoloIdleTimer() to do it: that's still true for the "active"
    // case, but a failed Redis read has no such guarantee of a future call.
    logger.info('[YoloScaler] still active (or shared state unconfirmed) — skipping scale-down, will recheck');
    armIdleTimer();
    return;
  }
  // Re-check immediately before the UpdateService call itself (2026-12-30,
  // #1170 review part 3): isSafeToScaleDown() above already bails as soon as
  // any of ITS OWN awaits reveals a new caller, but a caller can still
  // register in the gap between that call resolving "safe" and this
  // function running again -- the boundary between two separate async calls
  // is itself just as much an await as the ones inside either one.
  //
  // This narrows that gap as far as a second check can, not closes it: a
  // caller could still register between THIS check resolving and
  // setDesiredCount(0) actually sending the request, since nothing short of
  // a distributed lock makes that instant atomic across processes. Tracked
  // as a follow-up (cross-process scale-down/acquire mutual exclusion), not
  // fixed here -- the residual window is a handful of Redis round-trips
  // wide, not the ~20-minute one this change and ensureYoloServiceUp's own
  // register-before-wait fix (above) both close.
  if (!(await isSafeToScaleDown())) {
    logger.info('[YoloScaler] a request arrived right before the scale-down call — skipping, will recheck');
    armIdleTimer();
    return;
  }
  // One more check, synchronous and local-only, after that last await and
  // right before the UpdateService call itself (R05): JS only runs other
  // code at an await point, so nothing can slip in between two purely
  // synchronous statements -- but that's an invariant of the code as
  // written today, not something enforced here. A later edit adding any
  // await between the line above and setDesiredCount(0) would silently
  // reopen exactly the gap this closes, so it's checked explicitly rather
  // than left to hold on its own.
  if (activeRequestCount > 0) {
    logger.info('[YoloScaler] a request registered locally right before the scale-down call — skipping, will recheck');
    armIdleTimer();
    return;
  }
  logger.info('[YoloScaler] scaling zone-detector service to 0 (idle)');
  try {
    await setDesiredCount(0);
  } catch (e) {
    // R05: don't just drop this on the floor -- armIdleTimer's own caller
    // (the setTimeout callback below) already .catches and logs, but
    // doesn't re-arm anything, so a persistent UpdateService failure (AWS
    // throttling, a transient API error) would otherwise leave nothing
    // scheduled to ever retry the scale-down until some future caller's own
    // touchYoloIdleTimer() happens to re-arm it -- which may be a long wait,
    // or never, outside business hours.
    logger.warn(`[YoloScaler] scale-down to 0 failed, will retry: ${(e as Error).message}`);
    armIdleTimer();
  }
}

// Debounced idle scale-down. Kept module-level; in a multi-instance backend each
// instance debounces independently and the scale-down is idempotent (a running
// detection re-arms via ensureYoloServiceUp on the next call).
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function armIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    scaleYoloServiceDown().catch((e) =>
      logger.warn(`[YoloScaler] idle scale-down failed: ${(e as Error).message}`),
    );
  }, IDLE_MS);
  // Don't keep the event loop alive just for the idle timer.
  if (typeof idleTimer === 'object' && idleTimer && 'unref' in idleTimer) {
    (idleTimer as { unref: () => void }).unref();
  }
}

/**
 * Signal that a caller which previously called ensureYoloServiceUp() is done
 * with the service — releases its active-request lease and (re)arms the idle
 * countdown. Must be called exactly once per successful ensureYoloServiceUp(),
 * with the exact lease id it returned, from a `finally` block so it always
 * runs even if the caller's own work (e.g. the detection call) throws --
 * otherwise the lease leaks and the service can never scale down again (and,
 * R05, so does any heartbeat still refreshing LAST_ACTIVITY_KEY for it).
 */
export function touchYoloIdleTimer(leaseId: string | null): void {
  activeRequestCount = Math.max(0, activeRequestCount - 1);
  stopLeaseHeartbeat(leaseId);
  void decrementSharedLease(leaseId); // best-effort; already catches its own errors
  armIdleTimer();
}

/**
 * Call once at worker startup (alongside startBackgroundWorkers()). The idle
 * timer above lives only in this process's memory, armed by
 * touchYoloIdleTimer() once a real detection finishes -- a fresh process has
 * no memory of any detection that ran before it started. If the service was
 * left at a non-zero desiredCount by the previous process (a restart/deploy
 * mid-cooldown, or mid-detection), nothing would ever scale it back down
 * until the next real job happens to run to completion, which might be a
 * long wait outside business hours (or never, if none arrives) -- the GPU
 * would simply stay up. Checking desiredCount here and arming the idle timer
 * if it's already warm closes that gap without waiting for a real request.
 * Arms under the same rule as every other timer: when it fires,
 * scaleYoloServiceDown() decides using the shared (cross-process) active
 * count and last-activity stamp, not anything local to this fresh process --
 * this function's only job is to make sure *some* timer exists to ask.
 * Non-fatal: a failed check here must never block startup.
 */
export async function resyncIdleTimerOnStartup(): Promise<void> {
  try {
    const desired = await getDesiredCount();
    if (desired > 0) {
      logger.info(
        `[YoloScaler] zone-detector already at desiredCount ${desired} on startup — arming idle timer`,
      );
      armIdleTimer();
    }
  } catch (e) {
    // R05: a failed read here is exactly the case this function exists to
    // handle, not just an unrelated error to swallow -- if the service was
    // actually left warm and this read fails, doing nothing would mean no
    // timer is ever armed to find that out later either, which is the same
    // "GPU just stays up" gap described above, just caused by a startup API
    // error instead of a missing check. Arm anyway: scaleYoloServiceDown()
    // re-reads the real shared state for itself when the timer fires, so
    // the worst case is one needless recheck, not a wrong scale-down.
    logger.warn(
      `[YoloScaler] failed to read zone-detector desiredCount on startup — arming idle timer anyway: ${(e as Error).message}`,
    );
    armIdleTimer();
  }
}

/** Exported for tests — cancel any pending idle timer. */
export function __clearYoloIdleTimerForTest(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

/** Exported for tests — reset the active-request lease count to 0. */
export function __resetYoloActiveRequestCountForTest(): void {
  activeRequestCount = 0;
}

/** Exported for tests — stop and forget every still-running lease heartbeat. */
export function __clearYoloLeaseHeartbeatsForTest(): void {
  for (const timer of leaseHeartbeats.values()) clearInterval(timer);
  leaseHeartbeats.clear();
}
