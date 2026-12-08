// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Pure Uxn 16-bit/8-bit stack VM.
 *
 * Mirrors the reference Uxn core semantics (256-byte stacks, big-endian
 * shorts, keep/short/return mode flags), and adds deterministic fault
 * capture for the pi-uxn harness: stack underflow/overflow and cycle
 * budget exhaustion halt execution and return a structured trap instead
 * of wrapping silently.
 *
 * Memory is 16 banks of 64 KB (1 MB); ordinary opcodes address bank 0
 * (addresses wrap at 0x10000), while System/expansion and the File
 * device may reach the other banks, matching the Varvara 80K+ model.
 */

/** @typedef {'WST_UNDERFLOW' | 'WST_OVERFLOW' | 'RST_UNDERFLOW' | 'RST_OVERFLOW' | 'CYCLE_LIMIT'} UxnFaultKind */

/**
 * Structured trap returned when a vector run halts abnormally.
 * @typedef {Object} UxnTrap
 * @property {false} ok
 * @property {UxnFaultKind} fault
 * @property {number} pc - address of the faulting opcode
 * @property {number} opcode - faulting opcode byte
 * @property {string} wst - working stack hex dump
 * @property {string} rst - return stack hex dump
 * @property {number} cycleCount
 * @property {string} [symbol] - nearest .sym label at or before pc, if known
 */

/**
 * Successful vector result.
 * @typedef {Object} UxnRunResult
 * @property {true} ok
 * @property {number} cycleCount
 * @property {number} [exitCode] - set when System/state ended the run
 * @property {number} pc - address after the final instruction
 * @property {string} wst
 * @property {string} rst
 */

const RAM_PAGES = 16;
const MASK16 = 0xffff;

/** Operand bytes consumed by each base opcode (non-keep), indexed by opcode.
 *  Sized values count as 1 or 2 depending on short mode; `s` marks those. */
const OP_CONSUMED = [
  0, // 00 unused
  -1, // 01 INC: s
  -1, // 02 POP: s
  -2, // 03 NIP: 2s
  -2, // 04 SWP: 2s
  -3, // 05 ROT: 3s
  -1, // 06 DUP: s
  -2, // 07 OVR: 2s
  -2, // 08 EQU: 2s
  -2, // 09 NEQ: 2s
  -2, // 0a GTH: 2s
  -2, // 0b LTH: 2s
  -1, // 0c JMP: s
  -2, // 0d JCN: s + 1 (special)
  -1, // 0e JSR: s
  -1, // 0f STH: s
  1, // 10 LDZ: 1
  -2, // 11 STZ: 1 + s (special)
  1, // 12 LDR: 1
  -2, // 13 STR: 1 + s (special)
  2, // 14 LDA: 2
  -3, // 15 STA: 2 + s (special)
  1, // 16 DEI: 1
  -2, // 17 DEO: 1 + s (special)
  -2, // 18 ADD: 2s
  -2, // 19 SUB: 2s
  -2, // 1a MUL: 2s
  -2, // 1b DIV: 2s
  -2, // 1c AND: 2s
  -2, // 1d ORA: 2s
  -2, // 1e EOR: 2s
  -2, // 1f SFT: 1 + s (special)
];

export class UxnFault extends Error {
  /**
   * @param {UxnFaultKind} fault
   * @param {number} pc
   * @param {number} opcode
   */
  constructor(fault, pc, opcode) {
    super(`${fault} at 0x${pc.toString(16).padStart(4, "0")}`);
    this.name = "UxnFault";
    this.fault = fault;
    this.pc = pc;
    this.opcode = opcode;
  }
}

/**
 * Hex dump of the tail of a stack, uxncli-style.
 * @param {Uint8Array} stack
 * @param {number} ptr
 * @returns {string}
 */
export function stackHex(stack, ptr) {
  const start = Math.max(0, ptr - 12);
  const parts = [];
  for (let i = start; i < ptr; i++)
    parts.push(stack[i].toString(16).padStart(2, "0"));
  return parts.join(" ") + ` <${ptr.toString(16).padStart(2, "0")}`;
}

export class Uxn {
  /**
   * @param {{strict?: boolean}} [options] - strict (default) traps on stack
   *   underflow/overflow; lenient reproduces the reference core's silent
   *   circular wrap for validating ROMs like the official opctest.
   */
  constructor(options = {}) {
    this.strict = options.strict !== false;
    /** @type {Uint8Array} */
    this.ram = new Uint8Array(RAM_PAGES * 0x10000);
    /** @type {Uint8Array} 16 devices x 16 ports */
    this.dev = new Uint8Array(0x100);
    /** @type {Uint8Array} */
    this.wst = new Uint8Array(256);
    /** @type {Uint8Array} */
    this.rst = new Uint8Array(256);
    this.wstPtr = 0;
    this.rstPtr = 0;
    /**
     * The System/wst|rst port view: what `DEI .System/wst`/`rst` reports and
     * what a rewind `DEO` writes. Stock Varvara 79K freezes this at the
     * vector-entry value for the whole vector — the core runs stack ops on an
     * internal copy of the pointers and restores them at BRK, so a rewind DEO
     * never touches the running stacks and is discarded at the vector boundary.
     * Refreshed from the entry values on every evalVector call.
     * @type {number}
     */
    this.wstPort = 0;
    /** @type {number} */
    this.rstPort = 0;
    /** @type {Map<number, {name: string, dei?: (port: number) => number, deo?: (port: number, val: number) => void, reset?: () => void}>} */
    this.devices = new Map();
    /** @type {Map<number, string> | null} address -> label, for fault symbolication */
    this.symbols = null;
    /** Set to receive (pc, opcode, wstPtr, rstPtr) per executed instruction. */
    /** @type {((pc: number, opcode: number, wstPtr: number, rstPtr: number) => void) | null} */
    this.trace = null;
    /** Set by the System device when System/state receives a non-zero byte. */
    this.exitRequest = -1;
    this.cycleCount = 0;
    /** @type {number} address of the opcode currently executing */
    this.pcAtFault = 0;
    /** @type {number} opcode byte currently executing */
    this.opAtFault = 0;
  }

  /**
   * Register a device handler for a 16-byte page (0x00..0xf0).
   * @param {number} pageBase
   * @param {{name: string, dei?: (port: number) => number, deo?: (port: number, val: number) => void, reset?: () => void}} handler
   */
  attachDevice(pageBase, handler) {
    if (pageBase & 0x0f || pageBase > 0xf0)
      throw new RangeError("pageBase must be a multiple of 0x10");
    this.devices.set(pageBase, handler);
  }

  /** Clear RAM, stacks, device pages and run state. */
  reset() {
    this.ram.fill(0);
    this.dev.fill(0);
    this.wstPtr = 0;
    this.rstPtr = 0;
    this.wstPort = 0;
    this.rstPort = 0;
    this.exitRequest = -1;
    this.cycleCount = 0;
    for (const device of this.devices.values()) device.reset?.();
  }

  /**
   * Load a ROM image at 0x0100.
   * @param {Uint8Array} rom
   */
  loadRom(rom) {
    this.ram.set(rom, 0x0100);
  }

  /**
   * Install a sorted address -> label map for fault symbolication.
   * @param {Map<number, string>} symbols
   */
  setSymbols(symbols) {
    this.symbols = symbols;
  }

  /**
   * Nearest known symbol at or before addr, with offset.
   * @param {number} addr
   * @returns {string | undefined}
   */
  symbolicate(addr) {
    if (!this.symbols) return undefined;
    let bestAddr = -1;
    let bestName = "";
    for (const [start, name] of this.symbols) {
      if (start <= addr && start > bestAddr) {
        bestAddr = start;
        bestName = name;
      }
    }
    if (bestAddr < 0) return undefined;
    const off = addr - bestAddr;
    return off ? `${bestName}+0x${off.toString(16)}` : bestName;
  }

  /**
   * Device input: read one byte from a device port.
   * @param {number} addr - full device address 0x00..0xff
   * @returns {number}
   */
  dei(addr) {
    const page = this.devices.get(addr & 0xf0);
    if (page?.dei) return page.dei(addr & 0x0f) & 0xff;
    return this.dev[addr];
  }

  /**
   * Device output: write one byte to a device port.
   * @param {number} addr
   * @param {number} val
   */
  deo(addr, val) {
    this.dev[addr] = val & 0xff;
    const page = this.devices.get(addr & 0xf0);
    page?.deo?.(addr & 0x0f, val & 0xff);
  }

  /**
   * Execute from addr until BRK, System/state halt, a stack fault, or the
   * cycle budget runs out. Stack pointers are restored to their entry
   * values on a clean BRK, matching the reference Uxn core, so vectors
   * are stack-balanced by construction.
   *
   * Once the ROM has halted itself through System/state, further vectors
   * are ignored — unless ignoreHalt is set (uxn2 console-input
   * semantics: vectors keep firing after a tool halts, and the pending
   * exit code survives until the ROM writes a new one).
   * @param {number} addr
   * @param {number} [maxCycles] - default 1_000_000 per vector call
   * @param {{ignoreHalt?: boolean}} [options]
   * @returns {UxnRunResult | UxnTrap}
   */
  evalVector(addr, maxCycles = 1_000_000, options = {}) {
    if (!addr || (this.exitRequest >= 0 && !options.ignoreHalt)) {
      return {
        ok: true,
        cycleCount: this.cycleCount,
        pc: addr & MASK16,
        wst: stackHex(this.wst, this.wstPtr),
        rst: stackHex(this.rst, this.rstPtr),
      };
    }
    const entryWst = this.wstPtr;
    const entryRst = this.rstPtr;
    // Re-arm the System/wst|rst port view at the vector boundary (79K stock:
    // DEI reads the entry depth for the whole vector; DEO rewinds update only
    // this view, never the live stacks).
    this.wstPort = entryWst;
    this.rstPort = entryRst;
    let pc = addr & MASK16;
    const pendingExit = this.exitRequest;
    this.exitRequest = -1;
    try {
      for (;;) {
        if (this.trace) this.trace(pc, this.ram[pc], this.wstPtr, this.rstPtr);
        if (++this.cycleCount > maxCycles) {
          throw new UxnFault(
            "CYCLE_LIMIT",
            (pc - 1) & MASK16,
            this.ram[(pc - 1) & MASK16],
          );
        }
        const instr = this.ram[pc];
        this.pcAtFault = pc;
        this.opAtFault = instr;
        pc = (pc + 1) & MASK16;
        const opcode = instr & 0x1f;
        const bs = (instr & 0x20) !== 0;
        const keep = (instr & 0x80) !== 0;
        const wstActive = (instr & 0x40) === 0;
        /** Stack select: 0 = working, 1 = return. */
        const src = wstActive ? 0 : 1;
        const dst = wstActive ? 1 : 0;

        if (opcode === 0) {
          // Specials: BRK, JCI, JMI, JSI, LIT, LIT2, LITr, LIT2r
          switch (instr & 0xe0) {
            case 0x00: {
              // BRK
              this.wstPtr = entryWst;
              this.rstPtr = entryRst;
              // Mirror stock: the port-visible pointer is the restored global.
              this.wstPort = this.wstPtr;
              this.rstPort = this.rstPtr;
              return {
                ok: true,
                cycleCount: this.cycleCount,
                pc,
                wst: stackHex(this.wst, this.wstPtr),
                rst: stackHex(this.rst, this.rstPtr),
              };
            }
            case 0x20: {
              // JCI
              const cond = this.popV(src, 1);
              if (cond) pc = (pc + this.read16(pc) + 2) & MASK16;
              else pc = (pc + 2) & MASK16;
              break;
            }
            case 0x40: {
              // JMI
              pc = (pc + this.read16(pc) + 2) & MASK16;
              break;
            }
            case 0x60: {
              // JSI
              this.pushV(1, 2, (pc + 2) & MASK16);
              pc = (pc + this.read16(pc) + 2) & MASK16;
              break;
            }
            case 0x80: {
              // LIT
              this.pushV(src, 1, this.ram[pc]);
              pc = (pc + 1) & MASK16;
              break;
            }
            case 0xa0: {
              // LIT2
              this.pushV(src, 2, this.read16(pc));
              pc = (pc + 2) & MASK16;
              break;
            }
            case 0xc0: {
              // LITr
              this.pushV(src, 1, this.ram[pc]);
              pc = (pc + 1) & MASK16;
              break;
            }
            case 0xe0: {
              // LIT2r
              this.pushV(src, 2, this.read16(pc));
              pc = (pc + 2) & MASK16;
              break;
            }
          }
        } else {
          pc = this.execute(opcode, bs, keep, src, dst, pc);
        }
        if (this.exitRequest >= 0) {
          return {
            ok: true,
            exitCode: this.exitRequest,
            cycleCount: this.cycleCount,
            pc,
            wst: stackHex(this.wst, this.wstPtr),
            rst: stackHex(this.rst, this.rstPtr),
          };
        }
      }
    } catch (err) {
      if (err instanceof UxnFault) {
        /** @type {UxnTrap} */
        const trap = {
          ok: false,
          fault: err.fault,
          pc: err.pc,
          opcode: err.opcode,
          wst: stackHex(this.wst, this.wstPtr),
          rst: stackHex(this.rst, this.rstPtr),
          cycleCount: this.cycleCount,
        };
        const sym = this.symbolicate(err.pc);
        if (sym) trap.symbol = sym;
        return trap;
      }
      throw err;
    } finally {
      // A forced vector that does not write System/state leaves the
      // pending exit code untouched, like uxn2's bare dev[0x0f].
      if (this.exitRequest < 0 && pendingExit >= 0) {
        this.exitRequest = pendingExit;
      }
    }
  }

  /**
   * Read a 16-bit big-endian value from RAM.
   * @param {number} addr
   */
  read16(addr) {
    return (this.ram[addr & MASK16] << 8) | this.ram[(addr + 1) & MASK16];
  }

  /**
   * Pop a value (1 or 2 bytes) off a stack.
   * @param {0 | 1} stk - 0 = working, 1 = return
   * @param {1 | 2} size
   * @returns {number}
   */
  popV(stk, size) {
    const ptr = stk === 0 ? this.wstPtr : this.rstPtr;
    if (this.strict && ptr < size) {
      throw new UxnFault(
        stk === 0 ? "WST_UNDERFLOW" : "RST_UNDERFLOW",
        this.pcAtFault,
        this.opAtFault,
      );
    }
    const stack = stk === 0 ? this.wst : this.rst;
    const val =
      size === 2
        ? (stack[(ptr - 2) & 0xff] << 8) | stack[(ptr - 1) & 0xff]
        : stack[(ptr - 1) & 0xff];
    const next = (ptr - size) & 0xff;
    if (stk === 0) this.wstPtr = next;
    else this.rstPtr = next;
    return val;
  }

  /**
   * Peek a value without consuming it (keep mode and operand reads).
   * @param {0 | 1} stk
   * @param {1 | 2} size
   * @param {number} back - bytes back from the top (1 = top)
   */
  peekV(stk, size, back) {
    const ptr = stk === 0 ? this.wstPtr : this.rstPtr;
    if (this.strict && ptr < back + size - 1) {
      throw new UxnFault(
        stk === 0 ? "WST_UNDERFLOW" : "RST_UNDERFLOW",
        this.pcAtFault,
        this.opAtFault,
      );
    }
    const stack = stk === 0 ? this.wst : this.rst;
    return size === 2
      ? (stack[(ptr - back - 1) & 0xff] << 8) | stack[(ptr - back) & 0xff]
      : stack[(ptr - back) & 0xff];
  }

  /**
   * Push a value onto a stack. Stacks hold at most 255 bytes; a push
   * beyond that raises an overflow fault instead of wrapping.
   * @param {0 | 1} stk
   * @param {1 | 2} size
   * @param {number} val
   */
  pushV(stk, size, val) {
    const ptr = stk === 0 ? this.wstPtr : this.rstPtr;
    if (this.strict && ptr + size > 0xff) {
      throw new UxnFault(
        stk === 0 ? "WST_OVERFLOW" : "RST_OVERFLOW",
        this.pcAtFault,
        this.opAtFault,
      );
    }
    const stack = stk === 0 ? this.wst : this.rst;
    if (size === 2) {
      stack[ptr & 0xff] = (val >> 8) & 0xff;
      stack[(ptr + 1) & 0xff] = val & 0xff;
    } else {
      stack[ptr & 0xff] = val & 0xff;
    }
    const next = (ptr + size) & 0xff;
    if (stk === 0) this.wstPtr = next;
    else this.rstPtr = next;
  }

  /**
   * Jump helper: short mode is absolute, byte mode is signed relative.
   * @param {boolean} bs
   * @param {number} operand
   * @param {number} pc - pc after the operand was popped
   * @returns {number} new pc
   */
  jump(bs, operand, pc) {
    return bs ? operand & MASK16 : (pc + ((operand << 24) >> 24)) & MASK16;
  }

  /**
   * Bytes the given opcode consumes off the active stack (non-keep).
   * @param {number} opcode
   * @param {boolean} bs
   * @returns {number}
   */
  consumedBytes(opcode, bs) {
    const s = bs ? 2 : 1;
    switch (opcode) {
      case 0x0d:
        return s + 1; // JCN: addr + cond8
      case 0x11:
        return 1 + s; // STZ: addr8 + val
      case 0x13:
        return 1 + s; // STR
      case 0x15:
        return 2 + s; // STA
      case 0x17:
        return 1 + s; // DEO
      case 0x1f:
        return 1 + s; // SFT
      default: {
        const unit = OP_CONSUMED[opcode];
        return unit < 0 ? -unit * s : unit;
      }
    }
  }

  /**
   * Execute one ALU/memory/IO opcode.
   * @param {number} opcode - instr & 0x1f
   * @param {boolean} bs - short mode
   * @param {boolean} keep - keep mode
   * @param {0 | 1} src - active stack
   * @param {0 | 1} dst - opposite stack
   * @param {number} pc - pc after the opcode byte
   * @returns {number} next pc
   */
  execute(opcode, bs, keep, src, dst, pc) {
    const size = bs ? 2 : 1;
    const mask = bs ? 0xffff : 0xff;
    /** @type {number} */
    let a = 0;
    /** @type {number} */
    let b = 0;
    /** @type {number} */
    let c = 0;

    // Read operands (top-down) without consuming.
    switch (opcode) {
      case 0x01: // INC
      case 0x02: // POP
      case 0x03: // NIP
      case 0x06: // DUP
      case 0x0c: {
        // JMP
        // Benign idiom: a top-level vector entered directly (no JSI
        // return address) may end in JMP2r; the reference VM wraps
        // the empty-rst pop to stack[0xfe..ff] and jumps there.
        // When the landing byte is a BRK this is a clean halt, not
        // a leak — reproduce it instead of faulting.
        if (bs && src === 1 && this.rstPtr === 0) {
          const wrapped = (this.rst[0xfe] << 8) | this.rst[0xff];
          if (this.ram[wrapped & MASK16] === 0x00) return wrapped & MASK16;
          throw new UxnFault("RST_UNDERFLOW", this.pcAtFault, this.opAtFault);
        }
        a = this.peekV(src, size, 1);
        break;
      }
      case 0x0e: // JSR
      case 0x0f: // STH
        a = this.peekV(src, size, 1);
        break;
      case 0x04: // SWP
      case 0x07: // OVR
      case 0x08: // EQU
      case 0x09: // NEQ
      case 0x0a: // GTH
      case 0x0b: // LTH
      case 0x18: // ADD
      case 0x19: // SUB
      case 0x1a: // MUL
      case 0x1b: // DIV
      case 0x1c: // AND
      case 0x1d: // ORA
      case 0x1e: // EOR
        a = this.peekV(src, size, 1);
        b = this.peekV(src, size, size + 1);
        break;
      case 0x05: // ROT
        a = this.peekV(src, size, 1);
        b = this.peekV(src, size, size + 1);
        c = this.peekV(src, size, 2 * size + 1);
        break;
      case 0x0d: // JCN: addr (sized) on top, condition byte below
        a = this.peekV(src, size, 1);
        b = this.peekV(src, 1, size + 1);
        break;
      case 0x10: // LDZ
      case 0x12: // LDR
      case 0x16: // DEI
        a = this.peekV(src, 1, 1);
        break;
      case 0x11: // STZ
      case 0x13: // STR
      case 0x17: // DEO
        a = this.peekV(src, 1, 1);
        b = this.peekV(src, size, 2);
        break;
      case 0x14: // LDA
        a = this.peekV(src, 2, 1);
        break;
      case 0x15: // STA
        a = this.peekV(src, 2, 1);
        b = this.peekV(src, size, 3);
        break;
      case 0x1f: // SFT
        a = this.peekV(src, 1, 1);
        b = this.peekV(src, size, 2);
        break;
    }
    if (!keep) {
      const n = this.consumedBytes(opcode, bs);
      if (src === 0) this.wstPtr -= n;
      else this.rstPtr -= n;
    }

    switch (opcode) {
      case 0x01: // INC
        this.pushV(src, size, (a + 1) & mask);
        break;
      case 0x02: // POP
        break;
      case 0x03: // NIP
        this.pushV(src, size, a);
        break;
      case 0x04: // SWP
        this.pushV(src, size, a);
        this.pushV(src, size, b);
        break;
      case 0x05: // ROT
        this.pushV(src, size, b);
        this.pushV(src, size, a);
        this.pushV(src, size, c);
        break;
      case 0x06: // DUP
        this.pushV(src, size, a);
        this.pushV(src, size, a);
        break;
      case 0x07: // OVR
        this.pushV(src, size, b);
        this.pushV(src, size, a);
        this.pushV(src, size, b);
        break;
      case 0x08: // EQU
        this.pushV(src, 1, b === a ? 1 : 0);
        break;
      case 0x09: // NEQ
        this.pushV(src, 1, b !== a ? 1 : 0);
        break;
      case 0x0a: // GTH
        this.pushV(src, 1, b > a ? 1 : 0);
        break;
      case 0x0b: // LTH
        this.pushV(src, 1, b < a ? 1 : 0);
        break;
      case 0x0c: {
        // JMP
        return this.jump(bs, a, pc);
      }
      case 0x0d: {
        // JCN
        if (b) return this.jump(bs, a, pc);
        break;
      }
      case 0x0e: {
        // JSR: return address always to the opposite stack
        this.pushV(dst, 2, pc);
        return this.jump(bs, a, pc);
      }
      case 0x0f: // STH
        this.pushV(dst, size, a);
        break;
      case 0x10: {
        // LDZ (zero-page addressing wraps at 8 bits)
        const val = bs
          ? (this.ram[a] << 8) | this.ram[(a + 1) & 0xff]
          : this.ram[a];
        this.pushV(src, size, val);
        break;
      }
      case 0x11: {
        // STZ (zero-page addressing wraps at 8 bits)
        if (bs) {
          this.ram[a] = (b >> 8) & 0xff;
          this.ram[(a + 1) & 0xff] = b & 0xff;
        } else {
          this.ram[a] = b & 0xff;
        }
        break;
      }
      case 0x12: {
        // LDR
        const addr = (pc + ((a << 24) >> 24)) & MASK16;
        const val = bs ? this.read16(addr) : this.ram[addr];
        this.pushV(src, size, val);
        break;
      }
      case 0x13: {
        // STR
        const addr = (pc + ((a << 24) >> 24)) & MASK16;
        if (bs) {
          this.ram[addr] = (b >> 8) & 0xff;
          this.ram[(addr + 1) & MASK16] = b & 0xff;
        } else {
          this.ram[addr] = b & 0xff;
        }
        break;
      }
      case 0x14: {
        // LDA
        const val = bs ? this.read16(a & MASK16) : this.ram[a & MASK16];
        this.pushV(src, size, val);
        break;
      }
      case 0x15: {
        // STA
        if (bs) {
          this.ram[a & MASK16] = (b >> 8) & 0xff;
          this.ram[(a + 1) & MASK16] = b & 0xff;
        } else {
          this.ram[a & MASK16] = b & 0xff;
        }
        break;
      }
      case 0x16: {
        // DEI
        const hi = this.dei(a);
        const val = bs ? (hi << 8) | this.dei((a + 1) & 0xff) : hi;
        this.pushV(src, size, val);
        break;
      }
      case 0x17: {
        // DEO
        if (bs) {
          this.deo(a, (b >> 8) & 0xff);
          this.deo((a + 1) & 0xff, b & 0xff);
        } else {
          this.deo(a, b & 0xff);
        }
        break;
      }
      case 0x18:
        this.pushV(src, size, (b + a) & mask);
        break;
      case 0x19:
        this.pushV(src, size, (b - a) & mask);
        break;
      case 0x1a:
        this.pushV(src, size, (b * a) & mask);
        break;
      case 0x1b:
        this.pushV(src, size, a === 0 ? 0 : Math.trunc(b / a) & mask);
        break;
      case 0x1c:
        this.pushV(src, size, b & a & mask);
        break;
      case 0x1d:
        this.pushV(src, size, (b | a) & mask);
        break;
      case 0x1e:
        this.pushV(src, size, (b ^ a) & mask);
        break;
      case 0x1f: {
        // SFT
        const val = ((b >>> (a & 0x0f)) << (a >> 4)) & mask;
        this.pushV(src, size, val);
        break;
      }
    }
    return pc;
  }
}
