// Stack-signature auditor: pairs every JSR2 with its JMP2r via a shadow
// call stack, records entry/exit WST depth for each routine, and diffs
// against the net effect declared in the source's ( ... -- ... ) comments.
// Only routines defined in the app modules are audited (kernel excluded:
// its block/resume paths legitimately move bytes through saved images).
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import fs from 'node:fs';

const a = await assemble('test/k1-test.tal', { engine: 'js' });
if (!a.ok) { console.error(a.errors); process.exit(1); }
const syms = a.symbols;
const symName = (addr) => syms.get(addr) ?? null;

// Parse declared signatures from the app sources.
const FILES = ['src/k1/fswalk.tal', 'src/k1/fswalk-walk.tal', 'src/k1/file-svc.tal', 'src/k1/file-svc-ops.tal', 'src/k1/md-parse.tal', 'src/k1/md-fields.tal', 'src/k1/tsv-row.tal', 'src/k1/sort.tal', 'src/k1/sort-sort.tal', 'src/k1/sortcmp.tal', 'src/k1/index-write.tal', 'src/k1/sb-util.tal', 'lib/fbp/ip.tal'];
const expectNet = {}; // name -> declared net bytes
for (const f of FILES) {
  const src = fs.readFileSync(f, 'utf8');
  const re = /^@([a-z][a-z0-9-]*)[ \t]+\(([^)]*)\)[ \t]*$/gm;
  let mm;
  while ((mm = re.exec(src))) {
    const name = mm[1], sig = mm[2];
    if (!sig.includes('--')) continue;
    const [before, after] = sig.split('--');
    const size = (tok) => {
      const t = tok.trim();
      if (!t || t === '--') return 0;
      if (t.endsWith('*')) return 2;
      if (t.endsWith('^')) return 1;
      return 0; // bare names are documentation
    };
    let net = 0;
    for (const t of after.split(/\s+/)) net += size(t);
    for (const t of before.split(/\s+/)) net -= size(t);
    expectNet[name] = net;
  }
}
console.log('declared signatures parsed:', Object.keys(expectNet).length);

const m = createMachine({ workDir: process.cwd() });
m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
m.uxn.setSymbols(syms);

const K_CUR = 0x2b; // zero page: current process slot
const shadows = {}; // per-process shadow stacks (processes interleave on block)
const seen = new Map(); // name -> Set of observed deltas
m.uxn.trace = (pc, op, wp) => {
  const cur = m.uxn.ram[K_CUR];
  (shadows[cur] ??= []);
  const shadow = shadows[cur];
  if (op === 0x2e) {
    const tgt = (m.uxn.ram[(pc - 2) & 0xffff] << 8) | m.uxn.ram[(pc - 1) & 0xffff];
    shadow.push({ name: symName(tgt), wpIn: wp });
  } else if (op === 0x6c) { // JMP2r
    const f = shadow.pop();
    if (!f) return;
    if (!f.name || !(f.name in expectNet)) return;
    const delta = wp - f.wpIn;
    if (!seen.has(f.name)) seen.set(f.name, new Set());
    seen.get(f.name).add(delta);
  }
};

await m.uxn.evalVector(0x0100, 4000000);

console.log('\n--- routines whose observed net disagrees with the declaration ---');
for (const [name, nets] of [...seen].sort()) {
  const want = expectNet[name];
  for (const got of nets) {
    if (got !== want) console.log(name.padEnd(28), 'declared net ' + want + ', observed ' + got, nets.size > 1 ? '(paths: ' + [...nets].join(',') + ')' : '');
  }
}
