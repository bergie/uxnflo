// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Stage 1 assembler: wraps the external `uxnasm` binary and parses the
 * generated .sym symbol file. Designed behind an async `assemble()`
 * contract so a pure-JS assembler can replace it in Stage 2 with zero
 * API changes.
 */
import { assembleTal } from "./uxntal.js";
import { createMachine } from "./devices.js";
import { runCliRom } from "./clitool.js";
import { findToolchainRom } from "./roms.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const execFileP = promisify(execFile);

/**
 * @typedef {Object} AssembleError
 * @property {string} file
 * @property {number} line
 * @property {string} message
 */

/**
 * @typedef {Object} AssembleResult
 * @property {boolean} ok
 * @property {string} [romPath]
 * @property {number} [romBytes]
 * @property {Map<number, string>} [symbols] - address -> label
 * @property {string[]} [warnings] - silent-truncation class (js engine only)
 * @property {import('./memmap.js').LayoutEntry[]} [layout] - label/pad layout (js engine only)
 * @property {AssembleError[]} errors
 * @property {string} [stderr]
 * @property {string} [stdout]
 */

/**
 * Locate a usable uxnasm binary: explicit option, PI_UXN_UXNASM env,
 * then PATH.
 * @param {string} [explicit]
 * @returns {string | null}
 */
export function findUxnasm(explicit) {
  const candidates = [explicit, process.env.PI_UXN_UXNASM, "uxnasm"];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.includes(path.sep)) {
      const abs = path.resolve(candidate);
      try {
        fs.accessSync(abs, fs.constants.X_OK);
        return abs;
      } catch {
        continue;
      }
    }
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!dir) continue;
      try {
        const full = path.join(dir, candidate);
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        continue;
      }
    }
  }
  return null;
}

/**
 * Parse a uxnasm .sym file: for each label, a big-endian 16-bit address
 * followed by the NUL-terminated label name.
 * @param {Buffer} data
 * @returns {Map<number, string>}
 */
export function parseSym(data) {
  /** @type {Map<number, string>} */
  const symbols = new Map();
  let i = 0;
  while (i + 3 <= data.length) {
    const addr = (data[i] << 8) | data[i + 1];
    i += 2;
    let end = i;
    while (end < data.length && data[end] !== 0) end++;
    const name = data.subarray(i, end).toString("utf8");
    if (name) {
      // First label at an address wins; sublabels refine it later.
      if (!symbols.has(addr)) symbols.set(addr, name);
    }
    i = end + 1;
  }
  return symbols;
}

/**
 * Parse uxnasm's diagnostics into structured errors. The newer uxnasm
 * prints `Message: detail, /path/file.tal:LINE`; older builds print
 * `Message: detail` without a location.
 * @param {string} stderr
 * @param {string} entryPath
 * @returns {AssembleError[]}
 */
export function parseAssemblerErrors(stderr, entryPath) {
  /** @type {AssembleError[]} */
  const errors = [];
  for (const raw of stderr.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("--")) continue;
    const match = /^(.*?),?\s*(.+?\.tal):(\d+)$/.exec(line);
    if (match) {
      errors.push({
        file: match[2],
        line: Number(match[3]),
        message: match[1],
      });
    } else {
      errors.push({ file: entryPath, line: 0, message: line });
    }
  }
  return errors;
}

/**
 * Parse drifblim's diagnostics (`Message: detail in scope:LINE`) into
 * structured errors; lines without a location fall back to the entry
 * file with line 0. drifblim reports everything through Console/error,
 * including its success line ("Assembled out.rom in N bytes."), which
 * is skipped here.
 * @param {string} stderr
 * @param {string} entryPath
 * @returns {AssembleError[]}
 */
export function parseDrifblimErrors(stderr, entryPath) {
  /** @type {AssembleError[]} */
  const errors = [];
  for (const raw of stderr.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("Assembled ")) continue;
    const match = /^(.*?) in ([^:]+):(\d+)$/.exec(line);
    if (match) {
      errors.push({
        file: entryPath,
        line: Number(match[3]),
        message: `${match[1]} (${match[2]})`,
      });
    } else {
      errors.push({ file: entryPath, line: 0, message: line });
    }
  }
  return errors;
}

/**
 * Assemble a .tal file. Default engine is the built-in pure-JS assembler
 * (no toolchain needed); `engine: 'uxnasm'` delegates to the external
 * binary; `engine: 'drifblim'` runs the vendored upstream drifblim ROM
 * on the built-in VM. All produce the same result shape and, for
 * well-formed input, equivalent ROM and .sym output.
 * @param {string} entryPath
 * @param {{engine?: 'js' | 'uxnasm' | 'drifblim', uxnasmPath?: string, outPath?: string, maxCycles?: number, allowRewind?: boolean}} [options]
 * @returns {Promise<AssembleResult>}
 */
export async function assemble(entryPath, options = {}) {
  const engine = options.engine ?? "js";
  // The default output path is unique per call: two engines comparing
  // their outputs in one process must never share a file (the js engine
  // would silently overwrite the other engine's result before the
  // caller reads it back).
  const romPath =
    options.outPath ??
    path.join(
      os.tmpdir(),
      `pi-uxn-${path.basename(entryPath, ".tal")}-${engine}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.rom`,
    );
  if (engine === "js") {
    const result = assembleTal(entryPath, {
      romPath,
      symPath: romPath + ".sym",
      allowRewind: options.allowRewind ?? false,
    });
    if (!result.ok) return { ok: false, errors: result.errors };
    return {
      ok: true,
      romPath,
      romBytes: result.romBytes,
      symbols: result.symbols,
      warnings: result.warnings,
      layout: result.layout,
      errors: [],
    };
  }
  if (engine === "drifblim") {
    return assembleWithDrifblim(entryPath, romPath, options.maxCycles);
  }
  const assembler = findUxnasm(options.uxnasmPath);
  if (!assembler) {
    return {
      ok: false,
      errors: [
        {
          file: entryPath,
          line: 0,
          message:
            "uxnasm not found: install the Uxn toolchain or set PI_UXN_UXNASM",
        },
      ],
    };
  }
  const absEntry = path.resolve(entryPath);
  /** @type {AssembleError[]} */
  let errors = [];
  try {
    await execFileP(assembler, [absEntry, romPath], {
      cwd: path.dirname(absEntry),
    });
  } catch (err) {
    const e = /** @type {{stdout?: string, stderr?: string, code?: number}} */ (
      err
    );
    // The newer uxnasm reports errors on stdout; older ones on stderr.
    const output = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
    errors = parseAssemblerErrors(output, entryPath);
    return { ok: false, errors, stderr: output };
  }
  const symPath = romPath + ".sym";
  const rom = fs.readFileSync(romPath);
  const symbols = fs.existsSync(symPath)
    ? parseSym(fs.readFileSync(symPath))
    : new Map();
  return { ok: true, romPath, romBytes: rom.length, symbols, errors };
}

/**
 * Assemble with the vendored drifblim ROM on the built-in VM. The ROM
 * reads the source and writes the .rom/.sym pair through the File
 * device sandbox rooted at the entry file's directory (so ~include
 * paths resolve like drifblim does upstream: relative to the working
 * directory, not the including file), and the outputs are then moved to
 * the requested romPath.
 * @param {string} entryPath
 * @param {string} romPath - destination for the assembled ROM
 * @param {number} [maxCycles]
 * @returns {AssembleResult}
 */
function assembleWithDrifblim(entryPath, romPath, maxCycles) {
  const romFile = findToolchainRom("drifblim");
  if (!romFile) {
    return {
      ok: false,
      errors: [
        {
          file: entryPath,
          line: 0,
          message:
            "drifblim.rom not vendored: run npm run update-roms or set PI_UXN_ROMS_DIR",
        },
      ],
    };
  }
  const absEntry = path.resolve(entryPath);
  const workDir = path.dirname(absEntry);
  const outName = `pi-uxn-drifblim-${process.pid}-${Date.now()}.rom`;
  const produced = path.join(workDir, outName);
  const symProduced = `${produced}.sym`;
  const machine = createMachine({ workDir, strict: false });
  const result = runCliRom(
    machine,
    new Uint8Array(fs.readFileSync(romFile)),
    [path.basename(absEntry), outName],
    { maxCycles },
  );
  if (!result.ok) {
    cleanup(produced, symProduced);
    return {
      ok: false,
      errors: [
        {
          file: entryPath,
          line: 0,
          message: result.fault
            ? `drifblim fault: ${result.fault.fault}`
            : "drifblim run failed",
        },
      ],
      stderr: result.stderr,
    };
  }
  if (!fs.existsSync(produced)) {
    cleanup(produced, symProduced);
    const errors = parseDrifblimErrors(result.stderr, entryPath);
    return {
      ok: false,
      errors:
        errors.length > 0
          ? errors
          : [{ file: entryPath, line: 0, message: "assembly produced no ROM" }],
      stderr: result.stderr,
    };
  }
  // Drifblim's emit loop writes the byte at head/boundary (one past the
  // assembled rom, i.e. 0x00) before its exit compare fires, so it always
  // appends one trailing 0x00 to the file — under uxncli and this VM
  // alike. Strip it when the reported size confirms the extra byte, so
  // the engine's output stays byte-identical with the js/uxnasm engines.
  const reported = /in (\d+) bytes/.exec(`${result.stdout}\n${result.stderr}`);
  const produced0 = fs.readFileSync(produced);
  if (
    reported &&
    produced0.length === Number(reported[1]) + 1 &&
    produced0[produced0.length - 1] === 0x00
  ) {
    fs.truncateSync(produced, Number(reported[1]));
  }
  const symFinal = `${romPath}.sym`;
  moveTo(produced, romPath);
  if (fs.existsSync(symProduced)) moveTo(symProduced, symFinal);
  const rom = fs.readFileSync(romPath);
  const symbols = fs.existsSync(symFinal)
    ? parseSym(fs.readFileSync(symFinal))
    : new Map();
  return {
    ok: true,
    romPath,
    romBytes: rom.length,
    symbols,
    errors: parseDrifblimErrors(result.stderr, entryPath),
    stdout: result.stdout,
    stderr: result.stderr || undefined,
  };
}

/** @param {string[]} files */
function cleanup(...files) {
  for (const file of files) {
    try {
      fs.unlinkSync(file);
    } catch {
      /* nothing to clean */
    }
  }
}

/**
 * Move a file, falling back to copy+unlink across filesystems.
 * @param {string} from
 * @param {string} to
 */
function moveTo(from, to) {
  try {
    fs.renameSync(from, to);
  } catch {
    fs.copyFileSync(from, to);
    fs.unlinkSync(from);
  }
}
