# Verification findings — SPEC §11 checklist

Empirical probes run with the pi-uxn harness (built-in VM, strict traps). Each probe is a self-contained `.tal` under `verify/`, runnable with `uxn_test`. Findings are dated 2026-12-03 against the harness's uxn implementation (same semantics as the reference `uxnasm`/uxnemu family per the harness's own conformance tests).

## Checklist item 1 — Stack pointer semantics (`System/wst`/`rst`) — probe `verify/stack-semantics-test.tal` (27 assertions, PASS)

Confirms §3.9's assumption. Observed semantics:

- `DEI` on `0x04`/`0x05` returns the live stack depth in bytes; a short counts as two. At reset-vector entry both depths read 0 — the vector is entered with empty stacks, no implicit return address.
- `DEO` writes rewind the pointer. Bytes below the new depth stay live; popping after a rewind returns them in the original order.
- A written depth **above** the current one re-exposes previously-popped bytes (the stack array retains dead content). This gives the kernel a potential fast-path restore, but it is non-portable across VMs and must not be relied on.
- The §3.9 mechanism works: pop depth bytes into a buffer, later push them back. For the **working** stack this can be an ordinary subroutine. For the **return** stack it cannot: a callee's `STHr` would consume its own `JSI` return address. RST save/restore must be inline in the yield path, or written ret-address-aware (save/restore everything *below* the top two bytes).
- Capacity is 255 bytes (8-bit pointer). A full stack cannot be measured in place: `DEI` and any compare constant need headroom. A `tap`-style assertion routine itself peaks ~6 bytes above held data.

**Design consequence for the kernel:** every yield point and every routine that touches a stack needs ~4–6 bytes of headroom; the spec's "saved stack depth is bounded per process" should also state the *headroom* rule (e.g. components must never hold a full stack when calling into the kernel).

## Checklist item 2 — Zero page vs device page — probe `verify/device-page-test.tal` (11 assertions, PASS)

Resolves §4.1's **verify** item:

- Device registers live in a **separate device space**. `STA`/`STZ` to a zero-page address does not change device state; `DEO`/`DEO2` does not change main RAM. (Verified across Console, Screen, Controller, Mouse, File 1, Datetime, the reserved `0x70` page and `System/wst`.)
- The "devices memory-mapped over the zero page" wording found in some documentation is wrong for the uxn implementation family.
- Write-only ports (e.g. `Console/write` at `0x18`) **echo** their last written byte on `DEI` — device memory is readable.

**Design consequence:** components cannot use device ports as scratch storage; the kernel's zero-page use is safe from device interference, and §4.1's caution can be resolved to "separate spaces" for conforming targets, with the memory-mapped reading of the docs noted as folklore.

## Checklist item 6 — File device semantics — probe `verify/file-device-test.tal` (29 assertions, PASS)

Confirms §6's File service model:

- Chunked reads continue from the last position; `success=0` signals EOF as well as failure. Reading a missing file signals `success=0` without faulting.
- `append` mode concatenates; with append clear the first write replaces the file's entire content (atomic-replace hook confirmed).
- `delete` reports `success=1`, and the file is gone afterwards.
- `stat` returns the four detail characters (`0006` for a 6-byte file).
- Directory listing: `----\tadir/\n0006\thello.txt\n` — four detail chars, a **tab**, name, `0a`; directories get a trailing `/`. This harness sorts entries; the spec correctly says order is unspecified.
- The name write implicitly closes (flushes) the previously open file. The two File devices are independently usable: writing and reading through File 2 leaves File 1's open file and position untouched (34 assertions total).
- **Harness divergence:** this harness's File device creates missing parent directories on write (`fs.mkdirSync(recursive)`); stock uxncli is assumed to fail such writes (not probed against stock itself). §6's "no mkdir" rule stands as a ROM-side assumption; hosts differ.
- Writing to an open directory handle returns `success=1` without writing — a quirk worth documenting for boundary processes.

**Probe-side lesson that applies to §5.4:** device registers are reachable only through `DEO`/`DEO2`; `STA`/`STA2` take 16-bit addresses and write main RAM (`STZ`/`STZ2` take byte addresses). The component ABI's port helpers must be spelled that way, or components will silently target the wrong space.

## Checklist item 7 — Context-switch cost — probes `verify/cswitch-probe-{a,b,c,d}.tal` + baselines (PASS)

Method: each phase is a pair of ROMs identical except for the save/restore body; the harness reports total cycles; the difference divided by 2000 iterations is the per-switch cost. The byte counters wrap at 256 (the 16-bit counter fix is applied in the -d pair), so the a/b/c pairs ran 256 iterations per phase — statistics are still solid.

| Save/restore form | Per-switch cost | Per byte |
| --- | --- | --- |
| WST, unrolled (INC2 chains), depth 8 | 88.0 cycles | 11.0 |
| WST, unrolled, depth 32 | 1120.0 cycles | 35.0 (quadratic in D) |
| **WST, loop-based, depth 32** | **21.0 cycles** | **0.66** |
| RST, inline (per-byte `STHr`/`STA`), depth 8 | 48.0 cycles | 6.0 |

**Verdict: the §3.9 coroutine model is cheap.** The loop-based save/restore (the kernel's real implementation) costs about 21 cycles per switch at depth 32 — linear in depth, roughly 0.7 cycles per stack byte. Even a hundred switches per frame is noise. The RST inline form costs ~6 cycles per byte in its naive per-byte form and can use the same pointer-loop trick for a similar figure. The unrolled variants are irrelevant to the kernel but document that the cost is only ever linear-to-quadratic in depth, never prohibitive.

**Verdict: the coroutine ABI of §5.4 stands.** The stackless fallback (§3.9 **open**) is unnecessary for the uxn family.

## Checklist item 9 — COBS at the 431-byte floor — probe `verify/cobs-test.tal` (20 assertions, PASS)

The encoder/decoder/resync implementation is in `verify/cobs-lib.tal` and round-trips all tested shapes: zeros at head, middle, tail; 431-byte payloads (all-zero, 254-head, 254-tail); exactly-254-non-zero (the trailing empty block); resync-after-loss (junk up to a 0x00, then a clean frame); truncated 0xff blocks (decodes what is available, stops cleanly).

Measured frame sizes for a 431-byte payload (frame = COBS bytes without the delimiter):

| Payload shape | Frame bytes | Total incl. delimiter |
| --- | --- | --- |
| all zero | 432 | 433 |
| 254 non-zero head + zero + 177 tail | 434 | 435 |
| 177 head + zero + 254 non-zero tail | 434 | 435 |
| exactly 254 non-zero | 256 | 257 |

**Verdict: §7.2 is confirmed and can be stated more precisely.** The maximum frame is 434 COBS bytes plus one 0x00 delimiter (435 on the wire) — matching the spec's "at most 434 bytes plus the delimiter". The 436-byte frame-buffer requirement holds with 1 byte of slack. The delimiter convention is confirmed: an encoded frame contains no interior 0x00, so any 0x00 in the stream is a frame delimiter — exactly what the resync rule needs.

**Footprint:** encoder 140 bytes, decoder 213, resync 56 — about 410 bytes of code for the whole framing layer, plus zero-page state. The protocol layer is well within the 64 KB budget.

**Library discipline found while probing** (matters for §9.4's agent-authoring hypothesis): three classes of Uxntal bugs cost the most time — short vs byte literals (`#0041` is a short; `#41` a byte; four-digit literals leak a zero per store), zero-page blocks colliding with the reserved device page at 0xd0, and buffer pads placed inside grown code regions. All were caught by stack and trap checks rather than silent corruption, which supports the §9.4 argument.

## Items 3/4, 5, 8, 10 — see VERIFICATION-REPORT.md

The remaining checklist items are now also probed; the authoritative summary lives in `verify/VERIFICATION-REPORT.md` (Console binary-cleanliness and type ordering; Drifblim capabilities including the include-order constraint and the harness's 1M-cycle silent-failure artifact; the MessagePack footprint from the vendored reticulum-uxn library plus the interning matcher and the composed frame walk; headless timing behavior).

## Full probe inventory (all PASS)

| Probe | Assertions | Cycles |
| --- | --- | --- |
| `stack-semantics-test.tal` | 27 | 4,282 |
| `device-page-test.tal` | 11 | 377 |
| `file-device-test.tal` (+`file-helpers.tal`) | 34 | 4,196 |
| `cobs-test.tal` (+`cobs-lib.tal`) | 20 | 218,585 |
| `cswitch-probe-{a,b,c,d}.tal` + baselines | 1 each | see cost table |
| `msgpack-test.tal` (+ vendored `ret-msgpack.tal`, `ret-zp.tal`) | 12 | 2,930 |
| `keymatch-test.tal` | 4 | 1,302 |
| `frame-decode-test.tal` | 11 | 2,300 |
| `headless-timing-test.tal` | 6 | 235 |
## Framebuffer vs main RAM (2026-12-03)

Probe `framebuffer-probe.tal` (4 assertions): after requesting 320×240 and plotting pixels, main RAM at 0x0000/0x0100/0x0200/0x0300 is unchanged — the Screen framebuffer does not alias the 64K address space on this implementation. Kernel RAM layout (SPEC §4.2) is therefore unconstrained by screen size. Other VMs remain **verify**. Note: the probe's assertions all assert "unchanged", so a harness whose screen *did* write into RAM would fail them; that is the intended polarity.
## K0 kernel skeleton findings (2026-12-03)

K0 (`src/kernel.tal` + `src/k-{build,iips,sched,abi,abi2,ram}.tal`) is implemented and passes its acceptance tests: `test/k0-test.tal` (ring cap 4, no blocking) and `test/k0-block-test.tal` (ring cap 1, full send-block/retry and recv-block/wake cycles) — 8/8 TAP assertions each, zero stack leaks. Structure: config block at 0xff00 carries gt-table pointers, class table, main and kernel-RAM pointers; components call the kernel only through the zero-page jump table; scheduler restores saved WST/RST images with pointer loops per SPEC §3.9. ~9.4k cycles for the 3-IP pipeline at cap 4, ~12.4k at cap 1 (blocking in play).

Harness/Uxntal gotchas hit while building (all verified empirically):

- **Store operand order**: `STA/STA2/STZ/STZ2/DEO/DEO2` pop the ADDRESS from the top; the value must be pushed FIRST (`val ... addr store`). Reversing this corrupts memory silently — the single largest source of K0 bugs.
- **`INC2` adds 1 to a short** (it is INC in short mode), not 2. Byte offsets of 1 use `INC2` on a short pointer.
- **`LDA` on a short field reads only its high byte.** Counters stored with `STA2` must be read with `LDA2` and compared with short ops (`#0003 LTH2`); a byte `#01` operand on `SUB2`/`EQU2` misaligns the stack silently.
- **The vendored js assembler's `.` rune always emits a 1-byte zero-page literal** — `.ramLabel` silently truncates a RAM address to its low byte. RAM labels must use `;label` (LIT2 + short). Real uxnasm auto-detects; the js engine does not, and lint does not flag it.
- **`;label` emits `LIT2 addr` (3 bytes)** — raw 2-byte data tables (config block, class table, gt tables) must use `=label`.
- **`JSR2` after `;label` pops the pushed address (stack-based jump); the bare `label JSR2` form is the relative JSI call.** A dropped `JSR2` leaves the address on the stack and stores garbage instead of calling.
- **Sublabel absolute references use the slash form** (`;parent/sub`); definitions with `&sub` register under `parent/sub`.
- **The harness treats JMP2r with an empty RST as a "benign wrap"** — it jumps to the garbage at rst[0xfe..ff] and, if that byte is BRK (0x0000), reports ok. This masks real return-stack corruption as a passing run. K0 initially hit it via a missing saved-depth pair (below); a future harness rung should make the wrap target observable.
- **The rom file omits the zero page** (file offset = memory − 0x100); `writebyte` only extends file length on nonzero bytes, so `xxd -s 0xff00` on the file reads memory 0x10000 — empty. Not a bug, but every hexdump-based debug session must account for it.
- **`|00xx`-page zero-page declarations must end before 0xd0** and cannot rewind after the high-water mark — device pages (System, AgentTest) must be declared before the kernel's zero-page block.

Kernel bugs found by the K0 tests, worth remembering for SPEC §5/§6 conformance text: blocking primitives must (a) register the waiting pid on the connection (`blocked-recv-pid`/`blocked-send-pid`) and (b) record saved stack depths in the PCB before yielding — restore reads them; omitting either deadlocks the network or corrupts the resume. The scheduler must bound its scan by the node count: zeroed PCB RAM looks like INIT status, so unbounded scans seed ghost processes with entry address 0. IIPs targeting ports with no edge get a synthesized deliver-once connection (cap 1, closed at build) — the IIP is delivered on the first recv and the port then reads end-of-stream.

## K1 pipeline status (2026-12-03, WIP)

The slice-1 components are written and committed (`src/k1/file-svc.tal`, `fswalk.tal`, `md-parse.tal`, `tsv-row.tal`, `sort.tal` + `sortcmp.tal`, `index-write.tal`; libs `lib/fbp/{str,ip,filedev}.tal`), with the acceptance ROM `test/k1-test.tal` (7-node graph, IIP-driven, byte-exact golden comparison). K0 stays green through the PCB state-block enlargement ($20 -> $400, stride 0x230 -> 0x610 — re-factor the pid*stride literals into one helper before K2). The pipeline is not yet green: it runs ~7.8k cycles (walker takes the IIP, copies the path, sends the listing request) and then unwinds through a corrupted return stack — a process's restored RST contains another process's frames, so the scheduler's quiescence exit hits the harness's benign-wrap path and reads as a false pass. Debug findings so far, all worth freezing as authoring rules:

- **`k-ipdata` returns `len` as a byte.** Every component must widen immediately (`#00 SWP`) before any short-mode stack op; several silent corruptions came from `SWP2`/`ROT2` over a `[addr* len^]` pair. The ip helpers (`ip-open`/`ip-data`) now take byte lengths by contract.
- **The stash-before-ipdata rule**: `DUP STH .k-jt-ipdata ... <use> STHr .k-jt-drop` — an IP stashed *after* ipdata grabs the wrong cell (shorts bury the byte handle) and leaks the slot.
- **Byte handles and shorts cannot be reordered on one stack** — `SWP` destroys an adjacent short; `OVR2`/`ROT2` mis-align around bytes. This killed the pure-stack `mem-copy`; it now lives in the kernel (`k-memcpy`, zero-page scratch — safe because components never nest kernel calls).
- **Kernel RAM must sit above all component code** — k-ram moved to |6000 after the PCB reserves silently overwrote component code at |3000.
- The RST cross-contamination between two blocked processes is the open bug: the save/restore code reads correctly on inspection, so the next session should instrument `.k-cpcb` at every save and compare against the restored image's owner, and make the harness treat an empty-RST `JMP2r` wrap as a fault (it currently masks the failure as ok=true with zero assertions).
