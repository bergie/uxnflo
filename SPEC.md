# Flow-Based Programming with Uxn — Specification

SPDX-License-Identifier: CC0-1.0

To the extent possible under law, the copyright holders of this specification
have waived all copyright and related or neighboring rights to this document
under the Creative Commons CC0 1.0 Universal public domain dedication.

Version: **90K** (provisional). Status: **draft**, 2026-12-03. Nothing in this
document is frozen. Items marked **open** must be decided before freeze;
items marked **verify** are assumptions about Varvara or Uxn that have not
yet been checked against a running implementation.

Kelvin placement: Varvara (80K) supports this specification; this
specification supports platforms built on top of it, such as Volvelle (100K).
A supporting component is always cooler than what it supports. Degrees are
provisional until first release.

Depends on:

- **Varvara 80K** — the device layer. Stock, unmodified. This is the only
  platform this specification's normative parts may assume.
- **FBP Protocol 2.0** (draft) — the control and telemetry protocol. This
  specification defines a *runtime profile* of it and a Console binding for it.

## 1. Overview and conformance

### 1.1 What this is

Flow-Based Programming with Uxn defines how to run classical
(J. Paul Morrison style) flow-based programs inside a single Uxn ROM on a
stock Varvara machine, how to program such a ROM live, and how to record what
it does. It consists of:

1. an **execution model** — processes, bounded connections, information
   packets (IPs), brackets, initial information packets (IIPs), subgraphs;
2. a **runtime** — a kernel in a ROM that executes that model inside 64 KB;
3. a **component format** — loadable components written in Uxntal;
4. **device boundary services** — how stock Varvara devices appear to a graph;
5. a **protocol profile** — a subset of FBP Protocol 2.0, carried over the
   Varvara Console device;
6. **Flowtrace** — event recording in the FBP Protocol 2.0 trace format;
7. **authoring artifacts** — `.tal` graph and component sources, assembled
   with Drifblim or any conforming Uxntal assembler.

### 1.2 Design principles

- **Stock first.** Everything normative works on stock Varvara 80K with no
  host assistance beyond what Varvara itself defines. A host (a bridge, a
  supervisor, a platform such as Volvelle) may *add* capability — networking,
  access control, process launching — but a conforming runtime MUST NOT depend
  on it.
- **Host adds, never subtracts.** Any behavior a host provides is layered
  outside the ROM. The ROM neither knows nor cares whether its Console peer is
  a local pipe, a socket, or a mesh link.
- **Classical FBP.** Long-lived processes with blocking receive and send,
  bounded connections, strict single ownership of IPs, bracketed substreams.
  Not callback-per-packet event handlers.
- **Everything bounded.** Memory, queues, trace buffers and frame sizes are
  all fixed-capacity. Exceeding a bound is reported, never silently absorbed.
- **Legible artifacts.** A program is expressible as readable `.tal` source
  that assembles to the same runtime behavior as the live graph.
- **Additive evolution.** Unknown opcodes, events and fields are handled by
  the FBP Protocol 2.0 interpretation rules, not by version bumps.

### 1.3 Roles

| Role | Meaning |
| --- | --- |
| **Runtime** | A ROM containing the FBP kernel, loaded components and (optionally) the control plane. |
| **Peer** | The party at the other end of the Console byte stream: an editor, a CLI tool, an agent, another ROM through a pipe. |
| **Host** | Whatever runs the Varvara machine and may connect Console to something. Optional. |
| **Bridge** | A host component that connects Console to a larger network and enforces policy there. Optional. |

### 1.4 Conformance levels

A runtime declares which levels it implements in `runtime_metadata` (§7.4).

- **Level 0 — Kernel.** Executes the model of §3 with the memory discipline of
  §4. Has no control plane: its Console is entirely the application's. This is
  what a frozen application ROM is.
- **Level 1 — Control.** Level 0 plus the protocol profile of §7: graph
  mutation, component loading, run control, status.
- **Level 2 — Flowtrace.** Level 1 plus event recording of §8.

The words MUST, MUST NOT, SHOULD, MAY are used as in RFC 2119. Sections and
paragraphs marked *non-normative* are guidance only.

## 2. Terminology

- **Process** — an instance of a component with its own private state and
  its own coroutine context.
- **Port** — a named, numbered endpoint of a process. Input ports receive,
  output ports send.
- **Connection (edge)** — a bounded FIFO from one output port to one input
  port.
- **IP** — an information packet: a unit of data with an owner, a kind, a type
  and a payload.
- **IIP** — an initial information packet: an IP placed on an input port's
  connection at graph load time.
- **Bracket** — an IP of kind *open* or *close* delimiting a substream.
- **Yield** — a process blocking on `recv`, `send`, `create` or termination,
  returning control to the scheduler.
- **Quiescence** — the state where no process is runnable.
- **Vector** — a Varvara event entry point (Console, Screen, Controller,
  Mouse, ...).
- **Plane** — a graph instance in FBP Protocol 2.0. This profile serves the
  main plane only.

## 3. Execution model (normative)

### 3.1 Processes

A runtime hosts up to a build-time-fixed number of processes. A process is in
exactly one of these states:

| State | Meaning |
| --- | --- |
| `INIT` | Instantiated, not yet started. |
| `READY` | Runnable. |
| `BLOCKED_RECV` | Waiting on an empty input connection whose upstream is still open. |
| `BLOCKED_SEND` | Waiting on a full output connection. |
| `BLOCKED_CREATE` | Waiting for an IP slot (§3.4). |
| `DONE` | Terminated cleanly. |
| `FAILED` | Halted by a runtime-detected contract violation (§3.6). |
| `DISABLED` | Held by process control; queued packets are kept. |

A process is a long-lived coroutine. It runs until it yields or terminates;
the kernel never preempts it mid-step.

### 3.2 Connections

Each connection has a fixed capacity of 1 to *N* IPs, where *N* is a
build-time limit the runtime advertises. Capacity is taken from the edge's
`highWaterMark` metadata when present, else from the runtime-global default
(§7.3, opcode `0x46`), else from a build-time default.

- `send` on a full connection yields the sender (`BLOCKED_SEND`) until a slot
  frees.
- `recv` on an empty connection yields the receiver (`BLOCKED_RECV`) unless the
  upstream is closed, in which case it returns end-of-stream.
- Delivery is strictly FIFO per connection.
- An unbounded connection is not supported. A request for one (nil high-water
  mark) MUST be refused with `REASON.HARDWARE_CONSTRAINED`.

### 3.3 Information packets

An IP has:

- an **owner** — exactly one process, or the kernel while queued or free;
- a **kind** — `data`, `open` or `close`;
- a **type** — for `data` IPs, one of the value-model types of §3.5;
- a **payload** — zero or more bytes, up to the runtime's advertised `ip_max`.

Ownership rules:

1. `create` yields an IP owned by the caller.
2. `send` transfers ownership to the connection; the sender MUST NOT touch the
   IP afterwards.
3. `recv` transfers ownership to the receiver.
4. `drop` returns an owned IP to the free pool.
5. A process terminating while owning IPs is a contract violation (§3.6).

Large payloads do not belong in the IP arena. Bulk data stays out of band
(files, spools) and travels through the graph as references.

### 3.4 Blocking primitives

| Primitive | Behavior |
| --- | --- |
| `create` | Obtain an IP of a given kind/type/length. If no slot is free, the caller yields (`BLOCKED_CREATE`) until one is. **open** — alternative: fail immediately with an error. |
| `send` | Transfer an owned IP to an output port; yields while the connection is full. |
| `recv` | Take the next IP from an input port; yields while empty and upstream open; returns end-of-stream when upstream is closed and drained. |
| `drop` | Free an owned IP. |
| `close` | Close an output port; end-of-stream reaches the receiver after buffered IPs drain. |

IIPs are ordinary IPs delivered through `recv` on the target port. A
component reads configuration with the same primitive it uses for data.

### 3.5 Value model

The runtime declares the value-model profile name `uxn` (to be registered with
FBP Protocol 2.0, §4 `value_model`). Its types:

| Type | Representation |
| --- | --- |
| `bang` | Empty payload. |
| `boolean` | One byte, `00` or `01`. |
| `int` | 16-bit two's-complement, big-endian (a Uxn short). |
| `string` | Bytes. UTF-8 by convention; not validated by the kernel. |
| `buffer` | Bytes. |
| `bracket` | The `open`/`close` kinds of §3.3; may carry a label payload. |

There are no floats, objects or arrays. A value outside this model arriving
over the protocol MUST be refused with `REASON.PAYLOAD_UNSUPPORTED`.

### 3.6 Contract violations

The runtime SHOULD detect and report, at minimum:

- **IP leak** — a process terminating while owning IPs;
- **Bracket imbalance** — a process terminating, or an output closing, with
  unmatched `open` brackets on an output it sent;
- **Double use** — use of an IP handle after `send` or `drop`;
- **Arena or edge exhaustion** that would deadlock.

The offending process enters `FAILED`; the runtime emits a `0x04 ERROR`
flowtrace event naming the node and the violation class (§8.2). Violation
class names are strings in the event payload, for example `ERR_IP_LEAK`,
`ERR_UNBALANCED_BRACKET`. **open** — whether to freeze the whole network or
only the process.

### 3.7 Subgraphs

A subgraph is a component of kind `subgraph`: a graph definition wired as a
component. Because this profile serves the main plane only (§7.4), subgraphs
are **flattened at instantiation**: the runtime expands the subgraph's
processes and edges into the main graph and aliases exported ports onto the
parent's connections. Flattening has no per-packet runtime cost.

Telemetry attributes events to the main plane using the expanded node ids. The
`sg/<parent>/<node_id>` plane tree of FBP Protocol 2.0 is not materialized.

### 3.8 Scheduling and vectors

Execution is cooperative and happens inside Varvara vectors:

1. When a vector fires (Console byte, Screen frame, Controller, Mouse), the
   runtime's handler delivers the event to the owning boundary process
   (§6) as one or more IPs.
2. The scheduler then runs READY processes (round-robin among them) until
   quiescence.
3. The handler returns with `BRK`.

The runtime MUST leave both Uxn stacks empty at `BRK` and MUST NOT rely on
either stack persisting between vectors.

At quiescence with no process able to run and no external sender possible, the
network is *drained*. The runtime reports this as a lifecycle event (§8.2) and
idles.

The Screen vector fires 60 times per second whether or not there is work. When
idle, its handler MUST return immediately after a dirty-flag test.

### 3.9 Process context switching

A yield saves the process's working and return stack contents above the
kernel's base depths into the process control block (PCB); a resume restores
them. This is implementable on stock Varvara: `System/wst` and `System/rst` are
readable (giving depth), and stack bytes are removed with ordinary pops
(return-stack bytes via `STH`) and restored with pushes.

- Yield points are the blocking primitives of §3.4 only.
- Saved stack depth is bounded per process; exceeding the bound is a
  contract violation.

**verify** — stack pointer semantics (`wst`/`rst` read depth, write rewinds)
across the implementations that matter: uxnemu, uxncli, browser/WASM VMs,
embedded ports.
**open** — if a target cannot save and restore stacks, a *stackless* discipline
(yield only at empty-stack points, state in PCB memory) is the fallback; it
changes the component ABI (§5.4).

## 4. Memory model

The runtime fits in the 64 KB main address space. It MUST NOT depend on
`System/expansion` banks, which Varvara makes optional. An implementation MAY
use banks as an optimization when present.

### 4.1 Zero page

Varvara's reference describes device registers as memory-mapped over the zero
page. The VM's own device I/O (`DEI`/`DEO`) may in fact use a separate space.
**verify** which is the case across implementations.

Until verified, the following is normative:

- The kernel's zero-page use is kernel-private and small (a few pointers and
  flags).
- Components MUST NOT rely on zero-page contents persisting across a yield.
- A component's persistent state lives in its PCB-associated state block,
  accessed through a base pointer (§5.4).

### 4.2 Illustrative layout (non-normative)

The numbers below are estimates, not measurements, and exist to show the
shape. They will be replaced once a kernel skeleton exists.

```
0x0000-0x00ff  zero page (kernel scratch, current-PCB pointer)
0x0100-...     kernel code
               process control blocks, port and connection tables
               connection rings
               component code arena
               flowtrace event ring (Level 2)
               control-plane frame buffers (Level 1)
...-0xffff     IP arena (fixed-size slots)
```

A ROM image loads at `0x0100`. A runtime MAY export a memory image of its
kernel, tables and component arena as a standalone ROM (§9.3).

### 4.3 Bounds a runtime MUST advertise

In `runtime_metadata` (§7.4): maximum processes, maximum connections, maximum
connection capacity, IP slot count, `ip_max` payload, maximum frame size
(§7.2) and trace ring size.

## 5. Components

### 5.1 Kinds

The kind vocabulary is that of FBP Protocol 2.0 §6:

- `elementary` — a Uxntal code module implements it;
- `subgraph` — a graph definition (§3.7);
- `stub` — a declared signature with no implementation. Activating a stub
  yields a `0x09 STUB_ERROR`.

### 5.2 Naming

Components are named `namespace/name`, for example `bytes/split`. Names are
unique within a runtime.

### 5.3 Loadable binary format (draft)

An elementary component is delivered as one binary container:

```
header | code | footer
```

**Header** (fixed layout, draft): ABI version, in-port count, out-port count,
persistent state size in bytes, flags (stateful-compatible for hot-swap),
and a 32-byte `sig_hash`, all-zero when unknown.

**Code** — position-independent Uxntal (§5.5).

**Footer** (optional but RECOMMENDED) — component name, port names and
declared datatypes, as zero-terminated strings. A component with a footer is
fully self-describing: a runtime answers `0x24 COMP_DETAIL_RES` from it, and
an editor needs no separate schema.

**open** — length and offset fields cannot be computed inside the assembler,
as far as is known (Uxntal has no label arithmetic). Candidates: (a) a
packing step after assembly patches lengths and offsets; (b) sentinel-delimited
sections; (c) lengths derived from the framed delivery (`0x25` carries the
container as a MessagePack binary whose length is explicit). **open** — whether
`sig_hash` is precomputed at publish time and stored in the header, or computed
by the runtime (SHA-256 in Uxntal).

### 5.4 Component ABI (draft)

Components call kernel routines by absolute address through a stable jump
table at the start of the kernel. Draft stack effects (`( before -- after )`),
using byte-sized handles:

```
create  ( len kind type -- ip )      yields if no slot free
send    ( ip port -- )               yields while connection full
recv    ( port -- ip kind )          yields while empty; kind = data|open|close|eos
drop    ( ip -- )
close   ( port -- )
ipdata  ( ip -- addr len )
state   ( -- addr )                  base address of this process's state block
```

At entry a component receives control with empty stacks and calls `state` for
its persistent block. Persistent values live there, not in the zero page.

**open** — array ports (`index` in port references) are not supported in this
draft; a request using them is refused with `REASON.UNSUPPORTED`.
**verify** — the exact stack effects against the first kernel skeleton.

### 5.5 Position independence

A loadable component MUST be loadable at any free address in the component
arena without relocation. This requires:

- relative jumps and calls only (JMI, JCI, JSI);
- no absolute addresses of its own labels held across the load — data is
  addressed relative to the code or through the state base pointer;
- calls to kernel routines through the jump table.

Relative literal reach is limited; a component whose data does not fit within
reach SHOULD address it through the state block. **open** — whether to instead
specify a relocation table.

### 5.6 Libraries

Component libraries are plain `.tal` files, organized by domain
(`lib/fbp/bytes.tal`, `lib/fbp/stream.tal`, ...). The same file is valid for
live loading (assembled to a container) and for static inclusion in a graph
exported to `.tal`. Every component SHOULD be unit-testable outside the kernel
with a stub that provides the kernel jump table.

### 5.7 Hot-swap

Replacing component class *C* with *C′*:

1. load *C′* into free arena space;
2. wait until every instance of *C* is at a yield boundary (`BLOCKED_RECV` or
   `INIT`);
3. repoint each instance's saved entry address to *C′*, preserving its state
   block only if both versions declare the stateful-compatible flag;
4. free *C*'s code and compact the arena (safe because components are
   position-independent).

A replaced component whose instances are not all at yield boundaries MUST NOT
be swapped; the load is refused with `REASON.CONCURRENCY_LOCK`.

## 6. Device boundary services

Graphs touch the world only through **boundary processes**: ordinary processes
that own one Varvara device. Each device MUST have exactly one owner.

| Device | Boundary | Ports (draft) |
| --- | --- | --- |
| Console (`10`) | `dev/console` | out: `IN` (bytes); in: `OUT` (bytes). Present only when the control plane is absent or detached (§7.5). |
| Screen (`20`) | `dev/screen` | in: `DRAW` (bracketed draw-command substream); out: `TICK` (60 Hz frame sync), `SIZE` (width/height on change). |
| Controller (`80`) | `dev/controller` | out: `KEY` (button byte + key byte, read together in the same vector). |
| Mouse (`90`) | `dev/mouse` | out: `POINTER` (x, y, state, scroll; coalesced). Optional: no mouse need exist. |
| File 1 (`a0`) | `dev/file1` | in: `REQ`; out: `RES` (see below). |
| File 2 (`b0`) | `dev/file2` | in: `REQ`; out: `RES`. May be claimed by the runtime for the trace sink (§8.4). |
| Datetime (`c0`) | `dev/datetime` | in: `POLL`; out: `NOW`. |

Notes:

- **Two File devices only.** Writing `name` implicitly closes the previously
  open file and reads continue from the last position with no seek. Each File
  boundary is therefore a *service*: a single process serving one request at a
  time and replying on `RES`. A graph needing more concurrent files MUST
  arbitrate through these services.
- **File requests and replies** are bracketed substreams: a request names the
  file, the operation (read / write / append / delete / stat / list) and the
  length; reads reply with chunk IPs bracketed by `open`/`close`; failure is
  a reply carrying `success = 0`. Directory listings use the Varvara 80K
  line format (four detail characters, a tab, the name).
- **No mkdir, no rename.** A runtime MUST NOT assume it can create
  directories or move files.
- **No input backpressure.** Console, Controller and Mouse deliver whether or
  not the graph is ready. Each such boundary owns a bounded ingress buffer
  with a documented drop policy; overflow is an `0x04 ERROR` event.
- **Time.** Varvara has no timer. Timing graph elements are available only
  through the Screen vector (60 Hz, absent in headless uxncli), by polling
  Datetime, or from host-injected wake bytes on Console. A runtime declares
  its clock source in `runtime_metadata` (§7.4).
- **Audio** is not used. It is the least portable corner of Varvara.

**open** — draw-command IP format for `dev/screen`; the platform's UI library
conventions are the likely source.

## 7. Protocol profile

This profile conforms to FBP Protocol 2.0 as a **subset runtime**. It uses the
protocol's own mechanisms for partial implementation: the advertised
capability mask, `planes: "main"`, a declared value model, `REASON.UNSUPPORTED`
and `REASON.UNKNOWN_COMMAND`, and structural skipping of unknown flowtrace
events and ops.

### 7.1 Console binding

FBP Protocol 2.0 is specified over Reticulum Links. This section defines the
binding to the Varvara Console byte stream. Everything above the framing layer
is identical to the protocol.

**Input** arrives one byte per Console vector. The runtime MUST act on Console
bytes whose `type` is `1` (stdin) only. Argument bytes (`type` 2–4) are
delivered by Varvara before the reset vector and are not protocol traffic.
**Output** is one `DEO` per byte.

**Framing.** Each protocol frame is one MessagePack value, encoded with COBS
(Consistent Overhead Byte Stuffing) and followed by one `0x00` delimiter. A
receiver discards bytes until the next `0x00` to resynchronize after loss.

**Binary-clean.** The Console path MUST be binary-clean, including `0x00` bytes.
**verify** — hosts that treat Console as text (some terminals, pipes, browser
shims) can mangle `0x00` or high bytes; the binding's usability on each target
must be checked.

### 7.2 Frame size

FBP Protocol 2.0 requires every frame family to be correct at the 431-byte link
MDU floor. This binding adopts 431 decoded bytes as the **maximum frame size**
(COBS-encoded: at most 434 bytes plus the delimiter). A runtime needs a frame
buffer of at least 436 bytes. Larger values use segmentation (§7.6).

### 7.3 Opcode profile

Status key: **M** MUST implement, **S** SHOULD, **O** MAY, **X** MUST answer
`0x17` `REASON.UNSUPPORTED` (or the stated reply).

| Opcode | Name | Status | Notes |
| --- | --- | --- | --- |
| `0x02` | AUTH_RESPONSE | M (send) | Sent at attach (§7.5). Raw pipe: `granted = advertised`, limitation `0x00`. A bridge may rewrite the grant (§7.5). |
| `0x10` | CRDT_SYNC_REQ | M | Main plane only. |
| `0x11` | CRDT_UP_TO_DATE | M | |
| `0x12` | CRDT_STALE_EPOCH | M | Baseline served by segmentation (§7.6). |
| `0x14` | CRDT_UPDATE | M | Ops `0x01`–`0x04`, `0x06`. Op `0x05` (UI metadata): accept and discard. Op `0x07` (group): accept and discard, or `UNSUPPORTED`. |
| `0x15` | PLANE_DROP | X | Main plane is not droppable; ephemeral planes unsupported. |
| `0x16` | PLANE_LIST | M | Answers the main plane only. |
| `0x17` | OP_REJECTED | M (send) | Silence never carries semantics. |
| `0x20`–`0x24` | component registry | M | `0x24` answered from component headers/footers. |
| `0x25` | COMP_WRITE | M | Carries a component container (§5.3); `source_format: "uxn-bin"` (§7.4). |
| `0x26` | COMP_SOURCE | O | Source/container read-back. |
| `0x27` | COMP_INSTALL_REQ | X | No ES modules. |
| `0x28` | SCHEMA_REQ | S | Answer `0x29` all-nil. |
| `0x29` | SCHEMA_RES | S (send) | All-nil. |
| `0x2a` | SCHEMA_WRITE | X | |
| `0x30` | PUBSUB_SUB | M at Level 2 | |
| `0x32` | FLOWTRACE_CHUNK | M at Level 2 | |
| `0x33` | FRAME_REF | binding-defined | Replaced by segmentation (§7.6). |
| `0x40` | RUN_CTRL | M | Pause, resume, step, start, stop; main plane. |
| `0x41`/`0x42` | breakpoints | O | |
| `0x43` | PROCESS_CTRL | O | Maps to `DISABLED`. |
| `0x44`/`0x45` | process list | S | |
| `0x46` | HWM_SET | O | Nil is refused (§3.2). |
| `0x47` | PACKET_SEND | M | Inline payloads only; larger via segmentation. |
| `0x48` | GET_STATUS | M | |
| `0x49`/`0x4a` | stream open/EOT | O | |

Entity identifiers are strings; the runtime keeps a bounded interning table
mapping them to process and connection slots, and refuses ids beyond its
bound with `REASON.HARDWARE_CONSTRAINED`. The decoder is a streaming
MessagePack reader that dispatches on the fixed opcode and matches the small
set of known map keys (`component`, `metadata`, `from`, `to`, `node`, `port`,
`index`, `data`, `direction`, `public`, `internal`, `name`, `nodes`); unknown
keys are skipped structurally.

**open** — CRDT state kept per client (logical clocks) is bounded; behavior
beyond the bound.
**open** — the spec text names the *Micro-Epoch* model but does not state when
the epoch changes or what a constrained runtime must retain; to be taken from
the FBP Protocol 2.0 reference implementation.

### 7.4 Advertised surface (`runtime_metadata`)

The `0x02` frame's `runtime_metadata` declares at least:

| Key | Value |
| --- | --- |
| `type` | `"uxn-fbp"` |
| `planes` | `"main"` |
| `value_model` | `"uxn"` |
| `source` | true (components are loadable and readable) |
| `source_format` | `"uxn-bin"` — **proposed registry key**: the format of `0x25` payloads |
| `levels` | conformance levels implemented (§1.4) |
| `clock` | clock source: frame counter, sequence counter, or datetime |
| bounds | the limits of §4.3 |
| `files` | which File devices the runtime claims (§6) |

Clients MUST ignore keys they do not know.

### 7.5 Attach, identity and policy

**Compile-time exclusion.** The control plane is a separate include. A ROM
built without it is Level 0: Console belongs entirely to the application and no
protocol code is present. This is the normative way to make a flow-based ROM
"not do Console".

**Dormant attach.** A ROM built with the control plane starts with the
protocol layer *dormant*: Console is raw and belongs to `dev/console`. The
layer **attaches** when the first valid COBS+MessagePack frame arrives; it
then sends `0x02` unilaterally. While attached, Console is exclusive to the
protocol, and application console traffic is carried by the protocol:

- application output → `0x05 CONSOLE` events (`[stream_id, log_string]`);
- application input → `0x47 PACKET_SEND` / `0x49` streams into an exported
  inport of `dev/console`.

**open** — detach. Attachment lasts until reset in this draft. **open** —
attach by launch argument instead of first frame, which is stock-native
(arguments precede reset) but is a mode selector.

**Identity.** On a raw pipe there is no identity layer: whoever holds the pipe
is trusted, as with stdin. A **bridge** is the policy enforcement point. It
terminates links, performs identity and capability decisions, and rewrites the
`0x02` `granted_mask` downward in flight. The runtime reports
`granted = advertised` and enforces nothing itself unless told otherwise.
**open** — whether the runtime enforces a bridge-provided mask internally as
defense in depth.

### 7.6 Segmentation (Console replacement for `0x33` and uploads)

Resources and upload paths do not exist over Console. Values larger than the
frame size travel as segments, stop-and-wait:

```
SEGMENT  [0xE0, xfer_id, offset, total, bytes]
SEG_ACK  [0xE1, xfer_id, next_offset]
SEG_FETCH [0xE2, xfer_id]
```

- An **upload reference** is the single-key map `{"seg": xfer_id}` in place of
  `{"rns": token}`: the sender transmits the segments, then the referencing
  frame. Console has no flow control, so the sender MUST wait for `SEG_ACK`
  before the next segment.
- A runtime reply too large for a frame is answered `[0x33, xfer_id]`; the
  peer pulls it with `SEG_FETCH`, and the runtime streams the segments.
- Segment state is per attachment, bounded, and single-use.

These codes are provisional and live outside the FBP Protocol 2.0 opcode range.
**open** — registration with FBP Protocol 2.0 (binding-level opcode range and
the `seg` upload scheme).

### 7.7 Capacity and loss

Console has no backpressure in either direction. The binding therefore
requires:

- stop-and-wait for any multi-frame exchange;
- sampling and rate caps for telemetry (§8);
- an ingress buffer that can always accept the next byte, with overflow
  reported rather than blocking.

## 8. Flowtrace

Recording follows FBP Protocol 2.0 §7 and §10.

### 8.1 Event ring

The runtime keeps a bounded ring of trace events. Events are appended without
blocking the graph. **open** — overflow policy: drop oldest versus drop newest,
and the in-band marker for dropped events.

### 8.2 Events

| Code | Event | Notes |
| --- | --- | --- |
| `0x01` | DATA | `[src, tgt, value]`; refs `[node_id, port, index?]`. Values truncated per policy (**open**: truncation marker). |
| `0x02`/`0x03` | BEGIN/END_BRACKET | bracket label |
| `0x04` | ERROR | exception string; includes the violation classes of §3.6 |
| `0x05` | CONSOLE | only while attached (§7.5) |
| `0x06` | LIFECYCLE | start, stop, failed, paused, resumed; drained is runtime-reported |
| `0x08` | BREAKPOINT_HIT | only if breakpoints are served |
| `0x09` | STUB_ERROR | |
| `0x0a` | EDGE_CAPACITY | `[edge_id, in_flight, desired_size]` per edge per flush |
| `0x0b`/`0x0c` | CONNECTION_OPEN/CLOSE | boundary connections |
| `0x0d`/`0x0e` | ACTIVATION_BEGIN/END | process resume and yield; load is 0 or 1 for a coroutine |
| `0x0f` | STRANDED | MAY |
| `0x07` | VISUAL_STATE | not produced |

A peer that does not recognize an event type skips it structurally, per the
protocol.

### 8.3 Clock

Timestamps carry the runtime's own clock, with provenance declared in
`runtime_metadata.clock`. A frame counter (about 16.67 ms per tick), a sequence
counter, or a polled datetime are all conforming. Consumers MUST NOT assume
cross-runtime alignment.

### 8.4 Sinks

Two sinks, independent of each other:

1. **Console stream** — `0x30` subscribe, `0x32` chunks, within the frame size
   and with the runtime's own flush cadence (a request, not a promise).
2. **File tracefile** — the §10 format: frame 1 is the topology snapshot
   `[0xF0, format_ver, timestamp_ms, runtime_metadata, complete_graph_definition]`,
   followed by `0x32` chunks appended as they flush. Frames are concatenated
   MessagePack values (self-delimiting; no COBS).

The file sink writes through a File device. When enabled, the runtime claims
File 2 (§6), leaving File 1 to the application, and declares this in
`runtime_metadata.files`. **open** — alternative: arbitration through a shared
`dev/file` service.

The file sink works with the control plane absent or dormant, so recording does
not depend on Console. File failure (`success = 0`) stops recording and emits an
`0x04 ERROR` event. There is no rename or mkdir; rotation, if any, is by name
pattern.

**open** — remote control of recording. Candidate: a `0x30` target type for
"file sink". Until decided, recording is started by build configuration or a
local control.

The runtime's `complete_graph_definition` serializer is the same one used for
the `0x12` baseline snapshot.

## 9. Authoring and artifacts

### 9.1 Peers

An editor is a Peer: noflo-ui, a CLI tool, an agent, or a ROM (an editor ROM
speaks the protocol over its own Console). Peers hold the converged graph
(through `0x10`/`0x14` synchronization) and the component library. A
browser-hosted Uxn VM can run the runtime ROM directly, with Console wired to
the protocol; no bridge is needed.

### 9.2 Assembly

Graphs and components are assembled with **Drifblim**, or any conforming
Uxntal assembler. The runtime contains no assembler. On stock Varvara it is
sufficient that a user (or agent) assembles and launches the resulting ROM by
hand.

Workflow for a live component edit:

1. edit the component `.tal`;
2. assemble with Drifblim; pack into a container if required (§5.3);
3. a Peer sends `0x25 COMP_WRITE` — an editor ROM may read the container from
   its own working directory through its File device;
4. the runtime hot-swaps (§5.7).

### 9.3 Save as

Persistence is not a protocol command (FBP Protocol 2.0 omits
`network:persist`; the converged state is the authority). A Peer saves:

- **`.tal`** — a graph source consisting of the kernel include, the component
  includes, and declarative graph tables. Assembling it yields a Level 0 ROM
  equivalent to the live graph. The editor generates this from its converged
  copy; the runtime needs no serializer for it.
- **`.rom`** — by assembling that `.tal`.

A runtime MAY additionally offer a memory-image freeze (kernel, tables and
component arena written through a File device, active coroutines reset to
their initial entries, control plane optionally stripped) as a non-normative
extension. It is not part of Level 1.

**open** — binary format of the graph tables. It should be shared by the
`.tal`-embedded form and the live tables, so assembly reproduces the live graph
byte for byte.

### 9.4 Agent authoring (non-normative)

A flow-based program lets an agent compose vetted components declaratively
instead of writing a whole application in raw stack assembly. A new component
is a short coroutine whose stack discipline is local to one loop. Runtime
violation checks (§3.6) turn leaked IPs and unbalanced brackets into precise
error events naming the node, instead of silent corruption.

## 10. Platform integration (non-normative)

A platform may add capability around a conforming runtime without altering it.
For Volvelle (100K), which builds on this specification:

- A bridge connects Console to Reticulum, announces under the `fbp.runtime`
  aspect with the §3 `app_data`, maps link identity to Dacar capabilities,
  rewrites the `0x02` grant, and converts upload references and `0x33`
  carriage between Resources and segmentation.
- A supervisor supplies the on-device edit → Drifblim → hot-swap loop by
  launching ROMs, which a ROM cannot do on stock.
- The data plane maps to Volvelle's file and spool conventions through the
  File boundary services; the control plane remains on Console.
- LXMF telemetry and Influx metrics (FBP Protocol 2.0 §9, §11) are host
  concerns, not ROM code.
- Platform constraints such as keys only in a Factotum-like service, and no
  keys or cryptography in ROMs or graphs, apply to graphs built on this
  runtime. Whether this runtime belongs to a platform's audited component set
  is a platform decision. **open**.

## 11. Verification checklist

Before freeze, check against running implementations:

1. Stack save and restore through `System/wst` / `System/rst` (§3.9).
2. Zero-page and device-page overlap (§4.1).
3. Binary-clean Console, including `0x00`, on each target (§7.1).
4. Console `type` ordering and argument behavior (§7.1).
5. Drifblim invocation and output, including what it can and cannot compute
   (§5.3).
6. File device chunking, append, replace-on-write and failure signaling (§6).
7. Cost of a context switch at realistic stack depths (§3.9).
8. MessagePack decoder size and the interning table cost (§7.3).
9. Behavior at the 431-byte frame floor under COBS (§7.2).
10. Timing and headless behavior: no Screen vector in uxncli (§6).

## 12. Open questions (consolidated)

- Contract-violation scope: freeze network or process (§3.6).
- `create` on arena exhaustion: yield or fail (§3.4).
- Stackless fallback and its ABI (§3.9, §5.4).
- Container length/offset encoding; `sig_hash` computation (§5.3).
- Array ports (§5.4).
- Relocation table versus position-independence discipline (§5.5).
- `dev/screen` draw-command format (§6).
- CRDT client bounds and the Micro-Epoch rules (§7.3).
- Detach, attach-by-argument, and runtime enforcement of grants (§7.5).
- Segmentation registration with FBP Protocol 2.0 (§7.6).
- Flowtrace overflow, truncation and remote recording control (§8).
- Claiming File 2 versus shared arbitration (§8.4).
- Graph-table binary format (§9.3).
- Registration of the `uxn` value model and the `source_format` key.
- Audited-component-set status on platforms (§10).
