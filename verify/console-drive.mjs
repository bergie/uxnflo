// SPDX-License-Identifier: EUPL-1.2
// Driver for the Console probe ROM (verify/console-probe-rom.tal).
// Verifies SPEC §7.1 checklist items 3/4: binary-clean Console (including
// 0x00 and high bytes, both directions) and the Console type/marker behavior.
//
// Drive order: binary stdin bytes (type 1) first, then the CLI argument
// sequence (types 2/3/4). The ROM records every (type, byte) pair, echoes
// every byte, and halts itself through System/state on the type-4 marker.
//
// Run: node verify/console-drive.mjs
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

// resolve pi-uxn from the pi agent's package dir when it is not a local
// dependency of this repository
const require_ = createRequire(import.meta.url);
const pkgRoot = require_.resolve
  ? (() => {
      const candidates = [
        "@meri-imperiumi/pi-uxn/package.json",
        "/Users/bergie/.pi/agent/npm/node_modules/@meri-imperiumi/pi-uxn/package.json",
      ];
      for (const c of candidates) {
        try {
          return require_.resolve(c).replace(/package\.json$/, "");
        } catch {
          /* try next */
        }
      }
      throw new Error("pi-uxn not found");
    })()
  : "";
const { createMachine } = await import(pkgRoot + "src/devices.js");
const { assemble } = await import(pkgRoot + "src/assembler.js");

const here = new URL(".", import.meta.url).pathname;
const asm = await assemble(here + "console-probe-rom.tal");
if (!asm.ok) {
  console.error("assembly failed:", asm.errors);
  process.exit(1);
}
const machine = createMachine({ workDir: here, strict: true });
machine.uxn.setSymbols(asm.symbols);
machine.loadRom(new Uint8Array(readFileSync(asm.romPath)));

// The uxn2 CLI convention (as runCliRom implements it): Console/type is set
// to 1 before the first evaluation when arguments will follow; argument
// characters arrive with type 2, separators with type 3, and the end marker
// with type 4. Note: this harness delivers arguments AFTER the reset vector;
// stock Varvara delivers them before it. The ROM records what it sees either
// way, and the boot-time marker is checked separately below.
machine.uxn.dev[0x17] = 1;
const boot = machine.uxn.evalVector(0x0100, 1_000_000);
if (!boot.ok) {
  console.error("boot fault:", boot.fault);
  process.exit(1);
}

const stdinBytes = [0x00, 0x0a, 0x7f, 0x80, 0xff, 0xc3, 0xa9];
const plan = [
  { bytes: stdinBytes, type: 0x01 },
  { bytes: "ab", type: 0x02 },
  { bytes: "\n", type: 0x03 },
  { bytes: "\n", type: 0x04 },
];

let failures = 0;
const check = (ok, msg) => {
  console.log((ok ? "ok  - " : "FAIL- ") + msg);
  if (!ok) failures++;
};

const expected = [];
const sent = [];
for (const step of plan) {
  const list =
    typeof step.bytes === "string"
      ? [...step.bytes].map((c) => c.charCodeAt(0))
      : step.bytes;
  for (const b of list) {
    expected.push(step.type, b);
    sent.push(b);
  }
  machine.console.sendInput(step.bytes, step.type);
}

// the record buffer: (type, byte) pairs
const ram = machine.uxn.ram;
const recLen = expected.length;
const got = [...ram.slice(0x700, 0x700 + recLen)];
let recordOk = true;
for (let i = 0; i < expected.length; i++) {
  if (got[i] !== expected[i]) {
    recordOk = false;
    console.log(
      `  record mismatch at ${i}: got 0x${got[i]
        .toString(16)
        .padStart(2, "0")} expected 0x${expected[i].toString(16).padStart(2, "0")}`,
    );
    break;
  }
}
check(recordOk, "record matches the driven (type, byte) sequence");

// boot-time marker (recorded by the ROM at reset): the CLI driver set it to 1
check(ram[0x12] === 1, "boot-time Console/type marker is 1 (args follow)");

// echo: byte-identical to the driven input (binary-clean outbound)
const echo = machine.console.stdout;
check(
  echo.length === sent.length && sent.every((b, i) => echo[i] === b),
  "echo is byte-identical to input (binary-clean outbound)",
);

// halt on the arg-end marker
check(machine.uxn.exitRequest >= 0, "ROM halted on the type-4 marker");

console.log(failures === 0 ? "ALL PASS" : failures + " FAILURES");
process.exit(failures === 0 ? 0 : 1);
