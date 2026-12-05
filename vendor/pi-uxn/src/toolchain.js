// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Upstream linter ROMs run on the built-in VM: uxnlin (pattern
 * linter/optimizer) and uxnbal (stack effect validator).
 *
 * The ROMs report plain text on Console/error (0x19):
 *   - uxnlin: `-- {pattern} "{suggestion}", in {scope}, at {file}:{line}`
 *     followed by `Linted {file} with {N} tokens, {M} warnings.`
 *   - uxnbal: `-- {issue}` lines and/or
 *     `Balanced {file} with {P}/{T} validated, {D} definitions, {W} warnings.`
 * Both halt through System/state when done.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createMachine } from "./devices.js";
import { runCliRom } from "./clitool.js";
import { findToolchainRom } from "./roms.js";

/**
 * @typedef {Object} UxnlinWarning
 * @property {string} text - pattern tokens and suggestion,
 *   e.g. `POP POP "POP2"`
 * @property {string} scope - routine scope the warning was found in
 * @property {string} file
 * @property {number} line
 */

/**
 * @typedef {Object} UxnlinSummary
 * @property {string} file
 * @property {number} tokens
 * @property {number} warnings
 */

/**
 * @typedef {Object} UxnlinResult
 * @property {boolean} available - the vendored uxnlin.rom was found
 * @property {boolean} ok - ran clean (no warnings, no fault)
 * @property {UxnlinWarning[]} warnings
 * @property {UxnlinSummary | null} summary
 * @property {{fault: string, symbol?: string} | null} fault
 * @property {number} cycles
 * @property {string} stdout
 */

/**
 * @typedef {Object} UxnbalSummary
 * @property {string} file
 * @property {number} validated
 * @property {number} total
 * @property {number} definitions
 * @property {number} warnings
 */

/**
 * @typedef {Object} UxnbalResult
 * @property {boolean} available - the vendored uxnbal.rom was found
 * @property {boolean} ok - ran clean (no issues, no fault)
 * @property {string[]} issues - `--`-prefixed diagnostics, e.g.
 *   `Imbalance: @main <rst>(+2) in BRK`
 * @property {UxnbalSummary | null} summary
 * @property {{fault: string, symbol?: string} | null} fault
 * @property {number} cycles
 * @property {string} stderr
 */

const UXNLIN_WARNING = /^-- (.+), in (.+), at (.+):(\d+)$/;
const UXNLIN_SUMMARY = /^Linted (.+) with (\d+) tokens, (\d+) warnings\.$/;
const UXNBAL_SUMMARY =
  /^Balanced (.+) with (\d+)\/(\d+) validated, (\d+) definitions, (\d+) warnings\.$/;
const UXNBAL_ISSUE = /^-- (.+)$/;
const UXNBAL_ERROR = /^error: (.+)$/;
const UXNBAL_INCOMPLETE = /^Incomplete evaluation\.?$/;

/**
 * Parse uxnlin's warning and summary lines.
 * @param {string} output
 * @returns {{warnings: UxnlinWarning[], summary: UxnlinSummary | null, unknown: string[]}}
 */
export function parseUxnlinOutput(output) {
  /** @type {UxnlinWarning[]} */
  const warnings = [];
  /** @type {UxnlinSummary | null} */
  let summary = null;
  /** @type {string[]} */
  const unknown = [];
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const warn = UXNLIN_WARNING.exec(line);
    if (warn) {
      warnings.push({
        text: warn[1],
        scope: warn[2],
        file: warn[3],
        line: Number(warn[4]),
      });
      continue;
    }
    const sum = UXNLIN_SUMMARY.exec(line);
    if (sum) {
      summary = {
        file: sum[1],
        tokens: Number(sum[2]),
        warnings: Number(sum[3]),
      };
      continue;
    }
    unknown.push(line);
  }
  return { warnings, summary, unknown };
}

/**
 * Parse uxnbal's issue and summary lines.
 * @param {string} output
 * @returns {{issues: string[], summary: UxnbalSummary | null, unknown: string[]}}
 */
export function parseUxnbalOutput(output) {
  /** @type {string[]} */
  const issues = [];
  /** @type {UxnbalSummary | null} */
  let summary = null;
  /** @type {string[]} */
  const unknown = [];
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const sum = UXNBAL_SUMMARY.exec(line);
    if (sum) {
      summary = {
        file: sum[1],
        validated: Number(sum[2]),
        total: Number(sum[3]),
        definitions: Number(sum[4]),
        warnings: Number(sum[5]),
      };
      continue;
    }
    const issue = UXNBAL_ISSUE.exec(line);
    if (issue) {
      issues.push(issue[1]);
      continue;
    }
    const error = UXNBAL_ERROR.exec(line);
    if (error) {
      issues.push(error[1]);
      continue;
    }
    if (UXNBAL_INCOMPLETE.test(line)) {
      issues.push(line);
      continue;
    }
    unknown.push(line);
  }
  // Anything unrecognized counts as an issue rather than being dropped.
  issues.push(...unknown);
  return { issues, summary, unknown };
}

/**
 * @param {string} romName
 * @param {string | undefined} explicit
 * @returns {{romPath: string, romBytes: Uint8Array} | null}
 */
function loadToolRom(romName, explicit) {
  const romPath = findToolchainRom(romName, explicit);
  if (!romPath) return null;
  return { romPath, romBytes: new Uint8Array(fs.readFileSync(romPath)) };
}

/** @param {{fault: string, symbol?: string} | null} fault */
function faultSummary(fault) {
  return fault ? { fault: fault.fault, symbol: fault.symbol } : null;
}

/**
 * @param {string} entryPath
 * @param {{romPath?: string, maxCycles?: number}} [options]
 * @returns {UxnlinResult}
 */
export function runUxnlin(entryPath, options = {}) {
  const tool = loadToolRom("uxnlin", options.romPath);
  const absEntry = path.resolve(entryPath);
  const workDir = path.dirname(absEntry);
  if (!tool) {
    return unavailableResult();
  }
  const machine = createMachine({ workDir, strict: false });
  const result = runCliRom(machine, tool.romBytes, [path.basename(absEntry)], {
    maxCycles: options.maxCycles,
  });
  // uxnlin reports through Console/write (0x18), unlike uxnbal which
  // uses Console/error (0x19).
  const parsed = parseUxnlinOutput(result.stdout);
  return {
    available: true,
    ok: result.ok && parsed.warnings.length === 0,
    warnings: parsed.warnings,
    summary: parsed.summary,
    fault: result.ok ? null : faultSummary(result.fault),
    cycles: result.cycles,
    stdout: result.stdout,
  };
}

/**
 * @param {string} entryPath
 * @param {{romPath?: string, maxCycles?: number}} [options]
 * @returns {UxnbalResult}
 */
export function runUxnbal(entryPath, options = {}) {
  const tool = loadToolRom("uxnbal", options.romPath);
  const absEntry = path.resolve(entryPath);
  const workDir = path.dirname(absEntry);
  if (!tool) {
    return unavailableResult();
  }
  const machine = createMachine({ workDir, strict: false });
  const result = runCliRom(machine, tool.romBytes, [path.basename(absEntry)], {
    maxCycles: options.maxCycles,
  });
  const parsed = parseUxnbalOutput(result.stderr);
  return {
    available: true,
    ok: result.ok && parsed.issues.length === 0,
    issues: parsed.issues,
    summary: parsed.summary,
    fault: result.ok ? null : faultSummary(result.fault),
    cycles: result.cycles,
    stderr: result.stderr,
  };
}

/**
 * Shared shape for "ROM not vendored" results so callers can degrade
 * gracefully.
 * @returns {UxnlinResult & UxnbalResult}
 */
function unavailableResult() {
  return {
    available: false,
    ok: false,
    warnings: [],
    issues: [],
    summary: null,
    fault: null,
    cycles: 0,
    stdout: "",
    stderr: "",
  };
}
