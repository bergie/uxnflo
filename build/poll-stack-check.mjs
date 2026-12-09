// SPEC 3.9 dispatch-contract checker: run a kernel ROM and verify every
// process entry is dispatched with empty stacks (wst=0) and exactly the
// scheduler's two frames on the return stack (rst=4).
// Usage: node build/poll-stack-check.mjs <rom> [maxCycles]
// Exit 0 = clean, 1 = violations found (they are printed with symbols).
import fs from 'fs';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';

const romPath = process.argv[2];
const maxCycles = parseInt(process.argv[3] ?? '3000000', 10);
const symData = fs.readFileSync(romPath + '.sym');
const byAddr = new Map();
{
  let i = 0;
  while (i < symData.length - 3) {
    const a = (symData[i] << 8) | symData[i + 1];
    i += 2;
    const e = symData.indexOf(0, i);
    byAddr.set(a, symData.slice(i, e).toString());
    i = e + 1;
  }
}
// process entry labels: comp-* and the tools' class labels
const entryPcs = new Map();
for (const [a, n] of byAddr) if (/^comp-[a-z0-9-]+$/.test(n)) entryPcs.set(a, n);

const m = createMachine({ workDir: process.cwd() });
m.loadRom(new Uint8Array(fs.readFileSync(romPath)));
const u = m.uxn;
const res = await u.evalVector(0x0100, maxCycles);

let violations = 0;
// re-run with trace to check every entry dispatch
const m2 = createMachine({ workDir: process.cwd() });
m2.loadRom(new Uint8Array(fs.readFileSync(romPath)));
const u2 = m2.uxn;
u2.trace = (pc, op, wp, rp) => {
  if (entryPcs.has(pc)) {
    if (wp !== 0 || rp !== 4) {
      violations++;
      if (violations <= 12) {
        const w = Array.from(u2.wst.slice(0, wp)).map(b => b.toString(16).padStart(2, '0')).join(' ');
        console.log(`DISPATCH VIOLATION at ${entryPcs.get(pc)}: wst=[${w}] (wp=${wp}) rstPtr=${rp}`);
      }
    }
  }
};
await u2.evalVector(0x0100, maxCycles);
console.log(`checked ${violations === 0 ? 'CLEAN' : violations + ' violation(s)'}; run ok=${res.ok} exit=${res.exitCode} fault=${res.fault ?? '-'}`);
process.exit(violations === 0 && res.exitCode === 0 ? 0 : 1);
