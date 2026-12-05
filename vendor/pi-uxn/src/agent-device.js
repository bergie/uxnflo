// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Reserved 0xd0 AgentTest device: zero-overhead TAP event logging,
 * automatic subroutine stack-leak detection and memory snapshots,
 * without polluting the Console (0x10) streams.
 *
 * Port map (offsets within the 0xd0 page):
 *   0x00/0x01 plan*        declare expected TAP test count
 *   0x02     assert        pop WST top; non-zero = ok, zero = not ok
 *   0x03     stack_mark    push (wst, rst) depths onto a shadow stack
 *   0x04     stack_check   verify depths (+ signed WST delta in the byte)
 *   0x06/0x07 msg*         address of the null-terminated label string
 *   0x08/0x09 snap_addr*   snapshot start address
 *   0x0a/0x0b snap_len*    snapshot length (1..256); write triggers capture
 *   0x0f     done          finalize TAP run and halt the VM
 */

/**
 * @typedef {Object} AgentEvent
 * @property {'plan' | 'ok' | 'not-ok' | 'stack-leak' | 'snapshot' | 'done'} type
 * @property {number} [count]
 * @property {string} [message]
 * @property {number} [pc]
 * @property {string} [symbol]
 * @property {string} [wst]
 * @property {string} [rst]
 * @property {number} [expectedWst]
 * @property {number} [actualWst]
 * @property {number} [expectedRst]
 * @property {number} [actualRst]
 * @property {string} [hex]
 * @property {number} [passed]
 * @property {number} [failed]
 */

export class AgentTestDevice {
  /** @param {import('./cpu.js').Uxn} uxn */
  constructor(uxn) {
    this.name = "AgentTest";
    this.uxn = uxn;
    /** @type {AgentEvent[]} */
    this.events = [];
    /** @type {number} */
    this.plan = 0;
    /** @type {number} */
    this.passed = 0;
    /** @type {number} */
    this.failed = 0;
    /** @type {boolean} */
    this.done = false;
    /** @type {Array<[number, number]>} */
    this.shadow = [];
    /** @type {number} */
    this.msgAddr = 0;
    /** @type {number} */
    this.snapAddr = 0;
    this.reset();
  }

  reset() {
    /** @type {AgentEvent[]} */
    this.events = [];
    this.plan = 0;
    this.passed = 0;
    this.failed = 0;
    this.done = false;
    /** @type {Array<[number, number]>} */
    this.shadow = [];
    this.msgAddr = 0;
    this.snapAddr = 0;
  }

  /** Probe port: lets tap.tal detect this device (DEI 0xd1 == 0xd0). */
  /** @param {number} port */
  dei(port) {
    if (port === 0x01) return 0xd0;
    return this.uxn.dev[0xd0 + port];
  }

  /**
   * @param {number} port
   * @param {number} val
   */
  deo(port, val) {
    const uxn = this.uxn;
    const dev = uxn.dev;
    const peek16 = (/** @type {number} */ p) =>
      (dev[0xd0 + p] << 8) | dev[0xd0 + p + 1];
    switch (port) {
      case 0x01: // plan* (DEO2 low byte completes the write)
        this.plan = peek16(0x00);
        this.events.push({ type: "plan", count: this.plan });
        break;
      case 0x02: {
        // assert: the written byte is the flag (DEO pops its
        // operands before handlers run, so the flag travels in val)
        if (val) {
          this.passed++;
          this.events.push({ type: "ok", message: this.readMsg() });
        } else {
          this.failed++;
          this.events.push({
            type: "not-ok",
            message: this.readMsg(),
            pc: uxn.pcAtFault,
            symbol: uxn.symbolicate(uxn.pcAtFault),
            wst: hexTail(uxn.wst, uxn.wstPtr),
            rst: hexTail(uxn.rst, uxn.rstPtr),
          });
        }
        break;
      }
      case 0x03: // stack_mark
        this.shadow.push([uxn.wstPtr, uxn.rstPtr]);
        break;
      case 0x04: {
        // stack_check (byte value = signed WST delta)
        const expected = this.shadow.pop();
        if (!expected) {
          this.failed++;
          this.events.push({
            type: "stack-leak",
            message: this.readMsg() + " (stack_check without mark)",
          });
          break;
        }
        const delta = (val << 24) >> 24;
        const expectedWst = expected[0] + delta;
        const expectedRst = expected[1];
        if (uxn.wstPtr !== expectedWst || uxn.rstPtr !== expectedRst) {
          this.failed++;
          this.events.push({
            type: "stack-leak",
            message: this.readMsg(),
            expectedWst,
            actualWst: uxn.wstPtr,
            expectedRst,
            actualRst: uxn.rstPtr,
          });
        } else {
          this.passed++;
          this.events.push({
            type: "ok",
            message: this.readMsg() || "stack check",
          });
        }
        break;
      }
      case 0x07: // msg* (DEO2)
        this.msgAddr = peek16(0x06);
        break;
      case 0x08: // snap_addr* handled on 0x09 half
        break;
      case 0x09:
        this.snapAddr = peek16(0x08);
        break;
      case 0x0b: {
        // snap_len* (DEO2): write triggers the snapshot
        const len = Math.min(256, Math.max(1, peek16(0x0a)));
        const bytes = [];
        for (let i = 0; i < len; i++)
          bytes.push(uxn.ram[(this.snapAddr + i) & 0xffff]);
        this.events.push({ type: "snapshot", hex: hexDump(bytes) });
        break;
      }
      case 0x0f: {
        // done
        this.done = true;
        const total = this.passed + this.failed;
        const ok = this.failed === 0 && (this.plan === 0 || total >= this.plan);
        this.events.push({
          type: "done",
          passed: this.passed,
          failed: this.failed,
        });
        uxn.exitRequest = ok ? 0x00 : 0x01;
        break;
      }
    }
  }

  /**
   * Read the null-terminated label string at msgAddr.
   * @returns {string}
   */
  readMsg() {
    if (!this.msgAddr) return "";
    const ram = this.uxn.ram;
    /** @type {number[]} */
    const bytes = [];
    for (let i = 0; i < 256; i++) {
      const byte = ram[(this.msgAddr + i) & 0xffff];
      if (byte === 0) break;
      bytes.push(byte);
    }
    return Buffer.from(bytes).toString("utf8");
  }
}

/**
 * @param {Uint8Array} stack
 * @param {number} ptr
 */
function hexTail(stack, ptr) {
  const parts = [];
  for (let i = 0; i < ptr; i++)
    parts.push(stack[i].toString(16).padStart(2, "0"));
  return parts.join(" ");
}

/**
 * @param {number[]} bytes
 */
function hexDump(bytes) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const slice = bytes.slice(i, i + 16);
    const hex = slice.map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const ascii = slice
      .map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "."))
      .join("");
    lines.push(
      `${i.toString(16).padStart(4, "0")}  ${hex.padEnd(47)}  ${ascii}`,
    );
  }
  return lines.join("\n");
}
