// Capture a drive-next call whose wp delta != 0, with an instruction window.
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import fs from 'node:fs';

const a = await assemble('apps/fbpc/main.tal', { engine: 'js' });
const syms = a.symbols;
const symName = (addr) => syms.get(addr) ?? '?';
let DN = null;
for (const [ad, n] of syms) if (n === 'drive-next') DN = ad;
console.log('drive-next @', DN.toString(16));

const m = createMachine({ workDir: process.cwd() });
m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
m.uxn.setSymbols(syms);

const OPSJ = { 0x06: 'DUP', 0x05: 'ROT', 0x07: 'OVR' };
function opName(b) { const op = b & 0x1f, f = b & 0xe0; let n = (op === 0 && f) ? 'LIT' : (OPSJ[op] ?? { 8: 'EQU', 9: 'NEQ', 0xa: 'GTH', 0xb: 'LTH', 0xc: 'JMP', 0xd: 'JCN', 0xe: 'JSR', 0xf: 'STH', 0x10: 'LDZ', 0x11: 'STZ', 0x12: 'LDR', 0x13: 'STR', 0x14: 'LDA', 0x15: 'STA', 0x16: 'DEI', 0x17: 'DEO', 0x18: 'ADD', 0x19: 'SUB', 0x1a: 'MUL', 0x1b: 'DIV', 0x1c: 'AND', 0x1d: 'ORA', 0x1e: 'EOR', 0x1f: 'SFT' }[op] ?? 'BRK'); if (f & 0x20) n += '2'; if (f & 0x40) n += 'r'; if (f & 0x80) n += 'k'; return n; }

const shadow = [];
let win = null, winStart = -1, winWpIn = null;
const log = [];
m.uxn.trace = (pc, op, wp) => {
  log.push({ pc, b: m.uxn.ram[pc], wp });
  if (op === 0x2e) {
    const tgt = (m.uxn.ram[(pc - 2) & 0xffff] << 8) | m.uxn.ram[(pc - 1) & 0xffff];
    shadow.push({ tgt, wpIn: wp, at: log.length - 1 });
  } else if (op === 0x6c) {
    const f = shadow.pop();
    if (f && f.tgt === DN && win === null) {
      if (wp !== f.wpIn) {
        win = { from: f.at, to: log.length - 1, wpIn: f.wpIn, wpOut: wp, caller: symName(pc) };
      }
    }
  }
};
await m.uxn.evalVector(0x0100, 4000000);
if (!win) { console.log('no drive-next mismatch captured'); process.exit(0); }
console.log('mismatch: caller', win.caller, 'wpIn', win.wpIn.toString(16), 'wpOut', win.wpOut.toString(16), 'span', win.to - win.from, 'instr');
const OPS = { 0x06: 'DUP', 0x05: 'ROT', 0x07: 'OVR' };
for (let i = Math.max(0, win.from - 3); i <= win.to; i++) {
  const e = log[i];
  console.log(i.toString().padStart(6), e.pc.toString(16).padStart(4), symName(e.pc).padEnd(26), opName(e.b).padEnd(7), 'wp=' + e.wp.toString(16));
}
