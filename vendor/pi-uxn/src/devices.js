// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Pluggable 16-port Varvara device bus and the Stage 1 standard devices:
 * System (0x00), Console (0x10), Screen (0x20), Controller (0x80),
 * Mouse (0x90), File1/File2 (0xa0/0xb0), Datetime (0xc0) and the
 * reserved AgentTest device (0xd0). Pages 0x30-0x70 and 0xe0-0xf0 stay
 * passive memory-backed ports so host bridges can attach later via
 * `uxn.attachDevice()`.
 */
import { Uxn } from "./cpu.js";
import { ScreenDevice } from "./screen.js";
import { FileDevice } from "./file.js";
import { AgentTestDevice } from "./agent-device.js";

/**
 * @typedef {Object} MachineOptions
 * @property {string} [workDir] - sandbox root for the File devices
 * @property {number} [width=320]
 * @property {number} [height=240]
 * @property {boolean} [lockSize=false] - refuse Screen width/height writes
 * @property {number} [fixedTimestamp] - deterministic Datetime (ms since epoch)
 * @property {boolean} [strict=true] - fault on stack underflow/overflow instead of wrapping
 * @property {boolean} [agent=true] - attach the reserved AgentTest device
 *   (0xd0); set false for stock-emulator console-protocol parity, where
 *   nothing answers the 0xd1 probe (machine.agent is then null)
 */

/**
 * System device (0x00): expansion ops, the System/wst|rst port view
 * (79K stock: frozen at vector entry; rewind DEO never touches the live
 * stacks), metadata, theme RGB, debug snapshots, halt/state.
 */
export class SystemDevice {
  /** @param {Uxn} uxn */
  constructor(uxn) {
    this.name = "System";
    this.uxn = uxn;
    /** @type {Array<{wst: string, rst: string, zeroPage: string}>} */
    this.debugSnapshots = [];
    /** @type {number} */
    this.metadataAddr = 0;
    /** @type {Array<number>} 6 raw RGB bytes (ports 0x08-0x0d) */
    this.rgb = [0, 0, 0, 0, 0, 0];
    /** @type {((rgb: number[]) => void) | null} */
    this.onPalette = null;
  }

  /**
   * @param {number} port
   * @returns {number}
   */
  dei(port) {
    const uxn = this.uxn;
    if (port === 0x04) return uxn.wstPort;
    if (port === 0x05) return uxn.rstPort;
    return uxn.dev[port];
  }

  /**
   * @param {number} port
   * @param {number} val
   */
  deo(port, val) {
    const uxn = this.uxn;
    const ram = uxn.ram;
    switch (port) {
      case 0x03: {
        // expansion* record trigger (DEO2 writes 0x02 then 0x03)
        const exp = (uxn.dev[0x02] << 8) | uxn.dev[0x03];
        this.runExpansion(exp);
        break;
      }
      case 0x04: // wst port view: visible to DEI only; the live stacks and
        // the BRK restore are unaffected (79K stock semantics)
        uxn.wstPort = val;
        break;
      case 0x05: // rst port view, same deal
        uxn.rstPort = val;
        break;
      case 0x06:
        this.metadataAddr = (val << 8) | uxn.dev[0x07];
        break;
      case 0x07:
        this.metadataAddr = (uxn.dev[0x06] << 8) | val;
        break;
      case 0x08:
      case 0x09:
      case 0x0a:
      case 0x0b:
      case 0x0c:
      case 0x0d:
        this.rgb[port - 0x08] = val;
        this.onPalette?.(this.rgb);
        break;
      case 0x0e: {
        // debug: capture stack + zero-page snapshot
        const zp = [];
        for (let i = 0; i < 0x20; i++)
          zp.push(ram[i].toString(16).padStart(2, "0"));
        this.debugSnapshots.push({
          wst: dumpBytes(uxn.wst, uxn.wstPtr),
          rst: dumpBytes(uxn.rst, uxn.rstPtr),
          zeroPage: zp.join(" "),
        });
        break;
      }
      case 0x0f: // state: non-zero halts the machine
        if (val !== 0) uxn.exitRequest = val & 0x7f;
        break;
    }
  }

  /**
   * Run a System/expansion operation record at `exp` in RAM.
   * Layout (Varvara, per the wiki and reference cores): op byte, then
   *   fill  0x00: length* bank* addr* value*  (bank* = 16-bit page number)
   *   cpyl  0x01: length* src bank* src addr* dst bank* dst addr*
   *   cpyr  0x02: same as cpyl, copied last byte first.
   * @param {number} exp
   */
  runExpansion(exp) {
    const ram = this.uxn.ram;
    const cmd = ram[exp];
    const bankBase = (/** @type {number} */ b) => (b % 16) * 0x10000;
    const peek16 = (/** @type {number} */ a) => (ram[a] << 8) | ram[a + 1];
    const length = peek16(exp + 1);
    const bank = peek16(exp + 3);
    const addr = peek16(exp + 5);
    if (cmd === 0x00) {
      // fill
      const value = ram[exp + 7];
      const max = 0x10000 - addr;
      const len = Math.min(length, max);
      ram.fill(value, bankBase(bank) + addr, bankBase(bank) + addr + len);
    } else if (cmd === 0x01 || cmd === 0x02) {
      // cpyl / cpyr
      const dstBank = peek16(exp + 7);
      const dstAddr = peek16(exp + 9);
      const srcLen = Math.min(length, 0x10000 - addr);
      const dstLen = Math.min(length, 0x10000 - dstAddr);
      const len = Math.min(srcLen, dstLen);
      const src = bankBase(bank) + addr;
      const dst = bankBase(dstBank) + dstAddr;
      if (cmd === 0x01) {
        for (let i = 0; i < len; i++) ram[dst + i] = ram[src + i];
      } else {
        for (let i = len - 1; i >= 0; i--) ram[dst + i] = ram[src + i];
      }
    }
  }

  /** @returns {number} raw System/state byte, 0 while running */
  get state() {
    return this.uxn.exitRequest < 0 ? 0 : this.uxn.exitRequest | 0x80;
  }
}

/**
 * Hex dump of the last `n` bytes of a stack.
 * @param {Uint8Array} stack
 * @param {number} ptr
 */
function dumpBytes(stack, ptr) {
  const parts = [];
  for (let i = 0; i < ptr; i++)
    parts.push(stack[i].toString(16).padStart(2, "0"));
  return parts.join(" ");
}

/**
 * Console device (0x10): vector-driven input, buffered stdout/stderr.
 */
export class ConsoleDevice {
  /** @param {Uxn} uxn */
  constructor(uxn) {
    this.name = "Console";
    this.uxn = uxn;
    /** @type {number[]} */
    this.stdout = [];
    /** @type {number[]} */
    this.stderr = [];
    /** @type {Array<{bytes: number[], type: number}>} */
    this.queue = [];
  }

  /** @param {number} port */
  dei(port) {
    return this.uxn.dev[0x10 + port];
  }

  /**
   * @param {number} port
   * @param {number} val
   */
  deo(port, val) {
    if (port === 0x08) this.stdout.push(val);
    else if (port === 0x09) this.stderr.push(val);
  }

  get vector() {
    return (this.uxn.dev[0x10] << 8) | this.uxn.dev[0x11];
  }

  /**
   * Feed input bytes to the ROM through the Console vector, one byte at
   * a time, the way uxncli does for arguments and stdin.
   * @param {number[] | string} bytes
   * @param {0x01 | 0x02 | 0x03 | 0x04} type - 1 stdin, 2 argument, 3 spacer, 4 arg-end
   * @param {number} [maxCycles=16_000_000] per-byte vector cycle budget — real
   *   ROM work like a lines-rebuild over a 40 KB buffer legitimately exceeds
   *   the 1M default, and a swallowed cycle-limit trap leaves the machine
   *   mid-routine and masquerades as a stack leak
   * @returns {{cycleCount: number}}
   */
  sendInput(bytes, type, maxCycles = 16_000_000) {
    const list =
      typeof bytes === "string"
        ? [...bytes].map((c) => c.charCodeAt(0))
        : bytes;
    let cycles = 0;
    for (const byte of list) {
      this.uxn.dev[0x12] = byte & 0xff;
      this.uxn.dev[0x17] = type;
      const res = this.uxn.evalVector(this.vector, maxCycles);
      cycles += res.cycleCount;
      if (this.uxn.exitRequest >= 0) break;
    }
    return { cycleCount: cycles };
  }

  /** @returns {{stdout: string, stderr: string}} */
  drainOutput() {
    const dec = new TextDecoder();
    const out = dec.decode(new Uint8Array(this.stdout));
    const err = dec.decode(new Uint8Array(this.stderr));
    this.stdout = [];
    this.stderr = [];
    return { stdout: out, stderr: err };
  }
}

/**
 * Controller device (0x80): button bitmask + one-shot key byte.
 */
export class ControllerDevice {
  /** @param {Uxn} uxn */
  constructor(uxn) {
    this.name = "Controller";
    this.uxn = uxn;
  }

  /** @param {number} port */
  dei(port) {
    return this.uxn.dev[0x80 + port];
  }

  get vector() {
    return (this.uxn.dev[0x80] << 8) | this.uxn.dev[0x81];
  }

  /**
   * Press a character key (with optional held modifier buttons),
   * run the vector, then clear the key byte as the Varvara spec requires.
   * @param {string} char
   * @param {number} [buttons]
   */
  pressKey(char, buttons = 0) {
    const code = char.codePointAt(0) ?? 0;
    if (code > 0xff) return;
    this.uxn.dev[0x82] = buttons & 0xff;
    this.uxn.dev[0x83] = code & 0xff;
    this.uxn.evalVector(this.vector);
    this.uxn.dev[0x83] = 0;
  }

  /**
   * Press/release a button combination and run the vector.
   * @param {number} buttons
   */
  pressButtons(buttons) {
    this.uxn.dev[0x82] = buttons & 0xff;
    this.uxn.dev[0x83] = 0;
    this.uxn.evalVector(this.vector);
  }
}

/**
 * Mouse device (0x90).
 */
export class MouseDevice {
  /** @param {Uxn} uxn */
  constructor(uxn) {
    this.name = "Mouse";
    this.uxn = uxn;
  }

  /** @param {number} port */
  dei(port) {
    return this.uxn.dev[0x90 + port];
  }

  get vector() {
    return (this.uxn.dev[0x90] << 8) | this.uxn.dev[0x91];
  }

  /**
   * Move the pointer and/or change button state, then run the vector.
   * @param {number} x
   * @param {number} y
   * @param {number} [state]
   */
  move(x, y, state = undefined) {
    const dev = this.uxn.dev;
    dev[0x92] = (x >> 8) & 0xff;
    dev[0x93] = x & 0xff;
    dev[0x94] = (y >> 8) & 0xff;
    dev[0x95] = y & 0xff;
    if (state !== undefined) dev[0x96] = state & 0xff;
    this.uxn.evalVector(this.vector);
  }

  /**
   * Scroll and run the vector; deltas are cleared afterwards.
   * @param {number} dx
   * @param {number} dy
   */
  scroll(dx, dy) {
    const dev = this.uxn.dev;
    const set = (/** @type {number} */ port, /** @type {number} */ v) => {
      const u = v < 0 ? v + 0x10000 : v;
      dev[port] = (u >> 8) & 0xff;
      dev[port + 1] = u & 0xff;
    };
    set(0x9a, dx);
    set(0x9c, dy);
    this.uxn.evalVector(this.vector);
    dev[0x9a] = 0;
    dev[0x9b] = 0;
    dev[0x9c] = 0;
    dev[0x9d] = 0;
  }
}

/**
 * Datetime device (0xc0) with a deterministic injectable clock.
 */
export class DatetimeDevice {
  /**
   * @param {Uxn} uxn
   * @param {number} [fixedTimestamp] - ms since epoch; defaults to Date.now()
   */
  constructor(uxn, fixedTimestamp) {
    this.name = "Datetime";
    this.uxn = uxn;
    this.fixedTimestamp = fixedTimestamp;
  }

  /** @returns {Date} */
  now() {
    return new Date(this.fixedTimestamp ?? Date.now());
  }

  /** @param {number} port */
  dei(port) {
    const d = this.now();
    switch (port) {
      case 0x00:
        return Math.floor(d.getFullYear() / 256) & 0xff;
      case 0x01:
        return d.getFullYear() & 0xff;
      case 0x02:
        return d.getMonth();
      case 0x03:
        return d.getDate();
      case 0x04:
        return d.getHours();
      case 0x05:
        return d.getMinutes();
      case 0x06:
        return d.getSeconds();
      case 0x07:
        return d.getDay();
      case 0x08: {
        const doty = dayOfYear(d);
        return Math.floor(doty / 256) & 0xff;
      }
      case 0x09:
        return dayOfYear(d) & 0xff;
      case 0x0a: {
        const yearStart = new Date(d.getFullYear(), 0, 1);
        const jan = yearStart.getTimezoneOffset();
        return d.getTimezoneOffset() < jan ? 1 : 0;
      }
      default:
        return this.uxn.dev[0xc0 + port];
    }
  }
}

/**
 * @param {Date} d
 * @returns {number}
 */
function dayOfYear(d) {
  const start = Date.UTC(d.getFullYear(), 0, 0);
  const current = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.floor((current - start) / 86400000) - 1;
}

/**
 * Boot a headless Varvara machine with the Stage 1 devices attached.
 * @param {MachineOptions} [options]
 */
export function createMachine(options = {}) {
  const uxn = new Uxn({ strict: options.strict !== false });
  const width = options.width ?? 320;
  const height = options.height ?? 240;
  const system = new SystemDevice(uxn);
  const consoleDevice = new ConsoleDevice(uxn);
  const screen = new ScreenDevice(uxn, {
    width,
    height,
    lockSize: options.lockSize ?? false,
  });
  const controller = new ControllerDevice(uxn);
  const mouse = new MouseDevice(uxn);
  const workDir = options.workDir ?? ".";
  const file1 = new FileDevice(uxn, workDir, 0xa0);
  const file2 = new FileDevice(uxn, workDir, 0xb0);
  const datetime = new DatetimeDevice(uxn, options.fixedTimestamp);
  // The reserved AgentTest device is harness-only; stock emulators have
  // nothing at 0xd0, so console-protocol parity runs can omit it.
  const agent = options.agent === false ? null : new AgentTestDevice(uxn);

  uxn.attachDevice(0x00, system);
  uxn.attachDevice(0x10, consoleDevice);
  uxn.attachDevice(0x20, screen);
  uxn.attachDevice(0x80, controller);
  uxn.attachDevice(0x90, mouse);
  uxn.attachDevice(0xa0, file1);
  uxn.attachDevice(0xb0, file2);
  uxn.attachDevice(0xc0, datetime);
  if (agent) uxn.attachDevice(0xd0, agent);

  system.onPalette = (rgb) => screen.setPalette(rgb);

  /**
   * Reset machine state and load a ROM.
   * @param {Uint8Array} rom
   */
  function loadRom(rom) {
    uxn.reset();
    uxn.loadRom(rom);
  }

  return {
    uxn,
    system,
    console: consoleDevice,
    screen,
    controller,
    mouse,
    file1,
    file2,
    datetime,
    agent,
    loadRom,
  };
}
