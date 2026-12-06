#!/usr/bin/env node
// uxnflo freeze-report: run a flow ROM, and when the kernel halts
// (System/state == 1 via k-freeze), produce a rich post-mortem:
//   - the RST call chain, symbol-resolved
//   - the WST/RST bytes
//   - every conn's pending tokens decoded (kind/type/len/payload)
//   - the arena slot table
//   - the process's state block (sb) for the freezing process
//   - the stderr the components printed before freezing
//
// Usage: node scripts/freeze-report.mjs <rom.tal> [--cycles N] [--tail N]
//        also importable: freezeReport(talPath, opts) -> report object
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';

const PIUXN = path.resolve(import.meta.dirname, '../vendor/pi-uxn');

export async function freezeReport(talPath, opts = {}) {
  const workDir = opts.workDir ?? path.resolve(talPath, '..');
  const maxCycles = opts.maxCycles ?? 20_000_000;
  const { assemble } = await import(pathToFileURL(path.join(PIUXN, 'src', 'assembler.js')));
  const { createMachine } = await import(pathToFileURL(path.join(PIUXN, 'src', 'devices.js')));
  const res = await assemble(path.resolve(talPath));
  if (!res.ok) throw new Error('assembly failed: ' + JSON.stringify(res.errors));
  const machine = createMachine({ workDir, strict: true });
  machine.loadRom(new Uint8Array(fs.readFileSync(res.romPath)));
  const uxn = machine.uxn;
  uxn.setSymbols(res.symbols);

  const sym = new Map();
  for (const [a, n] of res.symbols.entries()) sym.set(n, a);
  const symAddr = (l) => sym.get(l) ?? -1;
  const nameOf = (addr) => {
    let best = null;
    for (const [a, n] of res.symbols.entries()) if (a <= addr && (!best || a > best.a)) best = { a, n };
    return best ? best.n + '+0x' + (addr - best.a).toString(16) : '0x' + addr.toString(16);
  };

  // zero-page cells we need
  const zp = {
    cur: symAddr('k-cur'), cpcb: symAddr('k-cpcb'), t: symAddr('k-t'),
    t2: symAddr('k-t2'), t3: symAddr('k-t3'), c: symAddr('k-c'),
    s1: symAddr('k-s1'),
  };
  const pcbsP = symAddr('k-pcbs');
  const connP = symAddr('k-conn');
  const arenaP = symAddr('k-arena');
  const gtNodesP = (uxn.ram[symAddr('k-cfg')] << 8) | uxn.ram[symAddr('k-cfg') + 1];
  const nNodes = uxn.ram[gtNodesP];

  let statePc = -1;
  uxn.trace = (pc) => {
    // freeze sets System/state; we catch it by watching the next pc after
    // the DEO — simpler: peek at the k-freeze routine's entry
    if (pc === symAddr('k-freeze') && statePc < 0) statePc = uxn.cycleCount;
  };
  const out = uxn.evalVector(0x0100, maxCycles);
  const con = machine.console.drainOutput();

  const report = {
    exit: out,
    froze: out.ok && (out.exitCode === 1),
    cycles: out.cycleCount,
    stdout: con.stdout,
    stderr: con.stderr,
    frozen: statePc >= 0 ? { cycles: statePc } : null,
    procs: [],
    conns: [],
    arena: [],
    freeze: null,
  };

  // process statuses
  const statusNames = ['INIT', 'READY', 'BSEND', 'BRECV', 'BCREATE', 'DONE', 'FAILED'];
  const procNames = ['drive', 'scan', 'build', 'write'];
  for (let i = 0; i < nNodes; i++) {
    const pcb = pcbsP + i * 0x610;
    const sb = pcb + 9;
    report.procs.push({
      pid: i, name: procNames[i] ?? 'n' + i,
      status: uxn.ram[pcb + 2], statusName: statusNames[uxn.ram[pcb + 2]] ?? '?',
      wstDepth: uxn.ram[pcb + 5], rstDepth: uxn.ram[pcb + 6],
      savedWst: Array.from(uxn.ram.subarray(pcb + 0x409, pcb + 0x409 + uxn.ram[pcb + 5])),
      savedRst: Array.from(uxn.ram.subarray(pcb + 0x509, pcb + 0x509 + uxn.ram[pcb + 6])),
    });
  }

  // conns
  for (let i = 0; i < nNodes * 2; i++) {
    const c = connP + i * 0x10;
    const head = uxn.ram[c], count = uxn.ram[c + 1], cap = uxn.ram[c + 2], closed = uxn.ram[c + 3];
    if (head === 0 && count === 0 && cap === 0 && closed === 0) continue;
    const toks = [];
    for (let t = 0; t < count; t++) {
      const slotIdx = uxn.ram[c + 6 + ((head + t) % cap)];
      if (slotIdx >= 16) continue;
      const sp = arenaP + slotIdx * 0x104;
      const kind = uxn.ram[sp + 1], type = uxn.ram[sp + 2], len = uxn.ram[sp + 3];
      let payload = '';
      for (let b = 0; b < Math.min(len, 40); b++) {
        const ch = uxn.ram[sp + 4 + b];
        payload += (ch >= 32 && ch < 127) ? String.fromCharCode(ch) : '\\x' + ch.toString(16).padStart(2, '0');
      }
      toks.push({ slot: slotIdx, kind, type, len, payload });
    }
    report.conns.push({ idx: i, head, count, cap, closed, blockedIn: uxn.ram[c + 4], blockedOut: uxn.ram[c + 5], tokens: toks });
  }

  // arena
  const arena = [];
  for (let s = 0; s < 16; s++) {
    const sp = arenaP + s * 0x104;
    arena.push({ slot: s, owner: uxn.ram[sp] === 0xff ? 'free' : uxn.ram[sp], kind: uxn.ram[sp + 1], type: uxn.ram[sp + 2], len: uxn.ram[sp + 3] });
  }
  report.arena = arena;

  // freeze detail: if we froze, the current RST is the freeze's call chain
  if (report.froze || out.ok) {
    const rst = Array.from(uxn.rst.subarray(0, uxn.rstPtr));
    const wst = Array.from(uxn.wst.subarray(0, uxn.wstPtr));
    const frames = [];
    for (let i = 0; i + 1 < rst.length; i += 2) frames.push((rst[i] << 8) | rst[i + 1]);
    report.freeze = {
      wst, wstDepth: uxn.wstPtr,
      rst, rstDepth: uxn.rstPtr,
      frames: frames.map(nameOf),
      connIdx: uxn.ram[zp.c], port: uxn.ram[zp.t],
    };
  }

  return report;
}

export function fmtReport(r) {
  const L = [];
  L.push('== freeze report ==');
  L.push('exit: ' + (r.exit.fault ?? (r.froze ? 'FREEZE (exitCode 1)' : 'ok')) + ' cycles=' + r.cycles);
  if (r.stderr) L.push('stderr: ' + JSON.stringify(r.stderr));
  for (const p of r.procs) L.push(`proc ${p.pid} ${p.name}: ${p.statusName} (savedWST=${p.wstDepth} savedRST=${p.rstDepth})`);
  for (const c of r.conns) {
    L.push(`conn ${c.idx}: head=${c.head} count=${c.count}/${c.cap} closed=${c.closed} blockedIn=${c.blockedIn === 255 ? '-' : c.blockedIn} blockedOut=${c.blockedOut === 255 ? '-' : c.blockedOut}`);
    for (const t of c.tokens) L.push(`   tok slot=${t.slot} kind=${t.kind} type=${t.type} len=${t.len} "${t.payload}"`);
  }
  const used = r.arena.filter(a => a.owner !== 'free');
  if (used.length) L.push('arena used: ' + used.map(a => `s${a.slot}(o=${a.owner},k=${a.kind},len=${a.len})`).join(' '));
  if (r.freeze) {
    L.push(`freeze: conn=${r.freeze.connIdx} port=${r.freeze.port} WST=[${r.freeze.wst.join(' ')}] RSTdepth=${r.freeze.rstDepth}`);
    for (const f of r.freeze.frames) L.push('   ← ' + f);
  }
  return L.join('\n');
}

// --- CLI ---------------------------------------------------------------------
const isMain = process.argv[1] && process.argv[1].endsWith('freeze-report.mjs');
if (isMain) {
  const args = process.argv.slice(2);
  const tal = args[0];
  const cyclesIdx = args.indexOf('--cycles');
  const maxCycles = cyclesIdx >= 0 ? parseInt(args[cyclesIdx + 1], 10) : 20_000_000;
  if (!tal) { console.error('usage: freeze-report.mjs <rom.tal> [--cycles N]'); process.exit(2); }
  const r = await freezeReport(tal, { maxCycles });
  console.log(fmtReport(r));
}
