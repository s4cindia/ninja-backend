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
