#!/usr/bin/env node
// SPDX-License-Identifier: CC0-1.0
// benchmark/collect-test.mjs — smoketest for benchmark/collect.mjs.
// Run: node benchmark/collect-test.mjs  (exit 0 = pass)
import { countLines, sourceMetrics, runRom } from './collect.mjs';
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

const benchDir = path.dirname(new URL(import.meta.url).pathname);
const root = path.dirname(benchDir); // repo root
let failed = 0;
const check = (name, cond) => {
  console.log(`${cond ? 'ok' : 'not ok'} - ${name}`);
  if (!cond) failed++;
};

// --- countLines: comments (multi-line, unbalanced inline) are excluded ---
const src = `( header comment
  spanning lines ) @label ( inline ) #01 ( trailing
comment ) STA
@second
`;
check('countLines skips comments', countLines(src) === 3);
check('countLines blank-only file', countLines('\n\n  \n') === 0);

// --- sourceMetrics: include tree is walked, files deduped ---
const m = sourceMetrics('lib/fbp/str.tal', root);
check('str.tal counted', m.lines > 0);
check('str.tal has no includes', m.files.length === 1 && m.files[0] === 'lib/fbp/str.tal');

const k3 = sourceMetrics('test/k3-test.tal', root);
check('k3 include tree walked', k3.files.length > 10);
check('k3 include tree deduped', new Set(k3.files).size === k3.files.length);
check('kernel included in k3 tree', k3.files.some((f) => f.endsWith('kernel.tal')));

// --- runRom: fast kernel suite entry ---
execFileSync('test/fixtures-reset-lib.sh', [path.join(root, 'tmp', 'collect-smoke')], { cwd: root });
const run = await runRom('test/k0-test.tal', { workDir: 'tmp', root });
check('k0 run ok', run.ok === true);
check('k0 assertions = 8', run.assertions === 8);
check('k0 zero leaks', run.leaks === 0);
check('k0 cycles recorded', typeof run.cycles === 'number' && run.cycles > 0);
check('k0 deviceOps counted', typeof run.deviceOps.system?.deo === 'number' && run.deviceOps.system.deo > 0);

// --- runRom: file ops counted (lib-test through the File device) ---
const lib = await runRom('test/lib-test.tal', { workDir: 'tmp/collect-smoke', root });
check('lib-test run ok', lib.ok === true);
check('lib-test file ops counted', lib.deviceOps.file1.deo > 0);

// --- runRom failure path: missing workDir fixture must not read as pass ---
const bad = await runRom('test/lib-test.tal', { workDir: 'tmp/does-not-exist', root });
check('missing fixture detected as failure', bad.ok === false);

process.exit(failed === 0 ? 0 : 1);
