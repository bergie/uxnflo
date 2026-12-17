# contacts POC — effort and results bookkeeping

SPDX-License-Identifier: CC0-1.0

The pre-benchmark readiness POC (`contacts.rom`), booked with the
benchmark's own discipline (`benchmark/results.md` §1.4 context
accounting, §7 measures, §12 bug log) as a dry run of the measurement
practice. The POC validates that uxnflo can build a real pim app before
the benchmark's fresh A/B authoring sessions start; its artifacts live
here, outside `benchmark/`.

## 1. Context accounting (per authoring session)

Format per benchmark results.md §1.4: phase, date, model, files read
(groups), tool calls used in the phase. Wall time is recorded as session
spans, not wall-clock claims.

### Session P1 — 2026-12-16 — fixtures and scoping (model: GLM-5.3-Flash)

- Phase: POC scoping + fixture corpus.
- Files read: `../volvelle/docs/pim.md` §3 (contacts spec), `benchmark/fixtures/golden/index.base.tsv` (TSV conventions), `src/k1/md-parse.tal` (the parser pattern), `src/k1/tsv-row.tal` / `src/k1/sort.tal` / `src/k1/index-write.tal` headers (component shapes), `src/k1/sortcmp.tal` header (comparator shape), `apps/slice1/fixtures-reset.sh`, `scripts/bench-e2e.mjs` (fixture wiring), `manifests/uxnflo.json` (component inventory), board doc #1 (POC plan posted as update #5).
- Tool calls: 14 (scoping and board bookkeeping included).
- Artifacts: `apps/contacts/fx/` — 6 valid contacts (first-Route-wins, empty columns, case-insensitive ordering with UTF-8 fn), 2 malformed (missing Uid / missing Fn), golden `index.tsv` (header + 6 rows per pim.md §3.3), `fixtures-reset.sh`. Commit `1d53564`.

### Session P2 — 2026-12-16 — headless slice components (model: GLM-5.3-Flash)

- Phase: recparse / recrow / recsort / ixwrite / drv authoring + the headless graph + e2e.
- Files read: `src/k1/md-parse.tal` full, `src/k1/tsv-row.tal`, `src/k1/sort.tal`, `src/k1/index-write.tal`, `apps/slice1/driver.tal`, `benchmark/uxnflo/graph.fbp` (graph shape).
- Tool calls: (running count, filled at phase end)
- Artifacts: (filled at phase end)

## 2. Measures (filled as artifacts land)

| Measure | Value |
| --- | --- |
| Source lines (non-blank, non-comment) | — |
| Assembled ROM bytes | — |
| Cycles: index rebuild | — |
| Stack leaks | — |
| Device ops per phase | — |

## 3. Bug log (uxnflo bugs found while building the POC)

Per benchmark README §12: the bug classes appearing during authoring are
the real signal. Classes: stack discipline, addressing (LDZ2/STA2 vs
RAM), cell collisions, park/resume protocol, toolchain.

(none yet)

## 4. Gaps for the benchmark authoring sessions

(filled at POC completion)
