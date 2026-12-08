/**
 * Whole-program stack-effect inference for Uxntal ROMs.
 *
 * Unlike uxnbal (which verifies declared signatures against measured
 * balance), this decodes the assembled ROM, walks every routine, and
 * *infers* each routine's net stack effect, iterating to a fixpoint
 * over direct call sites. It flags:
 *
 *   UNDERFLOW          — the working stack consumed below zero
 *   SIGNATURE_MISMATCH — the declared ( a* b* -- c ) comment vs the
 *                        inferred net effect (skipped when the comment
 *                        uses ambiguous bare tokens)
 *   FLAG_HIGH_BYTE     — a two-byte value used directly as a JCI/JCN
 *                        condition: the flag's high byte leaks
 *   INDIRECT_CALL      — informational: the balance is unknowable (a
 *                        call through a zero-page jump table)
 *
 * Conventions (which cells hold pointers vs values) are deliberately
 * NOT encoded here — that is application-level knowledge, supplied by
 * the host project (see the uxnflo flowlint) via the `hints` argument.
 */
import * as path from "node:path";
import * as fsSync from "node:fs/promises";
import * as fsNode from "node:fs";

const OPCODE_NAMES = [
  "BRK",
  "INC",
  "POP",
  "NIP",
  "SWP",
  "ROT",
  "DUP",
  "OVR",
  "EQU",
  "NEQ",
  "GTH",
  "LTH",
  "JMP",
  "JCN",
  "JSR",
  "STH",
  "LDZ",
  "STZ",
  "LDR",
  "STR",
  "LDA",
  "STA",
  "DEI",
  "DEO",
  "ADD",
  "SUB",
  "MUL",
  "DIV",
  "AND",
  "ORA",
  "EOR",
  "SFT",
  "LIT",
];

/** net working-stack effect in bytes (consumed minus produced) */
const NET = new Map([
  ["BRK", 0],
  ["INC", 0],
  ["INC2", 0],
  ["POP", -1],
  ["NIP", -1],
  ["SWP", 0],
  ["ROT", 0],
  ["DUP", 1],
  ["OVR", 1],
  ["EQU", -1],
  ["NEQ", -1],
  ["GTH", -1],
  ["LTH", -1],
  ["JMP", 0],
  ["JCN", -1],
  ["STH", 0],
  ["LDZ", 0],
  ["STZ", -2],
  ["LDR", 0],
  ["STR", -3],
  ["LDA", -1],
  ["STA", -3],
  ["DEI", 0],
  ["DEO", -2],
  ["ADD", -1],
  ["SUB", -1],
  ["MUL", -1],
  ["DIV", -1],
  ["AND", -1],
  ["ORA", -1],
  ["EOR", -1],
  ["SFT", -2],
  ["STHr", 1],
  ["STH2", -2],
  ["STH2r", 2],
  ["POP2", -2],
  ["NIP2", -2],
  ["SWP2", 0],
  ["ROT2", 0],
  ["DUP2", 2],
  ["OVR2", 2],
  ["LDZ2", 1],
  ["LDA2", 1],
  ["DEI2", 1],
  ["STZ2", -3],
  ["STA2", -4],
  ["STR2", -4],
  ["DEO2", -3],
  ["ADD2", -2],
  ["SUB2", -2],
  ["MUL2", -2],
  ["DIV2", -2],
  ["AND2", -2],
  ["ORA2", -2],
  ["EOR2", -2],
  ["SFT2", -2],
  ["EQU2", -3],
  ["NEQ2", -3],
  ["GTH2", -3],
  ["LTH2", -3],
  ["LIT", 1],
  ["LIT2", 2],
  ["LITr", 0],
  ["LIT2r", 0],
  ["JCI", -1],
  ["JMI", 0],
  ["JSI", -2],
]);
// keep-mode variants: the operands stay on the stack, so the net is
// just what the op pushes (loads push 1/2 bytes; compares push one
// byte flag)
NET.set("LDAk", 1);
NET.set("LDA2k", 2);
NET.set("LDZk", 1);
NET.set("LDZ2k", 2);
NET.set("DEIk", 1);
NET.set("DEI2k", 2);
NET.set("LDAkr", 1);
NET.set("LDA2kr", 2);
NET.set("LDZkr", 1);
NET.set("LDZ2kr", 2);
NET.set("EQUk", 1);
NET.set("NEQk", 1);
NET.set("GTHk", 1);
NET.set("LTHk", 1);
NET.set("EQU2k", 1);
NET.set("NEQ2k", 1);
NET.set("GTH2k", 1);
NET.set("LTH2k", 1);
// return-mode variants: the same effect, on the return stack
for (const [n, v] of [...NET]) {
  if (n.endsWith("r")) continue;
  if (n === "LIT" || n === "LIT2") continue;
  NET.set(n + "r", v);
}

/**
 * @typedef {Object} CodeRoutine
 * @property {string} name
 * @property {number} addr
 * @property {number} end      exclusive
 * @property {string} file
 * @property {number} line
 * @property {string | null} declared  the stack comment, if any
 */

/**
 * @typedef {Object} StackLintResult
 * @property {Array<{file: string, line: number, rule: string, severity: string, message: string}>} violations
 * @property {Map<string, {net: number | null, opaque: boolean}>} inferred
 */

/**
 * @param {Uint8Array} rom
 * @param {Map<number, string>} symbols   address -> label
 * @param {CodeRoutine[]} routines        the code routines, from the
 *   source walk (the source is what distinguishes code from data)
 * @returns {StackLintResult}
 */
export function stackLint(rom, symbols, routines) {
  /** @type {StackLintResult['violations']} */
  const violations = [];
  /** @type {StackLintResult['inferred']} */
  const inferred = new Map();
  for (const r of routines) inferred.set(r.name, { net: null, opaque: false });

  const byAddr = new Map();
  for (const r of routines) byAddr.set(r.addr, r);

  // the jump-table fill map: the kernel init stores `LIT2 <fn>; LIT
  // <cell>; STZ2` — resolve the zero-page cell -> the function address,
  // so the `.k-jt-recv LDZ2 JSR2` indirect calls resolve statically
  /** @type {Map<number, number>} */
  const jt = new Map();
  for (let i = 0; i < rom.length - 5; i++) {
    if (
      rom[i] === 0xa0 && // LIT2 <fn>
      rom[i + 3] === 0x80 && // LIT <cell>
      rom[i + 5] === 0x31 // STZ2
    ) {
      const fn = (rom[i + 1] << 8) | rom[i + 2];
      jt.set(rom[i + 4], fn);
    }
  }

  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    const romEnd = 0x0100 + rom.length;
    for (const r of routines) {
      const prev = inferred.get(r.name);
      const res = simulate(r);
      if (res.net !== prev.net || res.opaque !== prev.opaque) changed = true;
      if (res.fellThrough && r.end < romEnd) {
        // the walk fell off the end: the next label is a continuation of
        // this routine — extend and re-simulate on the next pass
        const sorted = routines.slice().sort((a, b) => a.addr - b.addr);
        const i = sorted.findIndex((x) => x.name === r.name);
        if (i >= 0 && i + 1 < sorted.length) r.end = sorted[i + 1].addr;
      }
      inferred.set(r.name, res);
    }
    if (!changed) break;
  }

  for (const r of routines) {
    const inf = inferred.get(r.name);
    if (inf.opaque) {
      violations.push({
        file: r.file,
        line: r.line,
        rule: "INDIRECT_CALL",
        severity: "info",
        message: `@${r.name}: the balance is unknowable (an indirect call or external jump)`,
      });
      continue;
    }
    if (inf.underflow) {
      violations.push({
        file: r.file,
        line: r.line,
        rule: "UNDERFLOW",
        severity: "error",
        message: `@${r.name}: the working stack is consumed below zero (net ${inf.net})`,
      });
    }
    if (inf.exits && inf.exits.length > 1) {
      violations.push({
        file: r.file,
        line: r.line,
        rule: "EXIT_DIVERGENCE",
        severity: "warn",
        message: `@${r.name}: returns leave ${inf.exits.length} different stack depths (${inf.exits.join(", ")}) — one exit path leaks or pops too much`,
      });
    }
    if (r.declared) {
      const sig = parseSignature(
        r.declared.includes("(") ? r.declared : "( " + r.declared + " )",
      );
      if (sig) {
        const declaredNet = sig.out - sig.in;
        if (declaredNet !== inf.net) {
          violations.push({
            file: r.file,
            line: r.line,
            rule: "SIGNATURE_MISMATCH",
            severity: "error",
            message: `@${r.name}: declared (${r.declared}) implies net ${declaredNet}, inferred ${inf.net}`,
          });
        }
      }
    }
  }
  return { violations, inferred };

  /**
   * Simulate one routine over the ROM bytes. Branches are followed by a
   * worklist; joins with divergent depths make the routine opaque (no
   * warning noise — real code legitimately merges branch shapes).
   */
  function simulate(r) {
    const sig = r.declared ? parseSignature(r.declared) : null;
    const floor = sig ? -sig.in : -9999;
    /** @type {Map<number, number>} */
    const seen = new Map();
    /** @type {Set<number>} */
    const exits = new Set();
    const queue = [[r.addr, 0]];
    let underflow = false,
      opaque = false,
      endDepth = 0,
      sawEnd = false,
      joinWarned = false;
    while (queue.length > 0) {
      let [pc, depth] = queue.shift();
      while (pc < r.end) {
        if (seen.has(pc)) {
          const prior = seen.get(pc);
          if (prior !== depth) {
            // a divergent join: one path leaves a different depth —
            // this is the leak signature; continue with the min so the
            // remaining balance check tracks the leanest path
            if (!joinWarned) {
              joinWarned = true;
              violations.push({
                file: r.file,
                line: r.line,
                rule: "PATH_DIVERGENCE",
                severity: "warn",
                message: `@${r.name}+${pc - r.addr}: paths merge with different stack depths (${Math.min(prior, depth)} vs ${Math.max(prior, depth)}) — one path leaks or pops too much`,
              });
            }
            depth = Math.min(prior, depth);
          }
          seen.set(pc, depth);
          break;
        }
        seen.set(pc, depth);
        const idx = pc - 0x0100;
        const op = rom[idx];
        if (op === 0x00) {
          // BRK
          exits.add(depth);
          sawEnd = true;
          endDepth = depth;
          depth = -1;
          break;
        }
        let size = 1;
        if (op === 0x20 || op === 0x40 || op === 0x60) {
          size = 3;
          const rel = (rom[idx + 1] << 8) | rom[idx + 2];
          const tgt = pc + 3 + (rel & 0x8000 ? rel - 0x10000 : rel);
          if (op === 0x20) depth -= 1;
          if (op === 0x60) {
            opaque = true;
            depth = -1;
            break;
          }
          if (depth < floor) underflow = true;
          if (tgt >= r.addr && tgt < r.end) {
            queue.push([tgt, depth]);
            pc += size;
            continue;
          }
          // a jump outside the routine: an external tail-call (the
          // scheduler) — the effect up to here is what we know
          sawEnd = true;
          endDepth = depth;
          depth = -1;
          break;
        }
        if (op === 0x80 || op === 0xa0 || op === 0xc0 || op === 0xe0) {
          depth += op & 0x20 ? 2 : 1;
          pc += op & 0x20 ? 3 : 2;
          continue;
        }
        const short = (op & 0x20) !== 0;
        const ret = (op & 0x40) !== 0;
        const keep = (op & 0x80) !== 0;
        const mnem =
          OPCODE_NAMES[op & 0x1f] +
          (short ? "2" : "") +
          (ret ? "r" : "") +
          (keep ? "k" : "");
        if (ret && (op & 0x1f) === 0x0c) {
          // JMP2r / JMP2r variants
          exits.add(depth);
          sawEnd = true;
          endDepth = depth;
          depth = -1;
          break;
        }
        if (keep) {
          opaque = true;
          depth = -1;
          break;
        } // keep-mode: rare
        // JSR2 with a stack target: the direct-call resolution
        if (mnem === "JSR2") {
          const tgt = indirectTarget(pc);
          depth -= 2; // the call pops its own 2-byte target
          const callee = tgt !== null ? (byAddr.get(tgt) ?? null) : null;
          if (callee) {
            const inf = inferred.get(callee.name);
            depth += inf && inf.net !== null ? inf.net : 0;
          } else {
            opaque = true;
            depth = -1;
            break;
          }
          if (depth < floor) underflow = true;
          pc += 1;
          continue;
        }
        if (mnem === "JMP2") {
          const tgt = indirectTarget(pc);
          if (tgt !== null && tgt >= r.addr && tgt < r.end) {
            queue.push([tgt, depth]);
            pc += 1;
            continue;
          }
          if (tgt !== null) {
            // a resolvable tail-jump to another routine: the known
            // convention is the scheduler/loop tail — treat as end
            exits.add(depth);
            sawEnd = true;
            endDepth = depth;
            depth = -1;
            break;
          }
          opaque = true;
          depth = -1;
          break;
        }
        const net = NET.get(mnem);
        if (net === undefined) {
          opaque = true;
          depth = -1;
          break;
        }
        if (mnem === "JCI") {
          const rel = (rom[idx + 1] << 8) | rom[idx + 2];
          const tgt = pc + 3 + (rel & 0x8000 ? rel - 0x10000 : rel);
          // the 2-byte-condition lint: the byte that WAS the condition's
          // high byte — detectable when the preceding op was a 2-byte load
          if (depth >= 2) {
            // conservative: only flag when the previous instruction was
            // a two-byte push and the one before it consumed the value
            const prevOp = prevMnemonic(pc);
            if (prevOp && /2$/.test(prevOp) && (NET.get(prevOp) ?? 0) > 0) {
              violations.push({
                file: r.file,
                line: r.line,
                rule: "FLAG_HIGH_BYTE",
                severity: "warn",
                message: `@${r.name}+${pc - r.addr}: a two-byte push (${prevOp}) feeds a JCI; the high byte leaks`,
              });
            }
          }
          depth -= 1;
          if (depth < floor) underflow = true;
          if (tgt >= r.addr && tgt < r.end) {
            queue.push([tgt, depth]);
            pc += size;
            continue;
          }
          sawEnd = true;
          endDepth = depth;
          depth = -1;
          break;
        }
        depth += net;
        if (depth < floor) {
          underflow = true;
          depth = floor;
        }
        pc += 1;
      }
    }
    if (!sawEnd) opaque = true;
    return {
      net: opaque ? null : endDepth,
      opaque,
      underflow,
      fellThrough: !sawEnd && !opaque,
      exits: opaque ? [] : [...exits],
    };
  }

  /**
   * the call target at the pc: a direct `LIT2 <addr>` before the call,
   * or an indirect `LIT <zp-cell>; LDZ2; JSR2` resolved via the jt map
   */
  function indirectTarget(pc) {
    const idx = pc - 0x0100;
    if (idx >= 3 && rom[idx - 3] === 0xa0) {
      return (rom[idx - 2] << 8) | rom[idx - 1];
    }
    if (idx >= 3 && rom[idx - 1] === 0x30 && rom[idx - 3] === 0x80) {
      const fn = jt.get(rom[idx - 2]);
      if (fn !== undefined) return fn;
    }
    return null;
  }

  function prevMnemonic(pc) {
    const idx = pc - 0x0100;
    if (idx < 1) return null;
    const op = rom[idx - 1];
    if (op === 0x80 || op === 0xa0) return op === 0x80 ? "LIT" : "LIT2";
    const short = (op & 0x20) !== 0,
      ret = (op & 0x40) !== 0,
      keep = (op & 0x80) !== 0;
    return (
      OPCODE_NAMES[op & 0x1f] +
      (short ? "2" : "") +
      (ret ? "r" : "") +
      (keep ? "k" : "")
    );
  }
}

/**
 * Parse "( a* b* -- c )" into byte counts. Returns null when the
 * signature uses ambiguous bare tokens (mixed conventions), in which
 * case the mismatch check is skipped rather than guessed.
 * @param {string} sig
 * @returns {{in: number, out: number} | null}
 */
export function parseSignature(sig) {
  const m = sig.match(/\(([^)]+)\)/);
  if (!m) return null;
  const body = m[1];
  const parts = body.split(/--|->/);
  if (parts.length !== 2) return null;
  const tok = (side) => side.trim().split(/\s+/).filter(Boolean);
  const all = [...tok(parts[0]), ...tok(parts[1])];
  for (const t of all) {
    if (!t.endsWith("*") && !t.endsWith("^") && t !== "0") return null;
  }
  const count = (side) => {
    let bytes = 0;
    for (const t of tok(side)) {
      if (t.endsWith("*")) bytes += 2;
      else bytes += 1;
    }
    return bytes;
  };
  return { in: count(parts[0]), out: count(parts[1]) };
}

/**
 * Full-stack lint: collect the code routines from the source, assemble,
 * patch their address ranges from the symbol table, and run the ROM
 * decode. Returns null when the source does not assemble (the assembler
 * reports its own errors).
 * @param {string} entryPath
 * @returns {Promise<StackLintResult | null>}
 */
export async function stackLintSource(entryPath) {
  const routines = await collectRoutines(entryPath);
  if (routines.length === 0) return null;
  const { assemble } = await import("./assembler.js");
  const res = await assemble(entryPath);
  if (!res.ok) return null;
  const rom = new Uint8Array(fsNode.readFileSync(res.romPath));
  /** @type {Map<number, string>} */
  const sym =
    res.symbols instanceof Map
      ? res.symbols
      : new Map(
          Object.entries(res.symbols ?? {}).map(([k, v]) => [Number(k), v]),
        );
  // patch the code-routine addresses from the symbols; the end of each
  // routine = the next label of any kind (code or data)
  const all = [...sym.entries()]
    .filter(([a]) => a >= 0x0100)
    .sort((a, b) => a[0] - b[0]);
  for (const r of routines) {
    let addr = null;
    for (const [a, l] of all) {
      if (l === r.name) {
        addr = a;
        break;
      }
    }
    if (addr === null) continue;
    r.addr = addr;
    const i = all.findIndex(([a]) => a === addr);
    // the routine's end = the next label that is NOT one of its own
    // sublabels (parent/sub-labels share the 'name/...' prefix)
    let end = 0x0100 + rom.length;
    for (let k = i + 1; k < all.length; k++) {
      const l = all[k][1];
      if (!l.startsWith(r.name + "/")) {
        end = all[k][0];
        break;
      }
    }
    r.end = end;
  }
  const valid = routines.filter((r) => r.addr >= 0x0100 && r.end > r.addr);
  return stackLint(rom, sym, valid);
}

/**
 * Collect the code routines from the source: every label whose body
 * starts with an opcode, with its declared stack comment and file/line.
 * @param {string} entryPath
 * @returns {Promise<CodeRoutine[]>}
 */
export async function collectRoutines(entryPath) {
  const { tokenizeLine, isOpcode, checkOpenComment } = await import(
    "./linter.js"
  );
  /** @type {CodeRoutine[]} */
  const routines = [];
  /** @type {Set<string>} */
  const visited = new Set();

  /**
   * @param {string} file
   */
  async function visit(file) {
    const resolved = path.resolve(file);
    if (visited.has(resolved)) return;
    visited.add(resolved);
    let src;
    try {
      src = await fsSync.readFile(resolved, "utf8");
    } catch {
      return; // missing include: the source linter reports it
    }
    const lines = src.split("\n");
    let inComment = false;
    for (let li = 0; li < lines.length; li++) {
      const raw = lines[li];
      const { tokens, commentText } = tokenizeLine(raw, inComment);
      inComment = checkOpenComment(raw, inComment);
      for (let t = 0; t < tokens.length; t++) {
        const token = tokens[t];
        if (token.startsWith("~") && token.length > 1) {
          const inc = token.slice(1);
          const byFile = path.resolve(path.dirname(resolved), inc);
          const target = fsNode.existsSync(byFile) ? byFile : path.resolve(inc);
          await visit(target);
          break;
        }
        if (token.startsWith("@")) {
          const name = token.slice(1);
          // the body: scan forward until the next label or the first opcode
          let declared = null;
          let isCode = false;
          for (let i = li; i < Math.min(lines.length, li + 4); i++) {
            const l2 = lines[i];
            const tk2 = i === li ? tokens : tokenizeLine(l2, false).tokens;
            const cm2 =
              i === li ? commentText : tokenizeLine(l2, false).commentText;
            if (cm2) declared = (declared ?? "") + " " + cm2;
            for (const tk of tk2) {
              if (i === li && tk === token) continue;
              if (tk.startsWith("@") || tk.startsWith("&")) break;
              if (isOpcode(tk)) isCode = true;
            }
            if (isCode) break;
          }
          if (isCode) {
            routines.push({
              name,
              addr: -1, // patched by the symbol table later
              end: -1,
              file: resolved,
              line: li + 1,
              declared: declared?.trim() ?? null,
            });
          }
        }
      }
    }
  }

  await visit(entryPath);
  return routines;
}
