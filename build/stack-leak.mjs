#!/usr/bin/env node
// build/stack-leak.mjs — per-call WST delta profiler for uxnflo tool ROMs.
//
// Usage: node build/stack-leak.mjs <entry.tal> <component-label> [activations] [--cycles N] [--all]
//
// Traces activations of <component-label> and, for every call made from
// inside the focus activation, records the callee's observed net WST
// delta (depth at matching JMP2r minus depth at call). Default output
// shows only calls that left a NON-ZERO delta plus the activation's
// end residue; --all dumps every call with its delta.
//
// JSR2 pops its 2-byte target before the callee runs, so callee entry
// depth = wp_at_call - 2 (JSR with 1-byte offset also consumes a short
// target in uxn2). Deltas of calls whose return is parked (no matching
// JMP2r before the next activation) are reported as PARKED — those are
// the suspend-by-exit paths and are expected to carry the park code.

import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import fs from 'fs';
import path from 'path';

const tal = process.argv[2];
const focusLabel = process.argv[3];
const maxActs = parseInt(process.argv[4] ?? '12', 10);
const showAll = process.argv.includes('--all');
const maxCycles = (() => {
  const i = process.argv.indexOf('--cycles');
  return i >= 0 ? parseInt(process.argv[i + 1], 10) : 30_000_000;
})();
if (!tal || !focusLabel) {
  console.error('usage: node build/stack-leak.mjs <entry.tal> <component-label> [activations] [--cycles N] [--all]');
  process.exit(2);
}

const a = await assemble(path.relative(process.cwd(), tal), { engine: 'js' });
if (!a.ok) { for (const e of a.errors) console.error(`${e.file}:${e.line}: ${e.message}`); process.exit(1); }
const m = createMachine({ workDir: process.cwd(), strict: false });
m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
const u = m.uxn;
const labs = Array.from(a.symbols).sort((x, y) => x[0] - y[0]);
const addrOf = (n) => { for (const [ad, nm] of labs) if (nm === n) return ad; return -1; };
const focus = addrOf(focusLabel);
if (!(focus > 0)) { console.error(`label not found: ${focusLabel}`); process.exit(1); }
const nameAt = (pc) => { let best = `#${pc.toString(16)}`; for (const [ad, nm] of labs) { if (ad > pc) break; best = nm; } return best; };
const names = ['BRK','INC','POP','NIP','SWP','ROT','DUP','OVR','EQU','NEQ','GTH','LTH','JMP','JCN','JSR','STH',
'LDZ','STZ','LDR','STR','LDA','STA','DEI','DEO','ADD','SUB','MUL','DIV','AND','ORA','EOR','SFT'];
const dec = (op) => {
  const b = op & 0x1f;
  let n = b === 0 ? (op & 0x40 ? 'LITr' : 'LIT') : names[b];
  if (op & 0x20) n += '2'; else if (op & 0x40) n += 'r'; if (op & 0x80 && b !== 0) n += 'k';
  return n;
};

// call records made from focus code; matched to the next JMP2r that pops
// the RST depth back to what it was at the call.
let inFocus = false, acts = 0, rpEntry = -1;
const records = [];   // {act, startWp, events: [{callPc, callee, entryWp, open, endWp}], parkWp}
let lastActEnd = null;

u.trace = (pc, op, wp, rp) => {
  if (pc === focus && !inFocus) {
    if (lastActEnd) records.push(lastActEnd);
    inFocus = true;
    rpEntry = rp;
    if (++acts > maxActs) return;
    lastActEnd = { act: acts, startWp: wp, events: [] };
  }
  if (!inFocus || !lastActEnd || acts > maxActs) return;
  const instr = u.ram[pc];
  const b = instr & 0x1f;
  const retm = (instr & 0x40) !== 0;

  if (b === 0x0e && !retm) {
    // JSR2 pops its short target from the stack (pushed by LIT2/JSI just before)
    const tgt = (u.wst[(wp - 2) & 0xff] << 8) | u.wst[(wp - 1) & 0xff];
    lastActEnd.events.push({ callPc: pc, callee: nameAt(tgt), entryWp: wp - 2, callRp: rp, open: true, endWp: null });
  } else if (b === 0x0c && retm) {
    if (rp === rpEntry) { lastActEnd.parkWp = wp; inFocus = false; return; }
    // match by RST depth: rp is a byte depth and JSR2 pushes a 2-byte
    // return address (rp 6 -> 8), so at the callee's JMP2r trace the ret
    // is still on the stack and rp === callRp + 2
    for (let i = lastActEnd.events.length - 1; i >= 0; i--) {
      const ev = lastActEnd.events[i];
      if (ev.open && ev.callRp === rp - 2) { ev.open = false; ev.endWp = wp; break; }
    }
  }
  if (b === 0x00 && instr === 0x00) {
    lastActEnd.parkWp = wp;
    inFocus = false;
  }
};

const res = await u.evalVector(0x0100, maxCycles);
if (lastActEnd) records.push(lastActEnd);

console.log(`== ${focusLabel}: ${records.length} activations, exit=${res.exitCode ?? res.fault} cycles=${res.cycleCount}`);
for (const act of records) {
  const residue = act.parkWp !== undefined ? act.parkWp - act.startWp : null;
  const interesting = act.events.filter((e) => e.entryWp !== undefined && (showAll || e.endWp === null || e.endWp - e.entryWp !== 0));
  if (!showAll && interesting.length === 0 && residue === 0) continue;
  console.log(`-- act ${act.act}: entry wp=${act.startWp}` + (residue !== null ? ` park wp=${act.parkWp} (residue ${residue >= 128 ? residue - 256 : residue})` : ''));
  for (const ev of interesting) {
    const d = ev.endWp === null ? 'PARKED' : ev.endWp - ev.entryWp;
    console.log(`   ${ev.callPc.toString(16)} call ${ev.callee}: delta ${d}`);
  }
}
