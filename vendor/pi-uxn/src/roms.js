// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Upstream toolchain ROMs vendored into the package and kept fresh via
 * `npm run update-roms` (scripts/update-toolchain-roms.mjs).
 *
 * The ROMs are MIT-licensed Uxntal toolchain builds by Devine Lu Linvega
 * (hundredrabbits/100r), fetched from the prebuilt archive at
 * rabbits.srht.site:
 *   - drifblim  (Uxntal assembler, writes .rom + .sym)
 *   - uxnbal    (stack effect validator)
 *   - uxnlin    (pattern linter/optimizer)
 *
 * A ROM name is one of "drifblim", "uxnbal" or "uxnlin". Lookup order:
 * explicit path, the PI_UXN_ROMS_DIR environment variable, then the
 * vendored copies in <package root>/vendor/roms.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const vendoredDir = path.resolve(here, "..", "vendor", "roms");

/** @type {Record<string, string>} upstream prebuilt archive URLs */
const TOOL_URLS = {
  drifblim: "https://rabbits.srht.site/drifblim/drifblim.rom",
  uxnbal: "https://rabbits.srht.site/uxnbal/uxnbal.rom",
  uxnlin: "https://rabbits.srht.site/uxnlin/uxnlin.rom",
};

/**
 * Locate a toolchain ROM file, or null when it is not vendored.
 * @param {keyof typeof TOOL_URLS | string} name
 * @param {string} [explicit] - explicit ROM file path
 * @returns {string | null}
 */
export function findToolchainRom(name, explicit) {
  const file = `${name}.rom`;
  const candidates = [
    explicit,
    process.env.PI_UXN_ROMS_DIR
      ? path.join(process.env.PI_UXN_ROMS_DIR, file)
      : null,
    path.join(vendoredDir, file),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      fs.accessSync(candidate, fs.constants.R_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * The upstream prebuilt archive URL for a tool ROM.
 * @param {string} name
 * @returns {string | undefined}
 */
export function toolchainRomUrl(name) {
  return TOOL_URLS[name];
}

/**
 * Validate the Varvara ROM metadata header signature. The `;meta`
 * address is the ROM's first instruction, so the six-byte header
 * (0xa0 addr-hi addr-lo 80 06 37 — the LIT2 of `;meta` plus the
 * `#06 DEO2` opcode bytes) sits at the very start of the file.
 * @param {Uint8Array} rom
 * @returns {boolean}
 */
export function hasMetadataHeader(rom) {
  if (rom.length < 6) return false;
  if (
    rom[0] !== 0xa0 ||
    rom[3] !== 0x80 ||
    rom[4] !== 0x06 ||
    rom[5] !== 0x37
  ) {
    return false;
  }
  const meta = (rom[1] << 8) | rom[2];
  return meta >= 0x0100 && meta - 0x0100 < rom.length;
}
