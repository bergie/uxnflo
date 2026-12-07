// Memory snapshot at build-validate/&nocomp: dump g-nodes records + n-pool.
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import fs from 'node:fs';

const a = await assemble('apps/fbpc/main.tal', { engine: 'js' });
if (!a.ok) { console.error(a.errors); process.exit(1); }
const syms = a.symbols;
function symAddr(name) {
  for (const [addr, n] of syms) if (n === name) return addr;
  return null;
}
const NOCOMP = symAddr('build-check-node/miss');
const G_NODES = symAddr('g-nodes');
const G_EDGES = symAddr('g-edges');
const N_POOL = symAddr('n-pool');
const K_CPCB = symAddr('k-cpcb');
console.log('nocomp=%s g-nodes=%s n-pool=%s k-cpcb=%s',
  NOCOMP?.toString(16), G_NODES?.toString(16), N_POOL?.toString(16), K_CPCB?.toString(16));

const m = createMachine({ workDir: process.cwd() });
m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
m.uxn.setSymbols(syms);

let dumped = false;
m.uxn.trace = (pc) => {
  if (dumped || pc !== NOCOMP) return;
  dumped = true;
  const ram = m.uxn.ram;
  const dev = m.uxn.dev;
  const rd16 = (addr) => (ram[addr] << 8) | ram[addr + 1];
  const cpcb = dev[K_CPCB & 0xff]; // zero page mapped into dev? no — zpage is ram[0..255]
  const kcp = ram[K_CPCB & 0xff] | (ram[(K_CPCB & 0xff) + 1] << 8); // zpage byte(s)
  const sb = (ram[K_CPCB] << 8 | ram[K_CPCB + 1]) + 9;
  console.log('k-cpcb zpage=%04x sb=%04x', kcp, sb);
  console.log('sb src-node=%d src-port=%d pair-kind=%d def-in=%d def-out=%d',
    rd16(sb + 0x11), rd16(sb + 0x13), ram[sb + 0x10], rd16(sb + 0x00), rd16(sb + 0x02));
  const nNodes = rd16(sb + 0x1a);
  const nEdges = rd16(sb + 0x1c);
  const nInits = rd16(sb + 0x1e);
  const poolTop = rd16(sb + 0x2c);
  console.log('n-nodes=%d n-edges=%d n-inits=%d pool-top=%d', nNodes, nEdges, nInits, poolTop);
  const poolStr = (off) => { let t = ''; for (let p = N_POOL + off; ram[p] !== 0 && p < N_POOL + 512; p++) t += String.fromCharCode(ram[p]); return t; };
  for (let i = 0; i < nEdges; i++) {
    const base = G_EDGES + i * 10;
    const f = [];
    for (let k = 0; k < 5; k++) f.push(rd16(base + k * 2));
    console.log('  edge[%d] src=%d(%s) sport=%d(%s) tgt=%d(%s) tport=%d(%s) ring=%s',
      i, f[0], JSON.stringify(poolStr(f[0])), f[1], JSON.stringify(poolStr(f[1])),
      f[2], JSON.stringify(poolStr(f[2])), f[3], JSON.stringify(poolStr(f[3])),
      f[4] === 0xffff ? 'ffff' : f[4]);
  }
  for (let i = 0; i < nNodes; i++) {
    const base = G_NODES + i * 4;
    const nameOff = rd16(base);
    const compOff = rd16(base + 2);
    let s = '';
    for (let p = N_POOL + nameOff; ram[p] !== 0 && p < N_POOL + 512; p++) s += String.fromCharCode(ram[p]);
    let cs = '';
    if (compOff !== 0xffff) {
      for (let p = N_POOL + compOff; ram[p] !== 0 && p < N_POOL + 512; p++) cs += String.fromCharCode(ram[p]);
    }
    console.log('  node[%d] name=%d (%s) comp=%s (%s)', i, nameOff, JSON.stringify(s), compOff === 0xffff ? 'ffff' : compOff, JSON.stringify(cs));
  }
  // raw pool dump
  let hex = '';
  for (let p = N_POOL; p < N_POOL + Math.min(poolTop + 8, 160); p++) {
    hex += ram[p].toString(16).padStart(2, '0') + (ram[p] >= 0x20 && ram[p] < 0x7f ? ' ' + String.fromCharCode(ram[p]) : '   ');
  }
  console.log('pool:', hex);
};
const r = m.uxn.evalVector(0x0100, 4000000);
console.log('trap:', JSON.stringify(r));
