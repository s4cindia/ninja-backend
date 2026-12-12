# QC regression corpus

Catches heuristic regressions in the PDF accessibility pipeline that synthetic
unit-test fixtures can't -- the kind of bug a PR can only introduce on a real
document (a real DeviceN JPEG's actual channel count, a real shared-MCID
composite figure, a real vision hallucination). Grew directly out of three
real regressions found this way on one title; see the QC regression report
for the full writeup (kept outside this repo -- see "Hygiene" below).

## How it works

1. Each corpus title is driven through the **real product path**: upload,
   start Full Auto Mode, poll to completion, download the remediated PDF.
   No bypass of the job/queue/DB-coupled pipeline -- the point is to test
   exactly what a user's document goes through.
2. `measure.py` (standalone, Python 3 + pikepdf, no Ninja code imported)
   independently measures both the source and the output PDF and reports
   flat structural counts. It never trusts Ninja's own validators or logs
   for these numbers -- deliberately, since Ninja's own self-report has
   been wrong before.
3. `run-corpus.ts` drives the upload/auto-mode/download cycle, invokes
   `measure.py`, and diffs the result against a saved baseline.

## Hygiene -- read before touching this directory

**Nothing with a real title, ISBN, or filename is ever committed.** Every
corpus title is referred to only by an anonymous id (`T1`-`T6`) in this
repo, in `manifest.example.json`, in this README, and in any CLAUDE.md
note. The real id-to-filename mapping lives in `manifest.json` inside
`QC_CORPUS_DIR` -- a local directory **outside both repo clones** -- and is
never committed. Every baseline and run-result JSON also lives there, not
here, even though `measure.py`'s own `metrics` object is just flat numbers
with no extracted text -- keeping it all in one place avoids the mapping
leaking indirectly through a committed baseline's filename or path.

If you ever paste a run's output somewhere outside this tooling (a PR
description, a Slack message), scrub it down to the `T<n>` ids and the
numbers -- never the real title.

## Setup

1. Pick a local directory **outside both repo clones**, e.g.
   `C:\Users\<you>\ninja-qc-corpus\`. Set `QC_CORPUS_DIR` to it.
2. Put the real PDF files there, and write `QC_CORPUS_DIR\manifest.json`
   following `manifest.example.json`'s shape, with real filenames instead
   of `t1.pdf` etc.
3. Install the measurer's one dependency: `pip install pikepdf`.
4. Get a bearer token for the environment you're testing against (same
   shape as any other API client) and set `QC_AUTH_TOKEN`. Treat it as a
   secret -- never commit it, never put it in `manifest.json`.
5. Optional: `QC_API_BASE` (defaults to the staging API), `QC_PYTHON`
   (defaults to `python` -- set if your pikepdf install is under `python3`
   or a venv).

## Usage

```bash
# Quick iteration while developing the runner/measurer themselves --
# 2-3 titles, not the full gate.
npx tsx scripts/qc-regression/run-corpus.ts run --titles T1,T2

# Establish a baseline: capture twice, back to back. Structural metrics
# must match exactly between the two captures -- if they don't, that's
# nondeterminism in the pipeline or the runner itself, not noise, and
# finalize-baseline will refuse to proceed until it's investigated.
npx tsx scripts/qc-regression/run-corpus.ts capture --run 1 --titles T1,T2,T3,T4,T5,T6
npx tsx scripts/qc-regression/run-corpus.ts capture --run 2 --titles T1,T2,T3,T4,T5,T6
npx tsx scripts/qc-regression/run-corpus.ts finalize-baseline --titles T1,T2,T3,T4,T5,T6

# Before merging a theme PR: full set is the real gate.
npx tsx scripts/qc-regression/run-corpus.ts check --titles T1,T2,T3,T4,T5,T6
```

`check` prints a clear PASS/FAIL per title and exits nonzero if anything
exceeded its tolerance. **This is currently a required, documented manual
step** (run it, paste the output into the PR description), not an
automated CI gate -- real AI-API cost per run and some inherent noise in
vision-derived metrics mean the tolerances need to prove out over a few
real theme PRs before an automatic block is trustworthy. Promote later
once that's shown out.

## What gets a tolerance vs. an exact match

Structure-tree-shape metrics (tables, lists, headings, bookmarks, etc. as
raw counts) are expected to be **exactly** reproducible between two runs of
the same code -- `finalize-baseline` enforces this and refuses to proceed
otherwise. The subset of metrics that can genuinely vary run to run because
they depend on fresh AI output (`figures_without_alt`, `tables_without_th`,
`li_not_in_l`, `top_level_floats`, `reading_order_backward_jumps`,
`pages_running_head_tagged_as_content`, `text_ops_untagged`,
`heading_level_skips`, `alt_noise_words`, `alt_generic`, `alt_duplicate`,
`figures_content_empty`, `pages_more_figures_than_source`,
`source_alt_lost` -- see `REGRESSION_METRICS` in `run-corpus.ts`) gets a
tolerance derived from the *observed* spread between the two baseline
captures, never a guessed number. All of these are higher-is-worse
counts, so `check` only flags a regression when a title's number goes up
beyond its own tolerance.

`source_alt_lost` (measure.py v0.2+) matters specifically because at
least two corpus titles already carry publisher-written alt text before
Ninja ever touches them -- this is the metric that catches Ninja
overwriting or losing good existing alt text, which none of the other
metrics would see (they only look at the output in isolation).
`alt_noise_words_new` and `source_alt_texts` are also available (same
v0.2+, only computed when `--source` is given) but are informational
only for now, not gated.

## measure.py v0.5 -- tables, lists and marked-content nesting (QC Theme E)

| Metric | Counts | Checker rule it tracks |
| --- | --- | --- |
| `th_without_scope` | TH with no `/Scope` in a `/Table`-owner attribute | PDF/UA table headers. **Reader fix:** before v0.5 only a bare `/A` dictionary was read, so every TH Ninja scoped (its writer always emits the `/A` array form) counted as unscoped. Values from older captures are not comparable. |
| `tables_without_summary` | `/Table` with no `/Summary` in its `/A << /O /Table >>` dict | Acrobat "Table summary" |
| `tables_summary_legacy_key` | `/Table` with `/Summary` as a direct key (ignored by checkers) | informational |
| `lbl_lbody_not_in_li` | Lbl/LBody whose parent isn't LI | Acrobat "List items" |
| `l_illegal_children` | child of L that isn't LI, L or Caption | Acrobat "List items" |
| `li_illegal_children` | child of LI that isn't Lbl or LBody (e.g. a nested L placed directly in the LI) | ISO 32000-1 14.8.4.3.3 |
| `nested_mcid_spans` | MCID-bearing BDC opened inside another one (page content streams only) | content belongs to two elements |
| `artifact_inside_tagged` | `/Artifact` sequence opened inside an MCID-bearing one (page content streams only) | Matterhorn 01-003 |
| `figures_labelled_table` | Figure whose own content contains, or whose adjacent sibling starts with, "Table N". Matched on raw string bytes, not ToUnicode-decoded text: labels in CID/custom-encoded fonts are missed (undercounts only) | table tagged as Figure |
| `pdfx_claim` | 1 if Info `GTS_PDFX*` keys or XMP `pdfx`/`pdfxid` properties remain | stale PDF/X claim |

All are in `REGRESSION_METRICS`. A baseline finalized before v0.5 doesn't
have these keys and `check` only compares keys a baseline recorded, so
re-finalize baselines after this version lands (and expect the old
structural `th_without_scope` value to change). Synthetic-PDF unit tests:
`python scripts/qc-regression/test_measure.py -v`.

### v0.5.1 -- `top_level_floats` is skipped on flat trees

`top_level_floats` counts main-flow blocks smaller than 5% of the tree. On a
flat main flow -- more than 50 top-level blocks (`FLAT_TREE_MIN_BLOCKS`) and
none of them `Part`/`Art`/`Sect`/`Div` (RoleMap-resolved), the shape Ninja
builds for an untagged source -- nearly every block is "small", so the number
means nothing (T4: 587 of 591). There measure.py reports
`top_level_floats: null`, puts the reason in `details.top_level_floats`
(`{"skipped": "flat tree", ...}`) and leaves it out of `delta`.
`reading_order_backward_jumps` remains the reading-order signal on those
titles.

`run-corpus.ts` never gates a skipped metric: `finalize-baseline` records it
under the baseline's `skipped` instead of `tolerant`, and `check` lists it as
not checked. A metric the baseline measured that comes back skipped fails
`check` (the tree changed shape).


## measure.py v0.6 -- outline vs headings (QC Theme C)

| Metric | Counts | Gating |
| --- | --- | --- |
| `bookmarks_top_level` | outline items at the top level | structural (exact match) |
| `outline_heading_mismatch` | bookmarks with no matching heading, plus headings with no matching bookmark | `REGRESSION_METRICS` |

Each heading is expected to have one bookmark, nested the way the headings nest
(under the nearest earlier heading of a lower level) and pointing at the
heading's page. The two sequences of (depth, page) are compared by longest
common subsequence, after trimming their common prefix and suffix; whatever is
left out on either side counts. Titles aren't compared: heading text is
font-encoded bytes to pikepdf. A heading tree whose outline was built from it
scores 0; QC finding F-02's shape (every heading nested under one root entry)
doesn't. A publisher outline over an untagged source scores high: there the
number is informational, a floor for `check`, not a defect count.
`details.outline_heading_mismatch` lists the unmatched entries (depth and page
only, no text). Above `LCS_MAX_CELLS` the comparison is skipped: `null`, with
the reason in details.

Destinations are resolved from explicit page arrays, `/GoTo` actions and named
destinations (`/Names /Dests` or `/Dests`).

Baselines finalized at `f183c455` had these keys added by re-measuring their
saved capture PDFs with v0.6 (no new staging run).

## measure.py v0.7 -- body text hidden as artifacts

| Metric | Counts | Gating |
| --- | --- | --- |
| `artifact_body_text_runs` | non-blank text shows inside `/Artifact` whose baseline lies between the header and footer bands (`MARGIN_BAND`, 10% top and bottom) | regression (2026-12-06) |
| `artifact_body_text_pages` | pages with at least one such show | informational |

An artifact is decoration that assistive technology skips. Running heads and
page numbers belong there; body text, titles and index entries don't. Positions
use the full transform (`cm` with `q`/`Q`, `Tm`, `Td`/`TD`/`T*`), the same
tracking as the margin-line metrics. Form XObject contents aren't descended
into, as elsewhere in the page scan. `details.artifact_body_text_runs_pages`
lists `{page, runs}`, most first (no text). `artifact_body_text_runs` moved
into `REGRESSION_METRICS` ahead of the second baseline capture (2026-12-06);
`artifact_body_text_pages` stays informational.

## `alt_cross_run_divergent` / `alt_missing_one_run` -- catching ungrounded fabrication

Real bug, 2026-11-26: `draftComplexImageBaseline` (`ai-analysis.service.ts`)
called Gemini's text-only generation method for a "describe this image"
prompt with no image attached at all -- a different, confidently-worded,
completely unrelated fabrication every run, since nothing grounded it (T4:
"AWS architecture diagram showing a VPC with public and private subnets,
ECS Fargate..." for an actual conception/implantation diagram). Two earlier
designs (whole-book and same-page literal word-overlap against the PDF's
own prose) were tried and rejected: most photo alt text legitimately shares
no vocabulary with surrounding prose at all (it describes a visual scene,
not a paraphrase of the page), so neither design separated real
fabrications from normal variety.

`compare` and `finalize-baseline` instead match each Figure's alt text
ACROSS the two independent runs being compared (same page, greedy
highest-Jaccard pairing -- no MCID/struct-position data needed; validated
that identical/near-identical text always self-selects its own true
counterpart even on a page with several short labels, e.g. T4's
"Chemistry"/"Closeness"/"Commitment"). A genuinely accurate description's
key nouns stay stable even when reworded; an ungrounded fabrication has no
reason to agree with itself at all. Validated directly against the real
capture pairs that found this bug (T1, T4, T5): every known-real
fabrication scored **exactly 0.00** stopword-filtered, lightly-stemmed
content-word Jaccard similarity; the lowest score among legitimate
(reworded-but-accurate) pairs was 0.04 across all three documents --
`ALT_CROSS_RUN_JACCARD_THRESHOLD` (0.02) sits well inside that gap.

**Two counts, split by root cause, not one** -- a pair where BOTH sides are
real (non-empty) but disagree is `alt_cross_run_divergent` (the
fabrication signal above). A pair where exactly ONE side is empty and the
other real is a DIFFERENT defect -- `alt_missing_one_run` -- one run's
drafting declined, failed, or was rejected entirely for a Figure the other
run drafted something real for. Confirmed real and genuinely distinct: T1
has a `alt_missing_one_run` case (p82, a parked drafting-failure item,
unrelated to the vision-call bug) alongside its own `alt_cross_run_divergent`
case (p155); T4 has one of each too (p50 missing, p62/p85/p89 divergent).
Counting both under one number would conflate two unrelated root causes,
and `draftComplexImageBaseline`'s vision fix should only be judged against
the one it actually targets -- its acceptance test is
`alt_cross_run_divergent == 0`, while `alt_missing_one_run` is tracked
separately and not expected to reach 0 from that fix alone (T1's p82 stays
open as its own parked item). Pairs where BOTH sides are empty are
dropped entirely (both runs agreeing they drafted nothing isn't
interesting either way).

Pairs where either side has a short but NONZERO content-word count (1-2
words, e.g. a single label like "Chemistry") are reported separately as
`alt_cross_run_short_pairs` and excluded from BOTH gated counts -- a short
label's Jaccard score is dominated by chance, not a meaningful signal.

Must-not-increase, like `REGRESSION_METRICS`, but computed differently:
there's no single-capture value to diff, since the check is inherently a
comparison between two runs. `finalize-baseline` records both counts in
`<id>.baseline.json`'s own `altCrossRunDivergence` field (`count` and
`missingOneRunCount`) and refuses to finalize a NEW baseline if EITHER
count exceeds what the EXISTING baseline recorded, checked independently
(the pairs themselves are written to `<id>.alt-cross-run.details.json`,
same outside-git hygiene as everything else here). `compare` only reports
both (that command never gates on anything).

**Refuses outright (an explicit error line, never a silent 0)** if either
capture was served from an AI response cache (`RunnerResult.aiResponseCache`,
not populated by anything today -- the separately-planned AI response
cache doesn't exist yet) -- a cache hit means that run never independently
re-asked the model at all, so agreement between the two captures would
prove nothing.

**Known blind spot, by design**: this only catches a fabrication that
DISAGREES with itself across two runs. A model that confidently, visually
plausibly, and *consistently* describes the wrong thing the same way every
single time would score a perfect Jaccard match and sail through untouched
-- cross-run divergence is evidence of ungroundedness, not proof of
correctness, and the inverse doesn't hold either. Closing this gap needs an
actual judge that can compare the image against its own alt text, which is
out of scope for this corpus's two-independent-samples design. Planned (not
built): an optional judge tier at baseline-capture time -- a sample of
Figure crops + their drafted alt text sent to a different model family
(Claude) asking whether the description actually matches the image. Until
that exists, a consistent-but-wrong description is a human-sampling
problem, not a corpus-tooling one.

## Acceptance test for this tooling itself

Before trusting a baseline from this runner, confirm it actually catches
known-real regressions. On this corpus, `T1`'s own QC regression report
(see the measurer's delivery notes, kept outside this repo) already
confirmed `measure.py` flags all three known regressions comparing two
real prior runs. As a determinism smoke test, running `T1` once through
this runner should reproduce those same known structural numbers -- a
mismatch means investigate the runner/pipeline before baselining anything.

## Baseline updates (per-title re-baselines)

When a landed fix changes a title's *expected* structural shape (not a
regression -- the new shape is the correct one), the per-title baseline
file in `QC_CORPUS_DIR` is updated directly rather than left to disagree
with reality forever. The reasoning goes in the baseline JSON's own
`changeLog` array (`{date, fields, reason}`); this README gets a short
entry too, since the baseline file itself is never committed (see
"Hygiene" above) and a reviewable record of *why* a title's numbers moved
still belongs in the repo.

**T5, 2026-12-10 -- heading levels, following #1012:** T5's second
baseline (captured before #1012) recorded `h1-h6: 12/11/6/28/0/0`
(`outline_heading_mismatch: 123`). That shape itself reflected two
upstream changes, not a clean baseline: #989 (`isProseHeading`) correctly
demoting 23 prose-styled zones out of the heading tree, each orphaning a
source bookmark (+17 to `outline_heading_mismatch`), and #995
(`rankStyleLevels`'s pre-#1012 form) leveling the untagged source's
remaining headings by style rank alone, with no outline-depth input at
all -- collapsing most of them to H4. #1012 adds that missing outline-depth
calibration. Re-measured post-#1012: `h1-h6: 13/8/7/5/1/0`
(`outline_heading_mismatch: 128`) -- now the new baseline. The residual
`outline_heading_mismatch` increase (123->128) is not fully explained by
the same bookmark-orphaning mechanism and is tracked as an open question
in #1013 rather than papered over here.

`pages_more_figures_than_source` was NOT re-baselined in this update --
its existing tolerance (43 +/-2) stays as-is. That round measured 46 (+3
beyond tolerance), but this is the same pre-existing YOLO zone-detection
GPU-inference nondeterminism already documented on T4/T6, not an effect
of #1009/#1010/#1012.

**T1, 2026-12-11 -- heading/bookmark levels, following #1017:** T1's
baseline (captured 2026-12-08) recorded `h1-h6: 13/65/14/0/0/0`
(`bookmarks: 92`, `bookmarks_top_level: 13`, `struct_elements: 2824`).
#1017 promotes chapters 1, 3, and 9 plus the Conclusion to H1 (previously
a lower level), merges some duplicate labels, and removes 3 duplicate
bookmarks. Re-measured on a fresh certification capture: `h1-h6:
17/61/11/0/0/0` (`bookmarks: 89`, `bookmarks_top_level: 17`,
`struct_elements: 2821`) -- now the new baseline.

`li_illegal_children` was NOT re-baselined in this update -- the same
capture measured 0->1 (page 85, an illegal `Sect` child inside an `LI`),
but this is outside the #1017 explanation and stays an open, unexplained
regression tracked separately, not folded into this baseline change.

**T1, 2026-12-12 -- table source-note shape, following the Caption fix to
#1024's `applyTrailingSourceNoteMove`:** PAC 2026 flagged the page-65
table's moved source note -- a `/P` sibling placed right after the table
-- as "Possibly inappropriate use of a P structure element", since it
still sits inside the table's ruled visual frame. The fixer now retags
that same cell as the table's own trailing `/Caption` (its last child)
instead, when the table doesn't already have one; a table that already
has a Caption keeps the old P-after-table placement rather than risking
two Captions on one Table. This changes the SHAPE of the existing fix, not
the element count: no struct element is added or removed by this change
beyond what #1024 already did, so no metrics here needed re-baselining
for this fix specifically. (`struct_elements` still needs a fresh T1
baseline capture to absorb #1024/#1026/#1027's cumulative effect --
tracked separately, deferred per explicit instruction, not part of this
change.)

**T1, 2026-12-12 -- `struct_elements`, absorbing #1024/#1026/#1027/#1029's
cumulative effect (closes the item deferred above):** measured against the
real T1 certification output rather than a local simulation --
`T1-cert-2.pdf` (pre-#1024, `struct_elements: 2821`, the prior baseline)
vs. `T1-cert-4-final-b.pdf` (post-#1024/#1026/#1027/#1029, `struct_elements:
2820`) -- confirming #1024's own predicted -1 (its `applyTrailingSourceNoteMove`
fixer unlinks a trailing note row's `/TR` without deleting the object,
making it struct-tree-unreachable) with no further change from #1026,
#1027, or #1029. This same pair of real captures also closes the
2026-12-11 `li_illegal_children` open regression above: the newer capture
re-measures it at 0, matching this baseline's existing (unchanged) value --
consistent with #1026's `canHoldDirectly` whitelist tightening resolving
the page-85 case.

Two more real-capture differences were found on the same pair and are
**not** folded into this change: `alt_median_chars` (243 -> 267) and
`alt_over_250_chars` (5 -> 8, breaching this baseline's own zero
tolerance). Neither #1024/#1026/#1027/#1029 touches alt-text generation.
**Explained, not a regression** (recorded here for the next baseline
update, not re-baselined now -- this baseline's own `alt_median_chars`/
`alt_over_250_chars` values and tolerances are unchanged by this entry):
three Figure alt-text edits landed on this capture's run (one Figure's
alt text rewritten, a second Figure's alt text added, and Figure 10.1's
974-character long description moved into `/Alt`), not a code change
in this window.

**T2-T6, 2026-12-12 -- confirmed unchanged by #1024/#1026/#1027/#1029:**
T2-T5 have no trailing source-note tables at all (`findStructTables` +
`planTrailingSourceNoteMove` against each title's own capture2 output: 0
matches on all four), so #1024/#1029 do not apply. T2-T5 also already sit
at the `li_illegal_children`/`l_illegal_children` floor (0/0) in their
current baselines, so #1026/#1027 have nothing left to improve there.

T6 has 59 struct tables but none match the trailing-note shape either
(#1024/#1029 confirmed unchanged there too). For #1026/#1027, a DB-free
whole-book proof against T6's own capture2 output (the file behind its
current baseline) ran the real `findFloatInterruptions` /
`fixReadingOrderFloatInterruption` scan-apply-rescan loop to convergence:
11 of 158 found float interruptions resolved (3 rounds), improving
`reading_order_backward_jumps` 610 -> 606 (now re-baselined -- see the
file's own `changeLog`). `li_illegal_children` (25) and `l_illegal_children`
(82) were unchanged by this run. This contradicts this repo's own
`docs/qc/intended-baseline-changes.md` #1026/#1027 rows for T6 (423 -> 388
/ 87 -> 0), which don't match T6's current baseline at all and most likely
predate a since-superseded T6 re-baseline -- corrected there rather than
reconciled here, since this update's own measurement is against T6's
current, real baseline file.

## Corpus size

The full 6-title set is the real gate for a theme PR. A 2-3 title subset
(`--titles T1,T2`) is fine while iterating on the runner or measurer
themselves, but isn't a substitute for the full set before merging.

Two real titles already known in this codebase's own history (one ~330MB
with ~5900 images, one ~1.4GB) are deliberately excluded from this corpus
-- too large for a routine run. Worth a separate, periodic "stress tier"
later if ever wanted; out of scope here.
