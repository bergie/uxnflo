#!/usr/bin/env node
// SPDX-License-Identifier: CC0-1.0
// benchmark/collect.mjs — compute the benchmark/README.md §7 measures from raw
// harness output. Never edit numbers by hand; re-run this instead.
//
// Usage:
//   node benchmark/collect.mjs count <entry.tal>
//       source lines (non-blank, non-comment) over the ~include tree,
//       include-tree file list, assembled ROM bytes.
//
//   node benchmark/collect.mjs run <test.tal> [--workDir <dir>] [--name <n>]
//       assemble + headless run: cycles, TAP assertions, stack leaks,
//       per-device operation counts.
//
//   node benchmark/collect.mjs suite <suite.json>
//       run all entries (optional per-entry reset script), write one JSON
//       record to benchmark/results/runs/ and print a markdown summary.
//
// The pi-uxn harness is resolved from $UXNFLO_PIUXN or the default install
// path used by this project's tooling.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';

const PIUXN_DEFAULT = '/Users/bergie/Projects/dotfiles/pi/.pi/agent/npm/node_modules/@meri-imperiumi/pi-uxn';
const PIUXN = process.env.UXNFLO_PIUXN ?? PIUXN_DEFAULT;
const require = createRequire(import.meta.url);
const { assemble } = require(path.join(PIUXN, 'src', 'assembler.js'));
const { createMachine } = require(path.join(PIUXN, 'src', 'devices.js'));

// --- source metrics ---------------------------------------------------------

// Count non-blank, non-comment lines. Uxntal comments are ( ... ); they do
// not nest and may span lines.
export function countLines(text) {
  let inComment = false;
  let lines = 0;
  for (const raw of text.split('\n')) {
    let line = raw;
    let hadCode = false;
    while (line.length > 0) {
      if (inComment) {
        const end = line.indexOf(')');
        if (end === -1) { line = ''; } else { inComment = false; line = line.slice(end + 1); }
      } else {
        const open = line.indexOf('(');
        const close = line.indexOf(')');
        if (open === -1) { if (line.trim().length > 0) hadCode = true; line = ''; }
        else if (close !== -1 && close < open) { if (line.slice(0, close).trim().length > 0) hadCode = true; line = line.slice(close + 1); }
        else { if (line.slice(0, open).trim().length > 0) hadCode = true; inComment = true; line = line.slice(open + 1); }
      }
    }
    if (hadCode) lines++;
  }
  return lines;
}

// Walk the ~include tree of a .tal file, returning { lines, files }.
export function sourceMetrics(entryFile, root = process.cwd()) {
  const seen = new Set();
  let lines = 0;
  const walk = (file) => {
    const abs = path.resolve(root, file);
    if (seen.has(abs)) return;
    seen.add(abs);
    const text = fs.readFileSync(abs, 'utf8');
    for (const raw of text.split('\n')) {
      const inc = raw.trim().match(/^~(\S+)/);
      if (inc) {
        // resolution matches the assembler: file-relative first, then CWD
        const target = inc[1].startsWith('/') ? inc[1]
          : fs.existsSync(path.join(path.dirname(abs), inc[1]))
            ? path.join(path.dirname(abs), inc[1])
            : path.join(root, inc[1]);
        walk(target);
      }
    }
    lines += countLines(text);
  };
  walk(entryFile);
  return { lines, files: [...seen].map((f) => path.relative(root, f)).sort() };
}

// --- run metrics ------------------------------------------------------------

// Assemble + headless-run a test ROM with per-device op counters.
export async function runRom(testFile, { workDir = '.', maxCycles = 20_000_000, root = process.cwd() } = {}) {
  const res = await assemble(path.resolve(root, testFile));
  if (!res.ok) return { ok: false, failure: 'assemble: ' + (res.errors ?? []).map((e) => e.message).join('; ') };
  const machine = createMachine({ workDir: path.resolve(root, workDir), strict: true });
  machine.loadRom(new Uint8Array(fs.readFileSync(res.romPath)));
  machine.uxn.setSymbols(res.symbols);

  const deviceOps = {};
  const hook = (name, dev) => {
    if (!dev) return;
    deviceOps[name] = { deo: 0, dei: 0 };
    if (dev.deo) { const origDeo = dev.deo.bind(dev); dev.deo = (p, v) => { deviceOps[name].deo++; return origDeo(p, v); }; }
    if (dev.dei) { const origDei = dev.dei.bind(dev); dev.dei = (p) => { deviceOps[name].dei++; return origDei(p); }; }
  };
  hook('file1', machine.file1);
  hook('file2', machine.file2);
  hook('screen', machine.screen);
  hook('controller', machine.controller);
  hook('datetime', machine.datetime);
  hook('system', machine.system);

  const out = machine.uxn.evalVector(0x0100, maxCycles);
  const ev = machine.agent.events;
  const assertions = ev.filter((e) => e.type === 'ok').length;
  const failures = ev.filter((e) => e.type === 'not-ok' || e.type === 'stack-leak');
  const run = {
    ok: out.ok && failures.length === 0 && (out.exitCode === undefined || out.exitCode === 0),
    cycles: out.cycleCount ?? 0,
    assertions,
    failures: failures.length,
    leaks: ev.filter((e) => e.type === 'stack-leak').length,
    deviceOps,
    fault: out.ok ? undefined : { fault: out.fault, pc: out.pc, symbol: out.symbol },
  };
  if (out.ok && out.exitCode !== undefined && out.exitCode !== 0) {
    run.ok = false;
    run.failure = `exit code ${out.exitCode}`;
    run.failureDetail = failures.map((f) => `not ok - ${f.message}`).join('; ');
  }
  return run;
}

// --- suite runner -----------------------------------------------------------

async function runSuite(suiteFile) {
  const root = process.cwd();
  const suite = JSON.parse(fs.readFileSync(path.resolve(root, suiteFile), 'utf8'));
  const record = {
    arm: suite.arm, slice: suite.slice, date: new Date().toISOString(),
    kernelCommit: gitCommit(),
    entries: [],
  };
  for (const e of suite.entries) {
    if (e.reset) execFileSync(e.reset, [path.resolve(root, e.workDir)], { cwd: root, stdio: 'pipe' });
    const run = await runRom(e.tal, { workDir: e.workDir ?? '.', maxCycles: e.maxCycles, root });
    record.entries.push({ name: e.name ?? e.tal, tal: e.tal, ...run });
  }
  record.ok = record.entries.every((r) => r.ok);

  const outDir = path.join(root, 'benchmark', 'results', 'runs');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(outDir, `${stamp}-arm${record.arm}-slice${record.slice}.json`);
  fs.writeFileSync(outFile, JSON.stringify(record, null, 1) + '\n');

  console.log(`record: ${path.relative(root, outFile)} ok=${record.ok}`);
  for (const r of record.entries) {
    const ops = Object.entries(r.deviceOps ?? {}).map(([k, v]) => `${k}:${v.deo + v.dei}`).join(' ');
    console.log(`${r.ok ? 'ok' : 'FAIL'} ${r.name} cycles=${r.cycles} assertions=${r.assertions} failures=${r.failures} leaks=${r.leaks} ops[${ops}]`);
  }
}

function gitCommit() {
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim(); }
  catch { return 'unknown'; }
}

// --- cli (only when run directly; the smoketest imports the functions) ------

async function main() {
  const [, , cmd, ...rest] = process.argv;
  const arg = (flag) => {
    const i = rest.indexOf(flag);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  if (cmd === 'count') {
    const m = sourceMetrics(rest[0]);
    const res = await assemble(path.resolve(rest[0]));
    const bytes = res.ok ? fs.statSync(res.romPath).size : null;
    console.log(JSON.stringify({ lines: m.lines, files: m.files, romBytes: bytes }, null, 1));
  } else if (cmd === 'run') {
    console.log(JSON.stringify(await runRom(rest[0], { workDir: arg('--workDir') ?? '.' }), null, 1));
  } else if (cmd === 'suite') {
    await runSuite(rest[0]);
  } else {
    console.error('usage: collect.mjs count|run|suite ...');
    process.exit(1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) await main();
