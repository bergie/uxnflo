# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- CI via the reusable `bergie/uxn-ci` workflow running `make check test lint vendor`.
- POSIX Makefile: the vendored include-resume Drifblim fork bootstrapped to a verified fixpoint, whole-reROM assembly gate (`check`), TAP suites through the vendored pi-uxn harness (`test`), module line-count lint, and the vendoring audit.
- Vendored dependencies: the include-resume Drifblim fork source and seed ROM (from the edit repository), the probe fixture set, and the pi-uxn harness (commit 823ceb2, including the oversized-token and CWD-relative include fixes), all pinned in `vendor/vendor.json`.

### Changed

- Repository layout after the volvelle utility-bundle conventions: verification probes live under `test/` (merged from `verify/`), verification reports and findings under `docs/`, app-shaped code (the slice-1 shakeout app) under `apps/slice1/`, and all `~include` paths are project-root-relative so both the vendored Drifblim fork and the JS assembler resolve them identically.

### Fixed

- `src/k1/md-parse.tal`: the per-file found-mask was cleared with a single-byte store, leaving stale bits from the previous task — a file with no `id:` following a fully-populated one was emitted with an empty id into the index. Both bytes are now cleared.
