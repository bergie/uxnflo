// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Varvara Screen device (0x20): dual-layer framebuffer, 1bpp/2bpp sprite
 * blender, auto-advance, dirty/draw metrics, 8x8 cell grid extraction
 * via 64-bit FNV-1a glyph hashing, and zero-dependency PNG/netpbm encoders.
 *
 * The auto byte and blend model follow the reference implementations
 * (uxnemu/uxn5): count = high nibble, bit 0 advances y by 8, bit 1
 * advances x by 8, bit 2 advances addr by 8 (1bpp) or 16 (2bpp).
 */
import { deflateSync } from "node:zlib";

/** Blend table: [pixelColor << 4 | spriteColorArg] -> color, uxn5/uxnemu form. */
const BLEND = new Uint8Array([
  0, 0, 0, 0, 1, 0, 1, 1, 2, 2, 0, 2, 3, 3, 3, 0, 0, 1, 2, 3, 0, 1, 2, 3, 0, 1,
  2, 3, 0, 1, 2, 3, 1, 2, 3, 1, 1, 2, 3, 1, 1, 2, 3, 1, 1, 2, 3, 1, 2, 3, 1, 2,
  2, 3, 1, 2, 2, 3, 1, 2, 2, 3, 1, 2,
]);

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const FNV_MASK = (1n << 64n) - 1n;

/**
 * 64-bit FNV-1a over a byte sequence.
 * @param {number[]} bytes
 * @returns {bigint}
 */
export function fnv1a64(bytes) {
  let hash = FNV_OFFSET;
  for (const byte of bytes) {
    hash ^= BigInt(byte & 0xff);
    hash = (hash * FNV_PRIME) & FNV_MASK;
  }
  return hash;
}

/**
 * @typedef {Object} ScreenOptions
 * @property {number} [width=320]
 * @property {number} [height=240]
 * @property {boolean} [lockSize=false]
 */

export class ScreenDevice {
  /**
   * @param {import('./cpu.js').Uxn} uxn
   * @param {ScreenOptions} [options]
   */
  constructor(uxn, options = {}) {
    this.name = "Screen";
    this.uxn = uxn;
    this.width = options.width ?? 320;
    this.height = options.height ?? 240;
    this.lockSize = options.lockSize ?? false;
    /** @type {Uint8Array} background layer, 2 bits per pixel */
    this.bg = new Uint8Array(0);
    /** @type {Uint8Array} foreground layer, 2 bits per pixel */
    this.fg = new Uint8Array(0);
    this.resize(this.width, this.height);
    /** @type {Array<[number, number, number]>} */
    this.palette = [
      [0x00, 0x00, 0x00],
      [0xff, 0xff, 0xff],
      [0x7f, 0x7f, 0x7f],
      [0x38, 0x38, 0x38],
    ];
    this.dirtyPixelCount = 0;
    this.drawOpsCount = 0;
  }

  /** @param {number[]} rgb - six System 0x08-0x0d bytes */
  setPalette(rgb) {
    // Each channel's two bytes carry four 4-bit values: byte 0 = colors
    // 0,1 (high, low), byte 1 = colors 2,3 — the standard .theme layout.
    this.palette = [0, 1, 2, 3].map((c) => [
      nibOf(rgb, 0, c) * 17,
      nibOf(rgb, 2, c) * 17,
      nibOf(rgb, 4, c) * 17,
    ]);
  }

  /**
   * @param {number} width
   * @param {number} height
   */
  resize(width, height) {
    this.width = Math.max(1, Math.min(1024, width));
    this.height = Math.max(1, Math.min(1024, height));
    const size = this.width * this.height;
    /** @type {Uint8Array} */
    this.bg = new Uint8Array(size);
    /** @type {Uint8Array} */
    this.fg = new Uint8Array(size);
  }

  /** Clear both layers and metrics; used between simulated frames. */
  clear() {
    this.bg.fill(0);
    this.fg.fill(0);
    this.dirtyPixelCount = 0;
    this.drawOpsCount = 0;
  }

  /** @param {number} port */
  dei(port) {
    const dev = this.uxn.dev;
    switch (port) {
      case 0x02:
        return (this.width >> 8) & 0xff;
      case 0x03:
        return this.width & 0xff;
      case 0x04:
        return (this.height >> 8) & 0xff;
      case 0x05:
        return this.height & 0xff;
      default:
        return dev[0x20 + port];
    }
  }

  /**
   * @param {number} port
   * @param {number} val
   */
  deo(port, val) {
    const dev = this.uxn.dev;
    const ram = this.uxn.ram;
    const auto = dev[0x26];
    switch (port) {
      case 0x03: {
        // width low byte of a DEO2 write
        if (!this.lockSize) {
          const w = (dev[0x22] << 8) | dev[0x23];
          this.resize(w, this.height);
        }
        break;
      }
      case 0x05: {
        if (!this.lockSize) {
          const h = (dev[0x24] << 8) | dev[0x25];
          this.resize(this.width, h);
        }
        break;
      }
      case 0x0e:
        this.pixelOp(val, auto);
        break;
      case 0x0f:
        this.spriteOp(val, ram, auto);
        break;
    }
  }

  /**
   * Single pixel or quadrant fill (Screen/pixel, port 0x2e). With the
   * auto byte set, the pointer advances by one in the drawn direction.
   * @param {number} val
   * @param {number} auto
   */
  pixelOp(val, auto) {
    const dev = this.uxn.dev;
    const x = sign16((dev[0x28] << 8) | dev[0x29]);
    const y = sign16((dev[0x2a] << 8) | dev[0x2b]);
    const color = val & 0x03;
    const layer = val & 0x40 ? this.fg : this.bg;
    if (val & 0x80) {
      // fill quadrant
      const x1 = val & 0x10 ? 0 : x;
      const x2 = val & 0x10 ? x : this.width - 1;
      const y1 = val & 0x20 ? 0 : y;
      const y2 = val & 0x20 ? y : this.height - 1;
      for (
        let yy = Math.max(0, y1);
        yy <= Math.min(this.height - 1, y2);
        yy++
      ) {
        for (
          let xx = Math.max(0, x1);
          xx <= Math.min(this.width - 1, x2);
          xx++
        ) {
          this.writePixel(layer, xx, yy, color);
        }
      }
      this.drawOpsCount++;
    } else {
      this.writePixel(layer, x, y, color);
      this.drawOpsCount++;
      // Pixel mode advances by one pixel; bit 0 moves x, bit 1 moves y
      // (swapped relative to sprite mode, matching uxnemu/uxn5).
      if (auto & 0x01) this.bumpXY(0x28, val & 0x10 ? -1 : 1); // bit 0: advance x
      if (auto & 0x02) this.bumpXY(0x2a, val & 0x20 ? -1 : 1); // bit 1: advance y
    }
  }

  /**
   * 16-bit signed add to Screen/x (0x28) or Screen/y (0x2a).
   * @param {number} port
   * @param {number} delta
   */
  bumpXY(port, delta) {
    const dev = this.uxn.dev;
    const v = sign16((dev[port] << 8) | dev[port + 1]) + delta;
    const u = v < 0 ? v + 0x10000 : v;
    dev[port] = (u >> 8) & 0xff;
    dev[port + 1] = u & 0xff;
  }

  /**
   * @param {Uint8Array} layer
   * @param {number} x
   * @param {number} y
   * @param {number} color
   */
  writePixel(layer, x, y, color) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const i = x + y * this.width;
    if (layer[i] !== color) {
      layer[i] = color;
      this.dirtyPixelCount++;
    }
  }

  /**
   * Sprite blit (Screen/sprite, port 0x2f) with auto-advance.
   * @param {number} val
   * @param {Uint8Array} ram
   * @param {number} auto
   */
  spriteOp(val, ram, auto) {
    const dev = this.uxn.dev;
    let x = sign16((dev[0x28] << 8) | dev[0x29]);
    let y = sign16((dev[0x2a] << 8) | dev[0x2b]);
    let addr = (dev[0x2c] << 8) | dev[0x2d];
    const blend = val & 0x0f;
    const opaque = blend % 5 !== 0;
    void dev;
    const fx = val & 0x10 ? -1 : 1;
    const fy = val & 0x20 ? -1 : 1;
    const layer = val & 0x40 ? this.fg : this.bg;
    const twobpp = (val & 0x80) !== 0;
    const count = (auto >> 4) & 0x0f;
    const sprites = count + 1; // high nibble is sprites-1
    const stepDown = auto & 0x01 ? 8 : 0; // bit 0: column mode, walks down
    const stepRight = auto & 0x02 ? 8 : 0; // bit 1: row mode, walks right
    const addrStep = auto & 0x04 ? (twobpp ? 16 : 8) : 0;
    for (let i = 0; i < sprites; i++) {
      this.blit(
        layer,
        x + fx * stepRight * i,
        y + fy * stepDown * i,
        addr,
        blend,
        opaque,
        fx < 0,
        fy < 0,
        twobpp,
        ram,
      );
      addr = (addr + addrStep) & 0xffff;
    }
    this.drawOpsCount += sprites;
    dev[0x2c] = (addr >> 8) & 0xff;
    dev[0x2d] = addr & 0xff;
    // After the run the pointer steps one cell (matching uxn5/uxnemu).
    if (auto & 0x01) this.bumpXY(0x28, fx * 8);
    if (auto & 0x02) this.bumpXY(0x2a, fy * 8);
  }

  /**
   * Blit one 8x8 tile.
   * @param {Uint8Array} layer
   * @param {number} x
   * @param {number} y
   * @param {number} addr
   * @param {number} blend
   * @param {boolean} opaque
   * @param {boolean} flipX
   * @param {boolean} flipY
   * @param {boolean} twobpp
   * @param {Uint8Array} ram
   */
  blit(layer, x, y, addr, blend, opaque, flipX, flipY, twobpp, ram) {
    for (let v = 0; v < 8; v++) {
      const rowAddr = (addr + v) & 0xffff;
      const lo = ram[rowAddr];
      const hi = twobpp ? ram[(addr + v + 8) & 0xffff] : 0;
      for (let h = 0; h < 8; h++) {
        const bit = 7 - h;
        const color = ((lo >> bit) & 1) | (((hi >> bit) & 1) << 1);
        if (!opaque && color === 0) continue;
        const px = x + (flipX ? 7 - h : h);
        const py = y + (flipY ? 7 - v : v);
        this.writePixel(layer, px, py, BLEND[(color << 4) | blend]);
      }
    }
  }

  /**
   * Composite fg over bg (fg color 0 is transparent).
   * @returns {Uint8Array}
   */
  composite() {
    const out = new Uint8Array(this.width * this.height);
    for (let i = 0; i < out.length; i++)
      out[i] = this.fg[i] ? this.fg[i] : this.bg[i];
    return out;
  }

  /**
   * Extract the width/8 x height/8 cell grid, hashing each 8x8 cell and
   * mapping known glyph hashes to characters.
   * @param {Map<bigint, string>} [glyphMap] - FNV-1a64 hash -> character
   * @returns {string[]} one string per row
   */
  dumpCellGrid(glyphMap) {
    const pixels = this.composite();
    const rows = [];
    for (let cy = 0; cy < this.height; cy += 8) {
      let row = "";
      for (let cx = 0; cx < this.width; cx += 8) {
        /** @type {number[]} */
        const bytes = [];
        let blank = true;
        for (let py = 0; py < 8; py++) {
          for (let px = 0; px < 8; px++) {
            const v = pixels[cx + px + (cy + py) * this.width];
            if (v !== 0) blank = false;
            bytes.push(v);
          }
        }
        if (blank) {
          row += " ";
          continue;
        }
        const known =
          glyphMap?.get(fnv1a64(bytes)) ??
          // Inverted (selected) cells normalize to their non-inverted
          // glyph by flipping bit 0 of each 2-bit pixel color.
          glyphMap?.get(fnv1a64(bytes.map((v) => v ^ 1)));
        row += known ?? "▪";
      }
      rows.push(row);
    }
    return rows;
  }

  /**
   * Encode the composited screen as a PNG (4-color indexed).
   * @param {'theme' | 'monochrome'} [mode]
   * @param {string} [themeHex] - 12-char hex overriding the System palette
   * @returns {Buffer}
   */
  toPngBuffer(mode = "theme", themeHex = undefined) {
    const palette = resolvePalette(mode, themeHex, this.palette);
    const pixels = this.composite();
    const { width, height } = this;
    // Raw image data: one filter byte (0) per row + 1 byte per pixel.
    const stride = width + 1;
    const raw = Buffer.alloc(stride * height);
    for (let y = 0; y < height; y++) {
      raw[y * stride] = 0;
      for (let x = 0; x < width; x++) {
        raw[y * stride + 1 + x] = pixels[x + y * width];
      }
    }
    const idat = deflateSync(raw, { level: 9 });
    /** @type {Buffer[]} */
    const chunks = [];
    chunks.push(
      pngChunk(
        "IHDR",
        Buffer.concat([
          packU32(width),
          packU32(height),
          Buffer.from([8, 3, 0, 0, 0]),
        ]),
      ),
    );
    /** @type {Buffer} */
    const plte = Buffer.alloc(12);
    for (let i = 0; i < 4; i++) {
      plte[i * 3] = /** @type {[number, number, number]} */ (palette[i])[0];
      plte[i * 3 + 1] = palette[i][1];
      plte[i * 3 + 2] = palette[i][2];
    }
    chunks.push(pngChunk("PLTE", plte));
    chunks.push(pngChunk("IDAT", idat));
    chunks.push(pngChunk("IEND", Buffer.alloc(0)));
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ...chunks,
    ]);
  }

  /**
   * Encode the composited screen as a full-resolution binary netpbm PPM
   * (P6, maxval 255): an ASCII header followed by raw RGB bytes, so
   * agents can decode pixels with a trivial script instead of a
   * PNG/zlib parser.
   * @param {'theme' | 'monochrome'} [mode]
   * @param {string} [themeHex] - 12-char hex overriding the System palette
   * @returns {Buffer}
   */
  toPpmBuffer(mode = "theme", themeHex = undefined) {
    const palette = resolvePalette(mode, themeHex, this.palette);
    const pixels = this.composite();
    const { width, height } = this;
    const header = Buffer.from(`P6\n${width} ${height}\n255\n`, "ascii");
    const raster = Buffer.alloc(width * height * 3);
    for (let i = 0; i < pixels.length; i++) {
      const [r, g, b] = palette[pixels[i]];
      raster[i * 3] = r;
      raster[i * 3 + 1] = g;
      raster[i * 3 + 2] = b;
    }
    return Buffer.concat([header, raster]);
  }
}

/**
 * Export palette: explicit themeHex override, monochrome 2-tone, or the
 * device palette.
 * @param {'theme' | 'monochrome'} mode
 * @param {string | undefined} themeHex - 12-char hex overriding the System palette
 * @param {Array<[number, number, number]>} fallback
 * @returns {Array<[number, number, number]>}
 */
function resolvePalette(mode, themeHex, fallback) {
  if (themeHex && /^[0-9a-fA-F]{12}$/.test(themeHex)) {
    const nib = (/** @type {number} */ i) => parseInt(themeHex[i], 16) * 17;
    return [
      [nib(0), nib(2), nib(4)],
      [nib(1), nib(3), nib(5)],
      [nib(6), nib(8), nib(10)],
      [nib(7), nib(9), nib(11)],
    ];
  }
  if (mode === "monochrome") {
    return [
      [0, 0, 0],
      [255, 255, 255],
      [0, 0, 0],
      [255, 255, 255],
    ];
  }
  return fallback;
}

/**
 * @param {number[]} rgb
 * @param {number} base - offset of the channel's first byte
 * @param {number} colorIndex
 */
function nibOf(rgb, base, colorIndex) {
  const byte = base + (colorIndex >> 1);
  const shift = colorIndex & 1 ? 0 : 4;
  return (rgb[byte] >> shift) & 0x0f;
}

/**
 * @param {number} v
 */
function sign16(v) {
  return v >= 0x8000 ? v - 0x10000 : v;
}

/**
 * @param {number} v
 */
function packU32(v) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(v >>> 0, 0);
  return buf;
}

/**
 * Build one PNG chunk with CRC.
 * @param {string} type
 * @param {Buffer} data
 */
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

/** @type {Uint32Array | null} */
let crcTable = null;

/**
 * @param {Buffer} buf
 */
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const byte of buf) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
