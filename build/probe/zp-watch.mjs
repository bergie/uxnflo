#!/usr/bin/env node
// SPDX-License-Identifier: EUPL-1.2
// zp-watch: catches the first instruction whose execution changes the
// kernel jump table (ZP 0x30-0x3f) away from its boot values, reporting
// the pc and the stacks. Mechanical answer to "who corrupts the jt".
import fs from 'node:fs';
import { createMachine } from '../../vendor/pi-uxn/src/devices.js';

const romPath = process.argv[2] ?? 'build/k1-updbg2.rom';
const workDir = process.argv[3] ?? 'tmp/ci/k1-dbg';
const maxCycles = Number(process.argv[4] ?? 400000);

const m = createMachine({ workDir });
m.loadRom(new Uint8Array(fs.readFileSync(romPath)));

const boot = null;
const jt = new Uint8Array(16);
let armed = false;
let cpcbSeen = false;
let arenaSeen = false;
const symCache = new Map();
const sym = (pc) => {
	let s = symCache.get(pc);
	if (s === undefined) {
		s = m.uxn.symbolicate(pc) ?? `?0x${pc.toString(16)}`;
		symCache.set(pc, s);
	}
	return s;
};

let prev = { pc: -1 };
m.uxn.trace = (pc, op, wp, rp) => {
	if (!armed) {
		let full = true;
		for (let i = 0; i < 8; i++) if (!m.uxn.ram[0x30 + i * 2] && !m.uxn.ram[0x31 + i * 2]) full = false;
		if (!full) return;
		armed = true;
		for (let i = 0; i < 16; i++) jt[i] = m.uxn.ram[0x30 + i];
		console.log('jt armed at cycle', m.uxn.cycleCount, Array.from(jt, b => b.toString(16)).join(' '));
		return;
	}
	// k-p-arena (0x6b/0x6c) must stay in the arena region once seen valid
	if (m.uxn.cycleCount > 1000) {
		const a = (m.uxn.ram[0x6b] << 8) | m.uxn.ram[0x6c];
		if (a >= 0xc3a0 && a <= 0xc3a0 + 16 * 0x104) arenaSeen = true;
		if (arenaSeen && (a < 0xc3a0 || a > 0xc3a0 + 16 * 0x104)) {
			console.log(`ARENA-BASE CORRUPT at pc=0x${prev.pc.toString(16)} ${sym(prev.pc)} op=0x${m.uxn.ram[prev.pc]?.toString(16)} base=0x${a.toString(16)} cycle=${m.uxn.cycleCount}`);
			const w = m.uxn.wst, r = m.uxn.rst;
			console.log(`  wst=[${Array.from({length: Math.min(wp, 20)}, (_, k) => w[k].toString(16).padStart(2, '0')).join(' ')}]`);
			process.exit(4);
		}
	}
	// cpcb (0x4c/0x4d) must always stay within k-pcbs..k-pcbs+8*0x610,
	// checked once the boot has written it at least once
	if (m.uxn.cycleCount > 1000) {
	const c = (m.uxn.ram[0x4c] << 8) | m.uxn.ram[0x4d];
	if (c >= 0x6000 && c < 0x6000 + 8 * 0x610) cpcbSeen = true;
	if (cpcbSeen && (c < 0x6000 || c >= 0x6000 + 8 * 0x610)) {
		console.log(`CPCB CORRUPT at pc=0x${prev.pc.toString(16)} ${sym(prev.pc)} op=0x${m.uxn.ram[prev.pc]?.toString(16)} cpcb=0x${c.toString(16)} cycle=${m.uxn.cycleCount}`);
		const w = m.uxn.wst, r = m.uxn.rst;
		console.log(`  wst=[${Array.from({length: Math.min(wp, 16)}, (_, k) => w[k].toString(16).padStart(2, '0')).join(' ')}]`);
		console.log(`  rst=[${Array.from({length: Math.min(rp, 16)}, (_, k) => r[k].toString(16).padStart(2, '0')).join(' ')}]`);
		process.exit(3);
	}
	}
	for (let i = 0; i < 16; i++) {
		const v = m.uxn.ram[0x30 + i];
		if (v !== jt[i]) {
			console.log(`JT CHANGE at pc=0x${prev.pc.toString(16)} ${sym(prev.pc)} op=0x${m.uxn.ram[prev.pc]?.toString(16)}`);
			console.log(`  cell 0x${(0x30 + i).toString(16)}: ${jt[i].toString(16)} -> ${v.toString(16)}`);
			const w = m.uxn.wst, r = m.uxn.rst;
			console.log(`  wst=[${Array.from({length: Math.min(wp, 16)}, (_, k) => w[k].toString(16).padStart(2, '0')).join(' ')}]`);
			console.log(`  rst=[${Array.from({length: Math.min(rp, 16)}, (_, k) => r[k].toString(16).padStart(2, '0')).join(' ')}]`);
			console.log(`  cycle=${m.uxn.cycleCount}`);
			process.exit(2);
		}
	}
	prev.pc = pc;
};

const res = await m.uxn.evalVector(0x0100, maxCycles);
console.log('ok=', res.ok, 'fault=', res.fault, 'cycles=', res.cycleCount);
