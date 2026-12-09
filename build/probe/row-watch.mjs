#!/usr/bin/env node
// SPDX-License-Identifier: EUPL-1.2
// row-watch: catches writes of 0x01/0x02 into the sort row buffer
// region, reporting the writer pc, symbol, src/dst scratch (k-s1/s2)
// and the source context.
import fs from 'node:fs';
import { createMachine } from '../../vendor/pi-uxn/src/devices.js';

const romPath = process.argv[2] ?? 'build/k1-test.rom';
const workDir = process.argv[3] ?? 'tmp/row-watch';
const maxCycles = Number(process.argv[4] ?? 3000000);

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
const LO = 0x784a, HI = 0x78d0;
let prev = { pc: -1 }, prevSnap = null;
let armed = false;

m.uxn.trace = (pc, op, wp, rp) => {
	const snap = m.uxn.ram.slice(LO, HI);
	if (!armed) {
		// arm when the sort is running: any nonzero byte in region
		for (let i = 0; i < HI - LO; i++) if (m.uxn.ram[LO + i]) { armed = true; break; }
		if (!armed) { prev = { pc }; prevSnap = null; return; }
		console.log('armed at cycle', m.uxn.cycleCount);
	}
	if (prevSnap) {
		for (let i = 0; i < HI - LO; i++) {
			const now = m.uxn.ram[LO + i];
			if (now !== prevSnap[i] && (now === 0x01 || now === 0x02)) {
				const s1 = (m.uxn.ram[0x55] << 8) | m.uxn.ram[0x56];
				const s2 = (m.uxn.ram[0x57] << 8) | m.uxn.ram[0x58];
				console.log(`WROTE ${now.toString(16)} at 0x${(LO+i).toString(16)} pc=0x${prev.pc.toString(16)} ${sym(prev.pc)} op=0x${m.uxn.ram[prev.pc]?.toString(16)} cur=${m.uxn.ram[0x4b]} cyc=${m.uxn.cycleCount} k-s1=0x${s1.toString(16)} k-s2=0x${s2.toString(16)}`);
				console.log('  ram around dst:', Array.from(m.uxn.ram.slice(LO+i-8, LO+i+8), b => b.toString(16).padStart(2, '0')).join(' '));
				process.exit(4);
			}
		}
	}
	prevSnap = snap;
	prev = { pc };
};

await m.uxn.evalVector(0x0100, maxCycles);
console.log(`END no 01/02 write caught; cycles=${m.uxn.cycleCount}`);
