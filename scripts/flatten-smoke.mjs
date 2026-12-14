// Flatten smoke: expand a subgraph instance through the manifest and
// compare the emitted graph byte-for-byte against the reference fixture.
// Uses the vendored pi-uxn harness (SPEC-conformant device semantics).
import { runCliRom } from "../vendor/pi-uxn/src/clitool.js";
import { createMachine } from "../vendor/pi-uxn/src/devices.js";
import fs from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";

const root = path.join(path.dirname(import.meta.url).replace(/^file:\/\//, ""), "..");
try {
	execSync("test -f build/flatten.rom", { cwd: root });
} catch {
	execSync("$(HOME)/.local/bin/uxncli toolchain/drifblim.rom apps/flatten.tal build/flatten.rom >/dev/null", { cwd: root, shell: "/bin/sh" });
}
const m = createMachine({ workDir: root, strict: true });
const r = runCliRom(m, new Uint8Array(fs.readFileSync(root + "/build/flatten.rom")), [
	"test/fx/flatten/parent.json", "test/fx/flatten/sub-manifest.json", "build/flatten-smoke-out.json",
]);
const out = fs.readFileSync(root + "/build/flatten-smoke-out.json", "utf8");
const exp = fs.readFileSync(root + "/test/fx/flatten/out.json", "utf8");
if (r.ok && r.exitCode === 0 && out === exp) {
	console.log("flatten smoke: OK");
} else {
	console.log(`flatten smoke: FAIL: exit=${r.exitCode} match=${out === exp}`);
	process.exit(1);
}
