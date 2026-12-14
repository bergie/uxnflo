// SPDX-License-Identifier: EUPL-1.2
// fbpc golden check: compiles every fixture in apps/fbpc/fx/ through the
// vendored pi-uxn harness and compares each output JSON against the
// committed reference goldens in apps/fbpc/goldens/. The goldens are the
// reference @noflo/fbp parser's graphs, translated to fbpc's exact output
// shape — generated once from the sibling noflo checkout and committed,
// so CI needs no sibling repository. Refresh them with `make goldens-regen`
// (or `node scripts/fbpc-check-goldens.mjs --regen`) after changing the
// fixtures or adopting a parser-semantics change; that mode requires the
// sibling noflo checkout and applies the documented strict-profile
// deviations:
//   - `-(ring=N)>` and `-(highWaterMark=N)>` both normalize to a numeric
//     `metadata.ring` on the target side (the reference keeps them as
//     separate edge metadata keys, ring as a string)
//   - the JSON document shape is fbpc's (nodes/edges/inits, 2-space indent)
// Usage: node scripts/fbpc-check-goldens.mjs [--rom path] [--workdir dir] [--regen]
import { runTests } from '../vendor/pi-uxn/src/runner.js';
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const root = path.dirname(path.dirname(url.fileURLToPath(import.meta.url)));
const fxDir = path.join(root, 'apps/fbpc/fx');
const goldenDir = path.join(root, 'apps/fbpc/goldens');
const outDir = path.join(root, 'build/fbpc');
fs.mkdirSync(outDir, { recursive: true });

const regen = process.argv.includes('--regen');

const accepted = fs.readdirSync(fxDir).filter((f) => f.endsWith('.fbp')).sort();

// the multi-chunk worklist IIP: pairs joined by ", ", chunked at
// pair boundaries to fit the kernel slot payload cap ($100 bytes)
const names = accepted.map((f) => f.replace(/\.fbp$/, ''));
const pairs = names.map((n) => `apps/fbpc/fx/${n}.fbp, build/fbpc/${n}.json`);
const worklist = pairs.join(', ');
const chunks = [];
let cur = '';
for (const p of pairs) {
  const cand = cur ? `${cur}, ${p}` : p;
  if (cand.length > 250 && cur) { chunks.push(cur); cur = p; } else { cur = cand; }
}
chunks.push(cur);

// one-pair worklist variant: fbpc with the fixture's pair embedded, the
// same pattern scripts/fbpc-e2e.mjs uses — one failing fixture no longer
// kills the whole worklist flow
const variant = (inPath, outPath) => {
  const main = fs.readFileSync(path.join(root, 'apps/fbpc/main.tal'), 'utf8');
  const graph = fs.readFileSync(path.join(root, 'apps/fbpc/graph.tal'), 'utf8');
  const wl = `${inPath}, ${outPath}`;
  const patched = graph
    .replace(/@gt-iips [\s\S]*?(?=@gt-names)/, `@gt-iips 01\n\t00 00 01 03 ${wl.length.toString(16).padStart(2, '0')} 0000\n`)
    .replace(/@gt-data .+$/m, `@gt-data "${inPath}, "${outPath}`);
  const tal = path.join(root, 'tmp/fbpc-e2e/fbpc-golden.tal');
  fs.mkdirSync(path.dirname(tal), { recursive: true });
  fs.writeFileSync(tal, main.replace('~apps/fbpc/graph.tal', patched));
  return tal;
};

const runVariant = async (tal) => {
  const a = await assemble(path.relative(root, tal), { engine: 'js' });
  if (!a.ok) return { ok: false, failure: 'assembly failed: ' + (a.errors ?? []).map((e) => `${e.file}:${e.line} ${e.message}`).join('; ') };
  const m = createMachine({ workDir: root, strict: true });
  m.uxn.setSymbols(a.symbols);
  m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
  const res = await m.uxn.evalVector(0x0100, 4000000);
  return { ok: res.ok, failure: res.fault ?? undefined, stderr: m.console.drainOutput().stderr };
};

// generate the worklist data block for the current graph.tal shape and
// GUARD against drift: the flow compiles graph.tal's embedded worklist, so
// the script's pair list must match it exactly (else the check would
// validate a stale fixture set)
console.log('worklist bytes:', worklist.length, 'chunks:', chunks.map((c) => c.length).join('/'));
{
  const graph = fs.readFileSync(path.join(root, 'apps/fbpc/graph.tal'), 'utf8');
  const m = graph.match(/@gt-iips (\d+)\n((?:\t[^\n]+\n)+)/);
  if (!m) throw new Error('gt-iips not found in graph.tal');
  const recs = m[2].trim().split('\n').map((l) => l.trim().split(/\s+/).map((t) => parseInt(t, 16)));
  const md = graph.match(/@gt-data (.+)$/m);
  if (!md) throw new Error('gt-data not found in graph.tal');
  // decode the uxntal token string: each token is a quote followed by
  // non-whitespace (no closing quote), concatenated verbatim into the blob
  const tokens = md[1].match(/"[^ \n]*/g) || [];
  const data = tokens.map((t) => t.slice(1)).join('');
  const wl = recs.map(([, , , , len, off]) => data.slice(off, off + len)).join('');
  // structural comparison: split into fields (the drive skips spaces and
  // tolerates a trailing comma, and the uxntal tokens drop separator
  // spaces), so encoding differences don't mask real fixture drift
  const fields = (s) => JSON.stringify(s.replace(/ /g, '').split(',').filter(Boolean).sort());
  if (fields(wl) !== fields(worklist)) {
    console.log('WORKLIST DRIFT: graph.tal compiles a different fixture set than the checker expects.');
    console.log('  graph.tal:', JSON.stringify(wl.slice(0, 80)) + '...');
    console.log('  checker:  ', JSON.stringify(worklist.slice(0, 80)) + '...');
    process.exitCode = 1;
    process.exit();
  }
}
if (regen) {
  // refresh apps/fbpc/goldens/ from the reference parser (the sibling
  // noflo checkout) — a maintainer action, not part of the CI gate
  const refDir = path.join(root, '../noflo/packages/fbp');
  const { parse } = await import(url.pathToFileURL(path.join(refDir, 'src/parse.js')))
    .catch(() => { console.error('regen needs the sibling noflo checkout at ' + refDir); process.exit(1); });
  // translate a reference graph to fbpc's output document
  const esc = (s) => JSON.stringify(s).slice(1, -1);
  const fmtNum = (n) => {
    // two's complement 16-bit signed rendering, b-snum's contract
    const v = n & 0xffff;
    return v >= 0x8000 ? -(0x10000 - v) : v;
  };
  const refGraph = (name) => {
    const src = fs.readFileSync(path.join(fxDir, `${name}.fbp`), 'utf8');
    return parse(src);
  };
  const expected = (name) => {
    const g = refGraph(name);
    const lines = ['{'];
    // nodes
    const procs = Object.entries(g.processes);
    if (procs.length === 0) lines.push('  "nodes": [],');
    else {
      lines.push('  "nodes": [');
      lines.push(procs.map(([id, p]) => `    { "id": "${esc(id)}", "component": "${esc(p.component)}" }`).join(',\n'));
      lines.push('  ],');
    }
    // edges
    const edges = g.connections.filter((c) => c.src);
    if (edges.length === 0) lines.push('  "edges": [],');
    else {
      lines.push('  "edges": [');
      lines.push(edges.map((c) => {
        let t = `    { "source": { "id": "${esc(c.src.process)}", "port": "${esc(c.src.port)}" }, "target": { "id": "${esc(c.tgt.process)}", "port": "${esc(c.tgt.port)}"`;
        if (c.metadata && c.metadata.ring !== undefined) t += `, "metadata": { "ring": ${fmtNum(Number(c.metadata.ring))} }`;
        if (c.metadata && c.metadata.highWaterMark !== undefined) t += `, "metadata": { "ring": ${fmtNum(Number(c.metadata.highWaterMark))} }`;
        return t + ' } }';
      }).join(',\n'));
      lines.push('  ],');
    }
    // inits
    const inits = g.connections.filter((c) => c.data !== undefined);
    if (inits.length === 0) lines.push('  "inits": []');
    else {
      lines.push('  "inits": [');
      lines.push(inits.map((c) => {
        const v = typeof c.data === 'number'
          ? String(fmtNum(c.data))
          : `"${esc(c.data)}"`;
        return `    { "data": ${v}, "target": { "id": "${esc(c.tgt.process)}", "port": "${esc(c.tgt.port)}" } }`;
      }).join(',\n'));
      lines.push('  ]');
    }
    // the exported inports/outports, only when present (fbpc's
    // emit-only-when-present contract) — the GraphPort shape maps
    // 1:1 to fbpc's {"process", "port"} member
    const portsLine = (rec, key, label, tail) => {
      const entries = Object.entries(rec[key] ?? {});
      if (entries.length === 0) return false;
      lines.push(`  "${label}": {${entries.map(([alias, p]) => `"${esc(alias)}": { "process": "${esc(p.process)}", "port": "${esc(p.port)}" }`).join(', ')} }${tail ? ',' : ''}`);
      return true;
    };
    const hasInp = Object.keys(g.inports ?? {}).length > 0;
    const hasOut = Object.keys(g.outports ?? {}).length > 0;
    if (hasInp || hasOut) lines.push(',');
    portsLine(g, 'inports', 'inports', hasOut);
    portsLine(g, 'outports', 'outports', false);
    lines.push('}');
    return lines.join('\n') + '\n';
  };
  fs.mkdirSync(goldenDir, { recursive: true });
  for (const n of names) {
    fs.writeFileSync(path.join(goldenDir, `${n}.json`), expected(n));
    console.log(`golden ${n}: regenerated`);
  }
}

// run one flow per fixture — a parser gap in one fixture reports as
// that fixture's failure instead of killing the whole batch
let fail = 0;
for (const n of names) {
  const r = await runVariant(variant(`apps/fbpc/fx/${n}.fbp`, `build/fbpc/${n}.json`));
  if (!r.ok) {
    console.log(`${n}: FLOW FAIL ${r.failure ?? ''}${r.stderr ? ' stderr=' + r.stderr.toString('latin1').slice(0, 120) : ''}`);
    fail = 1;
    continue;
  }
  const got = path.join(outDir, `${n}.json`);
  const want = path.join(goldenDir, `${n}.json`);
  if (!fs.existsSync(got)) { console.log(`${n}: NO OUTPUT`); fail = 1; continue; }
  if (!fs.existsSync(want)) { console.log(`${n}: NO GOLDEN (run --regen with the sibling noflo checkout)`); fail = 1; continue; }
  const a = fs.readFileSync(got);
  const b = fs.readFileSync(want);
  if (a.equals(b)) console.log(`${n}: OK (${a.length} bytes)`);
  else {
    fail = 1;
    console.log(`${n}: DIFF`);
    // first differing byte
    const lim = Math.min(a.length, b.length);
    for (let i = 0; i < lim; i++) {
      if (a[i] !== b[i]) {
        console.log(`  first diff @${i}: got ${JSON.stringify(a.slice(Math.max(0, i - 20), i + 20).toString('latin1'))}`);
        console.log(`                want ${JSON.stringify(b.slice(Math.max(0, i - 20), i + 20).toString('latin1'))}`);
        break;
      }
    }
    if (a.length !== b.length) console.log(`  length: got ${a.length} want ${b.length}`);
  }
}
process.exitCode = fail;
