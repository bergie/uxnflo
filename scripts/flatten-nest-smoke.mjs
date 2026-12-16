// Nested flatten smoke: expand a subgraph whose own node is another
// subgraph instance (two-level splice, the parent edge and the init
// retargeting through both levels' export alias maps), byte-compare
// the emitted graph, then run the same parent through a manifest whose
// add2 exports point at a port the inner subgraph never declares —
// the emit-time closure check must reject the dangling connection
// loudly (exit 1) instead of emitting it. Uses the vendored pi-uxn
// harness (SPEC-conformant device semantics).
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
const good = runCliRom(
	createMachine({ workDir: root, strict: true }),
	new Uint8Array(fs.readFileSync(root + "/build/flatten.rom")),
	["test/fx/flatten-nest/parent.json", "test/fx/flatten-nest/nest-manifest.json", "build/flatten-nest-smoke-out.json"],
);
let out;
try {
	out = fs.readFileSync(root + "/build/flatten-nest-smoke-out.json", "utf8");
} catch (e) {
	console.error("flatten nest smoke: FAIL: the ROM wrote no output (" + e.code + ")");
	if (good.stderr) console.error("  stderr:", good.stderr);
	process.exit(1);
}
const exp = fs.readFileSync(root + "/test/fx/flatten-nest/out.json", "utf8");
if (!(good.ok && good.exitCode === 0 && out === exp)) {
	console.log(`flatten nest smoke: FAIL: exit=${good.exitCode} match=${out === exp}`);
	process.exit(1);
}
const bad = runCliRom(
	createMachine({ workDir: root, strict: true }),
	new Uint8Array(fs.readFileSync(root + "/build/flatten.rom")),
	["test/fx/flatten-nest/parent.json", "test/fx/flatten-nest/nest-manifest-bad.json", "build/flatten-nest-smoke-bad.json"],
);
if (bad.exitCode !== 1 || !(bad.stderr ?? "").toString().includes("dangling-connection")) {
	console.log(`flatten nest smoke: FAIL: the dangling chain was not rejected: exit=${bad.exitCode} stderr=${JSON.stringify((bad.stderr ?? "").toString().slice(0, 80))}`);
	process.exit(1);
}
console.log("flatten nest smoke: OK");
