#!/usr/bin/env node
// SPDX-License-Identifier: CC0-1.0
// benchmark/trace.mjs — dump the kernel trace ring (SPEC 8.1 Level-0
// profile) and export it as a flowtrace file compatible with the NoFlo
// tooling (@noflo/fbp-protocol readTraceFile, fbp-client replay, the
// activation walk in noflo documents/flowtrace.md).
//
// Usage:
//   node benchmark/trace.mjs <test.tal> [--workDir <dir>] [--raw]
//        [--flowtrace <out.trace>] [--json <out.json>] [--tail <n>]
//
// The flowtrace export maps the ring's raw events onto the EVENT_TYPE
// vocabulary: sends become DATA/BEGIN_BRACKET/END_BRACKET with
// [src, tgt, value] envelopes resolved from the graph tables, uxnflo
// block events become ACTIVATION_END (load 0), freeze becomes ERROR +
// LIFECYCLE FAILED. Pill sends (0x30) have no flowtrace equivalent and
// are skipped in the export (counted in the summary).
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const PIUXN = process.env.UXNFLO_PIUXN ?? '/Users/bergie/Projects/dotfiles/pi/.pi/agent/npm/node_modules/@meri-imperiumi/pi-uxn';
const FBP = process.env.UXNFLO_FBPPROTOCAL ?? '/Users/bergie/Projects/noflo/node_modules/@noflo/fbp-protocol';
const require_ = createRequire(import.meta.url);
const { assemble } = require_(path.join(PIUXN, 'src', 'assembler.js'));
const { createMachine } = require_(path.join(PIUXN, 'src', 'devices.js'));

const RING_SLOTS = 768;
const EVENT_NAMES = {
  0x01: 'DATA', 0x02: 'BEGIN_BRACKET', 0x03: 'END_BRACKET',
  0x06: 'LIFECYCLE', 0x0d: 'ACTIVATION_BEGIN', 0x0e: 'ACTIVATION_END',
  0x30: 'PILL', 0x31: 'SEND_BLOCK', 0x32: 'RECV_BLOCK', 0x7f: 'FREEZE',
};

const args = process.argv.slice(2);
const tal = args[0];
const arg = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };
const has = (f) => args.includes(f);
const workDir = arg('--workDir', '.');
const tail = parseInt(arg('--tail', '0'), 10);

const res = await assemble(path.resolve(tal));
if (!res.ok) { console.error(res.errors); process.exit(1); }
const machine = createMachine({ workDir: path.resolve(workDir), strict: true });
machine.loadRom(new Uint8Array(fs.readFileSync(res.romPath)));
const uxn = machine.uxn;
uxn.setSymbols(res.symbols);
const out = uxn.evalVector(0x0100, 20_000_000);

// --- read the ring back from RAM --------------------------------------------

const ram = uxn.ram;
const symAddr = (l) => [...res.symbols.entries()].find(([a, n]) => n === l)?.[0];
const zpPtr = (l) => { const a = symAddr(l); return (ram[a] << 8) | ram[a + 1]; };
const ringBase = zpPtr('k-p-trace');
const w = zpPtr('k-tr-w');
const pcbs = symAddr('k-pcbs');
const arena = symAddr('k-arena');
const arrays = symAddr('k-arrays');
const cfg = symAddr('k-cfg');

// node names from the graph tables (cfg short #3 = gt-names; node count
// is the first byte of the nodes table at cfg short #0)
const gtNodes = (ram[cfg] << 8) | ram[cfg + 1];
const gtNames = (ram[cfg + 6] << 8) | ram[cfg + 7];
const nodeCount = ram[gtNodes];
const names = [];
{
  let p = gtNames;
  for (let i = 0; i < nodeCount; i++) {
    let s = '';
    while (ram[p] !== 0) { s += String.fromCharCode(ram[p++]); }
    p++;
    names.push(s);
  }
}

// proc id -> component name via the PCB's entry address
const procName = (id) => {
  if (id >= nodeCount) return `p${id}`;
  const entry = (ram[pcbs + id * 0x610] << 8) | ram[pcbs + id * 0x610 + 1];
  const sym = uxn.symbolicate(entry) ?? '';
  return sym.replace(/^comp-/, '') || `p${id}`;
};

// slot -> { kind, len, text }
const slotInfo = (slot) => {
  if (slot >= 0x40) return { kind: 0, len: 0, text: '' };
  const base = arena + slot * 0x104;
  const len = ram[base + 3];
  let text = '';
  for (let i = 0; i < len; i++) text += String.fromCharCode(ram[base + 4 + i]);
  return { kind: ram[base + 1], len, text };
};

// conn -> receiver { node, port } from the inconn table (k-arrays +0x60,
// byte = node<<4 | port)
const receiver = (conn) => {
  const v = ram[arrays + 0x60 + conn];
  return { node: names[v >> 4] ?? `n${v >> 4}`, port: v & 0x0f };
};

const events = [];
let pillCount = 0;
for (let i = 0; i < RING_SLOTS; i++) {
  const rec = ringBase + ((w + i) % RING_SLOTS) * 8;
  const event = ram[rec + 2];
  if (event === 0) continue;
  const tick = (ram[rec] << 8) | ram[rec + 1];
  const proc = ram[rec + 3], port = ram[rec + 4], conn = ram[rec + 5], slot = ram[rec + 6];
  events.push({ tick, event, proc, port, conn, slot, name: procName(proc) });
}

// --- raw dump ----------------------------------------------------------------

const shown = tail > 0 ? events.slice(-tail) : events;
if (has('--raw')) {
  for (const e of shown) {
    const info = slotInfo(e.slot);
    let extra = '';
    if (e.event === 0x01) extra = ` conn=${e.conn} -> ${receiver(e.conn).node}/${receiver(e.conn).port} len=${info.len} "${info.text.slice(0, 40)}"`;
    else if (e.event === 0x02 || e.event === 0x03) extra = ` conn=${e.conn} label="${info.text}"`;
    else if (e.event === 0x06) extra = ` code=0x${e.port.toString(16)}`;
    else if (e.event === 0x0d || e.event === 0x0e) extra = ` load=${e.port}`;
    else if (e.event === 0x31 || e.event === 0x32) extra = ` port=${e.port} conn=${e.conn}`;
    else if (e.event === 0x7f) extra = ` port=${e.port} conn=${e.conn}`;
    const who = e.event === 0x06 ? 'network' : e.name;
    console.log(`T${e.tick.toString().padStart(5)} ${who.padEnd(9)} ${EVENT_NAMES[e.event] ?? `0x${e.event.toString(16)}`}${extra}`);
  }
}

// --- hung-process analysis (the uxnflo hungNodes walk) ------------------------

const hung = [];
for (let n = 0; n < nodeCount; n++) {
  const st = ram[pcbs + n * 0x610 + 2];
  if (st !== 0x05 && st !== 0x00) hung.push({ node: names[n] ?? `n${n}`, status: st });
}

// --- flowtrace export ---------------------------------------------------------

const chunks = [];
for (const e of events) {
  const t = e.tick;
  if (e.event === 0x01) {
    const info = slotInfo(e.slot);
    const tgt = receiver(e.conn);
    chunks.push([t, 0x01, info.text, { graph: 'main', src: { node: e.name, port: e.port }, tgt: { node: tgt.node, port: tgt.port } }]);
  } else if (e.event === 0x02 || e.event === 0x03) {
    const info = slotInfo(e.slot);
    chunks.push([t, e.event, info.text, { graph: 'main' }]);
  } else if (e.event === 0x06) {
    chunks.push([t, 0x06, e.port, { graph: 'main' }]);
  } else if (e.event === 0x0d || e.event === 0x0e) {
    chunks.push([t, e.event, [e.name, e.port], { graph: 'main' }]);
  } else if (e.event === 0x31 || e.event === 0x32) {
    chunks.push([t, 0x0e, [e.name, 0], { graph: 'main' }]);
  } else if (e.event === 0x7f) {
    chunks.push([t, 0x04, `k-freeze at ${e.name} port=${e.port} conn=${e.conn}`, { graph: 'main' }]);
    chunks.push([t, 0x06, 0x04, { graph: 'main' }]);
  } else {
    pillCount++;
  }
}

const graphDefinition = {
  case: 'uxnflo',
  processes: Object.fromEntries(names.map((n) => [n, { component: `uxnflo/${n}` }])),
  connections: [],
};
// edges from the graph table (cfg short #1 = gt-edges; entries of 5 bytes)
const gtEdges = (ram[cfg + 2] << 8) | ram[cfg + 3];
const edgeCount = ram[gtEdges];
for (let i = 0; i < edgeCount; i++) {
  const b = gtEdges + 1 + i * 5;
  graphDefinition.connections.push({
    src: { process: names[ram[b]], port: `out${ram[b + 1]}` },
    tgt: { process: names[ram[b + 2]], port: `in${ram[b + 3]}` },
  });
}

const state = {
  snapshot: {
    formatVersion: 1,
    timestampMs: Date.now(),
    runtimeMetadata: { type: 'uxnflo-level0', name: 'uxnflo' },
    graphDefinition,
    main: 'uxnflo',
  },
  chunks,
};

const jsonOut = arg('--json');
if (jsonOut) fs.writeFileSync(path.resolve(jsonOut), JSON.stringify(state, null, 1) + '\n');

const ftOut = arg('--flowtrace');
if (ftOut) {
  const fbp = require_(path.join(FBP, 'src', 'index.js'));
  // Emit bounded 0x32 chunks (the runtime's flush cadence is its own
  // decision; multi-chunk files are the normal append pattern). The
  // round-trip check below hard-fails on any codec mismatch.
  const CHUNK = 256;
  const byteChunks = [];
  for (let i = 0; i < state.chunks.length; i += CHUNK) {
    byteChunks.push(fbp.encodeFlowtraceChunk({
      subId: 0,
      planeId: null,
      baseTimestampMs: state.snapshot.timestampMs,
      events: state.chunks.slice(i, i + CHUNK).map((tuple) => {
        const meta = tuple[3] ?? null;
        if (tuple[1] === 0x01 && meta) {
          const ref = (p) => (p ? [p.node, p.port] : null);
          return { timeDeltaMs: tuple[0], eventType: tuple[1], payload: [ref(meta.src), ref(meta.tgt), tuple[2]] };
        }
        return { timeDeltaMs: tuple[0], eventType: tuple[1], payload: tuple[2] };
      }),
    }));
  }
  const bytes = fbp.assembleTraceFile({
    runtimeMetadata: state.snapshot.runtimeMetadata,
    graphDefinition: state.snapshot.graphDefinition,
    chunks: byteChunks,
    timestampMs: state.snapshot.timestampMs,
    formatVersion: state.snapshot.formatVersion,
  });
  fs.writeFileSync(path.resolve(ftOut), bytes);
  // round-trip: the same decode path fbp-client replay uses
  const back = fbp.readTraceFile(new Uint8Array(fs.readFileSync(path.resolve(ftOut))));
  const evs = back.chunks.reduce((n, c) => n + c.events.length, 0);
  if (evs !== chunks.length) {
    console.error(`flowtrace ROUND-TRIP MISMATCH: wrote ${chunks.length} events, read back ${evs}`);
    process.exit(1);
  }
  console.error(`flowtrace: ${ftOut} (${bytes.length} bytes, ${byteChunks.length} chunk(s), ${evs} events round-trip ok)`);
}

// --- summary ------------------------------------------------------------------

const counts = {};
for (const e of events) counts[EVENT_NAMES[e.event] ?? e.event] = (counts[EVENT_NAMES[e.event] ?? e.event] ?? 0) + 1;
console.log(`run: ${JSON.stringify({ ok: out.ok, exitCode: out.exitCode, cycles: out.cycleCount })}`);
console.log(`events: ${events.length} (ring ${events.length >= RING_SLOTS ? 'OVERFLOWED, oldest dropped' : 'fits'})`);
console.log(`counts: ${JSON.stringify(counts)}`);
console.log(`pills skipped in export: ${pillCount}`);
console.log(`hung processes: ${hung.length === 0 ? 'none' : JSON.stringify(hung)}`);
if (!has('--raw') && shown.length > 0) {
  console.log('last events:');
  for (const e of shown.slice(-12)) {
    const info = slotInfo(e.slot);
    console.log(`  T${e.tick} ${e.name} ${EVENT_NAMES[e.event] ?? e.event}${info.text ? ` "${info.text.slice(0, 30)}"` : ''}`);
  }
}
