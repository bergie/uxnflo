# benchmark/uxnflo/authoring-prompt.md — the seed prompt for arm B authoring sessions

This file is the ENTIRE context a fresh authoring session receives for
the slice-1 benchmark (README §5 fairness: session-isolated, context
accounting recorded). Launch the authoring run with:

    pi  (fresh session, in the repo root)
    > Read benchmark/uxnflo/authoring-prompt.md and do what it says.
      Budget: this session IS the authoring session; every token it
      spends is recorded (scripts/session-metrics.mjs reads the
      transcript afterwards).

The prompt below is what the session reads.

---

## Your task

Author the **slice-1 benchmark graph** (arm B) as a `.fbp` source file
at `benchmark/uxnflo/graph.fbp`, then compile, link and run it until the
acceptance suite passes.

The slice: read the materialized task files of one scope
(`tasks/personal/<id>.md`), rebuild the derived index `index.tsv`
(deterministic ordering: status-priority then ascending `id`), and apply
scripted toggle and quick-add actions, each followed by a rebuild.
Malformed task files are skipped with a warning count.

## What you have (infrastructure — free, not part of your budget)

- **fbpc** — compiles `.fbp` to uxnflo graph JSON:
  write your graph at `benchmark/uxnflo/graph.fbp`, then
  `node scripts/bench-e2e.mjs` does everything: fbpc compile, graphc
  compile, link, run, and the 11-assertion acceptance suite against
  the fixtures. Iterate on the `.fbp` until it reports 11 passed, 0 leaks.
- **The component library** (`manifests/uxnflo.json`): each component's
  name, source file and its port signatures. Your graph's nodes
  reference these components by name; your edges reference their port
  names. Read the manifest for the available components and ports.
- **The fixtures** (`benchmark/fixtures/`): the task corpus, the
  malformed files, and the golden outputs (already wired into the
  acceptance suite — read them to understand the expected behavior).
- **`benchmark/README.md`** §3 (the slice), §4 (fixtures), §6
  (acceptance criteria) — the contract you are implementing.
- **`../volvelle/docs/pim.md`** §5.1/§5.2 (the task-file schema and
  index format), if you need the field-level details.

## Rules

- **Budget: 200 tool calls** for this slice (README §5; recorded by the
  transcript — the runner may enforce it). Plan accordingly: read the
  contract and manifest once, author, iterate.
- The graph is your deliverable: one component per single-responsibility
  step, trivial steps merged (README §5, arm B granularity rule — fixed
  before authoring).
- Do not read or modify: `apps/slice1/` (another arm's sources),
  `benchmark/plain/`, other arms' fixtures or notes.
- The toolchain is free to use but not yours to modify: if
  `scripts/bench-e2e.mjs` or the compilers fail, report the failure in
  your final summary rather than fixing the toolchain.
- When the acceptance suite passes (11/11), stop and print a one-paragraph
  summary of your graph's structure (components and dataflow).

## Your session is the measurement

Everything this session spends counts as arm B's authoring cost:
`scripts/session-metrics.mjs` reads this transcript afterwards (turns,
tool calls, provider tokens, API time). Work as you would work naturally;
do not optimize for the metrics.

## Wrap-up: record your metrics (ALWAYS — pass or fail)

A failed run is a result (README §1): if you hit the budget, the cycle
caps, or a toolchain failure you cannot report around, **still record**.
As your last actions:

1. `node scripts/session-metrics.mjs` — the session's authoring cost
   (turns, tool calls, provider tokens, API time, cost). Run it as the
   LAST tool call before your summary so the transcript is as complete
   as possible (the final summary turn itself is uncounted by design).
2. `node scripts/bench-metrics.mjs` — the artifact sizes (your
   graph.fbp vs the baseline's tables, plus the shared groups).
3. Write both outputs, plus the date, the model name, your graph's
   one-paragraph structure summary, and the final `bench-e2e` TAP line
   (or the failure that stopped you), into `benchmark/uxnflo/record.md`
   (create it; it is your run's ledger entry — append, don't overwrite
   a previous run's entry).

A run that skips the wrap-up loses its numbers: the transcript is the
raw material, `record.md` is the result.
