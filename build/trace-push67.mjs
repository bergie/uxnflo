#!/usr/bin/env node
// SPDX-License-Identifier: EUPL-1.2
// trace-push67: mechanical push-watcher. Fires on every instruction that
// pushes 0x67 onto the working stack, logging the pusher site, the byte
// context (was it a call argument? a widening high byte?), and the return
// stack so the source site is unambiguous. Answers "where does the 67
// stray come from" without hand-decoding stack dumps.
//
// Usage:
//   sh test/fixtures-reset.sh tmp/ci/push67
//   PARK_PUSH_WORKDIR=tmp/ci/push67 node build/trace-push67.mjs test/k1-test.tal
// Env:
//   PARK_PUSH_WORKDIR    File-device sandbox (default cwd)
//   PARK_PUSH_CYCLES     instruction budget (default 2M)
//   PARK_PUSH_EVENTS     events log path (default tmp/push67.events.log)
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import fs from 'node:fs';

const entry = process.argv[2] ?? 'test/k1-test.tal';
const maxCycles = Number(process.env.PARK_PUSH_CYCLES ?? 2_000_000);
const workDir = process.env.PARK_PUSH_WORKDIR ?? process.cwd();
const eventsPath = process.env.PARK_PUSH_EVENTS ?? 'tmp/push67.events.log';

const a = await assemble(entry, { engine: 'js' });
const m = createMachine({ workDir });
m.uxn.setSymbols(a.symbols);
m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));

const symCache = new Map();
const sym = (pc) => {
	let s = symCache.get(pc);
	if (s === undefined) {
		s = m.uxn.symbolicate(pc) ?? `?0x${pc.toString(16)}`;
		symCache.set(pc, s);
	}
	return s;
};

// opcode names for the low nibble table ( Vendored VM: modern scheme )
const OPS = {
	0x00: 'BRK', 0x01: 'INC', 0x02: 'POP', 0x03: 'NIP', 0x04: 'SWP', 0x05: 'ROT',
	0x06: 'DUP', 0x07: 'OVR', 0x08: 'EQU', 0x09: 'NEQ', 0x0a: 'GTH', 0x0b: 'LTH',
	0x0c: 'JMP', 0x0d: 'JCN', 0x0e: 'JSR', 0x0f: 'STH',
	0x10: 'LDZ', 0x11: 'STZ', 0x12: 'LDR', 0x13: 'STR', 0x14: 'LDA', 0x15: 'STA',
	0x16: 'DEI', 0x17: 'DEO', 0x18: 'ADD', 0x19: 'SUB', 0x1a: 'MUL', 0x1b: 'DIV',
	0x1c: 'AND', 0x1d: 'ORA', 0x1e: 'EOR', 0x1f: 'SFT',
};
const opName = (b) => {
	const code = b & 0x1f;
	let n = OPS[code] ?? `op${code.toString(16)}`;
	if (b & 0x20) n += '2';
	if (b & 0x40) n += 'r';
	if (b & 0x80) n += 'k';
	return n;
};

// per-instruction tracking: the trace fires pre-exec, so the instruction
// at prev.pc pushed the delta between prev.wstPtr and the current wstPtr.
// WST wraps at 256, so compute the delta mod 256 (0..255 growth, 0 for
// no push; a wrap-lifted delta: (cur - prev + 256) % 256, clamped since
// no single instruction pushes > 6 bytes).
const prev = { pc: -1, w: -1, r: -1 };
const pushes = []; // {c, pc, sym, op, bytes, rstDepth, rstTop}
let prevRst = [];

m.uxn.trace = (pc, op, wp, rp) => {
	const r = m.uxn.rst;
	if (prev.pc >= 0) {
		const delta = (wp - prev.w + 256) % 256;
		if (delta > 0 && delta <= 8) {
			const w = m.uxn.wst;
			const newBytes = [];
			for (let i = prev.w; i < wp; i++) {
				newBytes.push(w[i & 0xff].toString(16).padStart(2, '0'));
			}
			if (newBytes.includes('67')) {
				const rstTop = [];
				for (let i = Math.max(0, rp - 4); i < rp; i++) {
					rstTop.push(r[i & 0xff].toString(16).padStart(2, '0'));
				}
				pushes.push({
					c: m.uxn.cycleCount,
					pc: prev.pc, s: sym(prev.pc), op: opName(m.uxn.ram[prev.pc] ?? 0),
					bytes: newBytes, rstDepth: rp, rstTop,
				});
			}
		}
	}
	prev.pc = pc; prev.w = wp; prev.r = rp;
	prevRst = [];
};

const res = await m.uxn.evalVector(0x0100, maxCycles);
console.log(`# trace-push67 ${entry} workDir=${workDir}`);
console.log(`# run: ${res.ok ? 'ok' : 'fault=' + res.fault} cycles=${res.cycleCount}`);
console.log(`# wst: ${res.wst}\n# rst: ${res.rst}`);

// dedupe by (pusher site, pushed byte position relative to call args):
// group by symbol + opcode, count, and show the first few raw events each.
const bySite = new Map();
for (const p of pushes) {
	const key = `${p.s} |${p.op}| [${p.bytes.join(' ')}]`;
	if (!bySite.has(key)) bySite.set(key, { count: 0, first: p, all: [] });
	const e = bySite.get(key);
	e.count++;
	e.all.push(p);
}
console.log(`\n== push sites of 0x67 (${pushes.length} total) ==`);
for (const [key, e] of bySite) {
	console.log(`\n${e.count}x  ${key}`);
	console.log(`    first: c=${e.first.c} rstDepth=${e.first.rstDepth} rstTop=[${e.first.rstTop.join(' ')}]`);
}

// full event log for grep
fs.mkdirSync('tmp', { recursive: true });
const lines = [];
for (const p of pushes) {
	lines.push(`c=${p.c.toString(10).padStart(8)} ${p.op.padEnd(6)} ${p.s.padEnd(28)} pushed=[${p.bytes.join(' ')}] rstD=${p.rstDepth} rstTop=[${p.rstTop.join(' ')}]`);
}
fs.writeFileSync(eventsPath, lines.join('\n') + '\n');
console.log(`\n# events: ${pushes.length} -> ${eventsPath}`);
