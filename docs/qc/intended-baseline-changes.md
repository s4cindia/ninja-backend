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
