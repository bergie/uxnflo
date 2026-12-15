// SPDX-License-Identifier: EUPL-1.2
// benchmark e2e smoke: arm B's slice-1 graph authored as .fbp source,
// compiled through the fbpc -> graphc pipeline, linked with the real
// component implementations and the bench harness, and run against the
// benchmark fixtures. The TAP results and cycles are compared with the
// hand-written baseline (apps/slice1/slice1-test.tal).
//
//   benchmark/uxnflo/graph.fbp
//     --(fbpc)-->  build/fbpc/bench.json
//     --(graphc)--> build/fbpc/bench.tal
//     --(link)-->  tmp/fbpc-bench/main.tal (components + harness + tables)
//     --(run)-->   TAP assertions in the fixture workDir
//
// Usage: node scripts/bench-e2e.mjs
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import { runCliRom } from '../vendor/pi-uxn/src/clitool.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const root = path.dirname(path.dirname(url.fileURLToPath(import.meta.url)));
fs.mkdirSync(path.join(root, 'tmp/fbpc-bench'), { recursive: true });
// stale artifacts from earlier runs would mask pipeline failures: the
// step checks verify existence, so the outputs must start absent
fs.rmSync(path.join(root, 'build/fbpc/bench.json'), { force: true });
fs.rmSync(path.join(root, 'build/fbpc/bench.tal'), { force: true });
fs.rmSync(path.join(root, 'build/fbpc/bench-strip.json'), { force: true });
fs.rmSync(path.join(root, 'build/fbpc/bench-includes.tal'), { force: true });

let fail = 0;
const step = (name, ok, extra) => {
  console.log(`${name}: ${ok ? 'OK' : 'FAIL'}${extra ? ' ' + extra : ''}`);
  if (!ok) fail = 1;
};

// one-pair worklist variants of a tool's own graph block; the optional
// manifest path retargets graphc's hardcoded @scan-m1/@scan-m2 strings
// (comp-scan.tal — inlined over its include line, same as fbpc-e2e)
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
      .replace(/@scan-m1 "[^"]* 00/, `@scan-m1 "${manifest} 00`)
      .replace(/@scan-m2 "[^"]* 00/, `@scan-m2 "${manifest} 00`);
    if (scanPatched === scan) throw new Error(`${tool}: the ${scanRel} scan-m1/m2 patch did not apply`);
    const withScan = mainPatched.replace(`~${scanRel}`, scanPatched);
    if (withScan === mainPatched) throw new Error(`${tool}: the ${scanRel} inline patch did not apply`);
    mainPatched = withScan;
  }
  const tal = path.join(root, `tmp/fbpc-bench/${tool}.tal`);
  fs.writeFileSync(tal, mainPatched);
  return tal;
};

const runRom = async (tal, workDir, maxCycles) => {
  const t0 = Date.now();
  const a = await assemble(path.relative(root, tal), { engine: 'js' });
  if (!a.ok) return { asm: a, wallMs: Date.now() - t0 };
  const m = createMachine({ workDir, strict: true });
  m.uxn.setSymbols(a.symbols);
  m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
  const res = await m.uxn.evalVector(0x0100, maxCycles);
  const wallMs = Date.now() - t0;
  return { asm: a, m, res, wallMs, stderr: m.console.drainOutput().stderr };
};

// ---- phase 1: fbpc compiles the .fbp graph --------------------------
{
  const tal = variant('fbpc-bench', 'apps/fbpc/main.tal', 'apps/fbpc/graph.tal',
    'benchmark/uxnflo/graph.fbp', 'build/fbpc/bench.json');
  const r = await runRom(tal, root, 20000000);
  step('fbpc', r.res?.ok && fs.existsSync(path.join(root, 'build/fbpc/bench.json')),
    `wall=${r.wallMs}ms cycles=${r.res?.cycleCount ?? '-'}${r.res?.fault ? ' fault=' + r.res.fault : ''}${r.stderr ? ' stderr=' + r.stderr.slice(0, 60) : ''}`);
  if (fail) process.exit(1);
}

// ---- phase 1.5: manstrip — the per-graph manifest + the include list
{
  const stripPath = path.join(root, 'build/fbpc/bench-strip.json');
  const incPath = path.join(root, 'build/fbpc/bench-includes.tal');
  const a = await assemble('apps/manstrip.tal', { engine: 'js' });
  if (!a.ok) { for (const e of a.errors) console.error(`${e.file}:${e.line}: ${e.message}`); process.exit(1); }
  const m = createMachine({ workDir: root, strict: true });
  const r = runCliRom(m, new Uint8Array(fs.readFileSync(a.romPath)), [
    'build/fbpc/bench.json',
    'manifests/uxnflo.json,manifests/uxnflo-test.json',
    path.relative(root, stripPath),
    path.relative(root, incPath),
  ]);
  step('manstrip', r.ok && r.exitCode === 0 && fs.existsSync(stripPath) && fs.existsSync(incPath),
    `cycles=${r.cycles}${r.exitCode !== 0 ? ' exit=' + r.exitCode : ''}${r.stderr ? ' stderr=' + r.stderr.slice(0, 60) : ''}`);
  if (fail) process.exit(1);
}

// ---- phase 2: graphc compiles the JSON into gt tables ----------------
{
  const tal = variant('graphc-bench', 'apps/graphc/main.tal', 'apps/graphc/graph.tal',
    'build/fbpc/bench.json', 'build/fbpc/bench.tal', 'build/fbpc/bench-strip.json');
  const r = await runRom(tal, root, 20000000);
  step('graphc', r.res?.ok && fs.existsSync(path.join(root, 'build/fbpc/bench.tal')),
    `wall=${r.wallMs}ms cycles=${r.res?.cycleCount ?? '-'}${r.res?.fault ? ' fault=' + r.res.fault : ''}${r.stderr ? ' stderr=' + r.stderr.slice(0, 60) : ''}`);
  if (fail) process.exit(1);
}

// ---- phase 3: link the benchmark ROM ---------------------------------
const emitted = fs.readFileSync(path.join(root, 'build/fbpc/bench.tal'), 'utf8');
const clsLine = emitted.match(/@g-classes (.+)$/m);
if (!clsLine) { console.log('graphc output missing @g-classes'); process.exit(1); }
const labels = [...clsLine[1].matchAll(/=([a-z0-9-]+)/g)].map((m2) => m2[1]);

// the component sources: read from the manifest's path fields so the
// link can't drift from the manifest
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifests/uxnflo.json'), 'utf8'));
const srcFor = {};
for (const c of manifest.components) {
  const label = c.path.split('#')[1];
  srcFor[label] = c.path.split('#')[0];
}
const missing = labels.filter((l) => !srcFor[l]);
if (missing.length) { console.log('no manifest source for:', missing.join(', ')); process.exit(1); }
let files = [...new Set(labels.map((l) => srcFor[l]))];
// drop files already pulled transitively by another included file's own
// ~includes (file-svc.tal includes file-svc-ops.tal; emitting both
// duplicates every label)
const pulls = (f) => {
  const s = fs.readFileSync(path.join(root, f), 'utf8');
  return [...s.matchAll(/~(\S+)/g)].map((m2) => m2[1]);
};
const pulled = new Set();
for (const f of files) for (const p of pulls(f)) pulled.add(p);
files = files.filter((f) => !pulled.has(f));
// the slice-1 driver reuses counter.tal's helpers (cnt-*, qa-*) and
// toggle's patch needs sb-util — the baseline's include set covers both
files.push('src/k1/counter.tal', 'src/k1/sb-util.tal');

const mainTal = path.join(root, 'tmp/fbpc-bench/main.tal');
const lines = [
  '( SPDX-License-Identifier: EUPL-1.2 )',
  '( generated by scripts/bench-e2e.mjs — do not edit )',
  '( arm B via the pipeline: the .fbp graph compiled by fbpc and',
  '  graphc, linked with the manifest\'s component sources and the',
  '  bench harness — the hand-written baseline is',
  '  apps/slice1/slice1-test.tal )',
  '',
  '|00 @System &vector $2 &expansion $2 &wst $1 &rst $1 &metadata $2 &r $2 &g $2 &b $2 &debug $1 &state $1',
  '|d0 @AgentTest &plan $2 &assert $1 &mark $1 &check $1 &pad $1 &msg $2 &pad2 $2 &snap-addr $2 &snap-len $2 &pad3 $1 &done $1',
  '',
  '( test state: zero page, above the kernel\'s block )',
  '@t-i $1',
  '@t-ok $1',
  '@t-name $2',
  '@t-len $2',
  '@t-j $2',
  '@t-hit $2',
  '@t-lit $2',
  '@t-n $1',
  '@t-snapn $1',
  '@t-h1 $2',
  '@t-h2 $2',
  '',
  '~src/kernel.tal',
  '~test/tap.tal',
  '',
  '~lib/fbp/str.tal',
  '~lib/fbp/filedev.tal',
  '~lib/fbp/ip.tal',
  '',
];
for (const f of files) lines.push(`~${f}`);
lines.push(
  '',
  '~build/fbpc/bench.tal',
  '',
  '@k-cfg',
  '\t=gt-nodes =gt-edges =gt-iips =gt-names =gt-data =g-classes =t-main =meta',
  '\t=k-pcbs =k-conn =k-arrays =k-arena =t-snap',
  '\t0000 0000 00',
  '',
  '@meta 00',
  '\t"uxnflo-bench 00',
  '\t01',
  '\t56 0050',
  '',
  '~apps/slice1/bench-checks.tal',
  '~apps/slice1/bench-main.tal',
  '',
  '~src/k-ram.tal',
  '',
  '( capture buffers in free RAM above the kernel arena, below the',
  '  trace ring — the hand-written baseline reserves the same at |d400 )',
  '|d400 @t-got $400',
  '|d800 @t-cap0 $380',
  '|db80 @t-cap1 $380',
  '|df00 @t-cap2 $380',
  '|e280 @t-cap3 $380',
  '|e600 @t-capl 0000 0000 0000 0000',
);
fs.writeFileSync(mainTal, lines.join('\n') + '\n');

// ---- phase 4: run against the fixtures -------------------------------
{
  const wd = path.join(root, 'tmp/fbpc-bench/wd');
  execFileSync(path.join(root, 'apps/slice1/fixtures-reset.sh'), [wd], { cwd: root });
  const r = await runRom(mainTal, wd, 20000000);
  if (!r.res) { step('link', false, 'assembly failed'); process.exit(1); }
  const { stderr } = r.m.console.drainOutput();
  const taps = [];
  let passed = 0, leaked = 0;
  for (const e of r.m.agent.events) {
    if (e.type === 'plan') taps.push(`1..${e.count}`);
    else if (e.type === 'ok') { passed++; taps.push(`ok ${passed} - ${e.message ?? ''}`); }
    else if (e.type === 'not-ok') { passed++; taps.push(`not ok ${passed} - ${e.message ?? ''}`); }
    else if (e.type === 'stack-leak') { leaked++; taps.push(`not ok - stack leak`); }
  }
  const ok = r.res.ok && !fail;
  step('link+run', r.res.ok, `wall=${r.wallMs}ms cycles=${r.res.cycleCount}${r.res.fault ? ' fault=' + r.res.fault : ''}${stderr ? ' stderr=' + stderr.slice(0, 60) : ''}`);
  console.log('TAP:', taps.join(' | ') || '(empty)');
  console.log(`assertions: ${passed} passed, ${leaked} leaks (baseline: 11 pass, 0 leaks)`);
  if (passed < 11 || leaked > 0 || !r.res.ok) fail = 1;
}

process.exitCode = fail;
