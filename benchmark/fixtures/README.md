# tasks.rom benchmark fixtures

SPDX-License-Identifier: CC0-1.0

Shared corpus for both benchmark implementations. Authored once, before either
implementation; neither implementation may special-case it.

## Corpus: `tasks/personal/` (12 task files)

Covers the §5.1 schema (`pim.md`): the three statuses, all four priorities,
dues spread across 2026-02-14 … 2026-03-10, one empty `due`, one
`recurrence`, one multi-line body, one UTF-8 title, one frontmatter in
non-canonical field order.

| id | status | due | priority | covers |
| --- | --- | --- | --- | --- |
| f2a3b4c5 | open | 2026-02-28 | high | non-canonical frontmatter field order |
| c3d4e5f6 | open | 2026-03-01 | highest | — |
| a1b2c3d4 | open | 2026-03-02 | high | the §5.1 example task |
| b2c3d4e5 | open | 2026-03-02 | normal | same-due tiebreak (priority desc) |
| c9d0e1f2 | open | 2026-03-05 | low | UTF-8 title |
| d0e1f2a3 | open | 2026-03-08 | normal | multi-line body |
| e5f6a7b8 | open | 2026-03-10 | high | recurrence, scheduled |
| d4e5f6a7 | open | (empty) | low | no `due` key |
| b8c9d0e1 | cancelled | 2026-02-14 | low | cancelled status |
| f6a7b8c9 | done | 2026-02-20 | normal | — |
| e1f2a3b4 | done | 2026-03-01 | high | — |
| a7b8c9d0 | done | (empty) | highest | — |

Empty `due` is an empty field in `index.tsv`, not `-` or `1970-01-01`.

## Golden files: `golden/`

- `index.base.tsv` — index for the corpus as committed.
- `index.after-toggle-a.tsv` — after action **T1** (toggle `d4e5f6a7`
  open → done).
- `index.after-toggle-b.tsv` — after additionally **T2** (toggle `a7b8c9d0`
  done → open).

Ordering rule: `open` first; then `due` ascending with empty dues last; then
priority descending (`highest > high > normal > low`); then `id` ascending
(benchmark-added tiebreak; `pim.md` §5.2 leaves done-vs-cancelled order
unspecified, the tiebreak makes it deterministic).

## Scripted action sequence (slice 1)

1. **Rebuild** — index the committed corpus; compare byte-exact against
   `index.base.tsv`.
2. **T1** — toggle `d4e5f6a7` (`open` → `done`): compare `index.tsv`
   byte-exact against `index.after-toggle-a.tsv`; compare the materialized
   file field-wise (all fields byte-exact except `updated`, which must be
   well-formed ISO-8601 UTC, and `updated_by`, which must be
   `uxnflo-bench`).
3. **T2** — toggle `a7b8c9d0` (`done` → `open`): same checks against
   `index.after-toggle-b.tsv`.
4. **QA** — quick-add the title `Grease bilge pump bearings` (priority
   `normal`, no due): the new file must exist with an 8-hex-lowercase name,
   well-formed §5.1 frontmatter, and the index must place it in the
   empty-due open group after `a7b8c9d0` (`highest`) — structural checks,
   not a golden diff, because the id is generated.

Reset procedure between implementations/reruns: re-copy
`fixtures/tasks/` (the golden files are never written by the ROMs).

## Malformed-file case

Malformed handling (benchmark acceptance criterion 4) is exercised from a
copy of the corpus with one additional file `bad-no-id.md` (frontmatter
missing `id`) and one `bad-status.md` (a `status:` value outside the §5.1
vocabulary): both are skipped with a warning count; the other 12 index
correctly.
