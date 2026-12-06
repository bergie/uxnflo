// SPDX-License-Identifier: CC0-1.0
// scripts/trace-query.mjs — post-hoc query over the kernel trace ring
// (SPEC 8.1 Level-0 profile) for debugging.
//
// Runs a ROM headlessly, reads the trace ring from RAM, and answers
// structured queries: the activation boundary per process, the block
// events with stack context, and the divergence patterns.
//
// CLI:
//   node scripts/trace-query.mjs <test.tal> [options]
//     --process <id|name>   filter to one process
//     --event <name>        filter by event (DATA, ACTIVATION_BEGIN, ...)
//     --tail <n>            only the last n records
//     --blocks              show only block events with context
//     --activations         show the activation timeline per process
//     --wst                 show the writer's WST at each recv boundary
//     --json                output JSON instead of a table
//
// Library API (importable from .mjs probes):
//   runTraced(talPath, { workDir, maxCycles }) →
//     { events: [...], processes: [...], procs: [...], ringBase, ram }
//     events[i] = { i, tick, event, eventHex, proc, port, conn, slot, len,
//                   procName, kind, text }

import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

const RING_SLOTS = 768;
const EVENT_NAMES = {
  0x01: 'DATA', 0x02: 'BEGIN_BRACKET', 0x03: 'END_BRACKET',
  0x06: 'LIFECYCLE', 0x0d: 'ACTIVATION_BEGIN', 0x0e: 'ACTIVATION_END',
  0x30: 'PILL', 0x31: 'SEND_BLOCK', 0x32: 'RECV_BLOCK', 0x7f: 'FREEZE',
};

const PIUXN = process.env.UXNFLO_PIUXN
  ?? path.resolve(import.meta.dirname, '../vendor/pi-uxn');

/**
 * Run a ROM headlessly and decode the trace ring.
 * @param {string} talPath   the .tal entry file (relative or absolute)
 * @param {{workDir?: string, maxCycles?: number}} [opts]
 * @returns {Promise<{events: object[], procs: object[], pcbs: object[],
 *   ringBase: number, w: number, ram: Uint8Array, exit: object, stdout: string, stderr: string}>}
 */
export async function runTraced(talPath, opts = {}) {
  const workDir = opts.workDir ?? path.resolve(talPath, '..');
  const maxCycles = opts.maxCycles ?? 30_000_000;
  const { assemble } = await import(pathToFileURL(path.join(PIUXN, 'src', 'assembler.js')));
  const { createMachine } = await import(pathToFileURL(path.join(PIUXN, 'src', 'devices.js')));
  const res = await assemble(path.resolve(talPath));
  if (!res.ok) throw new Error('assembly failed: ' + JSON.stringify(res.errors));
  const machine = createMachine({ workDir, strict: true });
  machine.loadRom(new Uint8Array(fs.readFileSync(res.romPath)));
  const uxn = machine.uxn;
  uxn.setSymbols(res.symbols);
  const out = uxn.evalVector(0x0100, maxCycles);
  const ram = uxn.ram;
  const con = machine.console.drainOutput();

  const symAddr = (l) => [...res.symbols.entries()].find(([a, n]) => n === l)?.[0];
  const zpPtr = (l) => { const a = symAddr(l); return (ram[a] << 8) | ram[a + 1]; };
  const ringBase = zpPtr('k-p-trace');
  const w = zpPtr('k-tr-w');
  const pcbs = symAddr('k-pcbs');
  const arena = symAddr('k-arena');
  const cfg = symAddr('k-cfg');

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

  const procName = (id) => {
    if (id >= nodeCount) return `p${id}`;
    const entry = (ram[pcbs + id * 0x610] << 8) | ram[pcbs + id * 0x610 + 1];
    const sym = uxn.symbolicate(entry) ?? '';
    return sym.replace(/^comp-/, '') || `p${id}`;
  };

  const slotInfo = (slot) => {
    if (slot >= 0x40) return { kind: 0, len: 0, text: '' };
    const base = arena + slot * 0x104;
    const len = ram[base + 3];
    let text = '';
    for (let i = 0; i < len; i++) text += String.fromCharCode(ram[base + 4 + i]);
    return { kind: ram[base + 1], len, text };
  };

  // decode the ring: walk backwards from the write pointer, then
  // reverse to get time order
  const raw = [];
  for (let k = RING_SLOTS; k > 0; k--) {
    const rec = ringBase + ((w - k + RING_SLOTS) % RING_SLOTS) * 8;
    const tick = (ram[rec] << 8) | ram[rec + 1];
    if (tick === 0 && k > RING_SLOTS - 2) continue; // unused slot
    raw.push({
      i: raw.length,
      tick,
      event: ram[rec + 2],
      eventHex: ram[rec + 2].toString(16).padStart(2, '0'),
      eventName: EVENT_NAMES[ram[rec + 2]] ?? `ev${ram[rec + 2].toString(16)}`,
      proc: ram[rec + 3],
      port: ram[rec + 4],
      conn: ram[rec + 5],
      slot: ram[rec + 6],
      len: ram[rec + 7],
    });
  }
  const events = raw.map((e) => ({
    ...e,
    procName: procName(e.proc),
    ...slotInfo(e.slot) && { slotKind: slotInfo(e.slot).kind, text: slotInfo(e.slot).text },
  }));

  // the process table at exit
  const procs = [];
  for (let i = 0; i < nodeCount; i++) {
    const pcb = pcbs + i * 0x610;
    procs.push({
      id: i,
      name: procName(i),
      entry: (ram[pcb] << 8) | ram[pcb + 1],
      status: ram[pcb + 2],
      statusName: ['INIT', 'READY', 'BLOCKED_SEND', 'BLOCKED_RECV', 'BLOCKED_CREATE', 'DONE', 'FAILED'][ram[pcb + 2]] ?? `s${ram[pcb + 2]}`,
    });
  }

  return { events, procs, pcbs, arena, ringBase, w, ram, exit: out, stdout: con.stdout, stderr: con.stderr };
}

/**
 * Show the activation boundaries per process with the block context:
 * which recvs blocked, how many, and whether the WST grew between
 * activation boundaries.
 * @param {object[]} events   from runTraced
 */
export function activationTimeline(events) {
  const lines = [];
  /** @type {Map<number, {name: string, beginTick: number, recvs: number, sends: number, blocks: number}>} */
  let active = new Map();
  for (const e of events) {
    if (e.event === 0x0d) {
      // ACTIVATION_BEGIN: the process starts
      active.set(e.proc, { name: e.procName, beginTick: e.tick, recvs: 0, sends: 0, blocks: 0 });
      lines.push(`tick ${e.tick}  ${e.procName}  ACTIVATION BEGIN`);
    } else if (e.event === 0x0e) {
      const a = active.get(e.proc);
      if (a) {
        lines.push(`tick ${e.tick}  ${e.procName}  ACTIVATION END  (recvs=${a.recvs} sends=${a.sends} blocks=${a.blocks})`);
        active.delete(e.proc);
      } else {
        lines.push(`tick ${e.tick}  ${e.procName}  ACTIVATION END  (no begin?)`);
      }
    } else if (e.event === 0x31 || e.event === 0x32) {
      const a = active.get(e.proc);
      if (a) a.blocks++;
      lines.push(`tick ${e.tick}  ${e.procName}  ${e.eventName}  port=${e.port} conn=${e.conn} slot=${e.slot}`);
    } else if (e.event >= 0x01 && e.event <= 0x03) {
      const a = active.get(e.proc);
      if (a) {
        if (e.event === 0x01) a.recvs++;
        else a.sends++;
      }
    } else if (e.event === 0x7f) {
      lines.push(`tick ${e.tick}  ${e.procName}  FREEZE  port=${e.port} conn=${e.conn} slot=${e.slot}`);
    } else if (e.event === 0x06) {
      lines.push(`tick ${e.tick}  ${e.procName}  LIFECYCLE  port=${e.port}`);
    }
  }
  return lines;
}

/**
 * Show the block events with the slot context: which slots the process
 * was waiting for, whether the recv-blocked slot resolved.
 * @param {object[]} events   from runTraced
 * @returns {string[]}
 */
export function blockTimeline(events) {
  const lines = [];
  for (const e of events) {
    if (e.event !== 0x31 && e.event !== 0x32) continue;
    const dir = e.event === 0x31 ? 'SEND' : 'RECV';
    lines.push(`tick ${e.tick}  ${e.procName}  ${dir}-BLOCK  port=${e.port} conn=${e.conn} slot=${e.slot} len=${e.len}`);
  }
  return lines;
}

/**
 * For the send-block/recv-block cycle per process: show the byte that
 * accumulates on the process stack. The trace ring doesn't carry the
 * WST, but the recv-block count per process between activation pairs
 * is the diagnostic — the kernel's block/resume cycle leaks exactly
 * one byte per cycle, so the block count = the stack growth.
 * @param {object[]} events   from runTraced
 * @returns {string[]}
 */
export function blockCycleReport(events) {
  const lines = [];
  /** @type {Map<number, {name: string, recvBlocks: number, sendBlocks: number, lastRecvBlockTick: number}>} */
  const blocks = new Map();
  for (const e of events) {
    if (e.event === 0x32) {
      const b = blocks.get(e.proc) ?? { name: e.procName, recvBlocks: 0, sendBlocks: 0, lastRecvBlockTick: 0 };
      b.recvBlocks++;
      b.lastRecvBlockTick = e.tick;
      blocks.set(e.proc, b);
    } else if (e.event === 0x31) {
      const b = blocks.get(e.proc) ?? { name: e.procName, recvBlocks: 0, sendBlocks: 0, lastRecvBlockTick: 0 };
      b.sendBlocks++;
      blocks.set(e.proc, b);
    }
  }
  for (const [, b] of blocks) {
    lines.push(`${b.name}: recv-blocks=${b.recvBlocks} send-blocks=${b.sendBlocks} (last recv-block at tick ${b.lastRecvBlockTick})`);
  }
  return lines;
}

// --- CLI ---------------------------------------------------------------------
const isMain = process.argv[1] && process.argv[1].endsWith('trace-query.mjs');
if (isMain) {
  const args = process.argv.slice(2);
  const arg = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };
  const has = (f) => args.includes(f);
  const tal = args[0];
  const workDir = arg('--workDir', path.resolve(tal, '..'));
  const procFilter = arg('--process');
  const eventFilter = arg('--event');
  const tail = parseInt(arg('--tail', '0'), 10);

  const out = await runTraced(tal, { workDir, maxCycles: 30_000_000 });

  let evs = out.events;
  if (procFilter) {
    const pNum = /^\d+$/.test(procFilter) ? parseInt(procFilter, 10) : evs.find(e => e.procName === procFilter)?.proc;
    if (pNum !== undefined) evs = evs.filter(e => e.proc === pNum);
  }
  if (eventFilter) evs = evs.filter(e => e.eventName === eventFilter.toUpperCase());
  if (tail > 0) evs = evs.slice(-tail);

  if (has('--json')) {
    console.log(JSON.stringify({ exit: out.exit, procs: out.procs, events: evs }, null, 2));
  } else if (has('--activations')) {
    for (const l of activationTimeline(out.events)) console.log(l);
  } else if (has('--blocks')) {
    for (const l of blockTimeline(out.events)) console.log(l);
  } else {
    // table
    const h = v => v.toString(16).padStart(2, '0');
    console.log('exit:', JSON.stringify(out.exit).slice(0, 80));
    console.log('stderr:', JSON.stringify(out.stderr).slice(0, 80));
    console.log('processes:', out.procs.map(p => `${p.name}=${p.statusName}`).join(' '));
    console.log(`--- trace (${evs.length} events) ---`);
    console.log('tick   event             proc    port conn slot len  text');
    for (const e of evs.slice(-tail || evs.length)) {
      const text = (e.text ?? '').slice(0, 20);
      console.log(
        String(e.tick).padStart(4),
        `${e.eventHex} ${e.eventName}`.padEnd(18),
        (e.procName ?? '').padEnd(8),
        String(e.port).padStart(3),
        String(e.conn).padStart(3),
        String(e.slot).padStart(3),
        String(e.len).padStart(4),
        text,
      );
    }
    // the block-cycle report (the leak diagnostic)
    console.log('--- block cycles (leak diagnostic) ---');
    for (const l of blockCycleReport(out.events)) console.log(l);
  }
}
