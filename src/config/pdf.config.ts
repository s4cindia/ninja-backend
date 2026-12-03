export const pdfConfig = {
  // Real incident (2026-09-25): a genuine production comparison-study PDF
  // (X8.pdf, ~1.43GB) was rejected by the old 500MB default.
  // Raised to 2GB per explicit decision to support real large-document
  // uploads. This meaningfully raises OOM risk for the ECS task -- pdf-lib
  // and pdfjs each hold their own full in-memory parse of the file
  // (see loadWithPdfLib/loadWithPdfjs in pdf-parser.service.ts) -- consistent
  // with this codebase's own prior finding that a much smaller 377-page
  // document already OOM-killed a 4GB task during a different per-page
  // operation, fixed by raising that task to 8GB (see maxContrastPages
  // below). If a 1-2GB PDF OOM-kills the task, the ECS task definition's
  // memory (not stored in this repo -- fetched live from AWS) is the next
  // thing to check/raise, same as that precedent.
  maxFileSizeMB: parseInt(process.env.MAX_PDF_FILE_SIZE_MB || '2000', 10),
  // Hard upload limit — rejects PDFs with more pages than this before any processing.
  // Set MAX_PDF_PAGES in .env to override (0 = no limit). Defaults to 5000.
  // MAX_AUDIT_PAGES is the effective processing cap and is usually much lower.
  maxPages: parseInt(process.env.MAX_PDF_PAGES || '5000', 10),
  // Defaults to uncapped (0) — a silent default cap here previously truncated
  // every audit of a >50-page document to its first 50 pages with no signal
  // to whoever was running it (found via a live Comparison Study trial: a
  // 414-page book was silently audited as if it were 50 pages, and every
  // downstream metric — pageCount, table/alt-text/contrast/heading
  // validation, score, Matterhorn compliance — was computed against that
  // truncated view). Set MAX_AUDIT_PAGES to a positive number in .env for
  // faster local-dev iteration on large PDFs; never rely on an implicit
  // default to do this in a shared/staging/production environment.
  maxAuditPages: parseInt(process.env.MAX_AUDIT_PAGES || '0', 10),
  // Same "silent truncation" issue as maxAuditPages above, found independently
  // in PdfContrastValidator: its own MAX_PAGES_CONTRAST=50 constant capped
  // contrast checking regardless of maxAuditPages, so an 805-page document
  // (maxAuditPages now uncapped) still only ever had its first 50 pages
  // checked for color contrast. Defaults to 0 (uncapped) for the same reason;
  // set MAX_CONTRAST_PAGES to a positive number in .env for faster local-dev
  // iteration on large PDFs -- contrast checking renders each page to canvas
  // via pdfjs + @napi-rs/canvas, real per-page cost unlike most other
  // validators, so this is the one cap worth having an explicit opt-in for
  // even in a shared environment if audit latency on very long documents
  // becomes a problem in practice.
  //
  // Confirmed live: a 377-page document (T2.pdf) OOM-killed the
  // ECS task (exit 137, "OutOfMemoryError: container killed due to memory
  // usage") during this exact per-page render loop, on a 4GB task -- fixed
  // primarily by bumping the task to 8GB and adding pdfjsPage.cleanup() per
  // page in pdf-contrast.validator.ts (releases pdfjs-dist's own internal
  // per-page render caches instead of leaving that to GC timing). This cap
  // is a further opt-in mitigation for anyone hitting the same wall on an
  // even larger document or a smaller task size -- not changed to a default
  // cap here, for the same reason maxAuditPages above isn't: a silent
  // default cap is a worse failure mode than the one it prevents.
  maxContrastPages: parseInt(process.env.MAX_CONTRAST_PAGES || '0', 10),
  supportedVersions: ['1.0', '1.1', '1.2', '1.3', '1.4', '1.5', '1.6', '1.7', '2.0'],
  workerSrc: 'pdfjs-dist/build/pdf.worker.mjs',
  // Real incident (2026-10-15): a real document (X1.pdf, a
  // PDF batch item) hung inside PdfComprehensiveParser.parse -- no further
  // log output, ever -- and sat there for ~24h with nothing to catch it,
  // permanently wedging a worker's concurrency slot (and, for a batch item,
  // a tenant's weighted budget unit, since the lease heartbeat keeps
  // renewing independently of whether real progress is happening). There
  // was previously no timeout anywhere in runAuditFromBuffer at all -- the
  // old `timeout: 120000` field here was dead code, never actually wired
  // up to anything. 15 minutes is deliberately generous: comfortably above
  // any legitimately slow real audit seen in this codebase's history (even
  // 2GB/multi-hundred-page documents), so this should only ever fire on a
  // genuine hang, not a slow-but-working comprehensive scan.
  auditTimeoutMs: parseInt(process.env.PDF_AUDIT_TIMEOUT_MS || String(15 * 60 * 1000), 10),
  // Real incident (2026-10-17): PdfAltTextValidator processed every image
  // strictly sequentially (one Gemini vision call awaited at a time before
  // starting the next), which looked identical to a hang in the logs --
  // total silence between "Found N images" and the final auditTimeoutMs
  // timeout above, since there's no per-image logging and no error to
  // retry/catch on the happy path. For an image-heavy document (506 images
  // on X1.pdf, 5934 on X4.pdf), real per-image Gemini
  // latency alone adds up past the 15-minute budget with nothing actually
  // broken. 8 is a conservative starting point -- high enough to cut
  // wall-clock time meaningfully, low enough to stay well under Gemini's
  // own rate limits (geminiRateLimiter's own limit is 60/min and advisory
  // only, so the real ceiling is Gemini's API, which retryWithBackoff
  // already handles via 429 backoff).
  altTextConcurrency: parseInt(process.env.PDF_ALT_TEXT_CONCURRENCY || '8', 10),
  // Same worker-pool pattern as altTextConcurrency above, applied to
  // PdfContrastValidator's per-page canvas rendering (Stage A of its
  // render/score split -- see that validator's own header comment) rather
  // than its per-item scoring, which stays sequential because it reads and
  // writes a genuinely cross-page, order-dependent accumulator
  // (backgroundSignatureCounts). Defaults far lower than altTextConcurrency:
  // contrast pages are full-resolution live canvas rasters held in memory
  // simultaneously by this many workers, not alt-text's pre-extracted,
  // size-capped (1024px) image buffers -- the same per-page render loop
  // this concurrency now parallelizes already OOM-killed a 4GB ECS task on
  // a 377-page document at concurrency 1 (see maxContrastPages' doc comment
  // above), so raise this only after load-testing at the real task memory
  // limit against that document and the 2040-page X4.pdf case.
  contrastRenderConcurrency: parseInt(process.env.PDF_CONTRAST_RENDER_CONCURRENCY || '2', 10),
  // AiAnalysisService.applyApprovedSuggestions' page-grouped concurrency
  // for color-contrast-fix application (Phase 2 of the apply-loop
  // parallelism work) -- the one suggestion type there that's genuinely
  // page-local-safe, now that pdf-contrast-writer.service.ts's own
  // verification step serializes just the target page instead of the
  // whole document (extractSinglePageBuffer) rather than doc.save()-ing
  // the whole shared document per fix attempt. A page's own suggestions
  // still run sequentially within its own closure; only DIFFERENT pages'
  // closures run concurrently with each other. 4 is a moderate starting
  // point, not yet load-tested against a large real document -- raise
  // only after measuring wall-clock and memory on one.
  applyPageConcurrency: parseInt(process.env.PDF_APPLY_PAGE_CONCURRENCY || '4', 10),
  // Bounds how many of pdf-audit.service.ts's 8 comprehensive-mode lanes
  // (Structure, Alt Text, Formula+Tables, Contrast, Links, Forms, Bookmarks,
  // Supplemental) run concurrently, via p-limit -- previously all 8 always
  // ran at once with no cap at all. Each lane is individually tuned and
  // already frees its own per-item buffers (altTextConcurrency,
  // contrastRenderConcurrency above), so no single lane looked like the
  // cause -- the risk is their AGGREGATE peak, concurrent with whatever
  // in-memory modifiedBuffer this same re-audit call is also holding. Real
  // incidents (X5.pdf and T3, both 2026-11-20): the
  // comprehensive re-audit pass died with no catchable exception and no
  // history log entry mid-flight (postRemediationProgress frozen at
  // altTextImageProgress 61/138, contrastPageProgress 198/544) -- the
  // signature of a hard container kill, not a normal thrown error -- on
  // 408-544 page documents. Same shape as a documented 2026-10-14 incident
  // (see auto-remediation-loop.service.ts's reconcileAllOrphanedRuns doc
  // comment), so this is a known, recurring failure class, not a one-off.
  // 4 (half of all 8 lanes) is a starting point, not load-tested against
  // the real ECS task memory limit -- raise or lower after measuring actual
  // peak RSS during a comprehensive re-audit on one of the documents above.
  auditLaneConcurrency: parseInt(process.env.PDF_AUDIT_LANE_CONCURRENCY || '4', 10),
  chunkSize: 10,
  // QC brief Theme B2 (internal 2026-11-23 QC brief):
  // buildFormulaTranscript's own only refusal is a Do/sh/EI operator in the
  // span -- a vector-drawn diagram (fill/line ops only, several text-run
  // labels) sails through it and gets misread as inline math notation (real
  // incident: Fig 7.1's axis labels "5"/"10" became "subscript"/
  // "superscript"). ai-analysis.service.ts's dispatch gates on these before
  // accepting a transcript. Calibrated against BOTH real titles, not
  // guessed: T1.pdf's 7 real vector diagrams
  // (the ones this gate must refuse) have bbox widths 240-295pt; T2_
  // PDF.pdf's 221 genuine inline-formula candidates (the ones this gate
  // must NOT refuse) have heights p50=32/p90=46/p99=66/max=74pt and widths
  // p50=110/p90=190/p99=256/max=373pt. The first version of this gate
  // (24pt/200pt) was verified live to wrongly refuse 87.3% of T2's
  // genuine formulas -- height is the clean discriminator (diagrams start
  // at 96pt, formulas max at 74pt); width is weaker (the two populations'
  // tails overlap around 240-260pt) and kept only as a secondary guard.
  formulaTranscriptMaxHeightPt: parseInt(process.env.PDF_FORMULA_TRANSCRIPT_MAX_HEIGHT_PT || '80', 10),
  formulaTranscriptMaxWidthPt: parseInt(process.env.PDF_FORMULA_TRANSCRIPT_MAX_WIDTH_PT || '320', 10),
  // Second signal alongside the bbox-size check above: how far apart (in PDF
  // points) the transcript's own text fragments sit vertically
  // (getFormulaTranscriptShapeSignals' own yRange) -- one inline expression's
  // sub/superscripts stay within a small band of the main baseline; a
  // diagram's axis/quadrant labels, laid out across a real page area, do not.
  // Confirmed against T2.pdf's real yRange distribution
  // (p50=1.42, p90=2.95, max=7.96pt) -- 20pt has wide headroom and needed
  // no adjustment.
  formulaTranscriptMaxYRangePt: parseInt(process.env.PDF_FORMULA_TRANSCRIPT_MAX_Y_RANGE_PT || '20', 10),
  // Item 4 of the 2026-12-02 build sequence (see
  // project_t6_bullmq_redelivery_eventloop_lock memory): pdfjs-dist +
  // @napi-rs/canvas page rendering is CPU-bound and doesn't reliably yield
  // to the event loop mid-render -- confirmed live, PdfContrastValidator's
  // own render loop alone hit 35-50s of max event-loop lag on real corpus
  // titles. contrastRenderConcurrency/applyPageConcurrency above control
  // how many renders are IN FLIGHT via pLimit, which only interleaves
  // async/await points on the SAME event loop -- it does not move the
  // actual synchronous render work off the main thread the way a real OS
  // thread does, which is why event-loop lag persists even at
  // concurrency 2. renderWorkerPoolSize is deliberately small and
  // separate from those settings: it bounds real worker_threads (one
  // genuine OS thread each), not in-flight promises. Starts conservative
  // (CPU core count on an ECS Fargate task is finite, same reasoning as
  // applyPageConcurrency's own doc comment) -- raise only after measuring
  // real task CPU/memory headroom.
  renderWorkerPoolSize: parseInt(process.env.PDF_RENDER_WORKER_POOL_SIZE || '2', 10),
  // A worker is assumed hung (not just slow) past this and its pending
  // call rejects so the caller isn't blocked forever -- the same
  // discipline renderRegionToBase64's own withRenderTimeout already
  // applies to a single pdfjs render task, extended to a whole
  // worker-thread round trip (render + sample + message-passing
  // overhead). 30s comfortably exceeds every real render time measured
  // so far (worst observed: a single contrast-validator page render+
  // sample well under this).
  renderWorkerTimeoutMs: parseInt(process.env.PDF_RENDER_WORKER_TIMEOUT_MS || '30000', 10),
};
