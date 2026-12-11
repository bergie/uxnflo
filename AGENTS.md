This repository contains the Flow-Based Programming implementation for the Uxn VM and the Varvara computer system
- Specifications and documentation (in Markdown)
- Runtime library
- Component libraries
- Flow editing tools (eventually)

Repository layout follows the volvelle utility-bundle conventions (`../volvelle/docs/utility.md` §6.5):
- `src/` — the kernel and component libraries (shared Uxntal modules, ≤200 non-blank lines each)
- `lib/fbp/` — shared Uxntal libraries (str, ip, filedev)
- `apps/` — app-shaped code (utilities, benchmark arms); each app keeps its own sources and fixture reset script (e.g. `apps/slice1/`)
- `test/` — TAP suites, verification probes (and their shared libs) and fixture fixtures (`test/fx/`, `test/fixtures-reset*.sh`)
- `docs/` — verification findings and reports (`docs/FINDINGS.md` is the running log)
- `benchmark/` — measurement infrastructure: fixtures, golden files, collect/trace tooling, results
- `apps/fbpc/goldens/` — the committed reference goldens for the fbpc golden check
- `vendor/` + `scripts/` + `Makefile` — vendored dependencies (Drifblim fork, pi-uxn harness) with the sha256 audit

Build and test: `make check` (assemble every ROM with the vendored Drifblim fork — POSIX only), `make test` (TAP suites through the vendored pi-uxn harness, uxn2 CLI protocol — needs Node), `make lint`, `make vendor`. `~include` paths are project-root-relative everywhere; both assemblers resolve them identically (file-relative first, then CWD).

Important platform fact: stock uxncli/uxn2 (Varvara 79K) snapshot the stack pointers at BRK and freeze `System/wst`/`rst` reads at the vector-entry value, so the ports never expose a live depth (see docs/FINDINGS.md session 7 and SPEC.md §3.9). The k1 suspend-by-exit kernel runs on stock — verified 2026-12-08 with a uxncli built from upstream source: k0-test, lib-test, kpoll-probe, cobs, msgpack, device-page, headless-timing and slice1 all pass; `stack-semantics-test` and `k0-block-test` fail there by design (they probe the retired live-depth semantics). The vendored pi-uxn harness (≤ 0.6.0) still returns live depth on those ports — divergence flagged for correction upstream. The benchmark's T-Deck VM flavor needs verification before the cycle-ceiling measurement.

## 🚫 Stock Uxn is 0K — frozen, never modified

The Uxn/Varvara specs and the VM core are frozen (Kelvin versioning: Uxn is 0K). **Never modify the Uxn/Varvara specs, the VM core, or stock tooling** — not in this repo, not in vendored copies, not as patches shipped alongside. When uxnflo needs a behavior the stock VM does not have (e.g. live stack-pointer access for the kernel's blocking save/restore), the correct move is to **adapt uxnflo to upstream, never the reverse**: change the uxnflo kernel/components/spec (Kelvin revision) so they run on the stock VM as-is. ROMs must run in a stock Varvara environment; any observed gap between uxnflo and stock is a uxnflo bug by definition. (Session 15's `toolchain/uxnvm.c` — a custom VM implementing non-stock System/wst semantics — was exactly this mistake.)

## 🚫 Never touch any upstream dependency unilaterally

Re-vendoring, updating, adapting, or contributing upstream are **user decisions** (maintainer conversations, PR process; volvelle `utility.md` §6.6 pins re-vendoring as deliberate the same way). This is scoped to **every vendored dependency — uxnflo's list and anything added later**: the Drifblim fork, the pi-uxn harness, the built toolchain ROMs, everything under `vendor/` and `toolchain/`. Escalation path: **flag observed upstream drift or bugs to the user, never act on them** — no local patches, no divergent forks, no silent divergence between a vendored copy and its upstream.

We should generally avoid 3rd party dependencies. Any dependencies used here must be vendored into the repository. Network installations should only be needed for updating/adding dependencies.

## 🚫 Reference goldens are generated — never edited by hand

`apps/fbpc/goldens/*.json` are ground-truth snapshots of the reference `@noflo/fbp` parser's output (translated to fbpc's document shape). **Never modify them by hand** — hand-edits silently divorce the CI gate from the reference semantics. The only way to change them is the refresh tool: `make goldens-regen` (or `node scripts/fbpc-check-goldens.mjs --regen`, which needs the sibling noflo checkout), then review the diff and commit. The same applies to any future golden files: fixtures are hand-written, goldens are tool-generated.

As per Volvelle `file_formats.md`, tooling here should be (in order of preference):
1. Built in uxnflo itself
2. Built in uxntal
3. Built using standard Posix/GNU tools
4. Only if we must, built in Node.js

Given that uxnflo exists to make uxn software development more efficient, any debugging or other development tooling we build here should be shared as well.

In this repository coding agents _are_ allowed to make commits. Each commit must be atomic, keep the build green, and the commit message must be a short clear single-liner.

See ../noflo/packages/fbp-protocol for the actual FBP Protocol 2.x
