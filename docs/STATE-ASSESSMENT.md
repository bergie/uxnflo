# Uxnflo state assessment — post CI-repair session

Facts assembled 2026-12-09 after the CI-gate session. Every claim below
is backed by a suite, a trace, or a specific commit.

## What works, verified on both VMs

**The kernel (k0/k1 level) is production-grade for its tested surface.**
SPEC 3.4/3.9 try/park semantics: suspend-by-exit, resume-by-entry,
round-robin scheduling, arena-based IP slots, conn rings with wake
registration — all verified byte-exactly (k1-test 5/5, 1.09M cycles, 0
leaks, golden match on harness AND stock uxncli). The kernel survived
everything this session threw at it, including the deeper look at
stock-vs-harness semantics.

**The layer-0 component library** (Add, Sub, Mul, Div, Compare, Not, And,
Or, Xor): 9 suites, 74 assertions total, all green on harness and stock,
0 leaks. Each committed atomically with tests. The k-poll stock-killer
removal (commit 46a7f3d) means every poll-using component now runs on
unmodified stock VMs — the first time any of them has.

**The kernel ABI's stack discipline** now has an enforcement instrument
(build/poll-stack-check.mjs) and a guard (g-disp-check, no-op on stock
by design). Two real kernel bugs were found and fixed with them this
session: k-poll's block path stranding caller frames on the RST, and
its DEI-based save machinery that could not work on stock.

## What is declared but not yet real

**The .fbp → ROM compiler chain** (README's "From .fbp to a running
ROM" promise) does not work end-to-end. fbpc (the .fbp parser) and
graphc (the JSON→gt-tables compiler) both run and have been exercised
with real token flow since the pacing fix, but the pipeline still
freezes before the writer completes — the scan→build→write handshake
has a remaining protocol bug. The e2e and golden checks are now honest
(per-fixture outputs, value-asserting) after discovering they were
stale-green for many sessions, which means the "compiles the whole
chain" story has never actually been demonstrated green in CI.

**The slice-1 application** (the k1 pipeline: fswalk→file-svc→
md-parse→tsv-row→sort→index-write) runs the k1 acceptance green on
both VMs — the kernel's showcase. But its step-machine variants (k2:
the counter driving it, k3: with toggle/quickadd) expose the counter's
step machine, which had two regressions: the dispatch cell read the
wrong marker (fixed this session — the pipeline now runs 989k cycles
of real flow on stock where it froze instantly before), and a
remaining mutual-park between the index writer and file2-svc that
quiesces the graph early. k2 on stock: 3/5 assertions (vm state ✓,
no malformed ✓; all-done ✗, arena-free ✗, golden ✗).

**The layer-0 library is partial.** MicroFlo's full primitive set maps
to ~55 components; uxnflo has 9 (the arithmetic and boolean families).
The remaining MicroFlo math (InRange, StrEqual, Clamp, Count) and the
whole flow group (Gate, Switch, Demux, Merge, Split, Latch, Once,
DropRepeat, ToBang, Const) are unwritten. The flow group matters most:
it exercises park/wake harder than arithmetic and is what real .fbp
programs need.

**CI is one red gate away from green.** check ✓, lint ✓ (after
splitting the four over-wall k1 modules), vendor ✓ (the manifest now
records the committed pi-uxn 0.7.0 state; the upstream drift flag is
printed but non-failing — the re-vendor decision is the maintainer's),
test ✗ on the pre-existing rot: k2/k3/slice1 runtime and the fbpc
tool scripts.

## The honest gaps between goal and state

1. **The authoring story is aspirational.** The README's promise is
   "Uxn programs easier to write and debug using FBP". Today writing a
   .fbp gets you a parser that stalls; the programs that run are the
   hand-written gt tables. The compiler chain is the single largest
   gap between the stated goal and the reality.

2. **Every kernel subsystem was debugged by instrumenting, not by
   design.** The park/resume choreography works (k1 green) but its
   invariants are enforced by convention — the dispatch checker found
   violations in the fixtures' own drivers. A layer-0 program that
   violates the empty-stack-at-dispatch contract passes on the harness
   and wedges on stock. The guard helps but cannot catch it on stock
   (DEI is frozen there by design).

3. **The tooling (fbpc/graphc) was built against the same park
   machinery it now stresses** — its component code was written before
   the flow-control design settled, and the handoff (the token streams'
   cap-4 rings vs one-IP-per-activation pacing) has one bug left. The
   fix is known (the scan's flow-cell dispatch leaks its id byte into
   the writer's stack — visible in the traces) but each trace here
   costs ~2000 instructions of context.

4. **The vendored harness has a known semantics divergence from stock**
   (System/wst DEI: live on the harness, frozen on stock) that has now
   been worked around (the k-poll rewrite) rather than fixed. The
   divergence flag for the pi-uxn maintainer is still open — the
   vendor manifest update documents it.

## What I would do next, in order

1. Fix the fbpc scan's flow-cell dispatch leak (the writer's stack
   residue) — the last known tool bug. The compiler chain then runs
   end-to-end and the README's promise becomes testable.
2. Fix the counter's mutual-park (the write↔file2 dance) — then k2/k3
   go green and CI is fully green.
3. Continue the component library with the flow group (Gate, Latch,
   Const first — they're the ones .fbp programs can't live without).
4. Then the benchmark (WD #1): the tooling now exists to run it
   honestly, but only after 1-3.

One meta-note: the sessions that moved fastest were the ones where
each fix was verified on BOTH VMs before moving on (the component
batch). The sessions that burned budget were the ones where a green
harness maskeda stock-only divergence. The stock check belongs in
every suite's acceptance, not a follow-up.
