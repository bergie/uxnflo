// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Uxn sprite data <-> ASCII pixel grids (ICN/CHR helper).
 *
 * LLMs (and humans) are bad at hand-packing 8-pixel rows into bytes;
 * this module does the bit math in both directions, mirroring the VM's
 * sprite blender exactly (src/screen.js blit()):
 *
 *   - 1bpp (ICN): 8 bytes per 8x8 tile, one byte per row, bit 7 is the
 *     leftmost pixel, set bits are opaque;
 *   - 2bpp (CHR): 16 bytes per tile as two plane-separated halves —
 *     bytes 0-7 hold the low plane rows (color bit 0), bytes 8-15 the
 *     high plane rows (color bit 1): color = (hi << 1) | lo.
 *
 * Character conventions (encode):
 *   1bpp: '.' = 0 (transparent), '#' = 1 (also accepts 0/1 digits)
 *   2bpp: '.' = 0, '-' = 1, '+' = 2, '#' = 3 (also accepts 0-3 digits)
 *
 * Wider-than-8 sprites are consecutive tiles, laid out row-major
 * (left-to-right, then top-to-bottom), matching the Screen auto byte's
 * row mode draw order.
 */

/** Pixel chars for 1bpp: '.' transparent, '#' set. */
export const CHARS_1BPP = { ".": 0, 0: 0, "#": 1, 1: 1 };
/** Pixel chars for 2bpp: two-bit color per pixel. */
export const CHARS_2BPP = {
  ".": 0,
  0: 0,
  "-": 1,
  1: 1,
  "+": 2,
  2: 2,
  "#": 3,
  3: 3,
};
/** Canonical chars used when decoding back to ASCII. */
export const DECODE_1BPP = ".#";
export const DECODE_2BPP = ".-+#";

/**
 * @param {1 | 2} bpp
 * @returns {Record<string, number>}
 */
function charTable(bpp) {
  return /** @type {Record<string, number>} */ (
    bpp === 2 ? CHARS_2BPP : CHARS_1BPP
  );
}

const hex2 = (/** @type {number} */ b) => b.toString(16).padStart(2, "0");

/**
 * @typedef {Object} SpriteError
 * @property {number} [row]
 * @property {number} [col]
 * @property {string} message
 */

/**
 * @typedef {Object} EncodedTile
 * @property {number} x - tile column (in tiles)
 * @property {number} y - tile row (in tiles)
 * @property {number[]} bytes
 * @property {string} hex - space-separated lowercase byte pairs
 */

/**
 * @typedef {Object} EncodeResult
 * @property {boolean} ok
 * @property {SpriteError[]} errors
 * @property {number} width
 * @property {number} height
 * @property {number} columns - tiles across
 * @property {number} rows - tile rows
 * @property {EncodedTile[]} tiles - row-major order
 * @property {string} hex - all tile bytes concatenated, space-separated
 */

/**
 * Encode ASCII pixel rows into Uxn sprite bytes.
 * @param {string[]} pixels - one string per pixel row
 * @param {{bpp?: 1 | 2}} [options]
 * @returns {EncodeResult}
 */
export function encodeIcn(pixels, { bpp = 1 } = {}) {
  /** @type {SpriteError[]} */
  const errors = [];
  const chars = charTable(bpp);
  const width = pixels[0]?.length ?? 0;
  if (pixels.length === 0 || width === 0) {
    return emptyEncode("empty grid");
  }
  if (width % 8 !== 0) {
    return emptyEncode(`width ${width} is not a multiple of 8`);
  }
  const height = pixels.length;
  for (let v = 0; v < height; v++) {
    const row = pixels[v];
    if (row.length !== width) {
      errors.push({
        row: v,
        message: `row ${v} is ${row.length} chars, expected ${width}`,
      });
      continue;
    }
    for (let h = 0; h < width; h++) {
      const c = chars[row[h]];
      if (c === undefined) {
        errors.push({
          row: v,
          col: h,
          message: `row ${v} col ${h}: unknown pixel char '${row[h]}' (${bpp === 2 ? "2bpp uses . - + #" : "1bpp uses . #"})`,
        });
      }
    }
  }
  if (errors.length > 0) return { ...emptyEncode(), errors };

  const columns = width / 8;
  const rows = Math.ceil(height / 8);
  /** @type {EncodedTile[]} */
  const tiles = [];
  for (let ty = 0; ty < rows; ty++) {
    for (let tx = 0; tx < columns; tx++) {
      tiles.push(encodeTile(pixels, tx, ty, bpp, width, height));
    }
  }
  const hex = tiles.map((t) => t.hex).join(" ");
  return { ok: true, errors: [], width, height, columns, rows, tiles, hex };
}

/**
 * @param {string} [message]
 * @returns {EncodeResult}
 */
function emptyEncode(message = "") {
  return {
    ok: false,
    errors: message ? [{ message }] : [],
    width: 0,
    height: 0,
    columns: 0,
    rows: 0,
    tiles: [],
    hex: "",
  };
}

/**
 * Encode one 8x8 tile of a pixel grid.
 * @param {string[]} pixels
 * @param {number} tx - tile column
 * @param {number} ty - tile row
 * @param {1 | 2} bpp
 * @param {number} width
 * @param {number} height
 * @returns {EncodedTile}
 */
function encodeTile(pixels, tx, ty, bpp, width, height) {
  /** @type {number[]} */
  const bytes = [];
  const baseX = tx * 8;
  const baseY = ty * 8;
  /** @type {number[]} */
  const lo = [];
  /** @type {number[]} */
  const hi = [];
  for (let v = 0; v < 8; v++) {
    let loByte = 0;
    let hiByte = 0;
    for (let h = 0; h < 8; h++) {
      const y = baseY + v;
      const x = baseX + h;
      const c = y < height && x < width ? pixels[y][x] : ".";
      const color = charTable(bpp)[c] ?? 0;
      const bit = 7 - h;
      if (color & 1) loByte |= 1 << bit;
      if (bpp === 2 && color & 2) hiByte |= 1 << bit;
    }
    lo.push(loByte);
    hi.push(hiByte);
  }
  // plane-separated halves, exactly as the VM's blit reads them
  bytes.push(...lo, ...(bpp === 2 ? hi : []));
  return {
    x: tx,
    y: ty,
    bytes,
    hex: bytes.map(hex2).join(" "),
  };
}

/**
 * @typedef {Object} DecodedTile
 * @property {number} x
 * @property {number} y
 * @property {string[]} grid - 8 strings of 8 pixel chars
 * @property {string} hex - source bytes, space-separated
 */

/**
 * @typedef {Object} DecodeResult
 * @property {boolean} ok
 * @property {SpriteError[]} errors
 * @property {number} columns
 * @property {number} rows
 * @property {DecodedTile[]} tiles - row-major order
 * @property {string[]} grids - merged pixel rows (columns * 8 wide)
 */

/**
 * Decode Uxn sprite bytes (hex string or byte array) into ASCII grids.
 * @param {string | Uint8Array} data - hex string (whitespace ignored,
 *   `0x` prefixes and `,`/`:` separators tolerated) or raw bytes
 * @param {{bpp?: 1 | 2, columns?: number}} [options]
 * @returns {DecodeResult}
 */
export function decodeIcn(data, { bpp = 1, columns = 1 } = {}) {
  /** @type {number[]} */
  let bytes;
  if (typeof data === "string") {
    const clean = data.replace(/0x/gi, "").replace(/[^0-9a-fA-F]/g, "");
    if (clean.length === 0) return emptyDecode("no hex data");
    if (clean.length % 2 !== 0) return emptyDecode("odd hex digit count");
    bytes = [];
    for (let i = 0; i < clean.length; i += 2) {
      bytes.push(parseInt(clean.slice(i, i + 2), 16));
    }
  } else {
    bytes = [...data];
  }
  const perTile = bpp === 2 ? 16 : 8;
  if (bytes.length === 0 || bytes.length % perTile !== 0) {
    return emptyDecode(
      `${bytes.length} bytes is not a multiple of ${perTile} (${bpp}bpp tile size)`,
    );
  }
  if (columns < 1) return emptyDecode("columns must be >= 1");
  const count = bytes.length / perTile;
  const rows = Math.ceil(count / columns);
  /** @type {DecodedTile[]} */
  const tiles = [];
  for (let i = 0; i < count; i++) {
    const tileBytes = bytes.slice(i * perTile, (i + 1) * perTile);
    tiles.push({
      x: i % columns,
      y: Math.floor(i / columns),
      grid: decodeTile(tileBytes, bpp),
      hex: tileBytes.map(hex2).join(" "),
    });
  }
  // merge into column-tile-wide rows
  /** @type {string[]} */
  const grids = [];
  for (let ty = 0; ty < rows; ty++) {
    for (let v = 0; v < 8; v++) {
      /** @type {string[]} */
      const line = [];
      for (let tx = 0; tx < columns; tx++) {
        const tile = tiles[ty * columns + tx];
        if (tile) line.push(tile.grid[v]);
      }
      grids.push(line.join(""));
    }
  }
  return { ok: true, errors: [], columns, rows, tiles, grids };
}

/**
 * @param {string} [message]
 * @returns {DecodeResult}
 */
function emptyDecode(message = "") {
  return {
    ok: false,
    errors: message ? [{ message }] : [],
    columns: 0,
    rows: 0,
    tiles: [],
    grids: [],
  };
}

/**
 * Decode one tile's bytes into 8 pixel-char rows.
 * @param {number[]} bytes - 8 (1bpp) or 16 (2bpp)
 * @param {1 | 2} bpp
 * @returns {string[]}
 */
function decodeTile(bytes, bpp) {
  const table = bpp === 2 ? DECODE_2BPP : DECODE_1BPP;
  /** @type {string[]} */
  const grid = [];
  for (let v = 0; v < 8; v++) {
    const lo = bytes[v] ?? 0;
    const hi = bpp === 2 ? (bytes[v + 8] ?? 0) : 0;
    /** @type {string[]} */
    const row = [];
    for (let h = 0; h < 8; h++) {
      const bit = 7 - h;
      const color = ((lo >> bit) & 1) | (((hi >> bit) & 1) << 1);
      row.push(table[color]);
    }
    grid.push(row.join(""));
  }
  return grid;
}
