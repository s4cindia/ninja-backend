# Intended baseline changes

The PRs listed here change `measure.py` metrics on the QC regression corpus on purpose. The baselines
(`scripts/qc-regression/`, captured at f183c455) are not updated per PR. They are re-captured
together after Themes C2 and C3 land, and this list says which differences to expect then. A
difference that is not listed is a regression until someone shows otherwise.

Titles are referred to by anonymous id only (T1–T6).

| PR | Title | Metric | Old → new | Note |
|----|-------|--------|-----------|------|
| #960 | T1 | `title_looks_like_filename` | 1 → 0 | Title read from the title page (Theme D1) |
| #960 | T3 | `title_looks_like_filename` | 1 → 0 | Title read from the title page (Theme D1) |
| #958 | T6 | `alt_cross_run_divergent` tolerance | wider → tighter | Alt-text drafts now carry a language instruction derived from the document's own detected language (no catalog `/Lang` on T6), with the response validated and redrafted/rejected if it comes back in the wrong language. Any prior divergence caused by a language mismatch between runs is closed structurally; the tolerance window (observed spread between baseline captures) should narrow accordingly once T6 is recaptured. An informal DB-free two-run check (not an official recapture) found 0 language rejections across 293 calls and 7 remaining divergent pairs on T6, consistent with ordinary AI wording variance rather than a language defect — see [[project_2026_12_02_build_sequence_contrast_automode]]. |
| #958 | T6 | `alt_missing_one_run` | unchanged (not expected to move) | Same PR; this metric tracks drafting failures/rejections, not wording divergence, and isn't the target of the language fix. One case observed informally (1 of 293) — tracked separately per the README's own split, not expected to reach 0 from this fix alone. |
| #965 | T1 | `h1` | 1 → 13 | Chapters from the Contents |
| #965 | T1 | `outline_heading_mismatch` | 190 → 105 |  |
| #965 | T2 | `h1` | 1 → 30 | Chapters from the source's tagged H1s |
| #965 | T2 | `outline_heading_mismatch` | 524 → 51 |  |
| #965 | T3 | `h1` | 1 → 19 | Chapters from the source's tagged H1s |
| #965 | T3 | `outline_heading_mismatch` | 690 → 219 |  |
| #965 | T4 | `h1` | 1 → 8 | Chapters from the publisher's outline (12 bookmarks matched; 4 not found in the output yet) |
| #965 | T4 | `outline_heading_mismatch` | 250 → 236 |  |
| #965 | T5 | `h1` | 1 → 9 | Chapters from the layout (12 planned; 3 not matched yet) |
| #965 | T5 | `outline_heading_mismatch` | 127 → 129 | Small rise; T5's outline is the publisher's, which C3 keeps |
| #965 | T6 | `h1` | 1 → 17 | Parts from the publisher's outline; the source's H1s move to H2 |
| #965 | T6 | `outline_heading_mismatch` | 607 → 581 | 746 headings against 179 bookmarks, so at least about 567 stay unmatched |
| #970 | T1 | `outline_heading_mismatch` | 105 → 0 | Ninja's outline rebuilt from the corrected headings (after #965) |
| #970 | T1 | `bookmarks` / `bookmarks_top_level` | 99 / 62 → 92 / 13 | One bookmark per heading; top level = chapters |
| #970 | T2 | `outline_heading_mismatch` | 51 → 0 |  |
| #970 | T2 | `bookmarks` / `bookmarks_top_level` | 292 / 49 → 275 / 30 |  |
| #970 | T3 | `outline_heading_mismatch` | 219 → 0 |  |
| #970 | T3 | `bookmarks` / `bookmarks_top_level` | 475 / 2 → 460 / 19 | ±2 with the heading count between runs |
| #970 | T4–T6 | `bookmarks` | 99 / 120 / 179 unchanged | Publisher outlines are kept |

#965 (Theme C2) values come from a local simulation: the plan built from each source, applied to both baseline
captures and re-measured. `heading_level_skips` stays 0 on every title. The other levels
(`h2`–`h6`) move as chapters return to H1 and sections follow; T3 and T6 can differ by ±2
headings between runs, from which headings Gemini promotes, not from their levels.
#970 (Theme C3) values come from the same simulation, with the outline rebuild applied on top of the #965 outputs.

| #968 | T3 | `links_without_contents` | 178 → 0 | MATTERHORN-28-004 (Link annotation with no /Contents) was previously only ever detected by pdfa11y, an optional external validator not configured in this platform's staging environment (no `PDFA11Y_PATH` anywhere under `infrastructure/`) — so this class of defect was never surfaced to the fixer on a real job. `pdf-link-completeness.validator.ts` now detects it natively and unconditionally. The fix applies unattended (destination-derived description: URI host/path, internal page number, or a `/GoToR` cross-reference's own target file name — never AI-drafted, and always `apply-to-pdf` regardless of the tenant's own `linkTextMode`, since adding `/Contents` changes no visible text). Measured via a DB-free local run against this title's own output: 178/178 of its own native issues resolve. |
| #968 | T6 | `links_without_contents` | 231 → 27 | Same PR/fix as above. Measured: 204/231 resolve; the remaining 27 are Link annotations with no `/A` action and no `/Dest` at all — a different, genuinely broken-link defect (not a missing description on an otherwise-working link), tracked separately (issue #977) rather than fixed here. |
| #972 | T3 | `pages_running_head_tagged_as_content` | 19 → 0 (or near 0) | Confirmed a pure detection gap, not a manual-review-gate block: T3's running head is correctly `/Artifact` on nearly every page, but mistagged as real content on a scattered 19 of 408. The two existing detection passes in `pdf-header-footer-content.validator.ts` both miss this shape by construction — the exact-match pass's own per-page artifact-exclusion narrows its candidate pool down to exactly these pages, but its 50%-of-whole-document recurrence threshold can never be cleared by a ~5% subset; the per-chapter-varying pass explicitly skips any slot with only one distinct recurring text. A new third pass confirms "is this really a running head" from TOTAL recurrence (tagged + Artifact combined) instead, then flags whichever of its own occurrences are mistagged, however few — new code `HEADER-FOOTER-FIXED-TAGGED-AS-CONTENT`, auto-applied (not gated behind manual review, unlike the per-chapter-varying pass) since the match is exact-text + whole-document-recurrence, not a fuzzy heuristic. Excludes any occurrence whose own struct role is a genuine heading, so a chapter title that also opens its chapter as a real `/H*` heading is never swept up alongside its own later running-head repetitions. T4 is a separate, still-open detection gap — not covered by this fix. |
| #972 | T6 | `pages_running_head_tagged_as_content` | 37 → 0 (or near 0) | Same PR/fix as above; T6 shows the identical verso/recto running-head shape, 37 of 321 pages affected. |
| #980 | T1–T6 | `artifact_body_text_runs` | (new metric, measure.py v0.7) | Informational on capture until now; moved into `REGRESSION_METRICS` 2026-12-06, ahead of the second baseline -- see `scripts/qc-regression/README.md`'s own v0.7 section. No PR before #981 changes its value; it simply starts being gated. |
| #981 | T2 | `artifact_body_text_runs` | 77 → ~20 (predicted) | `retagDecorativeFigureAsArtifact` was hiding a figure's own drawn-in text (labels over a picture) by retagging the Figure as `/Artifact` or clearing its `/Alt`. T2 pages 230–232 lost 57 labels this way (20 in the original source → 77 in Ninja's pre-fix output, per the PR's own measurement). The fix restores grounded alt from the figure's own text instead of hiding it, so the next capture should land back near the original 20 -- not yet confirmed by an actual recapture. |
| #984 | T4 | `figures` | 102 → 129 | Seam-C A+B (local builds from the same zone exports, "main → this branch" per the PR body, not yet an actual recapture). New structure-tree pass: image-overlap joins, text-only Figure retagging, and figure-box-over-prose-as-P all change how many Figures the structure tree ends up with. |
| #984 | T4 | `figures_without_alt` | 102 → 129 | Same PR; at this pipeline stage no Figure yet carries `/Alt`/`/ActualText` (alt text is added later), so this tracks `figures` exactly -- not a separate regression, see the PR's own "reconciling" note. |
| #984 | T4 | `artifact_body_text_runs` | 1,179 → 24 | Same PR; per-line zone assignment means body text outside every zone becomes a tagged `P` instead of an `/Artifact`, closing nearly all of this gap (not fully -- 24 remain). |
| #984 | T4 | `pages_running_head_tagged_as_content` | 81 → 18 | Same PR; new running-head-as-Artifact detection (page-band + recurrence, not just exact whole-document match) catches most of T4's remaining cases. T4 was previously tracked as unaffected by A+B pending this exact change -- confirmed moved now that it's landed. 18 of 81 remain, a separate still-open gap from #972's. |
| #984 | T5 | `figures` | 40 → 35 | Same PR; see T4's note. PAC's own "Figures without alt" count (16 → 22) is a *partial* count on T5 only, stopped short by a parse error inherited from the publisher's original file -- the structure-tree count here is authoritative. |
| #984 | T5 | `figures_without_alt` | 40 → 35 | Same PR; see T4's note -- tracks `figures` exactly at this pipeline stage. |
| #984 | T5 | `artifact_body_text_runs` | 4,526 → 1 | Same PR; see T4's note -- closes nearly the entire gap on T5. |
| #984 | T5 | `h1` | 9 → 12 | Same PR; one chapter-opener H1 per page plus a merged chapter-number label brings all 12 of T5's planned openers to an H1, up from 9 of 12 after #965. |
| #1002 | T6 | `h1` | 21 → 15 (16 expected on a real job) | Root-causes the "Follow-up investigations" T6 `h1`=21 entry below: 6 of those 21 were a chapter/part heading nested directly inside T6's own big flow `/P` (invalid structure -- a `/H1-/H6` can never legally sit inside a `/P`), which made the existing heading-plan relevel walk blind to them, so they never got relevelled off H1. Lifting them out (the new `heading-in-paragraph.ts` fixer) and making the relevel walk see a heading nested in a `/P` at all (new, in `heading-style-classifier.ts`) closes 5 of those 6 to a correct lower level in a local simulation (`collectPlanInput`→`buildHeadingPlan`→`applyHeadingPlan`, same technique as #965/#970); the 6th is one of the 16 real chapter/part openers and correctly stays H1 once visible, landing the simulation at 15 (one opener short of the 16-opener target -- that last promotion needs the separate front-matter-title fixer, #996, which a real job runs but this local harness does not). |
| #1002 | T2 | -- | 6 headings lifted out of an illegal `/P` nesting (H2:2, H3:2, H4:2) | Same root cause and fix as T6's `h1` row above, found on T2 too, but none of T2's 6 instances are H1 -- lifting a heading out of a `/P` never changes its own level, so this has no visible `measure.py` metric delta (`h2`-`h6` counts are unchanged). No existing metric tracks "heading illegally nested in /P" itself (the nearest precedent, `l_illegal_children`/`li_illegal_children`, only covers `/L`/`/LI`); not added here since no `h1`-level count is at stake for T2. |
| #1002 | T3 | -- | 15 headings lifted out of an illegal `/P` nesting (H4:5, H5:6, H6:4) | Same as T2's row above -- T3's 15 instances are all H4-H6, so this is a real structural fix with no `measure.py`-visible metric delta either. |
| #1026 | T1 | `li_illegal_children` | 1 → 0 | #1020 follow-up: `canHoldDirectly` had no restriction for `/L`/`/LI`/`/TR`, so #1020's own `afterInterruptedHost` fallback could splice a floated `/Sect` (wrapping a floated figure on this title's list page) directly into an `/LI`, right after its `/LBody` -- an `/LI` may only hold `/Lbl`/`/LBody` (ISO 32000-1 14.8.4.3.3). New whitelist blocks it; this specific instance has no legal anchor at any depth (its `/LBody`'s own children are all `/Span`, so F-34's `isInlineOnlySplit` blocks a split there too) and correctly declines instead. Measured via a DB-free whole-book proof against this title's own output: full convergence loop confirms 0, `figures` count unchanged. |
| #1026 | T6 | `li_illegal_children` | 423 → 388 | Same PR/fix as above; whole-book 3-way comparison (pre-#1020 / current-main / this fix, same starting file) found the whitelist closes 15 pre-existing `/Sect`-into-`/LI` violations across 9 different pages, the same shape as T1's -- not just the one instance the fix was written for. Every remaining violation is a strict subset of the pre-#1020 baseline's own set; none is worse off. |
| #1026 | T6 | `l_illegal_children` | 87 → 0 | Same PR/fix, same measurement; the `/L` whitelist entry (legal children: `/LI`, `/L`, `/Caption`) closes a large, separate class of real violations on this title as a side effect. |
| #1027 | T1 | -- | the one real float interruption's own reading-order gap closes from 10 pages to ~0 (no `measure.py` metric tracks this directly) | #1026 follow-up: a float with no legal anchor anywhere inside an undecidable list used to just decline, leaving it wherever it originally sat. `beforeListFallback` now places it as a new, legal sibling immediately before the whole list instead. Confirmed via a DB-free whole-book proof against this title's own output: the figure now sits with page-85 content on both immediate neighbors (previously 83/95); `li_illegal_children` independently re-measured unchanged at 3 before and after (3 pre-existing, unrelated entries, already open separately) -- this fix changes none of them. |
| #1027 | T6 | -- | 15 floats resolve via `beforeListFallback` that previously declined as manual-review-only (no `measure.py` metric tracks "floats resolved vs. declined") | Same PR/fix; full scan-apply-rescan-until-fixed-point loop converges in 4 rounds. `li_illegal_children`/`l_illegal_children` independently re-measured unchanged at #1026's own 388/0 -- no regression; the 15 resolved floats are a side benefit (closer reading order), not a change to either illegal-children count. |
| #1024 | T1 | `struct_elements` | 2821 → 2820 | `applyTrailingSourceNoteMove`'s dispatch wiring (table-struct-trailing-note-move): the fixer unlinks a trailing note row's `/TR` from its container's `/K` without deleting the object, making it struct-tree-unreachable. Confirmed via a real recapture (not a simulation): `T1-cert-2.pdf` (pre-#1024) vs. `T1-cert-4-final-b.pdf` (post-#1024/#1026/#1027/#1029) -- see `scripts/qc-regression/README.md`'s 2026-12-12 entry. |
| #1024 | T2–T6 | `struct_elements` | unchanged | DB-free check against each title's own capture2 output: `findStructTables`/`planTrailingSourceNoteMove` finds 0 matching trailing-note tables on T2 (105 tables), T3 (19), T4 (8), T5 (8), and T6 (59). The fix has nothing to act on for these five titles. |
| #1029 | T1–T6 | `struct_elements` | unchanged (beyond #1024's own -1 on T1) | Changes the SHAPE of #1024's fix only (retags the note cell as the table's own trailing `/Caption` instead of a `/P` sibling, when the table has none already) -- no struct element is added or removed by this change itself, confirmed by the PR's own diff and test updates. |
| #1026 / #1027 | T2–T5 | `li_illegal_children` / `l_illegal_children` | unchanged | Both already sit at the floor (0 / 0) in each title's current baseline -- nothing left for `canHoldDirectly`'s whitelist or `beforeListFallback` to improve. |
| #1026 / #1027 | T6 | `li_illegal_children` / `l_illegal_children` | **correction: unchanged (25 / 82), not 423→388 / 87→0 as the rows above state** | Re-measured via a DB-free whole-book proof against T6's own current capture2 output (the file behind T6's current baseline) -- the real `findFloatInterruptions`/`fixReadingOrderFloatInterruption` scan-apply-rescan loop, run to convergence (11/158 found float interruptions resolved in 3 rounds). `li_illegal_children`/`l_illegal_children` were unchanged at 25/82 both before and after. The 423→388 / 87→0 rows above don't match T6's current baseline (25/82) at all, so they almost certainly predate a since-superseded T6 re-baseline from some other, unrelated change -- not reconciled against that older state here. `reading_order_backward_jumps` did improve (610 → 606) and has been re-baselined; see T6.baseline.json's own `changeLog`. |

Not PR-driven: T3's `artifact_body_text_runs` baseline-vs-original difference (34 in the original source → 25 in
Ninja's output) is the natural result of Ninja's own pagination/layout differing from the source's, confirmed by
the user 2026-12-04 as expected, not a defect to chase. No PR changes it and none is needed.

#982 (`autoSkipStuckSuggestionTypesDefault`) and #983 (`LINK-ANNOTATION-NO-TARGET`, detect-only, no dispatch fixer)
land with zero effect on any `measure.py` metric -- the former is off by default, the latter never changes the
output PDF -- so neither needs a row here. #978 says the same about itself in its own PR body.

## Second baseline capture (2026-12-08) -- confirmed gaps vs. the predictions above

T1-T5 captured at `7f4c2865`; T6 at `30c1fe06` (post-#992, re-audit-only -- output generation unaffected). Five of
the predictions above did not hold on a real end-to-end recapture; recorded here as known gaps, now the baseline
floor until each is investigated/fixed:

| Title | Metric | Predicted | Measured | Predicting PR |
|-------|--------|-----------|----------|----------------|
| T3 | `pages_running_head_tagged_as_content` | 0 (or near 0) | 19 -- unchanged from pre-fix | #972 |
| T6 | `pages_running_head_tagged_as_content` | 0 (or near 0) | 37 -- unchanged from pre-fix | #972 |
| T2 | `artifact_body_text_runs` | ~20 | 77 -- unchanged from pre-fix | #981 |
| T6 | `links_without_contents` | 27 | 56 | #968 |
| T6 | `h1` | 17 (simulation) | 21 -- +5 over 16 planned chapter/part openers | #965 |
| T4 | `outline_heading_mismatch` | 236 (simulation) | 355 | #965 |

T3/T6's `pages_running_head_tagged_as_content` and T2's `artifact_body_text_runs` landing at *exactly* their
pre-fix values (not partially improved) points at a dispatch/wiring gap rather than a detection-logic error in
#972/#981 -- under investigation, not yet root-caused. T6's `links_without_contents` and `h1` overages, and T4's
`outline_heading_mismatch` overage, are also under investigation. None of these five are regressions from any PR
in this baseline window -- they're predictions (two of them explicit simulations, see the #965/#970 note above)
that a real recapture didn't confirm.

### Tolerance notes for this capture

- T6's small heading-count variance between this baseline's own two captures (`h3`: 160 vs 161) is accepted as
  AI chapter/part-promotion variance, not nondeterminism to chase -- already tolerated per-title by
  `run-corpus.ts`'s existing `knownNondeterminismCause` exception for `HEADING_METRIC_KEYS` ("confirmed on T2
  and T6"); no code change needed for this.
- `alt_noise_words_new` is newly added to `NOISE_TOLERANT_METRICS` (`scripts/qc-regression/run-corpus.ts`) --
  it was always meant to be informational-only per `scripts/qc-regression/README.md`'s own description, but
  wasn't actually in any of the three exemption lists, so `finalize-baseline` was treating it as a structural
  exact-match metric by accident (surfaced by T2's capture1-vs-capture2 diff: 0 -> 1). Tooling bug, fixed in
  this same change, not a baseline regression.
- T5's real run-to-run structural drift (`struct_elements`, `text_ops_tagged`/`artifact`, `figures` and related
  counts, plus a `pages_more_figures_than_source` page-identity difference) is NOT the zone-detection cache --
  confirmed hitting on both captures. Attributed instead to figure/image-to-figure matching variance, still
  under investigation; added to `KNOWN_NONDETERMINISM_CAUSE_BY_TITLE` in `run-corpus.ts` so `finalize-baseline`
  tolerates it (standard `max(1, 2x|run1-run2|)` tolerance) rather than refusing.
- T2 and T5 each surfaced one new `alt_missing_one_run` pair on this capture (T2: 2 total, was 1; T5: 1, was 0
  -- a drafting failure where one run's AI alt-text drafting declined/failed for a Figure the other run drafted
  something real for). Both titles' *existing* `baseline.json` predated this entire doc (captured at `f183c455`,
  before every PR listed above), so the "must not increase" comparison was against a reference point many PRs
  out of date -- not unique to T2/T5, just the two titles where the old number happened to be exceeded. Archived
  both stale files to `QC_CORPUS_DIR/baselines/archive-pre-second-baseline-2026-12-08/` and re-finalized fresh;
  these new counts are now each title's own floor going forward.

## Follow-up investigations opened by this capture (counts only, not yet fixed)

- **T3/T6 `pages_running_head_tagged_as_content` landing exactly at pre-#972 values**: confirmed NOT a
  dispatch/apply-side gap -- #972's fixer is correctly wired (confidence 0.92, auto-apply) and the validator
  runs in the main audit flow. The validator itself returns **zero** issues of all three header-footer codes on
  both real jobs, while `measure.py`'s independent count finds 19 (T3) / 37 (T6) actual occurrences -- the gap
  is in the detection logic/thresholds not firing on these real documents, not in routing. (Separately: a stale
  doc comment in `pdf-audit.service.ts` claims #972's code is "detect-only," contradicting its own dispatch
  wiring -- worth a comment fix regardless.)
- **T6's 56 `links_without_contents` (not 27)**: all 56 are on exactly 2 pages (front-matter, dense two-column
  list layout), identical in both independent runs -- not a per-round link-creation regression (every
  link-creation fixer already sets real `/Contents`, confirmed in code). The actual gap is in
  `matchUndescribedLinkByPosition`'s positional matching: rows 15-16pt apart fall inside its own
  `LINK_AMBIGUITY_MARGIN_PT=10` ambiguity window, so it declines nearly all of them every round rather than
  risk a wrong match. Whether these 56 are original-source annotations or pre-#968 Ninja-created ones is still
  open.
- **T6's 21 `h1` (not 16 planned chapter/part openers)**: H1 promotion isn't exclusively gated by heading-plan
  membership -- `analyzeHeadingStyleMismatch`'s AI classification pass promotes an out-of-plan candidate to H1
  via font-size cluster-matching or a bare size-ratio fallback, neither of which checks plan membership.
  `outline_heading_mismatch`'s own detail confirms 8 headings with no matching top-level bookmark (stable
  across both runs); pages 12 and 38 each carry two separate H1s, consistent with this fallback promoting an
  unrelated same-size heading alongside a genuine opener. Doesn't cleanly reconcile to exactly 5 from available
  data -- needs per-page struct-tree detail `measure.py` doesn't expose.
  **Partly root-caused by #1002** (see that PR's row above): 6 of these 21 were a heading nested directly
  inside T6's own big flow `/P`, invisible to the relevel walk for that reason alone, not the cluster-match/
  ratio-fallback mechanism described above. #1002 closes 5 of those 6 to a correct lower level in a local
  simulation (21 → 15); the 6th is a genuine opener and correctly stays H1. The cluster-match/ratio-fallback
  mechanism above still stands as a separate, real cause for whatever doesn't reconcile once #1002 lands and
  a fresh capture confirms the real number -- not fully superseded by this finding.
- **`font-tounicode-extend-fix` never resolves on T2/T3/T4/T6**: root-caused. Its apply handler
  (`ai-analysis.service.ts`) reports `success: true` unconditionally, even when `extendPartialToUnicode` is a
  genuine no-op (composite/Type0 fonts, or a symbol/math encoding it can't safely re-derive -- by design, per
  the fixer's own comment). The stuck-detection logic (#982) flags a type stuck purely by its `applied` count
  staying identical round to round, so an always-"successful" no-op against the same unfixable font/code set
  trips it every time. Same font instance repeats each round, not different ones churning. Real fix (not applied
  here): report `success: fontsExtended > 0` so a genuinely unfixable case can route to manual review instead
  of looping.
