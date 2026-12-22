import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FENCE_START = "<!-- PERRY-AGENT:START -->";
export const FENCE_END = "<!-- PERRY-AGENT:END -->";
export const PERRY_SKILL_DIR_REGEX = /^perry-[A-Za-z0-9_-]+$/;

export interface PlatformPaths {
  homeDir: string;
  antigravityConfigDir: string;
  antigravityPluginDir: string;
  antigravitySidecarsDir: string;
  claudeConfigPath: string;
  claudeDir: string;
  claudeMdPath: string;
  claudeSkillsDir: string;
  claudeSettingsPath: string;
  codexDir: string;
  codexConfigPath: string;
  codexAgentsMdPath: string;
  codexSkillsDir: string;
}

export interface DetectedPlatforms {
  antigravity: boolean;
  claude: boolean;
  codex: boolean;
  paths: PlatformPaths;
}

export function getPlatformPaths(homeDir: string = os.homedir()): PlatformPaths {
  const resolvedHome = path.resolve(homeDir);
  const antigravityConfigDir = path.join(resolvedHome, ".gemini", "config");
  const claudeDir = path.join(resolvedHome, ".claude");
  const codexDir = path.join(resolvedHome, ".codex");
  return {
    homeDir: resolvedHome,
    antigravityConfigDir,
    antigravityPluginDir: path.join(antigravityConfigDir, "plugins", "perry-agent"),
    antigravitySidecarsDir: path.join(antigravityConfigDir, "sidecars"),
    claudeConfigPath: path.join(resolvedHome, ".claude.json"),
    claudeDir,
    claudeMdPath: path.join(claudeDir, "CLAUDE.md"),
    claudeSkillsDir: path.join(claudeDir, "skills"),
    claudeSettingsPath: path.join(claudeDir, "settings.json"),
    codexDir,
    codexConfigPath: path.join(codexDir, "config.toml"),
    codexAgentsMdPath: path.join(codexDir, "AGENTS.md"),
    codexSkillsDir: path.join(codexDir, "skills"),
  };
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export function isEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function assertInsideDir(baseDir: string, targetPath: string): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (
    resolvedTarget !== resolvedBase &&
    !resolvedTarget.startsWith(resolvedBase + path.sep)
  ) {
    throw new Error(`Refusing path outside allowed directory: ${resolvedTarget}`);
  }
}

export async function detectInstalledPlatforms(
  homeDir: string = os.homedir()
): Promise<DetectedPlatforms> {
  const paths = getPlatformPaths(homeDir);
  const [hasAgConfig, hasAgRoot, hasClaudeDir, hasClaudeJson, hasCodexDir] =
    await Promise.all([
      pathExists(paths.antigravityConfigDir),
      pathExists(path.join(paths.homeDir, ".gemini")),
      pathExists(paths.claudeDir),
      pathExists(paths.claudeConfigPath),
      pathExists(paths.codexDir),
    ]);

  return {
    antigravity: hasAgConfig || hasAgRoot,
    claude: hasClaudeDir || hasClaudeJson,
    codex: hasCodexDir,
    paths,
  };
}

export async function readTextOrNull(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

export async function writeFileAtomic(
  targetPath: string,
  content: string,
  defaultMode = 0o600
): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true });
  let mode = defaultMode;
  try {
    const existing = await stat(targetPath);
    mode = existing.mode & 0o777;
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  const rand = randomBytes(4).toString("hex");
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  let fh: FileHandle | undefined;
  try {
    fh = await open(tmpPath, "w", mode);
    await fh.writeFile(content, "utf8");
    await fh.sync();
    await fh.close();
    fh = undefined;
    await rename(tmpPath, targetPath);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function splitLinesKeepingEndings(text: string): string[] {
  if (text.length === 0) return [];
  return text.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
}

function isBlankLine(line: string): boolean {
  return line.trim().length === 0;
}

function findFenceBounds(lines: string[]): { startIdx: number; endIdx: number } | null {
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === FENCE_START) starts.push(i);
    if (trimmed === FENCE_END) ends.push(i);
  }

  if (starts.length === 0 && ends.length === 0) {
    return null;
  }
  if (starts.length !== 1 || ends.length !== 1 || ends[0] <= starts[0]) {
    throw new Error(
      `Malformed ${FENCE_START} / ${FENCE_END} markers; refusing to modify user rules file`
    );
  }
  return { startIdx: starts[0], endIdx: ends[0] };
}

export function upsertFencedBlock(existing: string, content: string): string {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const normalizedBody = content.replace(/\r\n/g, "\n").trimEnd();
  const blockText = `${FENCE_START}${eol}${normalizedBody.replace(/\n/g, eol)}${eol}${FENCE_END}${eol}`;

  const lines = splitLinesKeepingEndings(existing);
  const bounds = findFenceBounds(lines);

  if (bounds) {
    const before = lines.slice(0, bounds.startIdx).join("");
    const after = lines.slice(bounds.endIdx + 1).join("");
    return `${before}${blockText}${after}`;
  }

  if (existing.length === 0) {
    return blockText;
  }
  if (existing.endsWith(`${eol}${eol}`)) {
    return `${existing}${blockText}`;
  }
  if (existing.endsWith("\n") || existing.endsWith("\r")) {
    return `${existing}${eol}${blockText}`;
  }
  return `${existing}${eol}${eol}${blockText}`;
}

export function removeFencedBlock(existing: string): string {
  const lines = splitLinesKeepingEndings(existing);
  const bounds = findFenceBounds(lines);
  if (!bounds) {
    return existing;
  }

  const before = lines.slice(0, bounds.startIdx);
  const after = lines.slice(bounds.endIdx + 1);

  if (
    before.length > 0 &&
    isBlankLine(before[before.length - 1]) &&
    (after.length === 0 || isBlankLine(after[0]))
  ) {
    before.pop();
  }

  return `${before.join("")}${after.join("")}`;
}

export async function resolveDefaultAssetsDir(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../assets"),
    path.resolve(here, "../assets"),
    path.resolve(here, "../../../assets"),
  ];
  for (const candidate of candidates) {
    if (await pathExists(path.join(candidate, "rules", "PERRY_CORE.md"))) {
      return candidate;
    }
  }
  return candidates[0];
}

export async function loadCoreRule(assetsDir?: string): Promise<string> {
  const baseDir = assetsDir ? path.resolve(assetsDir) : await resolveDefaultAssetsDir();
  const rulePath = path.join(baseDir, "rules", "PERRY_CORE.md");
  return readFile(rulePath, "utf8");
}

async function copyDirNoSymlinks(srcDir: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const st = await lstat(srcPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink in skill directory: ${srcPath}`);
    }
    if (st.isDirectory()) {
      await copyDirNoSymlinks(srcPath, destPath);
    } else if (st.isFile()) {
      await copyFile(srcPath, destPath);
    }
  }
}

export async function syncPerrySkills(
  skillsSourceDir: string,
  targetSkillsDir: string
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(skillsSourceDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }

  const synced: string[] = [];
  const resolvedSource = path.resolve(skillsSourceDir);
  const resolvedTarget = path.resolve(targetSkillsDir);

  for (const entry of entries) {
    if (!PERRY_SKILL_DIR_REGEX.test(entry.name)) continue;
    const srcSkillDir = path.join(resolvedSource, entry.name);
    const destSkillDir = path.join(resolvedTarget, entry.name);
    assertInsideDir(resolvedSource, srcSkillDir);
    assertInsideDir(resolvedTarget, destSkillDir);

    const st = await lstat(srcSkillDir);
    if (!st.isDirectory() || st.isSymbolicLink()) continue;

    await rm(destSkillDir, { recursive: true, force: true });
    await copyDirNoSymlinks(srcSkillDir, destSkillDir);
    synced.push(entry.name);
  }

  return synced.sort();
}

export async function removePerrySkills(targetSkillsDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(targetSkillsDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }

  const removed: string[] = [];
  const resolvedTarget = path.resolve(targetSkillsDir);
  for (const entry of entries) {
    if (!PERRY_SKILL_DIR_REGEX.test(entry.name)) continue;
    const skillDir = path.join(resolvedTarget, entry.name);
    assertInsideDir(resolvedTarget, skillDir);
    const st = await lstat(skillDir);
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    await rm(skillDir, { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed.sort();
}

function isScriptPath(bin: string): boolean {
  return /\.(mjs|cjs|js|ts)$/i.test(bin);
}

export function resolvePerryMcpCommand(perryBin?: string): {
  command: string;
  args: string[];
} {
  const bin = perryBin?.trim() || "perry";
  if (isScriptPath(bin)) {
    return { command: process.execPath, args: [bin, "mcp"] };
  }
  return { command: bin, args: ["mcp"] };
}

export function quoteShellArg(
  value: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
    return value;
  }
  if (platform === "win32") {
    if (/["\r\n\0%!$`]/.test(value)) {
      throw new Error("Unsafe characters in hook command path");
    }
    return `"${value}"`;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function formatPerryHookCommand(
  event: "pre-tool-use" | "post-tool-use",
  platform: "claude" | "antigravity",
  perryBin?: string,
  workspaceDir?: string
): string {
  const bin = perryBin?.trim() || "perry";
  const prefix = isScriptPath(bin)
    ? `${quoteShellArg(process.execPath)} ${quoteShellArg(bin)}`
    : quoteShellArg(bin);
  const wsPart = workspaceDir
    ? ` --workspace ${quoteShellArg(path.resolve(workspaceDir))}`
    : "";
  return `${prefix} hook ${event} --platform ${platform}${wsPart} --source perry-agent`;
}
