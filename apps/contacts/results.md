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
- Tool calls: ~180 (trace-probes, strict-run gates, golden diff; sessions P2 through the 2026-12-20 green run)
- Artifacts: `apps/contacts/{contacts-main.tal, contacts-checks.tal, rec-fields.tal, rec-parse.tal, rec-row.tal, rec-sort.tal, rec-sortcmp.tal, rec-write.tal, rec-ixwrite-reply.tal, contacts.fbp, contacts-fbp.fbp, fixtures-reset.sh, fx/}`; `scripts/contacts-e2e.mjs` wired into `make test` (`806f76f`).

## 2. Measures (filled as artifacts land)

| Measure | Value |
| --- | --- |
| Source lines (non-blank, non-comment) | rec-fields 247, rec-parse 239, rec-sortcmp 311, rec-row 161, rec-write 177, rec-sort 111, rec-ixwrite-reply 55 (POC-only, non-limited) |
| Assembled ROM bytes | linked contacts ROM 14165 |
| Cycles: index rebuild | 840348 (the .fbp-linked headless graph, 7 processes, strict harness) |
| Stack leaks | 0 (the TAP's leak check green; arena all free) |
| Device ops per phase | file1: 1 dir read + 1 read/file (+ the re-read for >384 B files); file2: 3 writes (255+255+76) |
| Golden | `apps/contacts/fx/golden/index.tsv` (618 B) matched byte-exact |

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

Twelve defects fixed 2026-12-20 (details in docs/FINDINGS.md Session 39):

- **stack discipline (5)**: leaked branch-over-prepared args (`&rp-chunk2` rest-chunk `[addr*, len^]` — the origin of the whole cascade); `POP` after `LTH` (the compare already consumes both); redundant `POP` of an already-consumed resume id (`resume-fwd`); a missing `POP` before a park call (`chunks-park` consumed the flag as the conn); the re-read got left on the stack after the zero-check (`EQU2` consumes only the DUP copy).
- **addressing (4)**: byte `idx^` passed where a short was the contract (`recsort-row`); the row len stored where the data start belonged (`recsort-bounds`); the byte multiply wrapping mod 256 (`rec-emit-field`'s `(site-1)*0x40`); the acceptance harness's 1-byte counter looping a 618-byte compare (`t-cmp`).
- **park/resume protocol (2)**: `pk-recv-park-id`'s single `POP2r` returns to the nested caller's post-call continuation — the caller then misread the park code as `done^=1` and advanced a state machine the stream hadn't finished; the sort verdict inversion (the `LTH` branch tested `cb < ca` = A>B but returned A<B).
- **data flow (1)**: the follow-up read overwrote the read window before the rest chunk had streamed (mark's RnsIdentity line destroyed; Eve's row lost).

Recurring meta-lesson: leaked junk bytes mask other defects (a redundant POP consumed leaked junk happily); every leak fix in this class exposed the next latent bug one layer down. The golden-matching run required fixing all twelve together.

## 4. Gaps for the benchmark authoring sessions

(filled at POC completion)
