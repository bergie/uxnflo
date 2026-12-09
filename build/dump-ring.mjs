// Run a kernel ROM and dump the decoded k-trace ring at halt.
// The ring base and the node names are resolved from the ROM's own
// config block (k-cfg), so tool ROMs with custom RAM layouts work too.
// Usage: node build/dump-ring.mjs <rom> <workdir> <maxCycles> [tail] [out]
import fs from 'fs';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';

const romPath = process.argv[2];
const workDir = process.argv[3];
const maxCycles = parseInt(process.argv[4] || '3000000', 10);
const tail = parseInt(process.argv[5] || '140', 10);
const outFile = process.env.RING_OUT || process.argv[6] || 'tmp/ring.log';

const rom = new Uint8Array(fs.readFileSync(romPath));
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

const m = createMachine({ workDir });
m.loadRom(rom);
const u = m.uxn;
const res = await u.evalVector(0x0100, maxCycles);
console.log(`END ok=${res.ok} fault=${res.fault ?? '-'} cycles=${res.cycleCount} pc=${res.pc.toString(16)}`);

// resolve the ring base and the node names from the ROM's own config:
// k-cfg = +00 gt-nodes* +02 gt-edges* +04 gt-iips* +06 gt-names*
//   +08 gt-data* +0a classes* +0c main* +0e meta* +10 k-pcbs* +12 k-conn*
//   +14 k-arrays* +16 k-arena* +18 snap* +1a ring* +1c mask
const cfgAddr = [...byAddr].find(([a, n]) => n === 'k-cfg')?.[0];
let ringBase = process.env.RING_BASE ? parseInt(process.env.RING_BASE, 16) : 0xe800;
let names = [];
if (cfgAddr !== undefined) {
  // the k-cfg symbol IS the config block address; no dereference
  const cfg = cfgAddr;
  const ringHi = u.ram[cfg + 0x1a], ringLo = u.ram[cfg + 0x1b];
  if (ringHi !== 0xff || ringLo !== 0xff) ringBase = (ringHi << 8) | ringLo;
  const nmBase = (u.ram[cfg + 0x06] << 8) | u.ram[cfg + 0x07];
  const nNodes = u.ram[cfg];
  let p = nmBase;
  while (u.ram[p] !== 0 && u.ram[p] !== 0xff && names.length < nNodes) {
    let e = p;
    while (u.ram[e] !== 0) e++;
    names.push(Buffer.from(u.ram.slice(p, e)).toString());
    p = e + 1;
  }
}
console.log(`ring base 0x${ringBase.toString(16)}; node names: ${names.join(', ') || '-'}`);
const evNames = {
  0x01: 'send', 0x02: 'send-open', 0x03: 'send-close', 0x30: 'send-invalid',
  0x0d: 'act-begin', 0x0e: 'act-end', 0x31: 'send-block', 0x32: 'recv-block',
  0x06: 'lifecycle', 0x7f: 'FREEZE',
};

// k-tr-w is a zero-page short; find it via the symbol map
let trWAddr = 0x44;
for (const [a, n] of byAddr) if (n === 'k-tr-w' && a < 0x100) trWAddr = a;

const lines = [];
const ring = u.ram.slice(ringBase, ringBase + 768 * 8);
const head = (u.ram[trWAddr] << 8) | u.ram[trWAddr + 1];
console.log(`k-tr-w = ${head}`);
const n = 768;
for (let k = 0; k < n; k++) {
  const i = (k * 8) % (n * 8);
  const rec = ring.slice(i, i + 8);
  if (rec.every(b => b === 0)) continue;
  const tick = (rec[0] << 8) | rec[1];
  const ev = rec[2], proc = rec[3], port = rec[4], conn = rec[5], slot = rec[6], len = rec[7];
  const who = names[proc] ?? `p${proc}`;
  lines.push(`t=${tick} ${evNames[ev] ?? 'ev' + ev.toString(16)} pid=${proc}(${who}) port=${port} conn=${conn} slot=${slot} len=${len} pad=${rec[7]}`);
}
// records are already in ring order; print last `tail`
fs.writeFileSync(outFile, lines.join('\n') + '\n');
console.log(lines.length + ' records -> ' + outFile);
console.log(lines.slice(-tail).join('\n'));
