// Flatten smoke: expand a subgraph instance through the manifest and
// compare the emitted graph byte-for-byte against the reference fixture.
// Uses the vendored pi-uxn harness (SPEC-conformant device semantics).
import { runCliRom } from "../vendor/pi-uxn/src/clitool.js";
import { createMachine } from "../vendor/pi-uxn/src/devices.js";
import fs from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";

const root = path.join(path.dirname(import.meta.url).replace(/^file:\/\//, ""), "..");
// locate a stock uxncli: UXNCLI, then PATH, then the conventional
// local install. make check assembles build/flatten.rom, so this
// fallback usually does not run
let uxncli = process.env.UXNCLI;
if (!uxncli) {
	try {
		uxncli = execSync("command -v uxncli", { cwd: root, shell: "/bin/sh", stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
	} catch {
		uxncli = process.env.HOME + "/.local/bin/uxncli";
	}
}
fs.mkdirSync(path.join(root, "build"), { recursive: true });
try {
	execSync(`test -f build/flatten.rom`, { cwd: root, shell: "/bin/sh" });
} catch {
	execSync(`${uxncli} toolchain/drifblim.rom apps/flatten.tal build/flatten.rom >/dev/null`, { cwd: root, shell: "/bin/sh" });
}
const m = createMachine({ workDir: root, strict: true });
const r = runCliRom(m, new Uint8Array(fs.readFileSync(root + "/build/flatten.rom")), [
	"test/fx/flatten/parent.json", "test/fx/flatten/sub-manifest.json", "build/flatten-smoke-out.json",
]);
let out;
try {
	out = fs.readFileSync(root + "/build/flatten-smoke-out.json", "utf8");
} catch (e) {
	console.error("flatten smoke: FAIL: the ROM wrote no output (" + e.code + ")");
	console.error("  file ops:", JSON.stringify(m.file?.operations ?? null));
	if (r.stderr) console.error("  stderr:", r.stderr);
	if (r.stdout) console.error("  stdout:", r.stdout);
	if (r.failure) console.error("  failure:", r.failure);
	process.exit(1);
}
const exp = fs.readFileSync(root + "/test/fx/flatten/out.json", "utf8");
if (r.ok && r.exitCode === 0 && out === exp) {
	console.log("flatten smoke: OK");
} else {
	console.log(`flatten smoke: FAIL: exit=${r.exitCode} match=${out === exp}`);
	process.exit(1);
}
