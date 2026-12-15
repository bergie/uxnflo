// SPDX-License-Identifier: EUPL-1.2
// The screen boundary E2E (wd6 step 3): assembles test/screen-svc-test.tal
// with the vendored harness, boots the graph (the IIP draw commands land
// on the uisvc boundary), ticks the Screen vector once, and asserts the
// kernel's k-on-screen executed the batch: the clear, the sprite, the
// pixel and the rect appear in the harness's background layer, a TICK IP
// reached the tick collector, and the ROM's TAP suite passed.
//
// Run: node scripts/screen-svc-test.mjs
import { runProgram } from "../vendor/pi-uxn/src/runner.js";
import { createMachine } from "../vendor/pi-uxn/src/devices.js";
import { assemble } from "../vendor/pi-uxn/src/assembler.js";
import { readFileSync } from "node:fs";

const asm = await assemble("test/screen-svc-test.tal");
if (!asm.ok) {
  console.error("screen-svc: assembly failed:", asm.errors);
  process.exit(1);
}
const m = createMachine({ workDir: ".", strict: true, agent: false });
m.uxn.setSymbols(asm.symbols);
m.loadRom(new Uint8Array(readFileSync(asm.romPath)));
const boot = m.uxn.evalVector(0x0100, 20_000_000);
if (!boot.ok) {
  console.error("screen-svc: boot trap", boot.fault, boot.symbol);
  process.exit(1);
}
// one frame tick: the vector handler executes the ready batch.
// The harness keeps devices in the separate dev[] array, not RAM 0x00-0xff.
const vec = (m.uxn.dev[0x20] << 8) | m.uxn.dev[0x21];
const tick = m.uxn.evalVector(vec, 2_000_000);
if (!tick.ok) {
  console.error("screen-svc: tick trap", tick.fault, tick.symbol, tick.wst, tick.rst);
  process.exit(1);
}
const { stdout } = m.console.drainOutput();
const plan = stdout.match(/^1\.\.(\d+)/m);
const passed = (stdout.match(/^ok \d+ -/gm) ?? []).length;
const failed = (stdout.match(/^not ok \d+ -/gm) ?? []).length;
const total = plan ? Number(plan[1]) : 0;

// the pixel asserts: the clear painted the bg color 1 everywhere; the
// sprite's set pixels = 2 at (0x10,0x10); the PX = 3 at (0x20,0x20);
// the rect = 2 at (0x40..0x47, 0x40..0x47)
const W = m.screen.width;
const px = (x, y) => m.screen.bg[y * W + x];
const checks = [
  ["clear@4,4", px(4, 4) === 1],
  ["spr@10,10", px(0x10, 0x10) === 2],
  ["px@20,20", px(0x20, 0x20) === 3],
  ["rect@44,44", px(0x44, 0x44) === 2],
  ["ops", m.screen.drawOpsCount > 0],
];
let bad = 0;
for (const [name, ok] of checks) {
  if (!ok) {
    console.error(`screen-svc: pixel check FAIL ${name}`);
    bad++;
  }
}
if (bad || total === 0 || passed !== total || failed !== 0) {
  console.error("screen-svc: FAIL");
  console.error("  stdout:", JSON.stringify(stdout));
  if (m.console.drainOutput().stderr) console.error("  stderr:", m.console.drainOutput().stderr);
  console.error(`  tap: total=${total} passed=${passed} failed=${failed}`);
  process.exit(1);
}
console.log(`screen-svc: PASS (${total}/${total} ROM asserts + ${checks.length} pixel checks, ${m.screen.drawOpsCount} draw ops)`);
