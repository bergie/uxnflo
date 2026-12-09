#!/usr/bin/env node
// SPDX-License-Identifier: EUPL-1.2
// got-watch: logs every change to the file1 got cell (sb+0x80/0x81)
// with writer pc, symbol, cur, cycle, and stacks.
import fs from 'node:fs';
import { createMachine } from '../../vendor/pi-uxn/src/devices.js';

const romPath = process.argv[2] ?? 'build/k1-test.rom';
const workDir = process.argv[3] ?? 'tmp/got-watch';
const maxCycles = Number(process.argv[4] ?? 100000);

const m = createMachine({ workDir });
m.loadRom(new Uint8Array(fs.readFileSync(romPath)));
const symCache = new Map();
const sym = (pc) => {
	let s = symCache.get(pc);
	if (s === undefined) {
		s = m.uxn.symbolicate(pc) ?? `?0x${pc.toString(16)}`;
		symCache.set(pc, s);
	}
	return s;
};
const stack = (s, n) => `[${Array.from({ length: Math.min(n, 24) }, (_, k) => s[k]?.toString(16).padStart(2, '0') ?? '--').join(' ')}]`;
let prev = { pc: -1 }, prevSnap = null;

m.uxn.trace = (pc, op, wp, rp) => {
	const snap = {
		a: m.uxn.ram[0x6699], b: m.uxn.ram[0x669a]
	};
	if (prevSnap) {
		if (m.uxn.ram[0x6699] !== prevSnap.a || m.uxn.ram[0x669a] !== prevSnap.b)
			console.log(`got ${prevSnap.a.toString(16)}${prevSnap.b.toString(16)}->${m.uxn.ram[0x6699].toString(16)}${m.uxn.ram[0x669a].toString(16)} pc=0x${prev.pc.toString(16)} ${sym(prev.pc)} op=0x${m.uxn.ram[prev.pc]?.toString(16)} cur=${m.uxn.ram[0x4b]} cyc=${m.uxn.cycleCount} wst=${stack(m.uxn.wst, m.uxn.wst.length)}`);
	}
	prevSnap = snap;
	prev = { pc };
};

await m.uxn.evalVector(0x0100, maxCycles);
console.log(`END cycles=${m.uxn.cycleCount}`);
