// SPDX-License-Identifier: EUPL-1.2
// @ts-check
/**
 * Static Uxntal linter: walks the entry .tal file and its ~include tree
 * before assembly and reports structured violations.
 *
 * Rules:
 *   MISSING_STACK_SIGNATURE (error)  - top-level @routine without ( before -- after )
 *   ZERO_PAGE_REWIND        (error)  - |00 padding after |0100 was entered
 *   MISSING_METADATA_HEADER (warn)   - mode 'app': first instruction at |0100
 *                                      must be ;meta #06 DEO2
 *   MODULE_TOO_LARGE        (warn)   - single .tal file over 200 non-blank lines
 *   SUSPECT_REL_JUMP        (warn)   - ,&label JCN where ?&label is canonical
 *   BARE_LABEL_STORE        (error)  - bare label before STZ/STA/LDZ/LDA:
 *                                      the assembler compiles it as a jump
 */
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import * as path from "node:path";

/**
 * @typedef {Object} LintViolation
 * @property {string} file
 * @property {number} line
 * @property {string} rule
 * @property {'error' | 'warn'} severity
 * @property {string} message
 */

/**
 * @typedef {Object} LintResult
 * @property {LintViolation[]} violations
 * @property {number} files - number of .tal files visited (entry + ~includes)
 * @property {number} routines - number of top-level routines checked
 */

/**
 * Tokenize one source line: splits off whitespace-delimited tokens while
 * tracking Uxntal comment nesting and returns any comment text seen.
 * @param {string} line
 * @returns {{tokens: string[], inComment: boolean, commentText: string}}
 */
export function tokenizeLine(line, inComment = false) {
  /** @type {string[]} */
  const tokens = [];
  let commentText = "";
  let i = 0;
  let depth = inComment ? 1 : 0;
  while (i < line.length) {
    if (depth > 0) {
      const start = i;
      while (i < line.length && depth > 0) {
        if (line[i] === "(") depth++;
        else if (line[i] === ")") depth--;
        i++;
      }
      const end = depth === 0 ? i - 1 : i;
      commentText += line.slice(start, end);
      continue;
    }
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    if (line[i] === "(") {
      depth = 1;
      i++;
      continue;
    }
    const start = i;
    while (i < line.length && !/\s/.test(line[i])) i++;
    tokens.push(line.slice(start, i));
  }
  return { tokens, inComment: depth > 0, commentText };
}

/**
 * Does a token represent real executable content (an opcode)?
 * @param {string} token
 */
export function isOpcode(token) {
  return /^(BRK|LIT|INC|POP|NIP|SWP|ROT|DUP|OVR|EQU|NEQ|GTH|LTH|JMP|JCN|JSR|STH|LDZ|STZ|LDR|STR|LDA|STA|DEI|DEO|ADD|SUB|MUL|DIV|AND|ORA|EOR|SFT)(2|r|k|kr|rk|2k|2r|2kr)?$/.test(
    token,
  );
}

/**
 * Lint one file and its ~include tree.
 * @param {string} entryPath
 * @param {{mode?: 'app' | 'lib'}} [options]
 * @returns {Promise<LintResult>}
 */
export async function lint(entryPath, options = {}) {
  const mode = options.mode ?? "lib";
  /** @type {LintViolation[]} */
  const violations = [];
  /** @type {Set<string>} */
  const visited = new Set();
  let routines = 0;

  /**
   * @param {string} file
   */
  async function visit(file) {
    const resolved = path.resolve(file);
    if (visited.has(resolved)) return;
    visited.add(resolved);
    const src = await fs.readFile(resolved, "utf8");
    const lines = src.split("\n");
    let nonBlank = 0;
    let largeReported = false;
    let inComment = false;
    for (let li = 0; li < lines.length; li++) {
      const raw = lines[li];
      const lineNo = li + 1;
      if (raw.trim().length > 0) nonBlank++;
      if (nonBlank > 200 && !largeReported) {
        largeReported = true;
        violations.push({
          file: resolved,
          line: lineNo,
          rule: "MODULE_TOO_LARGE",
          severity: "warn",
          message: `file exceeds 200 non-blank lines (${nonBlank}); consider splitting with ~include`,
        });
      }
      const { tokens, commentText } = tokenizeLine(raw, inComment);
      inComment = checkOpenComment(raw, inComment);
      for (let t = 0; t < tokens.length; t++) {
        const token = tokens[t];
        if (token.startsWith("~") && token.length > 1) {
          // try including-file-relative, then process-CWD-relative
          // (the Drifblim include convention — mirrors uxntal.js)
          const inc = token.slice(1);
          const byFile = path.resolve(path.dirname(resolved), inc);
          const target = fsSync.existsSync(byFile) ? byFile : path.resolve(inc);
          await visit(target);
          continue;
        }
        if (token.startsWith("|")) {
          const addr = token.slice(1);
          if (/^0100/i.test(addr)) {
            inProgram = true;
          } else if (inProgram && /^00([0-9a-f]{0,2})?$/i.test(addr)) {
            violations.push({
              file: resolved,
              line: lineNo,
              rule: "ZERO_PAGE_REWIND",
              severity: "error",
              message: `|${addr} after |0100: zero-page layout must be declared before the program starts`,
            });
          }
        }
        if (token.startsWith("@") && !/^[A-Z]/.test(token.slice(1))) {
          routines++;
          checkStackSignature(
            lines,
            li,
            resolved,
            lineNo,
            token.slice(1),
            violations,
          );
        }
        if (token.startsWith(",&") && tokens[t + 1] === "JCN") {
          violations.push({
            file: resolved,
            line: lineNo,
            rule: "SUSPECT_REL_JUMP",
            severity: "warn",
            message: `${token} JCN: the canonical form is ?${token.slice(2)} (JCI)`,
          });
        }
        // a bare label followed by a load/store rune: the assembler
        // compiles a bare label as a JUMP, silently corrupting the flow
        // (the intended rune was .label for a zero-page cell)
        if (
          /^[a-z][\w-]*$/.test(token) &&
          !isOpcode(token) &&
          tokens[t + 1] &&
          /^(STZ2?|STA2?|LDZ2?|LDA2?)$/.test(tokens[t + 1])
        ) {
          violations.push({
            file: resolved,
            line: lineNo,
            rule: "BARE_LABEL_STORE",
            severity: "error",
            message: `bare ${token} before ${tokens[t + 1]}: a bare label compiles as a jump — did you mean .${token}?`,
          });
        }
      }
      void commentText;
    }
    if (mode === "app" && resolved === path.resolve(entryPath)) {
      checkMetadata(lines, resolved, violations);
    }
  }

  /** @type {boolean} */
  let inProgram = false;
  await visit(entryPath);
  return { violations, files: visited.size, routines };
}

/**
 * Recompute the comment state after processing a raw line.
 * @param {string} raw
 * @param {boolean} inComment
 */
export function checkOpenComment(raw, inComment) {
  let depth = inComment ? 1 : 0;
  for (const ch of raw) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
  }
  return depth > 0;
}

/** Does a signature comment carry a stack-effect separator (-- or ->)? */
function hasSignature(/** @type {string} */ sig) {
  return sig.includes("--") || sig.includes("->");
}

/**
 * stack comment. The comment may sit on the label line, on the line
 * above it, or on following lines before the first instruction. Pure
 * data labels (raw hex, strings, no opcodes) are exempt.
 * @param {string[]} lines
 * @param {number} labelIndex
 * @param {string} file
 * @param {number} lineNo
 * @param {string} name
 * @param {LintViolation[]} violations
 */
function checkStackSignature(
  lines,
  labelIndex,
  file,
  lineNo,
  name,
  violations,
) {
  /** @type {string} */
  let signature = "";
  let sawOpcode = false;
  // Comments on up to two preceding lines (stop at another label or code)
  for (let i = labelIndex - 1; i >= Math.max(0, labelIndex - 2); i--) {
    const { tokens, commentText } = tokenizeLine(lines[i], false);
    if (tokens.some((t) => t.startsWith("@") || isOpcode(t))) break;
    if (commentText) signature = commentText + " " + signature;
    else if (tokens.length > 0) break;
  }
  // Label line and up to three following lines
  for (let i = labelIndex; i < Math.min(lines.length, labelIndex + 4); i++) {
    const { tokens, commentText } = tokenizeLine(lines[i], false);
    signature += commentText;
    for (const token of tokens) {
      if (i === labelIndex && token === "@" + name) continue;
      if (token.startsWith("@") || token.startsWith("&")) return; // next label reached
      if (isOpcode(token)) sawOpcode = true;
    }
    if (sawOpcode) break;
    if (hasSignature(signature)) break;
  }
  if (sawOpcode && !hasSignature(signature)) {
    violations.push({
      file,
      line: lineNo,
      rule: "MISSING_STACK_SIGNATURE",
      severity: "error",
      message: `@${name} has no ( before -- after ) stack comment`,
    });
  }
}

/**
 * Verify the first instruction at |0100 is `;meta #06 DEO2`, that an
 * @meta label exists, and that the @meta block stays within 256 bytes,
 * for mode 'app'.
 * @param {string[]} lines
 * @param {string} file
 * @param {LintViolation[]} violations
 */
function checkMetadata(lines, file, violations) {
  const progIndex = lines.findIndex((l) => /(^|\s)\|0100(\s|$)/.test(l));
  if (progIndex < 0) return;
  const tokens = [];
  for (let i = progIndex; i < lines.length && tokens.length < 4; i++) {
    const { tokens: lineTokens } = tokenizeLine(lines[i], false);
    for (const t of lineTokens) {
      if (t.startsWith("|")) continue;
      tokens.push(t);
    }
  }
  const seq = tokens.slice(0, 3).join(" ");
  if (seq !== ";meta #06 DEO2") {
    violations.push({
      file,
      line: progIndex + 1,
      rule: "MISSING_METADATA_HEADER",
      severity: "warn",
      message: `first instruction at |0100 should be ";meta #06 DEO2" (Varvara metadata registration), got "${seq || "(none)"}"`,
    });
  }
  if (!lines.some((l) => /(^|\s)@meta\b/.test(l))) {
    violations.push({
      file,
      line: progIndex + 1,
      rule: "MISSING_METADATA_HEADER",
      severity: "warn",
      message:
        "no @meta label found; a Varvara application should carry a metadata block",
    });
    return;
  }
  // The metadata block must fit in 256 bytes (the ROM's metadata window).
  const metaIndex = lines.findIndex((l) => /(^|\s)@meta\b/.test(l));
  /** @type {string[]} */
  const metaTokens = [];
  for (let i = metaIndex; i < lines.length; i++) {
    const line = tokenizeLine(lines[i], false).tokens;
    const first = line[0];
    if (
      i > metaIndex &&
      line.length > 0 &&
      (first.startsWith("@") || first.startsWith("|"))
    )
      break; // next label or pad ends the block
    for (const token of line) {
      if (i === metaIndex && token === "@meta") continue;
      metaTokens.push(token);
    }
  }
  const bytes = estimateMetaBytes(metaTokens);
  if (bytes > 256) {
    violations.push({
      file,
      line: metaIndex + 1,
      rule: "MISSING_METADATA_HEADER",
      severity: "warn",
      message: `@meta block is about ${bytes} bytes; the metadata block must stay within 256 bytes`,
    });
  }
}

/**
 * Rough assembled byte count of a @meta block: hex byte pairs, string
 * literals (chars + NUL terminator per quoted run) and $nn reserves.
 * @param {string[]} tokens
 * @returns {number}
 */
function estimateMetaBytes(tokens) {
  let bytes = 0;
  for (const token of tokens) {
    if (/^[0-9a-fA-F]+$/.test(token) && token.length % 2 === 0) {
      bytes += token.length / 2;
    } else if (token.startsWith('"')) {
      bytes += token.length - 1 + 1; // chars + NUL terminator
    } else if (/^\$[0-9a-fA-F]+$/.test(token)) {
      bytes += parseInt(token.slice(1), 16);
    }
  }
  return bytes;
}
