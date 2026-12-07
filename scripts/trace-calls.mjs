// Call-level trace: log every JSR2 whose target symbol starts with build-.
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

const calls = [];
m.uxn.trace = (pc, op, wp) => {
  if (op !== 0x2e) return; // JSR2; target = LIT2 operand just before it
  const tgt = (m.uxn.ram[(pc - 2) & 0xffff] << 8) | m.uxn.ram[(pc - 1) & 0xffff];
  const n = symName(tgt);
  if (!n || !n.startsWith('build')) return;
  const wst = [];
  for (let i = wp - 4; i < wp; i++) wst.push(m.uxn.wst[(i + 256) & 0xff].toString(16).padStart(2, '0'));
  calls.push(`${calls.length.toString().padStart(4)} ${n.padEnd(24)} wp=${wp.toString(16).padStart(2, '0')} args=[${wst.join(' ')}]`);
};

const r = m.uxn.evalVector(0x0100, 4000000);
console.log('trap:', JSON.stringify(r));
console.log('total build calls:', calls.length);
const tail = calls.slice(-70);
console.log('--- last', tail.length, 'build calls ---');
for (const c of tail) console.log(c);
