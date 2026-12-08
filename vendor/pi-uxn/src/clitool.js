// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Headless driver for upstream Varvara console tool ROMs (drifblim,
 * uxnbal, uxnlin), following the uxn2 CLI protocol:
 *
 *   - Console/type (0x17) is set to 1 before the first eval when
 *     arguments will follow, so tool ROMs skip usage/interactive modes;
 *   - argument characters arrive via the Console vector with type 0x2,
 *     '\n' separators with type 0x3, and the final '\n' with type 0x4;
 *   - tool output arrives via Console/write (0x18) and Console/error
 *     (0x19); the tool halts itself through System/state (0x0f).
 */
import { createMachine } from "./devices.js";

/** Default cycle budget for a full tool run (they stream files
 * character by character, so real work easily exceeds uxn_test's
 * per-vector budget). */
export const DEFAULT_TOOL_MAX_CYCLES = 50_000_000;

/**
 * @typedef {Object} CliRomResult
 * @property {boolean} ok - boot and every vector evaluated without fault
 * @property {{fault: string, symbol?: string, wst?: string, rst?: string} | null} fault
 * @property {number} exitCode - System/state halt code (0 when still running)
 * @property {string} stdout
 * @property {string} stderr
 * @property {number} cycles
 */

/**
 * Boot a console tool ROM and feed CLI arguments through the Console
 * vector, exactly the way uxncli/uxn2 do.
 * @param {ReturnType<typeof createMachine>} machine
 * @param {Uint8Array} romBytes
 * @param {string[]} args
 * @param {{maxCycles?: number}} [options]
 * @returns {CliRomResult}
 */
export function runCliRom(machine, romBytes, args, options = {}) {
  const maxCycles = options.maxCycles ?? DEFAULT_TOOL_MAX_CYCLES;
  machine.loadRom(romBytes);
  // Upstream system_boot(): Console/type = has_args before the first
  // eval, mirroring uxn2.c's system_boot(argv[i], argc > i + 1).
  machine.uxn.dev[0x17] = args.length > 0 ? 1 : 0;
  let cycles = 0;
  /** @type {CliRomResult["fault"]} */
  let fault = null;
  let ok = true;
  const boot = machine.uxn.evalVector(0x0100, maxCycles);
  cycles += boot.cycleCount;
  if (!boot.ok) {
    ok = false;
    fault = /** @type {CliRomResult["fault"]} */ (boot);
  } else if (machine.console.vector) {
    // uxn2.c main(): every argument is delivered unconditionally — even
    // if the tool halts itself (System/state) mid-stream, the remaining
    // Console vectors still fire; dev[0x0f] is only checked after the
    // whole argument loop. Each byte sets Console/read and Console/type
    // before evaluating the vector, exactly like console_input().
    for (let i = 0; i < args.length; i++) {
      const text = `${args[i]}\n`;
      const final = i === args.length - 1;
      for (let j = 0; j < text.length; j++) {
        const isDelim = j === text.length - 1;
        machine.uxn.dev[0x12] = text.charCodeAt(j) & 0xff;
        machine.uxn.dev[0x17] = isDelim ? (final ? 0x4 : 0x3) : 0x2;
        const res = machine.uxn.evalVector(machine.console.vector, maxCycles, {
          ignoreHalt: true,
        });
        cycles += res.cycleCount;
      }
    }
  }
  const { stdout, stderr } = machine.console.drainOutput();
  const exitRequest = machine.uxn.exitRequest;
  return {
    ok,
    fault,
    exitCode: exitRequest < 0 ? 0 : exitRequest & 0x7f,
    stdout,
    stderr,
    cycles,
  };
}

/**
 * Prepare a headless machine rooted at a directory, for console tool
 * runs that read/write files relative to it.
 * @param {string} workDir
 * @returns {ReturnType<typeof createMachine>}
 */
export function createToolMachine(workDir) {
  return createMachine({ workDir, strict: false, agent: false });
}
