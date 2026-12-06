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
- `vendor/` + `scripts/` + `Makefile` — vendored dependencies (Drifblim fork, pi-uxn harness) with the sha256 audit

Build and test: `make check` (assemble every ROM with the vendored Drifblim fork — POSIX only), `make test` (TAP suites through the vendored pi-uxn harness, the 80K reference VM — needs Node), `make lint`, `make vendor`. `~include` paths are project-root-relative everywhere; both assemblers resolve them identically (file-relative first, then CWD).

Important platform fact: the uxn-ci `uxncli` (Varvara 79K rework) snapshots the stack pointers at BRK, so it cannot run the kernel (see docs/FINDINGS.md session 7). The pi-uxn VM (80K semantics) is the reference; the benchmark's T-Deck VM flavor needs verification before the cycle-ceiling measurement.

We should generally avoid 3rd party dependencies. Any dependencies used here must be vendored into the repository. Network installations should only be needed for updating/adding dependencies.

As per Volvelle `file_formats.md`, tooling here should be (in order of preference):
1. Built in uxnflo itself
2. Built in uxntal
3. Built using standard Posix/GNU tools
4. Only if we must, built in Node.js

Given that uxnflo exists to make uxn software development more efficient, any debugging or other development tooling we build here should be shared as well.

In this repository coding agents _are_ allowed to make commits. Each commit must be atomic, keep the build green, and the commit message must be a short clear single-liner.

See ../noflo/packages/fbp-protocol for the actual FBP Protocol 2.x
