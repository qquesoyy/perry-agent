import { execFile } from "node:child_process";
import { constants as fsConstants, type Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdtemp,
  open,
  readdir,
  rm,
  rmdir,
  type FileHandle,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { redactUrlAndSecrets } from "../security/redact.js";
import {
  assertInsideDir,
  FENCE_END,
  FENCE_START,
  isEnoent,
  isPlainObject,
  PERRY_SKILL_DIR_REGEX,
  upsertFencedBlock,
  writeFileAtomic,
} from "./detect.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_SELF_UPDATE_SOURCE =
  "https://github.com/qquesoyy/perry-agent-workspace-template.git";
export const DEFAULT_SELF_UPDATE_REF = "main";
export const MANAGED_WORKFLOW_FILES = [
  "perry-automerge.yml",
  "perry-update.yml",
] as const;
export const WORKSPACE_PLUGIN_FILES = [
  ".agents/plugins/perry-workspace/plugin.json",
  ".agents/plugins/perry-workspace/mcp_config.json",
] as const;
export const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;

const MAX_RULE_BYTES = 4000;
const MAX_PLUGIN_FILE_BYTES = 64 * 1024;
const MAX_PLUGIN_SCRIPT_BYTES = 4096;
const ALLOWED_PLUGIN_NODE_BUILTINS = new Set([
  "node:fs",
  "node:path",
  "node:child_process",
]);
const PLUGIN_SECRET_PATTERNS = [
  /PERRY_VAULT_KEY/,
  /perry_v1_[A-Za-z0-9_-]+/,
  /(?<![A-Za-z0-9])(?:ghp_|github_pat_|ghs_|gho_|ghu_)[A-Za-z0-9_]+/,
] as const;
const PLUGIN_DYNAMIC_CODE_PATTERNS = [/\beval\b/, /\bFunction\b/] as const;
const BUNDLE_REL_PATH = ".perry/bin/perry.mjs";
const VERSION_REL_PATH = ".perry/version.json";
const RULE_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
const SKILL_ROOTS = [
  ".agents/skills",
  ".claude/skills",
  ".codex/skills",
] as const;

const REF_REGEX = /^[A-Za-z0-9._/-]{1,128}$/;
const GIT_URL_PREFIXES = ["https://", "ssh://", "git@", "file://"] as const;
const URL_SCHEME_REGEX = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const GIT_SCP_URL_REGEX = /^git@([A-Za-z0-9][A-Za-z0-9.-]*):([^\s]+)$/;
const CONTROL_OR_WS_REGEX = /[\s\0-\x1f\x7f]/;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "yield",
  "await",
  "in",
  "instanceof",
  "new",
  "of",
  "else",
  "do",
]);
const COND_KEYWORDS = new Set([
  "if",
  "while",
  "for",
  "with",
  "switch",
  "catch",
]);
const BLOCK_KEYWORDS = new Set(["else", "do", "try", "finally", "catch"]);
const ASI_KEYWORDS = new Set([
  "return",
  "throw",
  "break",
  "continue",
  "yield",
]);

export { redactUrlAndSecrets };

export interface SelfUpdateOptions {
  workspaceDir?: string;
  source?: string;
  ref?: string;
  dryRun?: boolean;
  skipWorkflows?: boolean;
}

export interface SelfUpdateResult {
  source: string;
  ref: string;
  dryRun: boolean;
  skipWorkflows: boolean;
  fromVersion: string | null;
  toVersion: string;
  changed: boolean;
  updated: string[];
  removed: string[];
  skippedWorkflows: string[];
}

interface PlannedWrite {
  relPosix: string;
  content: string;
  mode: number;
  forceMode?: boolean;
}

interface PlannedRemoval {
  relPosix: string;
  kind: "dir" | "file";
  stopDirRelPosix?: string;
}

interface SkillTree {
  files: Map<string, Buffer>;
  dirs: Set<string>;
}

export function validateSelfUpdateRef(ref: string): string {
  if (
    typeof ref !== "string" ||
    !REF_REGEX.test(ref) ||
    ref.startsWith("-") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".lock") ||
    ref.includes("..") ||
    ref.includes("@{") ||
    ref.includes("//")
  ) {
    throw new Error(
      `Invalid self-update ref: ${JSON.stringify(redactUrlAndSecrets(ref))}`
    );
  }
  return ref;
}

export async function validateSelfUpdateSource(
  source: string
): Promise<{ kind: "local_dir" | "git_url"; value: string }> {
  if (typeof source !== "string") {
    throw new Error("Invalid self-update source: expected string");
  }
  const trimmed = source.trim();
  if (trimmed.length === 0) {
    throw new Error("Invalid self-update source: cannot be empty");
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid self-update source: cannot start with '-'`);
  }
  if (trimmed.toLowerCase().startsWith("http://")) {
    throw new Error(
      "Invalid self-update source: plaintext http:// is not allowed"
    );
  }
  if (GIT_URL_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    if (CONTROL_OR_WS_REGEX.test(trimmed)) {
      throw new Error(
        "Invalid self-update source URL: contains whitespace or control characters"
      );
    }
    if (trimmed.startsWith("git@")) {
      const match = GIT_SCP_URL_REGEX.exec(trimmed);
      if (!match || match[2].startsWith("-")) {
        throw new Error(
          `Invalid self-update source URL: ${redactUrlAndSecrets(trimmed)}`
        );
      }
      return { kind: "git_url", value: trimmed };
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(
        `Invalid self-update source URL: ${redactUrlAndSecrets(trimmed)}`
      );
    }
    if (trimmed.startsWith("file://")) {
      if (
        !parsed.pathname ||
        parsed.pathname === "/" ||
        parsed.hostname.startsWith("-")
      ) {
        throw new Error(
          `Invalid self-update source URL: ${redactUrlAndSecrets(trimmed)}`
        );
      }
    } else if (
      !parsed.hostname ||
      parsed.hostname.startsWith("-") ||
      !parsed.pathname ||
      parsed.pathname === "/"
    ) {
      throw new Error(
        `Invalid self-update source URL: ${redactUrlAndSecrets(trimmed)}`
      );
    }
    return { kind: "git_url", value: trimmed };
  }

  if (URL_SCHEME_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid self-update source URL: ${redactUrlAndSecrets(trimmed)}`
    );
  }

  const resolved = path.resolve(trimmed);
  let st: Stats;
  try {
    st = await lstat(resolved);
  } catch {
    throw new Error(
      `Self-update source directory does not exist: ${redactUrlAndSecrets(resolved)}`
    );
  }
  if (st.isSymbolicLink()) {
    throw new Error(
      `Refusing symlink at self-update source directory: ${redactUrlAndSecrets(resolved)}`
    );
  }
  if (!st.isDirectory()) {
    throw new Error(
      `Self-update source path is not a directory: ${redactUrlAndSecrets(resolved)}`
    );
  }
  return { kind: "local_dir", value: resolved };
}

function isIdentStart(src: string, idx: number): boolean {
  const code = src.charCodeAt(idx);
  if (
    code === 95 || // _
    code === 36 || // $
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) // a-z
  ) {
    return true;
  }
  return code >= 128 && !/\s/.test(src[idx]);
}

function isIdentPart(src: string, idx: number): boolean {
  const code = src.charCodeAt(idx);
  if (code >= 48 && code <= 57) return true;
  return isIdentStart(src, idx);
}

function skipTrivia(src: string, start: number): number {
  const n = src.length;
  let pos = start;
  while (pos < n) {
    const ch = src[pos];
    const code = ch.charCodeAt(0);
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "\f" ||
      ch === "\v" ||
      (code >= 128 && /\s/.test(ch))
    ) {
      pos += 1;
      continue;
    }
    if (ch === "/" && src[pos + 1] === "/") {
      pos += 2;
      while (pos < n && src[pos] !== "\n" && src[pos] !== "\r") {
        pos += 1;
      }
      continue;
    }
    if (ch === "/" && src[pos + 1] === "*") {
      pos += 2;
      const end = src.indexOf("*/", pos);
      pos = end === -1 ? n : end + 2;
      continue;
    }
    break;
  }
  return pos;
}

function skipQuotedString(src: string, start: number): number {
  const n = src.length;
  const quote = src[start];
  let pos = start + 1;
  while (pos < n) {
    const ch = src[pos];
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (quote !== "`" && (ch === "\n" || ch === "\r")) {
      return pos + 1;
    }
    if (ch === quote) {
      return pos + 1;
    }
    pos += 1;
  }
  return n;
}

function readStaticSpecifier(
  src: string,
  start: number
):
  | { ok: true; value: string; end: number }
  | { ok: false; label: string; end: number } {
  const n = src.length;
  const quote = src[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") {
    return { ok: false, label: "non-literal", end: start };
  }
  let pos = start + 1;
  let hasEscape = false;
  while (pos < n) {
    const ch = src[pos];
    if (ch === "\\") {
      hasEscape = true;
      pos += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && src[pos + 1] === "{") {
      return {
        ok: false,
        label: "non-literal template expression",
        end: pos + 2,
      };
    }
    if (quote !== "`" && (ch === "\n" || ch === "\r")) {
      return { ok: false, label: "unterminated specifier", end: pos };
    }
    if (ch === quote) {
      if (hasEscape) {
        return { ok: false, label: "escaped specifier", end: pos + 1 };
      }
      return { ok: true, value: src.slice(start + 1, pos), end: pos + 1 };
    }
    pos += 1;
  }
  return { ok: false, label: "unterminated specifier", end: n };
}

function readDecodedStringLiteral(
  src: string,
  start: number
): { value: string; end: number } {
  const n = src.length;
  const quote = src[start];
  let pos = start + 1;
  let value = "";
  while (pos < n) {
    const ch = src[pos];
    if (ch === "\\") {
      if (pos + 1 >= n) {
        return { value, end: n };
      }
      const next = src[pos + 1];
      if (next === "\n" || next === "\u2028" || next === "\u2029") {
        pos += 2;
        continue;
      }
      if (next === "\r") {
        pos += src[pos + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (next === "x" && pos + 3 < n) {
        const hex = src.slice(pos + 2, pos + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          value += String.fromCharCode(parseInt(hex, 16));
          pos += 4;
          continue;
        }
      }
      if (next === "u" && pos + 2 < n) {
        if (src[pos + 2] === "{") {
          let cp = 0;
          let scan = pos + 3;
          let digits = 0;
          let valid = true;
          while (scan < n && src[scan] !== "}") {
            const c = src.charCodeAt(scan);
            let digit = -1;
            if (c >= 48 && c <= 57) digit = c - 48;
            else if (c >= 65 && c <= 70) digit = c - 55;
            else if (c >= 97 && c <= 102) digit = c - 87;
            else {
              valid = false;
              break;
            }
            digits += 1;
            cp = cp <= 0x10ffff ? cp * 16 + digit : 0x110000;
            scan += 1;
          }
          if (
            valid &&
            digits > 0 &&
            scan < n &&
            src[scan] === "}" &&
            cp <= 0x10ffff
          ) {
            value += String.fromCodePoint(cp);
            pos = scan + 1;
            continue;
          }
          pos = scan;
          continue;
        }
        if (pos + 5 < n) {
          const hex = src.slice(pos + 2, pos + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            value += String.fromCharCode(parseInt(hex, 16));
            pos += 6;
            continue;
          }
        }
      }
      switch (next) {
        case "n":
          value += "\n";
          break;
        case "r":
          value += "\r";
          break;
        case "t":
          value += "\t";
          break;
        case "b":
          value += "\b";
          break;
        case "f":
          value += "\f";
          break;
        case "v":
          value += "\v";
          break;
        case "0":
          value += "\0";
          break;
        default:
          value += next;
          break;
      }
      pos += 2;
      continue;
    }
    if (quote !== "`" && (ch === "\n" || ch === "\r")) {
      return { value, end: pos + 1 };
    }
    if (ch === quote) {
      return { value, end: pos + 1 };
    }
    value += ch;
    pos += 1;
  }
  return { value, end: n };
}

function validateNodeSpecifier(
  spec: string,
  violations: Set<string>,
  allowedNodeBuiltins?: ReadonlySet<string>
): void {
  if (allowedNodeBuiltins) {
    if (!allowedNodeBuiltins.has(spec)) {
      violations.add(
        spec.startsWith("node:")
          ? `Disallowed built-in module "${spec}" in workspace plugin launcher`
          : spec
      );
    }
    return;
  }
  if (spec === "node:module") {
    violations.add(
      'Disallowed built-in module "node:module" in workspace bundle'
    );
    return;
  }
  if (!spec.startsWith("node:")) {
    violations.add(spec);
  }
}

function scanBundleImports(
  content: string,
  opts?: { allowedNodeBuiltins?: ReadonlySet<string> }
): string[] {
  const n = content.length;
  const violations = new Set<string>();
  const braceStack: Array<"block" | "expr" | "template"> = [];
  const parenStack: Array<"cond" | "fn_decl" | "expr"> = [];

  const firstNewline = content.indexOf("\n");
  let i = content.startsWith("#!")
    ? firstNewline === -1
      ? n
      : firstNewline + 1
    : 0;
  let bracketDepth = 0;
  let canStartRegex = true;
  let atStmtStart = true;
  let nextBraceIsBlock = false;
  let prevIsDot = false;
  let lastIdentWasCond = false;
  let lastIdentWasFor = false;
  let lastIdentWasAsiKeyword = false;
  let pendingCaseLabel = false;
  let ternaryDepth = 0;
  let prevWasStmtStartIdent = false;
  let hadNewline = false;
  let pendingExportDecl = false;
  let pendingAsyncDecl = false;
  let pendingFnDecl = false;
  let pendingClassDecl = false;

  const inStatementContainer = (): boolean =>
    parenStack.length === 0 &&
    bracketDepth === 0 &&
    (braceStack.length === 0 ||
      braceStack[braceStack.length - 1] === "block");

  const resetFlags = (opts: {
    regex: boolean;
    stmtStart?: boolean;
    nextBlock?: boolean;
    dot?: boolean;
    cond?: boolean;
    forKw?: boolean;
    asi?: boolean;
    stmtIdent?: boolean;
    keepExport?: boolean;
    keepAsync?: boolean;
    keepFn?: boolean;
    keepClass?: boolean;
  }): void => {
    canStartRegex = opts.regex;
    atStmtStart = opts.stmtStart ?? false;
    nextBraceIsBlock = opts.nextBlock ?? false;
    prevIsDot = opts.dot ?? false;
    lastIdentWasCond = opts.cond ?? false;
    lastIdentWasFor = opts.forKw ?? false;
    lastIdentWasAsiKeyword = opts.asi ?? false;
    prevWasStmtStartIdent = opts.stmtIdent ?? false;
    if (!opts.keepExport) pendingExportDecl = false;
    if (!opts.keepAsync) pendingAsyncDecl = false;
    if (!opts.keepFn) pendingFnDecl = false;
    if (!opts.keepClass) pendingClassDecl = false;
  };

  const validateCallSpecifier = (
    kind: "import" | "require",
    openParenPos: number
  ): number => {
    const argPos = skipTrivia(content, openParenPos + 1);
    const spec = readStaticSpecifier(content, argPos);
    if (!spec.ok) {
      violations.add(`${kind}(${spec.label})`);
      return argPos;
    }
    const afterSpec = skipTrivia(content, spec.end);
    if (content[afterSpec] !== ")") {
      violations.add(`${kind}(non-literal expression)`);
      return spec.end;
    }
    validateNodeSpecifier(spec.value, violations, opts?.allowedNodeBuiltins);
    return afterSpec + 1;
  };

  const validateFromSpecifier = (
    kind: "import" | "export",
    afterFromPos: number
  ): number => {
    const specPos = skipTrivia(content, afterFromPos);
    const spec = readStaticSpecifier(content, specPos);
    if (!spec.ok) {
      violations.add(`${kind}(${spec.label})`);
      return specPos;
    }
    validateNodeSpecifier(spec.value, violations, opts?.allowedNodeBuiltins);
    return spec.end;
  };

  const readIdent = (start: number): { ident: string; end: number } => {
    let end = start + 1;
    while (end < n && isIdentPart(content, end)) {
      end += 1;
    }
    return { ident: content.slice(start, end), end };
  };

  const scanTemplateBody = (start: number): number => {
    let pos = start;
    while (pos < n) {
      const ch = content[pos];
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === "`") {
        resetFlags({ regex: false });
        hadNewline = false;
        return pos + 1;
      }
      if (ch === "$" && content[pos + 1] === "{") {
        braceStack.push("template");
        resetFlags({ regex: true });
        hadNewline = false;
        return pos + 2;
      }
      pos += 1;
    }
    return n;
  };

  while (i < n) {
    const ch = content[i];
    const code = ch.charCodeAt(0);

    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\n" ||
      ch === "\r" ||
      ch === "\f" ||
      ch === "\v" ||
      (code >= 128 && /\s/.test(ch))
    ) {
      if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
        hadNewline = true;
      }
      i += 1;
      continue;
    }

    if (ch === "/" && content[i + 1] === "/") {
      i += 2;
      while (i < n && content[i] !== "\n" && content[i] !== "\r") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && content[i + 1] === "*") {
      i += 2;
      const end = content.indexOf("*/", i);
      const commentEnd = end === -1 ? n : end;
      for (let k = i; k < commentEnd; k += 1) {
        const cc = content[k];
        if (cc === "\n" || cc === "\r" || cc === "\u2028" || cc === "\u2029") {
          hadNewline = true;
          break;
        }
      }
      i = end === -1 ? n : end + 2;
      continue;
    }

    const tokenHadNewline = hadNewline;
    hadNewline = false;

    if (ch === "/") {
      if (canStartRegex) {
        i += 1;
        let inCharClass = false;
        while (i < n) {
          const rch = content[i];
          if (rch === "\\") {
            i += 2;
            continue;
          }
          if (rch === "\n" || rch === "\r") {
            break;
          }
          if (rch === "[") {
            inCharClass = true;
          } else if (rch === "]") {
            inCharClass = false;
          } else if (rch === "/" && !inCharClass) {
            i += 1;
            while (i < n && /[A-Za-z]/.test(content[i])) {
              i += 1;
            }
            break;
          }
          i += 1;
        }
        resetFlags({ regex: false });
        continue;
      }
      resetFlags({ regex: true });
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      i = skipQuotedString(content, i);
      resetFlags({ regex: false });
      continue;
    }

    if (ch === "`") {
      i = scanTemplateBody(i + 1);
      continue;
    }

    if (isIdentStart(content, i)) {
      const isPropertyAccess = prevIsDot;
      const wasAtStmtStart = atStmtStart;
      const wasAfterExportDecl = pendingExportDecl;
      const wasAfterAsyncDecl = pendingAsyncDecl;
      prevIsDot = false;
      const { ident, end } = readIdent(i);

      if (ident === "createRequire" || ident === "getBuiltinModule") {
        violations.add(ident);
      }
      if (
        opts?.allowedNodeBuiltins &&
        (ident === "binding" || ident === "_linkedBinding")
      ) {
        violations.add(ident);
      }

      if (!isPropertyAccess && ident === "import") {
        const afterImport = skipTrivia(content, end);
        const nextCh = content[afterImport];
        if (nextCh === "(") {
          i = validateCallSpecifier("import", afterImport);
          resetFlags({ regex: false });
          continue;
        }
        if (nextCh === ".") {
          i = end;
          resetFlags({ regex: false });
          continue;
        }
        if (nextCh === ":") {
          i = afterImport + 1;
          resetFlags({ regex: true, stmtStart: prevWasStmtStartIdent });
          continue;
        }
        if (nextCh === '"' || nextCh === "'" || nextCh === "`") {
          i = validateFromSpecifier("import", afterImport);
          resetFlags({ regex: false, stmtStart: inStatementContainer() });
          continue;
        }

        let j = afterImport;
        let braceDepth = 0;
        let sawBinding = false;
        let sawCloseBrace = false;
        let done = false;
        while (j < n) {
          j = skipTrivia(content, j);
          if (j >= n) break;
          const ich = content[j];
          if (ich === "{") {
            braceDepth += 1;
            sawBinding = true;
            j += 1;
            continue;
          }
          if (ich === "}") {
            if (braceDepth > 0) braceDepth -= 1;
            if (braceDepth === 0) sawCloseBrace = true;
            j += 1;
            continue;
          }
          if (ich === "," || ich === "*") {
            sawBinding = true;
            j += 1;
            continue;
          }
          if (ich === '"' || ich === "'" || ich === "`") {
            if (braceDepth > 0) {
              const str = readDecodedStringLiteral(content, j);
              if (str.value === "createRequire") {
                violations.add("createRequire");
              }
              j = str.end;
              continue;
            }
            break;
          }
          if (isIdentStart(content, j)) {
            const clauseTok = readIdent(j);
            if (clauseTok.ident === "createRequire") {
              violations.add("createRequire");
            }
            if (braceDepth === 0 && clauseTok.ident === "from") {
              const peek = skipTrivia(content, clauseTok.end);
              if (
                sawCloseBrace ||
                sawBinding ||
                content[peek] === '"' ||
                content[peek] === "'" ||
                content[peek] === "`"
              ) {
                i = validateFromSpecifier("import", clauseTok.end);
                done = true;
                break;
              }
            }
            sawBinding = true;
            j = clauseTok.end;
            continue;
          }
          break;
        }
        if (!done) {
          violations.add("import(unparsed)");
          i = j;
        }
        resetFlags({ regex: false, stmtStart: inStatementContainer() });
        continue;
      }

      if (!isPropertyAccess && ident === "export") {
        const afterExport = skipTrivia(content, end);
        const nextCh = content[afterExport];
        if (nextCh === ":") {
          i = afterExport + 1;
          resetFlags({ regex: true, stmtStart: prevWasStmtStartIdent });
          continue;
        }
        if (nextCh === "*") {
          let j = skipTrivia(content, afterExport + 1);
          let kw = "";
          let kwEnd = j;
          if (j < n && isIdentStart(content, j)) {
            const tok = readIdent(j);
            kw = tok.ident;
            kwEnd = tok.end;
            if (kw === "as") {
              j = skipTrivia(content, kwEnd);
              if (
                content[j] === '"' ||
                content[j] === "'" ||
                content[j] === "`"
              ) {
                const str = readDecodedStringLiteral(content, j);
                if (str.value === "createRequire") {
                  violations.add("createRequire");
                }
                j = str.end;
              } else if (j < n && isIdentStart(content, j)) {
                const nsTok = readIdent(j);
                if (nsTok.ident === "createRequire") {
                  violations.add("createRequire");
                }
                j = nsTok.end;
              }
              j = skipTrivia(content, j);
              if (j < n && isIdentStart(content, j)) {
                const fromTok = readIdent(j);
                kw = fromTok.ident;
                kwEnd = fromTok.end;
              } else {
                kw = "";
              }
            }
          }
          if (kw === "from") {
            i = validateFromSpecifier("export", kwEnd);
          } else {
            violations.add("export(unparsed)");
            i = j;
          }
          resetFlags({ regex: false, stmtStart: inStatementContainer() });
          continue;
        }
        if (nextCh === "{") {
          let j = afterExport + 1;
          let braceDepth = 1;
          while (j < n && braceDepth > 0) {
            j = skipTrivia(content, j);
            if (j >= n) break;
            const ech = content[j];
            if (ech === "{") {
              braceDepth += 1;
              j += 1;
            } else if (ech === "}") {
              braceDepth -= 1;
              j += 1;
            } else if (ech === '"' || ech === "'" || ech === "`") {
              const str = readDecodedStringLiteral(content, j);
              if (str.value === "createRequire") {
                violations.add("createRequire");
              }
              j = str.end;
            } else if (isIdentStart(content, j)) {
              const eTok = readIdent(j);
              if (eTok.ident === "createRequire") {
                violations.add("createRequire");
              }
              j = eTok.end;
            } else {
              j += 1;
            }
          }
          const afterBrace = skipTrivia(content, j);
          if (afterBrace < n && isIdentStart(content, afterBrace)) {
            const maybeFrom = readIdent(afterBrace);
            if (maybeFrom.ident === "from") {
              i = validateFromSpecifier("export", maybeFrom.end);
              resetFlags({ regex: false, stmtStart: inStatementContainer() });
              continue;
            }
          }
          i = afterBrace;
          resetFlags({ regex: false, stmtStart: inStatementContainer() });
          continue;
        }
        i = afterExport;
        resetFlags({ regex: true });
        pendingExportDecl = true;
        continue;
      }

      if (ident === "require") {
        if (opts?.allowedNodeBuiltins) {
          if (isPropertyAccess) {
            violations.add("require(property-access)");
            i = end;
            resetFlags({ regex: false });
            continue;
          }
          const afterReq = skipTrivia(content, end);
          if (content[afterReq] !== "(") {
            violations.add("require(non-direct-call)");
            i = end;
            resetFlags({ regex: false });
            continue;
          }
          i = validateCallSpecifier("require", afterReq);
          resetFlags({ regex: false });
          continue;
        }
        if (!isPropertyAccess) {
          const afterReq = skipTrivia(content, end);
          let callParenPos = -1;
          if (content[afterReq] === "(") {
            callParenPos = afterReq;
          } else if (content[afterReq] === "?" && content[afterReq + 1] === ".") {
            const afterOpt = skipTrivia(content, afterReq + 2);
            if (content[afterOpt] === "(") {
              callParenPos = afterOpt;
            }
          }
          if (callParenPos !== -1) {
            i = validateCallSpecifier("require", callParenPos);
            resetFlags({ regex: false });
            continue;
          }
        }
      }

      const isDeclPos =
        wasAtStmtStart ||
        (tokenHadNewline && !canStartRegex && inStatementContainer());
      const isDefaultAfterExport =
        !isPropertyAccess && ident === "default" && wasAfterExportDecl;
      const isAsyncDecl =
        !isPropertyAccess &&
        ident === "async" &&
        (isDeclPos || wasAfterExportDecl);
      const isFnDecl =
        !isPropertyAccess &&
        ident === "function" &&
        (isDeclPos || wasAfterExportDecl || wasAfterAsyncDecl);
      const isClassDecl =
        !isPropertyAccess &&
        ident === "class" &&
        (isDeclPos || wasAfterExportDecl);
      const isForKw = !isPropertyAccess && ident === "for";
      const isForAwait =
        !isPropertyAccess && ident === "await" && lastIdentWasFor;
      const isCaseLabel =
        !isPropertyAccess &&
        (ident === "case" || (ident === "default" && !wasAfterExportDecl)) &&
        inStatementContainer();
      const isKeyword =
        !isPropertyAccess &&
        (COND_KEYWORDS.has(ident) ||
          BLOCK_KEYWORDS.has(ident) ||
          REGEX_PRECEDING_KEYWORDS.has(ident));
      const keepFn = pendingFnDecl && !isFnDecl && !isClassDecl && !isAsyncDecl;
      const keepClass =
        pendingClassDecl && !isFnDecl && !isClassDecl && !isAsyncDecl;

      resetFlags({
        regex:
          isDefaultAfterExport ||
          (!isPropertyAccess && REGEX_PRECEDING_KEYWORDS.has(ident)),
        cond: (!isPropertyAccess && COND_KEYWORDS.has(ident)) || isForAwait,
        forKw: isForKw,
        asi: !isPropertyAccess && ASI_KEYWORDS.has(ident),
        nextBlock: !isPropertyAccess && BLOCK_KEYWORDS.has(ident),
        stmtIdent: wasAtStmtStart && !isPropertyAccess && !isKeyword,
        keepExport: isDefaultAfterExport,
        keepFn,
        keepClass,
      });
      if (isCaseLabel) pendingCaseLabel = true;
      if (isAsyncDecl) pendingAsyncDecl = true;
      if (isFnDecl) pendingFnDecl = true;
      if (isClassDecl) pendingClassDecl = true;
      i = end;
      continue;
    }

    if (code >= 48 && code <= 57) {
      i += 1;
      while (i < n) {
        const nch = content[i];
        const ncode = nch.charCodeAt(0);
        if (
          (ncode >= 48 && ncode <= 57) ||
          (ncode >= 65 && ncode <= 90) ||
          (ncode >= 97 && ncode <= 122) ||
          ncode === 95
        ) {
          i += 1;
          continue;
        }
        if (
          nch === "." &&
          i + 1 < n &&
          content.charCodeAt(i + 1) >= 48 &&
          content.charCodeAt(i + 1) <= 57
        ) {
          i += 1;
          continue;
        }
        break;
      }
      resetFlags({ regex: false });
      continue;
    }

    if (ch === ".") {
      if (content[i + 1] === "." && content[i + 2] === ".") {
        i += 3;
        resetFlags({ regex: true });
      } else {
        i += 1;
        resetFlags({ regex: false, dot: true, keepClass: pendingClassDecl });
      }
      continue;
    }

    if (ch === "(") {
      parenStack.push(
        lastIdentWasCond ? "cond" : pendingFnDecl ? "fn_decl" : "expr"
      );
      resetFlags({ regex: true, keepClass: pendingClassDecl });
      i += 1;
      continue;
    }
    if (ch === ")") {
      const parenKind = parenStack.pop() ?? "expr";
      resetFlags({
        regex: parenKind === "cond",
        stmtStart: parenKind === "cond",
        nextBlock: parenKind === "fn_decl",
        keepClass: pendingClassDecl,
      });
      i += 1;
      continue;
    }
    if (ch === "{") {
      const isBlock =
        nextBraceIsBlock ||
        atStmtStart ||
        (tokenHadNewline &&
          (!canStartRegex || lastIdentWasAsiKeyword) &&
          inStatementContainer()) ||
        (pendingClassDecl && parenStack.length === 0 && bracketDepth === 0);
      if (isBlock) pendingCaseLabel = false;
      braceStack.push(isBlock ? "block" : "expr");
      resetFlags({
        regex: true,
        stmtStart: isBlock,
        keepClass:
          pendingClassDecl &&
          (!isBlock || parenStack.length > 0 || bracketDepth > 0),
      });
      i += 1;
      continue;
    }
    if (ch === "}") {
      const kind = braceStack.pop();
      if (kind === "template") {
        i = scanTemplateBody(i + 1);
        continue;
      }
      const wasBlock = kind === "block";
      if (wasBlock) pendingCaseLabel = false;
      resetFlags({
        regex: wasBlock,
        stmtStart: wasBlock && inStatementContainer(),
        keepClass: pendingClassDecl,
      });
      i += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      resetFlags({ regex: true, keepClass: pendingClassDecl });
      i += 1;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      resetFlags({ regex: false, keepClass: pendingClassDecl });
      i += 1;
      continue;
    }
    if (ch === ";") {
      pendingCaseLabel = false;
      resetFlags({ regex: true, stmtStart: inStatementContainer() });
      i += 1;
      continue;
    }
    if (ch === "?") {
      if (content[i + 1] === "?") {
        resetFlags({ regex: true });
        i += 2;
        continue;
      }
      if (
        content[i + 1] !== "." &&
        braceStack[braceStack.length - 1] !== "expr"
      ) {
        ternaryDepth += 1;
      }
      resetFlags({ regex: true });
      i += 1;
      continue;
    }
    if (ch === ":") {
      const inNonExprBrace = braceStack[braceStack.length - 1] !== "expr";
      let isCaseColon = false;
      if (inNonExprBrace) {
        if (ternaryDepth > 0) {
          ternaryDepth -= 1;
        } else if (pendingCaseLabel && inStatementContainer()) {
          isCaseColon = true;
          pendingCaseLabel = false;
        }
      }
      resetFlags({
        regex: true,
        stmtStart: prevWasStmtStartIdent || isCaseColon,
      });
      i += 1;
      continue;
    }
    if (ch === "*" && pendingFnDecl) {
      resetFlags({ regex: false, keepFn: true });
      i += 1;
      continue;
    }
    if (ch === "=" && content[i + 1] === ">") {
      resetFlags({ regex: true, nextBlock: true, keepClass: pendingClassDecl });
      i += 2;
      continue;
    }
    if ((ch === "+" || ch === "-") && content[i + 1] === ch) {
      resetFlags({ regex: false });
      i += 2;
      continue;
    }

    resetFlags({ regex: true });
    i += 1;
  }

  return [...violations].sort();
}

// Linear O(n) static import hygiene / defense-in-depth check, not a JS execution sandbox.
// Bundle authenticity comes from HTTPS/SSH upstream sources and human PR review.
export function validateBundleText(content: string, byteLength: number): void {
  if (
    !Number.isFinite(byteLength) ||
    byteLength <= 0 ||
    byteLength > MAX_BUNDLE_BYTES ||
    Buffer.byteLength(content, "utf8") > MAX_BUNDLE_BYTES
  ) {
    throw new Error(
      `Invalid bundle size: must be between 1 and ${MAX_BUNDLE_BYTES} bytes`
    );
  }
  if (!content.startsWith("#!/usr/bin/env node\n")) {
    throw new Error(
      'Invalid bundle: must start with "#!/usr/bin/env node\\n"'
    );
  }

  const violations = scanBundleImports(content);
  if (violations.length > 0) {
    const hasDisallowedBuiltin = violations.some((v) =>
      v.startsWith("Disallowed built-in module ")
    );
    if (hasDisallowedBuiltin && violations.length === 1) {
      throw new Error(`Invalid bundle: ${violations[0]}`);
    }
    throw new Error(
      `Invalid bundle: contains ${hasDisallowedBuiltin ? "disallowed" : "non-node:*"} import(s): ${violations.join(", ")}`
    );
  }
}

function joinPosix(baseDir: string, relPosix: string): string {
  return path.join(baseDir, ...relPosix.split("/"));
}

async function statNoSymlink(
  baseDir: string,
  relPosix: string,
  label: string
): Promise<Stats | null> {
  const parts = relPosix.split("/").filter((part) => part.length > 0);
  let current = path.resolve(baseDir);
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]);
    assertInsideDir(baseDir, current);
    let st: Stats;
    try {
      st = await lstat(current);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink at ${label} path: ${relPosix}`);
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw new Error(
        `Expected directory parent at ${label} path: ${relPosix}`
      );
    }
    if (i === parts.length - 1) {
      return st;
    }
  }
  return null;
}

async function readRegularFileWithStatNoSymlink(
  baseDir: string,
  relPosix: string,
  label: string,
  maxBytes?: number
): Promise<{ buf: Buffer; st: Stats } | null> {
  const parts = relPosix.split("/").filter((part) => part.length > 0);
  if (parts.length === 0) {
    throw new Error(`Invalid empty path at ${label}`);
  }
  let current = path.resolve(baseDir);
  for (let i = 0; i < parts.length - 1; i += 1) {
    current = path.join(current, parts[i]);
    assertInsideDir(baseDir, current);
    let st: Stats;
    try {
      st = await lstat(current);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink at ${label} path: ${relPosix}`);
    }
    if (!st.isDirectory()) {
      throw new Error(
        `Expected directory parent at ${label} path: ${relPosix}`
      );
    }
  }

  const fullPath = path.join(current, parts[parts.length - 1]);
  assertInsideDir(baseDir, fullPath);
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0;
  if (noFollowFlag === 0) {
    let leafStat: Stats;
    try {
      leafStat = await lstat(fullPath);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
    if (leafStat.isSymbolicLink()) {
      throw new Error(`Refusing symlink at ${label} path: ${relPosix}`);
    }
  }

  let fh: FileHandle;
  try {
    fh = await open(fullPath, fsConstants.O_RDONLY | noFollowFlag);
  } catch (err) {
    if (isEnoent(err)) return null;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new Error(`Refusing symlink at ${label} path: ${relPosix}`);
    }
    throw err;
  }

  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`Expected regular file at ${label} path: ${relPosix}`);
    }
    if (maxBytes !== undefined && st.size > maxBytes) {
      throw new Error(
        `File exceeds maximum allowed size (${maxBytes} bytes) at ${label} path: ${relPosix}`
      );
    }
    const buf = await fh.readFile();
    if (maxBytes !== undefined && buf.byteLength > maxBytes) {
      throw new Error(
        `File exceeds maximum allowed size (${maxBytes} bytes) at ${label} path: ${relPosix}`
      );
    }
    return { buf, st };
  } finally {
    await fh.close();
  }
}

async function readRegularFileNoSymlink(
  baseDir: string,
  relPosix: string,
  label: string,
  maxBytes?: number
): Promise<Buffer | null> {
  const result = await readRegularFileWithStatNoSymlink(
    baseDir,
    relPosix,
    label,
    maxBytes
  );
  return result ? result.buf : null;
}

async function requireUpstreamFile(
  stageDir: string,
  relPosix: string,
  maxBytes?: number
): Promise<Buffer> {
  const buf = await readRegularFileNoSymlink(
    stageDir,
    relPosix,
    "upstream",
    maxBytes
  );
  if (!buf) {
    throw new Error(`Missing required upstream file: ${relPosix}`);
  }
  return buf;
}

function parseUpstreamVersion(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in upstream ${VERSION_REL_PATH}`);
  }
  if (
    !isPlainObject(parsed) ||
    parsed.name !== "perry-agent" ||
    parsed.schema_ver !== 1 ||
    typeof parsed.version !== "string" ||
    parsed.version.trim().length === 0
  ) {
    throw new Error(
      `Invalid upstream ${VERSION_REL_PATH}: expected name="perry-agent", non-empty version, schema_ver=1`
    );
  }
  return parsed.version.trim();
}

function parseWorkspaceVersion(buf: Buffer | null): string | null {
  if (!buf) return null;
  try {
    const parsed: unknown = JSON.parse(buf.toString("utf8"));
    if (
      isPlainObject(parsed) &&
      typeof parsed.version === "string" &&
      parsed.version.trim().length > 0
    ) {
      return parsed.version.trim();
    }
  } catch {
    // Best-effort metadata read for reporting only.
  }
  return null;
}

function assertNoPluginSecrets(raw: string, relPosix: string): void {
  for (const pattern of PLUGIN_SECRET_PATTERNS) {
    if (pattern.test(raw)) {
      throw new Error(
        `Invalid upstream ${relPosix}: contains forbidden secret token or key reference`
      );
    }
  }
}

// Defense-in-depth static screening for the upstream workspace plugin launcher,
// not a JS sandbox (the launcher requires node:child_process to spawn perry.mjs).
// Authenticity comes from HTTPS/SSH upstream sources and human PR review.
function validateWorkspacePluginFiles(pluginRaw: string, mcpRaw: string): void {
  const [pluginRel, mcpRel] = WORKSPACE_PLUGIN_FILES;

  assertNoPluginSecrets(pluginRaw, pluginRel);
  assertNoPluginSecrets(mcpRaw, mcpRel);

  let pluginParsed: unknown;
  try {
    pluginParsed = JSON.parse(pluginRaw);
  } catch {
    throw new Error(`Invalid JSON in upstream ${pluginRel}`);
  }
  assertNoPluginSecrets(JSON.stringify(pluginParsed), pluginRel);
  if (
    !isPlainObject(pluginParsed) ||
    pluginParsed.name !== "perry-workspace" ||
    typeof pluginParsed.version !== "string" ||
    pluginParsed.version.trim().length === 0
  ) {
    throw new Error(
      `Invalid upstream ${pluginRel}: expected name="perry-workspace" and non-empty string version`
    );
  }

  let mcpParsed: unknown;
  try {
    mcpParsed = JSON.parse(mcpRaw);
  } catch {
    throw new Error(`Invalid JSON in upstream ${mcpRel}`);
  }
  assertNoPluginSecrets(JSON.stringify(mcpParsed), mcpRel);
  if (
    !isPlainObject(mcpParsed) ||
    Object.keys(mcpParsed).length !== 1 ||
    !isPlainObject(mcpParsed.mcpServers)
  ) {
    throw new Error(
      `Invalid upstream ${mcpRel}: expected object with sole key "mcpServers"`
    );
  }
  const serverKeys = Object.keys(mcpParsed.mcpServers);
  if (serverKeys.length !== 1 || serverKeys[0] !== "perry-agent") {
    throw new Error(
      `Invalid upstream ${mcpRel}: mcpServers must contain only "perry-agent"`
    );
  }
  const server = mcpParsed.mcpServers["perry-agent"];
  if (!isPlainObject(server)) {
    throw new Error(
      `Invalid upstream ${mcpRel}: mcpServers["perry-agent"] must be an object`
    );
  }
  const entryKeys = Object.keys(server).sort();
  if (
    entryKeys.length !== 2 ||
    entryKeys[0] !== "args" ||
    entryKeys[1] !== "command"
  ) {
    throw new Error(
      `Invalid upstream ${mcpRel}: mcpServers["perry-agent"] must have exact keys ["command", "args"]`
    );
  }
  if (server.command !== "node") {
    throw new Error(
      `Invalid upstream ${mcpRel}: mcpServers["perry-agent"].command must be "node"`
    );
  }
  if (
    !Array.isArray(server.args) ||
    server.args.length !== 2 ||
    server.args[0] !== "-e" ||
    typeof server.args[1] !== "string"
  ) {
    throw new Error(
      `Invalid upstream ${mcpRel}: args must be ["-e", "<launcher script>"]`
    );
  }
  const script = server.args[1];
  const scriptBytes = Buffer.byteLength(script, "utf8");
  if (script.trim().length === 0 || scriptBytes > MAX_PLUGIN_SCRIPT_BYTES) {
    throw new Error(
      `Invalid upstream ${mcpRel}: launcher script must be between 1 and ${MAX_PLUGIN_SCRIPT_BYTES} UTF-8 bytes`
    );
  }
  for (const pattern of PLUGIN_DYNAMIC_CODE_PATTERNS) {
    if (pattern.test(script)) {
      throw new Error(
        `Invalid upstream ${mcpRel}: launcher script must not use eval or Function constructor`
      );
    }
  }
  const importViolations = scanBundleImports(script, {
    allowedNodeBuiltins: ALLOWED_PLUGIN_NODE_BUILTINS,
  });
  if (importViolations.length > 0) {
    throw new Error(
      `Invalid upstream ${mcpRel}: disallowed import(s) in launcher script: ${importViolations.join(", ")}`
    );
  }
}

function extractUpstreamRuleBody(raw: string, relPosix: string): string {
  const lines = raw.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === FENCE_START) starts.push(i);
    if (trimmed === FENCE_END) ends.push(i);
  }
  if (starts.length !== 1 || ends.length !== 1 || ends[0] <= starts[0]) {
    throw new Error(
      `Malformed ${FENCE_START} / ${FENCE_END} markers in upstream ${relPosix}`
    );
  }
  const body = lines
    .slice(starts[0] + 1, ends[0])
    .join("")
    .replace(/\r\n/g, "\n")
    .trimEnd();
  if (body.trim().length === 0) {
    throw new Error(`Empty managed rule body in upstream ${relPosix}`);
  }
  const canonical = `${FENCE_START}\n${body}\n${FENCE_END}\n`;
  if (Buffer.byteLength(canonical, "utf8") >= MAX_RULE_BYTES) {
    throw new Error(
      `Upstream ${relPosix} fenced block must be strictly < ${MAX_RULE_BYTES} UTF-8 bytes`
    );
  }
  return body;
}

async function collectSkillTree(
  baseDir: string,
  skillRelPosix: string,
  label: string
): Promise<SkillTree> {
  const files = new Map<string, Buffer>();
  const dirs = new Set<string>();
  async function walk(relDir: string): Promise<void> {
    const fullDir = joinPosix(baseDir, relDir);
    assertInsideDir(baseDir, fullDir);
    const entries = await readdir(fullDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = `${relDir}/${entry.name}`;
      const childFull = joinPosix(baseDir, childRel);
      assertInsideDir(baseDir, childFull);
      const st = await lstat(childFull);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink in ${label} skill dir: ${childRel}`);
      }
      if (st.isDirectory()) {
        dirs.add(childRel);
        await walk(childRel);
      } else if (st.isFile()) {
        const buf = await readRegularFileNoSymlink(
          baseDir,
          childRel,
          `${label} skill`
        );
        if (!buf) {
          throw new Error(
            `Missing file while reading ${label} skill dir: ${childRel}`
          );
        }
        files.set(childRel, buf);
      } else {
        throw new Error(
          `Refusing non-regular entry in ${label} skill dir: ${childRel}`
        );
      }
    }
  }
  await walk(skillRelPosix);
  return { files, dirs };
}

async function collectUpstreamSkills(
  stageDir: string,
  rootRelPosix: string
): Promise<Map<string, SkillTree>> {
  const rootStat = await statNoSymlink(stageDir, rootRelPosix, "upstream");
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Missing required upstream skill root: ${rootRelPosix}`);
  }
  const result = new Map<string, SkillTree>();
  const entries = await readdir(joinPosix(stageDir, rootRelPosix), {
    withFileTypes: true,
  });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!PERRY_SKILL_DIR_REGEX.test(entry.name)) continue;
    const skillRel = `${rootRelPosix}/${entry.name}`;
    const st = await lstat(joinPosix(stageDir, skillRel));
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink at upstream skill dir: ${skillRel}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Expected directory at upstream skill entry: ${skillRel}`);
    }
    result.set(
      entry.name,
      await collectSkillTree(stageDir, skillRel, "upstream")
    );
  }
  return result;
}

async function pruneEmptyParentDirs(
  workspaceDir: string,
  removedFilePath: string,
  stopDir: string
): Promise<void> {
  const resolvedStopDir = path.resolve(stopDir);
  let parentDir = path.dirname(path.resolve(removedFilePath));
  while (
    parentDir !== resolvedStopDir &&
    parentDir.startsWith(resolvedStopDir + path.sep)
  ) {
    assertInsideDir(workspaceDir, parentDir);
    try {
      await rmdir(parentDir);
    } catch (err) {
      if (isEnoent(err)) {
        parentDir = path.dirname(parentDir);
        continue;
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") {
        break;
      }
      throw err;
    }
    parentDir = path.dirname(parentDir);
  }
}

async function cloneUpstreamRepo(
  sourceUrl: string,
  ref: string,
  stageDir: string
): Promise<void> {
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
  };
  delete gitEnv.PERRY_VAULT_KEY;
  try {
    await execFileAsync(
      "git",
      [
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "protocol.http.allow=never",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.symlinks=false",
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.fsmonitor=false",
        "clone",
        "--depth",
        "1",
        "--branch",
        ref,
        "--",
        sourceUrl,
        stageDir,
      ],
      {
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
        env: gitEnv,
      }
    );
  } catch (err) {
    const detail =
      err instanceof Error ? err.message : "unknown git clone error";
    throw new Error(
      redactUrlAndSecrets(`Failed to clone ${sourceUrl} (${ref}): ${detail}`)
    );
  }
}

export async function runSelfUpdate(
  opts: SelfUpdateOptions = {}
): Promise<SelfUpdateResult> {
  const workspaceDir = opts.workspaceDir
    ? path.resolve(opts.workspaceDir)
    : process.cwd();
  const ref = validateSelfUpdateRef(opts.ref ?? DEFAULT_SELF_UPDATE_REF);
  const validatedSource = await validateSelfUpdateSource(
    opts.source ?? DEFAULT_SELF_UPDATE_SOURCE
  );
  const dryRun = Boolean(opts.dryRun);
  const skipWorkflows = Boolean(opts.skipWorkflows);

  let tempStageDir: string | undefined;
  try {
    const stageDir =
      validatedSource.kind === "local_dir"
        ? validatedSource.value
        : await (async () => {
            tempStageDir = await mkdtemp(
              path.join(os.tmpdir(), "perry-self-update-")
            );
            await cloneUpstreamRepo(validatedSource.value, ref, tempStageDir);
            return tempStageDir;
          })();

    const writes: PlannedWrite[] = [];
    const removals: PlannedRemoval[] = [];
    const skippedWorkflows: string[] = [];

    // 1. Bundle: .perry/bin/perry.mjs
    const upstreamBundleBuf = await requireUpstreamFile(
      stageDir,
      BUNDLE_REL_PATH,
      MAX_BUNDLE_BYTES
    );
    const upstreamBundleText = upstreamBundleBuf.toString("utf8");
    validateBundleText(upstreamBundleText, upstreamBundleBuf.byteLength);

    const existingBundle = await readRegularFileWithStatNoSymlink(
      workspaceDir,
      BUNDLE_REL_PATH,
      "workspace"
    );
    const existingBundleBuf = existingBundle?.buf ?? null;
    const existingBundleStat = existingBundle?.st ?? null;
    const needsBundleModeFix =
      process.platform !== "win32" &&
      existingBundleStat !== null &&
      (existingBundleStat.mode & 0o777) !== 0o755;
    if (
      !existingBundleBuf ||
      !existingBundleBuf.equals(upstreamBundleBuf) ||
      needsBundleModeFix
    ) {
      writes.push({
        relPosix: BUNDLE_REL_PATH,
        content: upstreamBundleText,
        mode: 0o755,
        forceMode: true,
      });
    }

    // 2. Version metadata: .perry/version.json
    const upstreamVersionBuf = await requireUpstreamFile(
      stageDir,
      VERSION_REL_PATH
    );
    const upstreamVersionText = upstreamVersionBuf.toString("utf8");
    const toVersion = parseUpstreamVersion(upstreamVersionText);
    const existingVersionBuf = await readRegularFileNoSymlink(
      workspaceDir,
      VERSION_REL_PATH,
      "workspace"
    );
    const fromVersion = parseWorkspaceVersion(existingVersionBuf);
    if (!existingVersionBuf || !existingVersionBuf.equals(upstreamVersionBuf)) {
      writes.push({
        relPosix: VERSION_REL_PATH,
        content: upstreamVersionText,
        mode: 0o644,
      });
    }

    // 3. Fenced rule files: AGENTS.md and CLAUDE.md
    for (const ruleFile of RULE_FILES) {
      const upstreamRuleBuf = await requireUpstreamFile(stageDir, ruleFile);
      const body = extractUpstreamRuleBody(
        upstreamRuleBuf.toString("utf8"),
        ruleFile
      );
      const existingRuleBuf = await readRegularFileNoSymlink(
        workspaceDir,
        ruleFile,
        "workspace"
      );
      const existingRuleText = existingRuleBuf
        ? existingRuleBuf.toString("utf8")
        : "";
      const nextRuleText = upsertFencedBlock(existingRuleText, body);
      if (!existingRuleBuf || nextRuleText !== existingRuleText) {
        writes.push({ relPosix: ruleFile, content: nextRuleText, mode: 0o644 });
      }
    }

    // 4. Managed perry-* skills across .agents, .claude, .codex
    for (const rootRel of SKILL_ROOTS) {
      const upstreamSkills = await collectUpstreamSkills(stageDir, rootRel);
      const existingRootStat = await statNoSymlink(
        workspaceDir,
        rootRel,
        "workspace"
      );
      if (existingRootStat && !existingRootStat.isDirectory()) {
        throw new Error(`Expected directory at workspace path: ${rootRel}`);
      }

      const existingSkillNames = new Set<string>();
      if (existingRootStat) {
        const entries = await readdir(joinPosix(workspaceDir, rootRel), {
          withFileTypes: true,
        });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          if (!PERRY_SKILL_DIR_REGEX.test(entry.name)) continue;
          const skillRel = `${rootRel}/${entry.name}`;
          const st = await lstat(joinPosix(workspaceDir, skillRel));
          if (st.isSymbolicLink()) {
            throw new Error(
              `Refusing symlink at workspace skill dir: ${skillRel}`
            );
          }
          if (!st.isDirectory()) {
            if (upstreamSkills.has(entry.name)) {
              throw new Error(
                `Expected directory at workspace skill entry: ${skillRel}`
              );
            }
            continue;
          }
          if (!upstreamSkills.has(entry.name)) {
            removals.push({ relPosix: skillRel, kind: "dir" });
          } else {
            existingSkillNames.add(entry.name);
          }
        }
      }

      for (const [skillName, upstreamTree] of upstreamSkills) {
        const skillRel = `${rootRel}/${skillName}`;
        const existingTree: SkillTree = existingSkillNames.has(skillName)
          ? await collectSkillTree(workspaceDir, skillRel, "workspace")
          : { files: new Map<string, Buffer>(), dirs: new Set<string>() };

        for (const fileRel of upstreamTree.files.keys()) {
          if (existingTree.dirs.has(fileRel)) {
            throw new Error(
              `File/directory conflict at workspace skill path: ${fileRel}`
            );
          }
        }
        for (const dirRel of upstreamTree.dirs) {
          if (existingTree.files.has(dirRel)) {
            throw new Error(
              `Directory/file conflict at workspace skill path: ${dirRel}`
            );
          }
        }

        for (const [fileRel, upstreamBuf] of upstreamTree.files) {
          const existingBuf = existingTree.files.get(fileRel);
          if (!existingBuf || !existingBuf.equals(upstreamBuf)) {
            writes.push({
              relPosix: fileRel,
              content: upstreamBuf.toString("utf8"),
              mode: 0o644,
            });
          }
        }
        for (const existingFileRel of existingTree.files.keys()) {
          if (!upstreamTree.files.has(existingFileRel)) {
            removals.push({
              relPosix: existingFileRel,
              kind: "file",
              stopDirRelPosix: skillRel,
            });
          }
        }
      }
    }

    // 5. Optional Antigravity workspace plugin (perry-workspace)
    const [pluginRel, mcpRel] = WORKSPACE_PLUGIN_FILES;
    const upstreamPluginBuf = await readRegularFileNoSymlink(
      stageDir,
      pluginRel,
      "upstream",
      MAX_PLUGIN_FILE_BYTES
    );
    const upstreamMcpBuf = await readRegularFileNoSymlink(
      stageDir,
      mcpRel,
      "upstream",
      MAX_PLUGIN_FILE_BYTES
    );
    if ((upstreamPluginBuf === null) !== (upstreamMcpBuf === null)) {
      throw new Error(
        `Partial upstream workspace plugin: both ${pluginRel} and ${mcpRel} are required when present`
      );
    }
    if (upstreamPluginBuf && upstreamMcpBuf) {
      const pluginText = upstreamPluginBuf.toString("utf8");
      const mcpText = upstreamMcpBuf.toString("utf8");
      validateWorkspacePluginFiles(pluginText, mcpText);

      for (const [relPosix, upstreamBuf, text] of [
        [pluginRel, upstreamPluginBuf, pluginText],
        [mcpRel, upstreamMcpBuf, mcpText],
      ] as const) {
        const existingBuf = await readRegularFileNoSymlink(
          workspaceDir,
          relPosix,
          "workspace"
        );
        if (!existingBuf || !existingBuf.equals(upstreamBuf)) {
          writes.push({ relPosix, content: text, mode: 0o644 });
        }
      }
    }

    // 6. Managed GitHub workflows
    for (const filename of MANAGED_WORKFLOW_FILES) {
      const wfRel = `.github/workflows/${filename}`;
      const upstreamWfBuf = await requireUpstreamFile(stageDir, wfRel);
      const existingWfBuf = await readRegularFileNoSymlink(
        workspaceDir,
        wfRel,
        "workspace"
      );
      const differs = !existingWfBuf || !existingWfBuf.equals(upstreamWfBuf);
      if (skipWorkflows) {
        if (differs) skippedWorkflows.push(filename);
      } else if (differs) {
        writes.push({
          relPosix: wfRel,
          content: upstreamWfBuf.toString("utf8"),
          mode: 0o644,
        });
      }
    }

    const updated = [...new Set(writes.map((w) => w.relPosix))].sort();
    const removed = [...new Set(removals.map((r) => r.relPosix))].sort();
    skippedWorkflows.sort();

    if (!dryRun) {
      for (const removal of removals) {
        const targetPath = joinPosix(workspaceDir, removal.relPosix);
        assertInsideDir(workspaceDir, targetPath);
        await rm(targetPath, {
          recursive: removal.kind === "dir",
          force: true,
        });
        if (removal.kind === "file" && removal.stopDirRelPosix) {
          await pruneEmptyParentDirs(
            workspaceDir,
            targetPath,
            joinPosix(workspaceDir, removal.stopDirRelPosix)
          );
        }
      }
      for (const write of writes) {
        const targetPath = joinPosix(workspaceDir, write.relPosix);
        assertInsideDir(workspaceDir, targetPath);
        await writeFileAtomic(targetPath, write.content, write.mode);
        if (write.forceMode && process.platform !== "win32") {
          await chmod(targetPath, write.mode);
        }
      }
    }

    return {
      source: redactUrlAndSecrets(validatedSource.value),
      ref,
      dryRun,
      skipWorkflows,
      fromVersion,
      toVersion,
      changed: updated.length > 0 || removed.length > 0,
      updated,
      removed,
      skippedWorkflows,
    };
  } finally {
    if (tempStageDir) {
      await rm(tempStageDir, { recursive: true, force: true });
    }
  }
}
