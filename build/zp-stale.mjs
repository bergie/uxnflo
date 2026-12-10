// build/zp-stale.mjs — stale zero-page-scratch read detector for uxnflo
// flow ROMs.
//
// Rule: the suspend-by-exit kernel snapshots WST/RST on park, but a
// component's zero-page scratch is NOT its own across parks — any other
// component activation may run in between and rewrite it. So a
// component may keep scratch in a shared ZP cell only WITHIN one
// activation; reading a cell whose last write happened in an earlier
// activation (of any component) is a stale read and a latent
// cross-park bug. Components that need state across parks must use
// their own sb (state-block) cells.
//
// Uxn memory ops take their address FROM THE STACK: the address is on
// TOP (pushed last: `.cell STZ`), the value below it, for every
// load/store variant short or not (VM: STZ addr=peekV(1,1),
// STA addr=peekV(2,1)). The pi-uxn trace hook fires BEFORE execution
// passing the pre-exec wst pointer, so all operands are still
// addressable below it.
//
// Module use:
//   import { attachZpStale } from '../build/zp-stale.mjs';
//   const zp = attachZpStale(m.uxn, a.symbols, { toolCells: true });
//   await u.evalVector(0x0100, cycles);
//   const findings = zp.findings();   // [{comp, act, pc, sym, cellSym, last}]
//
// CLI:
//   node build/zp-stale.mjs <entry.tal> [--range 0x6d-0x74]
//     [--watch CELL] [--cycles N]
//   CELL is a label (c-i) or hex address; prints every write to it.
//   Exit 1 when stale reads were found.

export function attachZpStale(u, symbols, opts = {}) {
  const labs = Array.from(symbols).sort((x, y) => x[0] - y[0]);
  const nameAt = (pc) => { let best = null; for (const [ad, nm] of labs) { if (ad > pc) break; best = [ad, nm]; } return best; };
  const symAt = (pc) => { const b = nameAt(pc); return b ? (b[0] === pc ? b[1] : `${b[1]}+0x${(pc - b[0]).toString(16)}`) : `#${pc.toString(16)}`; };

  // scratch range: explicit, else from the @c-* tool-cell labels
  let lo = 0x100, hi = 0x00;
  if (opts.range) {
    lo = Math.min(opts.range[0], opts.range[1]); hi = Math.max(opts.range[0], opts.range[1]);
  } else {
    for (const [ad, nm] of labs) {
      if (ad < 0x100 && /^c-(s\d|i|j|k|payload|top)$/.test(nm)) {
        lo = Math.min(lo, ad); hi = Math.max(hi, ad);
      }
    }
  }
  const hasRange = lo <= hi;
  const inRange = (ad) => hasRange && ad >= lo && ad <= hi;
  const cellName = (ad) => { for (const [x, nm] of labs) if (x === ad && x >= lo && x <= hi) return nm; return `0x${ad.toString(16)}`; };

  const compEntries = new Map(); // entry pc -> component name
  const compRe = opts.compRe ?? /^comp-[a-z]+$/;
  for (const [ad, nm] of labs) if (compRe.test(nm) && ad > 0x100) compEntries.set(ad, nm);

  const OPC_LDZ = 0x10, OPC_STZ = 0x11, OPC_LDA = 0x14, OPC_STA = 0x15;
  const lastWrite = new Map(); // cell -> {comp, act, sym}
  const stale = [];
  let curComp = '(init)', curAct = 0, prevPc = -1;

  const zap = (ad, pc, shortMode) => { // record a write
    if (inRange(ad)) lastWrite.set(ad, { comp: curComp, act: curAct, sym: symAt(pc) });
    // a short-mode store also writes ad+1
    if (shortMode && inRange(ad + 1)) lastWrite.set(ad + 1, { comp: curComp, act: curAct, sym: symAt(pc) });
  };
  const peek = (ad, pc) => { // check a read
    if (!inRange(ad)) return;
    const w = lastWrite.get(ad);
    if (!w || w.comp !== curComp || w.act !== curAct) {
      stale.push({ comp: curComp, act: curAct, pc, sym: symAt(pc), cell: ad, cellSym: cellName(ad), w });
    }
  };
  const wstAt = (i) => u.wst[i & 0xff];

  u.trace = (pc, op, wp, rp) => {
    // activation boundary: entry into a component. Fallthrough into an
    // entry label (prevPc == pc-1) stays inside the same activation.
    if (compEntries.has(pc) && prevPc !== pc - 1) {
      curComp = compEntries.get(pc); curAct++;
    }
    // wp is the PRE-execution stack pointer; address is on top.
    const base = op & 0x1f, sh = (op & 0x20) !== 0;
    if (base === OPC_LDZ) {
      peek(wstAt(wp - 1), pc);
    } else if (base === OPC_STZ) {
      zap(wstAt(wp - 1), pc, sh);
    } else if (base === OPC_LDA) {
      peek((wstAt(wp - 2) << 8) | wstAt(wp - 1), pc);
    } else if (base === OPC_STA) {
      zap((wstAt(wp - 2) << 8) | wstAt(wp - 1), pc, sh);
    }
    prevPc = pc;
  };

  return {
    findings: () => stale,
    range: hasRange ? [lo, hi] : null,
    compCount: compEntries.size,
  };
}

export function reportZpStale(stale) {
  // dedupe: same (comp, cell, site) reported once, keep first
  const seen = new Map();
  for (const s of stale) {
    const k = `${s.comp}|${s.cellSym}|${s.pc}`;
    if (!seen.has(k)) seen.set(k, s);
  }
  const lines = [];
  for (const s of seen.values()) {
    const src = s.w ? `last written act ${s.w.act} by ${s.w.comp} at ${s.w.sym}` : 'never written';
    lines.push(`STALE ${s.comp} act${s.act} 0x${s.pc.toString(16).padStart(4, '0')} ${s.sym} reads ${s.cellSym} (${src})`);
  }
  return lines;
}

// ---- CLI ----
if (process.argv[1] && process.argv[1].endsWith('zp-stale.mjs')) {
  const { assemble } = await import('../vendor/pi-uxn/src/assembler.js');
  const { createMachine } = await import('../vendor/pi-uxn/src/devices.js');
  const fs = await import('fs');
  const path = await import('path');

  const args = process.argv.slice(2);
  const tal = args[0];
  if (!tal) {
    console.error('usage: node build/zp-stale.mjs <entry.tal> [--range 0x6d-0x74] [--watch CELL] [--cycles N]');
    process.exit(2);
  }
  const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
  const rangeArg = flag('--range', null);
  const watchArg = flag('--watch', null); // e.g. --watch c-i: dump every write
  const maxCycles = parseInt(flag('--cycles', '50000000'), 10);

  const a = await assemble(path.relative(process.cwd(), tal), { engine: 'js' });
  if (!a.ok) { for (const e of a.errors) console.error(`${e.file}:${e.line}: ${e.message}`); process.exit(1); }
  const m = createMachine({ workDir: process.cwd(), strict: false });
  m.loadRom(new Uint8Array(fs.readFileSync(a.romPath)));

  // watch mode needs a tap on zap; simplest: wrap via a second trace layer
  const zp = attachZpStale(m.uxn, a.symbols, rangeArg ? {
    range: rangeArg.split('-').map(s => parseInt(s, 16)),
  } : {});
  const watchCell = watchArg
    ? (/^0x/.test(watchArg) ? parseInt(watchArg, 16) : (Array.from(a.symbols).find(l => l[1] === watchArg)?.[0] ?? -1))
    : -1;
  const watchLog = [];
  if (watchCell >= 0) {
    const baseTrace = m.uxn.trace;
    const wstAt = (i) => m.uxn.wst[i & 0xff];
    const seenSym = (pc) => { let best = ['?', '?']; for (const l of Array.from(a.symbols).sort((x, y) => x[0] - y[0])) { if (l[0] > pc) break; best = l; } return best; };
    m.uxn.trace = (pc, op, wp, rp) => {
      baseTrace?.(pc, op, wp, rp);
      const base = op & 0x1f, sh = (op & 0x20) !== 0;
      if (base === 0x11 || base === 0x15) {
        const ad = base === 0x11 ? wstAt(wp - 1) : (wstAt(wp - 2) << 8) | wstAt(wp - 1);
        if (ad === watchCell || (sh && ad + 1 === watchCell)) {
          const [ad0, nm0] = seenSym(pc);
          const sym = ad0 === pc ? nm0 : `${nm0}+0x${(pc - ad0).toString(16)}`;
          watchLog.push({ comp: zp.curCompLabel ?? '?', act: '?', pc, sym, val: base === 0x11 ? (sh ? (wstAt(wp - 3) << 8) | wstAt(wp - 2) : wstAt(wp - 2)) : (sh ? (wstAt(wp - 4) << 8) | wstAt(wp - 3) : wstAt(wp - 3)) });
        }
      }
    };
  }

  let res = null;
  try { res = await m.uxn.evalVector(0x0100, maxCycles); } catch (e) { console.error('-- halted:', e.message); }

  if (watchCell >= 0) {
    console.log(`-- watch ${watchArg}: ${watchLog.length} writes`);
    const rows = watchLog.length > 40 ? [...watchLog.slice(0, 20), null, ...watchLog.slice(-20)] : watchLog;
    for (const w of rows) {
      if (!w) { console.log('   ...'); continue; }
      console.log(`WRITE 0x${w.pc.toString(16).padStart(4, '0')} ${w.sym.padEnd(28)} = 0x${w.val.toString(16).padStart(4, '0')}`);
    }
    process.exit(0);
  }
  const findings = zp.findings();
  const lines = reportZpStale(findings);
  console.error(`-- ${findings.length} stale reads (${lines.length} unique sites), exit=${res ? (res.ok ?? res.status) : 'halted'}`);
  if (zp.range) console.error(`-- scratch range 0x${zp.range[0].toString(16)}-0x${zp.range[1].toString(16)}, ${zp.compCount} components tracked`);
  for (const l of lines) console.log(l);
  process.exit(lines.length ? 1 : 0);
}
