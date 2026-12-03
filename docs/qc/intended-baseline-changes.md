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
