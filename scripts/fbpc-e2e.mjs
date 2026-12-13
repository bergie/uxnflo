// SPDX-License-Identifier: EUPL-1.2
// fbpc end-to-end: .fbp fixtures become running graphs.
//
//   apps/fbpc/fx/<name>.fbp
//     --(fbpc)-->  build/fbpc/<name>.json     (uxnflo graph JSON)
//     --(manstrip)--> build/fbpc/<name>-strip.json + -includes.tal
//         (the per-graph manifest: only the graph's used component
//          entries; and the include list: the base triple plus the
//          used components' requires closure from uxnflo-deps.json)
//     --(graphc)--> build/fbpc/<name>.tal     (gt tables, one .tal per graph)
//     --(link + assemble + run)--> the graph executes to quiescence; the
//         fixture's checks assert on the kernel RAM state afterwards.
//
// Each tool runs as its own assembled ROM (one worklist pair — the lesson
// from the RAM-patch incident: never patch records in a loaded image).
// The linking phase reads graphc's emitted class table and provides the
// referenced labels: real implementations for the components the graph
// uses (from the manifest's path fields), JMP2r stubs for the rest.
// Implementation blocks are sliced out of their source files, so a block
// spanning several labels (the k0 produce/consume pair) comes along whole.
//
// Each fixture is also smoke-run on stock uxncli (drifblim-assembled) and
// must reach quiescence without a fault there; the value-level checks stay
// harness-side.
//
// Usage: node scripts/fbpc-e2e.mjs
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import { runCliRom } from '../vendor/pi-uxn/src/clitool.js';
import { attachZpStale, reportZpStale } from '../build/zp-stale.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const root = path.dirname(path.dirname(url.fileURLToPath(import.meta.url)));
fs.mkdirSync(path.join(root, 'tmp/fbpc-e2e'), { recursive: true });

let fail = 0;
const step = (name, ok, extra) => {
  console.log(`${name}: ${ok ? 'OK' : 'FAIL'}${extra ? ' ' + extra : ''}`);
  if (!ok) fail = 1;
};

// stock smoke: resolve a stock uxncli — $UXNCLI, then PATH, then the
// sibling checkout. Without one the stock steps are skipped (the ROMs
// must still run on stock; a skipped gate is visible, not silent)
const stockCli = process.env.UXNCLI
  || (() => { try { return execFileSync('sh', ['-c', 'command -v uxncli']).toString().trim(); } catch { return ''; } })()
  || (fs.existsSync(path.join(root, '../uxncli/bin/uxncli')) ? path.join(root, '../uxncli/bin/uxncli') : null);
if (!stockCli) console.log('stock smoke: SKIPPED — no uxncli found (set UXNCLI or provide ../uxncli)');

// ---- fixtures ----------------------------------------------------------
// A fixture: the .fbp source, the component implementations it needs
// (class label -> [source file, block label]), and checks run against the
// post-run RAM. pidOf(label) resolves a gt node's process id by component
// class label.
const fixtures = [
  {
    name: 'simple',
    fbp: 'apps/fbpc/fx/e2e.fbp',
    impls: {
      'comp-produce': ['test/k0-test.tal', 'comp-produce'],
      'comp-consume': ['test/k0-test.tal', 'comp-consume'],
    },
    check: (ctx) => {
      const consume = ctx.pidOf('comp-consume');
      const sb = ctx.sbOf(consume);
      const count = (ctx.ram[sb] << 8) | ctx.ram[sb + 1];
      const v = (i) => (ctx.ram[sb + 2 + i * 2] << 8) | ctx.ram[sb + 3 + i * 2];
      step('simple values', count === 3 && v(0) === 1 && v(1) === 2 && v(2) === 3,
        `count=${count} values=[${v(0)},${v(1)},${v(2)}] (want [1,2,3])`);
    },
  },
  {
    name: 'arith',
    fbp: 'apps/fbpc/fx/arith.fbp',
    impls: {
      'comp-consume': ['test/k0-test.tal', 'comp-consume'],
      'comp-add': ['lib/fbp/add.tal', 'comp-add'],
      'comp-sub': ['lib/fbp/sub.tal', 'comp-sub'],
      'comp-mul': ['lib/fbp/mul.tal', 'comp-mul'],
      'comp-div': ['lib/fbp/div.tal', 'comp-div'],
      'comp-compare': ['lib/fbp/compare.tal', 'comp-compare'],
      'comp-cmp': ['lib/fbp/compare.tal', 'comp-cmp'],
      'comp-and': ['lib/fbp/and.tal', 'comp-and'],
      'comp-or': ['lib/fbp/or.tal', 'comp-or'],
      'comp-xor': ['lib/fbp/xor.tal', 'comp-xor'],
    },
    check: (ctx) => {
      const consume = ctx.pidOf('comp-consume');
      const sb = ctx.sbOf(consume);
      const count = (ctx.ram[sb] << 8) | ctx.ram[sb + 1];
      const v = (i) => (ctx.ram[sb + 2 + i * 2] << 8) | ctx.ram[sb + 3 + i * 2];
      const got = `${count}:[${Array.from({length: count}, (_, i) => v(i)).join(',')}]`;
      step('arith values', ctx.want === got, `${got} (want ${ctx.want})`);
    },
    want: '1:[1]',
  },
];

// ---- slicing -----------------------------------------------------------
// one implementation block: from `@label (` to the next top-level @label
// (or EOF). A block holding several components comes along whole, which
// is why both k0 pair entries map to the same block label.
const sliceBlock = (src, label) => {
  const from = src.indexOf(`@${label} (`);
  if (from < 0) throw new Error(`implementation not found: ${label}`);
  let to = src.indexOf('\n@', from + 1);
  if (to < 0) to = src.length;
  return src.slice(from, to).trimEnd();
};

// ---- run helpers -------------------------------------------------------
const runRom = async (tal, maxCycles) => {
  const a = await assemble(path.relative(root, tal), { engine: 'js' });
  if (!a.ok) return { asm: a };
  const m = createMachine({ workDir: root, strict: true });
  m.uxn.setSymbols(a.symbols);
  m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
  // stale zero-page-scratch watch: components must not carry ZP state
  // across parks (any activation may run in between and rewrite the
  // cell). Auto-scoped: only ROMs that define @c-* tool cells are
  // checked — linked graph ROMs have none and pass vacuously.
  const zp = attachZpStale(m.uxn, a.symbols);
  const res = await m.uxn.evalVector(0x0100, maxCycles);
  return { asm: a, m, res, stderr: m.console.drainOutput().stderr, stale: reportZpStale(zp.findings()) };
};

// one-pair worklist variants of a tool's own graph block; the optional
// manifest path retargets graphc's hardcoded @scan-m1/@scan-m2 strings.
// Those live in comp-scan.tal — a separate include from graph.tal — so
// the patched copy is inlined over comp-scan's include line. Every
// patch asserts it changed something: a silent no-op once left graphc
// reading the full manifest while the stale-output check passed.
const variant = (tool, mainRel, graphRel, inPath, outPath, manifest) => {
  const main = fs.readFileSync(path.join(root, mainRel), 'utf8');
  const graph = fs.readFileSync(path.join(root, graphRel), 'utf8');
  const wl = `${inPath}, ${outPath}`;
  let patched = graph
    .replace(/@gt-iips [\s\S]*?(?=@gt-names)/, `@gt-iips 01\n\t00 00 01 03 ${wl.length.toString(16).padStart(2, '0')} 0000\n`)
    .replace(/@gt-data .+$/m, `@gt-data "${inPath}, "${outPath}`);
  let mainPatched = main.replace(`~${graphRel}`, patched);
  if (mainPatched === main) throw new Error(`${tool}: the ${graphRel} inline patch did not apply`);
  if (manifest) {
    const scanRel = 'apps/graphc/comp-scan.tal';
    const scan = fs.readFileSync(path.join(root, scanRel), 'utf8');
    const scanPatched = scan
      .replace(/@scan-m1 "[^\"]* 00/, `@scan-m1 "${manifest} 00`)
      .replace(/@scan-m2 "[^\"]* 00/, `@scan-m2 "${manifest} 00`);
    if (scanPatched === scan) throw new Error(`${tool}: the ${scanRel} scan-m1/m2 patch did not apply`);
    const withScan = mainPatched.replace(`~${scanRel}`, scanPatched);
    if (withScan === mainPatched) throw new Error(`${tool}: the ${scanRel} inline patch did not apply`);
    mainPatched = withScan;
  }
  const tal = path.join(root, `tmp/fbpc-e2e/${tool}.tal`);
  fs.writeFileSync(tal, mainPatched);
  return tal;
};

// ---- per fixture -------------------------------------------------------
for (const fx of fixtures) {
  console.log(`== ${fx.name} ==`);
  const jsonPath = path.join(root, `build/fbpc/${fx.name}.json`);
  const talPath = path.join(root, `build/fbpc/${fx.name}.tal`);
  const stripPath = path.join(root, `build/fbpc/${fx.name}-strip.json`);
  const incPath = path.join(root, `build/fbpc/${fx.name}-includes.tal`);

  // phase 0.9: the exports debug variant
  if (process.env.FBPC_EXPORTS_DEBUG) {
    const tal = variant('fbpc-exports', 'apps/fbpc/main.tal', 'apps/fbpc/graph.tal', 'apps/fbpc/fx/exports.fbp', 'build/fbpc/exports.json');
    console.log('variant at', tal);
  }
  // phase 1: fbpc compiles the .fbp fixture
  {
    fs.rmSync(jsonPath, { force: true });
    const tal = variant('fbpc-e2e', 'apps/fbpc/main.tal', 'apps/fbpc/graph.tal', fx.fbp, `build/fbpc/${fx.name}.json`);
    const r = await runRom(tal, 2000000);
    step(`${fx.name} fbpc`, r.res?.ok && fs.existsSync(jsonPath) && r.stale.length === 0,
      `cycles=${r.res?.cycleCount ?? '-'}${r.res?.fault ? ' fault=' + r.res.fault : ''}${r.stderr ? ' stderr=' + r.stderr.slice(0, 60) : ''}${r.stale.length ? ` staleZP=[${r.stale[0]}…]` : ''}`);
    for (const l of r.stale) console.log('  ' + l);
    if (fail) process.exit(1);
  }

  // phase 1.5: manstrip — the per-graph manifest + the include list
  {
    fs.rmSync(stripPath, { force: true });
    fs.rmSync(incPath, { force: true });
    const a = await assemble('apps/manstrip.tal', { engine: 'js' });
    if (!a.ok) { for (const e of a.errors) console.error(`${e.file}:${e.line}: ${e.message}`); process.exit(1); }
    const m = createMachine({ workDir: root, strict: true });
    const r = runCliRom(m, new Uint8Array(fs.readFileSync(a.romPath)), [
      `build/fbpc/${fx.name}.json`,
      'manifests/uxnflo.json,manifests/uxnflo-test.json',
      path.relative(root, stripPath),
      path.relative(root, incPath),
    ]);
    step(`${fx.name} manstrip`, r.ok && r.exitCode === 0 && fs.existsSync(stripPath) && fs.existsSync(incPath),
      `cycles=${r.cycles}${r.exitCode !== 0 ? ' exit=' + r.exitCode : ''}${r.stderr ? ' stderr=' + r.stderr.slice(0, 60) : ''}`);
    if (fail) process.exit(1);
  }

  // phase 2: graphc compiles the JSON into gt tables
  {
    fs.rmSync(talPath, { force: true });
    const tal = variant('graphc-e2e', 'apps/graphc/main.tal', 'apps/graphc/graph.tal', path.relative(root, jsonPath), `build/fbpc/${fx.name}.tal`, path.relative(root, stripPath));
    const r = await runRom(tal, 20000000);
    step(`${fx.name} graphc`, r.res?.ok && fs.existsSync(talPath) && r.stale.length === 0,
      `cycles=${r.res?.cycleCount ?? '-'}${r.res?.fault ? ' fault=' + r.res.fault : ''}${r.stderr ? ' stderr=' + r.stderr.slice(0, 60) : ''}${r.stale.length ? ` staleZP=[${r.stale[0]}…]` : ''}`);
    for (const l of r.stale) console.log('  ' + l);
    if (fail) process.exit(1);
  }

  // phase 3: link and run the compiled graph
  const emitted = fs.readFileSync(talPath, 'utf8');
  const clsLine = emitted.match(/@g-classes (.+)$/m);
  if (!clsLine) { console.log(`${fx.name}: graphc output missing @g-classes`); process.exit(1); }
  const classLabels = [...clsLine[1].matchAll(/=([a-z0-9-]+)/g)].map((m) => m[1]);

  // the node records: name-off(2) comp-off(2) comp-id(1); node index = pid
  const nodesLine = emitted.match(/@gt-nodes ([^\n]*)\n((?:\t[^\n]*\n)*)/);
  if (!nodesLine) { console.log(`${fx.name}: graphc output missing @gt-nodes`); process.exit(1); }
  const nodeRows = nodesLine[2].trim().split('\n').map((l) => l.trim().split(/\s+/));
  const pidOfClass = {};
  nodeRows.forEach((row, i) => { pidOfClass[classLabels[parseInt(row[2], 16)]] = i; });

  // the include list from manstrip's fragment: the base triple plus the
  // used components' requires closure, dedup'd in first-seen order.
  // Classes whose source file the fragment links whole need no slice;
  // the rest (the test fixtures' hand-written classes) stay explicit.
  const incLines = fs.readFileSync(incPath, 'utf8').trim().split('\n').map((l) => l.slice(1));
  const incSet = new Set(incLines);

  const blocks = [];
  const seen = new Set();
  for (const [label, [file, block]] of Object.entries(fx.impls)) {
    if (incSet.has(file)) continue;
    if (!seen.has(block)) {
      seen.add(block);
      blocks.push(sliceBlock(fs.readFileSync(path.join(root, file), 'utf8'), block));
    }
  }

  const lines = [
    '( SPDX-License-Identifier: EUPL-1.2 )',
    `( generated by scripts/fbpc-e2e.mjs — do not edit )`,
    `( the compiled graph of ${fx.fbp}, linked against`,
    '  its component implementations and run to quiescence )',
    '',
    '|00 @System &vector $2 &expansion $2 &wst $1 &rst $1 &metadata $2 &r $2 &g $2 &b $2 &debug $1 &state $1',
    '',
    ...incLines.map((p) => `~${p}`),
    '',
    ...blocks.flatMap((b) => [b, '']),
    `~build/fbpc/${fx.name}.tal`,
    '',
    '@k-cfg',
    `\t=gt-nodes =gt-edges =gt-iips =gt-names =gt-data =g-classes =${fx.name}-main =meta`,
    '\t=k-pcbs =k-conn =k-arrays =k-arena',
    '\t0000 0000 00 ( no snapshot hook, no trace ring, tracing off )',
    '',
    '@meta 00',
    `\t"uxnflo-e2e 00`,
    '\t01',
    '\t56 0050',
    '',
    `@${fx.name}-main ( -- )`,
    '\t#80 .System/state DEO',
    '\tJMP2r',
    '',
    '~src/k-ram.tal',
  ];
  const mainTal = path.join(root, `tmp/fbpc-e2e/${fx.name}-main.tal`);
  fs.writeFileSync(mainTal, lines.join('\n') + '\n');

  {
    const r = await runRom(mainTal, 10000000);
    const ok = r.res?.ok;
    step(`${fx.name} link+run`, ok, `cycles=${r.res?.cycleCount ?? '-'}${r.res?.fault ? ' fault=' + r.res.fault : ''}${r.stderr ? ' stderr=' + r.stderr.slice(0, 60) : ''}`);
    if (!ok) continue;
    const ram = r.m.uxn.ram;
    const symAddr = (n) => { for (const [ad, nm] of r.asm.symbols) if (nm === n) return ad; };
    const kPcbs = symAddr('k-pcbs'), kArena = symAddr('k-arena');
    const n = nodeRows.length;
    let allDone = true;
    for (let p = 0; p < n; p++) {
      const st = ram[kPcbs + p * 0x610 + 2];
      if (st !== 5) { allDone = false; console.log(`  pid${p}: status=${st} (want 5 DONE)`); }
    }
    step(`${fx.name} quiescence`, allDone, allDone ? `all ${n} nodes DONE` : '');
    let slotsFree = true;
    for (let s = 0; s < 16; s++) if (ram[kArena + s * 0x104] !== 0xff) { slotsFree = false; break; }
    step(`${fx.name} arena`, slotsFree, slotsFree ? 'all slots free' : '');
    const ctx = {
      ram, symAddr, want: fx.want,
      pidOf: (label) => {
        const pid = pidOfClass[label];
        if (pid === undefined) throw new Error(`no node uses ${label}`);
        return pid;
      },
      sbOf: (pid) => kPcbs + pid * 0x610 + 9,
    };
    fx.check(ctx);
  }

  // phase 4: stock smoke — the same linked source, drifblim-assembled, run
  // on stock uxncli to quiescence without a fault
  {
    if (!stockCli) {
      console.log(`${fx.name} stock: SKIPPED (no stock uxncli found)`);
      continue;
    }
    const rom = path.join(root, `build/fbpc/${fx.name}-main.rom`);
    try {
      execFileSync(stockCli,
        [path.join(root, 'toolchain/drifblim.rom'), path.relative(root, mainTal), path.relative(root, rom)],
        { cwd: root, stdio: 'pipe', timeout: 60000 });
      execFileSync(stockCli, [rom],
        { cwd: root, stdio: 'pipe', input: '', timeout: 60000 });
      step(`${fx.name} stock`, true, `quiesced on ${path.relative(root, stockCli)}`);
    } catch (e) {
      step(`${fx.name} stock`, false, String(e.stderr || e.message).slice(0, 120));
    }
  }
}

process.exitCode = fail;
