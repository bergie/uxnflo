// Per-instruction WST-pointer tracer for the fbpc fault.
// Drives the same machine the test runner builds (JS assembler, same devices),
// records (pc, wstPtr, rstPtr) for every instruction, and dumps the tail
// annotated with symbols so the exact byte-loss point is visible.
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';

const entry = process.argv[2] ?? 'apps/fbpc/main.tal';
const a = await assemble(entry, { engine: 'js' });
if (!a.ok) {
  console.error(a.errors);
  process.exit(1);
}
const syms = a.symbols; // Map<number, string>
const addrs = [...syms.keys()].sort((x, y) => x - y);
function symOf(pc) {
  let lo = 0, hi = addrs.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (addrs[mid] <= pc) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return best >= 0 ? syms.get(addrs[best]) : '?';
}

const OPS = {0x00:'BRK',0x01:'INC',0x02:'POP',0x03:'NIP',0x04:'SWP',0x05:'OVR',0x06:'ROT',0x07:'DUP',
0x08:'EQU',0x09:'NEQ',0x0a:'GTH',0x0b:'LTH',0x0c:'JMP',0x0d:'JCN',0x0e:'JSR',0x0f:'STH',
0x10:'LDZ',0x11:'LDR',0x12:'STZ',0x13:'STR',0x14:'LDA',0x15:'STA',0x16:'DEI',0x17:'DEO',
0x18:'ADD',0x19:'SUB',0x1a:'MUL',0x1b:'DIV',0x1c:'AND',0x1d:'ORA',0x1e:'EOR',0x1f:'SFT'};
function opName(b) {
  const op = b & 0x1f, f = b & 0xe0;
  let n = (op === 0x00 && f) ? 'LIT' : (OPS[op] ?? '?');
  if (f & 0x20) n += '2';
  if (f & 0x40) n += 'r';
  if (f & 0x80) n += 'k';
  return n;
}

const m = createMachine({ workDir: process.cwd() });
import fs from 'node:fs';
m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
m.uxn.setSymbols(syms);

const KEEP = 220;
const log = [];
m.uxn.trace = (pc, op, wp, rp) => {
  const s = symOf(pc);
  if (log.length === KEEP) log.shift();
  log.push({ pc, op: opName(op), wp, rp, sym: s });
};

const r = m.uxn.evalVector(0x0100, 4000000);
console.log('trap:', JSON.stringify(r));
console.log('--- last', log.length, 'instructions before trap ---');
let prevWp = null;
for (const e of log) {
  const d = prevWp === null ? '' : ` (wp ${prevWp}->${e.wp})`;
  prevWp = e.wp;
  console.log(e.pc.toString(16).padStart(4, '0'), e.sym.padEnd(22), e.op.padEnd(6), 'wp=' + e.wp.toString(16).padStart(2, '0'), 'rp=' + e.rp.toString(16).padStart(2, '0'), d);
}
