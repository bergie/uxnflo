// The contacts POC's end-to-end: .fbp → fbpc → manstrip → graphc →
// linked ROM → run against the fixture workdir → TAP vs the golden
// index. Mirrors scripts/bench-e2e.mjs phase-for-phase — the POC is a
// dry run of the benchmark's own pipeline discipline.
import { assemble } from '../vendor/pi-uxn/src/assembler.js';
import { createMachine } from '../vendor/pi-uxn/src/devices.js';
import { runCliRom } from '../vendor/pi-uxn/src/clitool.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const root = path.dirname(path.dirname(url.fileURLToPath(import.meta.url)));
let fail = 0;
const step = (name, ok, extra) => {
	console.log(`${ok ? 'OK' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`);
	if (!ok) fail = 1;
};
const GRAPH = process.env.CONTACTS_GRAPH ?? 'apps/contacts/contacts.fbp';
const OUTBASE = process.env.CONTACTS_OUTBASE ?? 'contacts';
const runRom = async (tal, workDir, maxCycles) => {
	const t0 = Date.now();
	const a = await assemble(path.relative(root, tal), { engine: 'js' });
	if (!a.ok) return { asm: a, wallMs: Date.now() - t0 };
	const m = createMachine({ workDir, strict: true });
	m.uxn.setSymbols(a.symbols);
	m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));
	const res = await m.uxn.evalVector(0x0100, maxCycles);
	const wallMs = Date.now() - t0;
	return { asm: a, m, res, wallMs, stderr: m.console.drainOutput().stderr };
};
const variant = (tool, mainRel, graphRel, inPath, outPath, manifest) => {
	const main = fs.readFileSync(path.join(root, mainRel), 'utf8');
	const graph = fs.readFileSync(path.join(root, graphRel), 'utf8');
	const wl = `${inPath}, ${outPath}`;
	let patched = graph
		.replace(/@gt-iips [\s\S]*?(?=@gt-names)/, `@gt-iips 01\n\t00 00 01 03 ${wl.length.toString(16).padStart(2, '0')} 0000\n`)
		.replace(/@gt-data .+$/m, `@gt-data "${inPath}, "${outPath}`);
	let mainPatched = main.replace(`~${graphRel}`, patched);
	if (mainPatched === main) throw new Error(`${tool}: the ${graphRel} inline patch did not apply`);
	if (manifest) {
		const scanRel = 'apps/graphc/comp-scan.tal';
		const scan = fs.readFileSync(path.join(root, scanRel), 'utf8');
		const scanPatched = scan
			.replace(/@scan-m1 "[^"]* 00/, `@scan-m1 "${manifest} 00`)
			.replace(/@scan-m2 "[^"]* 00/, `@scan-m2 "${manifest} 00`);
		if (scanPatched === scan) throw new Error(`${tool}: the ${scanRel} scan-m1/m2 patch did not apply`);
		const withScan = mainPatched.replace(`~${scanRel}`, scanPatched);
		if (withScan === mainPatched) throw new Error(`${tool}: the ${scanRel} inline patch did not apply`);
		mainPatched = withScan;
	}
	const tal = path.join(root, `tmp/contacts-e2e/${tool}.tal`);
	fs.mkdirSync(path.dirname(tal), { recursive: true });
	fs.writeFileSync(tal, mainPatched);
	return tal;
};
const pulls = (f) => {
	const s = fs.readFileSync(path.join(root, f), 'utf8');
	return [...s.matchAll(/~(\S+)/g)].map((m2) => m2[1]);
};

// ---- phase 1: fbpc compiles the .fbp graph --------------------------
{
	const tal = variant('contacts-fbpc', 'apps/fbpc/main.tal', 'apps/fbpc/graph.tal',
		GRAPH, 'build/contacts/' + OUTBASE + '.json');
	const r = await runRom(tal, root, 20000000);
	step('fbpc', r.res?.ok && fs.existsSync(path.join(root, 'build/contacts/' + OUTBASE + '.json')),
		`wall=${r.wallMs}ms cycles=${r.res?.cycleCount ?? '-'}${r.res?.fault ? ' fault=' + r.res.fault : ''}${r.stderr ? ' stderr=' + r.stderr.slice(0, 60) : ''}`);
	if (fail) process.exit(1);
}

// ---- phase 1.5: manstrip — the per-graph manifest + the include list
let stripPath, incPath;
{
	stripPath = path.join(root, 'build/contacts/' + OUTBASE + '-strip.json');
	incPath = path.join(root, 'build/contacts/' + OUTBASE + '-includes.tal');
	const a = await assemble('apps/manstrip.tal', { engine: 'js' });
	if (!a.ok) { for (const e of a.errors) console.error(`${e.file}:${e.line}: ${e.message}`); process.exit(1); }
	const m = createMachine({ workDir: root, strict: true });
	const r = runCliRom(m, new Uint8Array(fs.readFileSync(a.romPath)), [
		'build/contacts/' + OUTBASE + '.json',
		'manifests/uxnflo.json,apps/contacts/manifest.json',
		path.relative(root, stripPath),
		path.relative(root, incPath),
	]);
	const { stdout, stderr } = m.console.drainOutput();
	step('manstrip', r.ok && r.exitCode === 0 && fs.existsSync(stripPath) && fs.existsSync(incPath),
		`cycles=${r.cycles}${r.exitCode !== 0 ? ' exit=' + r.exitCode : ''}${stderr ? ' stderr=' + stderr.slice(0, 60) : ''}`);
	if (fail) process.exit(1);
}

// ---- phase 2: graphc compiles the JSON into gt tables ----------------
{
	const tal = variant('contacts-graphc', 'apps/graphc/main.tal', 'apps/graphc/graph.tal',
		'build/contacts/' + OUTBASE + '.json', 'build/contacts/' + OUTBASE + '.tal', path.relative(root, stripPath));
	const r = await runRom(tal, root, 20000000);
	step('graphc', r.res?.ok && fs.existsSync(path.join(root, 'build/contacts/' + OUTBASE + '.tal')),
		`wall=${r.wallMs}ms cycles=${r.res?.cycleCount ?? '-'}${r.res?.fault ? ' fault=' + r.res.fault : ''}${r.stderr ? ' stderr=' + r.stderr.slice(0, 60) : ''}`);
	if (fail) process.exit(1);
}

// ---- phase 3: link the contacts ROM ---------------------------------
{
	const emitted = fs.readFileSync(path.join(root, 'build/contacts/' + OUTBASE + '.tal'), 'utf8');
	const clsLine = emitted.match(/@g-classes (.+)$/m);
	if (!clsLine) { console.log('graphc output missing @g-classes'); process.exit(1); }

	const incLines = fs.readFileSync(incPath, 'utf8').trim().split('\n');
	const fragPulls = new Set();
	for (const l of incLines) for (const p of pulls(l.slice(1))) fragPulls.add(p);
	const emittedFiles = [];
	const mainTal = path.join(root, 'tmp/contacts-e2e/main.tal');
	const head = fs.readFileSync(path.join(root, 'apps/contacts/contacts-main.tal'), 'utf8');
	const lines = head.trimEnd().split("\n");
	for (const l of ['~lib/fbp/str.tal', '~lib/fbp/filedev.tal']) {
		if (fragPulls.has(l.slice(1))) continue;
		lines.push(l);
		emittedFiles.push(l.slice(1));
	}
	// the zero-page pads (the mp-zp) must precede the kernel: hoist them
	// above the head's '~src/kernel.tal' line, dedup'd against it
	const headLines = lines.slice();
	const kernelIdx = headLines.indexOf('~src/kernel.tal');
	const padLines = incLines.filter((l) => /-zp\.tal$/.test(l.trim().slice(1)));
	if (kernelIdx >= 0 && padLines.length) {
		lines.splice(kernelIdx, 0, ...padLines);
		for (const l of padLines) emittedFiles.push(l.slice(1));
	}
	for (const l of incLines) {
		if (l === '~src/kernel.tal') continue;
		if (padLines.includes(l)) continue;
		const f = l.slice(1);
		if (emittedFiles.includes(f) || emittedFiles.some((e) => pulls(e).includes(f))) continue;
		lines.push(l);
		emittedFiles.push(f);
	}
	lines.push(
		'~apps/contacts/rec-parse.tal',
		'~apps/contacts/rec-row.tal',
		'~apps/contacts/rec-sort.tal',
		'~apps/contacts/rec-write.tal',
		'~build/contacts/' + OUTBASE + '.tal',
		'',
		'@k-cfg',
		'\t=gt-nodes =gt-edges =gt-iips =gt-names =gt-data =g-classes =t-main =meta',
		'\t=k-pcbs =k-conn =k-arrays =k-arena =k-nop',
		'\t=k-trace-ring ff',
		'',
		'@meta 00',
		'\t"contacts-poc 00',
		'\t01',
		'\t56 0050',
		'',
		'~apps/contacts/contacts-checks.tal',
		'~src/k-ram.tal',
		'',
		'( capture buffers in the PCB array tail: the headless graph runs',
		'  7 processes (slots 0-6), slots 8+ are clean scratch — the PCB',
		'  array spans 0x6800..0xc900 (16 × 0x610), the arena 0xcbb0..0xdbf0 )',
		'|9880 @t-got $400',
		'|9c80 @t-cap0 $380',
		'|a000 @t-capl 0000 0000',
	);
	fs.writeFileSync(mainTal, lines.join('\n') + '\n');

	// ---- phase 4: run against the fixtures ----------------------------
	const wd = path.join(root, 'tmp/contacts-e2e/wd');
	execFileSync(path.join(root, 'apps/contacts/fixtures-reset.sh'), [wd], { cwd: root });
	const r = await runRom(mainTal, wd, 20000000);
	if (!r.res) { step('link', false, 'assembly failed'); process.exit(1); }
	const { stderr } = r.m.console.drainOutput();
	const taps = [];
	let passed = 0, leaked = 0;
	for (const e of r.m.agent.events) {
		if (e.type === 'plan') taps.push(`1..${e.count}`);
		else if (e.type === 'ok') { passed++; taps.push(`ok ${passed} - ${e.message ?? ''}`); }
		else if (e.type === 'not-ok') { passed++; taps.push(`not ok ${passed} - ${e.message ?? ''}`); }
		else if (e.type === 'stack-leak') { leaked++; taps.push(`not ok - stack leak`); }
	}
	step('link+run', r.res.ok, `wall=${r.wallMs}ms cycles=${r.res.cycleCount}${r.res.fault ? ' fault=' + r.res.fault : ''}${stderr ? ' stderr=' + stderr.slice(0, 60) : ''}`);
	console.log('TAP:', taps.join(' | ') || '(empty)');
	console.log(`assertions: ${passed} passed, ${leaked} leaks (plan: 4 pass, 0 leaks)`);
	if (passed < 4 || leaked > 0 || !r.res.ok) fail = 1;
}

process.exitCode = fail;
