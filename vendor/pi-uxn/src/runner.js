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

  const agent = machine.agent;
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
 */

/**
 * Run a screen ROM through scripted events and return a cell grid.
 * @param {string} entryPath
 * @param {{width?: number, height?: number, lockSize?: boolean, events?: UiSimEvent[], fontSymbol?: string, pngOutPath?: string, workDir?: string, maxCycles?: number, uxnasmPath?: string, themeHex?: string, monochrome?: boolean, mode?: 'app' | 'lib'}} options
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
