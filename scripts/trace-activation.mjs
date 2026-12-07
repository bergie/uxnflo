// Full instruction log; locate the activation containing a target call and
// print from the last wp==0 point before it.
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import fs from 'node:fs';

const a = await assemble('apps/fbpc/main.tal', { engine: 'js' });
if (!a.ok) { console.error(a.errors); process.exit(1); }
const syms = a.symbols;
const symName = (addr) => syms.get(addr);

const m = createMachine({ workDir: process.cwd() });
m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
m.uxn.setSymbols(syms);

const OPS = {0x00:'BRK',0x01:'INC',0x02:'POP',0x03:'NIP',0x04:'SWP',0x05:'OVR',0x06:'ROT',0x07:'DUP',
0x08:'EQU',0x09:'NEQ',0x0a:'GTH',0x0b:'LTH',0x0c:'JMP',0x0d:'JCN',0x0e:'JSR',0x0f:'STH',
0x10:'LDZ',0x11:'STZ',0x12:'LDR',0x13:'STR',0x14:'LDA',0x15:'STA',0x16:'DEI',0x17:'DEO',
0x18:'ADD',0x19:'SUB',0x1a:'MUL',0x1b:'DIV',0x1c:'AND',0x1d:'ORA',0x1e:'EOR',0x1f:'SFT'};
// NOTE: this package's encoding swaps some mnemonics; names are advisory only.
function opName(b) {
  const op = b & 0x1f, f = b & 0xe0;
  let n = (op === 0x00 && f) ? 'LIT' : (OPS[op] ?? '?');
  if (f & 0x20) n += '2'; if (f & 0x40) n += 'r'; if (f & 0x80) n += 'k';
  return n;
}

const log = []; // {pc, op byte, wp, rp}
let targetIdx = -1;
m.uxn.trace = (pc, op, wp, rp) => {
  log.push({ pc, b: m.uxn.ram[pc], wp, rp });
  // mark the JSR2 that calls build-token with wp==4 (the junk entry)
  if (op === 0x2e && wp === 4) {
    const tgt = (m.uxn.ram[(pc - 2) & 0xffff] << 8) | m.uxn.ram[(pc - 1) & 0xffff];
    if (symName(tgt) === 'build-token' && targetIdx < 0) targetIdx = log.length - 1;
  }
};

await m.uxn.evalVector(0x0100, 4000000);

if (targetIdx < 0) { console.log('target call not found; log', log.length); process.exit(0); }
// walk back to the last wp==0 before targetIdx
let start = 0;
for (let i = targetIdx; i >= 0; i--) {
  if (log[i].wp === 0) { start = i; break; }
}
console.log('target build-token call at log idx', targetIdx, 'activation start', start, 'pc', log[start].pc.toString(16));
const OPSJ = {0x06:'DUP',0x05:'ROT',0x07:'OVR'}; // this package swaps these
for (let i = start; i <= Math.min(targetIdx + 4, log.length - 1); i++) {
  const e = log[i];
  const s = symName(e.pc) ?? '?';
  console.log(i.toString().padStart(6), e.pc.toString(16).padStart(4), s.padEnd(26), (OPSJ[e.b & 0x1f] ?? opName(e.b)).padEnd(7), 'wp=' + e.wp.toString(16).padStart(2, '0'), 'rp=' + e.rp.toString(16).padStart(2, '0'));
}
