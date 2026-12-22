import path from "node:path";
import {
  formatPerryHookCommand,
  getPlatformPaths,
  isPlainObject,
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

const PERRY_CLAUDE_HOOK_REGEX =
  /\bhook\s+(?:pre|post)-tool-use\s+--platform\s+claude(?:\s|$)/;
const PERRY_SOURCE_TAG_REGEX = /--source\s+perry-agent(?:\s|$)/;
const PERRY_BIN_NAME_REGEX =
  /perry(?:-agent)?(?:\.(?:exe|cmd|bat|m?js|cjs|js|ts))?["']?\s+hook\s+/i;

export interface ClaudeAdapterOptions {
  homeDir?: string;
  assetsDir?: string;
  workspaceDir?: string;
  perryBin?: string;
  dryRun?: boolean;
}

export interface ClaudeInstallResult {
  updatedFiles: string[];
  skills: string[];
}

export interface ClaudeUninstallResult {
  updatedFiles: string[];
  removedSkills: string[];
}

function parseJsonObject(raw: string | null, filePath: string): Record<string, unknown> {
  if (raw === null || raw.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Refusing to overwrite invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}

function isPerryClaudeHook(hook: unknown): boolean {
  if (!isPlainObject(hook)) return false;
  const command = hook.command;
  if (typeof command !== "string") return false;
  if (!PERRY_CLAUDE_HOOK_REGEX.test(command)) return false;
  return (
    PERRY_SOURCE_TAG_REGEX.test(command) || PERRY_BIN_NAME_REGEX.test(command)
  );
}

function stripPerryHooksFromList(rawList: unknown): {
  list: unknown[];
  changed: boolean;
} {
  if (!Array.isArray(rawList)) {
    return { list: [], changed: false };
  }
  const next: unknown[] = [];
  let changed = false;

  for (const entry of rawList) {
    if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) {
      next.push(entry);
      continue;
    }
    const filteredHooks = entry.hooks.filter((h) => !isPerryClaudeHook(h));
    if (filteredHooks.length !== entry.hooks.length) {
      changed = true;
      if (filteredHooks.length > 0) {
        next.push({ ...entry, hooks: filteredHooks });
      }
    } else {
      next.push(entry);
    }
  }

  return { list: next, changed };
}

export async function installClaude(
  opts?: ClaudeAdapterOptions
): Promise<ClaudeInstallResult> {
  const paths = getPlatformPaths(opts?.homeDir);
  const assetsDir = opts?.assetsDir
    ? path.resolve(opts.assetsDir)
    : await resolveDefaultAssetsDir();
  const coreRule = await loadCoreRule(assetsDir);
  const { command, args } = resolvePerryMcpCommand(opts?.perryBin);

  // 1. Merge ONLY mcpServers["perry-agent"] into ~/.claude.json
  const claudeConfig = parseJsonObject(
    await readTextOrNull(paths.claudeConfigPath),
    paths.claudeConfigPath
  );
  const existingServers = isPlainObject(claudeConfig.mcpServers)
    ? { ...claudeConfig.mcpServers }
    : {};
  const serverEntry: Record<string, unknown> = { command, args };
  if (opts?.workspaceDir) {
    serverEntry.env = { PERRY_AGENT_HOME: path.resolve(opts.workspaceDir) };
  }
  existingServers["perry-agent"] = serverEntry;
  const nextClaudeConfig = { ...claudeConfig, mcpServers: existingServers };

  // 2. Fenced block upsert in ~/.claude/CLAUDE.md
  const existingClaudeMd = (await readTextOrNull(paths.claudeMdPath)) ?? "";
  const nextClaudeMd = upsertFencedBlock(existingClaudeMd, coreRule);

  // 3. Merge ONLY perry-agent PreToolUse / PostToolUse hooks into ~/.claude/settings.json
  const settings = parseJsonObject(
    await readTextOrNull(paths.claudeSettingsPath),
    paths.claudeSettingsPath
  );
  const existingHooks = isPlainObject(settings.hooks) ? { ...settings.hooks } : {};

  const preStripped = stripPerryHooksFromList(existingHooks.PreToolUse);
  const postStripped = stripPerryHooksFromList(existingHooks.PostToolUse);

  preStripped.list.push({
    matcher: ".*",
    hooks: [
      {
        type: "command",
        command: formatPerryHookCommand(
          "pre-tool-use",
          "claude",
          opts?.perryBin,
          opts?.workspaceDir
        ),
      },
    ],
  });
  postStripped.list.push({
    matcher: ".*",
    hooks: [
      {
        type: "command",
        command: formatPerryHookCommand(
          "post-tool-use",
          "claude",
          opts?.perryBin,
          opts?.workspaceDir
        ),
      },
    ],
  });

  const nextSettings = {
    ...settings,
    hooks: {
      ...existingHooks,
      PreToolUse: preStripped.list,
      PostToolUse: postStripped.list,
    },
  };

  const updatedFiles = [
    paths.claudeConfigPath,
    paths.claudeMdPath,
    paths.claudeSettingsPath,
  ];
  let skills: string[] = [];

  if (!opts?.dryRun) {
    await writeFileAtomic(
      paths.claudeConfigPath,
      `${JSON.stringify(nextClaudeConfig, null, 2)}\n`,
      0o600
    );
    await writeFileAtomic(paths.claudeMdPath, nextClaudeMd, 0o644);
    await writeFileAtomic(
      paths.claudeSettingsPath,
      `${JSON.stringify(nextSettings, null, 2)}\n`,
      0o600
    );
    skills = await syncPerrySkills(path.join(assetsDir, "skills"), paths.claudeSkillsDir);
  }

  return { updatedFiles, skills };
}

export async function uninstallClaude(opts?: {
  homeDir?: string;
  dryRun?: boolean;
}): Promise<ClaudeUninstallResult> {
  const paths = getPlatformPaths(opts?.homeDir);
  const updatedFiles: string[] = [];

  // 1. Remove ONLY mcpServers["perry-agent"] from ~/.claude.json
  const rawClaudeJson = await readTextOrNull(paths.claudeConfigPath);
  if (rawClaudeJson !== null) {
    const config = parseJsonObject(rawClaudeJson, paths.claudeConfigPath);
    if (
      isPlainObject(config.mcpServers) &&
      Object.prototype.hasOwnProperty.call(config.mcpServers, "perry-agent")
    ) {
      const nextServers = { ...config.mcpServers };
      delete nextServers["perry-agent"];
      const nextConfig: Record<string, unknown> = { ...config };
      if (Object.keys(nextServers).length > 0) {
        nextConfig.mcpServers = nextServers;
      } else {
        delete nextConfig.mcpServers;
      }
      if (!opts?.dryRun) {
        await writeFileAtomic(
          paths.claudeConfigPath,
          `${JSON.stringify(nextConfig, null, 2)}\n`,
          0o600
        );
      }
      updatedFiles.push(paths.claudeConfigPath);
    }
  }

  // 2. Strip ONLY fenced block from ~/.claude/CLAUDE.md
  const rawClaudeMd = await readTextOrNull(paths.claudeMdPath);
  if (rawClaudeMd !== null) {
    const stripped = removeFencedBlock(rawClaudeMd);
    if (stripped !== rawClaudeMd) {
      if (!opts?.dryRun) {
        await writeFileAtomic(paths.claudeMdPath, stripped, 0o644);
      }
      updatedFiles.push(paths.claudeMdPath);
    }
  }

  // 3. Remove ONLY perry-agent hooks from ~/.claude/settings.json
  const rawSettings = await readTextOrNull(paths.claudeSettingsPath);
  if (rawSettings !== null) {
    const settings = parseJsonObject(rawSettings, paths.claudeSettingsPath);
    if (isPlainObject(settings.hooks)) {
      const nextHooks = { ...settings.hooks };
      let changed = false;

      for (const hookEvent of ["PreToolUse", "PostToolUse"] as const) {
        if (!Object.prototype.hasOwnProperty.call(nextHooks, hookEvent)) continue;
        const stripped = stripPerryHooksFromList(nextHooks[hookEvent]);
        if (!stripped.changed) continue;
        changed = true;
        if (stripped.list.length > 0) {
          nextHooks[hookEvent] = stripped.list;
        } else {
          delete nextHooks[hookEvent];
        }
      }

      if (changed) {
        const nextSettings = { ...settings };
        if (Object.keys(nextHooks).length > 0) {
          nextSettings.hooks = nextHooks;
        } else {
          delete nextSettings.hooks;
        }
        if (!opts?.dryRun) {
          await writeFileAtomic(
            paths.claudeSettingsPath,
            `${JSON.stringify(nextSettings, null, 2)}\n`,
            0o600
          );
        }
        updatedFiles.push(paths.claudeSettingsPath);
      }
    }
  }

  // 4. Remove ONLY perry-* skill directories
  const removedSkills = opts?.dryRun
    ? []
    : await removePerrySkills(paths.claudeSkillsDir);

  return { updatedFiles, removedSkills };
}
