// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Headless runner glue shared by the uxn_test and uxn_ui_sim tools:
 * lint -> assemble -> boot -> collect AgentTest (0xd0) events and
 * Console TAP lines -> structured, token-compact summaries.
 */
import { assemble } from "./assembler.js";
import { lint } from "./linter.js";
import { createMachine } from "./devices.js";
import { fnv1a64 } from "./screen.js";
import { inspectRom } from "./inspector.js";
import { DEFAULT_TOOL_MAX_CYCLES } from "./clitool.js";

/**
 * @typedef {Object} TestSummary
 * @property {boolean} ok
 * @property {string} [lintBlock] - fatal lint errors, when present
 * @property {number} [assertions]
 * @property {number} [stackLeaks]
 * @property {number} [cycles]
 * @property {Array<string>} [snapshots]
 * @property {string} [failure] - human-readable failure block
 * @property {string} [stdout]
 * @property {string} [stderr]
 */

/**
 * Run the static lint pass and return fatal errors, if any.
 * @param {string} entryPath
 * @param {{mode?: 'app' | 'lib'}} [options]
 * @returns {Promise<{fatal: boolean, report: string, violations: number, files: number, routines: number}>}
 */
export async function lintPass(entryPath, options = {}) {
  const result = await lint(entryPath, options);
  const violations = result.violations;
  const errors = violations.filter((v) => v.severity === "error");
  const report = violations
    .map((v) => `${v.file}:${v.line} [${v.rule}] ${v.message}`)
    .join("\n");
  return {
    fatal: errors.length > 0,
    report,
    violations: violations.length,
    files: result.files,
    routines: result.routines,
  };
}

/**
 * Parse TAP lines from console stdout.
 * @param {string} out
 * @returns {{planned: number, passed: number, failed: number, diags: string[]}}
 */
export function parseTap(out) {
  let planned = 0;
  let passed = 0;
  let failed = 0;
  /** @type {string[]} */
  const diags = [];
  for (const raw of out.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (/^1\.\.(\d+)/.test(line)) {
      planned = Number(/1\.\.(\d+)/.exec(line)?.[1]);
    } else if (line.startsWith("not ok")) {
      failed++;
    } else if (line.startsWith("ok ")) {
      passed++;
    } else if (line.startsWith("#")) {
      diags.push(line);
    }
  }
  return { planned, passed, failed, diags };
}

/**
 * Build the AgentTest TAP view of the 0xd0 event log.
 * @param {import('./agent-device.js').AgentEvent[]} events
 */
function tapFromAgent(events) {
  const lines = [];
  let n = 0;
  for (const ev of events) {
    switch (ev.type) {
      case "plan":
        if (ev.count) lines.push(`1..${ev.count}`);
        break;
      case "ok":
        n++;
        lines.push(`ok ${n} - ${ev.message ?? ""}`);
        break;
      case "not-ok":
        n++;
        lines.push(`not ok ${n} - ${ev.message ?? ""}`);
        break;
      case "stack-leak":
        n++;
        lines.push(`not ok ${n} - ${ev.message ?? "stack leak"}`);
        break;
      case "snapshot":
        lines.push(`# snapshot:\n# ${ev.hex?.replace(/\n/g, "\n# ")}`);
        break;
    }
  }
  return lines;
}

/**
 * Run a test ROM headlessly.
 * @param {string} entryPath
 * @param {{workDir?: string, maxCycles?: number, uxnasmPath?: string, strict?: boolean, mode?: 'app' | 'lib'}} [options]
 * @returns {Promise<TestSummary>}
 */
export async function runTests(entryPath, options = {}) {
  const lintResult = await lintPass(entryPath, options);
  if (lintResult.fatal) {
    return {
      ok: false,
      lintBlock: lintResult.report,
    };
  }
  const asm = await assemble(entryPath, { uxnasmPath: options.uxnasmPath });
  if (!asm.ok || !asm.romPath || !asm.symbols) {
    return {
      ok: false,
      lintBlock: lintResult.report || undefined,
      failure:
        "assembly failed:\n" +
        (asm.errors ?? [])
          .map((e) => `${e.file}:${e.line} ${e.message}`)
          .join("\n"),
    };
  }
  const machine = createMachine({
    workDir: options.workDir ?? ".",
    strict: options.strict !== false,
  });
  // created with the default options, so the AgentTest device is attached
  const agent = /** @type {NonNullable<typeof machine.agent>} */ (
    machine.agent
  );
  machine.uxn.setSymbols(asm.symbols);
  const rom = (await import("node:fs")).readFileSync(asm.romPath);
  machine.loadRom(new Uint8Array(rom));
  const result = machine.uxn.evalVector(0x0100, options.maxCycles ?? 1_000_000);
  const { stdout, stderr } = machine.console.drainOutput();

  /** @type {TestSummary} */
  const summary = {
    ok: result.ok && (!("exitCode" in result) || result.exitCode === 0),
    cycles: result.cycleCount,
    stdout: stdout || undefined,
    stderr: stderr || undefined,
  };

  const tapLines = tapFromAgent(agent.events);
  const agentTap = parseTap(tapLines.join("\n"));
  // Console/write (0x18) TAP lines count too: a ROM may emit plain TAP
  // (1..N, ok, not ok, # diag) without using the AgentTest device.
  const consoleTap = parseTap(stdout);
  const passed = agentTap.passed + consoleTap.passed;
  const failed = agentTap.failed + consoleTap.failed;
  summary.assertions = passed + failed;
  summary.stackLeaks = agent.events.filter(
    (e) => e.type === "stack-leak",
  ).length;
  const snaps = agent.events
    .filter((e) => e.type === "snapshot")
    .map((e) => `# ${e.hex?.replace(/\n/g, "\n# ")}`);
  if (snaps.length) summary.snapshots = snaps;

  if (!result.ok) {
    const trap = /** @type {import('./cpu.js').UxnTrap} */ (result);
    summary.ok = false;
    summary.failure = [
      `fault: ${trap.fault} at 0x${trap.pc.toString(16).padStart(4, "0")} (opcode 0x${trap.opcode.toString(16).padStart(2, "0")})`,
      trap.symbol ? `symbol: ${trap.symbol}` : "",
      `WST: ${trap.wst}`,
      `RST: ${trap.rst}`,
      `zero page: ${nonZeroZeroPage(machine.uxn)}`,
    ]
      .filter(Boolean)
      .join("\n");
  } else if (
    summary.stackLeaks > 0 ||
    failed > 0 ||
    ("exitCode" in result && result.exitCode !== 0)
  ) {
    summary.ok = false;
    const failLines = [
      ...tapLines.filter((l) => l.startsWith("not ok")),
      ...stdout
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.startsWith("not ok")),
    ];
    summary.failure =
      [
        failLines.length ? "failing assertions:\n" + failLines.join("\n") : "",
        summary.stackLeaks ? `${summary.stackLeaks} stack leaks detected` : "",
        "exitCode" in result && result.exitCode !== 0
          ? `exit code ${result.exitCode}`
          : "",
      ]
        .filter(Boolean)
        .join("\n") || "test run reported failure";
  }

  if (lintResult.violations > 0) {
    summary.lintBlock = lintResult.report;
  }
  return summary;
}

/**
 * @param {import('./cpu.js').Uxn} uxn
 * @returns {string}
 */
function nonZeroZeroPage(uxn) {
  const parts = [];
  for (let i = 0; i < 0x40; i++) {
    if (uxn.ram[i] !== 0)
      parts.push(
        `${i.toString(16).padStart(2, "0")}:${uxn.ram[i].toString(16).padStart(2, "0")}`,
      );
  }
  return parts.join(" ") || "(all zero)";
}

/**
 * @typedef {Object} UiSimEvent
 * @property {'key' | 'mouse' | 'resize' | 'frames'} type
 * @property {string} [char]
 * @property {number} [key]
 * @property {number} [button]
 * @property {number} [x]
 * @property {number} [y]
 * @property {number} [state]
 * @property {number} [width]
 * @property {number} [height]
 * @property {number} [count]
 */

/**
 * @typedef {Object} UiSimResult
 * @property {boolean} ok
 * @property {string} [failure]
 * @property {string[]} [grid] - one string per 8px row of cells
 * @property {number} [idleDrawOps]
 * @property {number} [cycles]
 * @property {{name?: string, fields: number, actualWidth: number, actualHeight: number}} [meta]
 * @property {string[]} [metaWarnings] - metadata validation errors and warnings
 * @property {number} [pngBytes]
 * @property {number} [ppmBytes]
 */

/**
 * Run a screen ROM through scripted events and return a cell grid.
 * @param {string} entryPath
 * @param {{width?: number, height?: number, lockSize?: boolean, events?: UiSimEvent[], fontSymbol?: string, pngOutPath?: string, ppmOutPath?: string, workDir?: string, maxCycles?: number, uxnasmPath?: string, themeHex?: string, monochrome?: boolean, mode?: 'app' | 'lib'}} options
 * @returns {Promise<UiSimResult>}
 */
export async function uiSim(entryPath, options = {}) {
  const asm = await assemble(entryPath, { uxnasmPath: options.uxnasmPath });
  if (!asm.ok || !asm.romPath || !asm.symbols) {
    return {
      ok: false,
      failure:
        "assembly failed:\n" +
        (asm.errors ?? [])
          .map((e) => `${e.file}:${e.line} ${e.message}`)
          .join("\n"),
    };
  }
  const machine = createMachine({
    workDir: options.workDir ?? ".",
    width: options.width ?? 320,
    height: options.height ?? 240,
    lockSize: options.lockSize ?? true,
  });
  // created with the default options, so the AgentTest device is attached
  const agent = /** @type {NonNullable<typeof machine.agent>} */ (
    machine.agent
  );
  machine.uxn.setSymbols(asm.symbols);
  const rom = (await import("node:fs")).readFileSync(asm.romPath);
  machine.loadRom(new Uint8Array(rom));

  // Metadata summary from the static ROM: name (first @meta line),
  // field count and validation warnings, per the Varvara metadata
  // format (wiki.xxiivv.com/site/metadata).
  const romInfo = inspectRom(asm.romPath);

  const maxCycles = options.maxCycles ?? 1_000_000;
  const boot = machine.uxn.evalVector(0x0100, maxCycles);
  if (!boot.ok) {
    return {
      ok: false,
      failure: describeTrap(/** @type {import('./cpu.js').UxnTrap} */ (boot)),
    };
  }

  // Initial screen draw (first frame after reset)
  const screenVector = (machine.uxn.dev[0x20] << 8) | machine.uxn.dev[0x21];
  if (screenVector) machine.uxn.evalVector(screenVector, maxCycles);

  // Replay events
  for (const ev of options.events ?? []) {
    if (machine.uxn.exitRequest >= 0) break;
    switch (ev.type) {
      case "key": {
        const buttons = ev.button ?? 0;
        if (ev.char !== undefined)
          machine.controller.pressKey(ev.char, buttons);
        else if (ev.key !== undefined) {
          machine.uxn.dev[0x83] = ev.key & 0xff;
          machine.uxn.dev[0x82] = buttons & 0xff;
          machine.uxn.evalVector(machine.controller.vector, maxCycles);
          machine.uxn.dev[0x83] = 0;
        }
        break;
      }
      case "mouse":
        machine.mouse.move(ev.x ?? 0, ev.y ?? 0, ev.state);
        break;
      case "resize": {
        const width = ev.width ?? 0;
        const height = ev.height ?? 0;
        machine.uxn.dev[0x22] = (width >> 8) & 0xff;
        machine.uxn.dev[0x23] = width & 0xff;
        machine.uxn.dev[0x24] = (height >> 8) & 0xff;
        machine.uxn.dev[0x25] = height & 0xff;
        machine.screen.deo(0x03, width & 0xff);
        machine.screen.deo(0x05, height & 0xff);
        break;
      }
      case "frames": {
        const sv = (machine.uxn.dev[0x20] << 8) | machine.uxn.dev[0x21];
        for (let i = 0; i < (ev.count ?? 1); i++) {
          if (machine.uxn.exitRequest >= 0) break;
          if (sv) machine.uxn.evalVector(sv, maxCycles);
        }
        break;
      }
    }
  }

  // Three idle frames for the no-redraw-when-idle check
  machine.screen.dirtyPixelCount = 0;
  machine.screen.drawOpsCount = 0;
  const idleVector = (machine.uxn.dev[0x20] << 8) | machine.uxn.dev[0x21];
  for (let i = 0; i < 3 && machine.uxn.exitRequest < 0; i++) {
    if (idleVector) machine.uxn.evalVector(idleVector, maxCycles);
  }
  const idleDrawOps = machine.screen.drawOpsCount;

  // Glyph discovery for the text grid
  const glyphMap = discoverGlyphs(machine, asm.symbols, options.fontSymbol);
  const grid = machine.screen.dumpCellGrid(glyphMap);

  /** @type {UiSimResult} */
  const out = {
    ok: machine.uxn.exitRequest < 0 || machine.uxn.exitRequest === 0,
    grid,
    idleDrawOps,
    cycles: boot.cycleCount,
    meta: {
      name: romInfo.lines?.[0],
      fields: romInfo.fields?.length ?? 0,
      actualWidth: machine.screen.width,
      actualHeight: machine.screen.height,
    },
  };
  const metaIssues = [
    .../** @type {string[]} */ (romInfo.validation.errors),
    ...romInfo.validation.warnings,
  ];
  if (metaIssues.length > 0) out.metaWarnings = metaIssues;
  if (machine.uxn.exitRequest > 0) {
    out.failure = `ROM exited with code ${machine.uxn.exitRequest}`;
    out.ok = false;
  }
  if (options.pngOutPath) {
    const fs = await import("node:fs");
    const png = machine.screen.toPngBuffer(
      options.monochrome ? "monochrome" : "theme",
      options.themeHex,
    );
    fs.writeFileSync(options.pngOutPath, png);
    out.pngBytes = png.length;
  }
  if (options.ppmOutPath) {
    const fs = await import("node:fs");
    const ppm = machine.screen.toPpmBuffer(
      options.monochrome ? "monochrome" : "theme",
      options.themeHex,
    );
    fs.writeFileSync(options.ppmOutPath, ppm);
    out.ppmBytes = ppm.length;
  }
  return out;
}

/**
 * @param {import('./cpu.js').UxnTrap} trap
 * @returns {string}
 */
function describeTrap(trap) {
  return [
    `fault: ${trap.fault} at 0x${trap.pc.toString(16).padStart(4, "0")} (opcode 0x${trap.opcode.toString(16).padStart(2, "0")})`,
    trap.symbol ? `symbol: ${trap.symbol}` : "",
    `WST: ${trap.wst}`,
    `RST: ${trap.rst}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * @param {ReturnType<typeof createMachine>} machine
 * @returns {string}
 */
function formatDevicePage(machine) {
  const names = {
    0x00: "System",
    0x10: "Console",
    0x20: "Screen",
    0x80: "Controller",
    0x90: "Mouse",
    0xa0: "File1",
    0xb0: "File2",
    0xc0: "Datetime",
    0xd0: "AgentTest",
  };
  const lines = [];
  for (let page = 0; page <= 0xf0; page += 0x10) {
    /** @type {string[]} */
    const ports = [];
    for (let p = 0; p < 0x10; p++) {
      const val = machine.uxn.dev[page + p];
      if (val !== 0)
        ports.push(
          `${p.toString(16).padStart(2, "0")}=${val.toString(16).padStart(2, "0")}`,
        );
    }
    if (ports.length > 0) {
      const label =
        names[/** @type {keyof typeof names} */ (page)] ??
        `page ${page.toString(16).padStart(2, "0")}`;
      lines.push(
        `${label} (${page.toString(16).padStart(2, "0")}): ${ports.join(" ")}`,
      );
    }
  }
  return lines.join("\n") || "(all device ports zero)";
}

/**
 * Dump live RAM regions. Entries are `0xADDR[:len]` or `@name[:len]`
 * (len in bytes, default 16). Symbol names resolve against the loaded
 * .sym map, exact match first, then sublabel suffix after '/'. This
 * reads live RAM (memory addresses, not ROM file offsets — the image
 * loads at 0x0100).
 * @param {ReturnType<typeof createMachine>} machine
 * @param {Map<number, string> | null} symbols
 * @param {string[]} entries
 * @returns {string[]}
 */
function dumpMemoryRegions(machine, symbols, entries) {
  const ram = machine.uxn.ram;
  /** @type {string[]} */
  const out = [];
  for (const entry of entries) {
    const match = /^@?([^:]+)(?::(\d+))?$/.exec(entry.trim());
    if (!match) {
      out.push(`${entry}: unparseable (use 0xADDR[:len] or @name[:len])`);
      continue;
    }
    const len = match[2] ? Number(match[2]) : 16;
    let addr = -1;
    let label = "";
    if (/^0x[0-9a-f]+$/i.test(match[1])) {
      addr = parseInt(match[1], 16) & 0xffff;
      const sym = symbols?.get(addr);
      label = sym ? ` (${sym})` : "";
    } else if (symbols) {
      const name = match[1];
      for (const [a, n] of symbols) {
        if (n === name || n.endsWith("/" + name)) {
          addr = a;
          label = ` (${n})`;
          break;
        }
      }
      if (addr < 0) {
        out.push(`${entry}: symbol not found`);
        continue;
      }
    } else {
      out.push(`${entry}: no symbol table (assemble from .tal or ship a .sym)`);
      continue;
    }
    /** @type {string[]} */
    const bytes = [];
    for (let i = 0; i < len; i++) {
      bytes.push(ram[(addr + i) & 0xffff].toString(16).padStart(2, "0"));
    }
    out.push(
      `0x${addr.toString(16).padStart(4, "0")}${label}: ${bytes.join(" ")}`,
    );
  }
  return out;
}

/**
 * @typedef {Object} RunSummary
 * @property {boolean} ok - every vector evaluated without a fault
 * @property {number} exitCode - System/state halt code; 0 = clean halt,
 *   and `halted: false` distinguishes "never halted"
 * @property {boolean} halted - the ROM wrote System/state
 * @property {number} cycles
 * @property {string} [stdout]
 * @property {string} [stderr]
 * @property {string} [failure] - human-readable fault block
 * @property {string} [lintBlock] - static lint violations, if any
 * @property {string[]} [stacks]
 * @property {string} [devices]
 * @property {string[]} [memory]
 * @property {string[]} [files]
 */

/**
 * Run a .tal (linted + assembled first) or .rom headlessly with scripted
 * Console input, then dump requested state: stacks, device page, live
 * RAM regions (by address or symbol), and the File-device operation
 * trace. Uses stock-emulator semantics (no AgentTest device).
 * @param {string} entryPath
 * @param {{
 *   args?: string[],
 *   stdin?: string,
 *   workDir?: string,
 *   maxCycles?: number,
 *   dumpStacks?: boolean,
 *   dumpDevices?: boolean,
 *   dumpFiles?: boolean,
 *   dumpMemory?: string[],
 * }} [options]
 * @returns {Promise<RunSummary>}
 */
export async function runProgram(entryPath, options = {}) {
  const fs = await import("node:fs");
  /** @type {Map<number, string> | null} */
  let symbols = null;
  /** @type {string | undefined} */
  let lintBlock;
  /** @type {Uint8Array} */
  let rom;
  if (/\.rom$/i.test(entryPath)) {
    rom = new Uint8Array(fs.readFileSync(entryPath));
    const symPath = entryPath.replace(/\.rom$/i, ".sym");
    if (fs.existsSync(symPath)) {
      const { parseSym } = await import("./assembler.js");
      symbols = parseSym(fs.readFileSync(symPath));
    }
  } else {
    const lintResult = await lintPass(entryPath, { mode: "lib" });
    if (lintResult.violations > 0) lintBlock = lintResult.report;
    const asm = await assemble(entryPath);
    if (!asm.ok || !asm.romPath || !asm.symbols) {
      return {
        ok: false,
        halted: false,
        exitCode: 0,
        cycles: 0,
        failure:
          "assembly failed:\n" +
          (asm.errors ?? [])
            .map((e) => `${e.file}:${e.line} ${e.message}`)
            .join("\n"),
        lintBlock,
      };
    }
    symbols = asm.symbols;
    rom = new Uint8Array(fs.readFileSync(asm.romPath));
  }

  const machine = createMachine({
    workDir: options.workDir ?? ".",
    strict: true,
    agent: false, // stock-emulator semantics: nothing answers the 0xd1 probe
  });
  if (symbols) machine.uxn.setSymbols(symbols);
  machine.loadRom(rom);

  const maxCycles = options.maxCycles ?? DEFAULT_TOOL_MAX_CYCLES;
  const args = options.args ?? [];
  const stdin = options.stdin ?? "";
  let cycles = 0;
  /** @type {import('./cpu.js').UxnTrap | null} */
  let trap = null;
  // boot with the uxn2 CLI convention: Console/type = has_args before
  // the first eval; stdin (type 1) streams first, then the arguments
  // (types 2/3/4, delivered unconditionally even past a mid-stream halt)
  machine.uxn.dev[0x17] = args.length > 0 ? 1 : 0;
  const boot = machine.uxn.evalVector(0x0100, maxCycles);
  cycles += boot.cycleCount;
  if (!boot.ok) trap = /** @type {import('./cpu.js').UxnTrap} */ (boot);
  if (!trap && stdin && machine.console.vector) {
    const sent = machine.console.sendInput(stdin, 0x01, maxCycles);
    cycles += sent.cycleCount;
  }
  if (!trap && args.length > 0 && machine.console.vector) {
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
  const halted = exitRequest >= 0;
  const exitCode = halted ? exitRequest & 0x7f : 0;

  /** @type {RunSummary} */
  const summary = {
    ok: !trap,
    halted,
    exitCode,
    cycles,
    stdout: stdout || undefined,
    stderr: stderr || undefined,
    lintBlock,
  };
  if (trap) {
    summary.failure = describeTrap(trap);
  }
  if (options.dumpStacks) {
    summary.stacks = [
      `WST: ${dumpStack(machine.uxn.wst, machine.uxn.wstPtr)}`,
      `RST: ${dumpStack(machine.uxn.rst, machine.uxn.rstPtr)}`,
      `zero page: ${nonZeroZeroPage(machine.uxn)}`,
    ];
  }
  if (options.dumpDevices) {
    summary.devices = formatDevicePage(machine);
  }
  if (options.dumpMemory && options.dumpMemory.length > 0) {
    summary.memory = dumpMemoryRegions(machine, symbols, options.dumpMemory);
  }
  if (options.dumpFiles) {
    const ops = [...machine.file1.operations, ...machine.file2.operations];
    summary.files =
      ops.length > 0
        ? ops.map(
            (o) =>
              `${o.dev} ${o.op} ${o.ok ? "ok" : "fail"}${o.bytes ? ` ${o.bytes}B` : ""}${o.name ? ` ${o.name}` : ""}`,
          )
        : ["(no file operations)"];
  }
  return summary;
}

/**
 * @param {Uint8Array} stack
 * @param {number} ptr
 */
function dumpStack(stack, ptr) {
  const parts = [];
  for (let i = 0; i < ptr; i++)
    parts.push(stack[i].toString(16).padStart(2, "0"));
  return parts.join(" ") || "(empty)";
}

/**
 * Build a glyph hash -> character map from a font table discovered via
 * the .sym map. The table is expected to hold 8-byte 1bpp glyphs in
 * ASCII order starting at the label's address (first glyph = 0x20).
 * @param {ReturnType<typeof createMachine>} machine
 * @param {Map<number, string>} symbols
 * @param {string | undefined} fontSymbol
 * @returns {Map<bigint, string>}
 */
export function discoverGlyphs(machine, symbols, fontSymbol) {
  /** @type {Map<bigint, string>} */
  const map = new Map();
  let fontAddr = -1;
  if (fontSymbol) {
    for (const [addr, name] of symbols) {
      if (name === fontSymbol || name.endsWith("/" + fontSymbol)) {
        fontAddr = addr;
        break;
      }
    }
  } else {
    // Auto-discover: a label named @font/@atkinson with plausible glyph data
    for (const [addr, name] of symbols) {
      const lower = name.toLowerCase();
      if (
        (lower.includes("font") || lower.includes("atkinson")) &&
        !lower.includes("/")
      ) {
        fontAddr = addr;
        break;
      }
    }
  }
  if (fontAddr < 0) return map;
  const ram = machine.uxn.ram;
  for (let i = 0; i < 95; i++) {
    /** @type {number[]} */
    const glyph = [];
    for (let row = 0; row < 8; row++)
      glyph.push(ram[(fontAddr + i * 8 + row) & 0xffff]);
    map.set(fnv1a64(glyph), String.fromCharCode(0x20 + i));
  }
  return map;
}
