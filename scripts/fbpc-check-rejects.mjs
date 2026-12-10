// SPDX-License-Identifier: EUPL-1.2
// fbpc reject check: for every expected-rejection fixture in
// apps/fbpc/fx/reject/, assemble a dedicated ROM whose worklist holds
// exactly that one pair, run it, and assert the flow freezes with the
// documented error on stderr. One record per ROM — no runtime patching:
// a patched multi-record worklist leaves the stale records pointing at
// NUL-capped data, and the writer then happily writes its output into
// whatever a stale path cell resolves to (it once overwrote six fixture
// sources — see docs/FINDINGS.md, session 14).
//
// Usage: node scripts/fbpc-check-rejects.mjs
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const root = path.dirname(path.dirname(url.fileURLToPath(import.meta.url)));
const fxDir = path.join(root, 'apps/fbpc/fx/reject');
const tmpDir = path.join(root, 'tmp/fbpc-reject');
fs.mkdirSync(tmpDir, { recursive: true });

// fixture base -> expected stderr substring (the documented rejection reason)
const expected = {
  annot: 'annotations-unsupported',
  arrayport: 'array-port-unsupported',
  badmeta: 'edge-metadata-unsupported',
  badrange: 'number-out-of-range',
  broken: 'arrow-without-target',
  dangling: 'dangling-iip',
  emptycomp: 'process-without-component',
  doublecomma: 'unexpected-char',
  exports: 'exports-unsupported',
  float: 'iip-float-unsupported',
  nocomp: 'process-without-component',
  nodemeta: 'node-metadata-unsupported',
  object: 'iip-object-unsupported',
};

const main = fs.readFileSync(path.join(root, 'apps/fbpc/main.tal'), 'utf8');
const graph = fs.readFileSync(path.join(root, 'apps/fbpc/graph.tal'), 'utf8');

// one-pair variants of the graph's IIP tables. The uxntal string tokens
// are quote-to-whitespace: each path is its own quoted token and the
// ", " separator rides at the end of the first one
const patchedGraph = (wl, len) => {
  const [inPath, outPath] = wl.split(', ');
  return graph
    .replace(
      /@gt-iips [\s\S]*?(?=@gt-names)/,
      `@gt-iips 01\n\t00 00 01 03 ${len.toString(16).padStart(2, '0')} 0000\n`,
    )
    .replace(/@gt-data .+$/m, `@gt-data "${inPath}, "${outPath}`);
};
const variantMain = (wl, len) =>
  main.replace('~apps/fbpc/graph.tal', patchedGraph(wl, len));

let fail = 0;
for (const f of fs.readdirSync(fxDir).filter((x) => x.endsWith('.fbp')).sort()) {
  const base = path.basename(f, '.fbp');
  const wl = `apps/fbpc/fx/reject/${f}, build/fbpc/reject-${base}.json`;
  const bytes = [...wl].map((c) => c.charCodeAt(0));
  if (bytes.length > 0xff) { console.log(`${base}: worklist chunk too long`); fail = 1; continue; }
  const tal = path.join(tmpDir, `${base}.tal`);
  fs.writeFileSync(tal, variantMain(wl, bytes.length));
  const asm = await assemble(path.relative(root, tal), { engine: 'js' });
  if (!asm.ok) { console.log(`${base}: ASSEMBLY FAIL`); fail = 1; continue; }
  const m = createMachine({ workDir: root, strict: true });
  m.uxn.setSymbols(asm.symbols);
  m.loadRom(new Uint8Array(fs.readFileSync(asm.romPath)));
  const res = m.uxn.evalVector(0x0100, 1000000);
  const { stderr } = m.console.drainOutput();
  const outPath = path.join(root, `build/fbpc/reject-${base}.json`);
  const wrote = fs.existsSync(outPath);
  if (stderr.includes(expected[base])) {
    console.log(`${base}: REJECT OK (${stderr.trim().slice(0, 60)})`);
  } else if (!stderr && res.ok && wrote) {
    console.log(`${base}: FAIL compiled cleanly (want ${expected[base]})`);
    fail = 1;
  } else {
    fail = 1;
    console.log(`${base}: FAIL ok=${res.ok} cycles=${res.cycleCount} wrote=${wrote} stderr=${JSON.stringify(stderr.trim().slice(0, 80))} want=${JSON.stringify(expected[base])}`);
  }
}
process.exitCode = fail;
