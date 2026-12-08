// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Sandboxed Varvara File device (0xa0 / 0xb0), mapped to a configured
 * workDir. Implements name/length/read/write/delete/stat/append with
 * chunked reads and writes, Varvara-format directory listings, and
 * strict rejection of any path that escapes the sandbox.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * @typedef {'idle' | 'read' | 'write' | 'dir'} FileState
 */

export class FileDevice {
  /**
   * @param {import('./cpu.js').Uxn} uxn
   * @param {string} workDir
   * @param {number} [pageBase] - 0xa0 or 0xb0
   */
  constructor(uxn, workDir, pageBase = 0xa0) {
    this.name = pageBase === 0xa0 ? "File1" : "File2";
    this.uxn = uxn;
    this.workDir = path.resolve(workDir);
    this.pageBase = pageBase;
    /** @type {FileState} */
    this.state = "idle";
    /** @type {string | null} */
    this.filepath = null;
    /** @type {number} */
    this.offset = 0;
    /** @type {number} */
    this.pendingLength = 0;
    /** @type {boolean} guards against re-entrant vectors */
    this.busy = false;
    /** @type {number | null} open write handle, null when idle */
    this.writeFd = null;
    /** @type {Array<{dev: string, op: string, name: string | null, ok: boolean, bytes: number}>}
     * Completed-operation trace (open/stat/read/write/delete), reset()
     * clears it. Lets a runner answer "what did this ROM do to the
     * filesystem" without diffing the sandbox. */
    this.operations = [];
  }

  /**
   * Record a completed operation (capped to keep runaway ROMs bounded).
   * @param {string} op
   * @param {boolean} ok - operation moved data or succeeded
   * @param {number} [bytes]
   */
  recordOp(op, ok, bytes = 0) {
    if (this.operations.length >= 512) return;
    this.operations.push({
      dev: this.name,
      op,
      name: this.filepath ? path.relative(this.workDir, this.filepath) : null,
      ok,
      bytes,
    });
  }

  reset() {
    this.closeWrite();
    this.state = "idle";
    this.filepath = null;
    this.offset = 0;
    this.pendingLength = 0;
    this.busy = false;
    this.operations = [];
  }

  /** @param {number} port */
  dei(port) {
    return this.uxn.dev[this.pageBase + port];
  }

  /** File/vector*: 16-bit vector address. */
  get vector() {
    return (this.uxn.dev[this.pageBase] << 8) | this.uxn.dev[this.pageBase + 1];
  }

  /**
   * Fire the File vector after a completed operation (stat, delete,
   * read, write), as the Varvara spec requires. Re-entrant calls (a
   * vector performing further file operations) are suppressed.
   */
  fireVector() {
    if (this.busy || !this.vector) return;
    this.busy = true;
    try {
      this.uxn.evalVector(this.vector);
    } finally {
      this.busy = false;
    }
  }

  /**
   * @param {number} port
   * @param {number} _val
   */
  deo(port, _val) {
    const dev = this.uxn.dev;
    const base = this.pageBase;
    const peek16 = (/** @type {number} */ p) =>
      (dev[base + p] << 8) | dev[base + p + 1];
    const poke16 = (/** @type {number} */ p, /** @type {number} */ v) => {
      dev[base + p] = (v >> 8) & 0xff;
      dev[base + p + 1] = v & 0xff;
    };
    switch (port) {
      case 0x05: {
        // stat* (DEO2 high byte written to 0x04, low to 0x05)
        const st = this.doStat(peek16(0x04), this.pendingLength);
        poke16(0x02, st);
        this.recordOp("stat", st > 0, this.pendingLength);
        this.fireVector();
        break;
      }
      case 0x06: {
        // delete
        const del = this.doDelete();
        poke16(0x02, del);
        this.recordOp("delete", del === 1);
        this.fireVector();
        break;
      }
      case 0x09: // name* (DEO2)
        this.doOpen(peek16(0x08));
        poke16(0x02, 0);
        break;
      case 0x0b: // length*
        this.pendingLength = peek16(0x0a);
        break;
      case 0x0d: {
        // read* (DEO2)
        const n = this.doRead(peek16(0x0c), this.pendingLength);
        poke16(0x02, n);
        this.recordOp("read", n > 0, n);
        this.fireVector();
        break;
      }
      case 0x0f: {
        // write* (DEO2)
        const w = this.doWrite(
          peek16(0x0e),
          this.pendingLength,
          dev[base + 0x07],
        );
        poke16(0x02, w);
        this.recordOp("write", w > 0, w);
        this.fireVector();
        break;
      }
    }
  }

  /**
   * Read the null-terminated path at a RAM address and resolve it
   * inside the sandbox. Returns null when the path escapes workDir.
   * @param {number} addr
   * @returns {string | null}
   */
  resolvePath(addr) {
    const ram = this.uxn.ram;
    /** @type {number[]} */
    const bytes = [];
    for (let i = 0; i < 0x10000; i++) {
      const byte = ram[(addr + i) & 0xffff];
      if (byte === 0) break;
      bytes.push(byte);
      if (bytes.length > 4096) break;
    }
    const name = Buffer.from(bytes).toString("utf8");
    if (name.length === 0) return null;
    const resolved = path.resolve(this.workDir, name);
    if (
      resolved !== this.workDir &&
      !resolved.startsWith(this.workDir + path.sep)
    ) {
      return null; // path traversal attempt
    }
    return resolved;
  }

  /**
   * Open a name (also the close operation per the Varvara spec).
   * @param {number} addr
   */
  doOpen(addr) {
    this.closeWrite();
    this.state = "idle";
    this.offset = 0;
    this.filepath = this.resolvePath(addr);
  }

  /**
   * Read up to `len` bytes into RAM at `addr`; directories list entries
   * in Varvara format. Returns the byte count (0 = EOF or failure).
   * @param {number} addr
   * @param {number} len
   * @returns {number}
   */
  doRead(addr, len) {
    if (!this.filepath || len === 0) return 0;
    let target = this.filepath;
    let st;
    try {
      st = fs.statSync(target);
    } catch {
      return 0;
    }
    if (st.isDirectory()) {
      this.state = "dir";
      const names = fs.readdirSync(target).sort();
      /** @type {string} */
      let out = "";
      for (const entry of names) {
        const full = path.join(target, entry);
        let isDir = false;
        let size = 0;
        try {
          const es = fs.statSync(full);
          isDir = es.isDirectory();
          size = es.size;
        } catch {
          /* missing entry: skip */
          continue;
        }
        out +=
          detailChars(isDir ? -1 : size) +
          "\t" +
          entry +
          (isDir ? "/" : "") +
          "\n";
      }
      const bytes = Buffer.from(out, "utf8");
      const slice = bytes.subarray(this.offset, this.offset + len);
      this.uxn.ram.set(slice, addr & 0xffff);
      const n = slice.length;
      this.offset += n;
      return n;
    }
    this.state = "read";
    let fd;
    try {
      fd = fs.openSync(target, "r");
    } catch {
      return 0;
    }
    try {
      const capped = Math.min(len, 0x10000 - (addr & 0xffff));
      const buf = Buffer.alloc(capped);
      const n = fs.readSync(fd, buf, 0, capped, this.offset);
      this.uxn.ram.set(buf.subarray(0, n), addr & 0xffff);
      this.offset += n;
      return n;
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Write up to `len` bytes from RAM at `addr`. With append clear, the
   * first write to a name replaces the file's entire content.
   * @param {number} addr
   * @param {number} len
   * @param {number} appendFlag
   * @returns {number}
   */
  doWrite(addr, len, appendFlag) {
    if (!this.filepath) return 0;
    const target = this.filepath;
    try {
      const st = fs.statSync(target);
      if (st.isDirectory()) return 1;
    } catch {
      /* new file */
    }
    const capped = Math.min(len, 0x10000 - (addr & 0xffff));
    const data = Buffer.from(
      this.uxn.ram.subarray(addr & 0xffff, (addr & 0xffff) + capped),
    );
    try {
      if (this.writeFd === null) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        // First write after opening a name: append flag picks the mode,
        // matching upstream ("ab" vs "wb"); writes then stream through
        // the same handle until the name changes or the device resets.
        this.writeFd = fs.openSync(target, appendFlag & 0x01 ? "a" : "w");
      }
      return fs.writeSync(this.writeFd, data);
    } catch {
      return 0;
    }
  }

  /** Close the pending write handle, if any (upstream keeps one open
   *  write stream per device between name changes). */
  closeWrite() {
    if (this.writeFd !== null) {
      try {
        fs.closeSync(this.writeFd);
      } catch {
        /* already closed */
      }
      this.writeFd = null;
    }
  }

  /**
   * @param {number} addr - buffer to receive the detail characters
   * @param {number} len - requested detail width (padded)
   * @returns {number}
   */
  doStat(addr, len) {
    if (!this.filepath) return 0;
    let st;
    try {
      st = fs.statSync(this.filepath);
    } catch {
      // Missing file: '!' padding (per the wiki detail-char table)
      const out = Buffer.alloc(len, 0x21);
      this.uxn.ram.set(out, addr & 0xffff);
      return len;
    }
    const isDir = st.isDirectory();
    const chars = detailChars(isDir ? -1 : st.size, len);
    const out = Buffer.from(chars, "utf8");
    this.uxn.ram.set(out, addr & 0xffff);
    return len;
  }

  /** @returns {number} */
  doDelete() {
    if (!this.filepath) return 0;
    try {
      fs.rmSync(this.filepath, { recursive: true });
      return 1;
    } catch {
      return 0;
    }
  }
}

/**
 * Four (or `width`) detail characters for a file: hex size right-aligned
 * zero-padded, '----' for directories, '????' above 64 KB, '!!!!' missing.
 * @param {number} size - -1 for directory
 * @param {number} [width=4]
 */
function detailChars(size, width = 4) {
  if (size < 0) return "-".repeat(width);
  if (size >= 1 << (width * 4)) return "?".repeat(width);
  return size.toString(16).padStart(width, "0");
}
