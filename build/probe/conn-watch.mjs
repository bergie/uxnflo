#!/usr/bin/env node
// SPDX-License-Identifier: EUPL-1.2
// conn-watch: field-wise write log + corruption watch on the kernel
// conn array. Logs every change to conn0's head/count/ring0 with the
// writer pc; exits on any post-build change to a cap byte.
import fs from 'node:fs';
import { createMachine } from '../../vendor/pi-uxn/src/devices.js';

const romPath = process.argv[2] ?? 'build/k1-test.rom';
const workDir = process.argv[3] ?? 'tmp/conn-watch';
const maxCycles = Number(process.argv[4] ?? 3000000);

const m = createMachine({ workDir });
m.loadRom(new Uint8Array(fs.readFileSync(romPath)));

let armed = false;
const caps = new Uint8Array(8);
let prev = { pc: -1 };
let prevSnap = null;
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
const log = (what) => console.log(`${what} pc=0x${prev.pc.toString(16)} ${sym(prev.pc)} op=0x${m.uxn.ram[prev.pc]?.toString(16)} cur=${m.uxn.ram[0x4b]} cpcb=0x${((m.uxn.ram[0x4c] << 8) | m.uxn.ram[0x4d]).toString(16)} cyc=${m.uxn.cycleCount} wst=${stack(m.uxn.wst, m.uxn.wst.length)}`);

m.uxn.trace = (pc, op, wp, rp) => {
	const snap = {
		h: m.uxn.ram[0xc100], c: m.uxn.ram[0xc101], r0: m.uxn.ram[0xc106]
	};
	if (!armed) {
		let full = true;
		for (let i = 0; i < 8; i++) {
			const c = m.uxn.ram[0xc102 + i * 0x10];
			if (!c) full = false;
		}
		if (!full) { prev = { pc }; return; }
		armed = true;
		for (let i = 0; i < 8; i++) caps[i] = m.uxn.ram[0xc102 + i * 0x10];
		console.log('armed at cycle', m.uxn.cycleCount, 'caps:', Array.from(caps, b => b.toString(16)).join(' '));
	}
	for (let i = 0; i < 8; i++) {
		const a = 0xc102 + i * 0x10;
		if (m.uxn.ram[a] !== caps[i]) {
			console.log(`CAP CORRUPT conn${i} at 0x${a.toString(16)}: want ${caps[i].toString(16)} got ${m.uxn.ram[a].toString(16)}`);
			log('CAP-WRITE');
			console.log(`  wst=${stack(m.uxn.wst, wp)} rst=${stack(m.uxn.rst, rp)}`);
			process.exit(4);
		}
	}
	if (prevSnap) {
		if (m.uxn.ram[0xc100] !== prevSnap.h) log(`head ${prevSnap.h}->${m.uxn.ram[0xc100]}`);
		if (m.uxn.ram[0xc101] !== prevSnap.c) log(`count ${prevSnap.c}->${m.uxn.ram[0xc101]}`);
		if (m.uxn.ram[0xc106] !== prevSnap.r0) log(`ring0 ${prevSnap.r0}->${m.uxn.ram[0xc106]}`);
	}
	prevSnap = snap;
	prev = { pc };
};

await m.uxn.evalVector(0x0100, maxCycles);
console.log(`END no violation; cycles=${m.uxn.cycleCount}`);
