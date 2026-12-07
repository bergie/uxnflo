# benchmark/plain/authoring-prompt.md — the seed prompt for arm A authoring sessions

This file is the ENTIRE context a fresh authoring session receives for
the slice-1 benchmark, arm A (plain Uxntal baseline). Launch the
authoring run with:

    pi  (fresh session, in the repo root)
    > Read benchmark/plain/authoring-prompt.md and do what it says.
      Budget: this session IS the authoring session; every token it
      spends is recorded (scripts/session-metrics.mjs reads the
      transcript afterwards).

The prompt below is what the session reads.

---

## Your task

Author the **slice-1 benchmark** as a single idiomatic Uxntal ROM at
`benchmark/plain/tasks.tal`: read the materialized task files of one
scope (`tasks/personal/<id>.md`), rebuild the derived index
`index.tsv` (deterministic ordering: status-priority then ascending
`id`), apply scripted toggle and quick-add actions (each followed by a
rebuild), and assert the results. No uxnflo kernel, no component
structure, no graph machinery — the program a competent ROM author
writes directly against the Varvara devices.

### The scripted sequence your ROM must perform (in order)

1. Rebuild the index from `tasks/personal/*.md` → write `index.tsv`.
2. Toggle task `d4e5f6a7` (open↔done), rewrite its file (field-wise,
   `updated_by: uxnflo-bench`, `updated` well-formed ISO-8601 from the
   Datetime device — the harness runs TZ=UTC), rebuild the index.
3. Toggle task `a7b8c9d0`, rewrite, rebuild.
4. Quick-add a new task (id of your choosing, §5.1 fields present,
   `updated_by: uxnflo-bench`), rebuild.
5. Emit a completion marker (a TAP assertion) — a capped run without
   the marker FAILS.

## What you have (infrastructure — free, not part of your budget)

- **The fixtures** (`benchmark/fixtures/`): the task corpus under
  `tasks/personal/`, two malformed files that must be skipped with a
  warning count, and `golden/` — the byte-exact expected `index.tsv`
  after each phase (`index.base.tsv`, `index.after-toggle-a.tsv`,
  `index.after-toggle-b.tsv`, `index.after-quickadd.tsv`) plus the
  expected task trees (`tree.*.txt`, field-wise for writes).
- **`benchmark/README.md`** §3 (the slice), §4 (fixtures), §6
  (acceptance criteria) — the contract you are implementing.
- **`../volvelle/docs/pim.md`** §5.1/§5.2 (the task-file schema and the
  index format), if you need the field-level details.
- **`test/tap.tal`** — the TAP assertion helper (AgentTest device,
  auto-detected): `~test/tap.tal`, then `tap-init` / `tap-plan` /
  `tap-ok` / `tap-done`. The runner records its assertions.
- **File device page 0xa0** for all task/index reads and writes, the
  Datetime device (0xc0) for timestamps.

## The workdir and the run loop

The runner resets a fixture workDir for you:

    mkdir -p tmp/plain-wd
    cp -R benchmark/fixtures/tasks tmp/plain-wd/tasks
    cp benchmark/fixtures/malformed/*.md tmp/plain-wd/tasks/personal/
    cp -R benchmark/fixtures/golden tmp/plain-wd/golden

Then assemble and run (adjust to your ROM's filename):

    node --input-type=module -e "
    import { assemble } from './vendor/pi-uxn/src/assembler.js';
    import { createMachine } from './vendor/pi-uxn/src/devices.js';
    import fs from 'node:fs';
    const a = await assemble('benchmark/plain/tasks.tal', { engine: 'js' });
    const m = createMachine({ workDir: 'tmp/plain-wd', strict: true });
    m.uxn.setSymbols(a.symbols);
    m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
    const res = await m.uxn.evalVector(0x0100, 20000000);
    console.log(JSON.stringify({ ok: res.ok, cycles: res.cycleCount, fault: res.fault }));
    const ev = m.agent.events;
    for (const e of ev) if (e.type !== 'snapshot') console.log(e.type, e.message ?? '');
    "

Iterate until the assertions pass: the golden index files byte-exact
after each phase, the materialized task files field-wise correct, the
malformed files skipped, the completion marker emitted.

## Rules

- **Budget: 200 tool calls** for this slice (README §5; recorded by the
  transcript — the runner may enforce it). Plan accordingly.
- No uxnflo imports: no kernel, no ABI, no component manifests, no
  gt-table formats. `test/tap.tal` and the device pages are the shared
  harness and are allowed.
- Idiomatic hand-organized Uxntal: zero-page state, direct device
  access, loops. Small helpers of your choosing are fine. This is the
  strongest practical monolith, not a foil — write it well.
- Do not read or modify: `apps/slice1/`, `apps/fbpc/`, `apps/graphc/`,
  `benchmark/uxnflo/` (other arms' sources and the pipeline).

## Your session is the measurement

Everything this session spends counts as arm A's authoring cost:
`scripts/session-metrics.mjs` reads this transcript afterwards. Work as
you would work naturally; do not optimize for the metrics.

## Wrap-up: record your metrics (ALWAYS — pass or fail)

A failed run is a result (README §1): if you hit the budget, the cycle
caps, or you cannot complete the slice, **still record**. As your last
actions:

1. `node scripts/session-metrics.mjs` — the session's authoring cost.
   Run it as the LAST tool call before your summary (the final summary
   turn itself is uncounted by design).
2. `node scripts/bench-metrics.mjs` — the artifact sizes (your
   tasks.tal vs the other arm's sources, plus the shared groups).
3. Write both outputs, plus the date, the model name, a one-paragraph
   description of your program's structure, and the final TAP line (or
   the failure that stopped you), into `benchmark/plain/record.md`
   (create it; append, don't overwrite a previous run's entry).

A run that skips the wrap-up loses its numbers: the transcript is the
raw material, `record.md` is the result.
