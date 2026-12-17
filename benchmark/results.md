# Benchmark results — tasks.rom arms A/B/C

SPDX-License-Identifier: CC0-1.0

Raw numbers and pre-registered commitments for the benchmark defined in
`benchmark/README.md`. All metrics are computed from raw harness output by
`benchmark/collect.mjs`, never by hand. The kernel build (git commit) is
recorded alongside every result; footprint/speed figures are upper bounds for
that build, not properties of the execution model.

Status: **pre-authoring**. No arm has been authored. The commitments below are
in force from the first authoring session onward and are not revised after
results start arriving.

## 1. Pre-registered commitments (made before any authoring)

### 1.1 Budgets

Fixed in `benchmark/README.md` §5 and restated here as in force:

- **200 tool calls per slice per arm** for authoring plus the optimization
  pass; A's champion pass spends from the same budget before baseline
  measures are taken.
- **60 tool calls per arm per mutation** for each §8 change experiment.
- Authoring is **repeated ~3× per arm per slice** (fresh sessions, same
  fixtures, no shared code); results report **median and spread**.
- Authoring order **alternates per slice** across A and B; the order actually
  used is recorded with the results.
- Sessions are **isolated**: an authoring session for one arm never reads
  another arm's source. The kernel-authoring context (the sessions that built
  K0–K3) is barred from authoring A.

### 1.2 Planned number of FBP-in-ROM apps (H2 break-even denominator)

**Committed 2026-12-16, before any authoring session.** Value in force: **1** —
the benchmark's own subject (`tasks.rom`). Rationale: prove the model on one
real app first; expanding the scope to the other `pim.md` §8 candidates is a
*new* pre-registration with its own break-even commitment, not a revision of
this one. Consequence, accepted deliberately: the Adopt row's
component-effort-only shortcut is effectively off the table — adoption rides
on B's median **total** effort ≤ A's, with the break-even fit reported as
evidence for any later expansion.

The value in force at the first authoring session is recorded here and never
revised after results arrive.

### 1.3 Cycle-budget ceiling (H3)

The harness measures cycles; the deployment target is the T-Deck's ESP32
interpreter. The hard ceiling is a **cycle budget per 60 Hz frame** derived
from a measured conversion on the target interpreter.

**Method (committed):** run a fixed-calibration ROM (a loop with a
cycle-count known from the uxn core: N thousand iterations of a fixed
instruction mix) on the T-Deck's uxn interpreter, reading wall-clock duration
from the Datetime device at start and end; conversion =
measured instructions-per-second; frame budget = rate / 60. The measurement
and its raw output are recorded in this file before any slice-2 measurement.

**GATED — value pending hardware measurement.** Until then no H3 verdict is
reported for slice 2; slice-1 (headless, no frame budget) cycle rows are
reported raw without a pass/fail ceiling.

### 1.4 Context accounting

Each authoring session records, appended to this file at completion:

- arm, slice, run number (1..3), date, model name and version;
- the exact files read (paths) and SPEC sections consulted;
- the prompt text given;
- tool-call count used against the budget.

### 1.5 Fairness constants

- Fixtures: the committed corpus under `benchmark/fixtures/tasks/` and its
  goldens; no implementation may special-case them.
- Harness: pi-uxn (`uxn_test`, `uxn_ui_sim`), same cycle budget for both
  arms, same input script for slice 2.
- Shared assets (font, blit) byte-identical between A and B or excluded from
  footprint deltas.
- The draw-command IP format is frozen into the kernel before slice-2
  authoring begins; residual draw-format design during the benchmark counts
  as B's authoring cost.

## 2. Kernel build record

| Date | Commit | Suites green |
| --- | --- | --- |
| 2026-12-05 | `cfee569` | k0 8, k0-block 8, lib-test 23, kpoll 6, sort-probe 3, k1 5, k2 5, k3 9 — 67 assertions, 0 stack leaks |

The K3 suite is the kernel's acceptance test for slice 1 (README §11): the
full mutation pipeline (initial rebuild, toggle, quick-add, re-triggers)
against byte-exact goldens on the committed fixture corpus.

## 3. Record format (emitted by `benchmark/collect.mjs`)

Every measurement run writes one JSON record:

```json
{
  "arm": "B", "slice": 1, "run": 1, "kernelCommit": "cfee569",
  "source": { "lines": 0, "files": [], "graphRecords": 0 },
  "rom": { "bytes": 0, "symbolSpans": {} },
  "phases": [ { "name": "", "cycles": 0, "deviceOps": {}, "assertions": 0, "leaks": 0 } ],
  "ok": true
}
```

`benchmark/results/runs/` holds the raw records; the tables below hold the
derived medians and spreads.

## 4. Slice 1 — headless results

_(empty until authoring begins)_

| Measure | A | B | C |
| --- | --- | --- | --- |
| Source lines | — | — | — |
| Assembled ROM bytes | — | — | — |
| Kernel vs components split | n/a | — | n/a |
| Cycles: initial rebuild | — | — | — |
| Cycles: toggle path | — | — | — |
| Cycles: quick-add path | — | — | — |
| Device operations per phase | — | — | — |
| Zero-page high-water | — | — | — |
| Authoring effort (tool calls, median ± spread) | — | — | — |

## 5. Slice 2 — Screen results

_(blocked until §1.3's ceiling is measured and the draw-command format is
frozen into the kernel)_
