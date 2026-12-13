#!/usr/bin/env node
/**
 * QC regression corpus runner.
 *
 * Drives each corpus title through the REAL product path -- upload, start
 * Full Auto Mode, poll to completion, download the remediated PDF -- then
 * hands both the source and the output to the standalone measure.py
 * (pikepdf, no Ninja code imported) for independent structural metrics.
 * Deliberately does not trust Ninja's own validators/logs for these
 * numbers: QC finding F-22 was Ninja's own log saying "Applied" while the
 * file disagreed.
 *
 * Nothing here ever logs a real filename, title, or ISBN -- only the
 * anonymous corpus id (T1, T2, ...) from manifest.json, which itself lives
 * outside git in QC_CORPUS_DIR together with every baseline/run JSON. See
 * README.md in this directory for the manifest format and setup.
 *
 * Usage (see README.md for the full walkthrough):
 *   npx tsx scripts/qc-regression/run-corpus.ts run              --titles T1,T2
 *   npx tsx scripts/qc-regression/run-corpus.ts capture --run 1  --titles T1,T2
 *   npx tsx scripts/qc-regression/run-corpus.ts capture --run 2  --titles T1,T2
 *   npx tsx scripts/qc-regression/run-corpus.ts capture --run 1  --titles T6 --job-id <existingJobId>
 *     -- attach to a job this script already created instead of uploading
 *        fresh; single title only, capture only. Two reuse shapes (see
 *        attachToExistingJob): a zero-round job (upload + initial audit +
 *        upload-time AI analysis complete, Auto Mode never started) skips
 *        upload and runs Auto Mode as normal; a job whose Auto Mode already
 *        ran to a real stop server-side (e.g. this script's own process was
 *        killed mid-run but the server-side loop kept going) skips upload
 *        AND the Auto Mode run, going straight to download+measure.
 *   npx tsx scripts/qc-regression/run-corpus.ts finalize-baseline --titles T1,T2
 *   npx tsx scripts/qc-regression/run-corpus.ts check             --titles T1,T2
 *   npx tsx scripts/qc-regression/run-corpus.ts compare           --titles T1,T2 [--from 1 --to 2]
 *     -- diffs two already-captured runs directly (no pipeline run, no
 *        network call) -- defaults to capture1 vs capture2.
 *
 * Required env vars: QC_CORPUS_DIR, QC_AUTH_TOKEN. Optional: QC_API_BASE
 * (defaults to the staging API), QC_PYTHON (defaults to "python").
 */
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required env var ${name} -- see scripts/qc-regression/README.md`);
    process.exit(2);
  }
  return v;
}

const QC_CORPUS_DIR = requireEnv('QC_CORPUS_DIR');
const AUTH_TOKEN = requireEnv('QC_AUTH_TOKEN');
const API_BASE = process.env.QC_API_BASE || 'https://d1ruc3qmc844x9.cloudfront.net/api/v1';
const PYTHON = process.env.QC_PYTHON || 'python';
const MEASURE_PY = path.join(__dirname, 'measure.py');
const BASELINES_DIR = path.join(QC_CORPUS_DIR, 'baselines');
const RUNS_DIR = path.join(QC_CORPUS_DIR, 'runs');

// Metrics where a HIGHER value is a regression -- the gate's own concern.
// Mirrors measure.py's own DELTA_KEYS plus the additional metrics this
// corpus effort specifically asked for (noise/duplicate/generic alt text,
// empty-content Figures, more Figures on a page than the source has).
const REGRESSION_METRICS = [
  'figures_without_alt',
  'tables_without_th',
  'li_not_in_l',
  'top_level_floats',
  'reading_order_backward_jumps',
  'pages_running_head_tagged_as_content',
  'text_ops_untagged',
  'heading_level_skips',
  'alt_noise_words',
  'alt_generic',
  'alt_duplicate',
  'figures_content_empty',
  'pages_more_figures_than_source',
  // measure.py v0.3: a content ref no /Pg or the /ParentTree can resolve
  // to a real page -- see MUST_BE_ZERO_METRICS' own comment for why this
  // is additionally gated at an unconditional zero, not just tracked here.
  'mcrs_page_unresolved',
  // measure.py v0.2: catches Ninja overwriting or losing good existing
  // alt text -- two corpus titles already carry publisher-written alt
  // (per the measurer author's own note), so this must be gated, not
  // just reported.
  'source_alt_lost',
  // measure.py v0.4 (2026-11-28): confirmed real on T1's own corpus run --
  // every one of Ninja's 4 link-creation fixers built a /Link annotation
  // with no /Contents accessible description at all (30/30 on T1). Moved
  // OUT of MUST_BE_ZERO_METRICS (2026-11-29, ahead of the six-title
  // baseline run): the underlying link-creation fixers aren't in scope for
  // the PRs landing before that run, so an unconditional-zero gate would
  // simply refuse to finalize any title that creates a link at all. Stays
  // here -- a known, reported failure (today's count becomes the baseline
  // floor) rather than a silently-ignored one: still gated against
  // REGRESSING past whatever this run's own baseline records.
  'links_without_contents',
  // measure.py v0.5 (2026-11-29, QC Theme E: tables and lists). All
  // structure-tree or content-stream counts, higher-is-worse:
  //  - th_without_scope: was always tracked, but before v0.5 it read /Scope
  //    only from a bare /A dictionary and so counted every TH Ninja's own
  //    writer scoped (it always emits the /A array form) as unscoped.
  //  - tables_without_summary: Summary in the /Table-owner attribute dict,
  //    which is what Acrobat's "Table summary" rule reads.
  //  - lbl_lbody_not_in_li / l_illegal_children / li_illegal_children: list
  //    legality beyond li_not_in_l (Acrobat's "List items" rule).
  //  - nested_mcid_spans / artifact_inside_tagged: marked-content nesting
  //    defects in page content streams.
  //  - figures_labelled_table: a Figure carrying (or next to) a "Table N"
  //    label -- a table tagged as a Figure.
  //  - pdfx_claim: a stale PDF/X conformance claim (0 or 1).
  // A baseline finalized before v0.5 has none of these keys, and check only
  // compares keys the baseline recorded -- re-finalize baselines to gate them.
  'th_without_scope',
  'tables_without_summary',
  'lbl_lbody_not_in_li',
  'l_illegal_children',
  'li_illegal_children',
  'nested_mcid_spans',
  'artifact_inside_tagged',
  'figures_labelled_table',
  'pdfx_claim',
  // measure.py v0.6 (QC Theme C): bookmarks with no matching heading plus
  // headings with no matching bookmark (same page, same nesting). Null --
  // skipped -- when the outline and heading list are too long to compare.
  // bookmarks_top_level stays structural (exact-match), not a direction.
  'outline_heading_mismatch',
  // measure.py v0.7: non-blank text inside /Artifact whose position lies
  // in the header/footer margin bands -- body text, a title, or an index
  // entry hidden from assistive tech as if it were a running head or page
  // number. Was informational-only (no baseline carried the key yet); now
  // gated ahead of the second baseline capture (2026-12-06), per the
  // README's own note that it can join this list once baselines do.
  // artifact_body_text_pages stays informational -- only the run count is
  // gated here.
  'artifact_body_text_runs',
] as const;

// Every other metric in measure.py's own output is informational (reported
// in the diff for context) but never fails `check` on its own -- EXCEPT the
// two lists immediately below, which get a tolerance in finalize-baseline
// (because they're genuinely AI-influenced) without being treated as
// higher-is-worse regressions the way REGRESSION_METRICS is.

// Noise-tolerant but NOT a regression direction -- e.g. alt_median_chars
// (2026-11-25, see git log): genuine AI wording variance run to run with no
// inherent "higher is worse" meaning. Gets a tolerance; never gates `check`.
// alt_over_250_chars joins it 2026-11-27: confirmed real on T1/T4/T5's own
// post-fix double captures -- a 1-off swing on EVERY title despite zero
// alt_cross_run_divergent/alt_missing_one_run, i.e. genuine wording-length
// variance on otherwise-grounded, non-fabricated alt text, not a defect.
// It was previously uncategorized (neither list), which finalizeBaseline's
// own exact-match gate treated as a real structural mismatch and refused
// to baseline over -- the same false-alarm shape this whole list exists to
// avoid for alt_median_chars.
// alt_noise_words_new joins 2026-12-08 (second-baseline capture): the
// README already documented it as informational-only (v0.2+, only computed
// when --source is given), but it was never actually added to any of the
// three exemption lists, so it fell into the structural (exact-match)
// bucket by default and got flagged as a false "concern" on T2's own
// capture1-vs-capture2 diff (0 -> 1). Tooling bug, not a baseline
// regression -- see docs/qc/intended-baseline-changes.md's second-baseline
// section.
const NOISE_TOLERANT_METRICS = ['alt_median_chars', 'alt_over_250_chars', 'alt_noise_words_new'] as const;

// Formerly quarantined (2026-11-25 - 2026-11-28, see git log): run-to-run
// instability here was a real PRODUCT BUG, not noise to paper over with a
// tolerance -- the same book getting a different heading structure for a
// customer between two otherwise-identical runs. Confirmed live: T1's two
// captures showed h2:20 vs h2:2 (and matching swings in h3-h6) -- a
// uniform off-by-one level shift, not small jitter. The root cause (a
// non-deterministic/ordering-dependent heading-level decision) was fixed
// by the heading amplifier + cluster-match work (PRs #885/#891) -- h1-h6
// have been byte-identical run-to-run on T1/T4/T5 since, confirmed again
// on this T1-T6 run (2026-11-28), so moved back into the normal structural
// (exact-match) bucket per the user's own instruction. Left empty (not
// deleted) in case a future regression needs this mechanism again.
const QUARANTINED_METRICS = [] as const;

// Must-be-zero (2026-11-25, see git log) -- a STRONGER bar than
// REGRESSION_METRICS' own "don't exceed whatever the baseline measured":
// these two must be exactly 0 on every capture, baseline or not, full
// stop. figures_content_empty: a Figure with no image/vector/text/
// annotation content at all is always a defect (either it shouldn't have
// been tagged a Figure in the first place, or something dropped its real
// content) -- confirmed live, T4's own page-90 divergence was exactly
// this shape, and it got hallucinated, page-irrelevant alt text once
// created. mcrs_page_unresolved: measure.py v0.3's own new metric -- a
// content ref (/MCID) neither its own /Pg, an ancestor's /Pg, nor the
// document's /ParentTree can resolve to a real page is content a screen
// reader can never place at all, a real PDF/UA defect regardless of how
// it happened. Both are ALSO in REGRESSION_METRICS/tracked as tolerant
// (so finalize-baseline still records a tolerance for them, in case this
// bar is ever relaxed) -- this list adds the additional, unconditional
// zero requirement on top, checked separately in both finalize-baseline
// and checkAgainstBaseline. links_without_contents was briefly a third
// entry here (2026-11-28, same day it was first found) but moved back OUT
// 2026-11-29, ahead of the six-title baseline run -- see its own comment
// in REGRESSION_METRICS above; it's a known, reported failure now, not an
// unconditional one.
export const MUST_BE_ZERO_METRICS = ['figures_content_empty', 'mcrs_page_unresolved'] as const;

interface ManifestEntry {
  file: string;
  axis: string;
}

export interface RunnerResult {
  id: string;
  axis: string;
  jobId: string;
  wallSeconds: number;
  aiCostUsd: number;
  rounds: number;
  stopReason: string;
  measured: Record<string, unknown>; // measure.py's own top-level JSON, unmodified
  axes4?: unknown; // only present when --axes4 was passed for this run
  deployedCommitSha?: string | null; // via /health, fetched once per capture invocation
  // Set when this capture attached to an already-analysed job via --job-id
  // (see attachToExistingJob) instead of uploading a fresh file -- e.g. a
  // locally-killed run-corpus process left the job's own upload+analysis
  // already paid for and complete on staging. jobId above is always that
  // same id in this case; this field just records that it was a reuse, not
  // a fresh upload, so a saved capture's provenance is traceable.
  reusedJobId?: string | null;
  // Seam C's zone-detection cache outcome for this job (hit/miss/lookup_failed/
  // store_failed/skipped_mismatch/skipped_no_tenant -- see SeamCTagResult),
  // null when the title didn't go through Seam C tagging at all. Added
  // 2026-11-26 (see git log) specifically to make this cache's own silent
  // failure mode (falls through to normal, non-deterministic detection)
  // observable per capture, without AWS log access.
  zoneDetectionCache?: unknown;
  // Forward-looking, not populated by anything today (2026-11-26): the
  // separately-planned AI response cache (approved in principle, not yet
  // built) would make capture2's Gemini calls reuse capture1's own cached
  // responses on a cache hit -- exactly the "not an independent sample"
  // case assertIndependentSamples below must refuse on, once this field
  // exists and starts getting populated (mirrors zoneDetectionCache's own
  // {outcome: ...} shape by convention; whatever the real field ends up
  // being called, wire it here rather than silently trusting a hit).
  aiResponseCache?: { outcome?: string } | null;
  // Per-job count of draftComplexImageBaseline's hasGroundedWordOverlap
  // guard rejecting an otherwise-real drafted shortAlt (2026-11-26, see
  // AiSuggestionResult.altTextGuardRejected in ai-analysis.service.ts) --
  // fetched so the guard's real false-reject rate can be measured per
  // title in this double capture, not assumed.
  altTextGuardRejections?: number | null;
  // Highest job.output.memoryHeartbeat.rssBytes observed across the whole
  // Auto Mode run (polled every 15s alongside auto-mode/status) -- the
  // heartbeat itself only ever holds its latest sample, never a running
  // peak, so this script tracks the max client-side. null when the title
  // never produced a single heartbeat sample (e.g. zero rounds).
  peakRssBytes?: number | null;
  // Per-round max event-loop lag/longest-block/staleSkipped/cost, straight
  // from GET /admin/reports/apply-timing/:jobId -- see
  // printRoundTiming's own doc comment. Persisted here (not just printed)
  // so a saved run/capture JSON carries its own diagnostic detail without
  // needing to re-query the job later.
  roundTiming?: ApplyTimingReport;
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

function loadManifest(): Record<string, ManifestEntry> {
  const p = path.join(QC_CORPUS_DIR, 'manifest.json');
  if (!existsSync(p)) {
    console.error(`No manifest at ${p} -- see scripts/qc-regression/README.md`);
    process.exit(2);
  }
  return JSON.parse(readFileSync(p, 'utf-8'));
}

function resolveTitles(manifest: Record<string, ManifestEntry>, arg?: string): string[] {
  const ids = arg ? arg.split(',').map((s) => s.trim()) : Object.keys(manifest);
  for (const id of ids) {
    if (!manifest[id]) {
      console.error(`Unknown corpus id "${id}" -- not in manifest.json`);
      process.exit(2);
    }
  }
  return ids;
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Real bug, found live running this for real (2026-11-24): a bare "fetch
// failed" (a network-level throw -- DNS/TCP, never reached the server, no
// response at all) killed an entire title outright, twice in a row across
// a long multi-title batch. Retrying is safe here specifically because the
// request never reached the server in this failure mode -- nothing to
// double-apply. Only retries a genuine network-level throw or a 5xx
// response (both plausibly transient); a 4xx is a real, deterministic
// rejection and fails immediately as before.
async function api(method: string, urlPath: string, body?: unknown): Promise<any> {
  const maxAttempts = 4;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(`${API_BASE}${urlPath}`, {
        method,
        headers: {
          Authorization: `Bearer ${AUTH_TOKEN}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) {
        const text = (await res.text()).slice(0, 500);
        if (res.status >= 500 && attempt < maxAttempts) {
          console.error(`  [retry ${attempt}/${maxAttempts}] ${method} ${urlPath} -> HTTP ${res.status}, retrying in ${attempt * 3}s...`);
          await sleep(attempt * 3000);
          continue;
        }
        throw new Error(`${method} ${urlPath} -> HTTP ${res.status}: ${text}`);
      }
      return res.json();
    } catch (err) {
      lastErr = err;
      const isNetworkError = err instanceof TypeError || (err instanceof Error && /fetch failed/i.test(err.message));
      if (isNetworkError && attempt < maxAttempts) {
        console.error(`  [retry ${attempt}/${maxAttempts}] ${method} ${urlPath} -> ${err instanceof Error ? err.message : err}, retrying in ${attempt * 3}s...`);
        await sleep(attempt * 3000);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function uploadAndStartJob(id: string, filePath: string): Promise<string> {
  const fileName = path.basename(filePath); // only ever used as a request param, never logged
  const size = statSync(filePath).size;

  const presign = await api('POST', '/uploads/presign', {
    fileName,
    contentType: 'application/pdf',
    fileSize: size,
  });

  // Streamed, not buffered whole into memory -- a 60MB+ corpus title read
  // via readFileSync, on top of everything else this session runs
  // concurrently, was enough to trip Claude Code's own low-memory
  // background-task reaper mid-upload (2026-11-27, T3's 408pp/60MB file).
  // A fresh stream per attempt: a Node ReadStream is single-use, unlike the
  // Buffer this replaces, which the old retry loop re-sent byte-for-byte on
  // each attempt. S3 PUT is idempotent (same bytes, same key) -- safe to
  // retry on a transient network-level failure, same reasoning as api()'s
  // own retry. `duplex: 'half'` is required by Node's fetch/undici whenever
  // the body is a stream rather than a Buffer/string.
  let putOk = false;
  for (let attempt = 1; attempt <= 4 && !putOk; attempt++) {
    try {
      const put = await fetch(presign.data.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(size) },
        body: createReadStream(filePath),
        duplex: 'half',
      } as RequestInit);
      if (!put.ok) throw new Error(`HTTP ${put.status}`);
      putOk = true;
    } catch (err) {
      if (attempt >= 4) throw new Error(`[${id}] S3 PUT failed after ${attempt} attempts: ${err instanceof Error ? err.message : err}`);
      console.error(`  [retry ${attempt}/4] [${id}] S3 PUT -> ${err instanceof Error ? err.message : err}, retrying in ${attempt * 3}s...`);
      await sleep(attempt * 3000);
    }
  }

  await api('POST', `/uploads/${presign.data.fileId}/confirm`);
  // fullAutoMode: false -- see the second wait loop below for why. Without
  // this, Job.fullAutoMode resolves to null, which inherits this tenant's
  // own aiRemediation.fullAutoModeDefault (true) -- the backend would then
  // auto-start its OWN Auto Mode loop the moment the upload-time AI
  // analysis below finishes (accessibility.processor.ts), on top of the
  // explicit /auto-mode/start this script already calls -- exactly the
  // double-trigger this fix removes, not just delays.
  const audit = await api('POST', '/pdf/audit-file', { fileId: presign.data.fileId, fullAutoMode: false });
  const jobId = audit.data.jobId;
  console.log(`[${id}] job ${jobId} created, waiting for initial audit...`);

  // Real bug, found live (2026-11-24): /pdf/audit-file only STARTS the
  // initial audit asynchronously -- calling /auto-mode/start immediately
  // afterward races it, since Auto Mode needs a completed audit report to
  // work from. Poll the plain job-status endpoint (not auto-mode/status)
  // until the initial audit itself has actually finished.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const jobStatus = await api('GET', `/pdf/job/${jobId}/status`);
    const s = jobStatus.data.status;
    if (s === 'COMPLETED') break;
    if (s === 'FAILED') throw new Error(`[${id}] job ${jobId} initial audit failed: ${jobStatus.data.error}`);
    await sleep(5000);
  }

  // Real bug, found live (2026-11-30, T6): job.status COMPLETED means the
  // initial AUDIT finished -- but that same worker job then runs a SEPARATE
  // upload-time AI analysis pass afterward (accessibility.processor.ts),
  // which can take tens of minutes on a large title. This script used to
  // call /auto-mode/start right after the audit alone, so its own explicit
  // loop ran concurrently with that still-in-flight upload-time pass for as
  // long as 33 minutes (confirmed on T6). fullAutoMode: false above already
  // makes the backend's own second trigger permanently impossible for jobs
  // this script creates; this wait additionally avoids starting the
  // explicit loop before the upload-time pass's own AiAnalysis rows exist,
  // so the first real round doesn't waste a pass re-analyzing the same
  // issues concurrently. job.input.aiAnalysisProgress.completedAt (set by
  // that same worker callback, see accessibility.processor.ts) is the one
  // signal for "that pass is actually done" -- getAuditResult's own
  // response never surfaces it, so this reads the full job record instead.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const job = await api('GET', `/jobs/${jobId}`);
    const aiAnalysisProgress = job.data?.input?.aiAnalysisProgress as { completedAt?: string } | undefined;
    if (aiAnalysisProgress?.completedAt) break;
    await sleep(5000);
  }
  return jobId;
}

// Attaches to a job this script already created and fully analysed in an
// EARLIER, since-interrupted invocation. Two distinct shapes, both found
// live from the same underlying cause (a local run-corpus process killed
// by a memory-pressure reaper, with the server-side job continuing
// independently of this script's own polling):
//  - Zero Auto Mode progress (2026-11-30, T6): the kill landed right after
//    upload -- initial audit + upload-time AI analysis finished and were
//    simply never used. Re-uploading from scratch would redo and re-bill
//    that analysis pass for no reason.
//  - Auto Mode already run to a real terminal stop (2026-12-01, T3 run2):
//    the kill landed mid-run, but the server-side loop
//    (auto-remediation-loop.service.ts) kept going on its own and finished
//    a full, paid-for run before this script ever retried. Discarding that
//    and starting over would double the AI spend and risk a non-matching
//    "run2" result; reusing it (alreadyCompleted: true) skips both the
//    upload AND calling /auto-mode/start again -- runOne reads the
//    already-settled result directly instead of starting a second run.
// Both preconditions below (initial audit COMPLETED, aiAnalysisProgress set)
// are the same two uploadAndStartJob's own waits establish before calling
// /auto-mode/start. A job that's neither fresh nor finished -- Auto Mode
// genuinely mid-run right now -- is refused outright: attaching to it would
// race whatever's already in flight.
async function attachToExistingJob(id: string, jobId: string): Promise<{ jobId: string; alreadyCompleted: boolean }> {
  const job = await api('GET', `/jobs/${jobId}`);
  const status = job.data?.status;
  if (status !== 'COMPLETED') {
    throw new Error(`[${id}] cannot reuse job ${jobId}: initial audit status is ${status}, expected COMPLETED`);
  }
  const aiAnalysisProgress = job.data?.input?.aiAnalysisProgress as { completedAt?: string } | undefined;
  if (!aiAnalysisProgress?.completedAt) {
    throw new Error(`[${id}] cannot reuse job ${jobId}: upload-time AI analysis has not completed (aiAnalysisProgress.completedAt is unset)`);
  }

  const autoStatus = await api('GET', `/pdf/${jobId}/auto-mode/status`);
  const roundsRun = autoStatus.data.autoRoundsCompleted > 0 || autoStatus.data.autoCostSpentUsd > 0;

  if (roundsRun && autoStatus.data.autoStatus === 'stopped') {
    console.log(
      `[${id}] reusing job ${jobId} -- Auto Mode already completed server-side ` +
      `(${autoStatus.data.autoRoundsCompleted} round(s), $${autoStatus.data.autoCostSpentUsd}, ` +
      `stopReason=${autoStatus.data.autoStopReason}) -- skipping upload and the Auto Mode run itself`
    );
    return { jobId, alreadyCompleted: true };
  }
  if (roundsRun) {
    throw new Error(
      `[${id}] cannot reuse job ${jobId}: Auto Mode is mid-run (status=${autoStatus.data.autoStatus}), ` +
      `${autoStatus.data.autoRoundsCompleted} round(s) and $${autoStatus.data.autoCostSpentUsd} spent -- ` +
      `neither a fresh untouched job nor one that's actually finished`
    );
  }

  const timing = await fetchRoundTiming(jobId);
  if (timing.rounds.length > 0 || timing.reauditRounds.length > 0) {
    throw new Error(
      `[${id}] cannot reuse job ${jobId}: apply-timing report already has ${timing.rounds.length} apply_fixes ` +
      `round(s) and ${timing.reauditRounds.length} reaudit round(s) -- this is not a fresh, untouched job`
    );
  }

  console.log(`[${id}] reusing job ${jobId} (initial audit + upload-time AI analysis already complete, 0 rounds run) -- skipping upload`);
  return { jobId, alreadyCompleted: false };
}

async function runFullAutoMode(
  id: string,
  jobId: string
): Promise<{ wallSeconds: number; aiCostUsd: number; rounds: number; stopReason: string; lastError: { message: string; at: string } | null; peakRssBytes: number | null }> {
  await api('POST', `/pdf/${jobId}/auto-mode/start`, {});
  const start = Date.now();
  let status: any;
  // job.output.memoryHeartbeat (auto-remediation-loop.service.ts's
  // writeMemoryHeartbeat) overwrites itself every tick -- only the LATEST
  // sample, never a running peak. Polled alongside auto-mode/status at the
  // same 15s cadence so this script can track the true peak itself, since
  // nothing server-side does.
  let peakRssBytes: number | null = null;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    status = await api('GET', `/pdf/${jobId}/auto-mode/status`);
    // Real bug, found live (2026-11-24): the very first poll right after
    // starting can race the state write and see a transient pre-start
    // value (autoStatus not yet 'running', autoStopReason still null) --
    // only 'stopped' is a confirmed terminal value (seen consistently all
    // session); anything else, including an unrecognized transient state,
    // means keep polling rather than treating it as already settled.
    if (status.data.autoStatus === 'stopped') break;
    console.log(`  [${id}] status=${status.data.autoStatus} round ${status.data.autoRoundsCompleted} $${status.data.autoCostSpentUsd.toFixed(2)} spent so far...`);
    const obs = await fetchAuditResultObservability(jobId);
    if (typeof obs.memoryHeartbeatRssBytes === 'number') {
      peakRssBytes = peakRssBytes === null ? obs.memoryHeartbeatRssBytes : Math.max(peakRssBytes, obs.memoryHeartbeatRssBytes);
    }
    await sleep(15000);
  }
  return {
    wallSeconds: (Date.now() - start) / 1000,
    aiCostUsd: status.data.autoCostSpentUsd,
    rounds: status.data.autoRoundsCompleted,
    stopReason: status.data.autoStopReason,
    // Real err.message + first stack frame for the loop's own last
    // 'error' stop (auto-remediation-loop.service.ts) -- without this, a
    // job that errors here needs AWS CloudWatch access to diagnose at all
    // (confirmed real, 2026-11-27: a NUL-byte Postgres write rejection).
    lastError: status.data.autoLoopLastError ?? null,
    peakRssBytes,
  };
}

/**
 * Both fields come from the SAME GET /pdf/job/:jobId/audit/result response
 * -- one fetch, not two. Non-fatal by design (same reasoning as each
 * field's own backend code): an observability read must never fail the
 * capture itself.
 */
async function fetchAuditResultObservability(jobId: string): Promise<{ zoneDetectionCache: unknown; altTextGuardRejections: number | null; memoryHeartbeatRssBytes: number | null }> {
  try {
    const res = await api('GET', `/pdf/job/${jobId}/audit/result`);
    return {
      zoneDetectionCache: res.data?.zoneDetectionCache ?? null,
      altTextGuardRejections: res.data?.altTextGuardRejections ?? null,
      memoryHeartbeatRssBytes: res.data?.memoryHeartbeat?.rssBytes ?? null,
    };
  } catch (err) {
    console.error(`  [${jobId}] failed to fetch audit-result observability fields (non-fatal): ${err instanceof Error ? err.message : err}`);
    return { zoneDetectionCache: null, altTextGuardRejections: null, memoryHeartbeatRssBytes: null };
  }
}

async function downloadRemediated(jobId: string, outPath: string) {
  // Same retry reasoning as api()/the S3 PUT above -- a GET download is
  // safe to retry on a transient network-level failure.
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(`${API_BASE}/pdf/${jobId}/remediation/download`, {
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      writeFileSync(outPath, Buffer.from(await res.arrayBuffer()));
      return;
    } catch (err) {
      if (attempt >= 4) throw new Error(`download failed after ${attempt} attempts: ${err instanceof Error ? err.message : err}`);
      console.error(`  [retry ${attempt}/4] download -> ${err instanceof Error ? err.message : err}, retrying in ${attempt * 3}s...`);
      await sleep(attempt * 3000);
    }
  }
}

// ---------------------------------------------------------------------------
// axes4 PAC (opt-in; a single shared, GLOBAL quota -- never called by
// default, only when --axes4 is passed to `capture --run 1`)
// ---------------------------------------------------------------------------

interface Axes4Quota {
  configured: boolean;
  pagesUsedThisPeriod: number;
  pagesLimitThisPeriod: number;
  periodResetAt: string | null;
}

async function getAxes4Quota(): Promise<Axes4Quota> {
  const res = await api('GET', '/pdf/axes4/quota');
  return res.data;
}

async function runAxes4Pac(jobId: string): Promise<unknown> {
  const res = await api('POST', `/pdf/${jobId}/pac-report/live`);
  return res.data;
}

// ---------------------------------------------------------------------------
// Round-level timing/lag report (GET /admin/reports/apply-timing/:jobId --
// see src/routes/admin/reports.routes.ts). Fetched and printed for every
// run, not opt-in: this is exactly the data a T2-class ECS health-check
// kill needs to diagnose, and it's a single cheap GET against data the
// job's own run already produced -- no reason to make a reader go dig for
// it separately. Requires the caller to be ADMIN (same QC_AUTH_TOKEN as
// every other call here).
// ---------------------------------------------------------------------------

interface ApplyTimingRound {
  cycleNumber: number;
  startedAt: string;
  completedAt: string;
  appliedCount: number | null;
  failedCount: number | null;
  timingBySuggestionTypeMs: Record<string, { count: number; totalMs: number }> | null;
  saveMs: number | null;
  maxEventLoopLagMs: number | null;
  longestBlock: { name: string; durationMs: number } | null;
  staleSkippedByType: Record<string, number> | null;
  concurrentSuggestionTypes: string[] | null;
  declinedExistingContentByType: Record<string, number> | null;
  alreadyTaggedSkippedByType: Record<string, number> | null;
}
interface ReauditTimingRound {
  cycleNumber: number;
  startedAt: string;
  completedAt: string;
  parseMs: number | null;
  timingByValidatorLaneMs: Record<string, number> | null;
  maxEventLoopLagMs: number | null;
  longestBlock: { name: string; durationMs: number } | null;
}
interface AiAnalysisTimingRound {
  cycleNumber: number;
  startedAt: string;
  completedAt: string;
  costUsd: number | null;
  maxEventLoopLagMs: number | null;
}
interface ApplyTimingReport {
  jobId: string;
  rounds: ApplyTimingRound[];
  reauditRounds: ReauditTimingRound[];
  aiAnalysisRounds: AiAnalysisTimingRound[];
}

async function fetchRoundTiming(jobId: string): Promise<ApplyTimingReport> {
  const res = await api('GET', `/admin/reports/apply-timing/${jobId}`);
  return res.data;
}

/** Prints one line per round (ai_analysis/apply_fixes/reaudit, aligned
 * positionally by index -- runRound always calls them in that order, and
 * apply_fixes/reaudit are simply absent for a round that found nothing
 * actionable/applied nothing, same assumption a human reading the raw
 * timestamps would make). Max event-loop lag and the longest single block
 * are the two numbers that decide whether a slow round is "expensive but
 * fine" or "the next ECS health-check kill" -- see RemediationCycleEvent.
 * maxEventLoopLagMs/longestBlock's own doc comments. */
function printRoundTiming(id: string, report: ApplyTimingReport): void {
  const n = Math.max(report.aiAnalysisRounds.length, report.rounds.length, report.reauditRounds.length);
  console.log(`  [${id}] round timing (ai_analysis / apply_fixes / reaudit max event-loop lag, longest block):`);
  for (let i = 0; i < n; i++) {
    const a = report.aiAnalysisRounds[i];
    const ap = report.rounds[i];
    const ra = report.reauditRounds[i];
    const costStr = a?.costUsd != null ? `$${a.costUsd.toFixed(2)}` : '$?';
    const aiLag = a?.maxEventLoopLagMs != null ? `${a.maxEventLoopLagMs}ms` : '-';
    const applyLag = ap?.maxEventLoopLagMs != null ? `${ap.maxEventLoopLagMs}ms` : '-';
    const applyBlock = ap?.longestBlock ? ` (longest: ${ap.longestBlock.name} ${ap.longestBlock.durationMs}ms)` : '';
    const reauditLag = ra?.maxEventLoopLagMs != null ? `${ra.maxEventLoopLagMs}ms` : '-';
    const reauditBlock = ra?.longestBlock ? ` (longest: ${ra.longestBlock.name} ${ra.longestBlock.durationMs}ms)` : '';
    console.log(
      `    round ${i + 1}: cost=${costStr} ai_analysis=${aiLag} apply_fixes=${applyLag}${applyBlock} reaudit=${reauditLag}${reauditBlock}`
    );
    const stale = ap?.staleSkippedByType;
    if (stale && Object.values(stale).some((v) => v > 0)) {
      console.log(`      staleSkipped: ${JSON.stringify(stale)}`);
    }
    if (ap?.concurrentSuggestionTypes && ap.concurrentSuggestionTypes.length > 0) {
      console.log(`      concurrent this round (totalMs sums overlap wall-clock, not a double count): ${ap.concurrentSuggestionTypes.join(', ')}`);
    }
    // Neither of these is zero-filled (unlike staleSkippedByType) -- only
    // printed when there's actually something to show.
    if (ap?.declinedExistingContentByType && Object.keys(ap.declinedExistingContentByType).length > 0) {
      console.log(`      declinedExistingContent: ${JSON.stringify(ap.declinedExistingContentByType)}`);
    }
    if (ap?.alreadyTaggedSkippedByType && Object.keys(ap.alreadyTaggedSkippedByType).length > 0) {
      console.log(`      alreadyTaggedSkipped: ${JSON.stringify(ap.alreadyTaggedSkippedByType)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Deployed commit SHA (unauthenticated, not under /api/v1)
// ---------------------------------------------------------------------------

async function getDeployedCommitSha(): Promise<string | null> {
  try {
    const base = API_BASE.replace(/\/api\/v1\/?$/, '');
    const res = await fetch(`${base}/health`);
    if (!res.ok) return null;
    const body = await res.json();
    return body.commitSha ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// measure.py
// ---------------------------------------------------------------------------

function runMeasure(sourcePath: string, outputPath: string, jsonPath: string) {
  const r = spawnSync(PYTHON, [MEASURE_PY, '--source', sourcePath, '--output', outputPath, '--json', jsonPath], {
    encoding: 'utf-8',
  });
  if (r.status !== 0) {
    throw new Error(`measure.py failed (exit ${r.status}): ${r.stderr || r.stdout}`);
  }
}

// ---------------------------------------------------------------------------
// Core: run one title end to end
// ---------------------------------------------------------------------------

async function runOne(id: string, entry: ManifestEntry, outDir: string, withAxes4 = false, existingJobId?: string): Promise<RunnerResult> {
  const sourcePath = path.join(QC_CORPUS_DIR, entry.file);
  if (!existsSync(sourcePath)) {
    throw new Error(`[${id}] source file not found in QC_CORPUS_DIR (see manifest.json)`);
  }

  let jobId: string;
  let alreadyCompleted = false;
  if (existingJobId) {
    const attached = await attachToExistingJob(id, existingJobId);
    jobId = attached.jobId;
    alreadyCompleted = attached.alreadyCompleted;
  } else {
    console.log(`[${id}] (${entry.axis}) uploading and starting audit...`);
    jobId = await uploadAndStartJob(id, sourcePath);
  }

  let wallSeconds: number;
  let aiCostUsd: number;
  let rounds: number;
  let stopReason: string;
  let lastError: { message: string; at: string } | null;
  let loopPeakRssBytes: number | null;
  if (alreadyCompleted) {
    // Auto Mode already ran to a real terminal stop server-side before
    // this invocation started (see attachToExistingJob) -- read the
    // settled state directly. Calling /auto-mode/start here would kick off
    // a SECOND, redundant paid run on top of the one already sitting on
    // staging; polling would be pointless, since autoStatus is already
    // 'stopped' and won't change.
    const status = await api('GET', `/pdf/${jobId}/auto-mode/status`);
    aiCostUsd = status.data.autoCostSpentUsd;
    rounds = status.data.autoRoundsCompleted;
    stopReason = status.data.autoStopReason;
    lastError = status.data.autoLoopLastError ?? null;
    loopPeakRssBytes = null; // no local poll loop ran, so no heartbeat samples were ever collected client-side
    // autoStartedAt is the only timestamp the API exposes -- the real
    // finish time was never observed locally (this script wasn't running),
    // so this is an approximate upper bound only. wallSeconds isn't gated
    // anywhere (round count and cost aren't either, per the 2026-12-02
    // tolerance decision), so an approximation here is fine.
    const startedAt = status.data.autoStartedAt ? new Date(status.data.autoStartedAt).getTime() : null;
    wallSeconds = startedAt ? (Date.now() - startedAt) / 1000 : NaN;
    console.log(`[${id}] recovered already-settled result: ${stopReason}, ${rounds} round(s), $${aiCostUsd.toFixed(2)} (wall time approximate -- not observed locally)`);
  } else {
    console.log(`[${id}] starting Full Auto Mode (job ${jobId})...`);
    ({ wallSeconds, aiCostUsd, rounds, stopReason, lastError, peakRssBytes: loopPeakRssBytes } = await runFullAutoMode(id, jobId));
    console.log(`[${id}] settled: ${stopReason}, ${rounds} round(s), $${aiCostUsd.toFixed(2)}, ${wallSeconds.toFixed(0)}s wall time`);
    if (loopPeakRssBytes !== null) {
      console.log(`  [${id}] peak RSS during Auto Mode (from memory heartbeat, 15s polling): ${(loopPeakRssBytes / 1024 / 1024).toFixed(0)}MB`);
    }
  }
  if (stopReason === 'error' && lastError) {
    console.log(`  [${id}] lastError: ${lastError.message} (at ${lastError.at})`);
  }

  // Real bug, found live (2026-11-24): a job whose Auto Mode genuinely
  // errored (0 rounds, nothing applied) used to still get downloaded,
  // measured, and written out as if it were a legitimate capture --
  // silently baselining an unremediated/barely-touched file as "the"
  // result for that title. Fail the whole title instead, so it's reported
  // as a failure (and retried) rather than quietly corrupting a baseline.
  if (stopReason === 'error') {
    const errSuffix = lastError ? `: ${lastError.message}` : '';
    throw new Error(`[${id}] job ${jobId} Auto Mode errored (${rounds} round(s) completed) -- not a valid capture${errSuffix}`);
  }

  mkdirSync(outDir, { recursive: true });
  const outputPath = path.join(outDir, `${id}.output.pdf`);
  await downloadRemediated(jobId, outputPath);

  const jsonPath = path.join(outDir, `${id}.measured.json`);
  console.log(`[${id}] measuring...`);
  runMeasure(sourcePath, outputPath, jsonPath);
  const measured = JSON.parse(readFileSync(jsonPath, 'utf-8'));

  let axes4: unknown;
  if (withAxes4) {
    console.log(`[${id}] running axes4 PAC...`);
    axes4 = await runAxes4Pac(jobId);
    writeFileSync(path.join(outDir, `${id}.axes4.json`), JSON.stringify(axes4, null, 2));
  }

  const { zoneDetectionCache, altTextGuardRejections, memoryHeartbeatRssBytes: finalRssBytes } = await fetchAuditResultObservability(jobId);
  // One last sample after the loop's own final poll (the stop-triggering
  // heartbeat write can land after that poll saw autoStatus: 'stopped')
  // -- folded into the same running peak, not reported separately.
  const peakRssBytes = finalRssBytes === null ? loopPeakRssBytes : (loopPeakRssBytes === null ? finalRssBytes : Math.max(loopPeakRssBytes, finalRssBytes));
  if (zoneDetectionCache) {
    console.log(`  [${id}] zoneDetectionCache: ${JSON.stringify(zoneDetectionCache)}`);
  }
  if (altTextGuardRejections) {
    // See AiSuggestionResult.altTextGuardRejected's own doc comment
    // (ai-analysis.service.ts) -- a real, drafted shortAlt that
    // hasGroundedWordOverlap rejected for sharing no word with the
    // Figure's own overlaid labels. Some are expected to be false
    // rejects (a real axis-tick label legitimately shares no vocabulary
    // with an accurate description) -- this is a rate to watch, not an
    // unconditional defect count.
    console.log(`  [${id}] altTextGuardRejections: ${altTextGuardRejections}`);
  }

  let roundTiming: ApplyTimingReport | undefined;
  try {
    roundTiming = await fetchRoundTiming(jobId);
    printRoundTiming(id, roundTiming);
  } catch (err) {
    // Non-fatal, same discipline as the observability fetch above -- a
    // diagnostic-report failure must never fail an otherwise-successful
    // capture.
    console.error(`  [${id}] failed to fetch round timing (non-fatal): ${err instanceof Error ? err.message : err}`);
  }

  return {
    id, axis: entry.axis, jobId, wallSeconds, aiCostUsd, rounds, stopReason, measured,
    zoneDetectionCache, altTextGuardRejections, peakRssBytes, ...(axes4 ? { axes4 } : {}),
    ...(roundTiming ? { roundTiming } : {}),
    ...(existingJobId ? { reusedJobId: existingJobId } : {}),
  };
}

// ---------------------------------------------------------------------------
// Diffing
// ---------------------------------------------------------------------------

export interface Baseline {
  structural: Record<string, number>;
  tolerant: Record<string, { value: number; tolerance: number }>;
  // Metrics measure.py reported as skipped (null) on this title -- e.g.
  // top_level_floats on a flat tree (measure.py 0.5.1). Not gated; recorded
  // so the baseline says why the metric is absent from `tolerant`.
  skipped?: Record<string, string>;
  // Quarantined (2026-11-25): excluded from the exact-match gate entirely --
  // see QUARANTINED_METRICS above for why. Both runs' raw values are kept
  // so the instability is visible in the baseline file itself, not hidden.
  quarantined?: Record<string, { run1: number; run2: number; note: string }>;
  // The deployed commit SHA (via /health) both captures were run against --
  // recorded so a baseline's provenance is traceable, not assumed.
  capture1CommitSha?: string | null;
  capture2CommitSha?: string | null;
  // alt_cross_run_divergent / alt_missing_one_run (2026-11-26): two
  // separately-gated counts from the SAME same-page, content-matched
  // Figure alt-text pairing -- see computeAltCrossRunDivergence's own doc
  // comment for the full design, the split, and the validation data. Both
  // must-not-increase (not exact-match, unlike `structural`): a future
  // re-baseline refuses outright if EITHER count exceeds what this one
  // recorded, checked independently (they're unrelated root causes).
  altCrossRunDivergence?: { count: number; missingOneRunCount: number; shortPairsCount: number };
  // 2026-12-02, user decision after the six-title baseline run surfaced
  // real (not noise) run1-vs-run2 differences on previously "must match
  // exactly" structural keys -- T4 (zone detection), T6 (alt-text
  // language selection + heading decisions), T2 (formula transcription +
  // heading decisions). Refusing to finalize over these would block every
  // title that touches AI-derived structure at all. A key here instead of
  // in `structural` means it genuinely differed between the two captures;
  // `value` is capture1's own number (same convention as `tolerant`),
  // tolerance = max(1, 2 * |capture1 - capture2|) -- generous enough to
  // absorb the SAME magnitude of drift already observed, not a guess --
  // and `cause` records WHY, via knownNondeterminismCause, so a future
  // reader isn't left re-deriving it from a bare number.
  knownNondeterministic?: Record<string, { value: number; capture2Value: number; tolerance: number; cause: string }>;
  // 2026-12-02: a page-IDENTITY mismatch (DETAIL_PAGE_KEYS -- same count,
  // different pages) still refuses to finalize in general, UNLESS the
  // corresponding metric already has a SPECIFIC recorded cause for this
  // title (knownNondeterminismCause returning non-null, not the
  // unexplained fallback) -- e.g. T4's pages_more_figures_than_source,
  // page 75, already attributed to zone-detection nondeterminism. Keyed by
  // the DETAIL_PAGE_KEYS name (not the metric name) since that's what the
  // page sets themselves are about; the pages are recorded here, not
  // silently dropped, so a reader can see exactly which pages disagreed.
  knownNondeterministicPages?: Record<string, { cause: string; capture1Pages: number[]; capture2Pages: number[] }>;
}

// Per-(title, metric) attribution for a structural metric that's known to
// differ run-to-run for a REASON already root-caused elsewhere, rather than
// unexplained nondeterminism. Heading-level keys (h1-h6) get the SAME cause
// regardless of title -- confirmed on both T2 and T6 this run, the same
// underlying AI-style-check-vs-rule heading decision, not two unrelated
// bugs. Everything else is attributed per-title from this run's own
// findings; a title/metric combination with no specific finding yet still
// gets tolerated (per the user's decision), just labeled as unexplained
// rather than claiming a cause that wasn't actually confirmed.
export const HEADING_METRIC_KEYS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
export const KNOWN_NONDETERMINISM_CAUSE_BY_TITLE: Record<string, string> = {
  T2: 'formula-transcription variance -- AI-derived math/formula alt text and figure resolution on a math-heavy title',
  T4: 'zone-detection nondeterminism -- GPU inference variance in figure/zone detection (see YOLO zone-detection nondeterminism investigation)',
  T5: 'figure/image-to-figure matching nondeterminism -- confirmed NOT zone-detection (Seam-C cache hits both captures); likely AI figure-decision variance, under investigation, second-baseline capture 2026-12-08',
  T6: 'alt-text language selection -- the same figure gets German alt text in one run and English in the other',
};
export const UNEXPLAINED_NONDETERMINISM_CAUSE =
  'unexplained structural nondeterminism -- not yet root-caused, tolerated per 2026-12-02 decision rather than blocking finalization';

// Returns null (not the unexplained fallback) when (title, key) has no
// SPECIFIC recorded cause -- this is the signal allowPageMismatch below
// uses to tell "we know why this one differs" apart from "we're tolerating
// an unexplained value difference," which must NOT also unlock the
// page-identity exception (see its own comment).
export function knownNondeterminismCause(id: string, key: string): string | null {
  if (HEADING_METRIC_KEYS.has(key)) {
    return 'heading-level decision nondeterminism -- AI style-check vs. rule decision disagrees run to run (confirmed on T2 and T6)';
  }
  return KNOWN_NONDETERMINISM_CAUSE_BY_TITLE[id] ?? null;
}

// DETAIL_PAGE_KEYS entries are named after measure.py's own `details`
// object, which doesn't always match the corresponding `metrics` key
// (li_not_in_l_pages the detail vs. li_not_in_l the metric) -- everything
// else happens to share the same name. Needed to look up a page-key's
// cause via the metric-keyed maps above.
export const DETAIL_PAGE_KEY_TO_METRIC: Record<string, string> = {
  li_not_in_l_pages: 'li_not_in_l',
};

/**
 * True when measure.py reported `k` as skipped: present with a null value
 * (measure.py 0.5.1+, e.g. top_level_floats on a flat tree). An absent key
 * is not "skipped" -- older measure.py versions just didn't have it.
 */
function isSkippedMetric(metrics: Record<string, number | null | undefined>, k: string): boolean {
  return k in metrics && metrics[k] === null;
}

function isQuarantined(k: string): boolean {
  return (QUARANTINED_METRICS as readonly string[]).includes(k);
}

function splitStructuralVsTolerant(metrics: Record<string, number>): Baseline {
  // Everything in REGRESSION_METRICS or NOISE_TOLERANT_METRICS is treated as
  // needing a tolerance once AI-derived content is involved; QUARANTINED_METRICS
  // is excluded outright (see its own comment -- that instability is a known
  // product bug, not noise to tolerate); the rest of the structure-tree-shape
  // metrics are expected to be exactly reproducible between two runs of the
  // same code.
  const structural: Record<string, number> = {};
  const tolerant: Record<string, { value: number; tolerance: number }> = {};
  for (const [k, v] of Object.entries(metrics)) {
    if (typeof v !== 'number') continue;
    if (isQuarantined(k)) {
      continue;
    } else if (
      REGRESSION_METRICS.includes(k as (typeof REGRESSION_METRICS)[number]) ||
      (NOISE_TOLERANT_METRICS as readonly string[]).includes(k)
    ) {
      tolerant[k] = { value: v, tolerance: 0 }; // tolerance filled in by finalize-baseline
    } else {
      structural[k] = v;
    }
  }
  return { structural, tolerant };
}

// Extracts a comparable SET of page numbers from one of measure.py's
// `details` entries, regardless of whether that entry is a plain list of
// page numbers (tables_without_th, li_not_in_l_pages,
// pages_running_head_tagged_as_content) or a list of objects carrying a
// `page` field (top_level_floats, pages_more_figures_than_source).
function pageSetFromDetail(detail: unknown): Set<number> {
  if (!Array.isArray(detail)) return new Set();
  const pages = detail.map((item) => (typeof item === 'number' ? item : (item as { page?: number })?.page));
  return new Set(pages.filter((p): p is number => typeof p === 'number'));
}

// Keys explicitly called out (2026-11-24, see git log): matching counts
// with different underlying pages is nondeterminism, not noise -- a
// baseline must refuse to form if the SAME pages weren't involved both
// captures, even when the two captures' plain counts happen to agree.
export const DETAIL_PAGE_KEYS = [
  'top_level_floats',
  'pages_more_figures_than_source',
  'pages_running_head_tagged_as_content',
  'tables_without_th',
  'li_not_in_l_pages',
] as const;

function setsEqual(a: Set<number>, b: Set<number>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// alt_cross_run_divergent
// ---------------------------------------------------------------------------
//
// Real bug, 2026-11-26: draftComplexImageBaseline (ai-analysis.service.ts)
// called Gemini's TEXT-ONLY generation method for a "describe this image"
// prompt with no image attached at all -- a different, confidently-worded,
// completely unrelated fabrication every run, since nothing grounded it
// (T4: "AWS architecture diagram showing a VPC with public and private
// subnets, ECS Fargate..." for an actual conception/implantation diagram).
// Two earlier designs tried and rejected (see git log, same date): whole-
// book and same-page literal word-overlap against the PDF's own prose both
// failed to separate real fabrications from legitimate alt text -- most
// photo alt text (correctly) shares no vocabulary with surrounding prose at
// all, since it describes a visual scene, not a paraphrase of the page.
//
// This design instead compares the SAME Figure's own alt text ACROSS TWO
// INDEPENDENT RUNS of the same code against the same source: a genuinely
// accurate description's key nouns stay stable even when reworded
// ("Human Kinetics logo" vs "Human Kinetics logo featuring a stylized human
// figure icon..."), while an ungrounded fabrication has no reason to agree
// with itself at all run to run. Validated directly against the real T4
// capture pair that found this bug, plus T1 (independently rediscovering
// the already-known T1 p155 case with zero tuning) and T5: every
// known-real fabrication scored EXACTLY 0.00 Jaccard; the lowest score among
// legitimate (reworded-but-accurate) pairs was 0.04 across all three
// documents. ALT_CROSS_RUN_JACCARD_THRESHOLD sits well inside that gap.
const ALT_CROSS_RUN_JACCARD_THRESHOLD = 0.02;

// Same whole-word, stopword-filtered, lightly-stemmed convention as the
// backend's own hasGroundedWordOverlap (ai-analysis.service.ts), kept
// independent here (no shared import -- this tool's own "no Ninja code"
// rule) since the exact word set doesn't need to match byte-for-byte, only
// the general approach.
const ALT_CROSS_RUN_STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'her', 'was',
  'one', 'our', 'out', 'day', 'get', 'has', 'him', 'his', 'how', 'man', 'new',
  'now', 'old', 'see', 'two', 'way', 'who', 'boy', 'did', 'its', 'let', 'put',
  'say', 'she', 'too', 'use', 'with', 'this', 'that', 'from', 'have', 'been',
  'into', 'over', 'under', 'between', 'showing', 'depicting', 'shows', 'image',
  'figure', 'photo', 'diagram', 'illustration', 'picture', 'graphic',
]);

function stem(word: string): string {
  for (const suffix of ['ing', 'ed', 'es', 's']) {
    if (word.endsWith(suffix) && word.length > suffix.length + 2) {
      return word.slice(0, -suffix.length);
    }
  }
  return word;
}

function contentWords(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const words = new Set<string>();
  for (const t of tokens) {
    if (t.length < 3 || ALT_CROSS_RUN_STOPWORDS.has(t)) continue;
    words.add(stem(t));
  }
  return words;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const w of a) if (b.has(w)) intersection++;
  const union = a.size + b.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

export interface FigureRow {
  page: number;
  kind: string;
  alt: string;
  alt_len: number;
  has_actual_text: boolean;
}

export interface AltCrossRunPair {
  page: number;
  altA: string;
  altB: string;
  jaccard: number;
}

/**
 * Greedy same-page, highest-Jaccard matching between two independent runs'
 * Figure lists -- no MCID/struct-position data needed (measure.py's own
 * `details.figures` doesn't carry one, and validation showed content-based
 * matching alone already self-selects correctly: identical/near-identical
 * text always wins the greedy pick for its true counterpart, confirmed
 * against T4's own "Chemistry"/"Closeness"/"Commitment" same-page labels).
 * A page where the two runs have different Figure counts leaves the extra,
 * unmatched entries uncompared -- that's a real signal too, but a DIFFERENT
 * one (the existing figures/figures_without_alt/pages_more_figures_than_source
 * tolerance metrics already cover a count change; this function's only job
 * is Figures present on both sides).
 */
function matchFiguresGreedy(figsA: FigureRow[], figsB: FigureRow[]): AltCrossRunPair[] {
  // Deliberately does NOT filter out figures with an empty alt -- one run
  // drafting nothing while the other drafts something real for the SAME
  // Figure is itself a real cross-run inconsistency (confirmed real, T4
  // p50 and T1 p82), not noise to exclude. jaccard()'s own empty-vs-real
  // case already scores that correctly (0).
  const byPageA = new Map<number, FigureRow[]>();
  const byPageB = new Map<number, FigureRow[]>();
  for (const f of figsA) {
    (byPageA.get(f.page) ?? byPageA.set(f.page, []).get(f.page)!).push(f);
  }
  for (const f of figsB) {
    (byPageB.get(f.page) ?? byPageB.set(f.page, []).get(f.page)!).push(f);
  }

  const pairs: AltCrossRunPair[] = [];
  for (const [page, listA] of byPageA) {
    const pool = [...(byPageB.get(page) ?? [])];
    for (const a of listA) {
      if (pool.length === 0) break;
      const wordsA = contentWords(a.alt);
      let bestIdx = 0;
      let bestScore = -1;
      for (let i = 0; i < pool.length; i++) {
        const score = jaccard(wordsA, contentWords(pool[i].alt));
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      const [b] = pool.splice(bestIdx, 1);
      pairs.push({ page, altA: a.alt, altB: b.alt, jaccard: bestScore });
    }
  }
  return pairs;
}

interface AltCrossRunResult {
  // Both sides non-empty, Jaccard < threshold -- the fabrication signal
  // (confirmed real: T4's "AWS architecture diagram..." vs "Flowchart
  // illustrating the decision process...", T1's T1 p155, T5's
  // SWOT/MLOps/Strategic-Planning fabrications). This is the metric the
  // draftComplexImageBaseline vision fix targets -- expected to reach 0
  // once that fix is live.
  divergentCount: number;
  divergentPairs: AltCrossRunPair[];
  // Exactly one side empty, the other real -- a DIFFERENT defect (one run's
  // drafting declined/failed/was rejected entirely for a Figure the other
  // run drafted something real for), not ungrounded fabrication. Confirmed
  // real on T1 (p82, a parked drafting-failure item, separate from the
  // vision-call bug) and T4 (p50). Tracked and gated SEPARATELY -- counting
  // it as "divergent" would conflate two unrelated root causes under one
  // number, and the vision fix's own acceptance test (alt_cross_run_divergent
  // == 0) should not have to wait on this unrelated, already-parked issue.
  missingOneRunCount: number;
  missingOneRunPairs: AltCrossRunPair[];
  shortPairsCount: number;
  shortPairs: AltCrossRunPair[];
}

/**
 * Pairs where either side has a short-but-NONZERO content-word count (1-2
 * words, e.g. a single label like "Chemistry") are reported separately and
 * excluded from both gated counts -- a short label's Jaccard score is
 * dominated by chance (one shared/unshared word swings it by 0.5+), not a
 * meaningful signal either way, so gating on it would be noise rather than
 * a real check.
 */
function computeAltCrossRunDivergence(figsA: FigureRow[], figsB: FigureRow[]): AltCrossRunResult {
  const pairs = matchFiguresGreedy(figsA, figsB);
  const divergentPairs: AltCrossRunPair[] = [];
  const missingOneRunPairs: AltCrossRunPair[] = [];
  const shortPairs: AltCrossRunPair[] = [];
  const isShortNonzero = (n: number) => n > 0 && n <= 2;

  for (const pair of pairs) {
    const wordsA = contentWords(pair.altA);
    const wordsB = contentWords(pair.altB);
    const emptyA = wordsA.size === 0;
    const emptyB = wordsB.size === 0;

    if (emptyA && emptyB) continue; // both drafted nothing -- not interesting either way
    if (emptyA !== emptyB) {
      missingOneRunPairs.push(pair); // exactly one side empty -- drafting failure, not fabrication
      continue;
    }
    // Both sides non-empty from here.
    const shortSide = isShortNonzero(wordsA.size) || isShortNonzero(wordsB.size);
    if (shortSide) {
      shortPairs.push(pair);
    } else if (pair.jaccard < ALT_CROSS_RUN_JACCARD_THRESHOLD) {
      divergentPairs.push(pair);
    }
  }

  return {
    divergentCount: divergentPairs.length,
    divergentPairs,
    missingOneRunCount: missingOneRunPairs.length,
    missingOneRunPairs,
    shortPairsCount: shortPairs.length,
    shortPairs,
  };
}

/**
 * Refuses (throws) rather than silently computing a misleading 0 when
 * either run was served from an AI response cache -- a cache hit means
 * capture2 never independently re-asked the model at all, so agreement
 * between the two captures proves nothing about whether the model's own
 * output is grounded. Not reachable today (no such cache exists yet, see
 * RunnerResult.aiResponseCache's own doc comment) -- exists so this check
 * can't silently go blind the moment that separately-planned cache ships.
 */
function assertIndependentSamples(rA: RunnerResult, rB: RunnerResult, id: string): void {
  for (const [label, r] of [['capture A', rA] as const, ['capture B', rB] as const]) {
    if (r.aiResponseCache && r.aiResponseCache.outcome === 'hit') {
      throw new Error(
        `[${id}] refusing to compute alt_cross_run_divergent: ${label} was served from the AI response cache ` +
        `(outcome: hit) -- it needs two INDEPENDENT model samples to mean anything, not a cached replay of the ` +
        `other run's own answer. Re-capture with the cache disabled (or on a cache miss) before comparing.`
      );
    }
  }
}

/**
 * Cross-title counterpart to finalizeBaseline's own within-title capture1-
 * vs-capture2 SHA check: "one main SHA" for a baseline run means every
 * title's two captures agree with EACH OTHER too, not just with their own
 * sibling capture. Reads every requested title's capture1/capture2.json (a
 * title missing one or both files is skipped here -- finalizeBaseline's own
 * existence check below reports that per-title, this is only about SHA
 * agreement across whatever IS present) and throws once, before any title
 * is finalized, if capture1's SHA differs across titles, or capture2's SHA
 * differs across titles. Deliberately NOT per-title-caught-and-continue
 * like the loop below -- this is a precondition on the whole batch, not a
 * single title's data problem.
 */
function assertAllTitlesSameCommit(titles: string[]): void {
  const capture1Shas = new Map<string, string | null>();
  const capture2Shas = new Map<string, string | null>();
  for (const id of titles) {
    const c1Path = path.join(BASELINES_DIR, `${id}.capture1.json`);
    const c2Path = path.join(BASELINES_DIR, `${id}.capture2.json`);
    if (existsSync(c1Path)) {
      const r1: RunnerResult = JSON.parse(readFileSync(c1Path, 'utf-8'));
      capture1Shas.set(id, r1.deployedCommitSha ?? null);
    }
    if (existsSync(c2Path)) {
      const r2: RunnerResult = JSON.parse(readFileSync(c2Path, 'utf-8'));
      capture2Shas.set(id, r2.deployedCommitSha ?? null);
    }
  }
  for (const [runLabel, shas] of [['capture1', capture1Shas] as const, ['capture2', capture2Shas] as const]) {
    const distinct = new Set(Array.from(shas.values()).filter((s): s is string => s != null));
    if (distinct.size > 1) {
      const detail = Array.from(shas.entries()).map(([id, sha]) => `${id}=${sha ?? 'unknown'}`).join(', ');
      throw new Error(
        `${runLabel} commit SHA differs across titles (${detail}) -- a baseline run must capture every title on ` +
        `the same deployed commit; a deploy snuck in partway through this run's ${runLabel} pass`
      );
    }
  }
}

/**
 * Page-IDENTITY mismatches (DETAIL_PAGE_KEYS: same count, different pages)
 * are a different, stronger signal than a plain count difference (same
 * count, different pages is still real nondeterminism) -- refused
 * unconditionally UNLESS the corresponding metric already has a SPECIFIC
 * recorded cause for this title (knownNondeterminismCause returning
 * non-null, not the unexplained fallback), e.g. T4's
 * pages_more_figures_than_source, page 75, already attributed to
 * zone-detection nondeterminism. Untouched by the broader 2026-12-02
 * decision on metric VALUES differing -- this is about page IDENTITY.
 * Returns the tolerated page sets (to record in the baseline, never
 * silently dropped); throws on any mismatch with no recorded cause.
 */
export function checkPageIdentity(
  id: string,
  d1: Record<string, unknown>,
  d2: Record<string, unknown>
): Record<string, { cause: string; capture1Pages: number[]; capture2Pages: number[] }> {
  const pageMismatches: string[] = [];
  const knownNondeterministicPages: Record<string, { cause: string; capture1Pages: number[]; capture2Pages: number[] }> = {};
  for (const k of DETAIL_PAGE_KEYS) {
    const p1 = pageSetFromDetail(d1[k]);
    const p2 = pageSetFromDetail(d2[k]);
    if (!setsEqual(p1, p2)) {
      const sorted1 = [...p1].sort((a, b) => a - b);
      const sorted2 = [...p2].sort((a, b) => a - b);
      const metricKey = DETAIL_PAGE_KEY_TO_METRIC[k] ?? k;
      const cause = knownNondeterminismCause(id, metricKey);
      if (cause) {
        console.log(`[${id}] page-identity differs for ${k} (pages [${sorted1.join(',')}] vs [${sorted2.join(',')}]) -- tolerating, already attributed: ${cause}`);
        knownNondeterministicPages[k] = { cause, capture1Pages: sorted1, capture2Pages: sorted2 };
      } else {
        pageMismatches.push(`${k} pages: [${sorted1.join(',')}] vs [${sorted2.join(',')}] -- counts may match, but the pages involved differ, with no recorded cause`);
      }
    }
  }
  if (pageMismatches.length > 0) {
    console.error(`[${id}] PAGE-IDENTITY MISMATCH between the two captures -- same count, different pages, no recorded cause for this metric:`);
    for (const m of pageMismatches) console.error(`  ${m}`);
    throw new Error(`[${id}] refusing to finalize a baseline on nondeterministic page identity`);
  }
  return knownNondeterministicPages;
}

/**
 * Unconditional, independent of every tolerance above it -- a Figure with
 * no real content, or a content ref no page can resolve, is always a
 * defect (see MUST_BE_ZERO_METRICS' own comment). Neither the 2026-12-02
 * structural tolerance nor checkPageIdentity's own exception may ever
 * cause this to be skipped; this stays a hard refusal.
 */
export function checkMustBeZeroMetrics(id: string, m1: Record<string, number>, m2: Record<string, number>): void {
  const violations = MUST_BE_ZERO_METRICS.flatMap((k) => {
    const v1 = m1[k] ?? 0;
    const v2 = m2[k] ?? 0;
    return v1 !== 0 || v2 !== 0 ? [`${k}: ${v1} (run1) / ${v2} (run2), expected 0 on both`] : [];
  });
  if (violations.length > 0) {
    console.error(`[${id}] MUST-BE-ZERO METRIC(S) NONZERO -- a real defect, not something to baseline around:`);
    for (const v of violations) console.error(`  ${v}`);
    throw new Error(`[${id}] refusing to finalize a baseline while a must-be-zero metric is nonzero`);
  }
}

interface ComputedBaseline {
  baseline: Baseline;
  crossRunDetails: { divergentPairs: AltCrossRunPair[]; missingOneRunPairs: AltCrossRunPair[]; shortPairs: AltCrossRunPair[] };
}

/**
 * Pure core of finalize-baseline: given two already-parsed captures (and
 * the prior baseline, if any, for the cross-run-divergence must-not-
 * increase check), computes the Baseline to write, or throws. No file I/O,
 * no env vars -- finalizeBaseline passes in everything needed from disk, so
 * this is directly unit-testable without touching QC_CORPUS_DIR at all.
 */
export function computeBaseline(id: string, r1: RunnerResult, r2: RunnerResult, prior: Baseline | null): ComputedBaseline {
  // 2026-11-29, ahead of the six-title baseline run: getDeployedCommitSha()
  // has recorded both captures' SHA since the capture format existed, but
  // nothing ever actually compared them -- a staging redeploy between
  // capture 1 and capture 2 (a real risk across the hours a double-capture
  // run takes) would silently finalize a baseline straddling two commits.
  // Unknown (null) SHAs -- e.g. baselines captured before deployedCommitSha
  // existed -- are not compared; only a genuine two-DIFFERENT-SHAs mismatch
  // throws.
  if (r1.deployedCommitSha && r2.deployedCommitSha && r1.deployedCommitSha !== r2.deployedCommitSha) {
    throw new Error(
      `[${id}] capture1 commit (${r1.deployedCommitSha}) !== capture2 commit (${r2.deployedCommitSha}) -- ` +
      `both captures must be taken on the same deployed SHA, no deploy in between`
    );
  }

  const m1 = r1.measured.metrics as Record<string, number>;
  const m2 = r2.measured.metrics as Record<string, number>;
  const d1 = (r1.measured.details ?? {}) as Record<string, unknown>;
  const d2 = (r2.measured.details ?? {}) as Record<string, unknown>;

  const { structural: s1 } = splitStructuralVsTolerant(m1);
  const { structural: s2 } = splitStructuralVsTolerant(m2);
  // 2026-12-02: a structural key that differs is no longer an automatic
  // refusal -- see knownNondeterminismCause's own doc comment. Identical
  // keys stay in `structural` (exact-match, as before); keys that differ
  // move to `knownNondeterministic` with a per-(title,metric) cause and a
  // tolerance generous enough to absorb the SAME drift already observed.
  const structural: Record<string, number> = {};
  const knownNondeterministic: Record<string, { value: number; capture2Value: number; tolerance: number; cause: string }> = {};
  for (const k of Object.keys(s1)) {
    if (s1[k] === s2[k]) {
      structural[k] = s1[k];
    } else {
      const diff = Math.abs(s1[k] - s2[k]);
      knownNondeterministic[k] = {
        value: s1[k],
        capture2Value: s2[k],
        tolerance: Math.max(1, 2 * diff),
        cause: knownNondeterminismCause(id, k) ?? UNEXPLAINED_NONDETERMINISM_CAUSE,
      };
    }
  }
  if (Object.keys(knownNondeterministic).length > 0) {
    console.log(`[${id}] structural metric(s) differed between the two captures -- tolerating as known nondeterministic, not refusing:`);
    for (const [k, v] of Object.entries(knownNondeterministic)) {
      console.log(`  ${k}: ${v.value} vs ${v.capture2Value} (tolerance ±${v.tolerance}) -- ${v.cause}`);
    }
  }

  const knownNondeterministicPages = checkPageIdentity(id, d1, d2);

  // Must stay gated -- see checkMustBeZeroMetrics' own comment. Neither the
  // structural tolerance nor the page-identity exception above may ever
  // cause this to be skipped.
  checkMustBeZeroMetrics(id, m1, m2);

  const tolerant: Record<string, { value: number; tolerance: number }> = {};
  const skipped: Record<string, string> = {};
  for (const k of [...REGRESSION_METRICS, ...NOISE_TOLERANT_METRICS]) {
    if (isSkippedMetric(m1, k) || isSkippedMetric(m2, k)) {
      skipped[k] = `reported as skipped by measure.py (run1=${m1[k] ?? 'absent'}, run2=${m2[k] ?? 'absent'}) -- not gated`;
      continue;
    }
    const v1 = m1[k] ?? 0;
    const v2 = m2[k] ?? 0;
    tolerant[k] = { value: v1, tolerance: Math.abs(v1 - v2) };
  }

  const quarantined: Record<string, { run1: number; run2: number; note: string }> = {};
  for (const k of QUARANTINED_METRICS) {
    quarantined[k] = {
      run1: m1[k] ?? 0,
      run2: m2[k] ?? 0,
      note: 'known unstable -- see Theme C investigation, excluded from the exact-match gate',
    };
  }

  assertIndependentSamples(r1, r2, id);
  const figs1 = (d1.figures ?? []) as FigureRow[];
  const figs2 = (d2.figures ?? []) as FigureRow[];
  const crossRun = computeAltCrossRunDivergence(figs1, figs2);

  // must-not-increase, not exact-match: a prior baseline's own count is the
  // ceiling for this one, same spirit as REGRESSION_METRICS but computed
  // from a genuinely different shape of data (a cross-run comparison, not
  // a single capture's own metric), so it can't just reuse that mechanism.
  // Checked independently -- divergentCount (fabrication) and
  // missingOneRunCount (drafting failure, e.g. T1's parked p82 item) are
  // unrelated root causes; one regressing must never be masked by the
  // other improving.
  if (prior) {
    const priorDivergent = prior.altCrossRunDivergence?.count ?? 0;
    const priorMissingOneRun = prior.altCrossRunDivergence?.missingOneRunCount ?? 0;
    const violations: string[] = [];
    if (crossRun.divergentCount > priorDivergent) {
      violations.push(`alt_cross_run_divergent INCREASED: baseline had ${priorDivergent}, this capture pair has ${crossRun.divergentCount}`);
      for (const p of crossRun.divergentPairs) {
        violations.push(`  p${p.page} (jaccard ${p.jaccard.toFixed(2)}): "${p.altA.slice(0, 80)}" vs "${p.altB.slice(0, 80)}"`);
      }
    }
    if (crossRun.missingOneRunCount > priorMissingOneRun) {
      violations.push(`alt_missing_one_run INCREASED: baseline had ${priorMissingOneRun}, this capture pair has ${crossRun.missingOneRunCount}`);
      for (const p of crossRun.missingOneRunPairs) {
        violations.push(`  p${p.page}: "${p.altA.slice(0, 80)}" vs "${p.altB.slice(0, 80)}"`);
      }
    }
    if (violations.length > 0) {
      console.error(`[${id}] cross-run alt-text metric(s) increased:`);
      for (const v of violations) console.error(`  ${v}`);
      throw new Error(`[${id}] refusing to finalize a baseline with more cross-run-divergent or missing-one-run alt text than the existing baseline recorded`);
    }
  }
  if (crossRun.divergentCount > 0) {
    console.log(`[${id}] alt_cross_run_divergent: ${crossRun.divergentCount} (see baseline.json for the pairs)`);
  }
  if (crossRun.missingOneRunCount > 0) {
    console.log(`[${id}] alt_missing_one_run: ${crossRun.missingOneRunCount} (see baseline.json for the pairs)`);
  }

  const baseline: Baseline = {
    structural,
    tolerant,
    ...(Object.keys(skipped).length > 0 && { skipped }),
    quarantined,
    ...(Object.keys(knownNondeterministic).length > 0 && { knownNondeterministic }),
    ...(Object.keys(knownNondeterministicPages).length > 0 && { knownNondeterministicPages }),
    capture1CommitSha: r1.deployedCommitSha ?? null,
    capture2CommitSha: r2.deployedCommitSha ?? null,
    altCrossRunDivergence: {
      count: crossRun.divergentCount,
      missingOneRunCount: crossRun.missingOneRunCount,
      shortPairsCount: crossRun.shortPairsCount,
    },
  };

  return {
    baseline,
    crossRunDetails: { divergentPairs: crossRun.divergentPairs, missingOneRunPairs: crossRun.missingOneRunPairs, shortPairs: crossRun.shortPairs },
  };
}

function finalizeBaseline(id: string) {
  const c1Path = path.join(BASELINES_DIR, `${id}.capture1.json`);
  const c2Path = path.join(BASELINES_DIR, `${id}.capture2.json`);
  if (!existsSync(c1Path) || !existsSync(c2Path)) {
    throw new Error(`[${id}] run "capture --run 1" and "capture --run 2" first`);
  }
  const r1: RunnerResult = JSON.parse(readFileSync(c1Path, 'utf-8'));
  const r2: RunnerResult = JSON.parse(readFileSync(c2Path, 'utf-8'));
  const existingBaselinePath = path.join(BASELINES_DIR, `${id}.baseline.json`);
  const prior: Baseline | null = existsSync(existingBaselinePath) ? JSON.parse(readFileSync(existingBaselinePath, 'utf-8')) : null;

  const { baseline, crossRunDetails } = computeBaseline(id, r1, r2, prior);

  writeFileSync(path.join(BASELINES_DIR, `${id}.baseline.json`), JSON.stringify(baseline, null, 2));
  // Pairs/short-pairs are detail-shaped (contain real alt text, same hygiene
  // rule as measure.py's own `details`) -- written alongside the baseline,
  // outside git just like everything else in QC_CORPUS_DIR, never folded
  // into baseline.json's own metrics-only shape.
  writeFileSync(path.join(BASELINES_DIR, `${id}.alt-cross-run.details.json`), JSON.stringify(crossRunDetails, null, 2));
  console.log(`[${id}] baseline finalized (commit ${baseline.capture1CommitSha}). Tolerances: ${Object.entries(baseline.tolerant).map(([k, v]) => `${k}=±${v.tolerance}`).join(', ')}`);
  if (Object.keys(baseline.quarantined).length > 0) {
    console.log(`[${id}] quarantined (excluded from the gate, known unstable): ${Object.entries(baseline.quarantined).map(([k, v]) => `${k}=${v.run1} vs ${v.run2}`).join(', ')}`);
  }
}

// Diffs two already-captured runs directly against each other -- no
// pipeline run, no network call, just the two JSON files already on disk.
// Distinct from `check` (which launches a FRESH pipeline run and compares
// it to `finalize-baseline`'s saved baseline.json) and from
// `finalize-baseline` (which refuses outright on any structural mismatch
// rather than reporting one). Built for exactly the workaround this
// session needed repeatedly by hand: "capture ran twice already, just
// show me what differs between them" -- previously required a one-off
// scratch script each time.
function compareCaptures(id: string, nA: string, nB: string): string[] {
  const pathA = path.join(BASELINES_DIR, `${id}.capture${nA}.json`);
  const pathB = path.join(BASELINES_DIR, `${id}.capture${nB}.json`);
  if (!existsSync(pathA) || !existsSync(pathB)) {
    return [`[${id}] missing capture${nA} or capture${nB} -- run "capture --run ${nA}" and "capture --run ${nB}" first`];
  }
  const rA: RunnerResult = JSON.parse(readFileSync(pathA, 'utf-8'));
  const rB: RunnerResult = JSON.parse(readFileSync(pathB, 'utf-8'));
  const mA = rA.measured.metrics as Record<string, number>;
  const mB = rB.measured.metrics as Record<string, number>;
  const dA = (rA.measured.details ?? {}) as Record<string, unknown>;
  const dB = (rB.measured.details ?? {}) as Record<string, unknown>;

  const lines: string[] = [];
  lines.push(`[${id}] (${rA.axis})`);
  lines.push(`  capture${nA}: ${rA.stopReason}, ${rA.rounds} round(s), $${rA.aiCostUsd.toFixed(2)}, ${Math.round(rA.wallSeconds)}s (commit ${rA.deployedCommitSha ?? 'unknown'})`);
  lines.push(`  capture${nB}: ${rB.stopReason}, ${rB.rounds} round(s), $${rB.aiCostUsd.toFixed(2)}, ${Math.round(rB.wallSeconds)}s (commit ${rB.deployedCommitSha ?? 'unknown'})`);

  const mustBeZero = MUST_BE_ZERO_METRICS.flatMap((k) => {
    const vA = mA[k] ?? 0;
    const vB = mB[k] ?? 0;
    return vA !== 0 || vB !== 0 ? [`    ${k}: capture${nA}=${vA} capture${nB}=${vB} (expected 0 on both)`] : [];
  });
  lines.push(mustBeZero.length > 0 ? '  MUST-BE-ZERO VIOLATIONS:' : '  must-be-zero metrics: ok (0 in both)');
  lines.push(...mustBeZero);

  const quarantinedDiffs = QUARANTINED_METRICS.flatMap((k) => (mA[k] !== mB[k] ? [`    ${k}: capture${nA}=${mA[k] ?? 0} capture${nB}=${mB[k] ?? 0}`] : []));
  lines.push(quarantinedDiffs.length > 0 ? '  QUARANTINED (heading levels) DIFFS:' : '  quarantined heading-level metrics (h1-h6): identical');
  lines.push(...quarantinedDiffs);

  const { structural: sA } = splitStructuralVsTolerant(mA);
  const { structural: sB } = splitStructuralVsTolerant(mB);
  const structuralDiffs = Object.keys(sA).flatMap((k) => (sA[k] !== sB[k] ? [`    ${k}: capture${nA}=${sA[k]} capture${nB}=${sB[k]}`] : []));
  lines.push(structuralDiffs.length > 0 ? '  STRUCTURAL DIFFS (expected exact-match -- any entry here is a concern):' : '  structural metrics: all identical');
  lines.push(...structuralDiffs);

  for (const k of DETAIL_PAGE_KEYS) {
    const pA = pageSetFromDetail(dA[k]);
    const pB = pageSetFromDetail(dB[k]);
    if (!setsEqual(pA, pB)) {
      lines.push(`    ${k} pages: [${[...pA].sort((a, b) => a - b).join(',')}] vs [${[...pB].sort((a, b) => a - b).join(',')}] -- counts may match, but the pages involved differ`);
    }
  }

  const toleranceDiffs = [...REGRESSION_METRICS, ...NOISE_TOLERANT_METRICS].flatMap((k) => {
    const vA = isSkippedMetric(mA, k) ? 'skipped' : (mA[k] ?? 0);
    const vB = isSkippedMetric(mB, k) ? 'skipped' : (mB[k] ?? 0);
    return vA !== vB ? [`    ${k}: capture${nA}=${vA} capture${nB}=${vB}`] : [];
  });
  if (toleranceDiffs.length > 0) {
    lines.push('  noise-tolerant / AI-content diffs (expected to vary a little):');
    lines.push(...toleranceDiffs);
  }

  // Informational here (compareCaptures never throws -- "report, don't
  // gate" is this command's own existing character); finalize-baseline is
  // where this metric actually gates (must-not-increase vs. a prior
  // baseline). assertIndependentSamples still REFUSES to compute it (an
  // explicit line saying so, never a silent 0) on a cache-served run.
  try {
    assertIndependentSamples(rA, rB, id);
    const figsA = (dA.figures ?? []) as FigureRow[];
    const figsB = (dB.figures ?? []) as FigureRow[];
    const crossRun = computeAltCrossRunDivergence(figsA, figsB);
    lines.push(
      `  alt_cross_run_divergent: ${crossRun.divergentCount} (fabrication: both sides real, jaccard < ${ALT_CROSS_RUN_JACCARD_THRESHOLD})`
    );
    for (const p of crossRun.divergentPairs) {
      lines.push(`    p${p.page} (jaccard ${p.jaccard.toFixed(2)}): "${p.altA.slice(0, 80)}" vs "${p.altB.slice(0, 80)}"`);
    }
    lines.push(`  alt_missing_one_run: ${crossRun.missingOneRunCount} (drafting failure: one side empty, the other real)`);
    for (const p of crossRun.missingOneRunPairs) {
      lines.push(`    p${p.page}: "${p.altA.slice(0, 80)}" vs "${p.altB.slice(0, 80)}"`);
    }
    if (crossRun.shortPairsCount > 0) {
      lines.push(`  alt_cross_run_short_pairs: ${crossRun.shortPairsCount} (not gated, 1-2 content words on one side):`);
      for (const p of crossRun.shortPairs) {
        lines.push(`    p${p.page} (jaccard ${p.jaccard.toFixed(2)}): "${p.altA.slice(0, 50)}" vs "${p.altB.slice(0, 50)}"`);
      }
    }
  } catch (err) {
    lines.push(`  alt_cross_run_divergent / alt_missing_one_run: REFUSED -- ${err instanceof Error ? err.message : String(err)}`);
  }

  return lines;
}

function checkAgainstBaseline(id: string, metrics: Record<string, number>): { ok: boolean; lines: string[] } {
  const bPath = path.join(BASELINES_DIR, `${id}.baseline.json`);
  if (!existsSync(bPath)) {
    return { ok: false, lines: [`[${id}] no baseline found -- run finalize-baseline first`] };
  }
  const baseline: Baseline = JSON.parse(readFileSync(bPath, 'utf-8'));
  const lines: string[] = [];
  let ok = true;

  for (const [k, expected] of Object.entries(baseline.structural)) {
    // Defensive, not redundant (CodeRabbit, PR #884): a baseline FILE
    // written before QUARANTINED_METRICS existed can still have h1-h6
    // baked into its own `structural` object -- splitStructuralVsTolerant
    // excludes them on every NEW baseline, but an old baseline.json on
    // disk doesn't retroactively get rewritten, so this loop would
    // otherwise still gate `check` on a key that's since been declared
    // known-unstable, with no way for a fresh baseline to override it.
    if (isQuarantined(k)) continue;
    const actual = metrics[k];
    if (actual !== expected) {
      ok = false;
      lines.push(`  FAIL structural ${k}: expected ${expected}, got ${actual}`);
    }
  }
  for (const [k, { value: expected, tolerance }] of Object.entries(baseline.tolerant)) {
    if (isSkippedMetric(metrics, k)) {
      // Measured on the baseline, unmeasurable now (e.g. the tree went
      // flat): a change in the tree's shape worth a look, not a pass.
      ok = false;
      lines.push(`  FAIL ${k}: baseline ${expected}, now reported as skipped by measure.py`);
      continue;
    }
    const actual = metrics[k] ?? 0;
    const diff = actual - expected;
    // NOISE_TOLERANT_METRICS (e.g. alt_median_chars) has no "higher is
    // worse" direction -- a swing either way beyond the observed noise
    // window is worth a look, so it's checked on magnitude. Everything
    // else here is a REGRESSION_METRICS entry, which IS higher-is-worse.
    const isSymmetric = (NOISE_TOLERANT_METRICS as readonly string[]).includes(k);
    const exceeds = isSymmetric ? Math.abs(diff) > tolerance : diff > tolerance;
    if (exceeds) {
      ok = false;
      lines.push(`  FAIL ${k}: baseline ${expected} (±${tolerance}), got ${actual} (${diff >= 0 ? '+' : ''}${diff})`);
    } else if (diff !== 0) {
      lines.push(`  ok (within tolerance) ${k}: baseline ${expected} (±${tolerance}), got ${actual}`);
    }
  }
  // 2026-12-02: symmetric, same reasoning as NOISE_TOLERANT_METRICS above --
  // these are arbitrary structural counts (figures, headings, struct
  // elements...) with no inherent "higher is worse" direction, just a
  // known-nondeterministic one, so a swing either way beyond the recorded
  // tolerance is the thing worth a look.
  for (const [k, { value: expected, tolerance, cause }] of Object.entries(baseline.knownNondeterministic ?? {})) {
    const actual = metrics[k] ?? 0;
    const diff = Math.abs(actual - expected);
    if (diff > tolerance) {
      ok = false;
      lines.push(`  FAIL ${k} (known nondeterministic -- ${cause}): baseline ${expected} (±${tolerance}), got ${actual}`);
    } else if (diff !== 0) {
      lines.push(`  ok (within known-nondeterministic tolerance) ${k}: baseline ${expected} (±${tolerance}), got ${actual}`);
    }
  }
  for (const k of Object.keys(baseline.skipped ?? {})) {
    lines.push(`  (skipped, not checked: ${k} -- ${isSkippedMetric(metrics, k) ? 'still skipped' : `now measured as ${metrics[k]}`})`);
  }
  if (baseline.quarantined && Object.keys(baseline.quarantined).length > 0) {
    lines.push(`  (quarantined, not checked: ${Object.keys(baseline.quarantined).join(', ')} -- known unstable, see Theme C investigation)`);
  }
  // Unconditional, independent of baseline/tolerance -- see
  // MUST_BE_ZERO_METRICS' own comment for why these never get a pass just
  // because the baseline itself happened to measure nonzero too.
  for (const k of MUST_BE_ZERO_METRICS) {
    const actual = metrics[k] ?? 0;
    if (actual !== 0) {
      ok = false;
      lines.push(`  FAIL ${k}: must be 0, got ${actual}`);
    }
  }
  return { ok, lines };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]) {
  const mode = argv[2];
  const opts: Record<string, string> = {};
  for (let i = 3; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      opts[key] = val;
    }
  }
  return { mode, opts };
}

async function main() {
  const { mode, opts } = parseArgs(process.argv);
  if (!mode || !['run', 'capture', 'finalize-baseline', 'check', 'compare'].includes(mode)) {
    console.error('Usage: run-corpus.ts <run|capture|finalize-baseline|check|compare> [--titles T1,T2] [--run 1|2] [--from 1 --to 2]');
    process.exit(2);
  }

  mkdirSync(BASELINES_DIR, { recursive: true });
  const manifest = loadManifest();
  const titles = resolveTitles(manifest, opts.titles);

  if (mode === 'compare') {
    const nA = opts.from ?? '1';
    const nB = opts.to ?? '2';
    for (const id of titles) {
      for (const line of compareCaptures(id, nA, nB)) console.log(line);
      console.log('');
    }
    return;
  }

  if (mode === 'finalize-baseline') {
    // Batch-level precondition, checked once, before any per-title work:
    // every title's captures must share one deployed SHA with each other,
    // not just with their own sibling capture (finalizeBaseline's own
    // within-title check below). Deliberately not caught-and-continue --
    // this means the run itself straddled a deploy, which no amount of
    // per-title resilience should paper over.
    assertAllTitlesSameCommit(titles);

    // Same per-title resilience as the capture/run/check loop below -- one
    // title's structural mismatch must not stop the rest from even being
    // checked (real gap, found live 2026-11-25: T1's mismatch threw out of
    // this loop before T4/T5 were ever examined).
    const failures: Array<{ id: string; error: string }> = [];
    for (const id of titles) {
      try {
        finalizeBaseline(id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[${id}] FAILED, continuing with remaining titles: ${msg}`);
        failures.push({ id, error: msg });
      }
    }
    if (failures.length > 0) {
      console.error(`\n--- ${failures.length} title(s) FAILED to finalize ---`);
      for (const f of failures) console.error(`${f.id}: ${f.error}`);
      process.exitCode = 1;
    }
    return;
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir =
    mode === 'capture'
      ? BASELINES_DIR // capture writes directly into baselines/ with a .capture<N> suffix below
      : path.join(RUNS_DIR, timestamp);

  const deployedCommitSha = mode === 'capture' ? await getDeployedCommitSha() : null;
  if (mode === 'capture') {
    console.log(`Deployed commit SHA (via /health): ${deployedCommitSha}`);
  }

  // Only ever on capture --run 1, per explicit instruction -- axes4 is a
  // single shared global quota, not something to spend on every run.
  const runNum = mode === 'capture' ? opts.run : undefined;
  if (mode === 'capture' && (runNum !== '1' && runNum !== '2')) {
    console.error('capture requires --run 1 or --run 2');
    process.exit(2);
  }
  const withAxes4 = opts.axes4 === 'true' && mode === 'capture' && runNum === '1';
  if (opts.axes4 === 'true' && !(mode === 'capture' && runNum === '1')) {
    console.error('--axes4 is only supported on "capture --run 1"');
    process.exit(2);
  }
  if (withAxes4) {
    const quota = await getAxes4Quota();
    if (!quota.configured) {
      console.error('axes4 PAC is not configured/enabled for this tenant -- cannot run --axes4');
      process.exit(2);
    }
    const remaining = quota.pagesLimitThisPeriod - quota.pagesUsedThisPeriod;
    console.log(`axes4 PAC quota: ${quota.pagesUsedThisPeriod}/${quota.pagesLimitThisPeriod} pages used this period, ${remaining} remaining (resets ${quota.periodResetAt})`);
    if (remaining <= 0) {
      console.error('axes4 PAC quota exhausted for this period -- refusing to run');
      process.exit(2);
    }
  }

  // --job-id: attach to a job this script already created in an earlier,
  // since-interrupted invocation instead of uploading fresh (see
  // attachToExistingJob's own doc comment). Only meaningful for exactly one
  // title at a time -- one existing job id can't stand in for a batch.
  const existingJobId = opts['job-id'];
  if (existingJobId && titles.length !== 1) {
    console.error('--job-id only applies to a single title -- pass exactly one --titles id');
    process.exit(2);
  }
  if (existingJobId && mode !== 'capture') {
    console.error('--job-id is only supported with "capture"');
    process.exit(2);
  }

  const results: RunnerResult[] = [];
  const failures: Array<{ id: string; error: string }> = [];
  for (const id of titles) {
    // Real bug, found live (2026-11-24): one title's failure (upload/audit
    // error, a transient pdfjs-dist hiccup, etc.) used to throw out of this
    // loop entirely, silently costing every LATER title in the same
    // invocation its own run. Catch per-title, continue, and report every
    // failure together at the end -- a batch of 6 titles should never be
    // held hostage by one flaky one.
    try {
      const result = await runOne(
        id,
        manifest[id],
        mode === 'capture' ? path.join(RUNS_DIR, `${timestamp}-capture${opts.run}`) : outDir,
        withAxes4,
        existingJobId
      );
      result.deployedCommitSha = deployedCommitSha;
      results.push(result);

      if (mode === 'capture') {
        writeFileSync(path.join(BASELINES_DIR, `${id}.capture${runNum}.json`), JSON.stringify(result, null, 2));
      } else {
        writeFileSync(path.join(outDir, `${id}.result.json`), JSON.stringify(result, null, 2));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[${id}] FAILED, continuing with remaining titles: ${msg}`);
      failures.push({ id, error: msg });
    }
  }

  if (mode === 'check') {
    console.log('\n--- QC regression check ---');
    let allOk = true;
    for (const r of results) {
      const { ok, lines } = checkAgainstBaseline(r.id, r.measured.metrics as Record<string, number>);
      const peakRssMb = typeof r.peakRssBytes === 'number' ? `${(r.peakRssBytes / 1024 / 1024).toFixed(0)}MB peak RSS` : 'no RSS sample';
      console.log(`\n${r.id} (${r.axis}): ${ok ? 'PASS' : 'FAIL'}  [$${r.aiCostUsd.toFixed(2)}, ${r.wallSeconds.toFixed(0)}s, ${r.rounds} round(s), ${peakRssMb}]`);
      for (const l of lines) console.log(l);
      if (!ok) allOk = false;
    }
    console.log(`\n${allOk ? 'All titles passed.' : 'One or more titles regressed -- see FAIL lines above.'}`);
    if (!allOk) process.exitCode = 1;
  } else {
    console.log('\n--- Run summary ---');
    for (const r of results) {
      const peakRssMb = typeof r.peakRssBytes === 'number' ? `${(r.peakRssBytes / 1024 / 1024).toFixed(0)}MB peak RSS` : 'no RSS sample';
      console.log(`${r.id} (${r.axis}): ${r.stopReason}, $${r.aiCostUsd.toFixed(2)}, ${r.wallSeconds.toFixed(0)}s, ${r.rounds} round(s), ${peakRssMb}`);
    }
  }

  if (failures.length > 0) {
    console.log(`\n--- ${failures.length} title(s) FAILED (not captured/measured this run) ---`);
    for (const f of failures) console.log(`${f.id}: ${f.error}`);
    process.exitCode = 1;
  }
}

// Guarded so this file can be imported (e.g. by its own unit tests, see
// tests/unit/scripts/qc-regression/run-corpus.test.ts) without launching
// the real CLI -- without this, importing computeBaseline/checkPageIdentity
// etc. for testing would also run main() against whatever the IMPORTING
// process's own argv happens to be.
if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
