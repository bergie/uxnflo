# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `apps/manstrip.tal`: the per-graph toolchain-artifact generator (work doc #8). A standalone console tool (drifblim arg convention) that reads a graph JSON and a comma-joined manifest list and emits a stripped manifest (the first manifest's header plus verbatim copies of the used components' entries, in manifest order — graphc consumes it with zero changes) and an include-list fragment (the base triple plus the used components' `requires` closure from `manifests/uxnflo-deps.json`, dedup'd in first-seen order; a library-manifest component missing from the deps is a hard error, auxiliary-manifest components are hand-linked by the caller). Verified on harness and stock uxncli, including the two-manifest fixtures.
- `scripts/fbpc-e2e.mjs`: the manstrip phase between fbpc and graphc — graphc's `@scan-m1`/`@scan-m2` are retargeted to the per-graph stripped manifest via the existing `variant()` text-patch, and the linked graph's `~include` list comes from the fragment (only the test fixtures' hand-written classes stay sliced from their source files). Retires the per-fixture copy-pasted base triple; the fixture `impls` maps remain only for the non-manifest classes.
- `manifests/uxnflo.json` / `manifests/uxnflo-deps.json`: msg/GetStr registered (the WD8 payoff — the registration was blocked by the graphc manifest-load cap before the per-graph stripping).
- `lib/fbp/shift.tal` / `tee.tal` / `delay.tal`: the WD3 proposal's remaining arithmetic and data-movement primitives, each with a TAP suite. Shift: signed amount latch (left/right, nibble-masked SFT2). Tee: fresh IP per port — one slot sent twice races with the first consumer's drop. Delay: a one-deep register (each arrival emits the previous packet; breaks one-level feedback cycles; the last packet stays held at stream end).

- `apps/fbpc/`: the `.fbp` DSL parser as a four-process uxnflo flow (drive → scan → build → write), translating `.fbp` sources into uxnflo graph JSON (FBP-Protocol `nodes`/`edges`/`inits` shape, consumable by graphc and other FBP implementations). Grammar follows the reference `@noflo/fbp` semantics (work doc #14 parity, including the pinned reference quirks) with a documented strict uxnflo profile for what the graph format cannot represent. Work in progress: assembles green, end-to-end routing bug and the TAP suite still open (docs/FINDINGS.md session 9).
- CI via the reusable `bergie/uxn-ci` workflow running `make check test lint vendor`.
- POSIX Makefile: the vendored include-resume Drifblim fork bootstrapped to a verified fixpoint, whole-reROM assembly gate (`check`), TAP suites through the vendored pi-uxn harness (`test`), module line-count lint, and the vendoring audit.
- Vendored dependencies: the include-resume Drifblim fork source and seed ROM (from the edit repository), the probe fixture set, and the pi-uxn harness (commit 823ceb2, including the oversized-token and CWD-relative include fixes), all pinned in `vendor/vendor.json`.

### Changed

- SPEC.md re-based on stock Varvara 79K, verified against the cloned upstream `uxn2`/`uxncli` sources and a stock uxncli build (2026-12-08): the platform dependency moves 80K → 79K; §3.9 rewritten from coroutine stack save/restore to the implemented suspend-by-exit park/resume activation model (stock freezes `System/wst`/`rst` at the vector-entry value and discards rewind writes at `BRK`, so live-depth reads are not available on stock); §5.4 documents the try-only ABI, park codes and the sb+0x3f0 park slot as implemented; §6 file-device facts corrected (79K uxncli creates parent directories on write, directory listings carry a trailing `/`, EOF closes the handle); §7.1 argument ordering corrected (args after the reset vector in both current stock and the harness, gated on an installed Console vector); §4.1 reframes the 0xd0 zero-page rule as source hygiene, not a VM constraint; §11 checklist and status table re-verified, naming the vendored-harness `System/wst`/`rst` DEI divergence as a flagged upstream correction. Makefile/AGENTS.md/run-tests.mjs headers de-staled to match.
- Repository layout after the volvelle utility-bundle conventions: verification probes live under `test/` (merged from `verify/`), verification reports and findings under `docs/`, app-shaped code (the slice-1 shakeout app) under `apps/slice1/`, and all `~include` paths are project-root-relative so both the vendored Drifblim fork and the JS assembler resolve them identically.

### Fixed

- `src/k1/md-parse.tal`: the per-file found-mask was cleared with a single-byte store, leaving stale bits from the previous task — a file with no `id:` following a fully-populated one was emitted with an empty id into the index. Both bytes are now cleared.
