#!/usr/bin/env node
// SPDX-License-Identifier: EUPL-1.2
// arena-watch: prints every write instruction whose target lands in a
// watched RAM range, with the pc, the value and the current pid.
// Usage: node build/probe/arena-watch.mjs <rom> [maxCycles]
import fs from 'node:fs';
import { createMachine } from '../../vendor/pi-uxn/src/devices.js';

const romPath = process.argv[2] ?? 'build/math-add-test.rom';
const workDir = process.argv[3] ?? 'tmp/madd2';
const maxCycles = Number(process.argv[4] ?? 200000);
// ranges as start:end hex, comma separated; special names: tvals, arena
const argRanges = process.argv[5] ?? '';

const m = createMachine({ workDir });
m.loadRom(new Uint8Array(fs.readFileSync(romPath)));
const u = m.uxn;

// resolve t-vals and arena base from the symbol table
const symTab = new Map();
try {
	const buf = fs.readFileSync(romPath.replace(/\.rom$/, '.rom.sym'));
	for (let i = 0; i < buf.length; ) {
		const addr = (buf[i] << 8) | buf[i + 1];
		const end = buf.indexOf(0, i + 2);
		symTab.set(buf.slice(i + 2, end).toString(), addr);
		i = end + 1;
	}
} catch { /* no sym */ }

// ranges: either literal start:end hex pairs, or sym names whose ZP
// cell (or direct ROM label) is dereferenced at write time
const ranges = [];
if (argRanges) {
	for (const r of argRanges.split(',')) {
		const [s, e] = r.split(':');
		ranges.push([parseInt(s, 16), parseInt(e, 16)]);
	}
} else {
	const arenaCell = symTab.get('k-p-arena');
	if (arenaCell !== undefined) ranges.push(['cell', arenaCell, 0x1040]);
	const tvals = symTab.get('t-vals');
	if (tvals !== undefined) ranges.push(['lit', tvals, 8]);
}

const pidOf = () => {
	const cpcb = symTab.get('k-cpcb');
	return cpcb === undefined ? -1 : (u.ram[cpcb] << 8 | u.ram[cpcb + 1]);
};
const sym = (pc) => u.symbolicate(pc) ?? `?0x${pc.toString(16)}`;

const storeOps = new Set([0x11, 0x15, 0x31, 0x35, 0x91, 0x95, 0xb1, 0xb5]);

let shown = 0;
u.trace = (pc, op, wp, rp) => {
	if (!storeOps.has(op) || shown > 120) return;
	const w = u.wst;
	let addr, val;
	if (op === 0x15 || op === 0x95) {
		addr = (w[wp - 2] << 8) | w[wp - 1];
		val = w[wp - 3];
	} else if (op === 0x35 || op === 0xb5) {
		addr = (w[wp - 2] << 8) | w[wp - 1];
		val = (w[wp - 4] << 8) | w[wp - 3];
	} else {
		addr = w[wp - 1];
		val = op & 0x20 ? (w[wp - 3] << 8) | w[wp - 2] : w[wp - 2];
	}
	for (const r of ranges) {
		const [s, e] = r[0] === 'cell'
			? [(u.ram[r[1]] << 8) | u.ram[r[1] + 1], ((u.ram[r[1]] << 8) | u.ram[r[1] + 1]) + r[2]]
			: [r[1], r[1] + r[2]];
		if (addr >= s && addr < e) {
			shown++;
			console.log(`c=${u.cycleCount} pc=${sym(pc)} pid=${pidOf()} op=${op.toString(16)} addr=0x${addr.toString(16)} val=0x${val.toString(16).padStart(op & 0x20 ? 4 : 2, '0')}`);
			return;
		}
	}
};

u.evalVector(0x0100, maxCycles);
