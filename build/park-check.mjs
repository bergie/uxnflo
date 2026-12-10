// Park-protocol auditor (SPEC 3.9 stock-uxn revision).
// Runs any kernel ROM and watches every call into the sb-util park
// helpers, checking the two invariants their contract depends on:
//   1. RST depth: the POP2r-ending helpers (pk-recv-park, pk-recv-park-id,
//      pk-send-park, pk-arena-park, pk-send-resume) unwind exactly ONE
//      frame — valid only when exactly the scheduler's dispatch frame
//      remains beneath the helper's own call frame. At helper entry the
//      RST must hold [k-sched frame, dispatch frame, helper frame] = 6
//      bytes. A deeper RST (8+) means the park returns into a component
//      caller instead of the scheduler (the bug that made collect's park
//      land in t-main and terminate the test run); shallower (4) means
//      the helper was tail-called and its POP2r eats the dispatch frame.
//   2. Conn discipline: a recv/send park must carry the parked conn on
//      the WST where the helper reads it (a conn byte 0x00..0x1e, not
//      the leftover 0xff or out-of-range flag). A leftover 0x00 flag as
//      the conn is the buried-conn bug sort-probe's collect had.
//   No WST-depth invariant: components carry small bounded WST residue
//   across parks by design (the sb is the source of truth).
// CLI: node build/park-check.mjs <rom> <workdir> <maxCycles>
// Module: checkParkProtocol({ rom, symbols, workDir, maxCycles, report })
import fs from 'fs';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';

/** @param {Map<number,string>} byAddr */
const symFactory = (byAddr) => {
  const sorted = [...byAddr].sort((x, y) => x[0] - y[0]);
  return (a) => {
    let best = null;
    for (const [addr, n] of sorted) if (addr <= a) best = [addr, n]; else break;
    return best ? `${best[1]}+0x${(a - best[0]).toString(16)}` : `0x${a.toString(16)}`;
  };
};

export function parseSymFile(symPath) {
  const symData = fs.readFileSync(symPath);
  const byAddr = new Map();
  let i = 0;
  while (i < symData.length - 3) {
    const a = (symData[i] << 8) | symData[i + 1];
    i += 2;
    const e = symData.indexOf(0, i);
    byAddr.set(a, symData.slice(i, e).toString());
    i = e + 1;
  }
  return byAddr;
}

/**
 * @param {{rom: Uint8Array, symbols: Map<number,string>, workDir: string,
 *          maxCycles?: number, report?: (s: string) => void}} opts
 * @returns {{checked: number, violations: number, report: string[]}}
 */
export function checkParkProtocol({ rom, symbols, workDir, maxCycles = 10000000, report = (s) => {} }) {
  const byAddr = symbols instanceof Map ? symbols : new Map(Object.entries(symbols).map(([k, v]) => [Number(k), v]));
  const symOf = symFactory(byAddr);
  const helpers = new Map();
  const want = [
    ['pk-recv-park', 6, 'conn'],
    ['pk-recv-park-id', 6, 'id-conn'],
    ['pk-send-park', 6, 'conn'],
    ['pk-arena-park', 6, 'empty'],
    ['pk-send-resume', 6, 'empty'],
    // pk-park-send returns to its caller (done=0 protocol), RST free
    ['pk-park-send', 0, 'conn'],
  ];
  for (const [name, rst, wstTop] of want) {
    const a = [...byAddr].find(([addr, n]) => n === name)?.[0];
    if (a === undefined) continue; // helper not linked in this ROM
    helpers.set(a, { name, rst, wstTop });
  }
  const m = createMachine({ workDir });
  m.loadRom(rom);
  const u = m.uxn;
  const out = [];
  let checked = 0;
  let violations = 0;
  if (helpers.size === 0) {
    return { checked: 0, violations: 0, report: out };
  }
  const frames = (r) => {
    const f = [];
    for (let i = r; i > 0; i -= 2) {
      const t = (u.rst[(r - i + 0x100) & 0xff] << 8) | u.rst[(r - i + 1 + 0x100) & 0xff];
      f.push(symOf(t));
    }
    return f;
  };
  u.trace = (pc, instr, w, r) => {
    const h = helpers.get(pc);
    if (!h) return;
    checked++;
    const bad = [];
    if (h.rst && r !== h.rst)
      bad.push(`RST depth ${r} (expected ${h.rst} = sched+dispatch+helper) — park unwinds to ${r > 6 ? 'a component caller, NOT the scheduler' : 'past the dispatch frame (tail-called helper)'}`);
    const connOk = (c) => c !== 0xff && c < 0x20;
    if (h.wstTop === 'conn') {
      const top = u.wst[(w - 1 + 0x100) & 0xff];
      if (!connOk(top))
        bad.push(`WST top 0x${top.toString(16)} is not a valid conn (leftover flag / buried conn?)`);
    }
    if (h.wstTop === 'id-conn') {
      const top = u.wst[(w - 1 + 0x100) & 0xff];
      const conn = u.wst[(w - 2 + 0x100) & 0xff];
      if (!connOk(conn))
        bad.push(`WST [id=0x${top.toString(16)} conn=0x${conn.toString(16)}] — conn byte not valid`);
    }
    if (bad.length) {
      violations++;
      out.push(`VIOLATION ${h.name} at cycle ${u.cycleCount ?? '?'}:`);
      for (const b of bad) out.push(`  - ${b}`);
      out.push(`  RST(top->bottom): ${frames(r).join(' | ')}`);
      const wst = [];
      for (let i = Math.max(0, w - 6); i < w; i++) wst.push(('0' + u.wst[i].toString(16)).slice(-2));
      out.push(`  WST tail: [${wst.join(' ')}]`);
    }
  };
  const res = u.evalVector(0x0100, maxCycles);
  for (const line of out) report(line);
  return { checked, violations, report: out, end: { ok: res.ok, fault: res.fault, cycles: res.cycleCount } };
}

// CLI entry
if (import.meta.url === `file://${process.argv[1]}`) {
  const romPath = process.argv[2];
  const rom = new Uint8Array(fs.readFileSync(romPath));
  const workDir = process.argv[3] ?? '.';
  const maxCycles = parseInt(process.argv[4] ?? '10000000', 10);
  const r = checkParkProtocol({ rom, symbols: parseSymFile(romPath + '.sym'), workDir, maxCycles, report: (s) => console.log(s) });
  console.log(`END ok=${r.end.ok} fault=${r.end.fault ?? '-'} cycles=${r.end.cycles}`);
  console.log(`park helper entries checked: ${r.checked}, violations: ${r.violations}`);
  process.exitCode = r.violations ? 1 : 0;
}
