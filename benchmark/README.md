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

Any H2/H3 verdict is an **upper bound for an unoptimized first kernel**, not a property of the execution model: the kernel build (git commit) is recorded alongside every result in `benchmark/results.md`, and footprint/speed may improve as the kernel optimizes without invalidating the modifiability result.

**External validity.** This benchmark compares ways of putting logic *inside* a ROM. Volvelle's actual architecture is different: ROMs stay thin UI over files, and the logic (frontmatter parsing, index rebuild, sync) lives in host NoFlo/MicroFlo graphs. Arm C below measures that option on the same fixtures. A clean B-over-A result therefore answers only part of "best way to author Volvelle apps"; if C wins on the whole, FBP-in-ROM may be solving a problem the architecture already avoids.

## 2. Hypotheses under test

- **H1 (expression)** the subject slice is expressible as a component graph in the SPEC's execution model without escaping it (no runtime peeking, no un-declarative side channels).
- **H2 (footprint)** the uxnflo implementation costs at most ~2× the plain implementation in assembled ROM bytes — a secondary figure; the primary measures are marginal bytes per slice and per mutation (§7), with the break-even app size at which B's fixed kernel cost amortizes — and the kernel's fixed cost is bounded enough that the marginal delta stays flat as the app grows (measured against the change experiments, §8).
- **H3 (speed)** the graph implementation's steady-state interactive latency (keypress to finished redraw) is within a small factor (target ≤ 2×) of the plain implementation, under a hard cycle-budget ceiling (§7) — the real deployment target is the T-Deck's ESP32 interpreter, so the ceiling is defined in cycles with an explicit conversion, not in milliseconds.
- **H4 (modifiability)** specified feature changes (§8) require smaller, more local, more composable edits in the graph implementation — measured as diff size in source lines and bytes touched, plus full-regression pass.
- **H5 (fairness)** the implementations under test get the same fixtures, the same acceptance criteria, the same author under §5's controls, and the same harness where the platform allows (arm C's host graph runs on the host, not in the VM, and its harness is the FBP protocol client).

## 3. Subject slice

The subject is the `tasks.rom` contract from `pim.md` §8, cut down to a Level 0-sized slice. The full contract is the north star; the benchmark implements a subset of it, and **all arms implement exactly this subset — nothing more**.

**Slice 1 — headless (uxncli):** read the materialized task files of one fixed scope (`tasks/<scope>/<id>.md`, schema per `pim.md` §5.1), rebuild the derived index `index.tsv` with the §5.2 ordering (made deterministic by an ascending-`id` tiebreak, a benchmark-added rule), and apply scripted toggle and quick-add actions, each followed by an index rebuild.

**Slice 2 — Screen (uxnemu / harness UI sim):** the primary-view part of the §8 contract — scope tabs, filtered open/done list from the index, detail view — with toggle and quick-add as the local write actions, keyboard-complete per `app.md`. The minimal key set is fixed in §6; plumb/deep-link integration (`pim.md` §8.3) is out of scope.

**Out of scope (explicit):** Obsidian sync bridge (`pim.md` §5.3, host-side), scope auto-discovery (`.pim/scopes.conf`), recurrence evaluation, archival hygiene, CalDAV/RRCP, plumbed deep links, sidecar capabilities beyond the standalone ladder tier (`app.md` §7.5), themes beyond the default.

## 4. Fixtures (shared, byte-exact)

A fixed corpus under `benchmark/fixtures/tasks/personal/`:

- 12 task files covering: open/done/cancelled mix, all four priorities, due dates spread across a month, one empty `due`, one with `recurrence`, one multi-line body, one UTF-8 title, one frontmatter in non-canonical field order.
- Golden files: the expected `index.tsv` for the corpus as committed, and the expected task-tree and index after each scripted action sequence.
- Slice 1 passes iff the File-device tree is byte-identical to the expected tree after the scripted sequence.
- **Scale corpus (non-acceptance).** A generated corpus of a few hundred task files, run once per implementation to find the limits: where bounded arenas and the zero page run out. Reported as RAM headroom (bytes free at the limit) and failure mode; not part of acceptance. Twelve files will not expose the bounded arena.

The corpus is authored once, before either implementation, and neither implementation may special-case it.

## 5. The arms

### A — Baseline: plain Uxntal (`benchmark/plain/`)

- One ROM, `tasks.rom`, written as an idiomatic hand-organized Uxntal program: zero-page state, direct File/Screen/Controller access, loops, no component structure, no uxnflo machinery — the program a competent ROM author (or agent) writes without the SPEC.
- May use small shared helpers of its own choosing, but must not import any uxnflo kernel, ABI or table format.

### B — Treatment: uxnflo Level 0 (`benchmark/uxnflo/`)

- A graph (§9.3 tables) plus components implementing the slice through the §3 execution model and §5.4 ABI, running on the Level 0 kernel.
- The constraint set is the SPEC's, not the benchmark's: blocking primitives only (§3.4), value model `uxn` (§3.5), device access through the kernel's boundary services.
- The kernel is the one built for this benchmark (§11); its size and cost are part of B's measured totals — H2 accounts for the fixed cost honestly (ROM delta = graph + components + kernel vs monolith).
- Component granularity follows a rule fixed **before authoring begins**: one component per single-responsibility step in the dataflow, with trivial steps merged. The decomposition is not revisited after the change experiments are revealed or run.

### C — Architectural control: host graph + thin UI ROM (`benchmark/hostgraph/`)

- A plain-Uxntal UI ROM — screens, tabs, selection, key handling, no parsing or index logic — plus a host NoFlo/MicroFlo graph that does frontmatter parsing, index rebuild and the write actions through the File boundary. This is the option Volvelle actually ships: ROM as UI over files, logic on the host.
- C shares the fixtures and the acceptance criteria. Its ROM is measured on the same VM harness; the host graph is exercised through the FBP protocol client and flowtrace. Its ROM size and RAM usage are reported separately, not merged into B's footprint deltas.
- C's role is architectural, not defensive: C vs B tests whether flow-based logic belongs in-ROM at all; C vs A tests whether the logic belongs in-ROM at all. If C wins on the whole, the SPEC's in-ROM execution model narrows to its protocol/hosting layers (see §9).

### Fairness rules

- **Same author, order-alternated, session-isolated.** All arms are written by the same agent in the same period, but never in one shared context: each slice is authored in a separate session with no access to the other implementations' source, and which implementation goes first alternates per slice across A and B. Fixture learning applies to all arms equally; nobody can port another arm's algorithm.
- **A gets a champion.** A receives an optimization/refactor budget equal to B's, measured in tool calls, spent **before** baseline measures are taken. A reviewer other than the author checks A for strawman-ness with the same rigor B's design gets — the baseline is the strongest practical monolith, not a foil.
- **Context accounting.** The exact context each authoring session received (files read, SPEC sections, prompts) is recorded with the results. B reads the ~1000-line SPEC and A does not; that asymmetry counts toward B's effort, not away from it.
- **Same harness.** All measurements via the pi-uxn harness (`uxn_test`, `uxn_ui_sim`), same cycle budget, same input script for slice 2; arm C's host graph via the FBP protocol client.
- **Shared assets.** The 8×8 font/glyph data and the blit routine are byte-identical between A and B (or excluded from all footprint deltas) so shared asset bytes cannot dominate the comparison.
- **Draw-command format is pre-paid.** The `dev/screen` draw-command IP format (SPEC §6, open) is frozen into the kernel before benchmarking begins; its design cost counts as kernel effort, and B pays no benchmark-time design cost for it that A does not.
- **Repeated authoring.** Authoring is repeated about three times per implementation (fresh sessions, same fixtures, no shared code) so one lucky or unlucky run cannot decide a verdict; results report the **median and spread**. The model version is recorded with every run.
- **No one-sided tuning.** Accept criteria pass, then measure, then stop; if performance work happens on B, equivalent rigor is offered to A.
- **Regression check.** After any optimization or change-experiment edit, the full acceptance suite re-runs on the touched arm.

## 6. Acceptance criteria (shared)

Slice 1 (TAP assertions in ROM + harness):

1. Index rebuild from the committed corpus yields the golden `index.tsv` byte-exact.
2. Scripted toggle sequence produces the expected `index.tsv` byte-exact and the expected materialized files field-wise (all fields byte-exact except `updated`, which is written from the runtime clock and must be well-formed ISO-8601; the harness runs with `TZ=UTC`, so the UTC property is a harness guarantee, not a ROM promise — the Datetime device reports local time with no offset); `updated_by` must be `uxnflo-bench`).
3. Scripted quick-add produces a well-formed new `<id>.md` (§5.1 fields present, `updated_by: uxnflo-bench`) and correct index ordering.
4. Malformed task file (missing `id`, bad `status`) is skipped with a warning count; remaining files index correctly.
5. Zero stack leaks on every run; scheduler reaches quiescence (no stuck `BLOCKED_*`) after each action sequence.

Slice 2 (harness UI sim):

6. Layout derives from `Screen/width`/`height` read-back; list, tabs and detail view match reference character grids.
7. A scripted key sequence exercises every key action of the slice-2 key set with correct resulting states (selection moves, filters, toggle persists through storage, quit).

**Completion markers.** Every scripted phase (each slice-1 action sequence, the slice-2 key script) must end with an explicit completion marker emitted by the ROM under test (a TAP assertion; for B additionally quiescence per criterion 5). A run that hits the harness cycle cap without emitting the marker **fails** — a capped cutoff must never read as a pass.

## 7. Quantitative measures (all arms where applicable, both slices)

Collected via the harness where possible; recorded in `benchmark/results.md` alongside raw harness output:

| Measure | How |
| --- | --- |
| Source size | `.tal` lines (non-blank, non-comment); in B also graph-table record count |
| Assembled ROM bytes | assembler output size |
| Symbol spans | B: kernel vs components vs tables broken out; A: whole-ROM sections |
| Zero-page usage | high-water mark of zero-page writes |
| RAM headroom | high-water zero-page + workspace/arena usage; bytes free at the bounded limit (the scarce resource — every frozen ROM carries its own kernel copy inside the 64 KB address space) |
| Cycles: index rebuild | reset-vector entry to quiescence (slice 1) |
| Cycles: toggle path | one scripted toggle (storage write + index rebuild) |
| Cycles: keypress-to-final-flicker | key event entry to the frame whose screen state stops changing |
| Idle cost | per-frame cycles when nothing changed (§3.8 dirty-flag behavior) |
| Device operations | count of File/Screen/Controller/Datetime operations per phase — cycle counts under-weight real hardware, where device I/O dominates |
| Marginal ROM bytes | byte delta per slice and per mutation; break-even app size at which B's fixed kernel cost amortizes |
| Locality (H4) | symbols touched per mutation — routines for A, components for B — plus graph-table record changes for B (new edges, IIPs, port bindings): wiring edits count as touches |
| Authoring effort | tool-call/session count and wall time per slice; **kernel effort recorded separately** from component/graph effort; both component effort and **total effort** are reported (the component-only headline is defensible only if the kernel amortizes, which H2's break-even measures). Repeated ~3× per implementation: **median and spread** reported, model version recorded |

H2 verdict from marginal ROM bytes (the ≤2× ratio as a secondary figure) + RAM headroom + symbol spans; H3 from the cycle rows against the fixed cycle-budget ceiling. Verdicts are reported **per slice**: slice 1 (stream-like logic) and slice 2 (UI) are expected to diverge.

All metrics are computed from raw harness logs by a checked-in script (`benchmark/collect.*`), never by hand.

**Cycle budget ceiling (H3).** The harness measures cycles; the deployment target is the T-Deck's ESP32 interpreter. The hard ceiling is a cycle budget per frame derived from a measured conversion (cycles per 60 Hz frame of the target interpreter), documented in `benchmark/results.md` **before** any measurement is taken. The 10 ms/frame figure is the source of the budget, not its unit.

## 8. Change experiments (H4 — the modifiability core)

After both implementations pass their full suites and baseline measures, three specified changes are applied — each to the **frozen baseline of each arm, on its own branch**, one mutation per branch, so changes never compound — re-running acceptance and measures after each:

- **M? — ordering change.** A key switches list ordering between the §5.2 order and an alternative ordering with a deterministic tiebreak.
- **M? — schema extension.** Extend the §5.1 status field's accepted values, filter the new value out of the default list, add a third filter tier.
- **M? — output hook.** Selecting a task and pressing a key writes a one-line message to a new file under `sys/` (syntactic placeholder for the `pim.md` §8.3 editor handoff).

**Sealing.** The precise specifications live in `benchmark/sealed/mutations.md`, which enters the repository only when unsealed — after both A and B baselines pass — or the edits are applied by an agent other than the author. Until then the authoring sessions see only the class descriptions above. Modification in the wild is done by non-authors; the benchmark must not let the author pre-design for the mutations.

For each mutation, record: source lines added/removed/touched, ROM byte delta, which symbols the change touched (routines for A, components for B) and how many, plus graph-table record changes for B, and whether any acceptance test unrelated to the change broke.

**Verdict thresholds (pre-registered).** H4 survives only if, per mutation: B touches at most half as many symbols as A, and B's regression failures (if any) are confined to components the change names. If B touches a comparable or larger number of symbols, or both implementations cross-cut equally, H4 is **refuted** and reported as such.

## 9. Decision rule (pre-registered)

Committed here before any B code exists. Verdicts are reported **per slice** — slice 1 (stream-like logic) and slice 2 (UI) — because the likely result is mixed. H1 is a gate in all outcomes: if the slice is not expressible without escaping the model, B fails for that slice and the remaining rows do not apply.

| Outcome | Condition |
| --- | --- |
| **Adopt FBP-in-ROM** for a slice | H1 holds; B's median component effort ≤ A's; H4 survives per §8 thresholds; H2 marginal cost and H3 cycles within ceilings |
| **Hybrid** | The arms split across slices (e.g. B wins slice 1, A wins slice 2), or arm C dominates a slice: adopt flow-in-ROM where it wins, plain Uxntal or host-graph logic where it wins |
| **Drop FBP-in-ROM** | A meets or beats B on median effort and H4 across slices, **or** arm C beats B on the whole: the SPEC's in-ROM execution model is unnecessary; keep the protocol/hosting layers |

A per-slice verdict of "A wins" or "C wins" is a valid result and is reported as such; the expected outcome is the hybrid row.

## 10. Non-goals

- No claim that plain Uxntal is bad, or that graphs beat all alternatives; the comparison is against the strongest practical alternative for this size of program (a hand-organized monolith), not against spaghetti.
- No statistical-significance theater: this is `n=1` app evidence meant to calibrate the design, not to publish.
- No UI polish beyond the `app.md` floor; no scope beyond §3.

## 11. Relationship to the Level 0 kernel build

The benchmark doubles as the kernel's acceptance test. Build order:

1. Graph-table format: SPEC §9.3's fixed-stride draft is adopted; its remaining **open** items (IIP payload placement, tombstones, widths) are resolved as far as the kernel skeleton needs, not beyond.
2. Kernel skeleton: graph tables → PCB/port/connection construction → scheduler with coroutine components, plus File/Controller/Screen boundary services as specified.
3. Slice 1 drives the kernel's File + scheduler behavior headlessly — the first runnable proof of the whole model.
4. Slice 2 drives the Screen/Controller services.

- The measures feed SPEC §4.2 (which explicitly awaits real numbers to replace the estimated memory layout) and are expected to force §5.4 ABI decisions — that is the point of a benchmark.
- The `dev/screen` draw-command IP format (SPEC §6, open) is resolved as far as slice 2 needs and frozen **before** benchmarking begins; any residual design during the benchmark counts as B's authoring cost.
- After the benchmark, the frozen draw-command format and the measured memory numbers are folded back into SPEC §6 and §4.2.

## 12. What this benchmark cannot test

The hypothesis that arguably carries the most weight — that the headless protocol and the flowtrace loop make bugs cheaper to find — is untestable here: Level 0 has no control plane. Once Levels 1 and 2 exist, a second experiment can seed known faults (IP leak, bracket mismatch, stack imbalance, a deadlocked edge) into A and B and measure iterations-to-fix; the tooling contrast is strict traps plus tap assertions for A against the protocol plus trace for B. In the meantime, this benchmark logs which of the four bug classes from the verification probes (SPEC §11) appear in A versus B during authoring and mutation runs — that is the real signal for LLM authoring.
