import path from "node:path";
import {
  getPlatformPaths,
  loadCoreRule,
  readTextOrNull,
  removeFencedBlock,
  removePerrySkills,
  resolveDefaultAssetsDir,
  resolvePerryMcpCommand,
  syncPerrySkills,
  upsertFencedBlock,
  writeFileAtomic,
} from "./detect.js";

export interface CodexAdapterOptions {
  homeDir?: string;
  assetsDir?: string;
  workspaceDir?: string;
  perryBin?: string;
  dryRun?: boolean;
}

export interface CodexInstallResult {
  updatedFiles: string[];
  skills: string[];
}

export interface CodexUninstallResult {
  updatedFiles: string[];
  removedSkills: string[];
}

function escapeTomlString(value: string): string {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      case "\b":
        out += "\\b";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\r":
        out += "\\r";
        break;
      default: {
        const code = ch.charCodeAt(0);
        if (code < 0x20 || code === 0x7f) {
          out += `\\u${code.toString(16).padStart(4, "0")}`;
        } else {
          out += ch;
        }
      }
    }
  }
  out += '"';
  return out;
}

function parseTomlKeyPath(inner: string): string[] {
  const parts: string[] = [];
  let i = 0;
  const len = inner.length;

  while (i < len) {
    while (i < len && /\s/.test(inner[i])) i += 1;
    if (i >= len) break;
    const ch = inner[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let token = "";
      while (i < len && inner[i] !== quote) {
        if (quote === '"' && inner[i] === "\\" && i + 1 < len) {
          i += 1;
        }
        token += inner[i];
        i += 1;
      }
      if (i < len) i += 1;
      parts.push(token);
    } else {
      let token = "";
      while (i < len && inner[i] !== "." && !/\s/.test(inner[i])) {
        token += inner[i];
        i += 1;
      }
      parts.push(token);
    }
    while (i < len && /\s/.test(inner[i])) i += 1;
    if (i < len && inner[i] === ".") i += 1;
  }

  return parts;
}

function isPerryTomlHeader(headerInner: string): boolean {
  const parts = parseTomlKeyPath(headerInner);
  return (
    parts.length >= 2 &&
    parts[0] === "mcp_servers" &&
    parts[1] === "perry_agent"
  );
}

function updateMultilineState(
  line: string,
  state: '"""' | "'''" | null
): '"""' | "'''" | null {
  let i = 0;
  let current = state;
  let inSingle = false;
  let inDouble = false;

  while (i < line.length) {
    if (current === '"""') {
      if (line[i] === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        current = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    if (current === "'''") {
      if (line.startsWith("'''", i)) {
        current = null;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }
    if (inDouble) {
      if (line[i] === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line[i] === '"') inDouble = false;
      i += 1;
      continue;
    }
    if (inSingle) {
      if (line[i] === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (line[i] === "#") {
      break;
    }
    if (line.startsWith('"""', i)) {
      current = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      current = "'''";
      i += 3;
      continue;
    }
    if (line[i] === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (line[i] === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    i += 1;
  }

  return current;
}

interface TomlSectionSpan {
  start: number;
  end: number; // exclusive
}

function findPerryTomlSpans(lines: string[]): TomlSectionSpan[] {
  const spans: TomlSectionSpan[] = [];
  let multiline: '"""' | "'''" | null = null;
  let activeStart: number | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (multiline === null) {
      const headerMatch = /^\s*\[{1,2}\s*([^\]]+?)\s*\]{1,2}\s*(?:#.*)?$/.exec(line);
      if (headerMatch) {
        if (activeStart !== null) {
          spans.push({ start: activeStart, end: i });
          activeStart = null;
        }
        if (isPerryTomlHeader(headerMatch[1])) {
          activeStart = i;
        }
        continue;
      }
    }
    multiline = updateMultilineState(line, multiline);
  }

  if (activeStart !== null) {
    spans.push({ start: activeStart, end: lines.length });
  }

  return spans;
}

function buildCodexSection(
  command: string,
  args: string[],
  workspaceDir: string | undefined,
  eol: string
): string {
  const argsList = args.map((a) => escapeTomlString(a)).join(", ");
  const lines = [
    "[mcp_servers.perry_agent]",
    `command = ${escapeTomlString(command)}`,
    `args = [${argsList}]`,
  ];
  if (workspaceDir) {
    lines.push(
      "[mcp_servers.perry_agent.env]",
      `PERRY_AGENT_HOME = ${escapeTomlString(path.resolve(workspaceDir))}`
    );
  }
  return `${lines.join(eol)}${eol}`;
}

export function upsertCodexTomlSection(existing: string, sectionBlock: string): string {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const lines =
    existing.length === 0 ? [] : existing.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
  const spans = findPerryTomlSpans(lines);

  if (spans.length > 0) {
    const first = spans[0];
    const skip = new Set<number>();
    for (const span of spans) {
      for (let i = span.start; i < span.end; i += 1) {
        skip.add(i);
      }
    }
    const out: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (i === first.start) {
        out.push(sectionBlock);
        // Preserve a single blank line if another unrelated table follows immediately.
        const lastEnd = spans[spans.length - 1].end;
        if (lastEnd < lines.length && lines[lastEnd].trim().length > 0) {
          if (lines[lastEnd - 1]?.trim().length === 0) {
            out.push(eol);
          }
        }
      }
      if (!skip.has(i)) {
        out.push(lines[i]);
      }
    }
    return out.join("");
  }

  if (existing.length === 0) {
    return sectionBlock;
  }
  if (existing.endsWith(`${eol}${eol}`)) {
    return `${existing}${sectionBlock}`;
  }
  if (existing.endsWith("\n") || existing.endsWith("\r")) {
    return `${existing}${eol}${sectionBlock}`;
  }
  return `${existing}${eol}${eol}${sectionBlock}`;
}

export function removeCodexTomlSection(existing: string): string {
  const lines =
    existing.length === 0 ? [] : existing.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
  const spans = findPerryTomlSpans(lines);
  if (spans.length === 0) {
    return existing;
  }

  const removeIndices = new Set<number>();
  for (const span of spans) {
    for (let i = span.start; i < span.end; i += 1) {
      removeIndices.add(i);
    }
  }

  // Collapse the single separator blank line right before the first removed block
  // if either EOF or another blank line follows.
  const firstStart = spans[0].start;
  const lastEnd = spans[spans.length - 1].end;
  if (
    firstStart > 0 &&
    !removeIndices.has(firstStart - 1) &&
    lines[firstStart - 1].trim().length === 0 &&
    (lastEnd >= lines.length || lines[lastEnd].trim().length === 0)
  ) {
    removeIndices.add(firstStart - 1);
  }

  return lines.filter((_, idx) => !removeIndices.has(idx)).join("");
}

export async function installCodex(
  opts?: CodexAdapterOptions
): Promise<CodexInstallResult> {
  const paths = getPlatformPaths(opts?.homeDir);
  const assetsDir = opts?.assetsDir
    ? path.resolve(opts.assetsDir)
    : await resolveDefaultAssetsDir();
  const coreRule = await loadCoreRule(assetsDir);
  const { command, args } = resolvePerryMcpCommand(opts?.perryBin);

  const existingToml = (await readTextOrNull(paths.codexConfigPath)) ?? "";
  const eol = existingToml.includes("\r\n") ? "\r\n" : "\n";
  const section = buildCodexSection(command, args, opts?.workspaceDir, eol);
  const nextToml = upsertCodexTomlSection(existingToml, section);

  const existingAgentsMd = (await readTextOrNull(paths.codexAgentsMdPath)) ?? "";
  const nextAgentsMd = upsertFencedBlock(existingAgentsMd, coreRule);

  const updatedFiles = [paths.codexConfigPath, paths.codexAgentsMdPath];
  let skills: string[] = [];

  if (!opts?.dryRun) {
    await writeFileAtomic(paths.codexConfigPath, nextToml, 0o600);
    await writeFileAtomic(paths.codexAgentsMdPath, nextAgentsMd, 0o644);
    skills = await syncPerrySkills(path.join(assetsDir, "skills"), paths.codexSkillsDir);
  }

  return { updatedFiles, skills };
}

export async function uninstallCodex(opts?: {
  homeDir?: string;
  dryRun?: boolean;
}): Promise<CodexUninstallResult> {
  const paths = getPlatformPaths(opts?.homeDir);
  const updatedFiles: string[] = [];

  const rawToml = await readTextOrNull(paths.codexConfigPath);
  if (rawToml !== null) {
    const strippedToml = removeCodexTomlSection(rawToml);
    if (strippedToml !== rawToml) {
      if (!opts?.dryRun) {
        await writeFileAtomic(paths.codexConfigPath, strippedToml, 0o600);
      }
      updatedFiles.push(paths.codexConfigPath);
    }
  }

  const rawAgentsMd = await readTextOrNull(paths.codexAgentsMdPath);
  if (rawAgentsMd !== null) {
    const strippedAgents = removeFencedBlock(rawAgentsMd);
    if (strippedAgents !== rawAgentsMd) {
      if (!opts?.dryRun) {
        await writeFileAtomic(paths.codexAgentsMdPath, strippedAgents, 0o644);
      }
      updatedFiles.push(paths.codexAgentsMdPath);
    }
  }

  const removedSkills = opts?.dryRun
    ? []
    : await removePerrySkills(paths.codexSkillsDir);

  return { updatedFiles, removedSkills };
}
