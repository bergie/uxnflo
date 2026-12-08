# Verification Report — Flow-Based Programming with Uxn (partial, superseded)

**Superseded by `VERIFICATION-REPORT-FULL.md`, which covers all ten checklist items — see its 2026-12-08 corrections for the stock-79K revisions of items 1 and 6.**

Report against: SPEC version **90K** (draft, 2026-12-03), §11 verification checklist. Report date: 2026-12-03. Probe artifacts: `verify/*.tal`, all re-runnable with the pi-uxn harness's `uxn_test` tool. All probes listed here PASS at their stated assertion counts.

## Scope and method

Each checklist item is verified by one or more purpose-built Uxntal probe ROMs run headlessly. Measuring ROMs are paired (probe vs baseline) where the quantity is a cycle count; each probe ends with `tap-done`, and the harness traps on stack underflow/overflow, so every assertion below implies clean stack discipline.

Environment caveat: results describe the harness's uxn implementation, which follows the reference `uxnasm`/uxnemu semantics per its own conformance tests. Browser/WASM VMs and embedded ports are **not** covered and remain open for the items that say so.

## Item 1 — Stack pointer semantics (`System/wst` / `rst`) — VERIFIED

Probe: `verify/stack-semantics-test.tal` — 27 assertions.

- `DEI` on `0x04`/`0x05` returns the live stack depth in bytes; a short counts as two. At reset-vector entry both depths read 0: a vector begins with empty stacks and no implicit return address. Other vectors were not probed.
- `DEO` writes rewind the pointer. Bytes below the new depth stay live; a written depth above the current one re-exposes previously popped bytes (dead content is retained). This could serve as a restore fast-path but is not portable across VMs; the spec's MUST NOT rely on it is correct.
- Save/restore works: pop bytes into a buffer, push them back. For the working stack this can be an ordinary subroutine. For the return stack it cannot: a callee's `STHr` consumes its own call's return address, so the RST save/restore must be inline in the yield path (or ret-address-aware). The spec already says exactly this; it is now empirically grounded.
- Capacity is 255 bytes. A full stack cannot be measured in place: `DEI` and compare constants need headroom, and an assertion routine itself peaks ~6 bytes above held data. The spec's headroom rule is confirmed and quantified.

## Item 2 — Zero page vs device page — VERIFIED

Probe: `verify/device-page-test.tal` — 11 assertions.

- Device registers live in a **separate device space**. `STA`/`STZ` to a zero-page address never changes device state; `DEO`/`DEO2` never changes main RAM. Verified across Console, Screen, Controller, Mouse, File 1, Datetime, the reserved `0x70` page and `System/wst`.
- The "devices memory-mapped over the zero page" wording in some secondary documentation is folklore for the uxn implementation family. §4.1's resolution to "separate spaces" is confirmed for this family; other VMs remain verify.
- Write-only ports (e.g. `Console/write` at `0x18`) echo their last written byte on `DEI`. A runtime must not rely on the echo.

## Item 6 — File device semantics — VERIFIED

Probe: `verify/file-device-test.tal` (+ `file-helpers.tal`) — 34 assertions.

- Chunked reads continue from the last position; `success = 0` signals both end of data and failure; reading a missing file signals `success = 0` without faulting.
- `append` concatenates; with append clear the first write replaces the file's entire content (the atomic-replace hook works).
- `delete` reports `success = 1` and removes the file.
- `stat` returns the four detail characters (`0006` for a 6-byte file).
- Directory listing: `----\tadir/\n0006\thello.txt\n` — four detail chars, a tab, the name, directories with a trailing `/`. This harness sorts entries; the spec correctly treats order as unspecified.
- The `name` write implicitly closes and flushes the previously open file; its content is intact when re-opened. The two File devices are independently usable (probed on both pages).
- Host divergence (documented, not asserted): this harness's File device creates missing parent directories on write; stock uxncli is expected to fail such writes (not probed against stock itself). §6's "no mkdir" rule stands as a ROM-side assumption.
- Quirk confirmed: writing to an open directory handle returns `success = 1` without writing.

## Item 7 — Context-switch cost — MEASURED

Probes: `verify/cswitch-probe-{a,b,c,d}.tal` with matched baselines (`cswitch-baseline-{a,b,c,d}.tal`). Each pair is identical except for the save/restore body; the per-switch cost is the cycle difference over the measured iterations.

| Save/restore form | Per-switch cost | Per byte |
| --- | --- | --- |
| WST, unrolled (INC2 chains), depth 8 | 88.0 cycles | 11.0 |
| WST, unrolled, depth 32 | 1120.0 cycles | 35.0 (quadratic in depth) |
| **WST, loop-based, depth 32** | **21.0 cycles** | **0.66** |
| RST, inline (per-byte `STHr`/`STA`), depth 8 | 48.0 cycles | 6.0 |

Verdict: the coroutine model of §3.9 is cheap. The loop-based save/restore — what the kernel would actually ship — is linear in depth at roughly 0.7 cycles per stack byte, about 21 cycles per switch at depth 32. A hundred switches per frame is negligible. The stackless fallback (§3.9 open question) is unnecessary for the uxn family, and the coroutine component ABI of §5.4 stands. The RST inline form should use the same pointer-loop shape as the WST path rather than per-byte address literals.

## Item 9 — COBS framing at the 431-byte floor — VERIFIED

Probe: `verify/cobs-test.tal` (+ `cobs-lib.tal`) — 20 assertions.

An encoder, decoder and resync scanner were implemented in Uxntal and checked against: zeros at head, middle and tail; 431-byte payloads in all three worst-case shapes; exactly-254-non-zero (the trailing empty code block); resync after loss (junk bytes up to a `0x00`, then a clean frame decodes correctly); truncated `0xff` blocks (decodes what is available and stops cleanly).

Measured frame sizes for a 431-byte payload (frame = COBS bytes, excluding the delimiter):

| Payload shape | Frame bytes | On the wire (incl. delimiter) |
| --- | --- | --- |
| all zero | 432 | 433 |
| 254 non-zero head + zero + 177 tail | 434 | 435 |
| 177 head + zero + 254 non-zero tail | 434 | 435 |
| exactly 254 non-zero | 256 | 257 |

Conclusions:

- §7.2's numbers are exactly right: the maximum frame is 434 COBS bytes plus one `0x00` delimiter (435 on the wire), and the 436-byte frame-buffer requirement holds with one byte of slack.
- The delimiter convention is confirmed: an encoded frame contains no interior `0x00`, so any `0x00` in the byte stream is a frame delimiter — which is precisely the property the resync-after-loss rule needs.
- Footprint (measured by symbol spans): encoder 140 bytes, decoder 213, resync 56 — about 410 bytes of code plus zero-page state for the entire framing layer. The protocol layer is comfortably within the 64 KB budget.

## Uxntal pitfalls encountered (evidence for §9.4)

Four bug classes consumed most of the debugging effort, and all were caught by stack/mode traps rather than silent corruption:

1. Short vs byte literals: `#0041` is a short literal; four-digit literals leak one zero byte per store when a byte was intended.
2. Zero-page blocks colliding with the reserved device page: variable blocks must end before `0xd0`.
3. Buffer pads placed inside grown code regions: code longer than a pad's offset silently overlaps data placed there.
4. Return-stack juggling around call frames: popping the RST inside a called routine consumes that routine's own return address.

These are direct evidence for §9.4's claim that runtime discipline and structured tooling catch whole classes of Uxntal failure modes.

## Item 3/4 — Console binary-cleanliness and `type` ordering — VERIFIED

Probes: `verify/console-probe-rom.tal` driven by `verify/console-drive.mjs` (4 checks).

- A ROM records every Console vector event as a (type, byte) pair and echoes every received byte to `Console/write`. Driven with `0x00`, `0x0a`, `0x7f`, `0x80`, `0xff` and a two-byte UTF-8 sequence on `type` 1, then the CLI argument sequence on types 2/3/4.
- **Binary-clean inbound**: the recorded (type, byte) sequence matches the driven bytes exactly, including `0x00` and `0xff`.
- **Binary-clean outbound**: the echoed byte stream is byte-identical to the input (read from the raw stdout buffer, not the UTF-8-drained view).
- **Type ordering**: the boot-time `Console/type` marker (set before the first evaluation when arguments will follow) is readable by the ROM, and the argument bytes arrive with types 2/3/4 as documented. The ROM halts itself through `System/state` on the type-4 marker.
- Ordering caveat: this harness delivers argument bytes AFTER the reset vector (mirroring the uxn2 CLI convention); stock Varvara delivers them BEFORE it. A runtime must not assume either ordering across hosts.

## Item 5 — Drifblim capabilities — VERIFIED

Probes: `verify/` sources assembled with the vendored drifblim ROM via the harness's `assemble(engine: 'drifblim')`.

- **Runtime label arithmetic works**: `;label ;label SUB2` computes a length at runtime, but nothing can emit a computed length as ROM bytes at assembly time. §5.3's open question is confirmed: the container header needs (a) a post-assembly packing step, (b) sentinel-delimited sections, or (c) lengths carried by the framed delivery.
- **Two-pass within the entry file**: forward references inside one file resolve correctly.
- **Include-order constraint**: a reference to a label defined in a file included LATER fails ("Reference invalid"). The built-in assembler (and uxnasm) resolve everything on pass 2. Graph exports (§9.2/§9.3) assembled with Drifblim must order includes before the code that references them — or this becomes a conformance note for Drifblim-assembled graphs.
- Error reporting otherwise matches expectations: undefined references and zero-page writes report with file/line.
- Harness artifact (not a Drifblim limit): the vendored-drifblim run reads the source inside one Console-vector evaluation, and the harness caps each vector at 1M cycles — sources over ~3.9 KB of source-with-includes fail silently ("assembly produced no ROM", exit 0, empty stderr). On native uxncli this does not apply. The harness's `sendInput` does not thread `maxCycles` into per-vector evaluations.

## Item 8 — MessagePack decoder footprint and interning cost — MEASURED

Probes: `verify/msgpack-test.tal` (the vendored reticulum-uxn library plus its own upstream test suite, 12 assertions), `verify/keymatch-test.tal` (the 16-entry interning matcher, 4 assertions), `verify/frame-decode-test.tal` (the composed §7.3 frame walk, 11 assertions).

- The vendored `reticulum-uxn/src/msgpack.tal` is adopted as the profile's MessagePack layer (reader, skip, writer). Its upstream TAP suite passes under the harness unchanged apart from include-path adjustments.
- Footprint by symbol spans: **decode side 975 bytes** (`mp/read` 771, `mp/skip` 93, helpers 111), **write side 411 bytes**, plus 8 bytes of state. A profile-trimmed reader (no float/ext/32-bit) is 813 bytes on the decode side. Either fits the budget comfortably.
- The interning matcher (16-entry known-key table, structural skip of unknown keys) costs **124 bytes** of code plus a 97-byte table.
- The composed frame walk (top-level map → match keys → extract strings and ints → structurally skip unknown keys including a nested map with a nested array) works end to end.

## Item 10 — Timing and headless behavior — VERIFIED

Probe: `verify/headless-timing-test.tal` — 6 assertions.

- **No Screen, Console or Controller vector fires during a headless run** (vector handlers registered, counters stay zero through the reset vector) — so the idle dirty-flag pattern of §3.8 is safe in uxncli-like environments.
- Datetime is readable and plausible (year within 2020–2100).
- Screen width/height are readable without fault; values are host-dependent and the runtime must derive layout from the read-back values.

## Probe inventory (all PASS)

| Probe | Assertions | Cycles |
| --- | --- | --- |
| `stack-semantics-test.tal` | 27 | 4,282 |
| `device-page-test.tal` | 11 | 377 |
| `file-device-test.tal` (+ helpers) | 34 | 4,196 |
| `cobs-test.tal` (+ `cobs-lib.tal`) | 20 | 218,585 |
| `msgpack-test.tal` (+ vendored `ret-msgpack.tal`, `ret-zp.tal`) | 12 | 2,930 |
| `keymatch-test.tal` | 4 | 1,302 |
| `frame-decode-test.tal` | 11 | 2,300 |
| `headless-timing-test.tal` | 6 | 235 |
| `cswitch-probe-{a,b,c,d}.tal` + baselines | 1 each | see item 7 |
| `console-probe-rom.tal` + `console-drive.mjs` | 4 | driver |
