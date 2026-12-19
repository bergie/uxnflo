// SPDX-License-Identifier: EUPL-1.2
// Regression runner: assembles and headlessly runs every TAP suite with
// per-suite fixture resets, using the vendored pi-uxn harness (uxn2 CLI
// protocol, Varvara 79K BRK-rewind semantics; see docs/FINDINGS.md and
// SPEC.md §3.9 for the one remaining harness-vs-stock divergence on
// System/wst|rst DEI).
// Run: node scripts/run-tests.mjs [suite ...]
import { runTests } from '../vendor/pi-uxn/src/runner.js';
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { checkParkProtocol } from '../build/park-check.mjs';
import { execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import url from 'url';

const root = path.dirname(path.dirname(url.fileURLToPath(import.meta.url)));
const fixturesReset = (script, dir) => {
  execFileSync(script, [dir], { cwd: root });
};
fs.rmSync(path.join(root, 'tmp/ci'), { recursive: true, force: true });
fs.mkdirSync(path.join(root, 'tmp/ci'), { recursive: true });

const suites = [
  ['test/k0-test.tal', null],
  // probes the retired live-depth System/wst|rst semantics — fails on
  // stock VMs by design (AGENTS.md; SPEC.md §3.9)
  ['test/k0-block-test.tal', null, 'xfail'],
  ['test/lib-test.tal', ['test/fixtures-reset-lib.sh', 'tmp/ci/lib-test']],
  ['test/kpoll-probe.tal', null],
  ['test/sort-probe.tal', null],
  ['test/k1-test.tal', ['test/fixtures-reset.sh', 'tmp/ci/k1-test']],
  ['test/math-add-test.tal', null],
  ['test/math-sub-test.tal', null],
  ['test/math-mul-test.tal', null],
  ['test/math-div-test.tal', null],
  ['test/math-compare-test.tal', null],
  ['test/math-inrange-test.tal', null],
  ['test/math-streq-test.tal', null],
  ['test/math-clamp-test.tal', null],
  ['test/math-count-test.tal', null],
  ['test/math-shift-test.tal', null],
  ['test/flow-gate-test.tal', null],
  ['test/flow-latch-test.tal', null],
  ['test/flow-const-test.tal', null],
  ['test/flow-switch-test.tal', null],
  ['test/flow-demux-test.tal', null],
  ['test/flow-merge-test.tal', null],
  ['test/flow-split-test.tal', null],
  ['test/flow-once-test.tal', null],
  ['test/flow-droprepeat-test.tal', null],
  ['test/msg-record-test.tal', null],
  ['test/msg-getint-test.tal', null],
  ['test/msg-getbytes-test.tal', null],
  ['test/msg-getbool-test.tal', null],
  ['test/msg-getstr-test.tal', null],
  ['test/text-concat-test.tal', null],
  ['test/data-tee-test.tal', null],
  ['test/data-lines-test.tal', null],
  ['test/data-keyval-test.tal', null],
  ['test/data-textsort-test.tal', null],
  ['test/data-lower-test.tal', null],
  ['test/data-mapfield-test.tal', null],
  ['test/data-filewrite-test.tal', ['test/fixtures-reset-fw.sh', 'tmp/ci']],
  ['test/data-delay-test.tal', null],
  ['test/logic-toggle-test.tal', null],
  ['test/logic-sticky-test.tal', null],
  ['test/not-test.tal', null],
  ['test/and-test.tal', null],
  ['test/or-test.tal', null],
  ['test/xor-test.tal', null],
  ['test/k2-test.tal', ['test/fixtures-reset.sh', 'tmp/ci/k2-test']],
  ['test/k3-test.tal', ['test/fixtures-reset.sh', 'tmp/ci/k3-test']],
  ['apps/slice1/slice1-test.tal', ['apps/slice1/fixtures-reset.sh', 'tmp/ci/slice1-test']],
];
let fail = 0;
const only = process.argv.slice(2);
for (const [tal, reset, xfail] of suites) {
  if (only.length && !only.some((o) => tal.includes(o))) continue;
  try {
    if (reset) fixturesReset(path.join(root, reset[0]), path.join(root, reset[1]));
    const r = await runTests(tal, {
      workDir: reset ? path.join(root, reset[1]) : root,
      maxCycles: 20000000,
    });
    console.log(
      `${tal}: ${r.ok ? 'PASS' : 'FAIL'} assertions=${r.assertions} leaks=${r.stackLeaks} cycles=${r.cycles}${r.ok ? '' : ' ' + (r.failure ?? '')}`,
    );
    if (!r.ok && !xfail) fail = 1;
    // park-protocol audit (SPEC 3.9): a second headless run on freshly
    // reset fixtures checks every park helper entry for the RST-depth
    // and conn-discipline invariants. Runs even for failing suites —
    // the audit often pinpoints why the suite failed.
    const asm = await assemble(tal);
    if (asm.ok && asm.romPath) {
      if (reset) fixturesReset(path.join(root, reset[0]), path.join(root, reset[1]));
      const romBytes = fs.readFileSync(asm.romPath);
      const pk = checkParkProtocol({
        rom: new Uint8Array(romBytes),
        symbols: asm.symbols,
        workDir: reset ? path.join(root, reset[1]) : root,
        maxCycles: 20000000,
        report: (s) => console.log(`  park-check ${tal}: ${s}`),
      });
      console.log(`${tal}: park-check entries=${pk.checked} violations=${pk.violations}${xfail && !r.ok ? ' (xfail)' : ''}`);
      if (pk.violations) fail = 1;
    }
  } catch (e) {
    console.log(`${tal}: ERROR ${e.message?.slice(0, 200)}`);
    fail = 1;
  }
}
process.exitCode = fail;
