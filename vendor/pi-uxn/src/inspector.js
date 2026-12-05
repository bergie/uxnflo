// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Static ROM metadata inspector and validator.
 *
 * Implements the Varvara metadata format (wiki.xxiivv.com/site/metadata):
 * a compatible rom begins with `a0 hblb 80 06 37` (LIT2 <addr> LIT 06
 * DEO2), where the 16-bit address points at the metadata once the rom is
 * loaded at 0x0100. The metadata body is a version byte (typically zero),
 * NUL-terminated display text, a fields-count byte and fields of a tag
 * byte plus a value short. The whole block should stay within 256 bytes.
 */
import * as fs from "node:fs";

/**
 * @typedef {Object} MetaField
 * @property {number} tag
 * @property {string} [name]
 * @property {number} value - the field's value short (an address for pointer tags)
 */

/**
 * @typedef {Object} MetaValidation
 * @property {boolean} ok - true when no errors (warnings allowed)
 * @property {string[]} errors
 * @property {string[]} warnings
 */

/**
 * @typedef {Object} RomInfo
 * @property {string} romPath
 * @property {number} bytes
 * @property {boolean} metaOk - first six bytes are a0 hblb 80 06 37
 * @property {number} [metaAddr] - metadata address once loaded (with 0x100 offset)
 * @property {number} [size] - total metadata body size in bytes
 * @property {string[]} [lines] - metadata text lines
 * @property {number} [version] - metadata version byte
 * @property {MetaField[]} [fields]
 * @property {MetaValidation} validation
 */

const FIELD_NAMES = new Map([
  [0x56, "varvara-version"],
  [0x83, "appicon-24x24"],
  [0xa0, "manifest"],
  [0xf0, "muxn-api"],
]);

/** Tags whose value short is a RAM address. */
const POINTER_TAGS = new Set([0x83, 0xa0, 0xf0]);

/**
 * Parse and validate a rom's metadata.
 * @param {string} romPath
 * @returns {RomInfo}
 */
export function inspectRom(romPath) {
  const rom = fs.readFileSync(romPath);
  /** @type {MetaValidation} */
  const validation = { ok: true, errors: [], warnings: [] };
  const fail = (/** @type {string} */ message) => {
    validation.errors.push(message);
  };
  const warn = (/** @type {string} */ message) => {
    validation.warnings.push(message);
  };

  /** @type {RomInfo} */
  const info = { romPath, bytes: rom.length, metaOk: false, validation };

  // Header: a0 hblb 80 06 37
  if (rom.length < 6) {
    fail("rom shorter than the 6-byte metadata header");
    validation.ok = false;
    return info;
  }
  if (
    rom[0] !== 0xa0 ||
    rom[3] !== 0x80 ||
    rom[4] !== 0x06 ||
    rom[5] !== 0x37
  ) {
    fail(
      'first six bytes must be "a0 hblb 80 06 37" (;meta #06 DEO2) for the rom to register its metadata',
    );
    validation.ok = false;
    return info;
  }
  info.metaOk = true;
  // ";meta" writes the label's RAM address (code loads at 0x0100);
  // the same address minus 0x100 indexes the ROM file
  const metaAddr = (rom[1] << 8) | rom[2];
  info.metaAddr = metaAddr;
  if (metaAddr < 0x100 || metaAddr - 0x100 >= rom.length) {
    fail("metadata address points outside the rom body");
    validation.ok = false;
    return info;
  }

  let i = metaAddr - 0x0100;
  const start = i;
  const version = rom[i++];
  info.version = version;
  if (version !== 0x00)
    warn(`metadata version is 0x${version.toString(16)}; the convention is 00`);

  // Display text: NUL-terminated, newline-separated lines, at most 256 bytes
  const textStart = i;
  while (i < rom.length && rom[i] !== 0 && i - textStart < 256) i++;
  if (i >= rom.length) {
    fail("metadata text is not NUL-terminated");
    validation.ok = false;
    return info;
  }
  const text = rom.subarray(textStart, i).toString("utf8");
  info.lines = text.split("\n").filter((l) => l.length > 0);
  if (info.lines.length === 0 || !info.lines[0])
    warn("metadata has no name line");
  i++; // NUL terminator

  // Fields: count byte, then count x (tag byte + value short)
  if (i < rom.length) {
    const count = rom[i++];
    /** @type {MetaField[]} */
    const fields = [];
    for (let f = 0; f < count; f++) {
      if (i + 3 > rom.length) {
        fail(
          `field ${f + 1} of ${count} is truncated (each field is a tag byte plus a value short)`,
        );
        break;
      }
      const tag = rom[i++];
      const value = (rom[i] << 8) | rom[i + 1];
      i += 2;
      /** @type {MetaField} */
      const field = { tag, name: FIELD_NAMES.get(tag), value };
      fields.push(field);
      if (
        POINTER_TAGS.has(tag) &&
        (value < 0x100 || value - 0x100 >= rom.length)
      )
        warn(
          `${field.name} field points outside the rom body (0x${value.toString(16).padStart(4, "0")}); it should reference rom-embedded data`,
        );
    }
    info.fields = fields;
  }

  info.size = i - start;
  if (info.size > 256) {
    fail(`metadata is ${info.size} bytes; it must stay within 256 bytes`);
  }
  if (validation.errors.length > 0) validation.ok = false;
  return info;
}
