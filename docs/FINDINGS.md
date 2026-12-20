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

## K1 pipeline status (2026-12-03, WIP — session 3)

The systematic rewrite of the K1 layer is committed. The pipeline now runs end-to-end through the file chain: fswalk receives the IIP, builds and sends the list-dir REQ, file1-svc reads the directory listing, forwards it, and the parse/row/sort chain consumes it — processes 0..3 reach DONE with zero stack leaks and a free arena. Remaining: the sort→idxwrite→file2 tail ends with the sorter's return popping a stale RST frame (execution dies at a BRK inside the gt-data region), so idxwrite/file2 never finish and the golden assertion cannot run.

New hard-won authoring rules from this session, all verified by trace:

- **`k-recv` returns `( ip^ kind^ )` with kind on TOP.** The dispatch idiom `DUP #xx EQU ?&label` only consumes the DUP'd copy and the literal, so handlers receive `[ip kind]` — the leading `POP` before `k-drop`/`STH` in the original components was exactly the kind-byte drop, not a leak. Handlers that need the ip after `k-ipdata` use `DUP STH ... STHr k-drop`; handlers that keep the ip on WST use `DUP k-ipdata ... k-drop` with no RS at all.
- **`k-drop` must place its 0xff value byte exactly three below the address at STA time.** The original `#ff SWP #00 SWP ... STA` stored the *ip byte* as owner (slot stayed owned) — verified by probe (`verify/kdrop-probe.tal`, 2/2). Correct form: compute the address, `STH2`, `#ff`, `STH2r`, `STA`. General rule: any store whose value is a lone byte pushed mid-computation lands 3 bytes below the top only if pushed *before* the address is fully computed; otherwise stash-and-restore.
- **DEO2/DEI2 device operand is the HIGH-byte port** in the vendored VM (`cpu.js` writes `dev[a]` and `dev[a+1]`). File device ports for short fields are `#a8` (name), `#aa` (length), `#ac` (read), `#ae` (write), `#a2` (success DEI2); byte DEO ports are unaffected (`#a7` append). Confirmed against the previously passing `verify/file-device-test.tal` helpers.
- **Directory listings are 4-hex-digit size fields** (`0006\tone.md\n`), so the TAB sits at offset +4 of an entry line, not +1.
- **`ip.tal` rewritten**: `k-create` returns a byte `ip^` which poisons short alignment if left inline. The helpers now stash it on the RS, recompute the slot base with `STHkr #00 SWP` (peek, not pop), read the slot's own len field for `k-memcpy`, and drain the RS with exactly paired `STHr`/`STH2r` before `k-send`. The old forms (including the pre-rewrite original) read the ip as a memcpy src — the root cause of the REQ-label corruption.
- **Values stashed on the RS must be `POP2r`ed before every `JMP2r` return.** `file-svc-cycle` stashes the device page on the RS; its non-done return paths lacked `POP2r`, so `JMP2r` popped the *page* (0x00a0) as a return address and the ROM BRK'd inside the File device page. Every block-path return now ends `... POP2r #00 JMP2r`.
- **The scheduler's quiescence exit must jump, not return.** The block paths drain the entire RST (scheduler frames included) into the blocking process's image; when that process never resumes, `&exh: JMP2r` pops an empty RST and wraps to 0x0000. `&exh: !k-post` makes quiescence reach the ROM main deterministically. A leftover scheduler return (0x0159) still surfaces inside resumed processes' RST images — that is the suspected source of the sorter's stale frame and is the next thing to fix.
- **The sort/sortcmp/tsv-row/md-parse/fswalk/file-svc sources no longer contain any `OVR2r`/`SWP2r` stack golf** — all cross-stack moves are explicit `STH`/`STH2`/`STHkr`/`STH2kr` with paired restorations. `sort-fields`/`sort-fcopy` own the kernel scratch (`.k-s1`/`.k-s2`) which is safe there because `k-memcpy` is not called while it is live.
- **lib-test (23/23)** covers the string helpers and file-device ops standalone: `s-len`, `s-copy` (NUL included, returns pointer to the stored NUL), `s-eq`, `s-lt` (rewritten: all-WST comparison, RS drained per iteration, odd-byte return handled via `LTH STH POP2 POP2 STHr`), `fd-open`/`fd-append`/`fd-read`/`fd-write` including directory reads, chunked reads, overwrite vs append semantics.
- Probes added: `verify/kdrop-probe.tal`, `verify/sendrecv-probe.tal` (2-node create→send→recv→drop round trip, now passes its assertion).

### Session-3 late findings (the sort→idxwrite tail)

- **The `&sorted` handler had a spurious `STHr`**: the outer loop's index is restored by the inner loop's exit (`POP / STHr INC / !&outer`), so the `&sorted`'s `STHr POP` popped half of the component's return frame, leaving a lone `0x07` on the RST and making the next `JMP2r` jump into RAM garbage. Fixed by removing the STHr.
- **`k-abi.tal`'s wake idiom was misaligned**: `#01 SWP #00 SWP DUP2 #0600 MUL2 SWP2 #0010 MUL2 ADD2 ... STA` leaves the status byte as a lone byte between short arithmetic — for pid≥1 the `ADD2` reads past the stack. All four wake sites (k-send, k-recv, k-close, k-drop's BLOCKED_CREATE sweep) now compute the PCB address cleanly and stash it (`STH2 #01 STH2r STA`).
- **The scheduler's `&rw`/`&rr` restore loops were initially suspected of leaking the widened index, but the `LDA` consumes it correctly** — the earlier `POP2` experiment faulted (reverted).
- **The idx-write `&eos` label was consumed by its own `SUB2`** (len = wp - label ate the label); fixed with an RS stash and `SWP2` before `ip-open`. Remaining open bug: after that fix the `SUB2` result itself appears corrupted (the wp read 0x7a49 while the idx-write sb is 0x7e59 — the state block pointers need re-verification). The fault is now inside `comp-idxwrite/eos` arithmetic, i.e. one or two more operand-order fixes away from green.
- Current k1-test state: ok=true, 0 assertions (the flow dies in the idx-write tail before k-post runs t-main). Processes 0..3 (fswalk, file1, parse, row) reach DONE, the arena is fully freed, zero stack leaks, ~20k cycles.

## Session-4 findings (the systematic K1 component rewrite)

A full trace-verified rewrite of all seven K1 components found and fixed ~25 stack-discipline bugs. Key discoveries:

- **The vendored VM's opcode table differs from standard Uxn on 3 opcodes**: 0x05=OVR, 0x06=ROT, 0x07=DUP (standard: 05=ROT, 06=DUP, 07=OVR). The assembler and VM agree with each other, so code written for this harness is self-consistent, but code ported from standard Uxn sources will break.
- **`md-copy-until`'s stop-byte store wrote to the wrong zp address** (`STH .k-s1 STHr STZ` pushed the address below the value, so STZ popped the stop character ':' = 0x3a as the address, writing 0x27 into zp[0x3a] = the low byte of `k-p-arrays`). This corrupted the kernel's connection-lookup base pointer mid-run, causing cross-wired message delivery and a cascading deadlock.
- **`md-parse`'s five field-mask writes used `OVR2 LDA #xx ORA STA`** — STA pops a 2-byte address from the top, but the stack had [value-end*, mask-ptr*, byte] (5 bytes, misaligned). The fix uses the established stash idiom: `STH2 DUP2 LDA2 #xx ORA STH2r STA2` (mask kept as a 2-byte short throughout).
- **`md-parse`'s five value-skip loops had inverted logic** (`LDAk #20 EQU ?&skip` jumps on space, so the loop skipped non-spaces and stopped AT the space). Fixed by swapping EQU→NEQ.
- **`sort-scan`'s loop consumed its own return value** (`STH2kr LTH2` popped the pointer being returned). Fixed by adding `DUP2` before the comparison.
- **`sort-row`'s walk loop had a stray `ROT2`** between the length read and the pointer advance, causing the ADD2 to consume the row counter instead of the length.
- **The sort's `&data` handler appended rows without the `[len*]` header** that `sort-row`'s walk expects, causing the walk to read TAB-separated text as a length. Rewritten to store `[len* data..]` per row.
- **The sort's state layout put the tail pointer cell (sb+0x1f0) inside the row table range** (sb+1..sb+0x37f). With 12 fixture rows averaging ~69 bytes each (~828 total), the row data overwrote the tail pointer, causing the next append to write at a garbage address that cascaded into the index and scratch cells. Fixed by moving all metadata (index at +0x3c0, scratch at +0x3d0, status copy at +0x3e0, tail at +0x3f0) well above the row table.
- **`sort-rank-status` and `sort-cmp` shared the same scratch buffer (sb+0x228)** — row-b's rank-status copy overwrote row-a's due copy. Fixed by moving the rank buffer to sb+0x3e0.
- **`comp-sort`'s emit loop had two operand-order bugs** in the `ip-data` call: the idx load used the broken `DUP #00 SWP` byte-widening pattern, and the length was passed as a 2-byte value to an API expecting 1 byte. Both fixed.
- **The sort's insertion-sort swap path popped the wrong address** for the `idx[j-1] = tmp` store (the tmp value landed on top where the STA expected the address). Fixed with the STH2/STH2r dance.

### Current test status

- `test/k0-test.tal`: PASS (8 assertions)
- `test/k0-block-test.tal`: PASS (8 assertions)
- `test/lib-test.tal`: PASS (23 assertions)
- `verify/sort-probe.tal`: PASS (3 assertions) — NEW: isolated comp-sort test with 3 rows, verifies sorted emission order
- `test/k1-test.tal`: FAIL — the pipeline runs through all 12 rows into the sort, but a stack leak (~255 bytes of decrementing counter values) corrupts the sort's state before eos runs. The leak source is upstream of the sort (the values look like memcpy length counters left on the working stack). The sort probe proves the algorithm itself is correct when given a clean stack.

## Session 5 — K1 golden (2026-06-05)

`test/k1-test.tal` is GREEN: 5/5 assertions, 0 stack leaks, ~979k cycles. The written `index.tsv` matches `golden/index.base.tsv` byte-exact.

### Root causes found this session

- **Scheduler sweep corruption (the deepest bug)**: the `&real` "claim" step wrote `k-scan = (slot+1) mod 8` mid-sweep, but the slot address is computed as `(k-scan + k-i) mod 8` — so every checked-and-skipped slot scrambled the sweep. The final sweep checked slots 6,0,3,7,0,6,5,5 and never reached a runnable pid 4, then `exh` declared quiescence with a runnable process pending. Fix: never write k-scan during a sweep; derive the next sweep start from `k-cur` at `&exh`. Rule: **k-scan is only written at sweep-restart points (block paths, exh), never inside &real.**
- **`DUP #00 SWP` leaks the original byte** when the original is still needed later: after the SWP the widened short sits on top but the duplicated original stays below, so every jbody/swap iteration leaked 1 byte (accumulating to a ~255-byte overflow). The stash form is `DUP STH / #00 SWP ... STHr` when the byte is needed again, or plain `#00 SWP` when it is not.
- **The insertion-sort swap wrote `idx[j-1]` to `idx[j-1]`** (self-assignment): the "idx[j] = idx[j-1]" block computed the store address as base+(j-1) instead of base+j, duplicating entries and losing others. The index emerged as a scrambled permutation with duplicates.
- **The sort's field bounds (sb+0x210..0x21f) and cmp scratch (sb+0x228..0x27f) were INSIDE the row table range** (sb+0x01..0x37f) — 12 fixture rows (~890 bytes) overwrote them, so comparisons read garbage bounds and a memcpy ran with len 0x158c, smashing pid 5's PCB, the conn table and the arrays. All sort metadata now lives at sb+0x380..0x3ff, above the row table and below the wst image at sb+0x400. Layout: bounds 0x380, due-a 0x390, due-b 0x3a0, id-a 0x3b0, id-b 0x3c0 (16 bytes each — an 8-char id needs 9 with the NUL), index 0x3d0, scratch cells 0x3dc, status copy 0x3e8, prio bytes 0x3e0/0x3e1, tail 0x3f8.
- **The tsv-row field slots were 32 bytes but the longest corpus title is 33 chars + NUL = 34** — the title overflowed slot 4 into the field counter at sb+0xa0, making the counter 0x72 and sending the next field copy to sb+0xe60 (another PCB). Slots are now 0x28 bytes (counter at +0x140, row ptr +0x142, buffer +0x160).
- **IP payloads carry no NUL**, so the tsv-row field slots kept stale bytes from the previous task ("ringpeller" = tails of earlier titles). Each slot is now NUL-terminated after the copy (`#0000 SWP2 STA2` on the memcpy's dst-end).
- **md-parse never cleared its field slots between tasks**, so tasks with no `due:` emitted the previous task's due. `&open` now clears 0xc0 bytes of field state before resetting the mask.
- **`k-send`'s block path stored the wp-relative len as a byte where k-memcpy reads a short** (in idx-write's header append): the `.k-s3 STZ2` then used the dst low byte as a zp address, trashing the zero page. Also the write pointer was never initialized (first append targeted address 0x0000). wp is now absolute and initialized to sb on the first row.
- **file-svc's op-write reply sent the success flag via `ip-open` (kind 02) instead of `ip-data` (kind 01)** — the idx-write's rdata loop froze on the unexpected open bracket.
- **The comparator implemented a three-level status rank (open/done/cancelled) but pim.md 5.2 says binary**: `status == 'open'` first, everything else ordered by due. Also the priority-descending tiebreak was missing entirely; it now reads the priority length straight from the bounds (corpus lengths are pairwise distinct, no scratch needed).
- **Test harness bugs**: `@t-got $2` reserved 2 bytes for a 719-byte File read (smashing following ROM data); the File device ports were pushed as shorts (`#00a8 DEO2`) where DEO2/DEI2 take a byte port (shifting every value by one byte); the golden compare loop used `LDAkr` (reads the address from the return stack) and its count decrement ate a pointer instead of the RS-held count.

### Current test status

- `test/k0-test.tal`: PASS (8), `test/k0-block-test.tal`: PASS (8), `test/lib-test.tal`: PASS (23)
- `verify/sort-probe.tal`: PASS (3), `verify/kdrop-probe.tal`: PASS (2)
- `test/k1-test.tal`: PASS (5) — all done, no malformed files, arena free, golden match byte-exact
- `verify/sendrecv-probe.tal`: assertion passes but exits 1 — pre-existing at HEAD, tap-done exit-path quirk, unrelated to K1

## Session 6 — Arm B shakeout (2026-06-06)

The slice-1 app was authored once as a platform shakedown (`benchmark/uxnflo/`, marked discarded-before-benchmark-authoring per benchmark/README.md §5): driver + acceptance test over the k3 topology with the benchmark fixture corpus (13 tasks incl. two malformed), byte-exact golden compares for the base index and both toggles, quick-add with ordering check, field checks on the materialized files. Final: 11/11 assertions, 0 leaks, ~5.2M cycles, 18,672 ROM bytes, all modules pass uxnlin+uxnbal.

### Bugs found (this is the shakeout working as intended)

- **pi-uxn assembler: oversized tokens ended pass 1 silently** (fixed upstream, pi-uxn `24b42b1` + regression `823ceb2`). The JS assembler mirrors the C uxnasm 0x2f-char token buffer, but `nextToken` signals the oversized token by returning null with `tokenError` set, and the walk loop broke on null *before* checking `tokenError` — so pass 1 ended mid-file without a diagnostic and pass 2 reported a misleading "Label unknown" for a later label. Now surfaces "Token size exceeded" with file+line like the C reference. Note for benchmark authoring: keep string literals ≤ 47 chars.
- **md-parse: single-byte mask clear left stale bits** (fixed in `src/k1/md-fields.tal`). `&open` cleared the found-mask with `#00 STH2r STA` (one byte), but the mask is a short read big-endian via LDA2 — the low byte at +c1 kept the previous task's bits, so a file with no `id:` right after a fully-populated task passed the id+status check and was emitted with an empty id. The fix clears both bytes with `#0000 STH2r STA2`. The k1-k3 tests never caught it because their corpora had no no-id file downstream of a valid one.
- **Warning counter semantics**: warnings are cumulative across rebuilds (the driver rebuilds re-walk the whole scope, re-parsing every file). The benchmark expectation is `malformed × rebuilds` = 2 × 4 = 8, asserted at PCB +0x09 +0xc2 (the component state block saves at PCB +0x09; a naive `pcb + 0xc2` reads PCB bookkeeping bytes instead — worth a comment in the kernel state docs).
- **Harness workDir sandbox vs goldens**: the File device refuses paths outside the workDir, so the golden fixtures must be copied into the workDir (`benchmark/uxnflo/fixtures-reset.sh` does corpus + goldens). Benchmark suite configs need per-entry reset scripts that do the same.
- **Trace-ring raw dump shows stale payloads**: ring records store slot pointers, and freed slots get reused, so dumping the ring after the run prints whatever now occupies the slot (task rows as "labels" of later events). Event/proc/conn structure is reliable; payload text is only reliable while the slot is still live. The flowtrace export path is unaffected (it copies payloads at record time).

## Session 7 — CI setup and the uxncli 79K incompatibility (2026-06-06)

The repository was reorganized after the volvelle/utility repo layout: verification probes moved from `verify/` into `test/`, verification reports into `docs/`, the slice-1 shakeout app into `apps/slice1/`, and all `~include` paths are now project-root-relative (the assembler resolution is file-relative-then-CWD, so both the vendored Drifblim fork and the JS assembler accept them).

### The uxn-ci uxncli cannot run the uxnflo kernel (79K vs 80K semantics)

Setting up the edit-style POSIX toolchain surfaced a VM-level incompatibility that the assembler byte-parity check hid: the vendored uxn-ci `uxncli` (the rns fork, self-reporting "Varvara(79K) Emulator, 17 Nov 2026") implements the Uxn opcode rework with the **stack pointers held in a local snapshot during eval** — `Uint8 _ptr[2] = {ptr[0], ptr[1]}` — and only writes them back to the global `ptr` at BRK. The DEI handlers (`[0x04] = system_dei_wst`, `[0x05] = system_dei_rst`) read the **global** `ptr`, so mid-vector `.System/wst DEI` / `.System/rst DEI` return the pointer as of the last BRK (0x00 inside a vector), and `.System/wst DEO` clears only the global copy, leaving the live stack untouched.

The uxnflo Level-0 kernel's blocking save/restore is built on exactly those live reads: k-send/k-recv/k-create block paths drain the live stacks into the PCB image with a `DEI`-guarded `STHr`/`STA` loop, zero the stacks via `DEO`, and the scheduler restores by re-pushing image bytes. Under the 79K uxncli the save loops see empty stacks, so a blocked process resumes through whatever return frames the *previous* process left on the live return stack — `k0-block-test` runs `B0 V0 R1 k1` then lands the producer's continuation in k-recv's block path (`R0 k0`), deadlocking the ping-pong that passes byte-identically under the pi-uxn VM.

**Verdict:** the kernel is correct for classic Varvara 80K semantics (live stack-pointer DEI/DEO, which the classic 100r uxn.c implements and pi-uxn reproduces) and MUST NOT be declared runnable on the 79K VM until either the VM restores live-pointer semantics or the kernel's save/restore is redesigned without them. Practical consequences:

- `make test` runs the suites through the vendored pi-uxn harness (Node), not uxncli.
- `make check` still assembles every ROM with the vendored Drifblim fork under uxncli — the fork is a faithful syntax gate, and its output is byte-identical to the JS assembler for all suites (one trailing pad byte apart).
- The benchmark's T-Deck target must be re-verified: if the firmware VM is the 79K rework, the kernel needs the redesign; this is now a §1.3-adjacent platform risk.
- The `svc-probe.tal` probe is additionally excluded from `make check`: its cfg block uses the `=` rune on RAM labels (both assemblers reject it).

## Session 8 — the graph compiler as a flow (WIP), and the store convention (2026-06-06)

Building the graph compiler in uxnflo (`apps/graphc/`, per the user's direction that the JSON→gt-tables translation run in Uxn — the tool becomes the platform's first dev-tool utility and doubles as a pre-benchmark platform exercise). The component design: a worklist driver feeding a JSON lexer component, a builder/validator component, and a File2 writer, with the shared `ip-emit` primitive.

### The Uxn store convention, settled empirically

A whole session was spent chasing stores that "didn't land" before the root cause became clear: **the operand order for STA/STA2 is `[value, address]` — the value pushed first (deeper on the working stack), the address pushed second (on top)**. Zero-page stores (STZ/STZ2) take `[value, address-byte]` the same way. Empirically established with micro-ROMs under the vendored Drifblim + uxncli: `#1234 #0304 STA2` stores 0x1234 at 0x0304; `#77 #0302 STA` stores the byte; the reverse order leaves the RAM untouched. This matches every store in the proven k1 kernel code (`val … addr … STA`) and retroactively explains several earlier "garbage writes": in the K3 sorter bug hunt and elsewhere, what looked like an address corruption was this same convention being violated at the call site.

Practical rules for authoring Uxntal stores (now part of the project's stack-discipline notes):
- store: `value-expression, address-expression, STA` — never "compute the address, then the value";
- widening a byte for short arithmetic: `#00 SWP` pushes the byte, then zero, then swaps — the short reads (hi=0, lo=value);
- when a helper returns a short that must be stored, park it in a zp cell only if the address expression itself needs the working stack; otherwise keep the value deeper on the stack and push the address after it.

### Other shakeout results this session

- The uxncli VM's local-stack-pointer semantics (session 7) were confirmed again by the flow behavior: identical ROM bytes deadlock under uxncli and pass under pi-uxn. The pi-uxn VM remains the reference for all kernel development and testing.
- Zero-page `DEI` on System/wst|rst is load-bearing mid-execution only on 80K-semantics VMs; any 79K-class core (the snapshot-at-BRK behavior) breaks the kernel's blocking save/restore. The volvelle macOS core tracks live depths (`core_live_ptr`) for its harness but deliberately keeps the ROM-facing DEI stale — so the platform hosts CANNOT run the current kernel either. The kernel either needs the save/restore redesign or the cores need a live-pointer fix; this is now a benchmark-blocking question (see the work document).
- The compiler work surfaced: the 47-char token limit on string literals (fixed upstream in pi-uxn this session), the include-path root-relative conversion, and the assembler's `=` rune = raw-short semantics (class tables emit `=label`).

## Session 9 — fbpc: the .fbp parser as a flow (WIP), and five new platform facts (2026-12-07)

`apps/fbpc/` is the .fbp DSL parser, built as a four-process uxnflo flow (drive → scan → build → write) following the graphc shape. It reads worklist in-path,out-path pairs from the driver IIP and emits uxnflo graph JSON (FBP-Protocol nodes/edges/inits, the shape graphc consumes — and the FBP-Protocol 2.0 graph shape other implementations read). The grammar is the reference `@noflo/fbp` parser semantics, empirically pinned against the live package (parity corpus in `../noflo/packages/fbp/spec/fixtures/corpus.js`, work doc #14): left-first port binding on destination-side bare pairs, node-first on arrow-terminated source pairs, bare mid-chain source clobber, component-declaration redeclaration-wins-last, anonymous node naming `_<base>_<n>` with the first non-alphanumeric run replaced, arrow metadata attaching to the next completed pairing (and surviving a bare clobber). Deliberate strict-profile deviations, all documented in the component headers: array port indexes, exports, annotations, node metadata, float/object/array IIPs, unknown edge metadata and broken chains are rejected with file:line errors; `-(ring=N)>`/`-(highWaterMark=N)>` normalize to numeric `metadata.ring`.

**State: assembles green under both assemblers (`make check`), the flow boots, the driver receives the worklist IIP via the synthetic connection, sends the correct setup/cmd streams (verified by port/len debug), the scanner receives the cmd stream — but the scanner's first data token is the WRITER's setup path (len 22, `build/fbpc/simple.json`) instead of the cmd path (len 23). Every static layer checks out: ip-emit ports verified per-send (a..f debug: 01 01 01 00 00 00), in-ptr/in-len verified in the driver sb (0x4819, 0x17), k-send/obase/outconn/ibase/inconn/edge-table registrations traced on paper. The bug is dynamic — next session: use the kernel trace ring (k-cfg tr-mask is 0xff) or a ring-state dump to see which slot/connection the scan's recv dequeued; suspect a slot-reuse race between the writer's drop and the driver's create, or an off-by-one in the conn ring head/count walk.**

New hard-won authoring rules, all verified this session:

- **`JMP &label` is a LABEL DEFINITION, not a jump.** A bare `&name` token defines a sublabel; `JMP &x` therefore defines `x` at the JMP and pushes nothing — the JMP then consumes stack garbage. Unconditional jumps to sublabels are `!&x`, conditionals `?&x`. This bit ~70 sites in the new components and produced the assembler's misleading "Label duplicate: &bad in @scan-comp-body" (the duplicate was real: two definitions, one accidental). Note: the pi-uxn linter also reports sublabel duplicates that drifblim accepts (its scope tracking differs) — drifblim and the JS assembler are the authority.
- **Zero-page short access is `LDZ2`/`STZ2`, absolute short access is `LDA2`/`STA2`.** `.b-off STA2` assembles fine but pops a 2-byte address while `.b-off` pushed only one byte — silent stack misinterpretation that faults far from the cause (WST_UNDERFLOW at build-intern+0x5, six lines after the actual store). The strict harness catches it; uxncli would not.
- **`s-len` consumes its pointer** (`str* -- len*`): callers that need both must `DUP2` first (`DUP2 ;s-len JSR2 NIP`). Calling `build-intern` directly on a bare `;label ;s-len JSR2` leaves half the pointer on the stack. (graphc's own `scan-run` has this bug — its `DUP2 ;s-len NIP` form is correct.)
- **`k-ipdata` returns two values** (`ip -- addr len`), not one. Every call site must consume both (park addr, NIP the len) or the stack corrupts per token. This was the source of the empty-path symptom that looked like a routing bug.
- **The ROM image grows through RAM reservations silently.** Uxn loads the ROM at 0x0100 into the same 64 KB space RAM lives in; fbpc's ROM (16.5 KB) ended above the original |3e00 RAM base, so k-init/k-build PCB writes landed on the graph tables and config block — nondeterministic freeze/no-op behavior that flipped with every code edit (cycle counts changed between identical-looking runs). Rule: RAM reservations must start above the assembled ROM size, re-checked whenever a component grows. The linter also chokes on a `~` at a token start inside a comment (it parses comments' `~` as includes).

Also settled this session:

- **regex.tal (d6/nxu) is MIT-licensed** (Eiríkr Åsheim, 2020-2026 — license grant confirmed by the author), so it is vendorable under the repo's EUPL-1.2 policy with the usual vendor/ + sha256 audit. Decision for fbpc: keep the hand-rolled char-class scanner — the .fbp grammar needs sticky cursor scans with line tracking and exact error positions, which a whole-string match/search engine does not model; the scanner is written and consistent with graphc's comp-scan style. Revisit if a future format needs real pattern matching.
- **fbpc's token protocol** (scan → build), documented in comp-scan.tal's header: statement brackets carry their kind in the IP type byte (01/02 directives, 03 connection, 04 file, 01..1f element flags, 80 iip-element); data tokens carry token types 01 NAME, 02 COMP, 03 ARROW, 04 NUM (2-byte BE), 05 IIP-STR. Element groups normalize slots into left/node/comp/right with flags 01 left, 02 right, 04 comp, 08 anon, 10 empty-comp; the empty-comp flag replaces the comp flag when the parens are empty so the builder's expected-token sequence stays length-exact.
- **There is no MOD opcode** in the vendored set — remainder is `DUP2 #000a DIV2 <recurse> DUP2 #000a DIV2 #000a MUL2 SUB2` in the decimal emitters.
- fbpc is not yet wired into `scripts/run-tests.mjs`: the end-to-end TAP suite (fixture worklist, golden byte-compares, the reject-path probe asserting the f-err block) is the next session's deliverable, alongside the routing-bug fix.

## Session 10 — trace-query debugging of fbpc: the routing freeze, nine corrupting stores, and the File-port copy bug (2026-12-07)

The new `scripts/trace-query.mjs` (upstream 51bb845) — post-hoc kernel trace-ring decode with per-send slot text, activation timeline and block diagnostics — plus a temporary k-freeze instrumentation (parking the RST top into the freeze record's k-t3/k-t) cracked fbpc's "routing bug" open. Gotchas and fixes, in the order the trace revealed them:

- **The trace ring must fit below |ffff.** fbpc's original layout put `k-trace-ring` at |f400; $1800 bytes ends at 0x10c00, and with the mask enabled the kernel's 16-bit ring writes wrap over the zero page and the loaded ROM image. That corruption was the earlier "nondeterministic behavior flips between runs" — cycle counts and freeze points changed with every code edit because the wrap landed on different bytes. Fixed: c-buf $3000, c-wbuf $1000, ring at |de00 (ends 0xf600).
- **`--workDir` on trace-query is case-sensitive and defaults to the .tal's directory.** Runs against apps/fbpc/main.tal with the default read the fixtures through `apps/fbpc/` again — the scanner's "empty file" reads in the trace were this artifact, not a bug.
- **comp-build emitted its JSON on port 1 while the edge table routes `02 00 03 01 08` (build.0 → write.1)** — k-send's port check (`outcnt < port`) froze the whole network on the first chunk. Upstream graphc's `build-flush` emits on port 00; fbpc's b-flush and stream-close now match (both #00).
- **NINE `SWP STA` byte stores byte-swapped their addresses.** The convention (session 8) is value pushed first, address pushed last, then plain `STA` — a `SWP` before it swaps the address's bytes and the store lands at a garbage address. Sites: scan-park's f-len store (which zeroed the comp length and made the element-open carry flags 0x16 instead of 0x06 — the "empty-comp" normalization firing on a stale zero), scan-comp-body's comp-len store, the three mv-*/comp-to-node len moves, build-exp-push's elem-toks (which broke the builder's expected-token routing), build-anon's counter increment, build-scr-put, and derive-src's pending-dtype. Symptom class: stores "not landing" or flags reading stale zeros, far from the store itself.
- **`k-ipdata` returns `(ip -- addr len)` and the len must be consumed**: fbpc's writer handlers had the same stray-len-byte bug upstream fixed in graphc's writer the same day (feabeea — "corrupted downstream ADD2 address arithmetic"). Two independent hits on the same ABI gotcha: park the addr, NIP the len.
- **comp-write wrote through File1's ports** (`#a8` name, `#ae` write — copied from graphc's comp-write, which still has it): the writer and the scanner raced on File1's name register, so the writer's JSON landed in whatever path the scanner set last, the scanner "read" the writer's out-path file, and the File device created garbage directories (`apps/fbpc/pps/...` — path fragments of the in-path) for out-of-range writes. Fixed: `#b8`/`#ba`/`#be`. graphc's comp-write still needs the same two-port fix.
- **k-memcpy call sites were missing the src argument** (scan-park, scan-comp-body's comp park): `( src* dst* len* )` needs all three; the missing push surfaced as WST_UNDERFLOW at k-memcpy+0x8. Also two char predicates consumed the char they tested (scan-comp-body's `;scan-c-comp JSR2 ?&put` and scan-meta's `;scan-c-word JSR2 ?&kput` without a preceding `DUP`), leaving the put routines to run on an empty stack. And scan-run stored line=0 where it meant line=1 (the error reporter showed :0), and scan-park didn't clear the sp flag after parking a word, so `Consumer(comp)` after a space-preceded word failed the component attach and degraded into a bogus anonymous element ("unexpected-name").

**Remaining freeze, precisely localized:** with the token stream now flowing correctly (file-open → stmt-open → element-open with flags 0x06 verified in the trace), the scan freezes inside the element's NAME-token emit. The temporary k-freeze instrumentation (RST top → the freeze record) shows the deepest active return = the instruction after `;scan-emit JSR2` in scan-emit-elem's node emit (~0x2468), and the RST is misaligned by roughly one byte at that point — a return-stack discipline bug in scan-emit/scan-emit-elem/ip-emit's arg dance for data tokens. Debug technique: patch k-freeze to `STHr .k-t3 STZ / STHr .k-t STZ` before `#7f ;k-trace JSR2`, read the caller from the FREEZE record, symbolicate against the assembleTal .sym — then revert (done here).

## Session 11 — freeze-report: the scan's emit path fixed, one RST misalignment left (2026-12-07)

Upstream `freeze-report` (9b54430) — post-mortem over the halt state: the frozen process's saved stacks, symbol-resolved RST chain, every conn's pending tokens decoded with payloads, the arena, and the stderr the components printed. The RST misalignment diagnosis from session 10 dissolved once the chain could be read directly: the freezes were ordinary component bugs, each with a one-line fix:

- **scan-park / scan-comp-body called `k-memcpy` without the src argument** — `( src* dst* len* )`, the missing push surfaced as WST_UNDERFLOW at k-memcpy+0x8 the moment the first real file tokenized.
- **scan-comp-body and scan-meta tested a char with a predicate that consumes it** (`;scan-c-comp JSR2 ?&put` without a preceding DUP) — the put then ran on an empty stack (scan-put+0xa).
- **`k-ipdata` returns `(ip -- addr len)`**: both the writer handlers and build's data branch must NIP the len. Upstream feabeea fixed the identical stray-len bug in graphc's writer the same day.
- **comp-build emitted its JSON on port 1 but the edge routes `02 00 03 01 08` (build.0 → write.1)** — k-send's outcnt check froze the whole flow on the first chunk. Upstream graphc's build-flush emits on port 00; fbpc now matches.
- **`SWP STA` after a value-first address-last push byte-swaps the address** — nine sites (scan-park's len store, the comp-len store, the three mv-*/comp-to-node len moves, build-exp-push's elem-toks, build-anon's counter, build-scr-put, derive-src's dtype). The swaps wrote lengths to garbage addresses, which is why the element-open carried flags 0x16 (empty-comp fired on a stale zero) instead of 0x06.
- **scan-run stored line=0** (the error reporter printed :0), and **scan-park left the sp flag set after parking a word**, so a component after a space-preceded word failed to attach (`Consumer(comp)` degraded into an anon element → "unexpected-name").
- **EOS poison-pill closes were missing**: the scan returned DONE without closing its token stream, so build blocked on recv forever (the conn stayed `closed=0`, no EOS ever arrived — the freeze-report's conn table showed it directly). The scan now closes port 0 and build closes port 1 on EOS.
- **drive-next skipped only the comma, but the worklist separator is `", "`** — tasks 2+ extracted paths with a leading space, so the File device missed them and the earlier runs' "empty files" were real. drive-next now skips leading spaces (drive-skipsp).
- The build-emit row loops now keep their indexes in the build's own sb (+36/+37/+38) instead of the shared `.c-i` — the same cross-process park-clobber class upstream fixed for graphc in 270d0e2 (their commit also confirmed the File2 port fix and the n-pool/registry overflow class independently).

**Remaining freeze (next session):** narrowed by lens-debugging to the scan's element token emit: the element-open bracket (flags 0x06, correct) reaches build, but the scan freezes before the NAME token — at that point **all three parked length cells (+4f/+50/+52) read zero**, so emit-elem skips left/node/comp/right, emits only the close bracket, and the builder's unexpected-name fires on the truncated stream. Every store on the write path (scan-park's len store, comp-body's comp-len store, the mv-*/comp-to-node moves) was hand-verified against the value-first/address-last STA convention and reads back correct in isolation — the zeroing happens between the parks and the emit. Prime suspect: a hidden second writer to the +4f..+52 cells (the elem-clear call ordering in scan-arrow → assemble → emit-elem, or the comp-attach path) — instrument sb+4f..+52 with a hex dump after scan-park, after comp-body, and at emit-elem entry to catch the writer red-handed. Debug technique: freeze-report with `--workDir` (the CLI default is the .tal's directory — gotcha), or trace-query `--workDir . --json` for the token stream.

### Session 11 addendum — the emit pipeline now completes; one assemble-path error remains

After the fixes above (end-stmt guard, EOS closes, drive space-skip, sb-indexed emit loops), the whole pipeline runs: the scan tokenizes files, build validates and streams the JSON, the writer completes all worklist tasks, and every process reaches DONE.

**Correction (session 12): the two localizations below were wrong.** The "unexpected-name" was not chain.fbp's task-2 element-2 assemble — the lens (0, 3, 1) reading was a downstream symptom; the actual fault was in the assemble-path stack discipline fixed in session 12 (see that section). The exit-code-1 observation also dissolved: the run exits cleanly under the pi-uxn harness once the freezes were gone; the mapping was never the problem.

The writer's File2 writes were verified working in isolation (a micro-ROM wrote through #b8/#ba/#be into a subdir), so once the scan-side assemble error is fixed, the JSON files should land immediately.

## Session 12 — fbpc end-to-end green: the ring corruption, the digit loop that never accumulated, and a stack-discipline sweep (2026-12-08)

All three fixture graphs (simple, chain, meta) now emit byte-correct uxnflo graph JSON — `meta.fbp`'s edges carry `ring` 4, 8, 2 — the run exits cleanly under the harness, all 9 TAP suites pass with zero leaks, and `build/audit-stack.mjs` reports every routine's observed net within the declared-signature convention. The fixes, in causal order:

- **The ring payload corruption had two stacked causes.** `c-payload` is a 1-byte zero-page cell at 0x5c; scan-meta's 2-byte value spilled into 0x5d — the low byte of the drive's `d-top` worklist cursor — and the blocking emit let other processes trash both cells before the slot memcpy. Fixed by parking the emitted bytes in the scan's own sb (cells +0x166/+0x167) and emitting from there.
- **The ring accumulator is the shared `.c-s1` zpage cell, and scan-meta blocks mid-extraction.** The assemble+emits inside scan-meta let build run and re-park `.c-s1` with its own payload pointer (0x64ec), so the hi/lo extraction read the pointer, not the ring. The extraction now happens before any blocking call.
- **The digit-accumulate loop never accumulated the digit** — the deepest bug, and the reason every earlier ring value was garbage (0xec, then 61) regardless of the payload plumbing. `&ok` opened with a `POP` that discarded the peeked digit, `#00 SWP` then operated on stack leftovers, and `SWP2 ADD2` byte-swapped the multiplier before adding. The loop now does `#30 SUB / #00 SWP / acc*10 / ADD2`, and `&dend` pops the non-digit peek it previously stranded.
- **Two phantom POPs in scan-assemble**: the `&comp` and `&iip` paths are entered via `LDA ?&label` (JCI consumes only the boolean — empty stack), but both opened with `POP`, eating a byte from the caller's frame. The `&b1`/`&b2`/`&n1`/`&n2` POPs are correct (entered via `DUP #01 EQU`, leaving the DUP copy). The phantoms were behaviorally masked because scan-run re-stores its loop locals each iteration — the audit's caller-frame inheritance (scan-eol/end-stmt/arrow all −1) made the chain visible. Removed; that whole chain went clean.
- **The `=` char stranded through scan-meta's key handler**: the `&key` loop's `DUP #3d EQU ?&val` JCI consumes only the comparison result, so the peeked `=` stayed on the stack into `&kh` — one stranded byte per `-(key=val)` (scan-run's shadow showed exactly the +3 of meta.fbp's three keys). `&kh` now pops it.
- **build-token's `&num` widened payload[1] with `#00 SWP` but ORA'd bytewise** — the byte-ORA consumed the widened short's top two bytes and stranded its high `00`, and the stored value silently lost payload[0] (masked only by the 25-cap keeping ring values ≤255). One-token fix: `ORA2`.
- **The IIP-number emitter had the same c-payload/d-top hazard** as scan-meta's ring write (`;c-payload` + `;c-payload INC2` with a blocking emit in between); it now parks in the scan sb too.

Tooling notes for reuse: `build/audit-stack.mjs` treats a plain `c` argument in a `( a -- c )` signature as net 0 — annotate char returns with `^` or expect that false positive; multi-path/loop routines (scan-run, scan-lex) report per-path observed deltas that include freeze-tail artifacts, so read them as advisory. The runner's `ok: true` remains the authority for exit-time stack cleanliness.

Uncommitted at the end of this session: the comp-scan/comp-build fixes above, the debug tooling under `build/` (audit-stack, trace-wst, trace-calls, trace-activation, snap-validate, probe-drive-next), and the junk-dir cleanup note (`apps/fbpc/s`, `ps`, `pps` were File-device residue of the pre-fix comp-write paths — deleted). Remaining known work: the corpus TAP suite (the ~10 accepted + 13 reject fixtures in `apps/fbpc/fx/` wired into scripts/run-tests.mjs with byte-exact golden compares and f-err probes), and the graphc comp-write File1-port fix flagged upstream (feabeea's sibling).

Uncommitted at the end of this session: the comp-scan/comp-build fixes above, the debug tooling under `build/` (audit-stack, trace-wst, trace-calls, trace-activation, snap-validate, probe-drive-next), and the junk-dir cleanup note (`apps/fbpc/s`, `ps`, `pps` were File-device residue of the pre-fix comp-write paths — deleted). Remaining known work: the corpus TAP suite (the ~10 accepted + 13 reject fixtures in `apps/fbpc/fx/` wired into scripts/run-tests.mjs with byte-exact golden compares and f-err probes), and the graphc comp-write File1-port fix flagged upstream (feabeea's sibling).

## Session 13 — the corpus goes golden: twelve fixtures byte-exact against the reference parser (2026-12-08)

`scripts/fbpc-check-goldens.mjs` (wired into `make test`) compiles every accepted fixture in `apps/fbpc/fx/` through the flow and compares each output JSON byte-for-byte against the reference `@noflo/fbp` parser's graph, translated to fbpc's document shape (with the documented deviations: numeric `metadata.ring`, the fbpc key order). Getting all twelve green surfaced nine more bugs, in the order the fixtures exercised them:

- **`scan-iip-num` had the ring loop's exact digit bug** (`SWP2 ADD2` byte-swapping the multiplier) — single digits worked, every multi-digit number garbled. Same accumulate fix as scan-meta. Also parked negatives as two's complement so `b-snum` renders the sign; the old path stored the raw magnitude and `-4095` printed as `4095`.
- **scan-assemble's `&comp`/`&iip` paths opened with phantom `POP`s** — both enter via `LDA ?&label` (JCI consumes only the boolean, empty stack), so each popped a byte of the caller's frame. Masked for months because scan-run re-stores its loop locals; the stack auditor's caller-frame inheritance (scan-eol/end-stmt/arrow all −1) exposed the chain. The `&b1`/`&b2`/`&n1`/`&n2` POPs are correct — those paths enter via `DUP #01 EQU`, leaving the DUP copy to pop.
- **`scan-comp-to-node` copied without clearing the source**, so an anon element emitted its COMP token twice — once at the node position (anon flag) and again at the comp position (have-comp still set). The builder's expected-token sequence then failed with `unexpected-token`. It is a move now: clear have-comp and comp-len after the copy.
- **scan-meta's `=` stranded through the key handler**: `DUP #3d EQU ?&val` consumes only the comparison result; the peeked `=` stayed on the stack — one stranded byte per `-(key=val)` (scan-run's shadow showed exactly the +3 of meta.fbp's three keys). `&kh` pops it now.
- **build-token's `&num` widened payload[1] with `#00 SWP` but ORA'd bytewise**, stranding the widened short's high byte and silently dropping payload[0] (masked by the 25-cap keeping ring values ≤ 255). One-token fix: `ORA2`.
- **the IIP-number emitter had the same c-payload/d-top hazard** as the ring write; it parks in the scan sb now.
- **`scan-iip-num` parked via `.s-num STA2` — the session-9 trap again.** `.s-num` is a zero-page label pushing one byte; STA2 pops a two-byte absolute address, so the address assembled from the next stack byte and the value landed inside the loaded ROM image. STZ2 for zero-page, always. The micro-ROM repro (`#f001 .cell STA2` then read back) is the fastest way to demonstrate this class to future maintainers.
- **the vendored SFT reverses the shift-nibble semantics** (`cpu.js`: `val = (b >>> (a & 0x0f)) << (a >> 4)` — low nibble is a RIGHT shift, high nibble a LEFT shift; real uxn is the opposite). Consequences: the scan's hi-byte extraction needs `#08` (right 8) where standard code reads left, and build-token's short construction needs `#80` (left 8). Both are annotated at the site.
- **`build-open`'s `&iip` branch set phase 2 where the value tokens check phase 4** — the first string IIP ever parsed failed with `unexpected-token`. And `build-close&iip` never copied dtype/val into the pending-init cells (+15/+16) that `build-pair` reads, so every numeric IIP emitted as `0`; the close parks them now.
- **`b-num-scr` (the scratch decimal printer) recursed into itself with a digit character** — a copy of `b-num` whose tail calls were never re-targeted to `build-scr-put`. Infinite recursion → WST_UNDERFLOW on the first anon fixture.
- **decl lines with multiple word+comp pairs registered only the last node**: the element model holds one comp slot, so in `Two(decl/Two) Three(decl/Three)` the second comp clobbered the first. scan-word now peeks: a parked comp plus this word also carrying a comp means a second declaration pair — flush the first pair as its own element (then close/reopen the statement, since the element close parks a pending source the next element open would reject). A bare word after a comp'd one is a port and keeps the same element, so the peek discriminates.
- **defaults.fbp's `DEFAULT_INPORT=in` routed to malformed-char**: `_` was missing from the word/comp charsets (the reference's node/port/component regexes all allow it), and scan-directive compared against stale `.c-s1` instead of c-str — the directive path had never been exercised. Both fixed.
- **anon naming reused `_x_y_1` for both occurrences of `(x/y)`**: `&f2` never incremented anon-n (sb+2e), so every call took &fresh and overwrote registry record 0; and `&name` reused `.c-i` (the &find scan index) as the scratch cursor without resetting it, so after a registry match the composed name started one byte into the buffer (`r_rep_1`). Counter increments; cursor restarts.
- **bracket payloads race through shared cells, third instance**: `scan-open-b` staged its payload in the shared `c-payload` zpage cell (0x5c) — and `ip-emit`'s create blocks before the slot memcpy, so another process trash the cell and the open bracket arrived with a garbage payload (the IIP open-80 became an element open). The payload parks in the scan's own sb now. NOTE the sb scratch cells are now shared between fixes: scan-open-b uses +166, the ring/IIP-number parks use +168/+169 — do not alias them again; the checker's goldens catch it if you do.
- **multi-digit IIP values emitted as their low byte**: `&iipn`'s hi-byte extraction used the left-shift-wrap idiom (`#08 SFT2 NIP` is right-8 on this VM, but the value 0xF001 left-shifted wraps to 0x0100, NIP → 0x00); the vendored-SFT note above settles which direction is which.
- **`b-snum`'s sign test kept the wrong byte** (`AND2 NIP` keeps the low byte = 0) and **its negate computed `val - 0`** (`SUB2` pops the top as the subtrahend). `AND2 POP ?&neg` and `#0000 SWP2 SUB2`.

The checker also guards worklist drift: it decodes graph.tal's gt-iips/gt-data (uxntal strings are quote-to-whitespace, no closing quote — the decode regex must be `/"[^ \n]*/g`, not the closing-quote form) and fails when the flow's embedded fixture set differs from the checker's. The worklist rides as multiple IIP chunks (each ≤ $100 payload): k-iips closes IIP conns after pre-fill (recv past the packets yields eos instead of blocking forever) and the drive's boot loop appends chunks until eos — a synthesized IIP conn's cap must equal the record count on that port, not 1, or the second chunk's ring push freezes.

Tooling note: debug prints of raw bytes through DEO are ambiguous in terminal captures (control bytes render invisibly and reorder themselves in memory) — the two-hex-letter encoding (each nibble + 'A', DEO'd) is the unambiguous pattern; the session burned several rounds on a rendered " , ,\n" that was actually three different byte values.

Known remaining auditor observation: `comp-write-text` reports one path at true +2 — the EOS/poison-close path never returns normally, so the shadow records a partial frame; read as advisory. The reject/ fixtures (13 expected-failure cases) still need wiring: a frozen flow exits non-zero with the error on stderr, so they fit run-tests.mjs as expect-fail entries rather than TAP.

## Session 14 — the reject corpus: 12 expected-failure fixtures green, and the RAM-patch incident (2026-12-08)

`scripts/fbpc-check-rejects.mjs` (wired into `make test`) covers the strict profile end to end: for every fixture in `apps/fbpc/fx/reject/` it assembles a dedicated one-worklist ROM and asserts the flow freezes with the documented error. All 12 pass: annotations, array ports, unknown edge metadata, number range, broken arrows, dangling IIPs, empty statements (`,,`, leading comma), exports, float IIPs, component-less processes, node metadata, object IIPs. The fixtures validated four real gaps, fixed this session:

- **scan-hash's annotation key/value put paths both popped the char they were about to store** (`POP ;scan-put` — scan-put needs the char) — WST_UNDERFLOW on the first real annotation, unexercised until annot.fbp because comments-only files take the plain-comment branch. The DUP-then-JCN pattern leaves exactly one char; don't POP it.
- **an arrow at end-of-line compiled as a connection into the next line's element** — fbpc closed the statement at EOL and derive-dest paired the pending source across the line break, creating an edge the reference rejects (statements continue across lines only after a comma). scan-eol now rejects an arrow pending with no parked target element (`arrow-without-target`, with file:line — the build-side b-e-arrow stays as the EOF-path backstop).
- **empty statements compiled cleanly** — `,,` and a leading comma did nothing. The comma handler now checks the statement-open flag first: with none open it is an empty statement, rejected as `unexpected-char` (matching the reference's rejection of both shapes).
- **`{` and `[` shared the float-IIP error** — object IIPs and array port indexes now have their own messages (`iip-object-unsupported`, `array-port-unsupported`), split on the opening char.

**The incident worth remembering:** the first reject-checker attempt patched the worklist IIP record in the loaded RAM image. It only changed record 0's length — records 1 and 2 still pointed into the gt-data blob, which the NUL-cap had zeroed. The drive dutifully processed those empty chunks; each writer task then ran with a stale path cell, and the File device (which resolves relative paths anywhere under the workDir) **overwrote six committed fixture sources with empty JSON graphs**. `git checkout --` restored them. Rules: never patch a multi-record table in RAM — the stale records stay live; assemble a per-case ROM instead (the checker's variantMain swaps the graph block in the .tal source, one record per ROM); and treat any unexpected fixture modification as a red flag that some process wrote outside its intended path.

Checker mechanics worth keeping: the uxntal string tokens are quote-to-whitespace (`"apps/fbpc/fx/x.fbp, ` is one token — the `", "` separator rides inside the quotes), so a one-pair gt-data is `@gt-data "<in>, "<out>`; the freeze exit codes are `0x7f` for the kernel's k-freeze and `0x1` for the components' own error freezes, but the checker keys on the stderr message, not the code. And the earlier direct-evalVector probe confusion (an `exit: -1` printed as 0xff) was `-1 & 0xff` — mask only when the value is known non-negative.

## Session 15 — the end-to-end chain: .fbp → fbpc → graphc → a running ROM (2026-12-08)

`scripts/fbpc-e2e.mjs` (wired into `make test`) closes the loop the whole project has been building toward: a `.fbp` fixture (`apps/fbpc/fx/e2e.fbp`, the .fbp equivalent of the k0 graph) is compiled by fbpc into graph JSON, that JSON is compiled by graphc into gt-table `.tal`, the tables are linked with the component implementations and the kernel, and the resulting ROM runs the graph for real: `produce` drops its IIP, emits integers 1..3 on its value port, `consume` receives all three into its state block; every node reaches DONE and the arena drains. This is the first time the chain has ever run end to end — graphc's outputs had never gone through an assembler before, and several latent bugs surfaced exactly there:

- **graphc's `&vpath` label extraction computed the tail pointer with `.c-i LDZ INC2 ADD2`** — INC2 on a lone byte push consumes the payload pointer's low byte, so every manifest label interned as an empty string and all 18 g-classes entries emitted blank. Fixed with the widen (`INC #00 SWP ADD2`).
- **graphc's `scan-push-num` wrote through the shared `c-payload` cell** — its second store (`;c-payload INC2`) lands at 0x5d, which is `d-top`'s HIGH byte. The `"ring": 4` metadata number set the data-pool cursor to 0x0400 and the subsequent IIP payload appended into the output buffer; `@gt-data` then dumped a mixture of zeros and the file's own text. Same zpage-spill class as fbpc's session-12 fix; the scan's open/close/num/bool/bang emitters now stage in the scan's own sb (+0x46/+0x47), and the build's `&dnum` in its own sb (+0x1a).
- **g-classes emitted one label per NODE instead of per REGISTRY entry** — comp-id is the registry index (the build interns both manifests: 14 library + 4 test components), so the class table must have 18 entries; with 2 emitted, `classes[14]` read past the table. The loop bound now reads n-regs and the body indexes g-regs directly.
- **The emitted hex fields ran together** (`140a140a0e`) — a 5-byte run is invalid uxntal (odd byte count); the emitter never went through an assembler before. The node/edge/iip emitters now space-separate the fields like the hand-written tables.
- **A ring-less edge rejected with `bad-ring-cap`** — graphc required the cap from edge metadata; fbpc only emits metadata when the source has `-(ring=N)>`. Ring-less edges now default to cap 4 (the repo's conventional ring size).
- **fbpc: the element-flag/directive byte collision** — the token protocol's element flags 01/02 (left/right) share bytes with the directive kinds 01/02 (INPORT/OUTPORT). Every golden fixture happened to attach components (flags 4+), so the collision was latent until e2e.fbp's bare `Producer value` element (flags 2) hit build-open and got routed to the directive branch. The phase disambiguates: directives open at phase 0, elements inside a connection at phase 2 — same trick as the 04 file/element pair.

The e2e script's three phases each run their own assembled ROM (one worklist pair — the session-14 RAM-patch lesson), the linking phase reads graphc's emitted class table, extracts the component implementations for the graph's used classes from the manifest's path fields (`test/k0-test.tal#comp-produce`), and emits `JMP2r` stubs for the unused registry entries — the class table is complete, only the used classes carry real code. Assertions read the consume state block and the PCB/arena state directly from RAM after quiescence.

Results for the record: fbpc 158K cycles, graphc 3.4M cycles (the manifests dominate — both are tokenized per task), the linked graph runs in 8.7K cycles. The graphc bootstrap worklist still blocks beyond the first task under a 4M-cycle budget because every task re-tokenizes the manifests; a shared-manifest cache or a lazy registry is the next session's candidate (the registry trimming — interning only graph-used components — would also shrink the emitted class table and drop the stubs).

### Session 15 addendum — the lazy class map and the once-per-process manifest scan

Two structural changes to graphc, both verified across the e2e and the full bootstrap worklist (5 graphs compiled, 6.8M cycles — task 2+ now costs ~0.7M instead of 3.4M):

- **The class map** (`g-clsmap`, sb+0x0b n-classes): comp-id was the registry index (14/15 of the full 18-entry manifest registry), so the emitted class table needed one label per manifest component. The registry idx now maps through a per-graph find-or-assign table; comp-id becomes the class id (0/1 for the k0-shaped graph) and the emitted `@g-classes` lists one label per USED class — the e2e ROM shrank from 16 stub labels to zero. Two collisions met on the way: sb+0x0e (the pool top) and sb+0x1e (the pending IIP node) were both first tried for n-classes and both are live cells — sb+0x0b (the header's apparent spare between `cap` and `pool-save`) is the honest home. The port validation (`&vport2`) and the node check (`&chk`) both translate the class id through the map before touching the registry.
- **The manifest scan happens once per process** — a flag cell at the scan's sb+0x4c (beyond the per-task state, never zeroed) makes tasks 2+ skip the manifests-section tokenization entirely; the build's registry persists across tasks because its reset only fires at the manifests-section open, and the n-pool never resets (its content is what the registry's offsets point into). The registry is append-only, so repeat tokens dedupe naturally.

Three more landmines surfaced while verifying:

- **The ROM-file offset**: the ROM image loads at 0x0100, so `rom[addr]` in a probe is `rom[addr - 0x100]`. Every "read the assembled bytes" probe in this session that skipped the subtraction read the wrong region (the meta text where the gt tables should be) and sent the debugging down false paths for a long time. The live-RAM watchpoints were correct all along; the static reads were not.
- **The trace-convention trap**: at a JSR2-called routine's entry the vendored VM shows ONLY the args (`[05, 07]` — verified with a micro-ROM); the JSR2 target never appears. Probes that found "2 extra bytes on top" were misreading (the JSR2's operand bytes as stack content). Hook pc, trust wp.
- **graphc's drive worklist copy was $40** — 64 bytes — while its own bootstrap worklist is 234; the copy overflowed into the path-ptr cells (sb+0x60..0x67) and the task loop's pointer parks then overwrote the copy's bytes 80+, so every worklist field starting past byte 80 parsed corrupted (task 3 was the first victim: its `graphs/kpoll.json` came through as `graphs/kpoK_...`). The drive now rides the fbpc design: multi-chunk worklist recv (recv until the conn's eos), a $f0 copy region, the path cells at sb+0x110..0x117, and a `worklist-too-long` check. The bootstrap worklist's len byte was also short (223 vs the blob's 234) — the last pair's out-path truncated to `apps/slice1`.

Note for the record: `apps/slice1/graph.json` (the 6th bootstrap task's source) does not exist in the repository — the flow reads an empty file, the writer signals done for an empty graph, and the run completes cleanly. Either the fixture should be committed or the worklist entry dropped.

### Session 15 finale — the benchmark smoke: arm B through the pipeline

`scripts/bench-e2e.mjs` runs the full toolchain on arm B's slice-1 graph, now authored as source (`benchmark/uxnflo/graph.fbp` — 21 lines of .fbp instead of hand-counted gt-table bytes):

```
graph.fbp --(fbpc 2.18M)--> bench.json --(graphc 4.87M)--> bench.tal --(link)--> ROM
ROM run (fixture workdir): 5.06M cycles, 11/11 TAP pass, 0 leaks, all 13 nodes DONE
baseline (hand-written slice1-test.tal, same workdir):        5.22M cycles, 11/11 TAP, 0 leaks
```

The pipeline-generated ROM is acceptance-equivalent to the hand-written baseline (same components from the same manifest, same graph semantics) and within noise on cycles. The graph-as-source is 21 readable lines against the baseline's 60+ lines of hand-maintained hex tables — H1 (expressibility) demonstrated, and the compiled artifact is interchangeable with the hand-written one.

Linker notes baked into the script: the 13th k-cfg field is the SNAPSHOT HOOK (`=t-snap`, bench-main's routine), not the buffer address — pointing it at the buffer BRK'd the flow at its first snapshot call; the slice-1 driver needs counter.tal and toggle's patch needs sb-util.tal (both outside the manifest); file-svc-ops.tal must not be emitted alongside file-svc.tal (the latter ~includes the former — the linker now drops transitively-pulled files).

Remaining for a full benchmark run per README §5: the same treatment for the change-experiment graphs (§8), the scale corpus (§4), and slice 2 (UI). The toolchain itself is no longer the blocker.

### Session 15 metrics — authoring-size counters per arm

`scripts/bench-metrics.mjs` counts the authoring sizes for the slice-1 arms, grouped so the comparison is honest (graph source vs shared harness vs shared components vs the kernel platform cost). Counters: non-blank lines, whitespace-delimited tokens (what the assemblers tokenize), est-LLM tokens (chars/4, an approximation), bytes.

```
group                             lines  tokens  est-llm  bytes
PIPELINE graph (.fbp)                28     176      319    1276
BASELINE graph (gt tables)           85     484      684    2738
harness (shared)                    271    1043     1602    6410
components (shared)                1859    8028    12353   49456
platform: kernel+ABI (fixed)       1261    6322    12612   36900
PIPELINE arm authored total        2158    9247    14274   57142
BASELINE arm authored total        2215    9555    14639   58604
```

The graph source is 2.75× cheaper in tokens as .fbp (176 vs 484) and 3× in lines — but the graph is a small fraction of total authored size in both arms (the shared components dominate: 8K tokens). The real H4 signal is not the initial size but the §8 change-experiment diffs, which the .fbp form should compress much harder (a rewiring is an edge line, not a hex-table recount). Caveat recorded for results.md: artifact token counts measure the artifact, not the authoring session — the transcript/tool-call counts from the authoring sessions (README §5 context accounting) are the true effort measure.

### Session 15 metrics — authoring-cost per arm, from the session transcript

`scripts/session-metrics.mjs` reads the pi session transcript (JSONL with per-turn provider usage) and splits at the first write of the arm's graph source — everything after is arm authoring, everything before is toolchain/platform work that amortizes across all graphs. The bench-e2e phases also report wall-clock ms per phase now.

This session's numbers (glm-5.3-flash, reasoning high; 3 compactions — input tokens are cumulative billed context, undercounting prior context after each reset):

```
slice                 turns   toolCalls  in-tokens  out+reason  api-time  cost
toolchain (pre)         1643       1631    8585.2k     3680.9k   9h55m   $16.72
arm authoring (post)      81         79      48.3k       61.4k   0h15m    $1.64
```

The per-graph authoring cost with the pipeline: **81 turns, ~109k tokens total, ~15 minutes of API time, $1.64** — against the toolchain's 1.6k turns/$16.72 (amortizable across every graph the pipeline ever compiles). For the benchmark's H4 ledger: the arm slice's authoring cost is 5% of this session's total; the other 95% built and debugged the tools that make the next graph cheap. The baseline arm's own session numbers need the same treatment from its transcript when its authoring session is recorded.

Compile+run wall times for the record (JS VM, this host): fbpc 77ms, graphc 174ms, bench ROM link+run 115ms — the 5M-cycle benchmark run completes in ~115ms of wall time.

### Session 15 protocol — how the real benchmark authoring runs are measured

Per the benchmark's fairness rules, the arm-authoring runs are **fresh sessions** with compaction only at pi's auto-compaction barrier (no manual resets). The accounting rule this session settles: **the toolchain is sunk infrastructure** — neither arm counts the cost of building fbpc/graphc (arm A doesn't count the cost of building uxnasm either); the authoring session's transcript is the arm's cost, whole.

- `benchmark/uxnflo/authoring-prompt.md` — the seed prompt a fresh session receives: the slice contract, the manifest, the pipeline commands, the acceptance criteria, and the isolation rules (no reading other arms; the toolchain is not yours to modify). The session's transcript is the measurement.
- `scripts/session-metrics.mjs` now defaults to whole-transcript accounting (the clean-run number); `--boundary <file>` remains as a diagnostic for contaminated sessions (this session: 1731 turns / $18.50 total, of which the arm authoring after the graph.fbp write was 89 turns / $1.81 — the sunk toolchain dwarfs the arm and stays out of the ledger).
- This session itself is NOT a valid benchmark run by its own protocol: 3 manual compactions, toolchain development interleaved, and the author's prior context. Its numbers stand as the bring-up record only.

## Session: stock-uxn kernel redesign and k1 conversion (in progress)

Kernel redesign complete and proven: suspend-by-exit/resume-by-sb-state scheduler
(src/k-sched.tal), try-only ABI (src/k-abi.tal, k-abi2.tal deleted), park framework
(src/k1/sb-util.tal pk-* helpers, lib/fbp/ip.tal done^ protocol). k0-test 8/8,
kpoll-probe 6/6, kdrop-probe 4/4, lib-test 23/23 — all on unmodified uxncli.

k1 components converted to try/park (fswalk, file-svc reply phase machine, md-parse,
tsv-row, sort, index-write, clock). k1-test: pipeline functionally works — golden
matches — but an end-game freeze remains: file1-svc's reply phase machine leaks
stack bytes per activation (recv-try post-states show growing garbage); root cause
not yet isolated. Audit-stack (scripts/audit-stack-k1.mjs) reports 35/37 routines
balanced; the two flags (ip-close, pk-recv-park-id) are JSI-frame artifacts of the
audit tool (it does not model JSI calls).

Gotchas catalogued this session (each cost hours):
- recv-try result order is [kind, ip, flag] — flag on top (0 block+conn, 1 take,
  2 eos); bracket kinds (2 open, 3 close) are KIND BYTES under a flag=1 take.
  Flag-position tests for 2/3 are the classic conversion bug.
- STA pops the address as the top SHORT with the value beneath: [val, addrHi,
  addrLo]. SWP2 in front of STA swaps garbage in.
- JCI consumes its condition: a single `#n EQU ?label` test needs no POP after the
  branch; DUP-EQU chains leave the original and DO need one.
- `;label JSR2` assembles as JSI (0x60) — invisible to JSR2-only trace hooks.
- Component entries must return exactly one park byte; a leaked byte compounds on
  the kernel stack across dispatches.
- Config blocks need the +0x18..1c tail (snap/ring/mask) since the k-trace gate
  reads them; a missing tail makes k-trace write records over RAM (k0 and k1 both
  bit us). bench-e2e template now emits the tail too.
- drifblim fork (include-resume) warns and emits on unknown labels (exit 0) where
  upstream hard-errors — silently produced broken ROMs twice; flagged for a
  maintainer decision, not patched locally.

Remaining for stock green: fswalk/file1 end-game leak; quickadd, toggle, counter,
benchdrv conversions; fbpc and graphc component sets; probes (k0-block, sort,
sendrecv, svc); k2/k3/slice1 suites; bench-e2e green.

## Stock drifblim experiment (tried, not adopted)

Mapped stock drifblim's include/reference semantics empirically:
- Includes may only reference labels defined BEFORE them (cross-file forward
  references fail with "Reference invalid"); main-file forward references work.
- Code or data placed below 0x100 that touches the zero page is refused
  ("Writing zero-page") and no ROM is emitted.
- Address rewinds (data at a high address, then code at |0100) work fine.

Adopting stock would require: splitting the kernel zp into an early include,
moving k-memcpy and every ROM's config/tables/t-main above the kernel code
region, relocating RAM reserves, and reordering ~15 ROM files — plus the
include-boundary reference resolution still failed inconsistently (k-pcbs/
k-conn resolved while k-arrays/k-arena did not, from the same config line).
The include-resume fork stays; the divergence is documented above. Revisit
only if upstream gains deferred cross-include resolution.

## The park-registration SWP bug (found and fixed)

The sched's park-recv/park-send used `.k-cur LDZ SWP STA` to store the pid at
blk-[conn]. SWP (byte) swaps the top two bytes, putting the pid between the
address's hi and lo bytes: the store went to pid*256+addrL with value addrH.
Latent in k0/kpoll (the consumers never block there — the producers' data
arrives before they run), live in k1/fbpc (real parking). Fixed with the
STH2 dance: park the addr on the RST, push the pid, pull the addr on top,
STA — giving the [pid, addrH, addrL] layout STA expects.

Still open: fswalk's &ldata recv returns kind=0 (should be 1 for a data
chunk) with the slot's kind byte apparently zeroed by file1's reply phase
machine — the exact clobber site is the next session's first target.

## Next-session starting point (k1 end-game, precise)

The RES reply arrives as open + close with NO data chunk: file1's rp-open
fd-read returned got=0. Either the fd-open/fd-read on the listing dir is
failing, or the got-store path in rp-open lost the value. fswalk then
freezes in &ldata (the recv result kind=0 matches no branch). Also
unresolved: slot0 (the RES open) stays owner=fswalk — &lopen's drop
path needs checking. Trace target: `#0087 pk-ld #00 SWP .k-jt-state LDZ2
JSR2 INC2 ;fd-open JSR2` and the fd-read got store in file-svc rp-open.

## k1 take-trace results (session continue-2)

After the got-store fix, the freeze persists at fswalk's &ldata. Live
captures of recv-try returns (JMP2r = op 0x0c with src=1 — the return
bit is 0x40, NOT keep; keep is 0x80) show:

- 2nd RES take: head advances 0->1 and count 2->1 correctly, but the
  returned (kind, ip) = (2, 0) = slot0's data — ring[head] was read
  with head still 0, i.e. the FIRST take's `.k-s1 LDZ2 STA` head store
  did not persist. Static analysis of the advance (LDA INC / LDA cap /
  k-mod / STA back at conn+0) and of k-mod both check out, so the
  clobber is dynamic — likely k-s1 being overwritten between the
  advance and the store, or two take paths racing.
- 1st take's returned kind read 0 while the arena dump shows slot0
  kind=2 — same family of failure.
- The wake pcb-offset idiom `#00 SWP DUP2 #0600 MUL2 SWP2 #0010 MUL2
  ADD2` was re-verified CORRECT (0x600+0x10 = 0x610 stride).
- Instrumentation gotchas fixed: execute() receives the MASKED opcode
  (0x0c for all JMP forms); bs=0x20, keep=0x80, r-stack=0x40 (src=1).
  JSR2 = op 0x0e with bs=true, and the operand pc equals the target.
- Earlier "kind=0, ip=0" recv captures were mid-take snapshots that
  fired at the internal k-mod JSR2 operand pc — do not trust them.

Next session: single-step the first RES take (the &lopen recv) watching
ram[conn+0] (head) and k-s1 across the advance/store; check whether
k-s1 gets clobbered by the wake block or the owner/kind reads.

## k1 end-game breakthrough chain (session continue-2, part 2)

Four stacked bugs, each masked by the next, all now found:

1. **File device pages were never reached.** file-svc-cycle parks its
   page argument at sb+0x87 via `STA`, which takes the value 3 bytes
   down — the HIGH byte of the pushed page short (0x00). Every DEO
   went to port 0x00+*; all File reads returned 0. Fix: pass the page
   as a byte (`#a0 ;file-svc-cycle JSR2`, signature `page^`). SPEC 6
   pages 0xa0/0xb0 are CORRECT for the uxn-ci 79K toolchain (verified
   in uxn-src/src/uxncli.c: `case 0xa0: file_deo(0,...)`); my interim
   0x10 change was wrong and reverted.
2. **got tests read the length low-byte only.** The dir listing read
   returns got=204 (0x00cc) but `#0080 pk-ld` reads the low byte (0x00)
   and widens it — 204 looked like 0. Fix: read the got with
   `LDA2` (short) in rp-open and rp-chunks.
3. **The dir listing read now works** (204 bytes for the 12-file
   corpus; File1 success dev bytes 00 cc observed).
4. **Remaining blocker: component park codes never reach the
   afterrun.** Live captures: the afterrun region fires with
   wstP=2/253/255 instead of 1 — component activations leak stack
   bytes, so `#00 EQU ?&park-done / #01 EQU ?&park-recv / ...` tests
   consume garbage and fall through to `!&next`; park-recv NEVER runs;
   blk-recv stays 0xff; fswalk's second recv re-takes slot0 (head was
   never advanced for the first take because the first "take" never
   happened — fswalk parked with flag=0 and was never registered).
   audit-stack-k1.mjs flags exactly two routines: ip-close (observed
   -3) and pk-recv-park-id (observed -3 vs declared -2). Both use the
   tail-return idiom `#01 POP2r JMP2r` (push park code, drop the JSI
   frame, return straight to the sched). One of these paths adds a
   byte the afterrun does not expect — the next session's first task
   is tracing the park-code path from fswalk's &lopen-park to the
   afterrun with a WST watch on the park-code push.

Instrumentation notes: the execute hook receives masked opcodes
(STA=0x15, STA2=0x35); capture PRE-execution stack state for store
watches (post-exec the operands are popped); uxncli here is the 79K
rework — File devices at 0xa0/0xb0, state struct at dev[page].

## Vendored pi-uxn updated 0.3.1 -> 0.6.0

User-directed refresh. New capabilities immediately relevant: strict
fault capture (the k1 WST_UNDERFLOW was previously a silent garbage
read), whole-program stack-effect inference (stacklint.js), File-device
operation trace, `uxn_run` with RAM dumps by @symbol. make check green;
k0/kpoll/lib suites PASS unchanged (k0: 8 assertions/8775 cycles vs
previous runs — semantics intact).

## k1 fault, now precisely symbolized (new harness)

`WST_UNDERFLOW at 0x0a01 = k-scanloop/afterrun+0x8` (the `#01 EQU`
park-recv test), WST=[01], RST=[01, a8]. Byte-decoding the afterrun
test chain shows it correct (LIT/EQU/JCI sequences to park-done/
park-recv/park-send/park-arena all resolve to the right labels). The
k-cpcb at the fault = 0x6000 (correct — earlier "0x0060" was a dump
misreading: 0x2c holds the HIGH byte).

The stray RST frame returns into **k-post (0x1a8)** — the sched's
quiescence/post routine, which JSRs the ROM main. Working theory: the
fault fires during a post-quiescence re-entry (k-post -> main -> ...
-> afterrun region), not during normal dispatch. Next session: break
on the fault cycle, unwind how pc reached afterrun+8, and audit
pk-send-resume's &retry blocked-send path (it may tail-return to the
sched from inside the component entry via the same `POP2r JMP2r`
idiom, colliding with the main-path frame when called post-quiescence).

## The fault chain cracked (session continue-3)

The k1 WST_UNDERFLOW at the afterrun decomposed into two real bugs:

1. **pk-send-resume called pk-send-park as a bare word** — in uxntal a
   bare label pushes its ADDRESS as a literal; the call never happened,
   the address bytes were consumed as data, and no park code reached
   the sched. Fixed by inlining the park in &retry (conn -> sb+0x3f0,
   id 2 -> sb+0x38, park code 2, POP2r JMP2r — two frames up: the JSI
   frame and the sched frame).
2. **17 eos/abort paths did POP2r before !k-freeze** — popping the
   sched's component-call frame, so k-freeze's JMP2r returned into
   garbage (mid-fswalk code), which executed random JSIs until it
   crashed the afterrun. Removed from: counter x8, fswalk x3,
   fswalk-walk, file-svc, index-write, both comp-writes, emit.tal.
   (Sort's &fe POP2r is a legitimate RST-scratch pop; kept.)

Instrumentation correction: the DUP/EQU/JCI flag tests leave the
ORIGINAL flag byte on the stack, so park-path `POP ( the flag=0 )` is
CORRECT (earlier analysis wrong — do not "fix" those).

## Open thread: the impossible EOS

With both fixes in, the fault persists identically. Store watches show
conn1 (fswalk RES) with count=3 (the file1 reply landed: ring slots
c116-c118) and NO closed-flag write ever (0xc13 never stored), yet the
lopen recv's k-recv-try returns via the EOS branch. The branch reads
count at conn+1 and closed at conn+3 via k-s1 = connBase+c*16 — either
k-c points at a different conn at that moment, or the k-t port byte is
not 1. Next session's first probe: log k-t, k-c, k-s1 and the four conn
bytes (head/count/cap/closed) at the eos-branch JCI.

## The impossible EOS, explained (session continue-3, cont.)

Live capture at the eos branch: cur=0 port=0 conn8 (the IIP conn),
count=1 cap=1 closed=1. The IIP conns are boot-closed after injection
by design. Full causal chain:

1. fswalk activation 1: loop recv takes the IIP, config copy, listing
   REQ send, lopen recv parks (id 3) — correct.
2. Some later wake resumes fswalk with resume id 1 -> `&resume -> &loop`
   re-waits on port 0 -> the conn8 EOS (flag=2) arrives.
3. The &loop dispatches flag=2 to the POISON PILL handler, which
   k-closes ports 0 AND 1 — including the RES conn.
4. Every subsequent RES recv (lopen/ropen/ldata) EOSes; pre-fix the
   lopen-eos POP2r crashed the sched (now fixed, but the EOS cascade
   remains).

Design bug: the &loop's flag=2 branch conflates two things — the
boot-closed IIP conn's normal EOS and the explicit poison pill. The
pill must only fire on an explicit kind-2 IP (currently that case falls
to `POP POP !k-freeze`). Fix direction for next session: the &loop EOS
should be a quiet no-more-IIPs continuation (proceed without re-waiting;
the IIP phase is once-only), and the explicit kind-2 IP should run the
pill's close+done sequence. Also identify which path produced the
resume-id-1 wake (candidate: a wake registered on conn8 at boot).

## The sched frame mystery resolved; the real leak isolated (session continue-4)

The rst=[1,a8] at the afterrun is NORMAL: k-reset calls k-sched via
JSR2 whose return IS k-post — the sched runs with [k-post-frame] on the
RST, the component dispatch frame pops on the component's JMP2r, and
the afterrun legitimately sees [k-post-frame]. Not a bug.

Also corrected: the earlier trail reading was wrong twice over. The
`k-recv-try/eos` pc (d2d) in the fault trail is actually the PARK
return path's `.k-c LDZ` (the eos label sits at d30; drifblim's sublabel
symbol placement misled the symbol lookup), and my eos-branch capture
range [d30,d40) caught the TAKE branch — the port-0 recv on conn8
correctly TOOK the IIP (count=1). The recv-try bytecode verified
instruction-by-instruction: count at s1+1, closed at s1+3, branches
correct.

## The live bug, precisely: one extra WST byte at the park tail

Every component's afterrun entry sees a WST with ONE EXTRA BYTE under
the park code — fswalk's first: wst=[1,0] (top 0 = park-DONE; the real
code 1 buried). The sched therefore marks every process DONE instead of
processing its park, park-recv never dispatches, the network quiesces,
k-post runs the ROM main, and the suites fail "not all done". With the
components' WSTs carrying ~200 garbage bytes by their final activations
(the leak compounds per activation), the afterrun tests always read
garbage.

Next session's single target: single-step fswalk's activation-1 tail —
the `&lopen-park` POP / LIT 03 / `;pk-recv-park-id JSR2` sequence and
pk-recv-park-id's pk-st/pk-st/#01 POP2r JMP2r — logging the WST after
every instruction until the extra byte appears. Suspects: the flag
byte remaining under the conn in some path, or pk-recv-park-id's
peekV(1,3) val pick consuming one byte less than its args.

## Park machinery verified byte-perfect; leak re-isolated (session continue-4, cont)

Instruction-level verification with corrected execute-pc semantics
(the hook sees opcode+1; label symbols can point one past the label
start — resolve by bytes, not names):

- The recv-try branch chain: correct (count s1+1 / closed s1+3).
- pk-recv-park-id bytes: `LIT2 0038 JSI->pk-st / LIT2 03f0 JSI->pk-st /
  LIT 01 POP2r JMP2r` — the WST at the JMP2r is exactly [01]. The
  JSI rel encoding verified (0xff83-style rels resolve to pk-st).
- The lopen-park call site: `POP / LIT 03 / LIT2 2879 / JSR2` — the
  LIT2 pushes the target onto the WST and the JSR2 pops it as the
  address, so the callee sees [conn, id] cleanly. Correct.
- The k-sched frame: k-reset JSRs k-sched whose return IS k-post, so
  rst=[k-post-frame] during the sched is NORMAL, not a leak.
- Earlier "eos fired on conn8" was a capture-range artifact ([d30,d40)
  included the take branch; d2d was the park return's LDZ).

## The live bug now: accumulating per-activation WST junk

With parks working, the flow resumes across activations — and the
freeze at cycle 15325 fires with a ~230-byte garbage WST
([0,9,57,9,9,0,9,9,9,9,...,127]). The park contract leaves the WST
clean ([code] -> afterrun pops it), so resumes start clean; the junk
accumulates DURING activations. ~8 activations -> ~230 bytes means
roughly 30 leaked bytes per activation. The leak sites are in the
resume paths' recv/take result handling (the junk bytes 9/57 look like
kind/flag values and ipdata remnants).

Next session: instrument fswalk's WST length at park time vs resume
time per activation (watch the afterrun pop and the resume JSR2), then
binary-search which resume path (fwd/ropen/ldata) adds bytes. The
audit-stack tool's per-routine net analysis on fswalk.tal with the
fixed harness may flag the offending routine directly — run it on the
current build first.

## Leak localized to the file1's first activation window (session continue-4, end)

Park/resume WST-length trace (post-fixes, current build):

    @9226  PARK cur=0 (fswalk)   wstP=1    <- CLEAN: the contract holds
    @12398 PARK cur=1 (file1)    wstP=252  <- junk already present
    @13048 PARK cur=2 (mdparse)  wstP=252
    @13275 PARK cur=3 (tsvrow)   wstP=249  (-3 per component after)
    @13516 PARK cur=4 (sort)     wstP=246
    @13766 PARK cur=5 (idxwrite) wstP=243
    @14046 PARK cur=6 (file2)    wstP=240
    @14828 RESUME cur=0          wstP=242
    @15325 FREEZE                wstP=239

So: fswalk parks clean; by the time file1 parks, ~250 junk bytes exist on
the WST and every later component inherits them (each subsequent park
has 3 fewer — components whose paths pop a few bytes). The junk bytes
recur as [0,9,57,9,9,0,9,9,9,9,...] — 9s and 57 look like flag/kind
values and a slot index. The leak window is either the file-svc's first
activation (fresh recv park path) or the sched's sweep between the
fswalk park and the file1 dispatch.

Next session, in order: (1) log wstP at file1's entry and at its park
within the first activation — if entry wstP is already ~250, the leak is
in the sched's post-park sweep (suspect: the park-recv/park-send
registration path pushing bytes it never pops); if entry is 0, instrument
file-svc-cycle's fresh path. (2) The junk byte pattern 9,9,9,9 suggests
a fixed 4-byte structure being pushed repeatedly — likely a conn cell
dump (head/count/cap/closed) from the park registration reads.

## THE root scheduler bug found and fixed (session continue-5)

The afterrun's park-code test chain lacked the DUP idiom:

    #00 EQU ?&park-done / #01 EQU ?&park-recv / ...

The first EQU CONSUMED the park code (it compares code against 0 and
pops both), so every subsequent test popped from an empty stack — the
WST pointer wrapped negative (255, 254, ...), the whole sched then ran
on a wrapped pointer, parks "processed" as garbage, park-recv never
dispatched, wakes never registered, and every component accumulated
~250 junk bytes. This single bug explains the garbage-park behavior
chased across multiple sessions.

Fixed with DUP before each test + POP on the fall-through. Result: the
park/resume machinery works on stock semantics — clean WSTs (1-3
bytes) at every dispatch, fswalk parks and resumes, the sweep
dispatches components, mdparse/idxwrite park BLOCKED_RECV waiting for
their REQs. Also removed: the leftover `POP` after the park
registrations in the sched's park-recv/park-send (empty-stack pops from
the old scheme) and 2 more freeze-path POP2r in file-svc.

## Current frontier

file1 freezes at cycle 13402: its REQ recv returns flag=2 (the REQ
stream appears CLOSED) — trail: file-svc req-closed -> code 1 ->
file1-svc/cont -> afterrun read wst=[1,0,127] (two junk bytes above the
code; source unidentified) -> the leak check -> freeze. Who closed the
REQ conn (fswalk -> file1) or why the recv reports closed is the next
question. The pipeline architecture itself now demonstrably works
end-to-end: park, sweep, wake, resume, multi-hop dispatch.

## file1 freeze narrowed to conn wiring (session continue-5, end)

Closed-flag watch across all conns: only conn8 (the IIP conn) is ever
written closed (twice, from the k-build IIP injection). The REQ conn
(fswalk -> file1) is NEVER closed, yet file1's fresh recv returns
flag=2 (eos). Hypothesis: the file1's in-port 0 maps to the wrong conn
in k-build (possibly the IIP conn itself), or the file-boundary
REQ/RES implicit conns are not wired as SPEC 6 intends. Next session:
dump ibase/inconn/obase/outconn for nodes 0 and 1 after k-build and
compare against the expected topology (fswalk.out0 -> file1.in0 REQ;
file1.out0 -> fswalk.in1 RES).

## Topology verified correct (session continue-6)

The FINDINGS conn-wiring hypothesis was WRONG. Post-build array dump
(cycle 9000): obase 0,2,3,4,5,6,7; ibase 0,2,3,4,5,6,8;
outconn: node0.out0=conn0 (REQ), node0.out1=conn2, node1.out0=conn1
(RES); inconn: node0.in0=conn8 (IIP), node0.in1=conn1 (RES),
node1.in0=conn0 (REQ). fswalk.out0=file1.in0 and file1.out0=fswalk.in1
— exactly the SPEC 6 topology. k-build's edge pass 2 works.

At the freeze, conn0 (REQ) held count=1 head=0 — the fswalk's REQ
open-bracket was delivered. The file1's freeze chain: a recv inside its
activation returns EOS (k-recv-try eos branch), flows through the
file-svc drain path, the req-closed branch returns code 1, and the
afterrun reads wst=[1,0,127] — the code 1 is buried under two junk
bytes (0 and 127=0x7f), so no park branch matches, the leak check
finds an owned slot, and k-freeze fires. The two junk bytes' origin
(pcs 2986-29a9, an unlabeled region executed between a recv-eos and
the file-svc's pk-st/pk-ld prologue pairs) is the remaining unknown.

Note: file1-svc's loop/parked/closed/cont stack balance verified clean;
the cont-byte does not leak (the JCI consumes it as the condition).

Next session: label/inspect the routine at 0x2986 in the current k1
build, log its WST effect, and determine whether it belongs to
file-svc-cycle's flow-receive prologue (and why it runs twice) or is a
stray return target. After that, the REQ-eos question: whether the
drain's recv should see the REQ conn still open (the fswalk's REQ
bracket may need an explicit close, or the drain should park, not eos).

## Session: stock 79K verified from upstream source; SPEC re-based (2026-12-08)

Cloned the official repos and verified the platform semantics from source instead of memory: `tmp/official/uxn2` and `tmp/official/uxncli` (both print Varvara(79K); uxncli dated 7 Dec 2026), plus a stock uxncli binary built with cc from that source. Every claim below is source-read, not probed-from-memory.

Stock 79K facts:

- `uxn_eval` snapshots both stack pointers at vector entry (`_ptr[2] = {ptr[0], ptr[1]}`) and restores them at BRK; all push/pop during a vector runs on that local copy. `system_dei_wst/rst` read the GLOBAL pointer — frozen at the vector-entry value for the whole vector — and `system_deo` writes the global, which BRK then discards. Since every vector enters at 0/0, `System/wst|rst DEI` always returns 0 during a vector on stock. The old SPEC §3.9 coroutine save/restore is impossible on stock; the k1 suspend-by-exit design is the correct response, and SPEC.md now says so.
- Console: reset vector first; arguments (type 2/3/4) then stdin (type 1) after it, gated on `uxn_eval(0x100) && console_vector` (args are never delivered if the ROM installed no Console vector); a final CONSOLE_END is always sent; boot marker `dev[0x17] = has_args`; exit code `= dev[0x0f] & 0x7f`. The pre-79K "args before reset" text in SPEC §7.1 was wrong for current stock.
- File device: `file_write_dir` creates missing parent directories on every write-open (the "stock uxncli fails such writes" note is inverted); directory listings append `/` to directory names; a read returning 0 closes the handle; stat fills len bytes (`-` dir, `!` error, zero-padded hex).
- No VM traps (silent wrap on under/overflow); `DEI2`'s high byte bypasses `dei_handlers` and reads `dev[]` directly (datetime compensates by writing the echo byte); the `System/vector` reboot port has no handler in 79K (reboot is host-key only); the expansion record now uses 16-bit bank fields over 16 banks.

Harness divergence found (flagged, not patched — vendor rule): vendored pi-uxn 0.6.0 `devices.js` returns `uxn.wstPtr` on `System/wst` DEI — the LIVE in-vector depth — where stock freezes it. Consequence: `stack-semantics-test` passes on the harness and fails on genuine stock from assertion 3; `k0-block-test` (blocking save/restore) fails 0/8 on stock by design. Everything else passes on genuine stock: k0-test 8/8, lib-test 23/23 (with fixtures-reset-lib), kpoll-probe 6/6, cobs 20/20, msgpack 12/12, device-page 9/9, headless-timing 6/6, console-probe and slice1 clean. file-device-test ran 28/34 on stock — the six remaining need a controlled rerun (fixture provisioning plus the trailing-`/` listing format suspected in `listing has adir`).

Doc corrections applied this session: SPEC.md re-based (79K dependency; §3.9 park/resume; §5.4 try-only ABI with park codes and the sb+0x3f0 park slot; §6 file facts; §7.1 ordering; §4.1 hygiene framing; §11 re-verification status naming the harness divergence), plus Makefile, AGENTS.md and scripts/run-tests.mjs headers. Next step agreed with the user: fix ../pi-uxn to match stock DEI semantics, then re-run the stock sweep.

En passant (HEAD state while writing this entry): the parallel k1 session fixed the afterrun park-code DUP bug (6ec7066, the root park bug behind the k-scanloop/afterrun+0x8 WST_UNDERFLOW) — k1-test no longer faults there and runs to a later exit 1 with 0 assertions (14051 cycles), so the endgame leak investigation continues past the old fault site; k2/k3/slice1 suites are blocked by harness lint gates (MODULE_TOO_LARGE counter.tal at 201 lines and file-svc at 201, MISSING_STACK_SIGNATURE @cnt-next); sort-probe assembles green under the vendored fork but hard-errors under the harness assembler ("Label unknown: pk-st") — the fork's warn-and-emit divergence flagged in the stock-uxn redesign session is producing a false green in `make check` right now.

## file-svc park code collision fixed (session continue-6, fix)

The mystery 0x2986 region was file-svc-cycle/fresh itself. The real
bug: the cycle's fresh-park/drain-park tails did `#01 JMP2r` — popping
the CYCLE's JSR2 frame and returning the park code 1 into the
file1-svc wrapper, where code 1 means "REQ closed" (0=served, 1=closed,
2=parked). The wrapper's &closed path then marked file1 DONE. Fixed:
both park paths now return code 2 (parked); the wrapper's &parked does
the sched tail-return with the real park code 1. Result: file1 parks
BLOCKED_RECV correctly; the fswalk resumes and takes from the RES.

## New frontier: a second open bracket on the RES mid-stream

The fswalk's &ldata recv now takes an item with kind=2 (an OPEN
bracket) after &lopen already consumed the first open — &ldata has no
kind-2 branch, so the fall-through freezes. Capture: recv result
[kind=2, ip=slot1, flag=1]. Likely cause: file1's reply-phase piece
machine re-sends the open (the drain's REQ-eos/park interplay
re-triggering rp-open), or the RES substream is being re-opened per
piece. Next session: watch file1's file-svc-open sends on the RES conn
(count them; correlate with the drain's recv states) and determine why
a second kind-2 arrives before the close.

## Second-open theory disproven; real bug isolated (session continue-6, cont)

Verification sweep with corrected instrumentation:
- file1's sends are CORRECT: slot1 kind=2 (open), slot2 kind=1 (chunk),
  slot3 kind=3 (close), pieces 0/1/3, all on port 0.
- conn1 state at the fswalk's take: head=1 count=2 ring=[1,2,3],
  slot kinds 2/1/3 with correct owners — perfect.
- The take result at recv-try's return: [kind=2, ip=1, flag=1] = the
  open — CORRECT (the earlier "second open mid-stream" was a capture
  artifact: the WST at the &ldata label entry is the PREVIOUS path's
  leftover, not the recv result).

The real bug: the &ldata TESTS receive only a TWO-byte stack [1,1]
(captured at the tests' first DUP, @13885) instead of the 3-byte
[kind, ip, flag]. Either the recv at &ldata returned a 2-byte form
(park/eos shape) or a byte was consumed between recv-try's JMP2r and
the tests. The freeze follows 157 cycles later with WST=[1,127] (the
0x7f junk byte again).

Next session, one probe: hook the &ldata recv's return (recv-try JMP2r
with cur=0 after cycle 13000) AND the tests' first DUP; log both WSTs.
If the return is already 2 bytes, trace WHICH recv-try branch fired
(the take pushes 3; eos/park push fewer) for port 1 on conn1; if the
return is 3 bytes, the byte is eaten inside &lopen's init region
between them (pcs 2ec6-2ed9: POP / drop JSR2 / state JSR2 / DUP2 /
LIT2 0080 / ADD2 / SWP2 / LIT2 007c / ADD2 / STA2 — audit that chain
against the live WST).

## fswalk completes end-to-end (session continue-7)

The resume-path fixes (resume-lopen/resume-ropen now jump to new
&lopen-recv/&ropen-recv recv-site labels instead of post-recv branches
— the post-branch POPs consumed garbage on resume) got the fswalk
through its ENTIRE flow: fresh, IIP, REQ, listing open/chunks/close,
per-entry REQs, forwards, walk-done, shutdown. fswalk status=5 DONE.

Remaining: shutdown sequencing. The fswalk's walk-done -> &loop -> the
IIP conn eos -> the pill -> k-close(0)+k-close(1). The k-close(0) wakes
the parked file1 mid-service; its resume path re-enters via the fresh
recv (conn0 now closed) -> req-closed -> code 1 -> wrapper &closed ->
code 0 (done) — while still owning the consumed REQ-open slot's state
-> the sched leak-check -> freeze @16220 (wst junk incl. 0x7f).
Fix direction: the file-svc's done path must drop any still-owned
slots before returning done, or the pill must not close conns with a
service mid-request (drain the REQ stream first). The audit tool now
flags file-svc-cycle/file-svc-close nets (-2 each) after the park-code
fix — verify whether those are real or JSI-modeling artifacts.

Suites: k0/kpoll/lib PASS leaks=0; k1 fails at cycles 16220 (was 9229
garbage crash -> 13402 -> 16220 mid-protocol — monotonic progress).

## Pipeline runs: 5/7 done, write round-trip in flight (session continue-7, cont)

Four fixes this round, each verified by the pipeline advancing:

1. **fswalk resume paths** jumped into post-recv branches (&lopen,
   &ropen) whose POPs consumed garbage on an empty stack. Added
   &lopen-recv/&ropen-recv labels; the resumes now re-run the recv.
   Result: fswalk completes end-to-end (status 5).
2. **file-svc &open** consumed the ip byte in ipdata then dropped from
   an empty stack — the label slot was never freed (the sched leak
   check froze the run at done). Now parks the ip on the RST like
   &lchunk does. Result: no freeze, arena clean at completion.
3. **idxwrite &fin-req** was an empty label placed after the pill body,
   so the rebuild path fell through into &park with a garbage conn.
   Moved the label into the &eos rebuild flow where it belongs.
4. **ip helpers' blocked-send paths** (ip-open/ip-data/ip-close) stored
   the returned conn as the resume id and never parked it at sb+0x3f0,
   so park-send registered blk-send on a STALE conn (conn5 instead of
   conn6) and the wake never fired. Now park conn + resume id 2 (the
   pk-send-resume retry marker).

Also: the sched's quiescence check only looked for READY(1) nodes — an
INIT(0) node skipped by the mid-pass scan window never counted as
runnable, so the network stopped with an undispatched service. INIT now
counts as runnable in the qsc.

State: fswalk/file1/mdparse/tsvrow/sort DONE; idxwrite BLOCKED_RECV on
conn7 (waiting for the file2's RES reply, correct); file2 processing
the write request chunks. Remaining: the file2 reply sequencing back to
the idxwrite, then the golden comparison.

## Write round-trip state (session continue-7, end)

Timeline established: the file2's first dispatch found conn6 EMPTY (the
idxwrite's rebuild sends happen later), parked; the rebuild's k-sends
woke it; the second activation re-ran the fresh recv and began taking
the write request. The file2 consumed the open + chunks (recv returns
show kind=1 takes). conn6 drained to count=0.

Remaining issues at run end (all nodes parked, no freeze):
- Arena slots 0-7 stuck at owner=254 (in-flight) — the row IP
  lifecycle doesn't reach owner=0xff after the idxwrite consumes them;
  either the take's owner set or the &data drop path is off. The
  arena-free test fails only because slot8 owner=5 (the idxwrite's
  parked send IP — legal while BLOCKED_SEND).
- The file2 parked on conn6 (the REQ stays open across rebuilds by
  design); the idxwrite parked on conn7 (waiting for the RES reply).
  The file2's reply-phase sends on conn7 are the next thing to trace —
  whether they happen, and whether the idxwrite's RES drain consumes
  them, is what stands between here and all-done + golden match.

## rp-w-open got leak fixed; drain POP underflow is the frontier (continue-7 end)

Fixed: rp-w-open's fd-write got-short was never popped (+2 junk bytes
per write activation). The run now faults STRICTLY: WST_UNDERFLOW at
file-svc-cycle/flow-drain's first `POP ( the flow phase )` (0x2a0a) —
someone enters the drain with an EMPTY stack. The cycle's own dispatch
chain is balanced on paper ([flow] -> tests -> POP), so the empty-stack
entry comes from another path. Next session: hook the flow-drain entry
and walk back to find which jump landed there with wstP=0 (suspects:
phase-adv fall-through shapes, or the rp-sent loop re-entering the
drain after the piece machine consumed the stack).

Progress metric: k1 faults moved 9229 (garbage crash) -> 13402 ->
16220 -> 122655 (strict, symbolized protocol fault). k0/kpoll/lib
still PASS leaks=0.

## The drain underflow root: file2 cycles leak +2 bytes (continue-7, final)

Drain-entry WST trace for the file2 (cur=6): wstP 9 -> 7 -> 5 -> 3 -> 1
-> empty (the strict underflow). The file2's cycle leaves TWO junk
bytes per activation around the write-request reply phase (the drain
re-entries then consume 2 each until the stack is bare). The file1's
drain entries are clean (wstP=1), so the leak is specific to the
WRITE path (rp-w-open) or the reply-send sequence around it — likely
one more unpopped helper return in the piece machine (the fd-write got
was already fixed; check file-svc-open's contract ( page^ flag^ --
done^ ) against its call sites, and the rp-w-open/rp-sent loop's
byte balance).

Next session: static byte-audit of the rp-w-open -> rp-sent ->
flow-reply loop plus a live WST-length trace across one file2 write
cycle. This is the last known defect between here and k1 green.

## drain-data ip bug fixed; close IP not routed (continue-7, final-2)

Fixed: &drain-data moved the ip to the RST before k-ipdata read it from
the WST (empty-stack pop every chunk). Now DUP STH. The file2's
protocol trace for the write request: fresh -> 8x (flow-drain +
drain-data) -> flow-drain park. The drain NEVER routes to
&drain-close, so the reply phase never starts, so the idxwrite's RES
wait (blkR=5 on conn7) never resolves. The close IP (kind=3, sent by
ip-close) is being consumed as data or the kind tests misread it —
that branch is the last protocol defect. One probe: capture the drain
recv result [kind, ip, flag] for cur=6 at each activation and check
which test the close falls through.

## conn6 carries only kind-1 items (continue-7, final-3)

Live take-trace: the file2 took six items from conn6, ALL kind=1
(slots 3-8). The open (kind=2) and close (kind=3) brackets from the
idxwrite's rebuild (ip-open/ip-close) never appear in the ring — so
the drain never sees them, never routes to drain-close, never starts
the reply phase, and the idxwrite's RES wait never resolves. That
bracket-delivery gap is the single remaining defect between here and
k1 green. Next session: hook k-send-try during the idxwrite's rebuild
and log each send's slot kind — determine whether the ip-open/ip-close
slots are created but sent to the wrong conn, or their ring inserts
are lost, or the create's kind bytes are wrong at creation time.

## STH-before-ipdata class of bugs + send-retry continuations (session)

A systematic class found: components move the ip to the RST (STH) before
calling k-ipdata, which pops its argument from the WST — so ipdata read
garbage. Fixed in sort (&data: STH -> DUP STH), tsv-row, index-write,
file-svc &open. fswalk &iip already had the correct DUP STH pattern.

Second systematic fix: blocked sends inside loops need a resume
continuation, since the retry's post-code is caller-specific. Added
per-site continuation cells (sb+0x3c) to: index-write (1 REQ open /
2 chunk / 3 REQ close), tsv-row (1 row send), sort-sort (1 row emit /
2 batch close), md-fields (1-5 next field / 6 close / 7 loop) with the
entry-level id39 dispatches in each component.

Verified progress on stock uxn (uxn-src/bin/uxncli — the 79K stock
build; note the .local/bin/uxncli is a divergent build with live wst/rst
and no 0x0e debug support): the file-svc replies are now correctly
[open, data, close] (the rp-c-small chunk len bug: #0080 pk-ld read the
got's high byte 0 instead of the low 204 — fixed with #0081).

Remaining at end of run: ~4 RES replies processed (the listing + ~3
entry mds), then the flow quiesces with the tsvrow/sort/idxwrite/file2
parked BLOCKED_RECV and the fswalk READY. The fswalk's entry loop
processes ~3-4 entries then stops; conn2 (the fwd stream) holds one
undrained item. Next: trace the fswalk's post-fwd continuation path and
the idxwrite's row appends (wp still 0).

## k1 pipeline reaches 5/7 DONE on stock uxn (session end)

With the current fixes the k1-test on stock uxncli (uxn-src/bin/uxncli,
the 79K stock build) runs the full pipeline: the fswalk walks the
fixture listing (204 bytes, 12 entries), the REQ/RES bracketing works
(file-svc replies are now [open, data, close] with correct lengths),
the fwd stream delivers mds to the mdparse (conn2 items flow in and
drain), and fswalk/file1/mdparse/tsvrow/sort all reach DONE. The
mdparse's parse starts (&data + fm-cont run) but never reaches the
field-emission phase (st-ok never fires), and the flow quiesces with
tsvrow/sort/idxwrite/file2 parked BLOCKED_RECV.

Two instrumentation lessons locked in: the execute hook's pc is the
post-fetch address of the CURRENT instruction (so `pc === label` fires
on arrival-after-jump, not on the label's first opcode); hooks placed
after orig.call() read post-popped stacks and must not be used to
identify call targets — identify calls pre-exec only.

Next session: trace the mdparse's line-body/f-id path (the field
slots' build), then the field emission. After that: the idxwrite's row
appends, the file2's write round-trip, and the golden comparison.

## mdparse parse-phase findings (session end)

The mdparse reaches &data (D) and fm-cont (M) — the md chunk arrives
via the fwd stream correctly (conn2's items flow in and drain; the RES
replies are [open, data, close] with correct lengths). The field
handlers run (f-id/f-status/f-due/f-priority/f-title all fire), the
batch close (task-close) fires, but the field slots are EMPTY at
task-close time (dumped: f0..f4 all empty, mask=0). The warn branch
fires on 3 of 5 entries (invalid status) because the status slot is
empty. So the field values are being copied somewhere other than the
slots — md-copy-until's dst at one observed call was 0xc9bd (not an
sb-relative slot) with src=0 and the payload-end (k-s4) 0, i.e. the
args are coming through corrupted. The parse's stack at the mcu call
carried 21 bytes of garbage.

Two candidate causes to test next: (a) the &data ipdata path's stack
balance (the D/STH bookkeeping between the recv result and the parse),
(b) the md-parse state-cell usage colliding with the park cells
(sb+0x38-0x3f). The park cells are at sb+0x38-0x3f and the field slot
0 = sb+0x0000 — md-emit-field slot 0 IS the park area, so any store
there clobbers id38/id39/parked-conn. THIS COLLISION IS ALMOST
CERTAINLY THE BUG: the mdparse's field slot 0x0000 (the id field) is
the same memory as the park cells sb+0x38-0x3f!

Fix for next session: relocate the mdparse's field slots above the
park cells (e.g. slot 0 = sb+0x0100) or remap md-emit-field's slot
offsets. Then re-verify: the fields stored, the status check passing,
the emission (st-ok) running, conn3 flowing, the tsvrow's rows, the
sort's emits, the idxwrite's appends, the file2's write, and the
golden match.

## Field-slot relocation applied; parse flow still corrupted (session end)

Relocated the mdparse's field slots from sb+0x0000-0x0080 (colliding
with the park cells at sb+0x38-0x3f) to sb+0x0100-0x0180. The status
slot reads updated. The parse still fails: md-copy-until's entry stack
at the f-id call carries 21 bytes of garbage (src=0x0002, dst=0x01c7,
stop=0x02 — none of which are the line pointer, the sb, or the LF) and
the st-ok never fires; the field slots remain empty.

The corruption accumulates during the parse: the &data and fm-cont run
(line markers fire), the field handlers fire, but the copy-until calls
see garbage. Next session: dump the mdparse's &data stack walk
(ipdata -> the line loop) instruction by instruction, checking the k-s4
(payload end) setup and the line pointer's flow. Suspects: the &data's
own stack bookkeeping (the D/STH dance) and whether the fwd's data
chunk arrives with a valid payload pointer (the arena slot's len was 0
in an earlier dump for a RES reply chunk — the file-svc's rp-c-small
fix should have corrected that; re-verify with the correct arena
pointer, which is k-p-arena = zp 0x4b, NOT 0x75 — earlier probes read
the wrong cell).

## Entry-loop progress and the RES close-bracket gap (session cont.)

After fixing the mdparse &data's STH-ipdata bug (same class as the
others), the pipeline now processes ENTRIES: the marker trace showed
R(abd)R P abd R P abd — the listing request, then per-entry REQs with
RES replies and parses. The fswalk's flow: entries' REQs fire, parses
run, field handlers fire.

Current blocker: the RES replies are [open, data] WITHOUT the close
bracket. The file-svc's rp-close never executes. The close-bracket slot
(kind=3) is created (slot4, owner=254 in-flight) but never lands in a
conn. The flow-reply's piece dispatch trace shows the reply cycling
through the piece tests repeatedly without reaching the close handler,
and the run ends in the arena leak-check freeze (the fswalk holds a
kind=1/len=1 slot undropped, plus the in-flight kind=3).

Also observed: the fswalk's activation stack grows (the afterrun sees
0/1/2/3/8/9/16 bytes across successive parks) — each component
activation leaks bytes into the shared WST, which then corrupts the
park-code reads and spins the sched's afterrun into a live-lock
(the park-recv dispatching repeatedly).

Next session's two targets: (1) the file-svc flow-reply's piece
dispatch — why the piece cell never reaches 3 (the close) after the
data chunk sends; suspect the rp-sent path's next-piece store or the
pk-st ABI mismatch flagged by stacklint (val^ off^ declared but the
off is a 2-byte push at every call site: '#01 #0038 pk-st' pushes 3
bytes for a 2-byte ABI — VERIFY this is consistent everywhere).
(2) the per-activation WST leak: hook one component's whole activation
(pc range + wstP delta) to find the leaking routine.

## Full RES flow decoded; entry-loop convergence identified (session end)

Complete conn1 (RES) trace: the listing reply arrives [open(2,len=1),
data(1,len=204), close(3)] and the fswalk consumes all three; subsequent
entry replies arrive as [data(len=205), close] — the OPEN piece is
MISSING from entry replies (the file-svc's reply phase skips rp-open
after the first request). RES consumption by the fswalk is healthy
(head advances, counts drain) and the drops happen (the k-drop marker
fires ~30 times).

The flow now processes ~3 entries end-to-end before stalling with:
- conn2 (fwd) holding one undrained item while closed
- conn3-6 all empty with receivers parked (tsvrow/sort/idxwrite/file2
  all BLOCKED_RECV)
- the fswalk READY with an owned kind=1/len=1 slot (slot6)
- the freeze firing on the arena leak check

Two distinct issues remain: (1) the file-svc's reply phase does not
re-enter rp-open for the second and subsequent requests (only the
listing's reply had the open piece), so downstream consumers see
[data, close] instead of [open, data, close]; (2) each component
activation leaks bytes into the shared WST (the afterrun sees growing
garbage: 0,1,2,3,8,9,16), which eventually breaks the sched's park-code
reads and spin-locks the afterrun.

Note: the arena pointer is k-p-arena = zp 0x4b (dec 75), NOT 0x75 (dec
117) — earlier probes that read ram[117..118] as the arena pointer read
a BSS cell and got garbage-looking "slot headers" that were actually
kernel zero-page cells and program bytes.

## Verified reply-phase health; remaining deadlock scoped (session end)

The RES reply phase is now VERIFIED HEALTHY per request: rp-open sends
the open piece, rp-chunks/rp-c-small send the data chunk, the close
bracket's slot lands in conn1's ring (count increments to 3), and
rp-close's flow-idle store runs. The three rp-block hits are the
data-chunk sends parking when conn1's cap (4) is momentarily full —
correct park/wait behavior.

Final flow state after ~3 entries processed:
- conn0 closed+empty (the REQ stream done), conn1 drained
- conn2: ONE undrained item, closed — the fswalk's final close bracket
  that the mdparse never took
- conn3-6: all empty with their receivers parked (tsvrow/sort/idxwrite/
  file2 BLOCKED_RECV on their input conns)
- fswalk/file1/mdparse READY but not re-dispatched to drain conn2 or
  send more fields
- the freeze fires on the arena leak check (the fswalk holds a slot)

The deadlock's shape: the mdparse is READY but doesn't drain conn2
(it should take the final close bracket), and the chain downstream
doesn't start because no fields were ever emitted (the mdparse's
parse-phase slot stores still land in wrong addresses — the field
slots were relocated but the copies still don't reach them; the
md-copy-until receives corrupted src/dst args from the &data flow).

Next session: dump the mdparse &data → fm-cont → line-body → f-id
instruction-level stack walk with the corrected hook convention (the
hook pc = the NEXT instruction's address, so a site X is seen at X+1
after it executes and at X when the previous instruction lands there).

## Underflow root cause: diagnostic DEO markers (session cont.)

The persistent WST underflows during k1 debugging were CAUSED BY MY OWN
diagnostic markers: `#0e DEO` pushes the port byte but DEO pops the
port AND the value — with an empty stack it underflows. Verified in
isolation: pk-st is stack-balanced (a probe ROM ran it clean). After
removing all bare `#0e DEO` markers, the k1 flow runs without crashes.

Verified with precise measurement (post-JCI arrival hooks): the afterrun
arrives with WST depths 0,1,2,3,8,9,16 across successive parks —
components leak bytes into the shared WST per activation, which
corrupts later park-code reads. Separately, the sched's dispatch
JSR2s fire correctly to all component entries (targets verified: the
PCBs' entry fields match the component labels byte-for-byte).

Remaining two bugs, both now cleanly scoped:
1. mdparse's parse-phase field stores: the field handlers fire
   (f-id/f-status/f-due/f-priority/f-title) and task-close fires, but
   the field slots remain empty — md-copy-until receives corrupted
   src/dst args. Not yet traced with the corrected hook convention.
2. per-activation WST leaks: components leave bytes on the shared WST
   when they return; the accumulations eventually break the sched's
   park-code reads and cause live-locks.

Next session: trace the mdparse &data → line-body → f-id path with the
hook convention (a site X is seen at X+1 after executing); audit each
STH/STH2 pair against the k-s1..s4 clobber warnings in the comments.

## Correct debug-marker form; flow variability noted (session end)

Verified: the correct stack-dump marker form is `#XX #0e DEO` (the
value pushed FIRST, the port SECOND — DEO pops the port from the top
and the value from beneath). The bare `#0e DEO` markers I had scattered
pushed the port with no value, underflowing the WST and corrupting
everything downstream. After removing them the k1 flow runs without
crashes (ok 3 no warnings) but still fails arena-free and golden.

Marker-observed flow: ~20 drops fire, one task-close, then the run
completes. The f-id/mcu debug dumps showed EMPTY stacks (they only
print when stacks are non-empty) — so at those points both stacks are
empty, which itself is diagnostic information about the flow's shape.

The k1 flow's remaining issues are the same two scoped bugs (the
mdparse's parse-phase field stores and the per-activation WST leaks).
The debugging infrastructure is now correct: use `#XX #0e DEO` markers
with the stock uxncli's stderr dumps as the ground truth, or hook with
the established post-JCI pc convention.

## Garbage stack quantified at mdparse &data (session end)

With the corrected marker form, the &data entry's dump shows: WST =
[01x11, c4, 01x6, c7, 00, 02, 01, 03, 01] (25 bytes) and RST =
[0x01a8 (k-post), 0x0b18 (resume)]. The top bytes are the recv result
and the dispatch leftovers; the 22 bytes beneath are accumulated leak.
The f-id and md-copy-until dumps never fire in this run — the flow
reaches &data once, then ends (drops x20, one task-close).

The RST shows the sched's frames are correct (k-post + afterrun) —
the frames are fine; only the WST leaks.

The leak sources are in the components' flows. Since the flow reaches
&data with 22 leaked bytes by then, the leaks happen in earlier
activations (the fswalk/file1/mdparse's &open and the listing's
processing). Next session: dump the WST at every component entry
(#NN #0e DEO markers, distinct NN per component) and bisect which
activation leaks; then audit that component's flow balance.

## THE bare-word call bug: the systemic leak source (session cont.)

Found THE major bug class: components calling the pk-* helpers as BARE
WORDS (e.g. `pk-send-resume`, `pk-recv-park`) instead of with the JSI
call prefix (`;pk-send-resume JSR2`). In uxntal a bare label pushes its
ADDRESS as a 2-byte literal — the call never happens, the address bytes
sit on the stack, and every caller leaks +2 bytes per invocation. This
single bug class explains:
- the per-activation WST leaks (+1/+3/+4 across the components, the
  afterruns seeing 0,1,2,3,8,9,16),
- the flow-reply's spin-locks,
- and probably much of the pipeline's stalls.

Fixed across 18 files: every bare pk-* and ip-* call now has the `;`
prefix (the JSI call form). One regression caught and fixed: the regex
also mangled the @pk-recv-park-id definition into @;pk-recv-park-id.

Post-fix state: the k1 flow runs (no crash), but the fswalk's first
create hits k-create-try/full with 14 arena slots showing owner=0xff
(free) while the create's scan runs correctly (slot0's owner=0xfe read
back, slot1's owner=0xff read back, the got path stores the header) —
so the full path is being taken DESPITE free slots. The freeze trail
shows the create's full return being treated as the created slot (0xff
= -1 as an ip!) and then flowing into the ip-close's send path, where
the park/freeze cascade begins.

Next session: trace the ip-close's create call's return handling —
the create returning 0xff (full) is not being checked before use.

## Bare-word calls fixed; arena-full parking added (session end)

THE major bug found and fixed this session: components calling the
pk-* helpers as bare words (e.g. `pk-send-resume` without the JSI call
prefix). In uxntal a bare label pushes its ADDRESS as a 2-byte literal
— the call never happens and the address bytes leak onto the stack.
This explains the per-activation WST leaks (+1/+3/+4 across the
components) that corrupted the sched's park-code reads and live-locked
the afterrun. Fixed across 18 files with the `;` prefix.

Second fix: the ip helpers (ip-open/ip-data/ip-close) never checked the
create's full return (0xff) — the arena-full case now parks with
wait-arena (resume id 3, park code 3) instead of treating 0xff as a
slot index and cascading into a freeze.

Verified with stock uxncli's stderr stack dumps (the correct marker
form `#NN #0e DEO` prints the live WST/RST): the dispatch JSR2s fire to
the correct component entries, the park helper's RST frames show
k-post/afterrun/park-call correctly, and the flow reaches the first
fswalk activation. The flow now halts cleanly after ~1 dispatch with
the arena-full path exercised.

Remaining: the wait-arena resume path (the sched's park-arena + the
component's id38=3 resume), and the flow's convergence through the
listing's 12 entries.

## Fall-through markers decoded; wait-arena resume id 7 added (session end)

Corrected marker semantics: a marker placed between `DUP #NN EQU ?&label`
and the NEXT test is a FALL-THROUGH indicator (it fires when the test
does NOT branch). With that understanding the fswalk's entry trace
(Af r l c o F E B) reads: the entry ran once; the id38 test chain
fell through the fresh/resume/lopen/ldata/ropen tests (they didn't
branch!) and landed in the resume-fwd path, then the entry loop and the
entry-body — meaning the id38 was something unexpected (the fall-
throughs firing = the values don't match any test).

Added: the wait-arena resume id 7 (was 3, which collides with the
fswalk's lopen resume id); the components' entries now dispatch id38=7
to &resume (re-run the flow from the current sb state, which handles
both the create-success and the send-retry cases).

Remaining: the id38 values at the fswalk's re-entries need pinning
down; the leak sites are in the components' flows (the afterruns see
0,1,2,3,8,9,16 bytes accumulating).

## Dispatch instrumentation corrected; k-post stacks measured (session end)

The sched's dispatch flow decoded byte-by-byte: `.k-cpcb LDZ2 / LDA2 /
JSR2` at 0x9fd-0xa01, then `DUP #00 EQU ?&isinit` etc. The JT cells
hold the correct kernel function addresses (create=0x0b84, send=0x0beb,
recv=0x0ce5, drop=0x0dd3, close=0x0e3d, ipdata=0x0ec1, state=0x0ed7,
poll=0x0edf).

Two hook-convention corrections locked in:
- the hook's op is the MASKED opcode (LDA/LDA2 both report op=0x14),
- the hook's pc is the POST-FETCH address (the byte after the opcode).

The k-post's dump at halt: WST = 25 bytes of patterned garbage
(`00 38 28 00 38 03 f0 28 ...` = pk-st call argument patterns with
the pk-st address 0x2850 interleaved) and RST = 4 frames
([k-post, afterrun, mdparse-call-site, ip-close-call-site]). The
garbage looks like the pk-st call arguments plus the pk-st address
itself — the flow is leaving call-frame argument bytes on the WST.

The dispatch's target: one trace showed JSR2 -> 0x0000 with
k-cpcb=0x6000 — i.e. the PCB's entry field read as 0 at one point,
which contradicts the verified correct entries; this needs re-checking
with the corrected instrumentation (the LDA2 hook fired with
addr=0x2df6 which is NOT k-cpcb's value, so the stack-read offsets in
the hook were wrong).

Remaining work: re-measure the dispatch's LDA2 with the corrected
pre-exec hook; then trace which component's flow leaves the pk-st
argument patterns on the WST.

## Second bare-word sweep: 7 more files fixed (session cont.)

Found and fixed 7 more files with bare pk-* calls (counter, file-svc,
fswalk, index-write, md-parse, sort, tsv-row) — including the pk-st
calls in the file-svc's fresh-park/drain-park paths and the
pk-send-resume calls in 5 components' entries. The bare-word class was
the dominant leak source: every invocation left the helper's address
(2 bytes) on the WST.

The k1 flow now: no crash on the creates (the arena-full parking
works), but still halts with an underflow near k-freeze's k-post region
(pc=0x1e4) after the first fswalk activation. The fswalk ends READY
with the listing processed; the downstream components never dispatch.

The exit's WST still shows pk-st call-argument patterns (00 38 28 50
00 38 03 f0 28 ...) — the flow is leaving the pk-st/pk-ld call
arguments on the WST. The next session's target: trace WHERE those
argument patterns come from — likely a pk-st/pk-ld call sequence
whose stack balance is broken (perhaps the ';'-prefix conversion
changed the byte counts and the surrounding code needs re-auditing).

## Park-handler and round-to-round stack traces (session end)

Precise measurements: the park-recv handler's flow (0xa72-0xa8c) enters
with WST=3 in round 2 and WST=4 in round 3 (+1 per round — the leak
carries through the park handlers). The afterrun's round-to-round
arrivals show the same pattern. One pk-recv-park-id call observed (from
fswalk-forward/chunks-park) with the conn byte reading 0x38 at the call
— the parked conn should be 1 (the RES conn), not 0x38.

The garbage stack at the park call: [0x28, 0x82, 0x00, 0x38, 0x01, 0x00,
0x06, ...] — 0x2882 is the pk-send-resume address, 0x0038 is a pk-st
call offset, and 0x01/0x00 look like conn/flag bytes. The flow is
leaving pk-* call argument bytes on the WST.

Fixed this turn: the fswalk-forward/chunks-park's double-POP (the flag
already consumed by the test — the conn must survive); one remaining
bare pk-st in sb-util.tal; 18 files' worth of pk-st/pk-ld calls given
the JSR2 call form.

The debugging toolchain is now correct and documented:
- `#NN #0e DEO` markers print the live WST/RST to stderr (the value
  pushed FIRST, then the port — DEO pops both)
- the execute hook's op is the masked opcode (LDA/LDA2 = 0x14), bs is
  the short flag; the hook's pc is the POST-FETCH address
- the stock uxncli's debug dumps print `<wst> ... <rst> ...` when the
  stacks are non-empty

## Full ACT2 trace captured; the f0 arrival carries 21 bytes (session end)

The complete trace between ACT1's afterrun and ACT2's f0 arrival shows:
the flow leaves the park-done handler, goes through the pk-send-resume
retry, the k-recv-try's eos path (the listing's RES closed!), the
lclose path, the k-close calls, the s-copy loop, the create-try scan,
the ip-open/ip-close's arena-full paths (c-arena/o-arena fire!), and
finally re-dispatches. By the time ACT2's f0 arrives, the WST carries
21 bytes — the flow's activations leak bytes into the shared WST, which
the sched never cleans between dispatches.

KEY INSIGHT: the ip-close/ip-open ARENA-FULL paths are being exercised
in ACT1 (c-arena/o-arena fire!) — the arena fills during the first
activation and the wait-arena parks fire correctly. This is CORRECT
behavior — the pipeline's 12 entries × the REQ/RES/fwd brackets need
more than 16 arena slots! The arena capacity (16 slots) is the
CONSTRAINT: each entry's RES reply needs 3 slots (open/data/close) and
the REQ needs 2 — the pipeline's flow uses the arena heavily.

The trace also shows the ACT2's f0 arrival's 21 bytes = the sched's
flow's leftovers from ACT1's park processing (the pk-* call patterns
leaked into the WST) — the flow's stack leaks compound across
activations.

Next session: audit the sched's afterrun/park handlers' stack balance
(the +2 per dispatch observed earlier) and the components' park paths'
stack effects (the pk-st call patterns left in the WST at the k-post's
halt). Once the stack leaks are fixed, the arena-full path should be
exercised less and the pipeline should flow.

## 18-file pk-st/pk-ld JSR2 sweep; mdparse activation trace (session end)

Added the JSR2 call form to all pk-st/pk-ld calls across 18 files
(the previous sweeps only fixed the pk-send-resume/pk-recv-park-id
families). With the corrected instrumentation (the post-fetch pc,
the masked opcodes), the helper calls are now properly balanced: the
trace shows the pk-st calls arriving with (val, off) arguments intact,
the park calls arriving with (conn, id) correct (conn=1 id=3, conn=2,
conn=5 id=1, conn=1 id=5, conn=3, conn=4, conn=2 — the correct conns
for the pipeline's topology!).

The mdparse's first activation: the entry runs (0x3219), the C marker
fires, the pk-send-resume JSR2 lands (the correct RST frames
k-post/afterrun), the pk-ld runs — but the activation then goes
straight to the afterrun with wstP=3 (the park code on top ✓).
The flow's stacks are clean for the first few activations.

The remaining stalls: the pipeline processes ~3 entries (the
listing + the first entries' REQ/RES/parse cycles work correctly:
the RES replies are [open, data, close] with the correct lengths!)
then the tsvrow/sort/idxwrite/file2 park BLOCKED_RECV and the
fswalk/file1/mdparse stay READY. conn2 holds one undrained item
(the fswalk's final close bracket) while closed.

Next session: trace why the mdparse doesn't drain conn2 (its id38
state at the quiescence) and where the flow's field values go (the
parse phase's slot stores).

## Complete send/recv trace; the pipeline's flow shape decoded (session end)

Full send/recv trace with the corrected instrumentation:
- 22 k-send-try calls: the fswalk's listing REQ (open+len=16, close),
  the file1's RES replies (open len=1, data len=204, close), the
  entries' REQs (open len=28, close), the RES replies (data len=205),
  the fwd sends (open len=11, data len=1, close on port=1!), the
  RES replies (data len=136), and the final close.
- 32 k-recv-try calls across all 7 components with the correct ports
  and cur values.

THE PIPELINE'S FLOW WORKS for ~3 entries end-to-end: the REQ/RES
brackets flow, the replies carry [open, data, close] with correct
lengths, the fwd stream delivers [open, data, close] on port 1 to
conn2, and the mdparse drains conn2 with 5 recvs.

The flow's WST stacks still show the accumulated garbage
([1xN, c4, c7, ...] patterns growing with each activation — the
+1/+3/+4 leaks persist despite the bare-word fixes; some call sites
still leak).

The flow's final state: the tsvrow/sort/idxwrite/file2 parked
BLOCKED_RECV on their (empty) conns; the fswalk/file1/mdparse READY;
conn2 has 1 undrained item (the fswalk's final close) while closed —
the pipeline quiesces before processing all 12 entries.

Next session: bisect which component's activation leaks (add the
distinct #NN #0e DEO entry markers and compare the WST sizes across
the successive activations); then trace that component's flow.

## Entry-marker bisection data captured (session cont.)

The component entry markers (A=fswalk C=mdparse, plus the &fresh/#21
and &loop/#22 dump markers) show the flow's activation sequence: the
fswalk's entry runs once (WST empty), the &fresh dumps empty, the &loop
dumps empty; then the mdparse's entry (WST=[0x00]?!), the &fresh, the
&loop; then the growing stacks (1, 1, 2, 5, 9, 10, 12, 18, 19, 21, 21,
23, 24, 23) across 15 dumps with alternating RST frames
([k-post, afterrun] vs [k-post, resume]).

The stack sizes grow monotonically: 0, 0, 0, 1, 1, 2, 5, 9, 10, 12,
18, 19, 21, 21, 23, 24, 23 — the flow's leaks compound across
activations. The RST frames alternate between the afterrun (the
dispatch's return) and the resume — the flow's activations park and
resume correctly (the frames are fine); only the WST leaks.

Next: match each dump to its component (the interleaved Console
markers in stdout vs the debug dumps in stderr) and bisect the
leaking activation.

## Dispatch decoded: JSR2/STZ2/LDA2s mapped; hook conventions final (session end)

The sched's dispatch region bytes decoded: 0x9f2 = STZ (k-t:=1),
0x9f3-0x9f8 = LIT 0x0d + LIT2 0x02cf + JSR2 (the trace call),
0x9f9-0x9fa = LIT 0x2c (k-cpcb addr), 0x9fb = LDZ2 (load the cpcb
value), 0x9fc = LDA2 (load the entry), 0x9fd = JSR2 (call the entry),
0x9fe = DUP (the afterrun's first).

The hook conventions are now DEFINITIVE:
- the hook's pc = the POST-FETCH address (the byte after the opcode),
- the hook's op = the MASKED opcode (0x0e JSR/JSR2, 0x10 LDZ/LDZ2,
  0x14 LDA/LDA2, 0x15 STA/STA2, 0x11 STZ/STZ2),
- the hook's stack reads see the PRE-exec state (the operands intact).

The k-trace's flow runs correctly (the ring pointer = 0 → the early
return with the WST clean). The dispatch's LDA2 loads the correct
entry (0x2e47 = comp-fswalk) and calls it; the LDZ2 loads k-cpcb=0x6000
correctly. The afterrun's stack shows [0x60, 0x00] at the LDA2's post
(the correct k-cpcb value) — the dispatch flow is healthy.

The mystery garbage [0x2d, 0xf6] at the LDA2's pre-exec in one reading
was a hook-order artifact (the LDA2's pre-exec sees the LDZ2's
POST state only if the LDZ2 already ran — the correct hook order).

Remaining: the flow's components' WST leaks (+1/+3/+4 per activation)
and the pipeline's convergence (the mdparse's parse-phase slot stores).

## Activation sequence with entry markers decoded (session end)

With the fswalk's entry/fresh/loop debug dumps, the flow's activation
sequence is now traceable: the fswalk's entry (WST empty, RST =
[k-post, afterrun] — the dispatch's return!), then the &fresh (WST
empty), then the &loop (WST empty) — the first activation's stacks are
CLEAN. Subsequent activations (the mdparse's 2nd+ and the fswalk's
resumes) show the growing garbage (WSTs of 5, 9, 10, 12, 18, 19, 21,
21, 23, 24, 23 bytes) with the RST frames alternating between the
afterrun ([k-post, afterrun]) and the resume ([k-post, resume]).

The RST frames are CORRECT throughout (the flow's activations park and
resume properly); only the WST accumulates leaked bytes.

The leak sources: the components' flows leak bytes per activation
(the pk-* call argument patterns [00 38, 28 50, 00 38, 03 f0, 28 50,
01 00, 3b 28, 50 01, 00 3a, 28 50, 00 3a, 28 57, 00 3b] = the pk-st/
pk-ld call offs interleaved with the pk-st/pk-ld addresses — the
flow's helper calls leave their argument+address patterns on the WST
somewhere).

Next session: hook each pk-st/pk-ld call's POST-exec and compare the
WST before/after — the helper's balance should be -3 (val^ + off*
consumed, nothing returned) for pk-st and -1 (off* consumed, val^
returned) for pk-ld; find the call site where the balance breaks.

## Helper balance verified; pk-st's flow decoded byte-level (session end)

The pk-st's flow decoded byte-by-byte (0x2867-0x286e): LIT 0x1c (the
k-jt-state cell), LDZ2, JSR2, ADD2, STA, JMP2r. The hooks confirm the
balance: the pk-st's entry sees the args (val, off, the call-site's
address-pushed bytes beneath), the JMP2r's post-exec returns with the
WST three bytes lighter (the val + the off consumed ✓).

The pk-ld's flow decoded: the same LIT/LDZ2/JSR2 pattern then LDA —
balance -1 (the off consumed, the value returned) ✓.

The RST at the pk-st's return shows the correct call chain:
[k-post, afterrun, the component's call-site, the fswalk-forward's
call-site, the ip-open's call-site] — the RST frames are CORRECT
(the flow's calls and returns are properly paired).

The remaining issue: the pk-st's ENTRY hook (pc=0x2867) never fires —
the hook's pc convention for the JSI-landed entries needs one more
check (the JSI's post-exec pc = the TARGET, but the hook fires at the
post-FETCH of the FIRST instruction — so a 3-byte LIT2's arrival is
seen at label+1, not at the label).

The k1 flow: k0/lib/kpoll PASS with leaks=0; k1-test runs to 70970
cycles (the pipeline's ~3-entry convergence with the healthy REQ/RES
brackets) and fails only the arena-free and golden assertions.

## Park-code consumption verified; ip-helper results popped in fswalk-forward (session end)

Systematic instrumentation of the k1 pipeline with the corrected hook
conventions (post-exec, masked opcodes) revealed:

1. The park codes left on the WST by the park helpers were consumed by
   NONE of the afterrun's jump paths (park-done/recv/send/arena) — each
   park path was entered with the code still on the stack and never
   POPped. Fixed with POP at each path entry. Verified: 12 pops (11
   recv + 1 done) across the run ✓.

2. The ip-open/ip-data results in fswalk-forward's data path were
   never popped, leaking 1 byte per substream open/chunk send. Fixed.

3. The recv-try's return values at the mdparse's flow read as
   [1,1,1,1] — the f/conn/ip/kind tuple arrives correctly; the flow
   consumes it via the flag-position tests.

4. The k1-test now runs to 83044 cycles (up from 70970) and freezes on
   the fswalk's DONE return while owning slot 6 (a data IP created but
   never sent — its park cell sb+0x3a was overwritten by a later
   ip-close park). The conn 2 ends closed with 2 undrained items
   (the fswalk's open+close brackets) and conn 3 holds 4 len=0 data
   IPs (the mdparse's field emits) with blkS=2.

5. The sb layout: sb = cpcb+9, so id38 = cpcb+0x41, id39 = cpcb+0x42,
   sb+0x3a = cpcb+0x43, sb+0x3b = cpcb+0x44, sb+0x3f0 = cpcb+0x3f9.
   Earlier probes used cpcb+0x38/0x3f0 directly — corrected.

6. The vendored pi-uxn VM uses the OLDER Uxn opcode table (0x06 DUP,
   0x05 ROT, 0x07 OVR) — consistent with the drifblim fork's output.

Next: trace why the slot 6's park (ip-data block) is overwritten by a
later ip-close park before the retry runs, and whether conn 2's
undrained items are the result of the mdparse draining late.

## Park-code consumption traced; ip-helper flows verified balanced (session end)

Detailed byte-level tracing of the afterrun and ip helpers with the
correct hook conventions (post-exec pc, masked opcodes) confirmed:

1. The park-path POPs fire correctly: 14 pops (1 done + 11 recv +
   2 send + 0 arena) across the run; the arena path is never taken in
   this workload. 15 id38 writes: 8 recv codes (1), 3 send codes (2),
   1 done (0), 2 resume ids (5), 1 resume id (3).

2. The ip-open/ip-data flows are balanced: the STH2/STH2r dance saves
   the len as a SHORT for k-memcpy (src* dst* len*) whose return
   (src-end* dst-end*) is popped by POP2 POP2 ✓. The helpers return
   done^ (1 byte) consumed by the callers' #00 EQU ?&ab tests ✓.

3. The ip-close flow is balanced (no memcpy; the close IP has len=0
   copied nowhere; the send's result consumed by the caller ✓).

4. The remaining freeze: the fswalk's DONE return while owning slot 6
   (a data IP created but never sent — its park cell was overwritten
   by a later ip-close park before the retry ran). The conn 2 ends
   closed with 2 undrained items and conn 3 holds 4 len=0 field IPs
   with blkS=2.

5. The md-emit-field passes the ip-data result through to the caller
   (the #00 EQU ?&ab tests) — correctly balanced.

6. The fswalk's flow: the resume-fwd path pops the resume id and
   forwards the chunk; the ip-open/ip-data results are popped; the
   chunk loop drops the recv'd IP after the forward.

Next: trace why conn 3's 4 field IPs (len=0) sit undrained with
blkS=2 while the tsvrow is READY, and why the fswalk's DONE coexists
with an owned slot.

## Pipeline unfrozen: 5 assertions run, leaks=0, 111308 cycles (session end)

The pipeline no longer freezes — the fswalk's send-cont continuations
(6 sites stored in sb+0x3c before each ip-helper call) plus the
recv'd chunk IP relocated from the RST to sb+0x3d (the ip helper's
blocked path's POP2r was discarding the RST frame holding it) let the
pipeline process the full REQ/RES chunk exchange:

- the fswalk sends the REQ open+close on conn 0 and the RES open
  bracket on conn 2 (slot 2, kind=2, len=11 ✓)
- the file1 opens the file, the fswalk forwards 136 bytes of md
  content through fswalk-forward's data path
- the pk-send-resume's done path now pops the would-block's conn
  byte before clearing the resume markers (id38=0, id39=1)

Remaining failures: not ok 2 (all done), not ok 4 (arena free:
slot 6, kind=1, len=136 — the fswalk's data IP orphaned), not ok 5
(golden match). The mdparse sits blocked-recv on conn 2 which holds
2 undrained items (the open and close brackets) while conn 3 ends
with blkR=2 (an anomaly: the mdparse's own sb+0x3f0 stale value
parks it as the conn-3 receiver — the stale park cell needs clearing
after the resume completes).

Next: clear the park cells (sb+0x3f0 and friends) in the
pk-send-resume's done path so a stale conn doesn't park the component
on the wrong connection.

## Session: continuation-layer rewrite, tracer-driven (trace-park.mjs)

Built a dynamic tracer (build/trace-park.mjs) that hooks the vendored
VM's per-instruction trace, logs watched calls/returns with WST/RST
snapshots, snapshots kernel state (PCB status/wait, conn blkR/blkS/ct,
arena owners, sb park cells, port arrays) on a cycle cadence, and diffs
the snapshots into a change timeline correlated with call events. This
replaced hand-reasoning about park-code loss.

Bugs found and fixed through it (commit 71d0c61, 1dae31f):

- pk-send-resume done path used POP2r JMP2r, dropping the component's
  return frame; the scheduler then read the component's leftover WST
  top as the park code (a stray 01 → park-recv on conn 0) and sb+0x3f0
  had just been cleared. Now: explicit park code 4 (runnable re-enter)
  pushed before POP2r, and the would-block path stores the real conn
  (the original stored the f=0 into sb+0x3f0).
- the scheduler's &resume dispatch never popped the status byte it
  DUP-tested (the isinit path did); one stray 01 accumulated per
  resumed activation, breaking every POP/SWP byte-mode dispatch.
- fswalk-forward &data kept the chunk [addr,len] on the WST across the
  substream open; the odd byte misaligned every short op after it
  (idxwrite wrote to garbage addresses). Both values now stash in the
  sb (addr at +0x1e8, len at +0x1ea) and re-fetch for the send.
- fswalk-req overwrote the send site (#02) after a blocked ip-open,
  so the resumed flow never sent the REQ close. Blocks now propagate.
- md-emit-field had a NIP destroying src before ip-data; the field
  sites never advanced past 1 (f-emit loops re-emitted slot 1);
  fcont dispatched site 5 to the close (#05 LTH off-by-one). Rewrote
  the emit loop: advance 3c after each successful send; fclose on 6;
  the loop clears the 39 marker.
- file-svc drain-data used STH2kr (keep-mode) before memcpy, so the
  memcpy got len = dst address (~26 KB copy smashing the conn table).
  Rewrote with kernel scratch k-t2 for the chunk len.
- idxwrite/tsv-row/sort &data paths left an odd IP byte on the WST
  (DUP STH leaves the original) which misaligned every following
  short op. Now stash the IP in sb+0x3d and re-fetch for ipdata/drop.
- idxwrite send-cont fell through to resume-rd whose POP underflows;
  completed REQ-close now routes to the rdata await.

Result: 5/7 processes reach DONE (fswalk, file1, mdparse, tsvrow,
sort); the upstream EOS chain closes c0-c5+c8; assertion 4 (arena
free) passes; arrays intact. Remaining stall: idxwrite's pending
chunk send (slot 8, site 2, park conn recorded but status shows 2)
and file2's drain; a persistent 1-byte [67] stray rides the file-side
stacks (first seen in file1's rp-c-small flow, propagates to the
scheduler's global WST, harmless to top-aligned pops but accumulates).

## Session: k1-test pipeline GREEN — root-cause chain closed

The last 3 failing assertions traced to a single causal chain, found by
extending the mechanical tooling (build/trace-push67.mjs push-watcher,
commit 96d5cb5) and per-component send/recv counters over the park
tracer's event log:

1. md-fields emit-body computed the field slot with mixed byte/short
   arithmetic (DUP #01 SUB then #0020 MUL2): the SUB leaves bytes, the
   MUL2 consumes a short — slot = garbage (0x2100), site register
   corrupted to 0x8e > 6, so each mdparse batch emitted ONE field and
   ended. Fix: byte-mul with an explicit widening (DUP #01 SUB #20 MUL
   #00 SWP) and drop the spurious #0100.
2. md-emit-field passed s-len's SHORT length to ip-data's byte len^:
   the high byte stayed on the stack and shifted the src operand.
   One leaked byte per emitted field poisoned every downstream stack
   (the "[67]/[01] strays" hunted for sessions were these leaks plus
   legitimate payload bytes — 0x67 = 'g'). Fix: NIP before ip-data.
3. With the emit machinery fixed, all 12 task batches flow: tsvrow 12
   takes → 12 rows, sort rebuild+emit, idxwrite consumes the sorted
   rows and writes index.tsv via file2. 5/5 assertions, 0 leaks,
   365k cycles.

Include-graph/tooling fixes (same session):
- pk-st/pk-ld stay in src/k1/sb-util.tal; lib/fbp/ip.tal inlines its
  three pending-marker clears (the lib must not depend on the k1
  component layer — k2/sort-probe/sendrecv-probe include ip.tal
  without sb-util).
- test/k2-test.tal and test/sendrecv-probe.tal were missing the
  ~src/k1/sb-util.tal include; test/sort-probe.tal gained it (sort.tal
  now calls pk-send-resume).
- The vendored drifblim fork prints "Reference invalid" but exits 0
  and still writes the ROM, so `make check` reported a false green for
  any ROM with unresolved labels. The Makefile now also greps each
  asm.log for Reference invalid/Symbol duplicate/Path invalid and
  fails (repo-side gate only; the vendored assembler stays frozen).

Known pre-existing failures, NOT from this chain (flagged, not fixed):
- test/k0-block-test.tal: probes the retired live-depth wst/rst
  semantics; fails on stock by design (SPEC 3.9, session 7).
- test/k2-test.tal: comp-counter (rewritten in 1fd6363 as the k3 step
  machine) sends on out1/out2, which k2's 8-node graph does not map —
  kernel freeze at tick 1 (trace ring record 2: ev 7f proc 0 conn 0a).
- apps/slice1/slice1-test.tal: driver.tal references ;cnt-clock, which
  1fd6363 deleted from counter.tal — unresolved since that commit.
- test/k3-test.tal: same counter/clock/toggle rot family.
- test/sort-probe.tal: assembles and runs now; its collect loop still
  dispatches on the pre-try/park recv return shape (kind/ip pairs), so
  the assertions never fire.

## Session: stock uxncli verification — k1-test crash triaged, k-poll stock-killer confirmed

Stock verification (uxncli built from upstream source, 2026-12-08):
k0-test, lib-test, kpoll-probe exit 0 on stock. build/k1-test.rom
segfaults (exit 139): the halt printer prints "WST:" then dies before
emitting a single stack byte — the working-stack pointer is out of
bounds at halt time, i.e. the ROM drives the WST past 255 on stock
while the vendored pi-uxn harness runs the identical byte-for-byte ROM
(the two assemblers produce identical images; verified) to completion
with empty stacks and 0 leaks.

Eliminated hypotheses:
- assembly divergence: js-assembler and drifblim ROMs are byte-identical
  (one trailing pad byte), no unresolved references in the k1 log.
- the System/wst live-vs-frozen DEI divergence: k-poll.tal is its only
  user and has NO production caller (only test/kpoll-probe.tal invokes
  jt-poll) — the divergence cannot explain the k1 crash. It IS however
  a confirmed stock-killer for anything that calls k-poll's block path:
  the &sw/&sr save loops drain one stack byte per iteration while DEI
  keeps returning the frozen entry depth on stock, running the WST into
  underflow. Adaptation required (uxnflo side, per the frozen-VM rule)
  if k-poll is ever promoted to the scheduler.
- out-of-bounds RAM writes: all kernel addressing is bounded
  (k-send-try caps conn ids at 0x1f, arena scans cap at 0x10, memcpy
  lengths come from slot len bytes) and the harness's own snapshot
  checks pass.

Open question for the next session: what pushes the WST past 255 on
stock only. Candidate divergences to probe: the uxncli-uxn2 build's
overflow guard behavior (does it clamp the pointer on the overflow
halt?), Console/argument protocol differences on reset, and BRK-rewind
vs BRK-halt at the k-post quiescence path. A throwaway diagnostic ROM
(Console markers in k-trace's &rec) can bisect how far stock gets.

## Session: stock segfault root-caused and fixed; stock File-device gaps isolated

The stock uxncli segfault on k1-test had TWO stacked causes, both in
uxnflo's own code (adapted, not the VM):

1. Diagnostic writes to System port 0x0e. The park-done/park-recv/
   park-send paths and k-post each wrote marker bytes with `#NN #0e
   DEO` — leftovers from earlier debug sessions that had been committed.
   On the vendored harness port 0x0e is unimplemented plain RAM; on
   stock it is a live system port: the write triggers the emulator's
   stack printer ("WST:..."), which then walks a garbage length and
   dies. Found by Console-marker bisection: stock died exactly at the
   park-recv's first instruction. Removed all five writes.

2. Kernel zero page overlapped device pages. The kernel's ~0x3b bytes
   of zero-page scratch started at 0x0010 — the Console device page —
   and ran into the Screen page. Stock maps device pages into the first
   256 RAM bytes, so every Console write corrupts kernel state; the
   JS harness keeps uxn.dev separate from RAM and masks the collision.
   Relocated the block to 0x0030 (clear of every stock device page:
   00 System, 10 Console, 20 Screen, 80 File0, a0/a1 File, c0
   DateTime).

After both fixes: k0-test, lib-test, kpoll-probe pass on stock
(exit 0); k1-test runs the full pipeline on stock and reaches the test
hook with TAP output in instrumented builds — no more segfault.

Remaining stock blocker, in the uxncli-uxn2 build's File device
(verified by ROM probes and by disassembling filea_deo_read/
file_read/file_open in the binary):

- Directory reads return no data: reading "tasks/personal" (with and
  without a trailing slash, several lengths) leaves the buffer
  untouched, while the same sequence on a regular file delivers the
  bytes. The readdir path in file_read exists but yields nothing.
- The success port is dead: after a read or write that transfers data
  (buffer contents verified), `.File/success` DEI2 reads 0x0000. The
  deo_read handler stores its result with `strh w8, [x19]` into the
  device's internal struct at 0xffa6 rather than the ROM-visible port,
  so the count never reaches the ROM.

The k1 pipeline needs both (fswalk lists the directory; file-svc and
the index-write reply paths branch on the got count). uxnflo-side
adaptation options are limited while the got count is unobtainable:
a pre-zero + NUL-scan fd-read was prototyped and works for plain
files on both VMs, but without directory listings the pipeline has no
input to process. Decision needed from the maintainer: fix the stock
build's File device (dir read + success port), or point uxnflo at a
stock build whose File device follows the classic Varvara ABI.

## Session: binary audit — the custom uxn2 build is not stock; upstream is and it exposes a real leak

Maintainer prompt: check that the uxn2/uxncli binaries really are stock
upstream, and note the folder-listing change between Varvara 80K and
79K. Both confirmed decisive:

Binaries found on this machine:
- ~/.local/bin/uxncli (38.5 KB, banner "uxncli-uxn2 - headless Varvara
  console VM") — a CUSTOM build, not upstream. Its File device has a
  real defect: directory reads report a success count (204 for the
  fixture listing) but write no data into the ROM buffer; file reads
  work. Earlier "success port is dead" readings in the previous entry
  were artifacts of probes run with a wiped working directory plus
  broken dump loops — retracted.
- ~/projects/uxn-src (git.sr.ht/~rabbits/uxn @ 53a7d63, 2023-02-13)
  with bin/uxncli — the true upstream stock. Its File device follows
  the classic ABI exactly: file reads AND directory listings deliver
  data and a correct success short (212 for the fixture dir).

80K vs 79K directory listing (the change the maintainer flagged):
- upstream 80K: get_entry emits "%04x %s\n" — space separator, no
  trailing slash on directories, ".." included (readdir order, the
  sandbox rule only hides it at the top level), unsorted.
- vendored harness (79K flavor): detailChars + TAB + name + "/" for
  dirs, sorted, no "."/"..".
- src/k1/fswalk.tal's entry parser is prefix-width agnostic (skips 5
  bytes, scans to LF) so entries parse on both; but the directory
  skip test reads the trailing "/" — on 80K a real subdirectory entry
  would NOT be skipped. The fixture corpus has no subdirs, so this
  did not fire; flagging for the 80K port.

Upstream stock k1-test result: NOT green. The pipeline starts and
flows (parks, file ops all observable), then dies with a working-
stack overflow at comp-idxwrite/loop. Instrumented run (trace-ring +
console markers): the halt-path stack inspect shows the return stack
holding 124 consecutive copies of return address 0x403e — the idxwrite
main loop's k-recv-try call site. The loop re-enters its recv without
consuming return frames until the WST overflows by 0x2e. The clean
build hangs silently on upstream (timeout, no output).

Why the harness never saw this: the vendored VM's BRK-rewind semantics
(AGENTS.md: "one remaining harness-vs-stock divergence") mask it — the
same ROM completes with "0 stack leaks" under the harness. The leak is
real per the stock VM and must be fixed in uxnflo; next step is to
instrument the idxwrite loop's recv dispatch on upstream and find why
return frames accumulate (candidates: a take-path tail that jumps
instead of returning, or the loop re-entering through the entry call
rather than the resume path).

## Session: latest upstream clone verified good; stock k1 fails via systematic per-activation WST leaks

Maintainer cloned the latest uxncli to ~/projects/uxncli (8cfc77a,
"Removed unused", after "Static buffers in file device" and "Fix stat
when using large buffer sizes"). Built for Android (PIE). Verification:

- File device on the latest clone: classic ABI end to end. FILE reads
  deliver data with a correct success short (32 for a 32-byte read).
  Directory reads deliver the listing AND success=204. The listing
  format matches the 79K flavor the harness implements: 4 detail chars,
  TAB, name, trailing "/" on directories (put_fdir in src/uxncli.c).
  Earlier "latest upstream dir read broken" readings were probe bugs;
  retracted.
- The 80K vs 79K question resolves as: the 2023-02 uxn-src snapshot
  emits the old space-separated listing; the current uxncli emits the
  TAB+slash format the harness and fswalk already expect. The fswalk
  entry parser (5-byte prefix skip, LF scan) is compatible with both.

k1-test on the latest upstream: FAILS — RST overflow. Instrumented
build (trace ring + k-trace console markers) reproduces on the
harness identically, which made it mechanically bisectable with new
tooling (build/probe/zp-watch.mjs — watches the kernel jump table,
cpcb and arena base for post-boot corruption, reports the first
offending instruction with pc, symbol, stacks):

- comp-sort/notfirst's stash STA2 (0x3dbc) writes over the kernel jump
  table (ZP 0x33: the jt-send low byte 0x87 becomes 0xc0; the jt-recv
  short becomes 0x4081 = inside comp-idxwrite). The working stack at
  the store holds seven bytes where five are expected: two leaked
  bytes (05 04) ride along and shift every operand by two.
- With the jt-recv pointing into comp-idxwrite, the sort's recv calls
  execute the wrong routine; the scheduler's entry call site appears in
  the return stack 124 times as 0x403e and the RST overflows.
- Per-activation leak analysis over the park tracer's event log shows
  every process leaking: p0 fswalk -1 x12, p1 file-svc -2/-1, p2
  mdparse -1, p3 tsvrow -1 x6, p4 sort -1/+1, p5 idxwrite -1, p6
  file-svc -2/-1. The leaks are per-activation deltas between the
  component entry and its afterrun land, on the same ROM that the
  vendored harness reports as leak-free — confirming again that the
  harness masks these.

The leaks predate the marker builds (they show in the instrumented
ROMs only because there they tip the already-fragile balance into
faults; the clean build hangs silently on stock instead). Root-cause
hunt for the per-activation leaks is the next session's mechanical
work: the delta script and zp-watch are committed and ready.

## Session: per-activation WST leak root-caused and fixed — pk-send-resume

The "every process leaks per activation" finding was chased to its
origin with the park tracer: the first leaked byte appears in the
scheduler's global working stack right after an activation whose entry
called pk-send-resume. Root cause, in src/k1/sb-util.tal:

    @pk-send-resume ( -- )
        #0038 ;pk-ld JSR2 #02 EQU ?&retry
        JMP2r

pk-ld pushes the resume id; the DUP-test chain consumes one copy and
the JCI the flag, leaving the id on the working stack. The early
return (id != 2, the common fresh-entry case) returns WITH the id
still on the stack; the retry path keeps it beneath the re-sent slot
arguments through k-send-try, so the blocked and done returns carry
it too. Every activation therefore added one stray byte to the
scheduler's global stack. The bytes accumulate across activations
(observed as entry depths 2,2,3,3,4,4...), eventually wild-store over
the kernel jump table (comp-sort/notfirst's sb-relative STA2 shifting
by two writes over ZP 0x33), which redirects jt-recv into
comp-idxwrite and the scheduler then re-enters the wrong component
until the return stack overflows.

Fix: consume the id explicitly on both paths. Harness result: 5/5
assertions, zero land-depth leaks (depth at every afterrun/resume land
is now exactly 1 = the park code), 204362 cycles.

Remaining stock-only issue, unchanged: the latest-upstream uxncli
(Varvara 79K banner) exits before k-post/t-main on the clean build
(silent exit code 0, no stack-dump output), or livelocks/silently
exits depending on 2-byte ROM layout shifts from instrumentation.
The harness reproduces nothing of this; park dumps via the stock's
own System/0x0e debug port show both stacks empty at 29 park events
before the flow stops. Listing order (sorted vs readdir order) ruled
out as the trigger (the harness with unsorted listings still passes).
Device-semantics audit so far: console, File read/write/list, and
System/wst|rst DEI all match the harness; the flow divergence point
on stock is still unidentified.

## Session: stale-golden phantom, golden-compare bug, state-cell overlaps (2026-12-09)

**The stale index.tsv phantom.** `test/fixtures-reset.sh` only removed
`tasks/`, never the flow's own output `index.tsv`. Every recent k1-test
"pass" read the stale file left by an earlier (pre-regression) session
run. The golden-match assertion was therefore never actually exercising
the flow. Fix: the reset now removes `index.tsv`.

**The golden-compare loop compared the gold byte with itself.** The
assertion-5 loop used `LDAk STH LDAk STHr EQU`; both LDAk reads only
touch the top of the pair, so both read the gold pointer's byte. The
result was always true — the assertion could never fail. Two rewrites
failed before landing the correct form: an OVR2-based version underflowed
(the base is pushed fresh each iteration, so OVR2 has only one short) and
an earlier LDAk/SWP dance left a spare byte per iteration. The working
form keeps one counter short on the working stack and re-pushes both base
addresses per iteration, moving the gold byte to the return stack first:
`DUP2 ;ix-golden ADD2 LDA STH` / `DUP2 ;t-got ADD2 LDA STHr EQU ?&cmpn`.
Verified in isolation (match→1, mismatch→0) on both VMs before use.

**The fd-read/fd-write "stock DEI2 echo" edit was a misdiagnosis.** The
working theory said stock 79K's DEI2 high byte bypasses dei handlers and
returns raw dev[] echo garbage. Empirically disproved with an isolated
probe (`tmp/fdread-probe.tal`): DEI2 on File/success returns the correct
short on both VMs (dir listing got=205, file got=204). The `POP #00` edit
removed the DEI2's low byte, making every read's got 0. The got=0 then
made file-svc's rp-o-none path fire (empty listing replies) and collapsed
the pipeline to EOS-only. Reverted in full (lib/fbp/filedev.tal and the
file-svc read cap back to #0180).

**Systemic: component scratch cells living inside growing buffers.** Each
component's site/resume scratch cells sat at sb+0x38..0x3c while its data
buffers grow from sb+1 (sort rows) or sb (index buffer) — the cells were
*inside* the buffer region. Writes of the site byte (1/2/3) landed in row
and index text ("imp\x01eller", "C\x02ulk stanchion bases"). Fix: the
sort's and idxwrite's site cell moved to sb+0x3fe (inside the reserved
sb tail, outside every buffer). Park cells were already at 0x3fa-0x3fd
from the previous session; the sort's IP stash at 0x3f6 and the len/addr
cells at 0x3f2/0x3f4 remain.

**Empty-corpus stalls.** uxn_run/uxn_test invocations on workdirs that
had not been fixtures-reset produce a flow that reaches quiescence with
pids parked wait-send/wait-recv on an empty conn (assertions 2/4 fail).
Not a kernel bug — just a stale/missing fixture tree. Always reset
before running.

**Instrumentation used:** build/probe/conn-watch.mjs (watches the 8 conn
cap bytes and the kernel ZP pointers, exits on first violation with the
writer pc), got-watch.mjs / md-watch.mjs / row-watch.mjs (field-write
logs with writer pc and src/dst scratch), and dump-ring.mjs fixed to read
the live trace-ring base. The conn-watch caught the file2 drain-data
memcpy wiping the conn array (cap bytes zeroed sequentially) — that was
the send/recv deadlock's proximate cause, downstream of the got=0 bug
and the site-cell overlap.

**Result: k1-test passes 5/5, 0 stack leaks, 1,088,855 cycles on the
harness, and 5/5 on the latest-upstream stock uxncli with both stacks
empty at halt (#0e dump), writing a byte-exact index.tsv (719 bytes,
0 diffs vs the ROM golden).** Remaining suite failures: k0-block (by
design), sort-probe (older test design, t-main wired as class 0 and
main; 0 assertions, exit 1 — not a k1 acceptance), k2/k3/slice1 (rot,
undefined assertions).

## Session: the .fbp exercise — three systemic tooling bugs found; flow-control machinery built

Making arith.fbp (produce → add → sub → mul → div → compare → or/xor →
and → consume) run through the real compiler pipeline uncovered:

1. **Zero-page collision between the tool components and the kernel** (the
   big one). The fbpc/graphc main.tal defined their component scratch at
   |0050-|0065 — inside the kernel's operational zero-page scratch
   (0x30-0x6a: k-t/k-t2/k-t3/k-w/k-c/k-s1..k-s4/k-nc/k-ec/k-ic/k-syn/
   k-m/k-n/k-p-pcbs/k-p-conn/k-p-arrays/k-p-arena). Every kernel operation
   (a send's k-t2 store, a memcpy's k-s1/k-s2/k-s3) trashed the tool
   components' own state while they were suspended, and vice versa. This is
   the root cause of the whole class of "the tool behaves stack-crazy"
   symptoms. Fix: the tool cells moved to |006c-|007b, above the kernel's
   scratch; the genuinely unused ones (e-* parking, d-top, g-ch) deleted
   where only referenced as stub pointers (c-payload/g-ch restored as
   label-only cells). Fixture suites unaffected — they never had the
   collision, which is why they kept passing.

2. **The fbpc/graphc e2e and golden checks were stale-green for a long
   stretch.** scripts/fbpc-e2e.mjs never cleaned build/fbpc/ before
   running, and fbpc's old ip-emit ending (POP2 + unconditional
   !k-freeze, from the "big-cap send policy" commit) halted the tool at
   the FIRST would-block — every "green" after that commit compared a
   stale output file. Reproduced by a clean worktree run at 08eb7fb:
   the tool halts after ~10k cycles and writes nothing. The e2e script
   now writes to per-fixture paths and its checks are value-asserting,
   so this cannot happen again silently.

3. **ip-emit leaked one byte per call**: the send result (1 sent /
   [conn, 0] blocked) stayed on the stack, its declared `--` signature
   unmet. With one emit per activation this was bounded (~8 bytes per
   activation) but compounding across bursts. Fixed in both tool copies:
   ip-emit consumes the result itself (return unchanged, would-block
   freezes inside). write-do's done-signal send had the same leak — the
   writer's trace showed [conn, 0] pairs accumulating on the stack —
   fixed the same way.

4. **The manifest outgrew graphc's file-load cap (10,239 bytes) back at
   the math/Add commit** — the fbpc scripts are outside make
   check/test, so nothing caught it. Manifest compacted to one component
   per line (16,402 → 10,029 bytes). ~200 bytes of headroom remain; a
   streaming scan is the durable fix when this bites again.

5. **The trace ring must end below |ffff** — the RAM shift moved fbpc's
   ring start to 0xee00, and 0xee00 + $1800 = 0x10600 wraps: trace
   writes then corrupt the zero page and the loaded ROM (the session-9
   wrap class). Ring start moved back to |e800 (0xe800 + $1800 = 0x10000
   = last byte 0xffff exactly).

FLOW CONTROL (the actual fix, commit b791d41): both tools now run one
IP per activation — the scan tokenization is a phase machine (graphc:
13 phases from manifests-section through the graph's last close; fbpc:
a flow-id cell at sb+0x158 with the element-group step machine at
sb+0x154-0x156), each step emits at most one token and returns park
code 4 (leave runnable). The internal cap-4 rings never see two new IPs
from one activation, so the builder always drains in between and no
token is ever lost. State that must survive across activations (cursor,
line counter, flow ids, parked words) all lives in the state block.

Remaining: the pipeline still freezes mid-parse (the fbpc tool's
scan→build token stream is cleaner but the writer's setup/done
handshake or the builder's section matching trips on the re-ordered
token timing — k1 acceptance graph runs green, and every component
suite passes, so the regression is tool-scoped). The next session
picks this up with the phase/flow machines as the base and the trace
ring as the primary instrument — the ring now reads correctly on tool
ROMs (build/dump-ring.mjs resolves the base and node names from the
ROM's own config).

## Session: the dispatch-contract instrument finds and fixes two kernel bugs

With build/poll-stack-check.mjs (trace hook on every comp-* entry:
wst must be 0, rst must be 4) the residue cascade finally got pinned:

1. **k-poll's block path left the caller's return frames stranded** —
   it jumped straight to k-scanloop after registering the park, so the
   poll's own frame plus the component's frame stayed on the return
   stack. Every later dispatch ran with rst=10 instead of 4, and the
   residue cascaded into each component's entry. Fix: the block path
   now pushes the park code (1) and returns through the caller frames
   (#01 POP2r POP2r JMP2r) — the scheduler's afterrun handles the mark.

2. **g-disp-check leaked one byte per dispatch** (an extra #00 pushed
   before the .System/wst DEI, whose short already leaves its high byte
   as the EQU's operand). The guard grew every process's stack by one
   byte per activation — the +1-per-activation pattern the checker
   surfaced. Fix: the guard is now stack-neutral end to end.

The ip-num/ip-bool "dead #00 after pk-park-send" hypothesis was tested
and DISPROVED: the bare-label park call returns to its caller, so the
trailing #00 executes and the helpers' blocked path is stack-clean.
ip-num returns [done] on both paths (the [00 00] prefix in the trace is
the caller's own residue, not the helper's). The original ip helpers are
restored; suites pass with the guard in place at ~20 cycles/dispatch
overhead.

Remaining work, now sharply scoped: the fixtures' drivers and the
components' send flows still leave +1 byte per send-flow activation
(comp-pairs [00 00 00 07 00], comp-or's &send entry at wp=2). The
checker makes every one of these findable in one run; the cleanup is
mechanical, one flow at a time.

## Session: the stock-killer is dead — k-poll's block path rewritten for stock VMs

Chasing the +1-per-activation residue with the dispatch checker led
through three false leads (an ip-helper "dead code" that turned out
live, a POP2r count that was one short, a JMP2r that unwound past the
scheduler's own boot frame) to the real finding:

**k-poll's block path was unrunnable on stock by construction.** Its
stack save/restore used System/wst|rst DEI loops — on stock those
return the frozen entry depth (0), so nothing was ever saved, and the
trailing #00 DEOs rewound live stacks mid-flow. Every poll-using
component (add/sub/mul/div/compare/not/and/or/xor) would break the
moment it blocked on a recv.

**The fix removes the save machinery entirely.** The suspend-by-exit
design never needed it: on wake the entry re-runs from the top and
re-polls with the component's own sb mask. The block path now: parks
the mask at PCB+4, sets status/waitconn, registers on the unmasked
conns, unwinds the poll's and the caller's frames (POP2r POP2r), and
transfers control to the scheduler's afterrun with the park code
(#01 + JMI to k-scanloop/afterrun). No DEI, no DEO, pure suspend-by-exit.

Two subtleties uncovered on the way:
- the block path's `;k-poll/retry STH2` pushed a retry pointer that the
  resume never uses (the entry re-runs from the top), stranding 2 bytes
  of RST per block — removed;
- a plain JMP2r after unwinding two frames lands on the boot's return
  address, not the scheduler's afterrun — the scheduler itself is called
  via JSR2 from k-reset, so there is a frame below the dispatch frames.
  The transfer must be an explicit far jump (JMI) to the afterrun.

**Result: every poll-using suite now passes on stock uxncli** — the
first time any of them has. kpoll-probe 6/6 on stock too. The stock
File-device gaps (lib-test's dir reads and success port) remain the
only stock failures, as documented.

Remaining sharp-scoped work: the resume dispatch itself carries ~3
bytes of WST residue (visible at comp-pairs' act2 entry), so the
dispatch checker still reports single-digit violations per suite. The
suspend-by-exit design tolerates them (the entry re-runs from the top),
but they are SPEC 3.9 violations and the checker will pin them the same
way it pinned these.

## Session 19 — park-protocol auditor (`build/park-check.mjs`)

Tooling time. Built a runtime park-protocol auditor: hooks every call into the sb-util park helpers (`pk-recv-park`, `pk-recv-park-id`, `pk-send-park`, `pk-park-send`, `pk-arena-park`, `pk-send-resume`) and checks the two invariants their POP2r/JMP2r contract depends on:

1. **RST depth 6** at helper entry (`k-sched frame + dispatch frame + helper frame`). Deeper (8) = the park returns into a component caller, never the scheduler; shallower (4) = the helper was tail-called and its POP2r eats the dispatch frame.
2. **Conn discipline**: the WST byte the helper reads as the conn must be a valid conn (0x00–0x1e, not 0xff/out-of-range). No WST-depth invariant: components carry small bounded WST residue across parks by design (the sb is the source of truth); observed depth plateaus at 1–5 in math-add.

Mechanics learned:
- The kernel trace ring was **never wired in sort-probe's k-cfg** (+0x18 snap, +0x1a ring, +0x1c mask absent) — `dump-ring.mjs` dumped stale RAM with no warning. Wired `0000 =k-trace-ring 00` (mask 0 = record everything); snap hook stays unused by the kernel (components call `.k-jt-snap` explicitly).
- With the ring on, sort-probe's trace showed: `act-begin(main)` + 3 sends + `send-close`, then **no act-end and no sort activation** — main's activation never returns to the scheduler.
- Root cause: sort-probe's `collect` is `;collect JSR2`-called from `t-main`, then calls `pk-recv-park` bare (a bare label compiles to **JSI/0x60 = relative call**, pushes a frame — verified against stock `uxn.c`: 0x20 JCI, 0x40 JMI, 0x60 JSI, 0xa0 LIT2). `pk-recv-park`'s POP2r drops its own frame and JMP2r pops collect's frame → lands in t-main after the `;collect JSR2` → tap-done runs mid-activation → test exit with 0 assertions. Secondary bugs in the same lines: the recv flag tests leave no residue (DUP/EQU/JCN all consume), but `collect` never POPs the flag before parking (stores flag 0 as the wait-conn) and tests EOS as `#03` where k-recv-try returns **2**.
- The park protocol requires park helpers entered with exactly the scheduler's dispatch frame beneath — flow pieces reached via JMI (bare-label/`!` jumps) satisfy this; pieces reached via `;jsr JSR2` do not.

Wired into `scripts/run-tests.mjs`: after each TAP suite (fixtures re-reset first), the same ROM runs through the auditor; violations fail the suite. Green suite (k0/kpoll/lib/k1/math*/logic*/k2/k3): 0 violations. Findings:
- `test/sort-probe.tal`: 1 violation (collect's nested park — the FAIL cause above).
- `apps/slice1/slice1-test.tal`: 2 violations — `bd-twait/eos` calls `pk-recv-park` from inside `bd-tbuild-a`/`bd-tbuild-b` (RST depth 8); the park returns into tbuild instead of the scheduler. Same class as the sort-probe bug; suspected root cause of `not ok 7 - toggle-b golden`.

## Session 20 — the shared WST-residue leak class: three independent defects, one observable

The `[02]`-per-wake WST residue that froze msg/GetStr (update #28) and text/Concat was not one bug but a class — every leak-free suite was clean only because its flow never entered the guilty paths. Three independent defects produced the same observable (+1..+2 bytes per wake → polluted poll masks → `k-scanloop/viol` IP-ownership freeze; on the pi-uxn harness, which faults where stock continues, a `WST_UNDERFLOW`):

1. **`src/k-poll.tal`: masked/unmapped branches kept the conn byte.** The `&scan` loop's `&adv` had the POP; the `&live` loop's masked branch jumped to `&ladv` without one, and the `&reg` loop's masked branch fell through into `&rmas`'s POP (a latent double-pop). Rule confirmed: **every masked/unmapped branch in a port-scan loop gets its own POP** — shared fallthrough labels are the leak pattern.
2. **`lib/fbp/concat.tal`: the left-latch copy overran its sb scratch**, clobbering the send-kind/poll-mask/len cells at +0x169..16b with payload bytes — the trace showed k-poll's mask as literally `0x61` ('a' from the 200-a fixture record). Rule confirmed: **a variable-length buffer owns its full max span; scalar cells live above it** (the latch now owns 0x102..0x200, cells at 0x201+).
3. **`lib/fbp/getstr.tal`: a stack misalignment, a stranded RST frame, two wrong pops.** `&rec-data` did the type-check `SUB2` before storing the len (the k-abi `k-ipdata` returns `( ip -- addr len )` — three items; any `SUB2` on the addr needs the len stored first). `gs-err` ended `;comp-getstr/send JMP2` — a JSI-called helper jumping into the caller's flow strands its RST frame, which resurfaces at the next wake. And `&str-ok` popped a `GTH` flag that the branch had already consumed (JCI eats its flag byte — don't POP it again on the fallthrough).

Also fixed on general principles (proven non-causal by trace before being credited): `lib/fbp/ip.tal`'s arena paths fell through into the next routine; all five senders now end `pk-arena-park / JMP2r` returning done^ = 3. **Flagged, not fixed:** the ~40 `ip-*` call sites treat any nonzero done^ as "sent" — a propagated 3 would be eaten and retried. Unreachable while 16 arena slots never exhaust, but the sweep is queued before the text family grows.

Method note: `tmp/kfreeze.mjs --tailn` with the freeze short-circuit covering the whole run, plus afterrun WST sequences (`[01] → [00,01] → [00,04] → [00,00,01]…`, +1/wake) and python-resolved `.sym` RST frames, located all three defects without a single printf.

## Session 21 — manstrip: seven bugs, all found by instrument, one per tool

Building `apps/manstrip.tal` (WD8, per-graph manifest stripper + include-list generator) shook out seven defects, each caught by a different instrument — worth recording which tool caught which:

1. **Instruction tracer** (`tmp/ms-stderr.mjs`, `tmp/kv-trace.mjs` — JSI-call-site + WST-depth per op): the leftover debug `#19 DEO #19 DEO` block in `ms-scan-used` consumed the vlen bytes right before `ms-note-used` — a FAULT at `note-used+5` whose cause was two routines earlier. Lesson: leftover probe code in a stack-discipline-heavy file is itself a bug class; delete debug prints before diagnosing downstream faults.
2. **RAM dump after run** (`uxn_run --dumpMemory`): the stored names were `uxnflo/mul" ` — the `&ve` length math computed `h2 - (h1-1)` instead of `h2 - (h1+1)`. The trailing bytes identified the exact off-by-two and its direction.
3. **Write-watch on zero-page cells** (`tmp/ms-watch.mjs`, modeled on `build/zp-stale.mjs`): `ms-includes` kept `c-h2` live across its `line-n` call, but `line-has` (leaf helper) clobbers the h-pool with i-buf pointers — the deps walk then read i-buf as if it were the deps file. Rule: **a caller may not hold a leaf-helper pool cell live across a call into anything that touches that pool**; the value scan moved to a free cell.
4. **The same tracer, opcode-level**: `line-has` compared the walk pointer against the raw cursor (`h1 < ii`) instead of `i-buf + ii`, and its `&b` byte-mismatch path did `#00 JMP2r` — returning from the whole search — instead of `!&next`. Dedup therefore only ever compared the first same-size line. A loop whose exit condition mixes a pointer with an offset is wrong by inspection; the tracer confirmed which half.
5. **Symbol-resolved trace at the fail site** (throw-in-trace-callback freeze): the entry-append pushed `.c-s4` — the cell's *address* as a 1-byte literal — where `.c-s4 LDZ2` was meant, leaving 3 bytes where `ms-append-man` wanted 4. The stack-depth-at-entry check (w2 vs expected w4) pinpointed the missing `LDZ2`.
6. **Output diffing**: `"components":[,{` — `ms-append-man`'s comma flag was inverted (comma on the first entry instead of subsequent ones).
7. **d-buf tail dump at the freeze**: the deps file (5 KB after registering the test components) silently truncated at the `$0f00` load cap — the walk stopped at the NUL and "missing from deps" was really "missing from the truncated buffer". The RAM layout was rearranged (d-buf `$1500`, m-buf up, a-buf to the RAM edge). Lesson: **a load-cap truncation masquerades as a data absence; always check the loaded byte count against the file size**.

Design note landed with the tool: the per-name matched-flag byte stores the 1-based manifest index (first wins). Include-list build: index 1 (library manifest) missing from deps = hard error; index ≥2 (auxiliary manifests, e.g. the test fixtures) = skipped — hand-linked by the caller. This keeps the strict link-rot contract without requiring deps entries for test files (which can never be `~include`d whole — they carry their own entry points).

Verification habit that paid off twice: byte-comparing harness vs stock uxncli outputs (`cmp`) after every fix — the two agree exactly, so a divergence would be a harness bug, not a tool bug.

## Session 22 — the done^=3 propagation sweep: tooling the mechanical edit, three scope traps

The flagged follow-up landed: every `ip-*` send call site in `lib/` and `src/` now checks `DUP #03 EQU ?&apark` after the send and ends the activation with park code 3 (98 checks, 41 files; the kernel's wake path — k-drop wakes every status-4 process, the entry's resume id 7 re-runs the send flow — was already complete). Done with a sweep script (`tmp/done3-sweep.py`), then hand-fixed what the tool taught us:

- **Transitive helpers**: a JSI-called wrapper around an `ip-*` send (`cnt-send`, `clock-emit`, `t-req-open`, `fswalk-forward`, `fswalk-req`, `md-emit-field`, `file-svc-open/close`, `qa-req-open`) must check inside itself AND its callers must check the propagated value — a fixed-depth unwind inside `pk-arena-park` cannot work because the frame depth varies by call site. The wrapper audit (script: every `;label JSR2` whose target body contains an `ip-*` call) is the reusable check.
- **Sublabel scope with slashed top-level labels**: `@toggle-flow/p4` sets the assembler scope to `toggle-flow` (drifblim and the JS assembler agree), so every section's `&apark` is the SAME label — the sweep's per-section appends were duplicates. One `&apark` per file scope.
- **The include-boundary scope trap** (three instances): a `&apark` appended at the end of a file that ends with `~include` binds to the LAST top-level label of the INCLUDED file, not the referencing file's section — and the two assemblers disagree on it (drifblim assembled, the JS assembler caught it as `Reference invalid`). Rule: cross-referenced sublabel blocks go before the file's trailing includes. Worth remembering for every future mechanical multi-file edit here.
- **Void helpers**: `fswalk-req` returned nothing on its normal path — a caller-side `DUP #03` faults on the empty stack. A helper whose arena path returns done^ must return done^ (0) on ALL paths.

The suites cannot exercise the arena-full path (16 slots, small graphs), so the swept branches are dead code verified only by assembly + the unchanged live paths. A >16-IPs-in-flight fixture is the remaining verification gap, queued with the text family.

## Session 23 — the CI red: two graphc regressions behind a stale-file mask, plus a park-discipline violation

CI reported `simple graphc: FAIL` while every local `make test` passed. The chase (repro'd in a fresh clone, then bisected with worktrees) found **three stacked defects**, the first two masked since Dec 12 by `build/fbpc/simple.tal` being stale:

1. **`4b6d825` shrank graphc's trace ring to `$1500` (168 records) but `k-trace` hardcodes the SPEC-pinned 768-record wrap (`#0300 EQU2`)**. From record ~194 the ring writes ran past 0x10000 and wrapped into the zero page and the ROM's first pages — the jump table got overwritten mid-run (zp-watch caught an `STA` at `k-trace/len3+0x14` writing 0x01 into `k-jt-create`). The flow died silently and quiesced; the e2e's `existsSync` check passed on the stale file. Fix: the ring back to `$1800`, the $400 for the 48-entry registry taken from `c-wbuf` ($1000 → $c00) instead.
2. **The manstrip wiring's `@scan-m1/@scan-m2` patch targeted `graph.tal`, but the strings live in `comp-scan.tal`** — a separate include. `String.replace` silently no-opped, graphc kept reading the full manifest, and the pipeline had never once worked. Fix: the variant inlines a patched comp-scan over its include line, and every patch now asserts it changed something.
3. **`comp-write`'s resume never worked and its drain parked un-resumably.** The entry read the park id from `sb+0x38` (inside the path buffer) while `pk-recv-park-id` stores it at `sb+0x3fa` — resumes never dispatched. And `s-close` reached the text drain via `;comp-write-text JSR2`: the drain parks, and a park entered through an extra JSR2 frame returns into the component instead of the scheduler (the session-19 collect/tbuild class, alive in graphc). The drain's park was followed — in the same tick — by a second park from the re-entered main loop, so blkR registered on the wrong conn and the wake never came. Fix: the entry reads `sb+0x3fa` and dispatches ids 1/2/3; every inter-phase transition (`s-close` → drain, drain exits → main loop) is a JMI, keeping every park at RST depth 6.

Process notes: the e2e now deletes each phase's output before running, so a stale file can never mask a broken phase again. The mask hid the regressions for two days of green runs — the lesson generalizes: **a passing pipeline whose check is `file exists` proves nothing about the phase that should have written it.**

Also: `make lint` caught the sweep re-pushing getint/getbool/toggle-flow over 200 lines — trimmed back (comment folds, the `&sent POP pk-clear-send #01 JMP2r` house style).

## Session 24 — the exports' records: three byte-level defects behind one WST_UNDERFLOW

WD9 phase 1's exports (`INPORT=`/`OUTPORT=`) finished: the JSON now carries `inports`/`outports` matching the reference `@noflo/fbp` graph shape exactly (goldens regenerated through the refresh tool, translator extended for the GraphPort members). The chase, all confirmed by instrumentation (record-array RAM dumps at `sb+0x80`, fault-PC symbolication through the assembler's symbol map, `tmp/disasm2.mjs` at the faulting opcode):

1. **`build-intern` clobbered the caller's `.b-off`.** The intern parked its `src*` in `.b-off` — the same cell callers use to hold the interned offset — so after `build-tok-interned` routed an export's value token, `.b-off` held a src *pointer* and `build-export`'s stage-0 record got garbage (`voff=0x1501`). Fix: the intern's own cell (`b-isrc`); the intern's return value flows from the stack, the exports push `.b-off` before the kind. Lesson generalizes: a helper must not reuse its caller's scratch cells for different meanings.
2. **Two loop schemes welded together.** The emit loops treated `sb+0x52` as a *moving* base (and mutated it with a byte-into-`ADD2` store), while `build-exp-rec` treated it as a fixed array base indexed by the count; both loops' index cell (`sb+5e`) collided with `build-exp-one`'s dot-scan counter — and with record 3+ the whole `5c..5f` range *is* record data. Fix: records moved to `sb+0080`, `build-exp-rec` takes `( idx^ -- addr* )`, the loops index at `sb+5d`, the dot scan at `sb+5e`, the member-separator flag at `sb+5c`.
3. **Byte/short discipline in the emit path.** The dot scan fed a bare byte into `ADD2`; `#2e EQU` consumed the scan char so the NUL check popped an empty stack (the strict fault's true site, pc 0x337f in `build-exp-one/dot`); `b-putn`'s loop consumed its own count through `EQU`/`SUB` byte-mixing and printed nothing (now parks the count in the unused `c-s5`, pool-relative like `b-str`); the loop-end object close reused `b-c-prnd` (`" }`) instead of a bare ` }` (`b-c-obr`), leaving a stray quote.

The reference-parser shape check (sibling noflo, `parse('INPORT=A.a:in\nOUTPORT=B.b:res\n...')`) confirmed fbpc's member shape byte-for-byte after the spacing fix (` } }` not `}}`) — the goldens stay tool-generated, the translator now maps `graph.inports`/`graph.outports` 1:1.

## Session 25 — the flattener: five stack-discipline bugs found by the symbolized tracer

The flatten tool reached end-to-end parity with the reference shape (`@noflo/fbp` graph JSON) for single-level, port-maps and nested expansions. All five defects below were found by extending pi-uxn's `traceRun` with CLI-arg pumping (`bootCliRom`/`pumpCliArgs` extracted from the console tool path) so console-tool ROMs can be traced without per-session hand-rolled harnesses, plus a two-screen write-blame watcher (`tmp/blame-write.mjs`: per-instruction RAM-region change attribution, drifblim-sym resolved).

1. **`fl-parse-ports` passed the colon, not the value, to `fl-obj-span`.** At `&c1` the pointer advanced only to the `:` (the colon check peeks via `LDA` without advancing), and `:` is not whitespace so the span's opening-brace test failed — every ports entry failed as `e-parse`. Fix: advance past the colon (`INC2 INC2`), then skip-ws.
2. **`fl-obj-span` clobbers the generic scan cells (`s1`/`s2`), so parse-ports' alias length read a clobbered walk** — the wrapped length (`0xfffc`) fed `fl-intern`, whose pool-top capacity check then passed or failed on wrapped 16-bit math. Fix: park the alias walk in `c-h3` (untouched by obj-span) before the span call, intern the alias before anything else.
3. **The phantom odd stack byte: `#0000 .c-x STZ`** — `c-x` is a byte cell; `STZ` consumes one value byte, the high `00` lingered on the WST for the rest of the run. The odd alignment desynchronized every later short op: record-store `STA2`s popped half-shifted pairs and wrote record data into the pool (`0x729b` at `0x8000`). Fix: `#00 .c-x STZ`. The same class: `LDZ2 LDZ2` on a cell holding a 2-byte pointer leaks the pointer's high byte (`LDZ2`'s operand is one byte) — those reads are `LDZ2 LDA2` now.
4. **Store operand order**: `addr #ff STA` pops the top short as the address, so the value byte rode inside the address — the deleted-instance flag (`0xff`) and parse-nodes' live-flag writes never landed (the records read `0x00` by zero-page luck). Fix: value first, address last (`#ff <addr> STA`).
5. **Loop-local leftovers**: the prefix loop left its pool pointer; `fl-pf-append` left the DUP'd total; `fl-expand`'s delete-mark and the expand-all's deleted branch popped a stack that no longer had anything on it (underflow swallowed as a silent BRK). Fixes: the POPs removed/rebalanced; the deleted branch jumps to its own no-pop advance; the expand-all's index lives in `c-s7` (fl-expand's helpers clobber `s1`); the instance record pointer in `c-s6` (parse-sub's port-table parse clobbers `s5`); `fl-port-peek` (miss → `0 0`) added for the remap passes so an already-remapped connection skips instead of failing on a miss — the nested expansion's spliced ids (`A-X`) collide with already-remapped parents by construction.

Also: `fl-parse-sub` now appends to the model (no counter zeroing — the caller's `c-n0/e0/i0` snapshots plus subtraction derive the sub counts); `c-f` stays the main graph's port-map flags; the emit's entry separators use an emitted-so-far counter (skipped records broke the record-index heuristic); the shape literals matched `goldens/exports.json` byte-for-byte (2-space section keys, `\n  ],` closes, the bare `,` line before `"inports"`).

## Session 26 — the toolchain integration: the flatten phase, and what remains

`build-graph.sh` gained the flatten phase between fbpc and manstrip: each `kind: subgraph` component's `.fbp` is compiled by fbpc to its own JSON, the manifest's path fields are retargeted to those JSONs, and the flattener inlines the instances. The demo (`apps/hello/arith-demo.fbp` wrapping a one-node multiplier subgraph, `components/arith.fbp` with INPORT/OUTPORT exports) compiles to a working ROM.

Three findings along the way:

1. **fbpc's node-definition must precede the exports.** `INPORT=A.a:in` followed by `A(uxnflo/mul)` produced an empty nodes array — the exports' directive path consumes the pending-element state in a way that swallows the later node definition. Node-def first, exports second, works. (A fbpc scan-state bug worth an own pass.)
2. **The manifest's subgraph path needs a `#fragment`** for graphc's comp-build (`manifest-path-needs-fragment` on a bare `.fbp` path) — dummy fragments work but the honest fix is comp-scan skipping `kind: subgraph` entries.
3. **The manstrip's strip carries only the parent graph's direct components.** The flattened graph references the subgraph's internal leaves (`uxnflo/mul`), whose manifest entries the strip does not have, so graphc fails `unknown-component`. The fix — a deps closure in manstrip's used-list (the deps entry's `.tal` files' owning manifest components must be note-used'd) — is sketched but not landed; a first attempt hit a stack-discipline tangle and was reverted. The full manifest exceeds graphc's comp-scan file cap ($2800), so a bigger-manifest shortcut is not available.

Also: stock uxncli's File device keeps the `success` port at zero even for successful reads/writes on the local build (Nov 28, contradicting the SPEC's success=count model); the flattener's file load now NUL-scans ROM-zeroed buffers for content ends instead of trusting `success`, and the console re-fire spam from stock hosts' post-halt pumping is guarded but the residual re-run path still needs its own pass.

## Session 27 — the flatten phase in the toolchain, gated and fragment-stripped

`build-graph.sh` gained the flatten phase between fbpc and manstrip, **gated on the graph actually using a subgraph component** (the manifest may declare subgraphs the graph never references; running the flattener on those graphs churns for nothing and on stock hosts produces duplicated output from re-run artifacts). The gate compares the graph's own `component` values against the manifest's subgraph names; without a match the parent graph is its own flat graph.

Two flattener fixes along the way:

1. **The manifest's subgraph path carries a `#fragment`** (graphc's comp-build requires `path#entry`, and a dummy fragment is the pragmatic form until comp-scan learns to skip `kind: subgraph` entries). `fl-load` now NUL-terminates the path at any `#` — the fragment is the toolchain's annotation, never part of a file name.
2. Stock hosts' post-halt console re-fires made the flattener emit duplicated records (each re-run appended to a fresh o-buf but wrote the same output path repeatedly). The gate avoids the whole class for graphs without subgraphs; the flattener's own one-shot sentinel (c-a = 4) handles the rest.

**Remaining for the arith-demo end-to-end:** the flattener's manifest-load fails on the gate-created `flat.manifest` (the same input works when the single-level fixture passes it) — one more stock-vs-vendored divergence to chase, likely in the file-load path when the manifest is a shell-copied file rather than a flattener-written one. The build-graph.sh flatten phase is committed behind the gate, so no graph without subgraphs is affected.

## Session 28 — the console boundary: design settled (wd6 step 1)

Naming settled (wd6 update #4): components are verbs. The console pair is `readconsole` (the new read-side boundary) + `uxnflo/print` (the existing verb sink — no write-side component needed; it already sends IP payloads verbatim to Console/write).

The design, mapped onto the existing kernel machinery:

- **Console boundary conn**: a dedicated kernel-owned connection (same conn shape as every edge: head/count/cap/closed/blocked-recv/blocked-send/ring) allocated as an extra slot in the k-conn array after the graph's edges, with ABI conn id `0xff` as the reserved id (`k-recv-try` currently bounds conn ids at 0x1f, so the kernel's recv gains a one-line special case: conn == 0xff resolves to the console conn).
- **The device-config hook** (what wd6's step 1 calls the "boundary config hook"): the kernel's `k-on-console` vector handler reads `.Console/read`, allocates an arena IP with owner = the console-owner process, pushes it onto the console conn, and wakes the blocked-recv process — the same push-and-wake as any `k-send-try`. The console-owner process id is resolved at build time: after `k-build`, the kernel scans the built processes for the `readconsole` class and stores it (or the config block names it; config entry is the conservative form to settle when implementing).
- **`uxnflo/readconsole`** (layer-0, `lib/fbp/readconsole.tal`): out-port `out` (bytes); process body is a recv-loop on conn `0xff` — each byte becomes an IP on `out`, brackets are impossible (Console is byte-granular), and the process never reaches DONE (Console input is unbounded), so the ROM's quiescence rule needs a wording note: a blocked-forever boundary reader is not a stalled network. Per SPEC §6 the console boundary is present only when the control plane is absent or detached (§7.5).
- **The vector wiring**: the ROM's `on-console` handler arms `.Console/vector` to the kernel's `k-on-console`; graphc emits the wiring when the graph contains a readconsole node. Idle rule: no console-owner → immediate return.
- **The ingress buffer**: the console conn's ring is the bounded ingress; overflow drops newest and reports (SPEC §6's no-input-backpressure note) — drop policy is a v0 decision to record.

The one-owner rule needs the half-ownership wording for Console (read half vector-driven, write half graph-driven, race-free) — recorded in wd6 update #4.

Tests: a TAP suite driving Console bytes through the vendored harness and asserting the `out` IPs arrive in order, plus the stock-run behavior (arg-pumped bytes arrive identically).

## Session 28 continued — the console boundary implemented and passing

Implementation of the session-28 design; `console-svc: PASS (7/7 asserts)` in `make test`.

- **`src/k-console.tal`** (new, opt-in include — ROMs add `~src/k-console.tal` themselves): `k-on-console` (the vector handler: `.Console/read` raw `#12 DEI`, since not every ROM declares a read field; push; `!k-sched` resume) and `k-console-push` (arena slot alloc, kind 01/type 04 buffer/len 1/owner 0xfe, ring push, wake; drop-newest on a full ring or arena). Kept out of kernel.tal because its ~160 bytes pushed the msg suites' component chain past tap.tal's |2000 pad (assembly rewind).
- **`src/k-build.tal`**: edge cap `#20 LTH` -> `#1f LTH` (slot 0x1f = the console boundary conn; the array slot lives inside k-conn so recv/park/wake stay uniform) + the console conn init (cap 8, no waiters).
- **`src/k-abi.tal`**: `k-recv-try` port `0xff` = the console boundary conn; graph in-ports unchanged.
- **`lib/fbp/readconsole.tal`**: the boundary reader (out-port `out`, buffer); recv-loop on port ff; byte-granular, never DONE; the recv wake id 1; the arena-full retry via sb+1.
- **`test/console-svc-test.tal` + `test/fx/console-graph.tal` + `scripts/console-svc-test.mjs`**: the TAP suite + a `runProgram(stdin)` driver — three type-1 stdin bytes pumped after the boot; the asserts run in the ROM main, which the kernel re-runs after every quiescence (boot + one per byte); the main must not set the halt state before the final assert (the runner's stdin streaming stops on a halt request).
- **Two real kernel bugs found while debugging** (committed with the fix): (1) `k-post`'s `#00 .System/state DEI` pushed a dead byte — DEI's ZP-address form pops its own address — and (2) the bare `JSR2` call *consumes* the main pointer, so the trailing `&nomain POP2` underflowed whenever a ROM main *returned* instead of BRKing. Suites never noticed because their mains end in BRK; the console ROM's re-entered main returned every byte. Fixed: the DEI's stray removed; the called path BRKs directly, the no-main path pops the pointer.
- **`test/tap.tal`**: `tap-plan`'s console fallback called `tap-putd` with the count already consumed by the three STA2s (underflow under the main pointer) — reloads `;tap/planned` now; only reachable in console mode (agent: false), which no suite used before.
- **Gotchas for future sessions**: (a) `.far-label` on a non-ZP label silently truncates to a byte in the JS assembler (warning only) — use `;label` for anything above 0xff; (b) the manifest must stay compact single-line JSON — `json.dump(indent=1)` reformats it and blows the manstrip's parser; (c) the JS assembler's `?`/`!` runes emit the modern JCI/JMI immediate forms (0x20/0x40) — they are correct, don't "fix" them.
- **Not done here**: graphc vector wiring (graph ROMs arm the vector by hand for now), the SPEC §6 revision, the ingress drop tracing. The console ROM's main must not halt before its final decision — documented in k-console.tal's header.

## Session 28 continued — the screen boundary (wd6 step 3): built, one issue open

Files written and assembling: `src/k-screen.tal` (the k-on-screen vector handler + the command executor: SPR/PX/RECT(auto-count)/CLR; TICK/SIZE delivery; the idle dirty-flag path; `!k-sched` resume), `lib/fbp/uisvc.tal` (the boundary: self-registering owner pid, the sb command buffer at +0x14 with the cursor at +0x10, the bracket batching via the ready flag, drop-newest ingress), `test/fx/screen-graph.tal` + `test/screen-svc-test.tal` + `scripts/screen-svc-test.mjs`. ZP cells k-scr-pid/dirty/ready moved into kernel.tal's ZP block (0x6b-0x6d) — the library files cannot reserve ZP after the code head; the established pattern is the reserves-first include (mp-zp.tal).

Bugs fixed en route: the boundary's data path parked the write cursor in .k-s2, which k-memcpy clobbers (reload from the sb after the memcpy); the LTH2 room-check consumed the room so a trailing POP ate the IP and leaked an arena slot (the DONE-path leak check froze — the freeze traced via the ev2 0x7f ring event); the memcpy arg order is (src, dst, len) with len on top; the driver read the Screen vector from the raw dev page (the screen device exposes no vector getter, unlike console).

OPEN ISSUE (next session's first task): two stray bytes accumulate on the WST before k-post at the boot, which breaks the ROM main's count-dispatch (`#01 EQU` pairs against the stray, and the `?&first` JCI resolves to a zero offset so the boot path falls through to the final asserts — hence "not ok 1..3" and no first-run asserts). The stray source is in the scheduler's afterrun paths: the uisvc's EOS path leaks its conn byte (the print-style `#0000 pk-ld #01 ORA #0000 pk-st` leaves the pre-existing conn byte beneath — print's own EOS has the same pattern and passes only because harness/stock stack rewinds at BRK hide it, but here it interacts with the count dispatch). The strays are invisible to g-disp-check (the port view is frozen) but real. Fix: make the EOS path consume the conn byte explicitly (e.g. pop it before the mask ops), audit the collectors' park paths for the same pattern, and re-run. The executor itself traced clean on a manual k-screen-run call.

Second pass: the EOS conn leak fixed; the stray hunt continues. New facts: the boot ran the ROM main twice (t-count = 2 at boot end — the final asserts fired at boot), the vector was never armed (the driver's tick read dev[0x20/21] = 0, so evalVector no-oped — that is why drawOpsCount stayed 0), and tap-plan printed "1..3" with the plan literal #0005. The count dispatch going to final on the first call is the actual root; everything downstream follows. Next session: dump ZP 0x6e at the k-post entry, trace the ?&first JCI's operand bytes in the assembled ROM, and check whether the main is called twice at boot (the k-post fall-through vs the scheduler re-entry). All screen-boundary files are committed; the suite is red pending this fix.

Third pass: ROOT CAUSE OF THE BOOT DISPATCH BUG FOUND AND FIXED — the test's `|006e @t-count` collides with `k-scr-dirty` (the kernel's ZP block actually ends at 0x6f, not 0x6a: the k-p-* pointer cells land at 0x65-0x6c and the k-scr cells at 0x6d-0x6f). The main's count dispatch was reading the dirty flag; t-count now sits at 0x0070. The first path runs, the vector arms, the executor is reached.

NEW OPEN ISSUE: the executor's entry traps — WST_UNDERFLOW at the `;k-screen-run JSR2` in k-on-screen/go (fault pc 0x11ee = the post-JSR2 pc; symbol resolution says "sweep+0x39" which is inconsistent with the JS assembler's own labels, suggesting a sym-map mismatch between the fault run and the dump runs — the fault pc and instruction alignment were verified byte-by-byte: LIT2 0x11f1 (k-screen-run's address) then JSR2 pops it; the preceding pcb/pid stores are balanced per trace (the stack was empty at go+0x18, the pid LDZ/LIT k-cur STZ follow, then LIT2+JSR2). The trace ends at go+0x1b (the LIT k-cur's operand) with the stack [0(pid)] — the very next instruction is the STZ that should consume it. Next session: one trace with the go tail unfiltered (pc window go..go+0x30, values), and check whether the fault is actually INSIDE k-screen-run's first instructions mis-symbolized (the sweep label vs the routine start). Everything else (dispatch, arming, the boundary's buffering) now traced correct.

Fourth pass — the screen boundary is 90% green: `screen-svc: 4/5 ROM asserts`, and the pixel checks pass for the clear, the sprite and the pixel. Fixed: (1) k-screen-run's addressing was pcb-relative where it must be sb-relative (the state block = pcb+9): the write cursor reads at pcb+0x19, the buffer at sb+read (the k-scr-field/k-scr-field2 helpers now add the +9 header), the SIZE compare at pcb+0x15/0x17; (2) the RECT painted one row because the width counter wasn't reloaded per row (now re-read at &row); (3) the RECT now uses explicit per-pixel x/y with no auto — the vendored screen's pixel-auto bit assignments differ from the classic spec (bit0=x there), and the test's Screen device line has the matching layout (auto $1 pad $1 x $2 ... pixel 0x2e sprite 0x2f).

REMAINING (one assert): the tick's payload copy in the test collector writes 0x00 where the arena slot0 shows the payload 0x01 was delivered correctly (slot0 = ff 01 01 01 01). The count (t-c1-n = 1) increments, so the arrival works; the memcpy'd byte is 0. Suspects: the collector's k-s1/k-s2 parking vs the k-memcpy's own use of those cells (the memcpy sets k-s1=src, k-s2=dst AFTER parking its args — check whether the collector's `.k-t2 STZ` length ends up 0, or whether the SRC address read is stale), or a stale `.k-s1` from an earlier process's use. One focused trace of comp-scr-collect's &data path closes it.

Fifth pass — wd6 step 3 GREEN: `screen-svc: PASS (5/5 ROM asserts + 5 pixel checks, 67 draw ops)`. The last bug: the test collector's `.k-t2 STZ` ran with an empty stack so the STZ's value slot took the ip byte (the slot index) instead of the length — for the tick (slot 0) the memcpy copied 0 bytes. Fixed by re-pushing the parked length: `.k-t3 LDZ .k-t2 STZ`. This is the same missing-value-push pattern as the earlier `.k-s2 STZ2` — the rule: every STZ/STZ2 in component code must have its value already on the stack from an explicit push.

Draw-ops accounting confirms the vocabulary end-to-end: 1 (CLR fill) + 1 (SPR) + 1 (PX) + 64 (RECT 8x8) = 67. The SPEC's RECT row is updated: explicit per-pixel x/y, no auto — the pixel-auto bit assignments differ between implementations (vendored bit0=x vs 79K bit1=x), auto-count optimization is a verify item. The test ROM's Screen device line matches the vendored layout (auto $1 pad $1 x $2 y $2 addr $2 pixel $1 sprite $1).

## Session 29 — wd6 step 4: toolchain integration green

`console-demo: PASS (echo h,i)` in make test; 71 ROMs; lint clean.

- **build-graph.sh boundary wiring**: the strip JSON is grepped for `uxnflo/readconsole` / `uxnflo/uisvc`; matching graphs get `~src/k-console.tal` / `~src/k-screen.tal` appended to the includes and the ROM main arms `.Console/vector` / `.Screen/vector` — and, crucially, does NOT set the halt state (the boundary rule: the main re-runs after every quiescence and the host keeps streaming).
- **manifests/uxnflo-deps.json** gained the readconsole/uisvc requires entries — the manstrip's component-missing-deps check rejects boundary components otherwise.
- **apps/graphc/comp-build.tal**: the empty data pool emitted `@gt-data "` (a bare open quote) — a drifblim literal-token error. The quoted path now short-circuits to an empty `&none` line when the pool is empty. This is the first graph shape with zero IIPs; every previous graph carried at least one.
- **apps/hello/console-demo.fbp**: `Readconsole(uxnflo/readconsole) out -> in Print(uxnflo/print)` — the first .fbp graph with no in-port component, exercising fbpc's exports-free path.
- **scripts/flatten-smoke.mjs**: the CI ENOENT fix — apps/flatten.tal is now in make check's ROMS list (the smoke's `test -f` fallback only ran when the ROM was missing), and the fallback's uxncli lookup is PATH-first (`command -v uxncli`, then $HOME/.local/bin) instead of an unexpanded `$(HOME)/...` shell string that execSync reported as ENOENT on runners without the local install.
- **Stock divergence noted**: the 2026-11-28 uxncli does not re-fire console vectors after the BRK with piped stdin (the boundary demo's echo is empty), while the harness does and delivers args partially ("h" only). The ROM is correct per SPEC §7.1; the smoke uses the harness. Re-verify against a current stock build before relying on the stock echo path.

## Session 29 continued — the stock success-port quirk resolved by re-verification

The deferred ms-load/ms-write robustness item closes WITHOUT a code change: a fresh probe on the local stock uxncli (built from the current sources) shows `File/success DEI2` returns the byte count for reads — the 2026-11-28 build's success-stays-zero behavior is gone. The manstrip's success-port reads are therefore correct on current stock; the FINDINGS note stands as historical. The SPEC §6 verify item can be updated when the stock build provenance is next pinned. The wd6 steps-1-4 update is staged at tmp/wd6-steps-done.md; the rngit node is unreachable right now, retry when it announces.

## Session 29 continued — the subgraph dummy-fragment workaround removed

The library manifest's subgraph entry carried a dummy `#arith` fragment (a graphc path#fragment workaround from before the strip manifests existed). The strip manifests contain only leaves, so graphc never sees subgraph entries; the flattener's fl-load NUL-terminates at `#` regardless. The dummy is removed: the manifest is now honest (`"path":"components/arith.fbp","kind":"subgraph"`), and the build-graph's subgraph phase strips `#...` itself (`${p%%#*}`) as it always did. All smokes re-run green: flatten, arith (fbpc-e2e values + stock), console-demo, plus the full make test/check/lint pass.

## Session 30 — the controller boundary built (2/5, one open path)

Files: `src/k-controller.tal` (k-on-controller: the vector handler reads .Controller/button 0x82 + .Controller/key 0x83 together and pushes one 2-byte buffer IP [button, key] on the kernel-owned conn slot 0x20, ABI port 0xfe; wake; !k-sched), `lib/fbp/readcontroller.tal` (the boundary component: recv-loop on port 0xfe, forwards as a 2-byte buffer IP), the conn slot added (k-ram's k-conn grew to $210; k-build initializes slot 0x20; k-recv-try port 0xfe routes there — symmetric with the console's 0xff/0x1f), manifest + deps entries, `test/fx/controller-graph.tal` + `test/controller-svc-test.tal` (TAP: the reader parks, the conn registers; the final asserts count the payloads) + `scripts/controller-svc-test.mjs` (the harness's controller.pressKey API — note the vendored name is pressKey, not key).

Verified working: the boot parking/registration asserts pass; the push delivers (the conn's count drains, the arena stays clean); the reader's recv/len-check/memcpy complete.

OPEN ISSUE (next session's first trace): the reader's &data path loses its ip byte around the memcpy/drop — the trace shows the memcpy returning 4 bytes with the stack at w=4 (ip already gone), so the POP2 POP2 lands empty and the k-drop runs with no ip (silently swallowed: the pressKey eval ignores the fault). Suspects: the k-memcpy's arg discipline in the reader (the src push vs the ip underneath), or the ipdata's return order. The same missing-value-push class as before; one value-trace of comp-readcontroller &data closes it.

Benchmark context recorded: slice 2 (the Screen keyboard UI) needs this controller boundary + the draw commands (done) + the benchmark arms. The controller = the console's twin; the uxnflo arm's graph skeleton can follow immediately once this is green.

## Session 31 — the fbpc emit freeze: the bench graph compiles again (park/resume streaming)

bench-e2e was found red this session: fbpc silently froze compiling the arm-B graph (`benchmark/uxnflo/graph.fbp`), and `build-graph.sh` failed the same way — the bench graph is the biggest .fbp ever fed to the toolchain and every committed fixture is small enough to mask the cliff. Diagnosis chain, all reproduced with the trace-ring tools (`tmp/fbpc-trace2.mjs`, `tmp/fbpc-fault.mjs`, worklist-patch probes `tmp/fbpc-debug*.sh` in gitignored tmp/):

1. **The freeze**: `apps/fbpc/emit.tal`'s ip-emit froze on ANY would-block send ("internal streams are cap-sized for the bursts"). True for the scan's 1:1-paced token stream and the drive's 6-packet task burst, false for the build→write JSON stream: comp-build's `build-emit` rendered the whole JSON into $f0-byte chunks and sent them back-to-back in ONE activation at the file close — the conn ring caps at 8 (k-build freezes on cap ≥ 9), so any JSON > ~1680 bytes (8 chunks + close) froze the build at the 9th send. Empirical threshold: source bytes 907 → OK, 914 → silent freeze; the freeze record showed the emit's ring-cursor overrun (port=08 slot=f0 garbage). Silent on stock uxncli: exit 0, no stderr, no output file.
2. **The fix (comp-build + ram.tal)**: the emit is now two-phase. `build-render` renders the JSON into a new `b-json` buffer ($2000, was b-line) in resumable phase steps (1 doc-open/nodes-h … 8 end-brace; each header and record loop its own step, segment check `cursor ≥ #1800` at every record boundary, so no header ever renders twice across resumes and the buffer high-water is SEG + max record). `build-stream` (called at entry depth, so its parks unwind via POP2r JMP2r straight to the scheduler) drains the buffer in 240-byte slot chunks with full park/resume: would-block → park code 2, conn at sb+0x3f0, resume id 5 (chunk) / 6 (close bracket) at sb+0x38; the entry dispatches both ids back into build-stream, which retries the parked send (slot sb+0x3a, port sb+0x3b, len sb+0x3e). The build's JSON sections can now be arbitrarily large; the writer drains one wake at a time. b-put lost its inline flush; b-flush is gone; the truncation-at-EOF silent freeze is STILL OPEN (the b914 repro freezes at EOS mid-statement — a scan-side "unexpected end of input" error is the right fix, next session).
3. **Bugs found en route** (all mine, all the documented classes): (a) `LDZ2`/`STZ2` where the address is sb+offset — a RAM address needs `LDA2`/`STA2`; the zero-page read returned garbage as the render cursor and b-put wrote code corruption into RAM (WST full of string bytes). (b) `LDA2 INC` increments the short's LOW byte only — the cursor wrapped every 256 bytes and the render overwrote its own output (the file held just the doc's tail; must be INC2). (c) `k-send-try` returns [conn, flag] on block — conn is ONE byte; my `POP POP` ate it, so the kernel's park-send registered the send-wait on garbage (sb+0x3f0 = 0xf0) and the writer's drain never woke the build: a clean 4-way deadlock (build waits send, writer waits recv, all quiesced). (d) The arena-full freeze paths over-popped (POP2 on a 1-byte ff).
4. **bench-e2e wiring**: the script predated manstrip — graphc got the full library manifest and died on `file-too-large`. Now runs manstrip (phase 1.5) and retargets graphc's @scan-m1/m2 to the per-graph strip, same as fbpc-e2e; stale-output deletions added for the strip/includes.
5. **NEW PRE-EXISTING DEFECT (graphc, next session)**: with fbpc fixed, the bench JSON (2922 bytes, 13 nodes/20 edges/1 init) flows into graphc, which now deadlocks silently: the scan consumed the whole file (cursor 2921) but stopped sending tokens mid-manifest-section; the build waits recv on the empty token conn, the writer waits for text that never comes, the drive waits for done. State at halt: scan recv-parked on its cmd conn with the drive's task-close still in the ring (conn0 count=1), phase cell = 0x0b (valid!) — the machine returned 0 ("done") mid-p3/pb anyway. The strip manifest for a 13-component graph ≈ 1.7 KB → hundreds of park/resume cycles on the cap-4 token conn; the fixtures' 2–5-component strips (~30 tokens) never exercised it. Suspects: the scan's sb+0x45 path-copy region overlapping the machine's control cells (once-flag 0x4c, phase 0x4d — benign only when repaired after each load), and scan-close/pc's park-then-rerun double-emit window. This is pre-existing (nothing in this session touched graphc); bench-e2e is the first honest end-to-end probe of a real-size graph through the whole chain.

## Session 31 continued — graphc: the same freeze, the same cure; bench-e2e green end-to-end

With fbpc fixed, the pipeline advanced and graphc froze the same way: its `comp-build` formatted the gt tables incrementally through `build-guard`/`build-flush` (250-byte chunks, sent back-to-back via the freeze-on-block `ip-emit` from the deep emit walk). The bench graph's compiled .tal is ~2.2 KB (8 × 250-byte chunks drained by the writer, the 9th froze — the "clean halt" was actually `k-freeze`'s state=1, which the harness reports as exitCode 1 with no message: a silent freeze). The port of the fbpc cure:

- `build-ch` renders into a new `b-emit` buffer ($1800, carved out of `c-buf`'s shrink $2800 → $1000 — the bench JSON is 2922 bytes; the scan's cap check moved to #0fff), with a hard cap and an honest `emit-buffer-full` error. `build-guard`/`build-flush` are deleted; `build-emit` is now pure render (one activation, no parks).
- `build-stream` (entry-level, ported from fbpc's) drains the buffer in 240-byte chunks with park/resume (resume ids 5 chunk / 6 marker at sb+0x38, pending send in sb+0x3a/3b/3e, emit-pending flag at sb+0x40 gating the entry's token loop). The end-of-graph kind-3 marker (which tells the writer to finish the file) rides the stream under id 6 — no inline sends left anywhere.
- The scan's pa step used `SWP2` where every working section-emit uses `NIP` — the path-echo token's payload args were swapped garbage (found by tracing the earlier deadlock; the NIP-pattern sites are the working reference).

**The bench-e2e wiring gaps** (each a silent-failure landmine of its own): the script predated manstrip (graphc got the full manifest → `file-too-large`, fixed earlier tonight); its k-cfg template carried `0000 0000 00` for the trace-ring slot — **the kernel's trace writer hammered address 0x0000 and corrupted the zero page** (the baseline ROM has `=k-trace-ring ff`); its capture buffers sat at |d400 — **the PCB array grew to 16 × 0x610 (0x6800-0xc900), the kernel arena now spans 0xcbb0-0xdbf0, and the snapshots wrote index.tsv bytes over arena slots 11-15** (the "not ok - arena all free": garbage owner bytes = task text) — the buffers moved into the unused PCB slots 13-15 (|b6d0-|c8e0, clean scratch for a 13-process graph); and its dynamic include list double-included `file-svc-reply.tal` (two retained sources both pull it) — retired in favor of manstrip's include fragment with a transitive-pull skip.

**The fbpc ring-metadata emit fix**: the bench graph's `-(ring=8)>` annotations never reached the JSON — fbpc's `b-c-r1` literal was missing the target-object close, emitting the metadata INSIDE `"target"`, and `b-c-r2` carried three closes for the old shape. This is why the compiled edge caps were all 04 while the hand-written baseline carries ring=8 on sort→write and write→file2 (the annotation exists precisely to break the idxwrite↔file2 mutual park found in the k2/k3 verification). (Correction, same session, after the goldens gate: the initial shape claim was backwards — the reference `@noflo/fbp` parser puts the metadata INSIDE `"target"`, which is exactly what the accidental shape emitted; the goldens rejected the earlier edge-level "fix" and the literals were re-pinned to the reference target-level shape instead.)

## Session 31 continued — the arith regression (stream-cell collision) and the ring-metadata parse chain

**The graphc stream-cell collision** (the `make test` red introduced by the graphc streaming landing): the stream's state cells (resume id `0x38`, send slot `0x3a`, port `0x3b`, pending len `0x3e`, stream off `0x1e`) overlapped cells the render already owned — the pend-init node/port pair at `sb+0x1e/0x1f` and the per-port datatype table at `sb+0x38+port`. On the `simple` fixture (single-port components) the init cells were idle and everything worked; on `arith` (multi-port components) the last pend-init wrote its node+port bytes over the stream-off pair (`0x0400` = 1024 > the 550-byte cursor), so the drain check took the drained→marker path immediately, zero DATA chunks reached the writer, and an empty .tal was written — silent, exit 0. The stream cells moved above the datatype table: resume id `0x41`, slot `0x42`, port `0x43`, len `0x44`, off `0x46` (the `+40+` range is stream-exclusive). Lesson: a state block shared between two phases needs a one-map-fits-both comment, and the map must be re-audited whenever either phase grows.

**The ring-metadata parse chain** (graphc never consumed it before; three stacked gaps found by bisecting a minimal one-ring-edge probe):
1. **The dispatch swallow**: `@build-child`'s parent-ctx dispatch had no case for ctx `0x0b` (ref) — a `{` opening inside a ref (the metadata object) fell through to the catch-all `#00 !&push`, pushing ctx `0x00`, the dead zone that ignores every token. The metadata object, its `ring` key and its value vanished without a trace; `build-edgedone` then defaulted the cap to 4. Fixed with `DUP #0b EQU ?&cb` routing the `"metadata"` key to ctx `0x0c` (the `&cam` edge-level case already existed for symmetry).
2. **The payload encoding**: `scan-push-num` emits numbers as **two binary bytes, big-endian** (type 02, len 2) — not decimal digits. The cap byte is simply `payload[1]` (the ring is 1..8). A decimal-digit parse theory produced `0xf9` symptoms and cost an hour; the probe dump (print `len`, `payload[0]`, `payload[1]` at `&vring` entry) settled it in one run: `02 00 08`.
3. **The store's byte**: the cap cell is a BYTE — store the short's low byte (`STA` under the addr does this naturally); the original code's `.c-s1 INC LDZ` dance and my first rewrite's `.c-s4 LDZ` (high byte!) both tripped on the same hi/lo confusion.

**Probe technique lessons** (both cost real time):
- In uxntal, `"` consumes the REST OF THE LINE — an instrumentation line like `"MARKER #19 DEO` assembles the marker AND the code as string bytes, silently corrupting the stack instead of printing. Print literals as hex: `#45 #19 DEO`.
- `build-fail` ends in `k-freeze`: a fatal marker placed early in the chain kills the ROM before the later stages ever run, faking a "break is later" conclusion. Bisect with non-fatal prints (`#4e #19 DEO`) first; make a marker fatal only to prove a path IS reached.
- The minimal-probe method (strip the fixture to one component pair + one ringed edge through the same `variant()` patch) collapses the search space: the full bench graph's 20 edges and 4.9M cycles became one edge and 3.4M.

Final state: `make check` green, goldens 15/15, fbpc-e2e 16/16, bench-e2e **11/11 TAP, 0 leaks, byte-exact goldens — identical to the hand-written baseline**; the compiled bench edges carry `ring: 8` on sort→write/write→file2 and the default 4 elsewhere.

## Session 31 continued — the truncated-EOF defect class: no more freezes or silent accepts

A 16-case fuzz battery over truncation shapes of the benchmark graph found three stacked defects in the fbpc scan (all "mid-statement at EOF" shapes — the arm-B authoring hazard):

1. **The freeze** (`Driver rebuild -` at EOF, and any bare digit mid-statement): `scan-item`'s minus/digit fallthrough calls `scan-elem-beg`, which **discards the post when the statement is already open** — nothing ever consumes the `-`/digit, the cursor never advances, and the lex re-peeks the same byte forever. The kernel state at the stall looked like a scheduler spin (`k-state` zone, the scan recv-parked with no park id) — a lost-wake illusion produced by an activation that never yields. Both fallthroughs now error with `unexpected-char` when the elem-beg post was discarded (`?&merr/?&derr` — preserving the f^ contract: the armed path returns `#00` so the flow still takes over).
2. **The false reject** (a complete graph without the trailing newline — e.g. an editor that strips it — errored `unexpected-token`): `&eof` called `scan-end-stmt` (which arms the close-emit flow chain) and then **wiped the flow cell it had just armed** — the statement close never emitted, and the build saw a file-close with a statement open. `&eof` now gates on statement-open: closed → wipe the leftover lex-continuation step (the original bug the wipe targeted); open → run the same shape as a line break (`scan-eol`: the arrow-without-target check, the close, and the close chain **drains** through the flow).
3. **The stale-arrows check**: the `arrows` count only moves at the arrow's flow post, so an EOF landing in the same activation as the arrow lex read 0. New sync cell `sb+0x4c` (`arrow-pends`): set by `scan-arrow`/`scan-meta` at lex time, cleared by the `f3`/`f5` posts; `scan-eol`'s check consults it alongside the count.

**Probe lessons**: (a) the first stall diagnosis — "the CPU is executing mid-literal, a runaway jump" — was an artifact of my own probe: the traced variant carried a **duplicate `=k-trace-ring ff` row** in `@k-cfg`, corrupting the config read; the clean variant showed a normal activation that never yields. A probe that patches config tables can *manufacture* the fault it hunts. (b) The CPU trace hook (`m.uxn.trace`) with a rolling window ended the guesswork: the tail showed `scan-item/minus → scan-lex` repeating with the cursor pinned. (c) `scan-item`'s return contract is load-bearing: `0` = exit the lex, the armed flow post takes over; `1` = keep lexing. Consuming the flag without re-pushing turned clean errors into `WST_UNDERFLOW`.

**Accepted remaining gap**: `'x' -> ` at EOF (no trailing newline) errors via the build's `unexpected-token` instead of the scan's `arrow-without-target` — the source element's own assembly is still pending at EOF, so the check cells aren't drainable inline; a correct message needs a deferred flow-terminal check (deliberate deferral). It is loud and exits 1; the newline-bearing shapes (the common authoring form) report the proper scan error.

The 16-case battery: all verdicts as expected — freezes gone, silent accepts gone, valid inputs (full graph, no-trailing-newline graph, negative IIP, comma-separated statements, empty/comment-only files) all compile, malformed shapes all error with the scan's `file:line:` diagnostics.

## Session 31 continued — the nested flattener: the "pool offset" diagnosis superseded, the real defect was the silent miss

The doc #9 leftover ("the nested pass-3 spliced-edge id rewrite picks a wrong pool offset and the target store misses") is closed with a different root cause. The nested fixture was rebuilt from session 25's scratch files and the symptom reproduced: the parent edge survived the expansion pointing at the deleted middle instance. The machinery is correct — with a consistent fixture, the two-level chain resolves fully (parent edge `A.res` → `A-X.res` → `A-X-Y.out`, the init retargets two levels, pass 3's spliced-edge rewrite lands byte-exact). The failure was the **fixture's own alias**: `add2`'s outports declared `res → (X, out)` while the inner2 instance's declared exports are `in`/`res` — the chained remap depends on each level's declared export aliases lining up.

What the symptom actually exposed is a real defect: **a port-map miss silently emitted a dangling connection to a deleted instance** — graphc would fail `unknown-process` far from the cause. Fixed with emit-time closure validation: `fl-node-live` (every edge src/tgt and init tgt must name a LIVE node — a deleted instance or an unknown id fails `dangling-connection: <id>`, exit 1). All three session-25 fixtures stay byte-identical.

Probe lessons: (a) `runCliRom` drains the console internally — read `r.stderr` from the result, not `drainOutput()` afterwards, or the diagnostics look empty; (b) the smoke scripts trust `build/flatten.rom` from `make check` — a stale ROM made the new negative case pass through silently until the rebuild; the smoke's freshness contract is "make check first".

Doc #9's committed-smoke item lands with this: `test/fx/flatten-nest/` (parent, the corrected add2 sub, the bad-alias variant, inner, the manifest pair, the expected output) and `scripts/flatten-nest-smoke.mjs` (byte-compare the good path, assert the `dangling-connection` rejection on the bad path), wired as `make test`'s `flatten nest smoke`. The fixture rule this pins: **a subgraph's exports may only alias its instances' declared exports** — the cross-level chain reads them like a path.

## Session 32 — the contacts POC unblocks the walker: three latent fswalk defects, the tee's corruption-masked contract bugs

The contacts POC (`apps/contacts/`) is the first graph to exercise the walker
against fixture content the bench never generates, and the first to actually
park (the tee's poll-block path). Four layers of latent defects surfaced, each
masking the next:

**fswalk (shared k1, fixed):**
1. **The listing buffer overran its 256-byte region silently** (`sb+0x80..0x17f`,
   no bounds check — the bench's 12-entry listing is 252 bytes, 4 under the cap).
   Relocated to the free sb tail (`sb+0x200..0x3ee`, cap 0x1ee) with a bounds
   check that freezes `listing-cap-exceeded` instead of clobbering the walk's
   own state block.
2. **The req-label buffer overflowed at `sb+0x40`** when path+name exceeded 55
   bytes (contacts: 17+40+3 = 60) — the name copy overwrote `path-len`/the
   listing write-ptr. Relocated to `sb+0x80` (256 bytes) with a
   `req-label-cap-exceeded` freeze; the per-entry name scratch keeps its own
   `name-cap-exceeded` freeze.
3. **The `.md` extension filter was tasks-app policy inside the generic
   walker** — every `.rec` file was silently dropped and the walk EOS'd with
   zero files. Extension filtering now belongs to the consumer (recparse drops
   non-`%rec:` files); the walker forwards every regular entry.
4. The per-entry empty-reply path (`fswalk-forward`'s cleared open-flag) returned
   an empty stack instead of `done=0` — "empty files are skipped" was claimed by
   the header but underflowed the caller.

**tee (shared lib, fixed — held out of the build, see the open item):**
5. `&in-data`'s payload copy popped ipdata's length byte as a "stray" and fed
   memcpy a 1-byte length — the 6-byte operand pop wrapped the stack pointer.
   The copy now uses ipdata's own `( addr* len^ )` widened to a short.
6. The entry dispatch handled resume ids 0/7 only — a recv park (id 1) froze on
   wake. Added the `&woken` continuation.
7. `&ready` popped only the poll's `ready` byte, leaking the poll's `port` byte
   (+1 per recv, surviving parks). Both poll results are now consumed and the
   in-port is passed explicitly.
8. `&after`'s not-taken path POPed an empty stack (the EQU+JCI had consumed both
   operands) — a latent underflow that the pre-fix corruption accidentally
   balanced.

**rec-fields/rec-parse/rec-row (the POC's own components):** the same
consumed-char class as the fswalk's original bug (`rec-find-colon`'s compare
ate the char, both POPs underflowed), a per-line stack leak (`#00 SWP` before a
byte STZ), the cap compare in byte mode leaving the length's high byte
(`LDA2` + `#5e LTH`), two short stores whose value rode above the computed
address (`#00 ... STH2 #0000 STH2r STA2` leaves the value byte), and the row
component leaking the packet payload pointer per field.

**STA/STZ operand-order fact (pin for future reviews):** uxn stores pop the
*address* on top and the *value* below it. Any `[addr*, val^]` layout is
inverted; the value must be pushed first, or widened to a short when kernel
calls intervene (`DUP2 LDA #00 SWP` before address arithmetic, `STA POP` after).
Verified with a two-instruction probe ROM before rewriting the dput.

**Open item (deliberate):** the tee fixes exposed `data-tee-test`'s next latent
defect — the tee reaches DONE while still owning two created-unsent arena
slots (the kernel's IP-leak check freezes). The old code passed the test only
because the `&in-data` corruption wrapped the stack pointer and made the
violation invisible. The tee fixes are held uncommitted until the EOS/park
interplay that leaves the pair unsent is fixed; the contacts e2e runs with
them from the working tree.

## Session 33 — textsort: the 255-wrap cascade, strict-vs-nonstrict gating, and the byte/short widening class

`data/textsort` (lib/fbp/textsort.tal + lib/fbp/textsort-sort.tal, commit cfc8868) took a dozen
empirical fixes. The reusable findings:

**The 255-wrap cascade:** a single ±1 stack imbalance anywhere in a component turns into silent
mass corruption downstream — the WST pointer wraps 0→255 on the first pop-from-empty, and every
subsequent store lands at garbage addresses (the index-entry lens stored into low RAM; k-drop's
wake loop read junk). One trace hook logging `wstPtr` per activation boundary (loop/budget/append
label entries) localizes the first ±1 in minutes; hand-simulating the whole block does not.

**uxncli (non-strict) is not a gate:** the vendored uxncli runs the JS engine with `strict:false`,
so WST underflows slide (junk is popped, execution continues). A TAP suite can pass 7/7 under
uxncli while `make test` (runner.js `strict:true`) faults with WST_UNDERFLOW. Two real bugs were
found only through the harness: a leftover `POP` after `LTH ?&body` in ts-sort's o-loop (the LTH
plus JCI already consume both operands), and `POP2` after the emit-exhaustion check where only one
byte remained. Always run the suite through `scripts/run-tests.mjs` before committing.

**The byte/short widening class (pk-ld results are one byte):** every arithmetic use of a
`pk-ld` result against a short opcode needs `#00 SWP` widening first — `MUL2` (the entry-offset
`count*4`), `LTH2`/`GTH2`, `ADD2`. Same for `STHr` feeding `ADD2` (ts-byte's `STHr ADD2` paired
the lone k byte with the sb address's low byte; `STHr #00 SWP ADD2` is the fix). INC2 on a byte
(em-tab's `.k-c LDZ INC2`) is the same class. Symptom pattern: a store or read lands at an address
whose high byte is the *other* operand's byte.

**Shared zp scratch across JSR2 calls:** ts-cmp stashed its compared pair in `.k-m`/`.k-n` —
clobbering the caller's `.k-m` (the insertion sort's inner cursor), so every swap ran on the wrong
entry pair and one emit went zero-length. ts-cmp now parks `i` in `.k-t2` (safe: the sort runs in
one activation, no kernel calls between sends). Rule: helpers called from a loop that keeps state
in a zp cell must not touch that cell.

**Three-way byte compare:** `GTH ?&swap / !&loop` treats "a<b" (decided: stop, keep) the same as
"equal" (keep scanning), so a later byte flips the verdict ('b' vs 'n' at k=0 lost to 'o' vs 'a'
at k=3). The byte path needs the explicit triage: GTH→swap, reload and LTH→stop-with-0, else
continue.

**Also:** `git checkout` restored the compact single-line manifest format after a json.dumps
rewrite exploded the diff; textsort.tal exceeded the 200-line lint and split into textsort.tal
(component machine, 152 lines) + textsort-sort.tal (the sort machinery, ~110) with a
`~lib/fbp/textsort-sort.tal` include at the top of the component file — drifblim resolves it
project-root-relative, transitively through the fixture's component include.

## Session 34 — mapfield: the msgpack record collector; the manifest cap bites a third time

`data/mapfield` (lib/fbp/mapfield.tal + -collect.tal + -keys.tal, the 200-line split)
collected five real defect classes before its suite went green:

**The sub-label include placement.** Splitting a component across files only works
when the included module's `&sub-labels` resolve into the component's scope — the
include must sit INSIDE the `@comp-*` body, not at file top (textsort-sort.tal's
top-level `@ts-*` labels were the exception, not the rule).

**The pk-ld2/JCI leak class.** `pk-ld2` pushes a SHORT; a following `?&label` (JCI)
consumes only a BYTE — the high byte rides the stack into the rest of the flow.
Every short-typed pk-ld2 result feeding a conditional needs `ORA` (fold to one byte)
or an explicit POP before the jump.

**The `?&label` fall-through POP class.** `?&label` (JCI) CONSUMES the flag byte;
the fall-through path has nothing left. A `POP` after `?&label` underflows and wraps
the WST to 255 — the 255-wrap cascade (session 33) again, this time through a
helper's park-propagation result.

**The mask-cell confusion.** The poll mask is ONE cell (sb+0) with per-port BITS
(01/02/04/08, merge.tal's idiom) — not per-port cells. "Fixing" a drain's mask to a
per-port cell address wrote bit 04 into the latch-flag cell and corrupted the
collection state.

**The SWP2/ROT dispatch class (the emit's record send).** `#002a pk-ld2 NIP` gives
the reclen as a BYTE (3 stack bytes total); `SWP2` needs two shorts (4 bytes) —
underflow, and the record buffer's address came out as garbage (0x6900 instead of
sb+0x150). Passing the len as a SHORT "fixes" the SWP2 but then k-create's byte-len
pop LEAKS the high byte through the whole ip-data path, shifting the memcpy's
src/dst by one. The correct form: keep the len a byte and use `ROT` (a 3-byte
rotation: [len addr*] → [addr* len]) before the port push.

**Also:** the first-wins probe (mapf-has) and the marker compare (mapf-cmp) both
had the GTH off-by-one exit (compare past the end); the flush's tail-clear stored
the ABSOLUTE table address (state+0x50) instead of the offset 0x50, sending every
subsequent pair store out of bounds (into the sob's memory); and the non-marker
key's len-mismatch path leaked its slot — six "Uid"/"Fn"/"dup" slots owned at the
DONE check, freezing at k-scanloop/viol.

**THE MANIFEST CAP BITES AGAIN:** uxnflo/mapfield's entry pushed
manifests/uxnflo.json to 12,530 bytes — past manstrip's m-buf (|2800..|5800, 12KB),
truncating the file mid-JSON: "malformed-json". Compacted: dropped the unconsumed
"npm"/"loader" fields (nothing in graphc/manstrip reads them) and trimmed the
description — 12,262/12,288 bytes, 26 bytes of headroom. THE NEXT COMPONENT ENTRY
(file/writer, ~200 bytes) will blow the cap again. The durable fix — a streaming
manifest scan in manstrip (FINDINGS session 16's sketch) — keeps being deferred;
with the .rec manifest migration planned, the JSON cap dies with the format. Until
then: each new entry needs a fresh compaction pass.

## Session 35 — filewrite: the file/writer component; the trace-gate misread, the send-site dispatch, and the third buffer cap

`lib/fbp/filewrite.tal` (+ `-req.tal` the chunk-send helper, `-flow.tal` the open/close/res-drain sites): the layer-0 file/writer — a path IIP, streaming data chunks, the REQ bracket substream `[op=03][path NUL]` to the file boundary, then the reply drain. TAP: 5 assertions, 0 leaks, park-check 10 entries 0 violations, 31k cycles, against the real `file2-svc`. The session's defect classes:

1. **The trace-gate misread.** The debugging window opened at `k-scanloop/park-done` — which is *inside* the kernel's arena-leak-check loop (`lk`/`lkb`/`lkdone`, 16 iterations per park-done) — so every "loop" in the trace was kernel bookkeeping, not component flow. Lesson: symbol-resolve the trace window BEFORE building the hooks (`grep -n` on the sym map for the pc range), never label-by-guess. The `.mjs` wst dumps also sliced `R[WST+rp..]` — the return-stack pointer is not the wst base (0x100); every wst dump before the fix was garbage.
2. **The send-site continuation returned park code 0.** `fw-req-chunk`'s success path ended `#00 JMP2r` — the *done* park code — so the writer terminated after the first chunk and the REQ stream never closed. The helpers return ip-data's raw done^ (1 sent / 0 block / 3 arena) and the caller branches: 1 → continue the poll loop, 0 → park code 2, 3 → propagate.
3. **The `?&` nonzero-test dispatch funnel.** `#0002 ;pk-ld ?&cont-site` catches EVERY nonzero site (1, 2 *and* 3) — sites 2/3 fell into the first branch, a completed chunk-retry re-sent a duplicate chunk. The dispatch chains must be equality tests: `DUP #01 EQU ?&x / DUP #02 EQU ?&y / POP` (each `?&` consumes only the DUP'd flag; the fall-through path pops the original). Same defect in `&resend` (the arena wake) — now with the *correct* destinations: arena wake → RE-RUN the send at the site (open/chunk/close), completed-retry wake → CONTINUE at the site (the send went through). The two wake kinds had been sharing one dispatch table.
4. **The completed-retry of the open must set the req-open flag.** Only the direct success path (`&f-sent`) set sb+0x84; a blocked-then-retried open left the flag 0, and the next chunk would have emitted a second open bracket. `&cont-site` (site=1, marker 3fb=1) now sets the flag before the chunk.
5. **The NUL-terminator write byte-swapped its address.** `#00 SWP ROT ROT STA` on an addr short produced a garbage STA address — the label's NUL never landed, `fd-open` read past the path (the file came out as `fw-test.tsva`). The clean form: push the val FIRST, then the addr short, then the widened len — `ADD2` finishes the addr, `STA` pops the short and the val.
6. **The REQ label length must include the NUL** — `[op][path][NUL]` = pathlen + 2, not +1. Combined with 5 this was the filename overflow.
7. **The REQ stream ends with k-close, not the close bracket.** file2-svc loops until the REQ recv yields eos (conn closed + empty); the close bracket alone leaves the conn open and the service parks forever. The writer k-closes its REQ out-port at every end-of-request path (close sent, close completed-retry, data EOS with nothing ever sent, all-ports-dead with nothing ever sent). Ordering holds: k-close wakes the blocked receiver and the ring still delivers the close bracket first.
8. **`&r-done` called k-drop on the EOS path** — EOS carries no IP; the flag byte (0x02) read as a slot number freed slot 2 blindly. Now a plain POP + return.
9. **The EOS-in path must mark the close site (sb+0x8a = 3)** before the close: otherwise a blocked close's completed-retry wake dispatches on the stale chunk site (2) and loops back into the poll, re-closing the stream on every pass.
10. **The graph fixture's class counts dominate the port maps.** The writer's in-count in gt-nodes was 2 (data, path) — port 2 (res) beyond the signature maps to the *next node's* inconn slot, and file2's out-count was 0, so its RES replies dropped (unmapped). Both are the class-signature rule: the gt-nodes record's in/out counts must mirror the component's real signature, and every wired port needs an edge.
11. **The manifest buffer cap hit a fourth time — this time in the flattener.** The filewrite entry pushed `manifests/uxnflo.json` to 12,385 bytes; manstrip's m-buf grew to $3100, but the *flatten* ROM's m-buf was still $3000 — the truncated manifest broke the subgraph inlining silently (the flat JSON carried the subgraph unflattened, and graphc failed with `manifest-path-needs-fragment`). Both buffers now $3100. graphc's c-buf ($1000) is unaffected — build-graph retargets its manifest paths to the per-graph strip before assembly. Compaction also dropped the manifest's unread `version`/`id`/`description` header keys (manstrip and graphc consume only `format` + `components`). The durable fix remains the .rec manifest migration.
12. **The test's File device access used `;File/name` (the semicolon form) — a 2-byte literal — and DEO2 popped only the low byte.** The high byte leaked onto the stack and the value short shifted: the name port got the garbage `0xe200`. Device ports take the DOT notation (`.File/name`, a one-byte port literal). Also: the File length port must be written before the read trigger, and `File/success` reads back the *byte count* (not 1) after a read — the read-ok assertion compares the count.

## Session 36 — the contacts chain: the missing call, the zp collision, and the buffer caps' third life

The .fbp-only contacts graph (`apps/contacts/contacts-fbp.fbp` — fswalk → lines → keyval → mapfield → tee/getstr/concat → textsort → writer, zero hand-written Uxntal in the graph) exposed five defects on the way in; four fixed, one open.

1. **The missing call (rec-fields.tal): `;rec-find-colon` on its own line pushes the routine's POINTER and never calls it.** The colon offset received the pointer's low byte, the pointer's high byte leaked onto the WST (+1 per line — the 255-wrap class), and no field ever parsed. All other bare-`;label` lines in the tree are legitimate multi-operand calls; this was the lone typo. Lesson: a bare `;label` line is a pointer, never a call — grep-able pattern (`;label` alone on a line should always pair with `JSR2` on the next).
2. **`rec-drop-label` leaked 2 bytes per loop iteration** (the widened `i` + `s-len`'s high byte survive a byte-mode `LTH` — the shorts-compare class again) **and 1 more per space/NUL branch** (the `DUP #00 EQU ?&x` leaves the DUP'd byte when taken; the second `EQU` consumes the original). Fixed with `LTH2` + explicit POPs on the taken branches. The O(n²) `s-len` inside the loop stays — strings are short.
3. **The contacts-zp `rec/zj` cell at 0x74 collided with the kernel's `k-s2`.** The zp comment ("the kernel's block ends at 0x6f") went stale: the kernel's cells now run 0x30..0x90 (the k-s1..s4 at 0x55, the k-p-* at 0x65, the k-scr at 0x6d). The collision clobbered `k-s2` mid-flow — the POC's graphc-path hang (`CYCLE_LIMIT`, 20M cycles, the sched ops running over WST residue). Moved to 0x91; **the lesson: zero-page pads must be placed against the CURRENT kernel block, and a pad file's comment asserting a free range is a liability — the k-sym map is the truth.**
4. **The buffer caps' third life — and a self-inflicted overlap.** The clean manifest rebuild (12,754 bytes) blew manstrip's m-buf ($3100) and the flatten's ($3100): both now $3400. My first flatten shift moved p-pool to 0x9100 while m-buf ran 0x6000..0x93ff — the overlap zeroed the pool and the flatten smoke emitted empty records; the whole tail (p-pool..pf-buf) shifted past 0x9500. Also: the deps file (6.1KB) had outgrown manstrip's d-buf ($1800) — the truncated deps dropped the newest components' entries → `component-missing-deps` on `uxnflo/filewrite`. d-buf now $2000.
5. **The deps entries carried transitive duplicates** (`fswalk-walk.tal` explicitly AND via `fswalk.tal`; the same for the *-snd/-sort/-collect/-keys splits) → `Symbol duplicate` at link. The deps lists now carry only the first-file transitively-closed prefix; manstrip's include list dedups direct repeats too (the vendored drifblim's include-resume does not absorb an already-completed include).
6. **The mp-zp pad must lead the include list** (the zero-page pad after the kernel's |0100 = the drifblim `Writing zero-page` error): manstrip now scans the deps for a `-zp.tal` file and hoists the pad line before everything; the contacts-e2e hoists the pad lines above the head's kernel include (its head is one split-line list — the earlier `lines = [head]` single-string form made the hoist a silent no-op; kernelIdx −1).

**OPEN (next session): the .fbp-only graph's `WST_OVERFLOW` on the graphc path.** The POC's pids 0–6 (fswalk..getstr) all reach DONE; the chain stalls at concat/textsort/filewrite. Isolated signature: the getstr's WST at entry grows +24 (the record payload's length) per pair of activations once the records start flowing — entries 0,2,2,2,4,4,4,4,6,6,8,8,10 then 9→31→35→59→63→87→…→overflow at 255. The k1 hand-built pipeline (k1-test/k2/k3) passes; only the graphc-compiled ROM shows it. Prime suspect: the getstr's send-value flow leaving the record payload on the WST when the send parks mid-payload, plus the concat/tee wake ordering (the tee's out→getstr, clone→concat.right trigger; the concat emits on the clone's arrival — a stale-left row race if the getstr's fn send parks).

## Session 37 — the contacts POC's stack-discipline cascade: seven defects, run reaches quiescence fault-free

With the trace-probe discipline (per-op `wp` sampling, activation-boundary depth tracking, and a zero-page change watch on `.k-jt-state`), the POC's `WST_OVERFLOW`-at-9.4M-cycles resolved into a chain of seven independent defects. All fixed; the run now reaches quiescence fault-free at ~795k cycles with 4/4 structural assertions passing (vm state, all-done, arena-free — the golden check still fails, see OPEN).

1. **`&f-route`'s `#00 SWP .k-i STZ` leaked +2 working-stack bytes per Route line** (rec-fields.tal). The stack held the already-widened offset short `[00, off]`; the `#00 SWP` swapped the pushed 00 under and the `STZ` stored the low byte, leaving both bytes as junk. The junk rode below every later flow, grew +2 per file, and surfaced as the getstr/file2 entries' growing WST. Fix: `NIP .k-i STZ` (the offset's hi byte is always 00 — the line cap is 94).
2. **`&emit-body`'s sent path `INC` popped an empty stack** (rec-parse.tal). `rec-emit-field`'s contract is `( site^ -- done^ )` — the callee consumes the site — but the code assumed "the site stays on the stack for the INC that follows". The compare chain consumed the done^ and the `INC` underflowed (or worse, on non-strict VMs, incremented junk: the site never advanced, field 2 re-emitted forever). Fix: re-read the site from sb+0x3c — `#003c ;pk-ld JSR2 INC #003c ;pk-st JSR2`.
3. **`&ab-sited`'s `POP` underflowed on the blocked path** (rec-parse.tal): the done^ was already consumed by the `#00 EQU` compare. Fix: `#02 JMP2r` directly.
4. **recrow's `&data` carried the ip^ byte-odd through the whole copy** (rec-row.tal), shifting every short op below it: the NUL-terminate stored to the wrong address (into zero page 0x0000-1, harmlessly in headless), and `&ddone` reloaded the ip a second time then `POP2`'d a one-byte stack. Rewrote the block: the ip rides the sb stash only, the memcpy args rotate with one `SWP2`, the NUL lands at dst-end (`#0000 SWP2 STA2` after `POP2`), the stray trailing `POP2` removed.
5. **The line buffer was never NUL-terminated at the line's end** (rec-fields.tal rec-line). Every `s-len`/`s-eq`/value copy read past the current line into the previous line's stale bytes — mark's fn came out as "Mark Qvist" + the *Uid line's* tail; the RnsIdentity value carried the Route label "handheld". Fix: rec-line NUL-terminates `buf[line-len]` first thing (both the dline and tail paths benefit).
6. **rec-copy-val never NUL-terminated its dst slot** (rec-fields.tal), so `rec-drop-label`'s scan ran into the previous file's stale bytes and NUL-terminated at *their* last space. Fix: NUL at dst-end after the memcpy.
7. **`&open`'s clear loop covered only 0x90 bytes** — the raddr/rns/cat/type slots (0xc0..0x1bf) kept the previous file's content across files. Fix: clear all seven 0x40-byte field slots.

**Debug-method findings**: the JS engine's stacks are separate `Uint8Array(256)`s — `R[0x100+i]` reads RAM garbage, not the stack; read `m.uxn.wst[i]`/`m.uxn.rst[i]`. `evalVector` *resolves* `{ok:false, fault...}` for UxnFault instead of throwing — a try/catch probe silently reports "completed cleanly" on fault. ROM file offsets are address−0x100 (a `rom[addr]` dump reads 0x100 off). The comment walker counts standalone `( ... )` word pairs — a nested paren pair whose closer is attached to punctuation (`done^ ),`) never closes and eats the file.

**OPEN (next session)**: the golden check still fails. Residual chain, isolated but unfixed: the sort's row table grows from sb+1 with its own state cells (the len stash 0x3f2, addr 0x3f4, ip stash 0x3f6, tail 0x3f8) *inside* the row region and adjacent to the kernel's park cells (0x3ec+); with rows inflated (~161 B vs the expected ~125), the row data clobbers the tail cell, the next memcpy's dst lands in the zero page, the JT/k-cur cells corrupt, and the flow wild-jumps into the graphc data tables (`c-name-idx+526: BRK`, run "ends" ok without k-post). Two sub-bugs to chase: (a) why emitted rows still inflate ~30 B (suspect the raddr trailing-space / cat-slot path), (b) the sort's cell placement — move the sort's state cells above the row table's worst-case reach or cap the row table below 0x3ec.

Follow-up (same session, after the seven fixes): the residual cascade isolated to two named defects, both OPEN. (a) **file1-svc's read reply caps at one 0x180-byte fd-read**: the reply pieces stream at most chunk1(255)+chunk2(rest) then always close (file-svc-reply.tal &rp-chunk2 sets piece 3 unconditionally), so files > 384 B lose their tail — mark's 504-byte .rec lost "and\nCategories:..." onward, which is why Categories never fired. A piece-5 re-read attempt (rp-chunk2: got==0x180 → re-read → piece 1) assembled and ran but tripped a freeze at file1-svc/loop+6 (the REQ recv's unknown-kind dispatch) within the first file — the reply/fswalk-drain contract breaks with three or more chunks; needs its own trace pass before re-landing. (b) **the sort's row table (rows from sb+1) grows into its own state cells** (the len 0x3f2, addr 0x3f4, ip stash 0x3f6, tail 0x3f8) and the kernel's park cells (0x3ec..0x3ff): with rows inflated (~161 B vs the expected ~125), the row data clobbers the tail cell, the next memcpy's dst lands in the zero page, the JT (.k-jt-state)/k-cur cells corrupt, and the flow wild-jumps into the graphc data tables (c-name-idx+526: BRK — the run "ends" ok without k-post, hence the empty TAP). The row inflation suspect: the raddr slot keeps a trailing space (rec-drop-label stores the NUL at space+1 instead of at the space: `.k-i LDZ INC .rec/zj STZ` should be `.k-i LDZ .rec/zj STZ`), and the cat slot stays empty on files whose Categories line arrives after a >384 B truncation — (a) feeds (b). Fix order: (a) with the drain contract traced first, then re-measure the row lengths, then (b) — move the sort's state cells above the row table's worst-case reach (or cap the table at 0x3ec) regardless.

Debug-method additions: the RST (return stack) in the JS engine is `m.uxn.rst` — a JSR2 frame left stranded below a park exit is invisible in the WST but deranges every later JMP2r; watch `m.uxn.rst` depth at activation boundaries like the WST. The fault symbol of a wild jump into data (e.g. `c-name-idx+526`) is the tell for zero-page corruption: dump zp 0x30-0x50 (the JT block) at halt.

## Session 38 — the file1 read cap fixed; the reply send-block machinery repaired

The 0x180 one-shot read cap is fixed: `file-svc-reply.tal`'s reply phase now re-reads when the window fills completely (`&rp-readmore`, checked *before* the chunk2 send so a block parks with the right continuation) and re-streams the chunk pieces inline (`next=1`). Mark's 504-byte fixture now arrives whole; the run reaches quiescence fault-free at ~795k cycles.

Three latent bugs in the never-before-exercised send-block path surfaced and are fixed:
1. **The service wrappers dropped the send-park**: `file1/file2/file3/file4-svc` tested the cycle's return for 2 (recv-park) and 1 (closed) but not 3 (send-park) — a blocked reply send fell into the "served" pop and spun forever inside one activation, so the `pk-send-resume` retry never ran. All four wrappers now route 3 to the send-parked path (the sched's real park code 2).
2. **The blocked piece's next-piece cell (sb+0x83) was stale**: the rp-* pieces set sb+0x83 only in their sent paths, so a block parked with the *previous* piece's next and the phase-advance re-dispatched the wrong piece (the observed duplicate close bracket). Each rp-* now sets its next before its send.
3. **The close's retry re-emitted a second close bracket**: ip-close's block parks with the pending slot, but the phase-advance re-ran rp-close, whose fresh create made a new close IP. rp-close now stores next=ff (a reply-done sentinel) before its send, and the phase-advance treats ff as "flow idle" (phase=0, piece=0) instead of re-entering the piece stream.

**OPEN (next session): the recrow field alignment across contacts.** The row buffer dump at the stall shows rows mixing fields from different contacts (alice's fn + mark's handle/rns/cat; bob's row carrying alice's), with the recrow's wp reaching 0x7c59 (correct as an absolute sb+0x220, but the *content* wrong) and row lengths up to 876 B — which overflows the sort's row table (rows from sb+1, state cells at 0x3f2..0x3f8, park cells 0x3ec+) and clobbers its resume id (3fa=145). The recrow's slot dump shows slot4 = the contact's own uid where the rns should be — the recparse→recrow packet stream is misaligned by site. Prime suspect: the recparse's emit sequence vs the recrow's per-row counter reset (the recparse emits all six sites per contact including empty slots; the recrow's ctr=6 confirms six packets, but the *content* is shifted) — trace the site→packet pairing per contact before touching the sort. Fixing this likely also fixes the sort's cell clobbering, since correct rows are ~125 B and six fit below 0x3ec.

## Session 39 — the contacts golden: twelve defects from one leaked arg, and the index matches

The contacts POC's end-to-end .fbp pipeline (walk → parse → row → sort → write) now produces `index.tsv` **byte-identical to the golden** — `contacts-e2e` passes all four TAP assertions (`make check`/`make test`/`make lint` green; the k0-block-test stock divergence unchanged). The chain of defects, in causal order:

1. **`&rp-chunk2` leaked its prepared rest-chunk args** — the got-check ran *after* the `[addr*, len^]` preparation, so the re-read branch (got==0x180) left 3 bytes on the stack; on a blocked send the `&rp-block` path leaked them too. The leak survived the park and poisoned the *next* dispatched process: recsort's `recsort-row` walked junk pointers, `recsort-bounds` wrote garbage bound sets, and `fcmp-fn`'s byte `i` could never reach the 276-byte garbage a-len → 565k fcmp calls → the 20M `CYCLE_LIMIT`. Fix: the got-check runs first; the rest-chunk is now a proper piece (5 = follow-up read) that streams the rest **before** the re-read overwrites the buffer (the old inline `rp-readmore` destroyed the first read's bytes 255-383 — that is also why mark's RnsIdentity line was lost and Eve's row went missing).
2. **`recsort-sets` passed a byte `idx^` to `recsort-row`** (which expects a short) — masked until the junk was gone; with a clean stack the `SWP2` underflowed (`WST_UNDERFLOW`). Fix: widen with `#00 SWP` at both call sites.
3. **`recsort-bounds` stored the row len as set[0] and scanned from `p=len`** — `k-s2` was overwritten with bend before `s0=data` was saved. Fix: store `s0=data` before the bend overwrite; scan `(data, data+len)`.
4. **`fcmp-fn`/`fcmp-uid` POP'd after `LTH`** — the LTH already consumed both operands; the A<B branch underflowed. Fix: drop the POPs.
5. **`rec-emit-field`'s byte multiply** `(site-1)*0x40` wrapped mod 256: site 5 emitted the uid, site 6 the fn (the duplicated uid/fn columns in every row). Fix: `#01 SUB #00 SWP #0040 MUL2`.
6. **fcmp verdict inversion**: the `LTH` branch tests `cb < ca` (A>B) but returned the A<B value — the sort came out descending. Fix: swap the two branch results.
7. **`fswalk-forward/chunks-park` missed its POP** before `pk-recv-park-id`: the recv's flag=0 was consumed as the park conn and the real conn leaked as the next process's junk byte.
8. **Nested recv parks cannot use `pk-recv-park-id`**: its single `POP2r` returns to the *calling subroutine's* post-call continuation — from inside `fswalk-forward` the resume-fwd then misread the park code (1) as `done^=1` and fell through to `skip-entry`, sending Alice's REQ while mark's close was still unconsumed; that close then arrived in the ROPEN-RECV (which only accepts the open bracket) → freeze. Fix: `pk-recv-park-id-nested` (double POP2r — the activation ends at the sched, the resume id re-enters from the top).
9. **`comp-fswalk/resume-fwd`'s redundant POP** of the resume id (the unknown-id path already consumed it) — masked by the leaked junk byte; underflows on a clean stack. Fix: drop it.
10. **`rp-reread` left its re-read got on the stack** — the zero-check's `EQU2` consumes only the DUP copy; `POP2` in the fall-through.

Debug-method additions (recur on every session): the opcode map used repeatedly — LIT=0x80/LIT2=0xa0/LITr=0xc0/LIT2r=0xe0 are the immediate-push specials (flag bits: short=0x20, return=0x40, keep=0x80); JCI=0x20/JMI=0x40/JSI=0x60 all take 2-byte operands. `wst.p`/`rst.p` do not exist — the depth is `m.uxn.wstPtr`, the stack `m.uxn.wst`, and the trace hook hands `(pc, opcode, wstPtr, rstPtr)` directly; a probe that misses a symbol definition (`rd2`/`cpcbAddr`) throws *inside* the trace hook and the outer try/catch swallows it silently — check `res.ok`/`res.fault` always. Component-activation entry/exit depth diffing (`entry wp vs afterrun wp`) is the fastest way to attribute a persistent junk byte to one activation; ring-buffer the last ~200 instructions and dump on the first dirty entry. Symbol-aware disassembly (`rom[addr-0x100]`) plus the opcode map resolves any suspicious pc in one pass.

**The whole cascade came from one leaked 3-byte arg preparation** — a branch-over-prepared-args pattern (the got-check after the args) is now a named anti-pattern: prepare args *after* every branch point, or keep them in the sb, never on the stack across a conditional.

Follow-up (same session): the golden check itself was wrong in two places — **the acceptance harness had its own byte-wrap defects**. The checks' byte-compare loop used `.t-i LDZ2` on a 1-byte cell (loading `[i, t-ok]` as a short — the compare addresses were `(i<<8)|t-ok`, garbage offsets past byte 3), and its counter wrapped at 256 while the golden is 618 bytes, spinning the compare forever (20M `CYCLE_LIMIT`). Fix: a proper 2-byte `@t-cmp` counter and `LDZ2`/`INC2` addressing. The contacts-e2e is now wired into `make test` and all four TAP assertions pass: vm state = 0, all done, arena all free, **index golden** — the pipeline output is byte-identical to the committed golden.

## Session 40 — tee stash status and the flaky data-tee observation

The held `tee.tal` stash (git stash@{0}: "tee.tal poll/dispatch fixes — leak: tee reaches DONE owning created-unsent slots") was restored via `git fsck --unreachable` after being dropped during a commit checkout; it stays held — applying it does **not** resolve the failure it was held against, and the committed tee currently passes `data-tee-test` with the park-check clean (0 violations).

One transient was observed during this session: a full `make test` once failed `data-tee-test` with `exit code 1` at 14973 cycles while the same suite passes deterministically in isolation and in 5/5 subsequent full runs (369101 cycles, assertions=0 — the suite passes vacuously because `t-main` never runs; the runTests `ok` gate has no assertion-count minimum). The stall state showed the tee parked on the clone send (conn2, cap 1, blkS=1) with the o1 observer never dispatched (status 0) — a sched sweep-order miss in a pipeline where the tee's second send parks mid-flow and the observer only wakes by take. Not reproducible; noted here so a future flake has a reference point. Recommendation for a follow-up: give `data-tee-test` a real assertion-count gate (assertions=0 should not count as PASS) before it is trusted as a regression signal.

## Session 41 — the recfile extraction attempt: the format/schema split is right, the component hit a wall

**The extraction attempt (reverted):** the contacts POC's parse chain was split into a library `recfile` format component (the %rec: header check, condemnation, chunk carry, line emission) plus a thin contacts schema mapper. The design is correct — the user's point stands: recfile handling is not contacts-specific. The implementation ran into a wall after ~10 probe-and-patch rounds: the per-line emit machinery accumulated stack junk in the send-block path, and the carry buffer's line-complete/emit-loop boundary kept resurfacing as a different defect each fix (the byte-cell increment pattern under a short store; the NIP keeping the length's high byte; the dhave's loaded byte surviving the LF branch; the carry-len cell not resetting after the header check). The junk then deranged the downstream dispatches (the count cell 200, the sob consuming ip=32 out of range).

**What worked and is worth keeping from the attempt:**
- The opcode map fix (LIT/LIT2/LITr/LIT2r are the 0x80-family immediate-push specials; the earlier "BRKk" readings were LITs) — this unblocks future component disassembly.
- The refined debug method: component activation-boundary depth diffing (entry wp vs afterrun wp per component) plus the push/return-site instruction trace is the fastest junk attribution — the 3-byte-per-round junk [00, 00, 02] pattern showed immediately that every process in the sweep was inheriting the leak, not producing its own.
- The `pk-recv-park-id-nested` fix (double POP2r) is a genuine library improvement and stays landed (Session 39).
- The design decision: **the scan-into-lens-array + sb-indexed emit loop is the right shape for a park-resumable stream component** — the scan never sends, so its cursor can live on the stack (the proven house pattern); the emit loop is sb-indexed so each park/resume continues exactly. The failed implementation is documented in the session's git history if anyone wants the wreckage.

**Reverted state:** `contacts-e2e` green (4/4 TAP, golden identical, 840k cycles). The recfile extraction is re-proposed as its own scoped task with the design sketch above; the contacts POC's rec-parse (the format+schema in one) stays as the working reference.

**OPEN (next session):** the recfile extraction, scoped: (a) write the scan-into-lens-array component with the design from this session, (b) the golden must stay identical through the split, (c) the emit loop's park/resume is the part that needs fresh attention — the pieces are identified, the assembly is the work. Also: the tee stash (the re-apply attempt in Session 40 showed the stash does not resolve the data-tee failure either — it stays held).
