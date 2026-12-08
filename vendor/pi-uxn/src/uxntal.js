// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Zero-dependency two-pass Uxntal assembler (Stage 2).
 *
 * A faithful reimplementation of the reference `uxnasm` semantics:
 * same tokenization (tokens end on any byte < 0x21), same rune handling,
 * `{}` lambda blocks named `\xce\xbb` + hex id, macro bodies stored raw
 * and re-tokenized, labels/sublabels with `/` scoping, two-pass reference
 * resolution with signed-byte range checks, trailing-zero ROM trimming,
 * and the addr + NUL-terminated-name .sym layout.
 *
 * Divergences from the C tool (deliberate):
 * - `~include` paths resolve relative to the including file's directory,
 *   not the process working directory.
 * - Diagnostics are returned as structured errors instead of printed.
 */

import * as fs from "node:fs";
import * as path from "node:path";

const PAGE = 0x0100;
const RUNES = '|$@&,_.-;=!?#"%~';
const HEXAD = "0123456789abcdef";
const OPS = [
  "LIT",
  "INC",
  "POP",
  "NIP",
  "SWP",
  "ROT",
  "DUP",
  "OVR",
  "EQU",
  "NEQ",
  "GTH",
  "LTH",
  "JMP",
  "JCN",
  "JSR",
  "STH",
  "LDZ",
  "STZ",
  "LDR",
  "STR",
  "LDA",
  "STA",
  "DEI",
  "DEO",
  "ADD",
  "SUB",
  "MUL",
  "DIV",
  "AND",
  "ORA",
  "EOR",
  "SFT",
];

/**
 * Assemble error, shaped like uxnasm's `file:line` diagnostics.
 * @typedef {Object} TalError
 * @property {string} file
 * @property {number} line
 * @property {string} message
 */

/**
 * @typedef {Object} TalResult
 * @property {boolean} ok
 * @property {Buffer} [rom]
 * @property {number} [romBytes]
 * @property {Map<number, string>} [symbols] - address -> label
 * @property {string[]} notes - e.g. deprecated rune notices
 * @property {string[]} [warnings] - silent-truncation class warnings
 * @property {import('./memmap.js').LayoutEntry[]} [layout] - label/pad layout
 * @property {TalError[]} errors
 */

/**
 * Parse the 3-char opcode mnemonic + mode suffix (2/r/k) into the opcode
 * byte, or null when the token is not an opcode.
 * @param {string} s
 * @returns {number | null}
 */
export function findOpcode(s) {
  for (let i = 0; i < 0x20; i++) {
    const op = OPS[i];
    if (s.slice(0, 3) !== op) continue;
    let value = i;
    if (i === 0) value |= 1 << 7; // LIT is keep by construction
    const modes = s.slice(3);
    for (const c of modes) {
      if (c === "2") value |= 1 << 5;
      else if (c === "r") value |= 1 << 6;
      else if (c === "k") value |= 1 << 7;
      else return null;
    }
    return value & 0xff;
  }
  return null;
}

/**
 * Parse a lowercase-hex string into a number, or -1 when not hex.
 * (An empty string parses to 0, like the reference `shex`.)
 * @param {string} s
 * @returns {number}
 */
function shex(s) {
  let n = 0;
  for (const c of s) {
    const d = HEXAD.indexOf(c);
    if (d < 0) return -1;
    n = (n << 4) | d;
  }
  return n;
}

const isHex = (/** @type {string} */ s) => shex(s) >= 0;
const isOpc = (/** @type {string} */ s) =>
  findOpcode(s) !== null || s === "BRK";
const isInvalidName = (/** @type {string} */ s) =>
  s.length === 0 || isHex(s) || isOpc(s) || RUNES.indexOf(s[0]) >= 0;

/** Byte-source wrapper: stream tokens like the C `walkfile`. */
class Source {
  /**
   * @param {Buffer} bytes
   * @param {string} filePath
   */
  constructor(bytes, filePath) {
    this.bytes = bytes;
    this.pos = 0;
    /** Current line, matching the C context line counter. */
    this.line = 1;
    this.filePath = filePath;
    /** @type {string[]} */
    this.tokenBuffer = [];
    /** @type {boolean} set when a token exceeded the size limit */
    this.tokenError = false;
  }

  /**
   * Read the next token. Returns null at end of input. A trailing
   * (possibly empty) token at EOF is returned as '' then null.
   * @returns {string | null}
   */
  nextToken() {
    if (this.tokenBuffer.length > 0) return this.tokenBuffer.shift() ?? null;
    if (this.pos >= this.bytes.length) return null;
    /** @type {number[]} */
    const chars = [];
    while (this.pos < this.bytes.length) {
      const c = this.bytes[this.pos++];
      if (c < 0x21) {
        if (c === 0x0a) this.line++;
        const token = Buffer.from(chars).toString("latin1");
        if (token.length > 0) return token;
        // whitespace-separated empty token: keep scanning
        continue;
      }
      if (chars.length >= 0x2f) {
        this.tokenError = true;
        return null;
      }
      chars.push(c);
    }
    return Buffer.from(chars).toString("latin1");
  }
}

/**
 * Two-pass Uxntal assembler.
 */
class Assembler {
  /**
   * @param {{allowRewind?: boolean}} [options]
   */
  constructor(options = {}) {
    /** @type {Uint8Array} */
    this.data = new Uint8Array(0x10000);
    this.ptr = PAGE;
    this.length = 0;
    /** deliberate multi-region layouts: pads to lower addresses are
     *  legal (the write pointer rewinds over already-emitted regions) */
    this.allowRewind = options.allowRewind ?? false;
    this.scope = "on-reset";
    /** @type {Map<string, {addr: number, refs: number}>} labels in definition order */
    this.labels = new Map();
    /** @type {Array<{name: string, rune: string, addr: number, line: number, file: string}>} */
    this.refs = [];
    /** @type {Map<string, string>} macro name -> raw body (latin1) */
    this.macros = new Map();
    /** @type {number[]} */
    this.lambdaStack = [];
    this.lambdaLen = 0;
    /** @type {string} */
    this.token = "";
    /** @type {string[]} */
    this.tokenBuffer = [];
    /** @type {Source | null} */
    this.source = null;
    /** @type {string} */
    this.filePath = "";
    /** @type {string | undefined} macro body captured by readMacroBody */
    this.macroBody = undefined;
    /** @type {TalError[]} */
    this.errors = [];
    /** @type {string[]} */
    this.notes = [];
    /** @type {string[]} */
    this.warnings = [];
    /** @type {Array<import('./memmap.js').LayoutEntry>} */
    this.layout = [];
  }

  /**
   * Record an assembly error at the current file/line.
   * @param {string} id
   * @returns {false}
   */
  fail(id) {
    this.errors.push({
      file: this.filePath,
      line: this.source?.line ?? 0,
      message: `${id}: ${this.token} in @${this.scope}, ${this.filePath}:${this.source?.line ?? 0}.`,
    });
    return false;
  }

  /**
   * Lambda label name: 0xce 0xbb + two hex digits.
   * @param {number} id
   */
  makelambdaName(id) {
    return String.fromCharCode(0xce, 0xbb) + HEXAD[id >> 4] + HEXAD[id & 0xf];
  }

  /**
   * @param {string} name
   * @returns {{addr: number, refs: number} | undefined}
   */
  findLabel(name) {
    const key = name.startsWith("&") ? `${this.scope}/${name.slice(1)}` : name;
    return this.labels.get(key);
  }

  /**
   * @param {string} name
   * @returns {string | undefined}
   */
  findMacro(name) {
    return this.macros.get(name);
  }

  /**
   * @param {string} name - '@name' contents or '&sub' sublabel
   * @param {boolean} setScope
   * @returns {boolean}
   */
  makelabel(name, setScope) {
    const full = name.startsWith("&") ? `${this.scope}/${name.slice(1)}` : name;
    if (this.labels.size >= 0x1000) return this.fail("Labels limit exceeded");
    if (isInvalidName(full)) return this.fail("Label invalid");
    if (this.macros.has(full)) return this.fail("Label duplicate");
    if (this.labels.has(full)) return this.fail("Label duplicate");
    this.labels.set(full, { addr: this.ptr, refs: 0 });
    this.layout.push({
      kind: "label",
      name: full,
      addr: this.ptr,
      file: this.filePath,
      line: this.source?.line ?? 0,
    });
    if (setScope) this.scope = name.split("/")[0];
    return true;
  }

  /**
   * @param {string} label
   * @param {string} rune
   * @param {number} addr
   * @returns {boolean}
   */
  makeref(label, rune, addr) {
    if (this.refs.length >= 0x2000)
      return this.fail("References limit exceeded");
    /** @type {string} */
    let name;
    if (label[0] === "{") {
      this.lambdaStack.push(this.lambdaLen);
      name = this.makelambdaName(this.lambdaLen++);
      if (label.length > 1) return this.fail("Label invalid");
    } else if (label[0] === "&" || label[0] === "/") {
      name = `${this.scope}/${label.slice(1)}`;
    } else {
      name = label;
    }
    this.refs.push({
      name,
      rune,
      addr,
      line: this.source?.line ?? 0,
      file: this.filePath,
    });
    return true;
  }

  /**
   * @param {string} w - '|...' or '$...'
   * @returns {boolean}
   */
  writepad(w) {
    const rel = w[0] === "$" ? this.ptr : 0;
    const from = this.ptr;
    const body = w.slice(1);
    if (isHex(body)) {
      this.ptr = (shex(body) + rel) & 0xffff;
    } else {
      const l = this.findLabel(body);
      if (!l) return this.fail("Padding invalid");
      this.ptr = (l.addr + rel) & 0xffff;
    }
    // layout record: absolute pads always (they mark region starts and
    // RAM reservations); relative pads only when they advance (fields)
    if (w[0] === "|" || this.ptr > from) {
      this.layout.push({
        kind: "pad",
        token: w,
        from,
        to: this.ptr,
        file: this.filePath,
        line: this.source?.line ?? 0,
        len: this.length,
      });
    }
    return true;
  }

  /**
   * @param {number} b
   * @returns {boolean}
   */
  writebyte(b) {
    if (this.ptr < PAGE) return this.fail("Writing zero-page");
    if (this.ptr >= 0x10000) return this.fail("Writing outside memory");
    if (!this.allowRewind && this.ptr < this.length)
      return this.fail("Writing rewind");
    this.data[this.ptr++] = b & 0xff;
    if (b & 0xff && this.ptr > this.length) this.length = this.ptr;
    return true;
  }

  /**
   * @param {number} s
   * @returns {boolean}
   */
  writeshort(s) {
    return this.writebyte((s >> 8) & 0xff) && this.writebyte(s & 0xff);
  }

  /**
   * @param {string} w - '#...' contents included, or bare hex
   * @returns {boolean}
   */
  writehex(/** @type {string} */ w) {
    if (w[0] === "#") {
      const digits = w.slice(1);
      this.writebyte(
        /** @type {number} */ (findOpcode("LIT")) |
          (digits.length === 4 ? 1 << 5 : 0),
      );
      w = digits;
    }
    if (w.length === 2) return this.writebyte(shex(w));
    if (w.length === 4) return this.writeshort(shex(w));
    return this.fail("Hexadecimal invalid");
  }

  /**
   * @param {string} w - '"' contents
   * @returns {boolean}
   */
  writestring(w) {
    for (const ch of w) {
      if (!this.writebyte(ch.charCodeAt(0) & 0xff))
        return this.fail("String invalid");
    }
    return true;
  }

  /**
   * Skip to the matching ')' of a comment, tracking nesting.
   * @param {Source} src
   * @returns {boolean}
   */
  walkcomment(src) {
    let depth = 1;
    let last = 0;
    while (src.pos < src.bytes.length) {
      const c = src.bytes[src.pos++];
      if (c <= 0x20) {
        if (c === 0x0a) src.line++;
        if (last === 0x28 /* ( */) depth++;
        else if (last === 0x29 /* ) */ && --depth < 1) return true;
        last = 0;
      } else if (last <= 0x20) {
        last = c;
      } else {
        last = 0x7e; // '~': any other letter collapses
      }
    }
    return this.fail("Comment incomplete");
  }

  /**
   * Capture a macro body up to its matching '}' (C-compatible depth rule:
   * the first '}' closes unless a '{' was seen since).
   * @param {Source} src
   * @returns {boolean}
   */
  readMacroBody(src) {
    // skip everything up to and including the first '{'
    while (src.pos < src.bytes.length) {
      const c = src.bytes[src.pos++];
      if (c === 0x0a) src.line++;
      if (c === 0x7b /* { */) break;
    }
    /** @type {number[]} */
    const body = [];
    let depth = 0;
    while (src.pos < src.bytes.length) {
      const c = src.bytes[src.pos++];
      if (c === 0x0a) src.line++;
      if (c === 0x25 /* % */) {
        return this.fail("Macro nested");
      }
      if (c === 0x7b /* { */) depth++;
      if (c === 0x7d /* } */ && --depth !== 0) break;
      body.push(c);
    }
    this.macroBody = Buffer.from(body).toString("latin1");
    return true;
  }

  /**
   * Parse and emit a macro body.
   * @param {string} body
   * @returns {boolean}
   */
  walkmacro(body) {
    /** @type {number[]} */
    let chars = [];
    for (let i = 0; i <= body.length; i++) {
      const c = i < body.length ? body.charCodeAt(i) : 0;
      if (c < 0x21 || i === body.length) {
        const token = Buffer.from(chars).toString("latin1");
        chars = [];
        if (token.length > 0 && !this.parse(token)) return false;
        continue;
      }
      if (chars.length >= 0x2f) return this.fail("Token size exceeded");
      chars.push(c);
    }
    return true;
  }

  /**
   * Resolve a `~include` path: try including-file-relative first (the JS
   * assembler convention), then process-CWD-relative (the Drifblim
   * convention — drifblim trees like Volvelle's are written CWD-relative,
   * so their modules nest under directories that only exist relative to
   * the assembly root). Returns the first candidate that exists, else the
   * file-relative one so the read error surfaces with the expected path.
   * @param {string} includePath
   * @param {string} baseDir - the including file's directory
   * @returns {string} absolute path
   */
  resolveInclude(includePath, baseDir) {
    const byFile = path.resolve(baseDir, includePath);
    if (fs.existsSync(byFile)) return byFile;
    const byCwd = path.resolve(includePath);
    if (fs.existsSync(byCwd)) return byCwd;
    return byFile;
  }

  /**
   * Assemble one file into the shared state (used for `~include` too).
   * @param {string} filePath
   * @param {string} [includeBase] - directory to resolve the path against
   * @returns {boolean}
   */
  assembleFile(filePath, includeBase) {
    const resolved = this.resolveInclude(
      filePath,
      includeBase ?? path.dirname(this.filePath),
    );
    let bytes;
    try {
      bytes = fs.readFileSync(resolved);
    } catch {
      this.token = `~${filePath}`;
      return this.fail("Include missing");
    }
    const prevFile = this.filePath;
    this.filePath = resolved;
    const src = new Source(bytes, resolved);
    const prevSource = this.source;
    this.source = src;
    let ok = true;
    for (;;) {
      const token = src.nextToken();
      if (src.tokenError) {
        // nextToken signals an oversized token by returning null with
        // tokenError set (the C reference errors inside walkfile); check
        // it before the end-of-input break or the failure is lost
        this.token = "<token>";
        ok = this.fail("Token size exceeded");
        break;
      }
      if (token === null) break;
      this.token = token;
      if (!this.parse(token, src)) {
        ok = false;
        break;
      }
    }
    this.source = prevSource;
    this.filePath = prevFile;
    return ok;
  }

  /**
   * Parse one token (pass 1). Mirrors the reference `parse()` switch.
   * @param {string} w
   * @param {Source} [src] - present when the token came from a file
   *   (comments and macros consume the stream; macro bodies do not)
   * @returns {boolean}
   */
  parse(w, src) {
    switch (w[0]) {
      case undefined:
        return true;
      case "(": {
        if ((w.charCodeAt(1) || 0) <= 0x20 && w.length === 1) {
          if (!src) return this.fail("Comment incomplete");
          return this.walkcomment(src);
        }
        return this.fail("Invalid word");
      }
      case "%": {
        const name = w.slice(1);
        if (this.macros.size >= 0x100)
          return this.fail("Macros limit exceeded");
        if (isInvalidName(name)) return this.fail("Macro invalid");
        if (this.macros.has(name)) return this.fail("Macro duplicate");
        if (this.labels.has(name)) return this.fail("Label duplicate");
        if (!src) return this.fail("Macro error");
        this.macros.set(name, "");
        if (!this.readMacroBody(src)) return false;
        this.macros.set(name, /** @type {string} */ (this.macroBody));
        return true;
      }
      case "@":
        return this.makelabel(w.slice(1), true);
      case "&":
        return this.makelabel(w, false);
      case "}": {
        const id = this.lambdaStack.pop();
        if (id === undefined) return this.fail("Lambda error");
        return this.makelabel(this.makelambdaName(id), false);
      }
      case "#":
        return this.writehex(w);
      case "_":
        return this.makeref(w.slice(1), "_", this.ptr) && this.writebyte(0xff);
      case ",":
        return (
          this.makeref(w.slice(1), ",", this.ptr + 1) &&
          this.writebyte(/** @type {number} */ (findOpcode("LIT"))) &&
          this.writebyte(0xff)
        );
      case "-":
        return this.makeref(w.slice(1), "-", this.ptr) && this.writebyte(0xff);
      case ".":
        return (
          this.makeref(w.slice(1), ".", this.ptr + 1) &&
          this.writebyte(/** @type {number} */ (findOpcode("LIT"))) &&
          this.writebyte(0xff)
        );
      case ":":
        this.notes.push(`Deprecated rune ${w}, use =${w.slice(1)}`);
      // fall through
      case "=":
        return (
          this.makeref(w.slice(1), w[0], this.ptr) && this.writeshort(0xffff)
        );
      case ";":
        return (
          this.makeref(w.slice(1), ";", this.ptr + 1) &&
          this.writebyte(/** @type {number} */ (findOpcode("LIT2"))) &&
          this.writeshort(0xffff)
        );
      case "?":
        return (
          this.makeref(w.slice(1), "?", this.ptr + 1) &&
          this.writebyte(0x20) &&
          this.writeshort(0xffff)
        );
      case "!":
        return (
          this.makeref(w.slice(1), "!", this.ptr + 1) &&
          this.writebyte(0x40) &&
          this.writeshort(0xffff)
        );
      case '"':
        return this.writestring(w.slice(1));
      case "~":
        return this.assembleFile(w.slice(1), path.dirname(this.filePath));
      case "$":
      case "|":
        return this.writepad(w);
      case "[":
      case "]":
        return true;
    }
    if (isHex(w)) return this.writehex(w);
    if (isOpc(w)) return this.writebyte(/** @type {number} */ (findOpcode(w)));
    const macro = this.findMacro(w);
    if (macro !== undefined) return this.walkmacro(macro);
    return (
      this.makeref(w, " ", this.ptr + 1) &&
      this.writebyte(0x60) &&
      this.writeshort(0xffff)
    );
  }

  /**
   * Resolve references (pass 2).
   * @param {string} romPath
   * @returns {boolean}
   */
  resolve(romPath) {
    if (this.length === 0) {
      this.errors.push({
        file: romPath,
        line: 0,
        message: `Output empty: ${romPath}`,
      });
      return false;
    }
    for (const r of this.refs) {
      const l = this.labels.get(r.name);
      if (!l) {
        this.errors.push({
          file: r.file,
          line: r.line,
          message: `Label unknown: ${r.name}, ${r.file}:${r.line}`,
        });
        return false;
      }
      switch (r.rune) {
        case "_":
        case ",": {
          const full = l.addr - r.addr - 2;
          const rel = full & 0xff;
          if ((rel << 24) >> 24 !== full) {
            this.errors.push({
              file: r.file,
              line: r.line,
              message: `Reference too far: ${r.name}, ${r.file}:${r.line}`,
            });
            return false;
          }
          this.data[r.addr] = rel;
          break;
        }
        case "-":
        case ".":
          if (l.addr > 0xff) {
            this.warnings.push(
              `${r.rune}${r.name} references 0x${l.addr.toString(16).padStart(4, "0")} at ${r.file}:${r.line}: the ${r.rune} rune emits a one-byte zero-page literal — the address is truncated to 0x${l.addr.toString(16).padStart(2, "0")}; use ;${r.name} for a far address`,
            );
          }
          this.data[r.addr] = l.addr & 0xff;
          break;
        case ":":
        case "=":
        case ";":
          this.data[r.addr] = (l.addr >> 8) & 0xff;
          this.data[r.addr + 1] = l.addr & 0xff;
          break;
        default: {
          const rel = (l.addr - r.addr - 2) & 0xffff;
          this.data[r.addr] = (rel >> 8) & 0xff;
          this.data[r.addr + 1] = rel & 0xff;
          break;
        }
      }
      l.refs++;
    }
    return true;
  }

  /**
   * @returns {Map<number, string>} address -> label (first wins); names
   *   are UTF-8 decoded from their raw bytes, matching the .sym file.
   */
  symbols() {
    /** @type {Map<number, string>} */
    const map = new Map();
    for (const [name, l] of this.labels) {
      if (!map.has(l.addr)) {
        map.set(l.addr, Buffer.from(name, "latin1").toString("utf8"));
      }
    }
    return map;
  }

  /**
   * @param {string} romPath
   * @param {string} symPath
   * @returns {boolean}
   */
  build(romPath, symPath) {
    const rom = Buffer.from(this.data.subarray(PAGE, this.length));
    fs.writeFileSync(romPath, rom);
    /** @type {number[]} */
    const sym = [];
    for (const [name, l] of this.labels) {
      sym.push(
        (l.addr >> 8) & 0xff,
        l.addr & 0xff,
        ...Buffer.from(name, "latin1"),
        0,
      );
    }
    fs.writeFileSync(symPath, Buffer.from(sym));
    return true;
  }
}

/**
 * Assemble a .tal file with the pure-JS assembler.
 * @param {string} entryPath
 * @param {{romPath: string, symPath: string, allowRewind?: boolean}} out
 * @returns {TalResult}
 */
export function assembleTal(entryPath, out) {
  const asm = new Assembler({ allowRewind: out?.allowRewind ?? false });
  asm.filePath = path.resolve(entryPath);
  if (!asm.assembleFile(path.resolve(entryPath))) {
    return { ok: false, notes: asm.notes, errors: asm.errors };
  }
  return finalize(asm, out);
}

/**
 * Shared completion: resolve, build, package the result.
 * @param {Assembler} asm
 * @param {{romPath: string, symPath: string}} out
 * @returns {TalResult}
 */
function finalize(asm, out) {
  if (!asm.resolve(out.romPath)) {
    return { ok: false, notes: asm.notes, errors: asm.errors };
  }
  asm.build(out.romPath, out.symPath);
  const rom = fs.readFileSync(out.romPath);
  return {
    ok: true,
    rom,
    romBytes: rom.length,
    symbols: asm.symbols(),
    notes: asm.notes,
    warnings: asm.warnings,
    layout: asm.layout,
    errors: [],
  };
}
