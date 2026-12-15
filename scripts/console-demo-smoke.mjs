// SPDX-License-Identifier: EUPL-1.2
// The console boundary toolchain smoke: builds apps/hello/console-demo.fbp
// with the full pipeline (build-graph.sh) and asserts the harness-driven
// echo — each pumped stdin byte arrives at the readconsole boundary and
// comes back out through print (byte + newline).
//
// Run: node scripts/console-demo-smoke.mjs
import { execFileSync } from "node:child_process";
import { runProgram } from "../vendor/pi-uxn/src/runner.js";

const root = new URL("..", import.meta.url).pathname;
execFileSync("sh", ["scripts/build-graph.sh", "apps/hello/console-demo.fbp"], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });

const r = await runProgram("build/console-demo.rom", { stdin: "hi" });
const echo = r.stdout === "h\ni\n";
if (!r.ok || r.exitCode !== 0 || !echo) {
  console.error("console-demo: FAIL");
  console.error("  ok:", r.ok, "exitCode:", r.exitCode, "stdout:", JSON.stringify(r.stdout ?? ""));
  if (r.failure) console.error("  failure:", r.failure);
  process.exit(1);
}
console.log("console-demo: PASS (echo h,i)");
