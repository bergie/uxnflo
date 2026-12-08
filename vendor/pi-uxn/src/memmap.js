// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Memory-map analysis over the assembler's layout table: zero-page
 * cell map with sizes and free ranges, RAM reservations vs the ROM
 * image, and the ROM footprint.
 *
 * The bug classes this closes (all observed in real projects, see
 * uxnflo docs/FINDINGS.md sessions 9/12/15):
 *   - the ROM image silently grows through RAM reservations declared
 *     below the assembled ROM end, so kernel/RAM writes land on ROM
 *     data (nondeterministic freezes that shift with every code edit);
 *   - zero-page blocks colliding with the reserved device pages
 *     (0xd0-0xff on this harness, 0xe0-0xf0 on stock Varvara);
 *   - `.farlabel` truncating a RAM address to one byte (the assembler
 *     records that as a warning on the assemble result instead).
 */
import * as path from "node:path";

/**
 * @typedef {Object} LayoutEntry
 * @property {'label' | 'pad'} kind
 * @property {string} [name] - labels: full (scope-qualified) name
 * @property {string} [token] - pads: the raw |xx / $n token
 * @property {number} [addr] - labels: address
 * @property {number} [from] - pads: previous write pointer
 * @property {number} [to] - pads: new write pointer
 * @property {string} file
 * @property {number} line
 * @property {number} [len] - pads: bytes written so far (ROM length)
 */

/**
 * @typedef {Object} MemCell
 * @property {string} name
 * @property {number} addr
 * @property {number} size - bytes until the next boundary (unknown
 *   field sizes may make this a lower bound)
 * @property {string} file
 * @property {number} line
 */

/**
 * @typedef {Object} Reservation
 * @property {number} addr - region start
 * @property {number} end - exclusive end (field advances folded in)
 * @property {string} file
 * @property {number} line
 */

/**
 * @typedef {Object} LayoutFinding
 * @property {string} file
 * @property {number} line
 * @property {string} rule
 * @property {'error' | 'warn'} severity
 * @property {string} message
 */

/**
 * @typedef {Object} MemMapAnalysis
 * @property {MemCell[]} cells - zero-page cells, address order
 * @property {Array<{from: number, to: number}>} free - free zero-page
 *   ranges below the device pages (0xd0)
 * @property {number} zpFree - free zero-page bytes below 0xd0
 * @property {Reservation[]} reservations
 * @property {{romBytes: number, end: number, of: number, free: number}} footprint
 * @property {LayoutFinding[]} findings
 */

export const ROM_BASE = 0x0100;
/** First reserved device page (this harness puts AgentTest there; stock
 * Varvara's next standard device after Datetime is 0xe0). */
export const DEVICE_PAGE_START = 0xd0;
export const ROM_CAPACITY = 0x10000 - ROM_BASE;

const hex4 = (/** @type {number} */ n) =>
  `0x${n.toString(16).padStart(4, "0")}`;
const shortFile = (/** @type {string} */ f) => path.basename(f);
const hexSize = (/** @type {number} */ n) => `$${n.toString(16)}`;

/**
 * Analyze a layout table against the assembled ROM size.
 * @param {LayoutEntry[]} layout
 * @param {{romBytes: number, romBase?: number, devicePageStart?: number}} [sizes]
 * @returns {MemMapAnalysis}
 */
export function analyzeLayout(layout, sizes) {
  const {
    romBytes = 0,
    romBase = ROM_BASE,
    devicePageStart = DEVICE_PAGE_START,
  } = sizes ?? {};
  const romEnd = romBase + romBytes;

  // every boundary that can end a cell: label addresses and pad targets
  /** @type {number[]} */
  const boundaries = [];
  for (const e of layout) {
    const b = e.kind === "label" ? e.addr : e.to;
    if (typeof b === "number" && !boundaries.includes(b)) boundaries.push(b);
  }
  boundaries.sort((a, b) => a - b);

  /** @type {MemCell[]} */
  const cells = [];
  for (const e of layout) {
    if (e.kind !== "label" || e.addr === undefined || e.addr >= romBase)
      continue;
    const addr = e.addr;
    if (addr === romBase - 1) continue; // degenerate 1-byte tail cell
    const next = boundaries.find((b) => b > addr) ?? romBase;
    cells.push({
      name: /** @type {string} */ (e.name),
      addr,
      size: Math.min(next, romBase) - addr,
      file: e.file,
      line: e.line,
    });
  }
  cells.sort((a, b) => a.addr - b.addr);

  // free zero-page ranges between the declared cells, below the device pages
  /** @type {Array<{from: number, to: number}>} */
  const free = [];
  let cursor = 0;
  for (const c of cells) {
    if (c.addr >= devicePageStart) break;
    if (c.addr > cursor) free.push({ from: cursor, to: c.addr });
    cursor = Math.max(cursor, c.addr + Math.max(c.size, 0));
  }
  if (cursor < devicePageStart)
    free.push({ from: cursor, to: devicePageStart });
  const zpFree = free.reduce((sum, r) => sum + (r.to - r.from), 0);

  // Region declarations: every absolute pad above the program band
  // (except the |0100 program start itself). Forward pads cover both
  // code regions placed high (a tap library at |2000) and RAM
  // reservations; backward pads rewind the pointer into already-written
  // ROM, which is the silent-growth collision.
  /** @type {Reservation[]} */
  const regions = [];
  /** @type {Array<{entry: LayoutEntry, end: number}>} */
  const openRegions = [];
  for (let i = 0; i < layout.length; i++) {
    const e = layout[i];
    if (
      e.kind !== "pad" ||
      !e.token ||
      e.token[0] !== "|" ||
      e.to === undefined ||
      e.len === undefined ||
      e.to <= romBase
    )
      continue;
    // fold field pads ($n) and same-address labels into the extent
    let end = e.to;
    for (let j = i + 1; j < layout.length; j++) {
      const f = layout[j];
      if (f.kind === "label" && f.addr === end) continue;
      if (
        f.kind === "pad" &&
        f.token &&
        f.token[0] === "$" &&
        f.from === end &&
        f.to !== undefined &&
        f.to > end
      ) {
        end = f.to;
        continue;
      }
      break;
    }
    const region = { addr: e.to, end, file: e.file, line: e.line };
    regions.push(region);
    openRegions.push({ entry: e, end });
  }

  /** @type {LayoutFinding[]} */
  const findings = [];
  // A backward pad rewinds the write pointer into space the source has
  // already visited: if the region lands inside the final ROM image, its
  // contents overlap emitted code/data (the ROM grows through the RAM
  // reservation — the nondeterministic-freeze bug class).
  for (const { entry, end } of openRegions) {
    const to = /** @type {number} */ (entry.to);
    const from = /** @type {number} */ (entry.from);
    if (to < from && to < romEnd) {
      findings.push({
        file: entry.file,
        line: entry.line,
        rule: "RAM_ROM_COLLISION",
        severity: "error",
        message: `region at ${hex4(to)} is declared inside the assembled ROM image (the write pointer rewinds from ${hex4(from)}, image ends ${hex4(romEnd - 1)}); the ROM grows through it silently — move the region above ${hex4(romEnd - 1)}`,
      });
    }
  }
  const sorted = regions.slice().sort((a, b) => a.addr - b.addr);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1].end > sorted[i].addr) {
      findings.push({
        file: sorted[i].file,
        line: sorted[i].line,
        rule: "RESERVATION_OVERLAP",
        severity: "error",
        message: `region at ${hex4(sorted[i].addr)} overlaps the region at ${hex4(sorted[i - 1].addr)} (declared ${shortFile(sorted[i - 1].file)}:${sorted[i - 1].line})`,
      });
    }
  }
  for (const c of cells) {
    if (c.addr >= devicePageStart) {
      findings.push({
        file: c.file,
        line: c.line,
        rule: "ZP_DEVICE_PAGE",
        severity: "warn",
        message: `zero-page cell ${c.name} at ${hex4(c.addr)} reaches the reserved device pages (${hex4(devicePageStart)}-0xffff) — device DEI/DEO and this cell would share an address`,
      });
    }
  }

  return {
    cells,
    free,
    zpFree,
    reservations: regions,
    footprint: {
      romBytes,
      end: romEnd,
      of: 0x10000 - romBase,
      free: 0x10000 - romBase - romBytes,
    },
    findings,
  };
}

/**
 * Render the analysis as a compact text block for tool output.
 * @param {MemMapAnalysis} m
 * @returns {string}
 */
export function formatMemMap(m) {
  /** @type {string[]} */
  const lines = [];
  const devStart = DEVICE_PAGE_START;
  lines.push(
    `zero page: ${m.cells.length} cells, ${m.zpFree} of ${devStart} bytes free below ${hex4(devStart)}`,
  );
  for (const c of m.cells) {
    lines.push(
      `  ${hex4(c.addr)} ${c.name} $${c.size.toString(16)} (${shortFile(c.file)}:${c.line})`,
    );
  }
  if (m.free.length > 0) {
    lines.push(
      `  free: ${m.free.map((r) => `${hex4(r.from)}-${hex4(r.to - 1)}`).join(", ")}`,
    );
  }
  if (m.reservations.length > 0) {
    lines.push("regions (|pads above the program band):");
    for (const r of m.reservations) {
      const size = r.end - r.addr;
      lines.push(
        `  ${hex4(r.addr)}-${hex4(r.end - 1)}${size > 0 ? ` (${hexSize(size)})` : ""} (${shortFile(r.file)}:${r.line})`,
      );
    }
  }
  lines.push(
    `rom: ${m.footprint.romBytes} bytes of ${m.footprint.of} used (ends ${hex4(m.footprint.end - 1)}), ${m.footprint.free} free`,
  );
  if (m.findings.length > 0) {
    lines.push("layout findings:");
    for (const f of m.findings) {
      lines.push(`  ${shortFile(f.file)}:${f.line} [${f.rule}] ${f.message}`);
    }
  }
  return lines.join("\n");
}
