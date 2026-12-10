#!/usr/bin/env node
// build/wp-march.mjs — instruction-level WST-pointer timeline for one
// activation of a component, symbol-resolved.
//
// Usage: node build/wp-march.mjs <entry.tal> <component-label> [act=1]
//          [--min-delta N]   only show instructions whose net WST move is >= N (default 1)
//          [--tail K]        show only the last K shown events before park
//          [--all-acts]      do not stop after `act`; tag events with act number
//          [--out FILE]      also write the full timeline to FILE
//
// Replaces the per-bug one-off tracers (gtrace1, scan-data*, gscan*...):
// activation boundaries are detected the same way stack-leak.mjs does —
// entry at the component label, park on a JMP2r-family return that
// restores the entry RST depth.
//
// The trace hook reports the PRE-execution stack pointer, so an
// instruction's net stack move is wp(next instruction) - wp(this
// instruction); events are attributed accordingly.
//

import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const tal = args[0];
const focusLabel = args[1];
const wantAct = parseInt(args[2] && !args[2].startsWith('--') ? args[2] : '1', 10);
const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? parseInt(args[i + 1], 10) : d; };
const minDelta = flag('--min-delta', 1);
const tailK = flag('--tail', 0);
const allActs = args.includes('--all-acts');
const outPath = (() => { const i = args.indexOf('--out'); return i >= 0 ? args[i + 1] : null; })();
const workDir = (() => { const i = args.indexOf('--workdir'); return i >= 0 ? args[i + 1] : process.cwd(); })();
const maxCycles = flag('--cycles', 30_000_000);
if (!tal || !focusLabel) {
  console.error('usage: node build/wp-march.mjs <entry.tal> <component-label> [act=1] [--min-delta N] [--tail K] [--all-acts] [--out FILE] [--workdir DIR]');
  process.exit(2);
}

const a = await assemble(path.relative(process.cwd(), tal), { engine: 'js' });
if (!a.ok) { for (const e of a.errors) console.error(`${e.file}:${e.line}: ${e.message}`); process.exit(1); }
const m = createMachine({ workDir, strict: false });
m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
const u = m.uxn;
const labs = Array.from(a.symbols).sort((x, y) => x[0] - y[0]);
const addrOf = (n) => { for (const [ad, nm] of labs) if (nm === n) return ad; return -1; };
const focus = addrOf(focusLabel);
if (!(focus > 0)) { console.error(`label not found: ${focusLabel}`); process.exit(1); }
const nameAt = (pc) => { let best = `#${pc.toString(16)}`; for (const [ad, nm] of labs) { if (ad > pc) break; best = nm; } return best; };
const symAt = (pc) => { // nearest label at or before pc, with offset
  let best = null;
  for (const [ad, nm] of labs) { if (ad > pc) break; best = [ad, nm]; }
  return best ? (best[0] === pc ? best[1] : `${best[1]}+0x${(pc - best[0]).toString(16)}`) : `#${pc.toString(16)}`;
};
const names = ['BRK','INC','POP','NIP','SWP','ROT','DUP','OVR','EQU','NEQ','GTH','LTH','JMP','JCN','JSR','STH',
'LDZ','STZ','LDR','STR','LDA','STA','DEI','DEO','ADD','SUB','MUL','DIV','AND','ORA','EOR','SFT'];
const dec = (op) => {
  const b = op & 0x1f;
  let n = b === 0 ? (op & 0x40 ? 'LITr' : 'LIT') : names[b];
  if (op & 0x20) n += '2'; else if (op & 0x40 && b !== 0) n += 'r'; if (op & 0x80 && b !== 0) n += 'k';
  return n;
};

let inFocus = false, acts = 0, rpEntry = -1, prevWp = -1;
const raw = [];        // {act, pc, sym, op, wpPre}
let park = null;

u.trace = (pc, op, wp, rp) => {
  if (pc === focus && !inFocus) {
    inFocus = true; rpEntry = rp; prevWp = -1;
    if (++acts > wantAct && !allActs) { inFocus = false; return; }
    return;
  }
  if (!inFocus) return;
  const instr = u.ram[pc];
  const b = instr & 0x1f;
  const retm = (instr & 0x40) !== 0;
  // park detection: a return-family op restoring entry RST depth
  if (b === 0x0c && retm && rp === rpEntry) {
    park = { act: acts, wp, sym: symAt(pc) };
    inFocus = false;
    return;
  }
  raw.push({ act: acts, pc, sym: symAt(pc), op: dec(instr), wp });
};

await u.evalVector(0x0100, maxCycles);

// attribute net stack moves: delta of instruction i = wp(i+1) - wp(i)
const events = [];
for (let i = 0; i < raw.length; i++) {
  const e = raw[i];
  const nxt = raw[i + 1];
  if (!nxt || nxt.act !== e.act) continue; // boundary: wp handoff unknown
  const delta = nxt.wp - e.wp;
  if (Math.abs(delta) >= minDelta) {
    events.push({ act: e.act, pc: e.pc, sym: e.sym, op: e.op, delta, wp: e.wp });
  }
}

let shown = events.filter(e => allActs || e.act === wantAct);
if (tailK > 0) shown = shown.slice(-tailK);
const lines = shown.map(e =>
  `act${e.act} 0x${e.pc.toString(16).padStart(4, '0')} ${e.sym.padEnd(30)} ${e.op.padEnd(6)} Δ${e.delta >= 0 ? '+' + e.delta : e.delta} wp=${e.wp}`);
for (const l of lines) console.log(l);
if (park) {
  const p = allActs || park.act === wantAct ? `park act${park.act}: wp=${park.wp} at ${park.sym}` : null;
  if (p) console.log(p);
  if (outPath) lines.push(p);
} else {
  console.log('(no park observed — activation still open or exceeded cycle budget)');
}
if (outPath) fs.writeFileSync(outPath, lines.join('\n') + '\n');
console.error(`-- ${events.length} wp-moves total, ${lines.length} shown${park ? `, parked at wp=${park.wp}` : ''}`);
