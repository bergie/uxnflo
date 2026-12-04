# uxnflo Benchmark: tasks.rom — plain Uxntal vs flow-based

SPDX-License-Identifier: CC0-1.0

Status: proposal (pre-kernel). Target SPEC: uxnflo SPEC `90K`.

The subject app and its contract live in the Volvelle documentation; this document only defines the benchmark on top of it. Normative references:

- App contract: `../volvelle/docs/pim.md` §8 (`tasks.rom` row) and §5 (task file schema `5.1`, derived index `5.2`).
- UI conventions: `../volvelle/docs/app.md` (`100K`) — 320×240 keyboard-first floor, dynamic layout, standalone-first capability ladder.
- Platform context: `../volvelle/docs/system-apps.md`, `../volvelle/docs/hig.md`.

## 1. Purpose

This benchmark exists to answer one question with data:

> **Does the flow-based execution model (SPEC §3) make Uxn programs meaningfully
> better — cheaper to write, cheaper to modify, comparable in footprint and
> speed — than a hand-organized monolith in the same language, on a real app?**

A verdict either way is a result: if the monolith wins on every measure, the SPEC's value proposition narrows to its protocol/hosting layers; if the graph wins on modifiability at an acceptable size/speed cost, Level 0 proceeds with evidence.

## 2. Hypotheses under test

- **H1 (expression)** the subject slice is expressible as a component graph in the SPEC's execution model without escaping it (no runtime peeking, no un-declarative side channels).
- **H2 (footprint)** the uxnflo implementation costs at most ~2× the plain implementation in assembled ROM bytes, and the kernel's fixed cost is bounded enough that the delta stays flat as the app grows (measured against the change experiments, §8).
- **H3 (speed)** the graph implementation's steady-state interactive latency (keypress to finished redraw) is within a small factor (target ≤ 2×, hard ceiling 10 ms/frame at 60 Hz) of the plain implementation.
- **H4 (modifiability)** specified feature changes (§8) require smaller, more local, more composable edits in the graph implementation — measured as diff size in source lines and bytes touched, plus full-regression pass.
- **H5 (fairness)** both implementations get the same fixtures, the same acceptance criteria, the same author, and the same harness.

## 3. Subject slice

The subject is the `tasks.rom` contract from `pim.md` §8, cut down to a Level 0-sized slice. The full contract is the north star; the benchmark implements a subset of it, and **both implementations implement exactly this subset — nothing more**.

**Slice 1 — headless (uxncli):** read the materialized task files of one fixed scope (`tasks/<scope>/<id>.md`, schema per `pim.md` §5.1), rebuild the derived index `index.tsv` with the §5.2 ordering (made deterministic by an ascending-`id` tiebreak, a benchmark-added rule), and apply scripted toggle and quick-add actions, each followed by an index rebuild.

**Slice 2 — Screen (uxnemu / harness UI sim):** the primary-view part of the §8 contract — scope tabs, filtered open/done list from the index, detail view — with toggle and quick-add as the local write actions, keyboard-complete per `app.md`. The minimal key set is fixed in §6; plumb/deep-link integration (`pim.md` §8.3) is out of scope.

**Out of scope (explicit):** Obsidian sync bridge (`pim.md` §5.3, host-side), scope auto-discovery (`.pim/scopes.conf`), recurrence evaluation, archival hygiene, CalDAV/RRCP, plumbed deep links, sidecar capabilities beyond the standalone ladder tier (`app.md` §7.5), themes beyond the default.

## 4. Fixtures (shared, byte-exact)

A fixed corpus under `benchmark/fixtures/tasks/personal/`:

- 12 task files covering: open/done/cancelled mix, all four priorities, due dates spread across a month, one empty `due`, one with `recurrence`, one multi-line body, one UTF-8 title, one frontmatter in non-canonical field order.
- Golden files: the expected `index.tsv` for the corpus as committed, and the expected task-tree and index after each scripted action sequence.
- Slice 1 passes iff the File-device tree is byte-identical to the expected tree after the scripted sequence.

The corpus is authored once, before either implementation, and neither implementation may special-case it.

## 5. The two implementations

### A — Baseline: plain Uxntal (`benchmark/plain/`)

- One ROM, `tasks.rom`, written as an idiomatic hand-organized Uxntal program: zero-page state, direct File/Screen/Controller access, loops, no component structure, no uxnflo machinery — the program a competent ROM author (or agent) writes without the SPEC.
- May use small shared helpers of its own choosing, but must not import any uxnflo kernel, ABI or table format.

### B — Treatment: uxnflo Level 0 (`benchmark/uxnflo/`)

- A graph (§9.3 tables) plus components implementing the slice through the §3 execution model and §5.4 ABI, running on the Level 0 kernel.
- The constraint set is the SPEC's, not the benchmark's: blocking primitives only (§3.4), value model `uxn` (§3.5), device access through the kernel's boundary services.
- The kernel is the one built for this benchmark (§10); its size and cost are part of B's measured totals — H2 accounts for the fixed cost honestly (ROM delta = graph + components + kernel vs monolith).

### Fairness rules

- **Same author, interleaved.** Both written by the same agent in the same period, at slice boundaries (A-slice-1, B-slice-1, A-slice-2, B-slice-2), so fixture learning applies to both equally.
- **Same harness.** All measurements via the pi-uxn harness (`uxn_test`, `uxn_ui_sim`), same cycle budget, same input script for slice 2.
- **No one-sided tuning.** Accept criteria pass, then measure, then stop; if performance work happens on B, equivalent rigor is offered to A.
- **Regression check.** After any optimization or change-experiment edit, the full acceptance suite re-runs on both.

## 6. Acceptance criteria (shared)

Slice 1 (TAP assertions in ROM + harness):

1. Index rebuild from the committed corpus yields the golden `index.tsv` byte-exact.
2. Scripted toggle sequence produces the expected `index.tsv` byte-exact and the expected materialized files field-wise (all fields byte-exact except `updated`, which is written from the runtime clock and must be well-formed ISO-8601 UTC; `updated_by` must be `uxnflo-bench`).
3. Scripted quick-add produces a well-formed new `<id>.md` (§5.1 fields present, `updated_by: uxnflo-bench`) and correct index ordering.
4. Malformed task file (missing `id`, bad `status`) is skipped with a warning count; remaining files index correctly.
5. Zero stack leaks on every run; scheduler reaches quiescence (no stuck `BLOCKED_*`) after each action sequence.

Slice 2 (harness UI sim):

6. Layout derives from `Screen/width`/`height` read-back; list, tabs and detail view match reference character grids.
7. A scripted key sequence exercises every key action of the slice-2 key set with correct resulting states (selection moves, filters, toggle persists through storage, quit).

## 7. Quantitative measures (both implementations, both slices)

Collected via the harness where possible; recorded in `benchmark/results.md` alongside raw harness output:

| Measure | How |
| --- | --- |
| Source size | `.tal` lines (non-blank, non-comment); in B also graph-table record count |
| Assembled ROM bytes | assembler output size |
| Symbol spans | B: kernel vs components vs tables broken out; A: whole-ROM sections |
| Zero-page usage | high-water mark of zero-page writes |
| Cycles: index rebuild | reset-vector entry to quiescence (slice 1) |
| Cycles: toggle path | one scripted toggle (storage write + index rebuild) |
| Cycles: keypress-to-final-flicker | key event entry to the frame whose screen state stops changing |
| Idle cost | per-frame cycles when nothing changed (§3.8 dirty-flag behavior) |
| Authoring effort | tool-call/session count and wall time per slice, recorded as weaker process evidence |

H2 verdict from ROM bytes + symbol spans; H3 from the cycle rows.

## 8. Change experiments (H4 — the modifiability core)

After both implementations pass their full suites and baseline measures, three specified changes are applied to **each** implementation in turn, re-running acceptance and measures after each:

- **M1 — sort toggle.** A key switches list ordering between the §5.2 order and due-ascending-only (ties by `id`).
- **M2 — `archived` status.** Extend the §5.1 status field's accepted values, filter it out of the default list, add a third filter tier.
- **M3 — plumb-out hook.** Selecting a task and pressing a key writes a one-line `to: edit` message to `sys/plumb/<id>.txt` (syntactic placeholder for the `pim.md` §8.3 editor handoff).

For each mutation, record: source lines added/removed/touched, ROM byte delta, whether the change touched one component/file or many, and whether any acceptance test unrelated to the change broke. H4 survives only if the graph implementation's edits stay local and small while the monolith's cross-cut — or is **refuted** and reported if they are equally local/small.

## 9. Non-goals

- No claim that plain Uxntal is bad, or that graphs beat all alternatives; the comparison is against the strongest practical alternative for this size of program (a hand-organized monolith), not against spaghetti.
- No statistical-significance theater: this is `n=1` app evidence meant to calibrate the design, not to publish.
- No UI polish beyond the `app.md` floor; no scope beyond §3.

## 10. Relationship to the Level 0 kernel build

The benchmark doubles as the kernel's acceptance test. Build order:

1. Graph-table format: SPEC §9.3's fixed-stride draft is adopted; its remaining **open** items (IIP payload placement, tombstones, widths) are resolved as far as the kernel skeleton needs, not beyond.
2. Kernel skeleton: graph tables → PCB/port/connection construction → scheduler with coroutine components, plus File/Controller/Screen boundary services as specified.
3. Slice 1 drives the kernel's File + scheduler behavior headlessly — the first runnable proof of the whole model.
4. Slice 2 drives the Screen/Controller services.

The measures feed SPEC §4.2 (which explicitly awaits real numbers to replace the estimated memory layout) and are expected to force §5.4 ABI decisions — that is the point of a benchmark.
