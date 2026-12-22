import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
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
export const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;

const MAX_RULE_BYTES = 4000;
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
const CONTROL_OR_WS_REGEX = /[\s\0-\x1f\x7f]/;

const STATIC_IMPORT_RE =
  /^[ \t]*(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/gm;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const REQUIRE_RE = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;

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
    throw new Error(`Invalid self-update ref: ${JSON.stringify(ref)}`);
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
    return { kind: "git_url", value: trimmed };
  }

  const resolved = path.resolve(trimmed);
  let st: Stats;
  try {
    st = await stat(resolved);
  } catch {
    throw new Error(`Self-update source directory does not exist: ${resolved}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Self-update source path is not a directory: ${resolved}`);
  }
  return { kind: "local_dir", value: resolved };
}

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

  const nonNodeImports = new Set<string>();
  for (const re of [STATIC_IMPORT_RE, DYNAMIC_IMPORT_RE, REQUIRE_RE]) {
    re.lastIndex = 0;
    for (const match of content.matchAll(re)) {
      const specifier = match[1];
      if (!specifier.startsWith("node:")) {
        nonNodeImports.add(specifier);
      }
    }
  }
  if (nonNodeImports.size > 0) {
    throw new Error(
      `Invalid bundle: contains non-node:* import(s): ${[...nonNodeImports].sort().join(", ")}`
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

async function readRegularFileNoSymlink(
  baseDir: string,
  relPosix: string,
  label: string,
  maxBytes?: number
): Promise<Buffer | null> {
  const st = await statNoSymlink(baseDir, relPosix, label);
  if (!st) return null;
  if (!st.isFile()) {
    throw new Error(`Expected regular file at ${label} path: ${relPosix}`);
  }
  if (maxBytes !== undefined && st.size > maxBytes) {
    throw new Error(
      `File exceeds maximum allowed size (${maxBytes} bytes) at ${label} path: ${relPosix}`
    );
  }
  const fullPath = joinPosix(baseDir, relPosix);
  const buf = await readFile(fullPath);
  if (maxBytes !== undefined && buf.byteLength > maxBytes) {
    throw new Error(
      `File exceeds maximum allowed size (${maxBytes} bytes) at ${label} path: ${relPosix}`
    );
  }
  return buf;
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

async function collectSkillFiles(
  baseDir: string,
  skillRelPosix: string,
  label: string
): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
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
        await walk(childRel);
      } else if (st.isFile()) {
        files.set(childRel, await readFile(childFull));
      } else {
        throw new Error(
          `Refusing non-regular entry in ${label} skill dir: ${childRel}`
        );
      }
    }
  }
  await walk(skillRelPosix);
  return files;
}

async function collectUpstreamSkills(
  stageDir: string,
  rootRelPosix: string
): Promise<Map<string, Map<string, Buffer>>> {
  const rootStat = await statNoSymlink(stageDir, rootRelPosix, "upstream");
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Missing required upstream skill root: ${rootRelPosix}`);
  }
  const result = new Map<string, Map<string, Buffer>>();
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
    if (!st.isDirectory()) continue;
    result.set(entry.name, await collectSkillFiles(stageDir, skillRel, "upstream"));
  }
  return result;
}

async function cloneUpstreamRepo(
  sourceUrl: string,
  ref: string,
  stageDir: string
): Promise<void> {
  try {
    await execFileAsync(
      "git",
      [
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.symlinks=false",
        "clone",
        "--depth",
        "1",
        "--branch",
        ref,
        "--",
        sourceUrl,
        stageDir,
      ],
      { timeout: 60_000, maxBuffer: 1024 * 1024 }
    );
  } catch (err) {
    const detail =
      err instanceof Error ? err.message : "unknown git clone error";
    throw new Error(`Failed to clone ${sourceUrl} (${ref}): ${detail}`);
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

    const existingBundleStat = await statNoSymlink(
      workspaceDir,
      BUNDLE_REL_PATH,
      "workspace"
    );
    if (existingBundleStat && !existingBundleStat.isFile()) {
      throw new Error(`Expected regular file at workspace path: ${BUNDLE_REL_PATH}`);
    }
    const existingBundleBuf = existingBundleStat
      ? await readFile(joinPosix(workspaceDir, BUNDLE_REL_PATH))
      : null;
    const needsBundleModeFix =
      process.platform !== "win32" &&
      existingBundleStat !== null &&
      (existingBundleStat.mode & 0o755) !== 0o755;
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
          if (!st.isDirectory()) continue;
          if (!upstreamSkills.has(entry.name)) {
            removals.push({ relPosix: skillRel, kind: "dir" });
          } else {
            existingSkillNames.add(entry.name);
          }
        }
      }

      for (const [skillName, upstreamFiles] of upstreamSkills) {
        const skillRel = `${rootRel}/${skillName}`;
        const existingFiles = existingSkillNames.has(skillName)
          ? await collectSkillFiles(workspaceDir, skillRel, "workspace")
          : new Map<string, Buffer>();

        for (const [fileRel, upstreamBuf] of upstreamFiles) {
          const existingBuf = existingFiles.get(fileRel);
          if (!existingBuf || !existingBuf.equals(upstreamBuf)) {
            writes.push({
              relPosix: fileRel,
              content: upstreamBuf.toString("utf8"),
              mode: 0o644,
            });
          }
        }
        for (const existingFileRel of existingFiles.keys()) {
          if (!upstreamFiles.has(existingFileRel)) {
            removals.push({ relPosix: existingFileRel, kind: "file" });
          }
        }
      }
    }

    // 5. Managed GitHub workflows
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
      source: validatedSource.value,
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
