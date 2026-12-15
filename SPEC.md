# Flow-Based Programming with Uxn — Specification

SPDX-License-Identifier: CC0-1.0

To the extent possible under law, the copyright holders of this specification have waived all copyright and related or neighboring rights to this document under the Creative Commons CC0 1.0 Universal public domain dedication.

Version: **90K** (provisional). Status: **draft**, 2026-12-08. Nothing in this document is frozen. Items marked **open** must be decided before freeze; items marked **verify** are assumptions about Varvara or Uxn that have not yet been checked against a running implementation.

Kelvin placement: Varvara (79K) supports this specification; this specification supports platforms built on top of it, such as Volvelle (100K). A supporting component is always cooler than what it supports. Degrees are provisional until first release.

Depends on:

- **Varvara 79K** — the device layer, as implemented by the current upstream `uxn2`/`uxncli` (2026-12). Stock, unmodified. This is the only platform this specification's normative parts may assume.
- **FBP Protocol 2.0** (draft) — the control and telemetry protocol. This specification defines a *runtime profile* of it and a Console binding for it.

## 1. Overview and conformance

### 1.1 What this is

Flow-Based Programming with Uxn defines how to run classical (J. Paul Morrison style) flow-based programs inside a single Uxn ROM on a stock Varvara machine, how to program such a ROM live, and how to record what it does. It consists of:

1. an **execution model** — processes, bounded connections, information packets (IPs), brackets, initial information packets (IIPs), subgraphs;
2. a **runtime** — a kernel in a ROM that executes that model inside 64 KB;
3. a **component format** — loadable components written in Uxntal;
4. **device boundary services** — how stock Varvara devices appear to a graph;
5. a **protocol profile** — a subset of FBP Protocol 2.0, carried over the Varvara Console device;
6. **Flowtrace** — event recording in the FBP Protocol 2.0 trace format;
7. **authoring artifacts** — `.tal` graph and component sources, assembled with Drifblim or any conforming Uxntal assembler.

### 1.2 Design principles

- **Stock first.** Everything normative works on stock Varvara 79K with no host assistance beyond what Varvara itself defines. A host (a bridge, a supervisor, a platform such as Volvelle) may *add* capability — networking, access control, process launching — but a conforming runtime MUST NOT depend on it.
- **Host adds, never subtracts.** Any behavior a host provides is layered outside the ROM. The ROM neither knows nor cares whether its Console peer is a local pipe, a socket, or a mesh link.
- **Classical FBP.** Long-lived processes with blocking receive and send, bounded connections, strict single ownership of IPs, bracketed substreams. Not callback-per-packet event handlers.
- **Everything bounded.** Memory, queues, trace buffers and frame sizes are all fixed-capacity. Exceeding a bound is reported, never silently absorbed.
- **Legible artifacts.** A program is expressible as readable `.tal` source that assembles to the same runtime behavior as the live graph.
- **Headless-testable.** A runtime can be driven and observed entirely through Console and the protocol, with no screen or host services, so programs can be exercised and diagnosed by scripts and agents (§9.4).
- **Additive evolution.** Unknown opcodes, events and fields are handled by the FBP Protocol 2.0 interpretation rules, not by version bumps.

### 1.3 Roles

| Role | Meaning |
| --- | --- |
| **Runtime** | A ROM containing the FBP kernel, loaded components and (optionally) the control plane. |
| **Peer** | The party at the other end of the Console byte stream: an editor, a CLI tool, an agent, another ROM through a pipe. |
| **Host** | Whatever runs the Varvara machine and may connect Console to something. Optional. |
| **Bridge** | A host component that connects Console to a larger network and enforces policy there. Optional. |

### 1.4 Conformance levels

A runtime declares which levels it implements in `runtime_metadata` (§7.4).

- **Level 0 — Kernel.** Executes the model of §3 with the memory discipline of §4. Has no control plane: its Console is entirely the application's. This is what a frozen application ROM is.
- **Level 1 — Control.** Level 0 plus the protocol profile of §7: graph mutation, component loading, run control, status.
- **Level 2 — Flowtrace.** Level 1 plus event recording of §8.

The words MUST, MUST NOT, SHOULD, MAY are used as in RFC 2119. Sections and paragraphs marked *non-normative* are guidance only.

## 2. Terminology

- **Process** — an instance of a component with its own private state and its own coroutine context.
- **Port** — a named, numbered endpoint of a process. Input ports receive, output ports send.
- **Connection (edge)** — a bounded FIFO from one output port to one input port.
- **IP** — an information packet: a unit of data with an owner, a kind, a type and a payload.
- **IIP** — an initial information packet: an IP placed on an input port's connection at graph load time.
- **Bracket** — an IP of kind *open* or *close* delimiting a substream.
- **Yield** — a process blocking on `recv`, `send`, `create` or termination, returning control to the scheduler.
- **Quiescence** — the state where no process is runnable.
- **Vector** — a Varvara event entry point (Console, Screen, Controller, Mouse, ...).
- **Plane** — a graph instance in FBP Protocol 2.0. This profile serves the main plane only.

## 3. Execution model (normative)

### 3.1 Processes

A runtime hosts up to a build-time-fixed number of processes. A process is in exactly one of these states:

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

A process is a long-lived coroutine. It runs until it yields or terminates; the kernel never preempts it mid-step.

### 3.2 Connections

Each connection has a fixed capacity of 1 to *N* IPs, where *N* is a build-time limit the runtime advertises. Capacity is taken from the edge's `highWaterMark` metadata when present, else from the runtime-global default (§7.3, opcode `0x46`), else from a build-time default.

- `send` on a full connection yields the sender (`BLOCKED_SEND`) until a slot frees.
- `recv` on an empty connection yields the receiver (`BLOCKED_RECV`) unless the upstream is closed, in which case it returns end-of-stream.
- Delivery is strictly FIFO per connection.
- An unbounded connection is not supported. A request for one (nil high-water mark) MUST be refused with `REASON.HARDWARE_CONSTRAINED`.

### 3.3 Information packets

An IP has:

- an **owner** — exactly one process, or the kernel while queued or free;
- a **kind** — `data`, `open` or `close`;
- a **type** — for `data` IPs, one of the value-model types of §3.5;
- a **payload** — zero or more bytes, up to the runtime's advertised `ip_max`.

Ownership rules:

1. `create` yields an IP owned by the caller.
2. `send` transfers ownership to the connection; the sender MUST NOT touch the IP afterwards.
3. `recv` transfers ownership to the receiver.
4. `drop` returns an owned IP to the free pool.
5. A process terminating while owning IPs is a contract violation (§3.6).

Large payloads do not belong in the IP arena. Bulk data stays out of band (files, spools) and travels through the graph as references.

### 3.4 Blocking primitives

| Primitive | Behavior |
| --- | --- |
| `create` | Obtain an IP of a given kind/type/length. If no slot is free, the caller yields (`BLOCKED_CREATE`) until one is. This is backpressure, not failure, symmetric with `send` and `recv`: a bursty sender that momentarily exhausts the arena is correct, and the condition clears when downstream drops. A persistent wait is reported (§3.6). |
| `send` | Transfer an owned IP to an output port; yields while the connection is full. |
| `recv` | Take the next IP from an input port; yields while empty and upstream open; returns end-of-stream when upstream is closed and drained. |
| `drop` | Free an owned IP. |
| `close` | Close an output port; end-of-stream reaches the receiver after buffered IPs drain. |

The runtime realizes these primitives as non-blocking try-operations plus park-and-resume (§3.9, §5.4): a primitive that would block ends the process's activation with a park code, and the scheduler re-enters it when the condition clears. The blocking semantics above are the programming model; park-and-resume is its implementation.

IIPs are ordinary IPs delivered through `recv` on the target port. A component reads configuration with the same primitive it uses for data.

### 3.5 Value model

The runtime declares the value-model profile name `uxn` (to be registered with FBP Protocol 2.0, §4 `value_model`). Its types:

| Type | Representation |
| --- | --- |
| `boolean` | One byte, `00` or `01`. |
| `int` | 16-bit two's-complement, big-endian (a Uxn short). |
| `string` | Bytes. UTF-8 by convention; not validated by the kernel. |
| `buffer` | Bytes. |
| `bracket` | The `open`/`close` kinds of §3.3; may carry a label payload. |

There are no floats, objects or arrays. A value outside this model arriving over the protocol MUST be refused with `REASON.PAYLOAD_UNSUPPORTED`.

### 3.6 Contract violations

The runtime SHOULD detect and report, at minimum:

- **IP leak** — a process terminating while owning IPs;
- **Bracket imbalance** — a process terminating, or an output closing, with unmatched `open` brackets on an output it sent;
- **Double use** — use of an IP handle after `send` or `drop`;
- **Arena or edge exhaustion** that would deadlock.

The offending process enters `FAILED`, the scheduler halts (the whole network freezes), and the runtime emits a `0x04 ERROR` flowtrace event naming the node and the violation class (§8.2). Violation class names are strings in the event payload, for example `ERR_IP_LEAK`, `ERR_UNBALANCED_BRACKET`.

Freezing, not isolating the failed process, is normative:

- A lone `FAILED` process leaves downstream receivers blocked on an upstream that still looks open, and peers sending into its full connections yield forever, which recreates the deadlock at a distance.
- Anything short of a full freeze makes post-violation events depend on scheduler interleaving, so traces are no longer replayable (§8).
- Partial-failure handling needs supervision machinery that a coroutine model has no isolation to build on. Restart-based resilience is a possible later extension built on §5.7, not part of this version.

*Frozen* means the scheduler no longer runs processes. It does not mean the VM stops. At Level 1 and above the control plane stays alive, so a Peer can inspect process state (`0x44`/`0x45`), read the trace, and stop or reset the network. At Level 0 there is no control plane to report to, so the runtime writes a nonzero value to `System/state`, which halts the VM with a failure status.

**Persistent waits.** A wait that never ends is reported without being treated as a violation. If a process stays in `BLOCKED_CREATE` longer than a declared threshold, the runtime emits one `0x04 ERROR` event of class `ERR_YIELD_PERSISTENT` per wait episode and does not stop the process. Transient exhaustion stays silent; leaks become observable. The threshold is declared in `runtime_metadata` and measured in the runtime's own clock units (§8.3), for example about one second of Screen frames. Without a Screen vector (§6) the clock may be a counter of scheduler activations, so the threshold is expressed in those units.

### 3.7 Subgraphs

A subgraph is a component of kind `subgraph`: a graph definition wired as a component. Because this profile serves the main plane only (§7.4), subgraphs are **flattened at compile time**: the toolchain expands the subgraph's processes and edges into the main graph before the kernel tables are emitted, and aliases exported ports onto the parent's connections. The runtime never sees a subgraph and flattening has no per-packet runtime cost.

The expansion semantics (implemented by the repository's flattener, `apps/flatten.tal`):

- each subgraph instance's internal nodes are **spliced** after the parent's records, with ids prefixed `<parent-id>-` (recursively for nested subgraphs);
- every parent connection touching the instance is **remapped through the instance's alias maps**: a connection into an inport alias targets the aliased inner process (prefixed) and the inner port; a connection out of an outport alias likewise. Parent inits targeting the instance remap the same way;
- the spliced content's own connections are remapped by id prefix with their ports kept (the subgraph's internal ports are leaf-level, not aliases);
- the instance node itself is **marked deleted** and omitted from emitted output;
- a parent connection whose port is not an alias in the instance's map is **already remapped** — it was rewritten by an earlier expansion, which happens when a subgraph expands inside another expanded instance because spliced ids collide with already-prefixed ids — and is left untouched;
- the parent graph's own `inports`/`outports` maps, when present, resolve through the same alias maps and are emitted with the flattened procs and ports.

Telemetry attributes events to the main plane using the expanded node ids. The `sg/<parent>/<node_id>` plane tree of FBP Protocol 2.0 is not materialized.

### 3.8 Scheduling and vectors

Execution is cooperative and happens inside Varvara vectors:

1. When a vector fires (Console byte, Screen frame, Controller, Mouse), the runtime's handler delivers the event to the owning boundary process (§6) as one or more IPs.
2. The scheduler then runs READY processes (round-robin among them) until quiescence.
3. The handler returns with `BRK`.

The runtime MUST leave both Uxn stacks empty at `BRK` and MUST NOT rely on either stack persisting between vectors. Stock Varvara 79K enforces this mechanically: the core snapshots both stack pointers at vector entry and restores them at `BRK`, so no stack byte survives a vector (verified against the upstream `uxn2`/`uxncli` sources, 2026-12-08, §11.1).

At quiescence with no process able to run and no external sender possible, the network is *drained*. The runtime reports this as a lifecycle event (§8.2) and idles.

The Screen vector fires 60 times per second whether or not there is work. When idle, its handler MUST return immediately after a dirty-flag test.

### 3.9 Process activation (park and resume)

A process never holds VM-stack state across activations. An *activation* is one call of the process's entry by the scheduler; the entry runs until a primitive of §3.4 would block or the process finishes, and returns a **park code**: `0` done, `1` wait-recv, `2` wait-send, `3` wait-arena. A parked activation leaves its wait connection in the state block's park slot (§5.4). The scheduler marks the process `BLOCKED_*`, registers it on the wait connection, and re-enters the entry when the wait resolves.

- The resume point and all in-flight state live in the process's own state block (§5.4); a re-entered entry dispatches on the resume id it parked there.
- Both Uxn stacks are empty at every activation boundary: at dispatch, at park, and at `BRK` (§3.8).
- The cost of a context switch is one entry call (`JSR`); there is no stack copying.

**Why not stack save/restore.** An earlier revision of this section specified a coroutine mechanism built on readable stack pointers. Stock Varvara 79K does not provide it. The core runs each vector's stack operations against an internal copy of the stack pointers: `System/wst` and `System/rst` reads return the vector-entry depth for the whole vector, a rewind write affects neither running code nor the value restored at `BRK`, and since every vector enters with empty stacks, these ports never expose a live depth at all (verified against the upstream `uxn2`/`uxncli` sources and a stock `uxncli` run, 2026-12-08, §11.1). A kernel that reads or writes these ports to juggle stacks works only on VMs that diverge from stock; the dispatch path of a conforming runtime MUST NOT touch them. An activation keeps its working depth well below the 256-byte stack limit, which it shares with the kernel's dispatch frame. The stacks themselves are circular — the pointer wraps on overflow or underflow and execution continues — so the stock VM has no fault detection; the harness's strict traps are a tooling aid, not machine semantics (uxntal(7)).

## 4. Memory model

The runtime fits in the 64 KB main address space. It MUST NOT depend on `System/expansion` banks, which Varvara makes optional. An implementation MAY use banks as an optimization when present.

### 4.1 Zero page

Some Varvara documentation describes device registers as memory-mapped over the zero page. In the upstream implementations this is not the case: device registers live in a **separate device space**, reachable only through `DEI`/`DEO` (`ram` and `dev` are separate arrays in both `uxn2` and `uxncli`; probed 2026-12-03 across Console, Screen, Controller, Mouse, File 1, Datetime and the reserved `0x70` page, and confirmed in source 2026-12-08; see §11). The memory-mapped wording is to be treated as folklore. Other VMs remain **verify**. Write-only ports echo their last written byte on `DEI`, which a runtime MUST NOT rely on. Reserved device pages (`0x70`, `0xd0`, `0xe0`, `0xf0`) are regions of device space; a portable ROM never touches them.

Consequences:

- Device ports cannot be used as scratch storage, and the zero page is available to the kernel, subject to the layout limit below.
- In source layout, the kernel keeps its zero-page variables below `0xd0`. This is a source-hygiene rule, not a VM constraint: `STZ`/`LDZ` reach all 256 zero-page bytes, and the reserved pages (`0xd0`–`0xff`) are device pages in device space, not RAM. The convention keeps variable labels clear of the region where device blocks (including test-harness devices, for example the agent-probe page at `0xd0`) are declared in the shared assembler label space; the repository linter enforces it.
- The kernel's zero-page use is kernel-private. Whether to give each process a swapped zero-page window (cheaper component code, a copy per switch) or only the state-block base pointer (§5.4) is a design choice. **open**.

The following remains normative:

- The kernel's zero-page use is kernel-private and small (a few pointers and flags), unless the swapped-window option is adopted.
- Components MUST NOT rely on zero-page contents persisting across a yield.
- A component's persistent state lives in its PCB-associated state block, accessed through a base pointer (§5.4).

### 4.2 Illustrative layout (non-normative)

The numbers below are estimates, not measurements, and exist to show the shape. They will be replaced once a kernel skeleton exists.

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

A ROM image loads at `0x0100`. A runtime MAY export a memory image of its kernel, tables and component arena as a standalone ROM (§9.3).

### 4.3 Bounds a runtime MUST advertise

In `runtime_metadata` (§7.4): maximum processes, maximum connections, maximum connection capacity, IP slot count, `ip_max` payload, maximum frame size (§7.2) and trace ring size.

## 5. Components

### 5.1 Kinds

The kind vocabulary is that of FBP Protocol 2.0 §6:

- `elementary` — a Uxntal code module implements it;
- `subgraph` — a graph definition (§3.7);
- `stub` — a declared signature with no implementation. Activating a stub yields a `0x09 STUB_ERROR`.

### 5.2 Naming

Components are named `namespace/name`, for example `bytes/split`. Names are unique within a runtime.

### 5.3 Loadable binary format (draft)

An elementary component is delivered as one binary container:

```
header | code | footer
```

**Header** (fixed layout, draft): ABI version, in-port count, out-port count, persistent state size in bytes, flags (stateful-compatible for hot-swap), and a 32-byte `sig_hash`, all-zero when unknown.

**Code** — position-independent Uxntal (§5.5).

**Footer** (optional but RECOMMENDED) — component name, port names and declared datatypes, as zero-terminated strings. A component with a footer is fully self-describing: a runtime answers `0x24 COMP_DETAIL_RES` from it, and an editor needs no separate schema.

**Verified** (2026-12-03, vendored Drifblim): assembly-time label arithmetic is absent, so nothing can emit a computed length as ROM bytes. Runtime label arithmetic (`;label ;label SUB2`) works, but a container header must be readable before the code runs. Forward references within one file resolve correctly.

**open** — length and offset fields therefore cannot be computed inside the assembler. Candidates: (a) a packing step after assembly patches lengths and offsets; (b) sentinel-delimited sections; (c) lengths derived from the framed delivery (`0x25` carries the container as a MessagePack binary whose length is explicit). **open** — whether `sig_hash` is precomputed at publish time and stored in the header, or computed by the runtime (SHA-256 in Uxntal).

### 5.4 Component ABI

Components call kernel routines by absolute address through a stable jump table at the start of the kernel. All primitives are non-blocking try-operations; stack effects (`( before -- after )`), using byte-sized handles, as implemented in the kernel:

```
create  ( len kind type -- ip|ff )   ff = arena full; caller parks (wait-arena)
send    ( ip port -- f [conn] )      f = 1: sent, the kernel owns the IP.
                                     f = 0: would-block, conn on top; the
                                     caller keeps IP ownership and parks.
                                     A port with no wired connection (conn
                                     0xff) drops the IP and returns f = 1:
                                     the FBP norm for unconnected outputs,
                                     so multi-out components need no sink
                                     wiring. A corrupt conn freezes.
recv    ( port -- f [conn] )         f = 0: empty, conn on top (park recv).
                                     f = 2: end-of-stream (closed and drained).
recv    ( port -- kind ip f )        f = 1: take; flag on top, ip beneath it.
drop    ( ip -- )                    frees the slot; wakes arena-parked processes
close   ( port -- )                  end-of-stream after buffered IPs drain
ipdata  ( ip -- addr len )
state   ( -- addr )                  base address of this process's state block
```

At entry a component receives control with empty stacks and calls `state` for its persistent block. Persistent values live there, not in the zero page. On a would-block the component parks: it stores its resume point in the state block, leaves the wait connection at the state block's park slot (offset `0x3f0`, the kernel's wake-registration slot), and returns from its entry with the park code (§3.9).

**open** — array ports (`index` in port references) are not supported; a request using them is refused with `REASON.UNSUPPORTED`. **Address spaces.** Device registers are reachable only through `DEI`/`DEO` (`DEI2`/`DEO2`). `STA`/`STA2` take 16-bit addresses and write main RAM; `STZ`/`STZ2` take byte addresses and write the zero page. Port helpers in the ABI MUST be spelled accordingly, or a component silently targets the wrong space. An activation keeps its working depth modest: both stacks total 256 bytes and are shared with the kernel's dispatch frame.

### 5.5 Position independence

A loadable component MUST be loadable at any free address in the component arena without relocation. This requires:

- relative jumps and calls only (JMI, JCI, JSI);
- no absolute addresses of its own labels held across the load — data is addressed relative to the code or through the state base pointer;
- calls to kernel routines through the jump table.

Relative literal reach is limited; a component whose data does not fit within reach SHOULD address it through the state block. **open** — whether to instead specify a relocation table.

### 5.6 Libraries

Component libraries are plain `.tal` files, organized by domain (`lib/fbp/bytes.tal`, `lib/fbp/stream.tal`, ...). The same file is valid for live loading (assembled to a container) and for static inclusion in a graph exported to `.tal`. Every component SHOULD be unit-testable outside the kernel with a stub that provides the kernel jump table.

### 5.7 Hot-swap

Replacing component class *C* with *C′*:

1. load *C′* into free arena space;
2. wait until every instance of *C* is at a yield boundary (`BLOCKED_RECV` or `INIT`);
3. repoint each instance's saved entry address to *C′*, preserving its state block only if both versions declare the stateful-compatible flag;
4. free *C*'s code and compact the arena (safe because components are position-independent).

A replaced component whose instances are not all at yield boundaries MUST NOT be swapped; the load is refused with `REASON.CONCURRENCY_LOCK`.

## 6. Device boundary services

Graphs touch the world only through **boundary processes**: ordinary processes that own one Varvara device. Each device MUST have exactly one owner.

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

- **The console boundary, implemented (2026-12-14).** The read half is the layer-0 component `uxnflo/readconsole` (`lib/fbp/readconsole.tal#comp-readconsole`): a process that recvs from the kernel's boundary connection (ABI port `0xff`, conn slot `0x1f`, cap 8, drop-newest on overflow) and forwards each byte as a 1-byte buffer IP. The ROM arms `.Console/vector` to the kernel's `k-on-console` (included via `~src/k-console.tal`); the handler reads Console/read raw (`#12 DEI` — the port number is fixed by Varvara, and not every ROM declares the field), pushes the byte as a kernel-owned IP, wakes the blocked reader, and resumes the scheduler. Vectors fire between evals with empty stacks, so the handler is a fresh frame. Graph edges cap at 30 (conn slot `0x1f` reserved). The write half needs no separate component: `uxnflo/print` sends IP payloads verbatim to Console/write. One-owner reading: the read half (vector-driven) and the write half (graph-driven) are race-free, so the two components together satisfy the device's single-owner rule as one owner per device half; a single process owning both remains the conservative form. A graph with the console boundary never reaches quiescence DONE — the reader parks on the boundary conn and runs until the ROM main halts it; a console ROM's main runs after every quiescence and MUST NOT set the halt state before its final decision.
- **Two File devices only.** Writing `name` implicitly closes the previously open file and reads continue from the last position with no seek. Each File boundary is therefore a *service*: a single process serving one request at a time and replying on `RES`. A graph needing more concurrent files MUST arbitrate through these services.
- **File requests and replies** are bracketed substreams: a request names the file, the operation (read / write / append / delete / stat / list) and the length; reads reply with chunk IPs bracketed by `open`/`close`; failure is a reply carrying `success = 0`. Directory listings use the current Varvara line format: four detail characters, a tab, the name, and a trailing `/` on directory entries.
- **No mkdir, no rename.** Varvara has no directory-creation or rename operation, and a runtime MUST NOT assume either. The current stock uxncli and the test harness both create missing parent directories as a side effect of a write (an implementation convenience, not a spec guarantee); older or embedded hosts may not. A ROM writes only into directories that exist or that it has verified with `stat`.
- **The Screen boundary is a draw-command substream — decided (2026-12-14, wd6).** `dev/screen` carries a bracketed draw-command substream on its `DRAW` in-port, not a widget-state stream. Rationale: a graph can contain UI that is not widgets — sprites, pixels, text, free-form scenes — and a widget-state contract would bake the widget vocabulary into the kernel's device boundary and leave no direct path for the rest. The widget layer lives *above* the same substream: the UI engine (§6 step 3 of wd6) is one producer of draw commands among others, and every graph element, widget or not, addresses the Screen through the identical boundary process. The boundary owns the Screen device exclusively; it buffers incoming commands (bounded ingress, documented drop policy, `0x04 ERROR` on overflow) and executes them at frame boundaries — the Screen vector (60 Hz, present only in screen-capable hosts) is the execution clock, so a graph can push commands at its own pace between frames. `TICK` fires each frame so time-based graph elements keep working; `SIZE` fires on width/height change. The headless idle-dirty-flag path stays safe (verified §6 Time note: no vector fires without a screen-capable host). Widget state, when it exists, is graph-level state in the UI engine's components — never kernel-level device semantics.
- **`success = 0` is ambiguous.** It signals both end of data and failure on reads; reading a missing file signals `success = 0` without faulting. A file service that must tell the two apart needs a `stat` first.
- **Stock builds may not report the count.** The success-port-as-count model matches the 79K sources; a local stock build (2026-12-14, fresh from the current sources) returns the byte count for reads. An older local build (2026-11-28) kept `success` at `0x0000` even for successful reads and writes — the bytes land in the buffer regardless. Tools that must distinguish a full read from a failure on such builds should either `stat` first or NUL-scan a ROM-zeroed buffer for the content's end (JSON contains no NULs by design), and MUST NOT treat `success = 0` on such a build as proof of failure when the buffer was pre-zeroed. Re-verified (2026-12-14): the count semantics hold on the current local build; older builds may predate the rework — a runtime SHOULD tolerate the count-stays-zero builds.
- **Verified behavior** (2026-12-03, re-checked against the 79K sources 2026-12-08): reads continue from the last position; `append` concatenates; with `append` clear the first write replaces the whole file; `delete` reports `success = 1` and removes the file; `stat` returns the four detail characters; the `name` write implicitly closes and flushes the previously open file; a read that returns zero bytes (end of file, or a missing file) also closes the handle; the two File devices are independently usable.
- **Quirk.** Writing to an open directory handle returns `success = 1` without writing anything. A File service MUST NOT treat `success = 1` as proof of persistence for a name it has not checked to be a file.
- **No input backpressure.** Console, Controller and Mouse deliver whether or not the graph is ready. Each such boundary owns a bounded ingress buffer with a documented drop policy; overflow is an `0x04 ERROR` event.
- **Time.** Varvara has no timer. Timing graph elements are available only through the Screen vector (60 Hz, absent in headless uxncli), by polling Datetime, or from host-injected wake bytes on Console. A runtime declares its clock source in `runtime_metadata` (§7.4). Verified (2026-12-03): in a headless run no Screen, Console or Controller vector fires without input (registered handlers' counters stay zero through the reset vector), so the idle dirty-flag pattern of §3.8 is safe in uxncli-like environments. Datetime is readable and plausible. Screen width and height are readable without fault but host-dependent, so a runtime MUST derive layout from the read-back values.
- **Audio** is not used. It is the least portable corner of Varvara.

**Draw-command substream, v0 vocabulary** (decided 2026-12-14, wd6 step 2; replaces the former format question). One command = one data IP; the payload is a fixed-format byte sequence whose fields align with the Varvara Screen ports so the boundary translates 1:1 with no parsing. The op byte is the payload's first byte. Layer and blend bits ride inside the Varvara-encoded bytes, not as separate fields.

| Op | Name | Payload | Screen translation |
| --- | --- | --- | --- |
| `0x01` | `SPR` | `01 x*2 y*2 addr*2 blend^1` (8 bytes) | `x`,`y`,`addr` DEO2; `sprite` = `blend` (bit 7 2bpp, bit 6 layer, bits 5–4 flips, bits 0–3 mapping). `auto` = 0 by the boundary. |
| `0x02` | `PX` | `02 x*2 y*2 px^1` (6 bytes) | `x`,`y` DEO2; `pixel` = `px` (bit 7 fill, bit 6 layer, bits 5–4 flip-fill, bits 0–1 color). |
| `0x03` | `RECT` | `03 x*2 y*2 w^1 h^1 color^1 layer^1` (9 bytes) | Per-pixel fills with an explicit x per pixel. The pixel-auto advance bit assignments differ between implementations (the vendored harness uses bit 0 for x; the 79K spec uses bit 1), so the boundary does not use auto for pixels — correctness first; the auto-count optimization is a verify item before it ships. `w`/`h` are bytes (≤255 each). |
| `0x04` | `TEXT` | `04 x*2 y*2 blend^1 n^1 chars(n)` (7+n) | An 8×8 1bpp glyph blit per char at `x+8i` with `auto` advancing rightward; `blend` is the sprite byte with the count bits clear. `n` ≤ 255. |
| `0x05` | `CLR` | `05 color^1` (2 bytes) | A background-layer pixel fill from (0,0) — the standard clear. |

- **Batching.** Bracket pairs on the `DRAW` stream delimit a frame's batch; the boundary executes a complete batch atomically at the next Screen vector. Unbracketed commands execute individually at the next vector. A widget's frame is one open/close bracket pair — the UI engine emits exactly one per redraw.
- **Ingress and drops.** The boundary's command buffer is bounded (v0: 512 bytes); a full buffer drops the newest command and continues (v0 policy — the overflow-to-ERROR-event refinement is deferred to the protocol plane). A command with an unknown op byte or a malformed length is dropped and traced, not frozen: a rendering fault must not halt a live GUI (revisit alongside the ERROR-event work).
- **`TICK`** fires once per executed frame with a 1-byte boolean payload (the usual just-something byte); **`SIZE`** fires when the boundary's cached width/height read-back differs from the last seen value, payload `w*2 h*2`. Size changes are detected by comparison — there is no resize callback in the base spec.
- **The font.** The boundary carries the ROM's 8×8 font (the 0x7008 convention); `TEXT` character bytes index it directly (ASCII). **verify** — whether the glyph-index mapping is the uxncli convention or needs its own table.
- **Widget ports** (`text.set`, `num.set`, `toggle.set`, …) are the UI engine's component-level interface above this vocabulary; they are not device ports.

## 7. Protocol profile

This profile conforms to FBP Protocol 2.0 as a **subset runtime**. It uses the protocol's own mechanisms for partial implementation: the advertised capability mask, `planes: "main"`, a declared value model, `REASON.UNSUPPORTED` and `REASON.UNKNOWN_COMMAND`, and structural skipping of unknown flowtrace events and ops.

### 7.1 Console binding

FBP Protocol 2.0 is specified over Reticulum Links. This section defines the binding to the Varvara Console byte stream. Everything above the framing layer is identical to the protocol.

**Input** arrives one byte per Console vector. The runtime MUST act on Console bytes whose `type` is `1` (stdin) only. Argument bytes (`type` 2–4) are not protocol traffic. In the current reference implementations (`uxn2` and `uxncli` alike) arguments arrive **after** the reset vector, only if the ROM installed a Console vector during reset, followed by stdin and one final end marker; the test harness follows the same ordering (the uxn2 CLI protocol). At reset the `type` port reads `1` when arguments exist (the boot marker). Older stock builds delivered arguments before the reset vector; a runtime SHOULD tolerate either ordering when it can, and MUST NOT treat argument delivery as a startup guarantee. **Output** is one `DEO` per byte.

**Framing.** Each protocol frame is one MessagePack value, encoded with COBS (Consistent Overhead Byte Stuffing) and followed by one `0x00` delimiter. A receiver discards bytes until the next `0x00` to resynchronize after loss.

**Binary-clean.** The Console path MUST be binary-clean, including `0x00` bytes. **Verified** (2026-12-03, on the uxn implementation family): inbound bytes `0x00`, `0x0a`, `0x7f`, `0x80`, `0xff` and a multi-byte UTF-8 sequence on `type` 1 arrive as exactly the driven (type, byte) sequence, and an echo ROM's output is byte-identical to its input, read from the raw stdout byte buffer. The boot-time Console `type` marker is readable by the ROM, and argument bytes arrive with types 2, 3 and 4 as documented — in the current stock and harness, after the reset vector (§11.1). **verify** — hosts that treat Console as text (some terminals, pipes, browser shims) can mangle `0x00` or high bytes; the binding's usability on each such target must be checked.

### 7.2 Frame size

FBP Protocol 2.0 requires every frame family to be correct at the 431-byte link MDU floor. This binding adopts 431 decoded bytes as the **maximum frame size** (COBS-encoded: at most 434 bytes plus the delimiter). A runtime needs a frame buffer of at least 436 bytes. Larger values use segmentation (§7.6).

**Verified** (2026-12-03): an encoder, decoder and resync scanner in Uxntal were checked against zeros at head, middle and tail, 431-byte payloads in all three worst-case shapes, the exactly-254-non-zero case (trailing empty code block), resync after loss, and truncated `0xff` blocks. A 431-byte payload encodes to at most 434 COBS bytes (435 on the wire with the delimiter), so the 436-byte buffer has one byte of slack. An encoded frame contains no interior `0x00`, so any `0x00` in the stream is a delimiter, which is the property the resync rule relies on. The framing layer is about 410 bytes of code (encoder 140, decoder 213, resync 56, measured by symbol span) plus a little zero-page state.

### 7.3 Opcode profile

Status key: **M** MUST implement, **S** SHOULD, **O** MAY, **X** MUST answer `0x17` `REASON.UNSUPPORTED` (or the stated reply).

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

Entity identifiers are strings; the runtime keeps a bounded interning table mapping them to process and connection slots, and refuses ids beyond its bound with `REASON.HARDWARE_CONSTRAINED`. The decoder is a streaming MessagePack reader that dispatches on the fixed opcode and matches the small set of known map keys (`component`, `metadata`, `from`, `to`, `node`, `port`, `index`, `data`, `direction`, `public`, `internal`, `name`, `nodes`); unknown keys are skipped structurally.

**Measured** (2026-12-03): the MessagePack layer (reader, skip, writer) is the existing Uxntal implementation in reticulum-uxn (`msgpack.tal`); its upstream test suite passes under the harness unchanged apart from include paths. Footprint by symbol span: decode side 975 bytes (reader 771, skip 93, helpers 111), write side 411 bytes, 8 bytes of state. A profile-trimmed reader (no float, ext or 32-bit types) is 813 bytes on the decode side. The key matcher (16-entry known-key table, structural skip of unknown keys) is 124 bytes of code plus a 97-byte table. A composed frame walk (top-level map, key match, string and int extraction, structural skip of unknown keys including a nested map holding a nested array) works end to end with an exact skip position. The entity-id interning table itself was not measured, only the key matcher.

**open** — CRDT state kept per client (logical clocks) is bounded; behavior beyond the bound. **open** — the spec text names the *Micro-Epoch* model but does not state when the epoch changes or what a constrained runtime must retain; to be taken from the FBP Protocol 2.0 reference implementation.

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

**Compile-time exclusion.** The control plane is a separate include. A ROM built without it is Level 0: Console belongs entirely to the application and no protocol code is present. This is the normative way to make a flow-based ROM "not do Console".

**Dormant attach.** A ROM built with the control plane starts with the protocol layer *dormant*: Console is raw and belongs to `dev/console`. The layer **attaches** when the first valid COBS+MessagePack frame arrives; it then sends `0x02` unilaterally. While attached, Console is exclusive to the protocol, and application console traffic is carried by the protocol:

- application output → `0x05 CONSOLE` events (`[stream_id, log_string]`);
- application input → `0x47 PACKET_SEND` / `0x49` streams into an exported inport of `dev/console`.

**open** — detach. Attachment lasts until reset in this draft. **open** — attach by launch argument instead of first frame, which is stock-native (arguments arrive as Console `type` 2–4 events, though hosts differ on whether that is before or after reset, §7.1) but is a mode selector.

**Identity.** On a raw pipe there is no identity layer: whoever holds the pipe is trusted, as with stdin. A **bridge** is the policy enforcement point. It terminates links, performs identity and capability decisions, and rewrites the `0x02` `granted_mask` downward in flight. The runtime reports `granted = advertised` and enforces nothing itself unless told otherwise. **open** — whether the runtime enforces a bridge-provided mask internally as defense in depth.

### 7.6 Segmentation (Console replacement for `0x33` and uploads)

Resources and upload paths do not exist over Console. Values larger than the frame size travel as segments, stop-and-wait:

```
SEGMENT  [0xE0, xfer_id, offset, total, bytes]
SEG_ACK  [0xE1, xfer_id, next_offset]
SEG_FETCH [0xE2, xfer_id]
```

- An **upload reference** is the single-key map `{"seg": xfer_id}` in place of `{"rns": token}`: the sender transmits the segments, then the referencing frame. Console has no flow control, so the sender MUST wait for `SEG_ACK` before the next segment.
- A runtime reply too large for a frame is answered `[0x33, xfer_id]`; the peer pulls it with `SEG_FETCH`, and the runtime streams the segments.
- Segment state is per attachment, bounded, and single-use.

These codes are provisional and live outside the FBP Protocol 2.0 opcode range. **open** — registration with FBP Protocol 2.0 (binding-level opcode range and the `seg` upload scheme).

### 7.7 Capacity and loss

Console has no backpressure in either direction. The binding therefore requires:

- stop-and-wait for any multi-frame exchange;
- sampling and rate caps for telemetry (§8);
- an ingress buffer that can always accept the next byte, with overflow reported rather than blocking.

## 8. Flowtrace

Recording follows FBP Protocol 2.0 §7 and §10.

### 8.1 Event ring

The runtime keeps a bounded ring of trace events. Events are appended without blocking the graph. **open** — overflow policy: drop oldest versus drop newest, and the in-band marker for dropped events.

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

A peer that does not recognize an event type skips it structurally, per the protocol.

### 8.3 Clock

Timestamps carry the runtime's own clock, with provenance declared in `runtime_metadata.clock`. A frame counter (about 16.67 ms per tick), a sequence counter, or a polled datetime are all conforming. Consumers MUST NOT assume cross-runtime alignment.

### 8.4 Sinks

Two sinks, independent of each other:

1. **Console stream** — `0x30` subscribe, `0x32` chunks, within the frame size and with the runtime's own flush cadence (a request, not a promise).
2. **File tracefile** — the §10 format: frame 1 is the topology snapshot `[0xF0, format_ver, timestamp_ms, runtime_metadata, complete_graph_definition]`, followed by `0x32` chunks appended as they flush. Frames are concatenated MessagePack values (self-delimiting; no COBS).

The file sink writes through a File device. When enabled, the runtime claims File 2 (§6), leaving File 1 to the application, and declares this in `runtime_metadata.files`. **open** — alternative: arbitration through a shared `dev/file` service.

The file sink works with the control plane absent or dormant, so recording does not depend on Console. File failure (`success = 0`) stops recording and emits an `0x04 ERROR` event. There is no rename or mkdir; rotation, if any, is by name pattern.

**open** — remote control of recording. Candidate: a `0x30` target type for "file sink". Until decided, recording is started by build configuration or a local control.

The runtime's `complete_graph_definition` serializer is the same one used for the `0x12` baseline snapshot.

## 9. Authoring and artifacts

### 9.1 Peers

An editor is a Peer: noflo-ui, a CLI tool, an agent, or a ROM (an editor ROM speaks the protocol over its own Console). Peers hold the converged graph (through `0x10`/`0x14` synchronization) and the component library. A browser-hosted Uxn VM can run the runtime ROM directly, with Console wired to the protocol; no bridge is needed.

### 9.2 Assembly

Graphs and components are assembled with **Drifblim**, or any conforming Uxntal assembler. The runtime contains no assembler. On stock Varvara it is sufficient that a user (or agent) assembles and launches the resulting ROM by hand.

Drifblim constraint (verified 2026-12-03): a reference to a label defined in a file included *later* fails with "Reference invalid", whereas uxnasm resolves everything on its second pass. Every graph exported to `.tal` (§9.3) MUST therefore order its includes before the code that references them, whatever assembler is expected. This costs nothing, assembles under both uxnasm and Drifblim, and keeps an exporter's output valid regardless of the assembler used. Undefined references and zero-page writes are reported with file and line.

Workflow for a live component edit:

1. edit the component `.tal`;
2. assemble with Drifblim; pack into a container if required (§5.3);
3. a Peer sends `0x25 COMP_WRITE` — an editor ROM may read the container from its own working directory through its File device;
4. the runtime hot-swaps (§5.7).

### 9.3 Save as

Persistence is not a protocol command (FBP Protocol 2.0 omits `network:persist`; the converged state is the authority). A Peer saves:

- **`.fbp`** — the graph as `.fbp` source (the reference DSL: components wired by named ports). Compiling it through the repository toolchain — **fbpc** (`apps/fbpc/`, `.fbp` → graph JSON) and **graphc** (`apps/graphc/`, graph JSON → gt tables) — yields the declarative tables below; adding the kernel include and the component implementations and assembling yields a Level 0 ROM. This is the repository's authoring path: the `.fbp` is the source of record, the gt tables are the generated boot format.
- **`.tal`** — a graph source consisting of the kernel include, the component includes, and declarative graph tables. Assembling it yields a Level 0 ROM equivalent to the live graph. The editor generates this from its converged copy; the runtime needs no serializer for it.
- **`.rom`** — by assembling that `.tal`.

A runtime MAY additionally offer a memory-image freeze (kernel, tables and component arena written through a File device, active coroutines reset to their initial entries, control plane optionally stripped) as a non-normative extension. It is not part of Level 1.

**Graph tables (draft).** The declarative part of a graph is a set of fixed-stride tables, byte-identical in the `.tal`-embedded form and in the kernel's live RAM (the class table excepted, rule 5 below), so building a graph at boot is copy-shaped and needs no parser. An exporter emits them as literals from its converged copy; the fbpc/graphc toolchain generates them from `.fbp` source (see above).

```
@gt-nodes   count, records: name-off, comp-off, comp-id, in-cnt, out-cnt
@gt-edges   count, records: from-node, from-port, to-node, to-port, ring-cap
@gt-iips    count, records: node, port, kind, type, len, data-off
@gt-names   one blob of zero-terminated names, addressed by byte offset
@gt-data    one blob of IIP payload bytes, addressed by byte offset
```

Rules:

1. **Numbers only.** Records reference indices and blob offsets, never assembly symbols, so the format survives assembler variance.
2. **Fixed stride.** Strings appear only in `gt-names` and payload bytes only in `gt-data`, so every record has one size and a walk is a stride loop. **open** — an earlier sketch kept IIP payload bytes inline in the record, which makes that table variable-stride; this draft moves them to `gt-data`. The alternative is length-prefixed inline records with a variable-stride walk.
3. **Declarative content only.** Process status, connection head and tail positions and saved stacks live outside the tables and are initialized from them at build. "The live tables are these bytes" holds for the declarative tables only.
4. **Mutation.** Protocol graph operations (§7.3, `0x14`) mutate the live tables. Removal marks a slot free rather than renumbering, so other indices stay stable; compaction happens only at quiescence, and `gt-names` is append-only until then. **open** — tombstone encoding, compaction rules and field widths.
5. **Class table.** `comp-id` indexes the component class table. In an exported `.tal` that table holds the entry addresses of the included components as labels, so the include-before-code rule above is functionally required there, not merely conventional. In live RAM it holds the loaded addresses. The class table is therefore not byte-identical between the two forms.
6. **Relation to the protocol.** The protocol's graph operations remain `0x14` ops and the baseline remains the protocol-defined MessagePack graph definition (§8.4). The `gt-*` byte stream is the boot and export format, not a replacement for either. The runtime still serializes MessagePack for the `0x12` baseline and tracefile frame 1; "the runtime needs no serializer" applies to `.tal` export only. A raw record stream inside a `0x25` payload would be a private extension. **open** — whether to offer one as a non-core bulk-load extension.

### 9.4 Agent authoring (non-normative)

Whether this model makes Uxn programs easier for an LLM agent to write and debug than raw Uxntal is a **hypothesis to be evaluated, not a claim of this specification**. The repository now ships the authoring path this hypothesis needs end to end: graphs are authored as `.fbp` (§9.3) and compiled to runnable ROMs through fbpc and graphc, with a reference agent-authoring run recorded in the benchmark (scripts/session-metrics.mjs measures the authoring session's tokens, time and cost). The expected benefits and the known counterweights are:

Expected benefits:

- **A headless, structured test and debug loop.** An agent can run the runtime under uxncli, drive it over stdio with the protocol, inject packets with `0x47`, and read flowtrace events instead of hex stack dumps. Screen output is a draw-command substream into `dev/screen`, so UI logic can be asserted on as data. This benefit does not depend on flow-based code being easier to write, and is a goal in its own right.
- **A smaller blast radius.** A component is a short coroutine whose stack discipline is local to one loop, and a mistake breaks one node.
- **Precise diagnostics.** Runtime violation checks (§3.6) turn leaked IPs and unbalanced brackets into error events naming the node, but only on paths that actually execute.
- **Cheap iteration** through hot-swap of a single component (§5.7).

Known counterweights:

- Components are still Uxntal, which is thin in training data. The benefit tracks library coverage, and a missing component means raw assembly.
- IP ownership is manual memory management, and every component must get it right.
- Concurrency topology (bounded-buffer deadlocks, capacity-1 cycles, bracket mismatches) is hard to diagnose even from a good trace.
- UI-heavy and per-frame work fits poorly: it is a tight imperative job that process wrapping only slows down.
- Kernel size and context-switch cost come out of a 64 KB budget; simple ROMs may be smaller and faster as plain Uxntal.
- Some of the debugging benefit may be reachable without this runtime, through a stack-effect checker, structured trace output from uxncli, and assertion-style tests.

Suggested evaluation: implement one stream-heavy task (for example COBS framing plus a line parser) both ways and compare first-pass correctness, iterations to a passing test, and ROM size; and measure whether the headless protocol loop shortens bug-finding for an agent.

Observed while writing the verification probes (2026-12-03), four bug classes consumed most of the debugging effort:

1. short versus byte literals: `#0041` is a short, and four-digit literals leak one zero byte per store when a byte was intended;
2. zero-page variable blocks running past `0xd0` — a source-hygiene limit the linter enforces (§4.1), not a VM constraint;
3. buffer pads placed inside regions of code that later grew, silently overlapping data;
4. return-stack juggling around call frames: popping the return stack inside a called routine consumes that routine's own return address.

All four were caught by the harness's strict stack and mode traps rather than by silent corruption. That is evidence for structured tooling (strict-trap VMs, stack-effect checkers) in agent workflows. It is not evidence that the flow-based model itself reduces these errors, since components are still written in Uxntal.

## 10. Platform integration (non-normative)

A platform may add capability around a conforming runtime without altering it. For Volvelle (100K), which builds on this specification:

- A bridge connects Console to Reticulum, announces under the `fbp.runtime` aspect with the §3 `app_data`, maps link identity to Dacar capabilities, rewrites the `0x02` grant, and converts upload references and `0x33` carriage between Resources and segmentation.
- A supervisor supplies the on-device edit → Drifblim → hot-swap loop by launching ROMs, which a ROM cannot do on stock.
- The data plane maps to Volvelle's file and spool conventions through the File boundary services; the control plane remains on Console.
- LXMF telemetry and Influx metrics (FBP Protocol 2.0 §9, §11) are host concerns, not ROM code.
- Platform constraints such as keys only in a Factotum-like service, and no keys or cryptography in ROMs or graphs, apply to graphs built on this runtime. Whether this runtime belongs to a platform's audited component set is a platform decision. **open**.

## 11. Verification checklist

Before freeze, check against running implementations:

1. Stack-pointer visibility: stock 79K freezes `System/wst`/`System/rst` at vector entry; the kernel's dispatch path MUST NOT depend on live reads (§3.9).
2. Zero-page and device-page overlap (§4.1).
3. Binary-clean Console, including `0x00`, on each target (§7.1).
4. Console `type` ordering and argument behavior (§7.1).
5. Drifblim invocation and output, including what it can and cannot compute (§5.3).
6. File device chunking, append, replace-on-write and failure signaling (§6).
7. Cost of a context switch at realistic stack depths (§3.9).
8. MessagePack decoder size and the interning table cost (§7.3).
9. Behavior at the 431-byte frame floor under COBS (§7.2).
10. Timing and headless behavior: no Screen vector in uxncli (§6).

### 11.1 Status (2026-12-03)

Probed with the pi-uxn harness (built-in VM, strict traps), one self-contained `.tal` per item, run with `uxn_test`; re-checked 2026-12-08 against the upstream `uxn2`/`uxncli` 79K sources and a stock `uxncli` binary built from them. Where the harness and stock differ, stock is the authority and the difference is named. Browser/WASM VMs and embedded ports are not covered.

| Item | Result |
| --- | --- |
| 1 Stack pointers | **Verified**, revised 2026-12-08. Stock 79K: the core snapshots the stack pointers at vector entry and restores them at `BRK`; `System/wst`/`rst` reads return the entry depth and rewind writes are discarded at `BRK`, so the ports never expose a live depth. The original probe results (live depth reads, rewinds, round-trips) describe the vendored harness's semantics, which diverge from stock here — correction flagged for pi-uxn upstream. Folded into §3.9: the suspend-by-exit activation model. |
| 2 Zero page vs device page | **Verified** (11 assertions). Separate spaces; folded into §4.1. |
| 6 File device | **Verified** (34 assertions). Folded into §6, including the `success = 0` ambiguity, the directory-handle quirk and end-of-file closing the handle. The 79K rework added parent-directory creation on write — stock uxncli now does what the harness does (verified in source and on a stock run), so the earlier "stock fails such writes" note no longer holds. Directory listings carry a trailing `/` on directory entries. |
| 3, 4 Console binary-clean, `type` ordering | **Verified** (4 checks). Inbound and outbound byte streams are exact, including `0x00` and `0xff`. Argument delivery order relative to reset differs between stock Varvara (before) and the harness (after); folded into §7.1. |
| 5 Drifblim | **Verified.** No assembly-time label arithmetic (confirms the §5.3 open question); runtime arithmetic works; forward references within a file resolve; a reference to a label in a later include fails. Folded into §5.3 and §9.2. |
| 7 Context-switch cost | **Superseded** 2026-12-08. The measured forms (21–1120 cycles per switch) belong to the retired save/restore mechanism; under the §3.9 activation model a context switch is one entry call, with no stack copying. The probe ROMs remain as historical measurements. |
| 8 MessagePack decoder footprint | **Measured** (27 assertions across three probes). Decode 975 bytes (813 trimmed), write 411, key matcher 124 plus a 97-byte table. Folded into §7.3. |
| 9 COBS at the 431-byte floor | **Verified** (20 assertions). Frame sizes and the 436-byte buffer confirmed, resync after loss works, framing layer about 410 bytes of code. Folded into §7.2. |
| 10 Headless timing | **Verified** (6 assertions). No Screen, Console or Controller vector fires headless; Datetime readable; screen size readable but host-dependent. Folded into §6. |

All ten items have now been probed on the uxn family and re-checked against stock 79K (2026-12-08): k0-test (8/8), lib-test (23/23), kpoll-probe (6/6), cobs (20/20), msgpack (12/12), device-page (9/9), headless-timing (6/6) and the slice1 application ROM pass unmodified on a stock `uxncli` built from upstream source; the two suites that fail on stock (`stack-semantics-test`, `k0-block-test`) probe exactly the harness-only live-depth semantics retired in §3.9. Not covered: browser/WASM VMs and embedded ports. Harness artifact, not a Drifblim or spec limit: the vendored-Drifblim run reads source inside one Console-vector evaluation, and the harness caps each vector at 1M cycles, so sources over about 3.9 KB (entry plus includes) fail silently with "assembly produced no ROM". On native uxncli this does not apply.

## 12. Open questions (consolidated)

- Container length/offset encoding; `sig_hash` computation (§5.3).
- Entity-id interning table size and cost (§7.3).
- Graph tables: IIP payload placement, tombstone encoding and compaction, field widths (§9.3).
- Whether to offer a raw graph-record stream as a non-core bulk-load extension (§9.3).
- Persistent-wait threshold units when no clock source exists (§3.6).
- Array ports (§5.4).
- Relocation table versus position-independence discipline (§5.5).
- `dev/screen` draw-command format (§6).
- CRDT client bounds and the Micro-Epoch rules (§7.3).
- Detach, attach-by-argument, and runtime enforcement of grants (§7.5).
- Segmentation registration with FBP Protocol 2.0 (§7.6).
- Flowtrace overflow, truncation and remote recording control (§8).
- Claiming File 2 versus shared arbitration (§8.4).
- Registration of the `uxn` value model and the `source_format` key.
- Audited-component-set status on platforms (§10).
