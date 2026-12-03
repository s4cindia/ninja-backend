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
