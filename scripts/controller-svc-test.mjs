// SPDX-License-Identifier: EUPL-1.2
// The controller boundary E2E (SPEC 6): assembles test/controller-svc-test.tal
// with the vendored harness, boots the kernel graph (readcontroller ->
// collector), fires two keypresses through the Controller device, and
// requires the TAP suite to pass — the kernel's k-on-controller delivers
// each event's [button, key] bytes as one IP on the boundary conn
// (slot 0x20), the readcontroller process forwards it, and the collector
// holds exactly the driven payloads in order.
//
// Run: node scripts/controller-svc-test.mjs
import { runProgram } from "../vendor/pi-uxn/src/runner.js";
import { createMachine } from "../vendor/pi-uxn/src/devices.js";
import { assemble } from "../vendor/pi-uxn/src/assembler.js";
import { readFileSync } from "node:fs";

const asm = await assemble("test/controller-svc-test.tal");
if (!asm.ok) {
  console.error("controller-svc: assembly failed:", asm.errors);
  process.exit(1);
}
const m = createMachine({ workDir: ".", strict: true, agent: false });
m.uxn.setSymbols(asm.symbols);
m.loadRom(new Uint8Array(readFileSync(asm.romPath)));
const boot = m.uxn.evalVector(0x0100, 20_000_000);
if (!boot.ok) {
  console.error("controller-svc: boot trap", boot.fault, boot.symbol);
  process.exit(1);
}
// two keypresses: the harness sets the key byte and fires the vector
// per event; a key without a button = the button byte 0
m.controller.pressKey("a");
m.controller.pressKey("b");
const { stdout } = m.console.drainOutput();
const plan = stdout.match(/^1\.\.(\d+)/m);
const passed = (stdout.match(/^ok \d+ -/gm) ?? []).length;
const failed = (stdout.match(/^not ok \d+ -/gm) ?? []).length;
const total = plan ? Number(plan[1]) : 0;
if (total > 0 && passed === total && failed === 0) {
  console.log(`controller-svc: PASS (${total}/${total} asserts, ${boot.cycleCount} boot cycles)`);
} else {
  console.error("controller-svc: FAIL");
  console.error("  stdout:", JSON.stringify(stdout));
  console.error(`  tap: total=${total} passed=${passed} failed=${failed}`);
  process.exit(1);
}
