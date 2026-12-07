// SPDX-License-Identifier: EUPL-1.2
// bench metrics: authoring-size counters for the slice-1 benchmark arms.
//
// Groups the sources so the comparison is honest:
//   graph      — the arm's authored graph (pipeline: graph.fbp; baseline:
//                slice1-test.tal minus its ~include lines)
//   harness    — the acceptance checks (shared by both arms)
//   components — the implementations (shared by both arms)
//   platform   — the kernel + ABI (the fixed cost both arms carry)
//
// Counters per group: bytes, non-blank lines, whitespace-delimited
// tokens (what the assemblers actually tokenize), and an ESTIMATED LLM
// token count (chars/4 — crude but standard; a real count depends on
// the tokenizer and should be recorded from the authoring session).
//
// Usage: node scripts/bench-metrics.mjs
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const root = path.dirname(path.dirname(url.fileURLToPath(import.meta.url)));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const metrics = (text) => {
  const nonBlank = text.split('\n').filter((l) => l.trim() !== '').length;
  const tokens = text.split(/\s+/).filter((t) => t !== '').length;
  const chars = text.length;
  return { bytes: Buffer.byteLength(text), lines: nonBlank, tokens, chars, llmEst: Math.ceil(chars / 4) };
};

const merge = (ms) =>
  ms.reduce(
    (acc, m) => ({
      bytes: acc.bytes + m.bytes,
      lines: acc.lines + m.lines,
      tokens: acc.tokens + m.tokens,
      chars: acc.chars + m.chars,
      llmEst: acc.llmEst + m.llmEst,
    }),
    { bytes: 0, lines: 0, tokens: 0, chars: 0, llmEst: 0 },
  );

// ---- the groups ------------------------------------------------------
// pipeline graph source: the .fbp as authored
const pipelineGraph = [metrics(read('benchmark/uxnflo/graph.fbp'))];

// baseline graph source: slice1-test.tal minus its ~include lines (the
// includes are the shared components/harness, counted in their groups)
const slice1 = read('apps/slice1/slice1-test.tal');
const authored = slice1
  .split('\n')
  .filter((l) => !l.startsWith('~'))
  .join('\n');
const baselineGraph = [metrics(authored)];

// harness: the acceptance checks (both arms share them)
const harness = [metrics(read('apps/slice1/bench-checks.tal')), metrics(read('apps/slice1/bench-main.tal'))];

// components: the manifest's sources plus the known support files
const manifest = JSON.parse(read('manifests/uxnflo.json'));
const compFiles = [...new Set(manifest.components.map((c) => c.path.split('#')[0]))]
  .filter((f) => f !== 'src/k1/file-svc-ops.tal') // pulled transitively by file-svc.tal
  .concat(['apps/slice1/driver.tal', 'src/k1/counter.tal', 'src/k1/sb-util.tal']);
const components = compFiles.map((f) => metrics(read(f)));

// platform: the kernel and its passes, the shared ABI and fbp helpers
const platform = [
  'src/kernel.tal', 'src/k-build.tal', 'src/k-sched.tal', 'src/k-poll.tal',
  'src/k-iips.tal', 'src/k-abi.tal', 'src/k-abi2.tal', 'src/k-trace.tal',
  'src/k-ram.tal', 'src/k1/sb-util.tal', 'lib/fbp/str.tal', 'lib/fbp/filedev.tal', 'lib/fbp/ip.tal',
].map((f) => metrics(read(f)));

// ---- the table -------------------------------------------------------
const pad = (s, n) => String(s).padEnd(n);
const fmt = (label, m) =>
  `${pad(label, 34)} ${pad(m.lines, 7)} ${pad(m.tokens, 8)} ${pad(m.llmEst, 9)} ${pad(m.bytes, 8)}`;

console.log('slice-1 authoring metrics (per arm)');
console.log(
  pad('group', 34) + pad('lines', 7) + pad('tokens', 8) + pad('est-llm', 9) + pad('bytes', 8),
);
console.log('-'.repeat(66));
console.log(fmt('PIPELINE graph (.fbp)', merge(pipelineGraph)));
console.log(fmt('BASELINE graph (gt tables)', merge(baselineGraph)));
console.log(fmt('harness (shared)', merge(harness)));
console.log(fmt('components (shared)', merge(components)));
console.log(fmt('platform: kernel+ABI (fixed)', merge(platform)));
const pipeTotal = merge([...pipelineGraph, ...harness, ...components]);
const baseTotal = merge([...baselineGraph, ...harness, ...components]);
console.log('-'.repeat(66));
console.log(fmt('PIPELINE arm authored total', pipeTotal));
console.log(fmt('BASELINE arm authored total', baseTotal));
const dt = baseTotal.tokens - pipeTotal.tokens;
const dl = baseTotal.lines - pipeTotal.lines;
console.log(`\ngraph-source delta: baseline is ${dt} tokens (+${Math.round((dt / pipeTotal.tokens) * 100)}%) and +${dl} lines over the pipeline's .fbp`);
console.log('(est-llm = chars/4, an approximation — record the real count from the authoring session for results.md)');
