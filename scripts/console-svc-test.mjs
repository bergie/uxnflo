// SPDX-License-Identifier: EUPL-1.2
// The console boundary E2E: assembles test/console-svc-test.tal with the
// vendored harness, boots the kernel graph (readconsole -> collector),
// streams "abc" as type-1 stdin through the Console vector, and requires
// the TAP suite to pass — the kernel's k-on-console delivers each byte as
// an IP on the boundary conn (slot 1f), the readconsole process forwards
// it, and the collector holds exactly the pumped bytes in order.
//
// The ROM's main runs after every quiescence and arms the vector on the
// boot call; the runner's stdin streaming happens after the boot eval, so
// the first byte wakes the parked reader through the boundary conn.
//
// Run: node scripts/console-svc-test.mjs
import { runProgram } from "../vendor/pi-uxn/src/runner.js";

const r = await runProgram("test/console-svc-test.tal", {
  stdin: "abc",
  maxCycles: 20_000_000,
});
const out = r.stdout ?? "";
const plan = out.match(/^1\.\.(\d+)/m);
const passed = (out.match(/^ok \d+ -/gm) ?? []).length;
const failed = (out.match(/^not ok \d+ -/gm) ?? []).length;
const total = plan ? Number(plan[1]) : 0;
const ok = r.ok && total > 0 && passed === total && failed === 0;
if (!ok) {
  console.error("console-svc: FAIL");
  console.error("  stdout:", JSON.stringify(out));
  if (r.stderr) console.error("  stderr:", JSON.stringify(r.stderr));
  if (r.failure) console.error("  failure:", r.failure);
  console.error(`  tap: total=${total} passed=${passed} failed=${failed} ok=${r.ok}`);
  process.exit(1);
}
console.log(`console-svc: PASS (${total}/${total} asserts, ${r.cycles} cycles)`);
