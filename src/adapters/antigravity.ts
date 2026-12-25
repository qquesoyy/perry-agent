import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_SCHEDULE_CONFIG } from "../core/briefing.js";
import {
  canonicalRitualType,
  type CanonicalRitualType,
} from "../proactive/runner.js";
import { generateAntigravitySidecar } from "../proactive/scheduler.js";
import type { ScheduleConfig } from "../types.js";
import {
  assertInsideDir,
  formatPerryHookCommand,
  getPlatformPaths,
  isEnoent,
  loadCoreRule,
  readTextOrNull,
  resolveDefaultAssetsDir,
  resolvePerryMcpCommand,
  syncPerrySkills,
  upsertFencedBlock,
  writeFileAtomic,
} from "./detect.js";

const PERRY_SIDECAR_REGEX = /^perry-agent-[A-Za-z0-9_-]+$/;

export interface AntigravityAdapterOptions {
  homeDir?: string;
  assetsDir?: string;
  workspaceDir?: string;
  perryBin?: string;
  schedule?: ScheduleConfig;
  timezone?: string;
  preserveExistingSidecars?: boolean;
  dryRun?: boolean;
}

export interface AntigravityInstallResult {
  pluginDir: string;
  sidecars: string[];
  skills: string[];
  files: string[];
}

export interface AntigravityUninstallResult {
  removed: string[];
}

function buildCanonicalRituals(schedule: ScheduleConfig): CanonicalRitualType[] {
  const seen = new Set<CanonicalRitualType>();
  const result: CanonicalRitualType[] = [];
  for (const ritual of schedule.enabled_rituals) {
    const canonical = canonicalRitualType(ritual);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      result.push(canonical);
    }
  }
  return result;
}

export async function installAntigravity(
  opts?: AntigravityAdapterOptions
): Promise<AntigravityInstallResult> {
  const paths = getPlatformPaths(opts?.homeDir);
  const assetsDir = opts?.assetsDir
    ? path.resolve(opts.assetsDir)
    : await resolveDefaultAssetsDir();
  const coreRule = await loadCoreRule(assetsDir);
  const { command, args } = resolvePerryMcpCommand(opts?.perryBin);
  const schedule = opts?.schedule ?? DEFAULT_SCHEDULE_CONFIG;
  const timezone = opts?.timezone ?? schedule.timezone;

  const pluginDir = paths.antigravityPluginDir;
  const mcpServerEntry: Record<string, unknown> = { command, args };
  if (opts?.workspaceDir) {
    mcpServerEntry.env = { PERRY_AGENT_HOME: path.resolve(opts.workspaceDir) };
  }

  const pluginManifest = {
    name: "perry-agent",
    displayName: "Perry",
    version: "0.2.0",
    description:
      "Mobile-first encrypted personal assistant with cross-AI memory, trust policies, and proactive rituals.",
    mcpConfig: "./mcp_config.json",
    hooks: "./hooks.json",
    rules: ["./rules/AGENTS.md"],
    skills: "./skills",
  };

  const mcpConfig = {
    mcpServers: {
      "perry-agent": mcpServerEntry,
    },
  };

  const hooksConfig = {
    "perry-guard": {
      PreToolUse: [
        {
          matcher: ".*",
          hooks: [
            {
              type: "command",
              command: formatPerryHookCommand(
                "pre-tool-use",
                "antigravity",
                opts?.perryBin,
                opts?.workspaceDir
              ),
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: ".*",
          hooks: [
            {
              type: "command",
              command: formatPerryHookCommand(
                "post-tool-use",
                "antigravity",
                opts?.perryBin,
                opts?.workspaceDir
              ),
            },
          ],
        },
      ],
    },
  };

  const pluginJsonPath = path.join(pluginDir, "plugin.json");
  const mcpConfigPath = path.join(pluginDir, "mcp_config.json");
  const hooksJsonPath = path.join(pluginDir, "hooks.json");
  const rulesPath = path.join(pluginDir, "rules", "AGENTS.md");
  const skillsDestDir = path.join(pluginDir, "skills");

  const existingRules = (await readTextOrNull(rulesPath)) ?? "";
  const mergedRules = upsertFencedBlock(existingRules, coreRule);

  const files: string[] = [pluginJsonPath, mcpConfigPath, hooksJsonPath, rulesPath];
  const sidecars: string[] = [];
  const rituals = buildCanonicalRituals(schedule);

  // Disabled-by-default sidecar templates only.
  // Skip hourly reminders sidecar (OS schedulers handle silent hourly checks).
  // NEVER read, create, or modify Antigravity user_config.json.
  const sidecarWrites: Array<{ targetPath: string; content: string }> = [];
  for (const ritual of rituals) {
    if (ritual === "reminders") {
      continue;
    }
    const sidecarPath = path.join(
      paths.antigravitySidecarsDir,
      `perry-agent-${ritual}`,
      "sidecar.json"
    );
    assertInsideDir(paths.antigravitySidecarsDir, sidecarPath);
    if (opts?.preserveExistingSidecars) {
      continue;
    }
    const sidecar = generateAntigravitySidecar(
      ritual,
      schedule,
      timezone,
      opts?.workspaceDir
    );
    sidecarWrites.push({
      targetPath: sidecarPath,
      content: `${JSON.stringify(sidecar, null, 2)}\n`,
    });
    sidecars.push(sidecarPath);
    files.push(sidecarPath);
  }

  let skills: string[] = [];
  if (!opts?.dryRun) {
    await writeFileAtomic(pluginJsonPath, `${JSON.stringify(pluginManifest, null, 2)}\n`, 0o644);
    await writeFileAtomic(mcpConfigPath, `${JSON.stringify(mcpConfig, null, 2)}\n`, 0o600);
    await writeFileAtomic(hooksJsonPath, `${JSON.stringify(hooksConfig, null, 2)}\n`, 0o644);
    await writeFileAtomic(rulesPath, mergedRules, 0o644);
    skills = await syncPerrySkills(path.join(assetsDir, "skills"), skillsDestDir);
    for (const sidecarWrite of sidecarWrites) {
      await writeFileAtomic(sidecarWrite.targetPath, sidecarWrite.content, 0o644);
    }
  }

  return { pluginDir, sidecars, skills, files };
}

export async function uninstallAntigravity(opts?: {
  homeDir?: string;
  dryRun?: boolean;
}): Promise<AntigravityUninstallResult> {
  const paths = getPlatformPaths(opts?.homeDir);
  const removed: string[] = [];

  // Remove ONLY plugins/perry-agent/ and sidecars/perry-agent-*/.
  // NEVER touch user_config.json or any other plugin/sidecar.
  try {
    const pluginStat = await lstat(paths.antigravityPluginDir);
    assertInsideDir(paths.antigravityConfigDir, paths.antigravityPluginDir);
    if (pluginStat.isDirectory() && !pluginStat.isSymbolicLink()) {
      if (!opts?.dryRun) {
        await rm(paths.antigravityPluginDir, { recursive: true, force: true });
      }
      removed.push(paths.antigravityPluginDir);
    }
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  let sidecarEntries;
  try {
    sidecarEntries = await readdir(paths.antigravitySidecarsDir, {
      withFileTypes: true,
    });
  } catch (err) {
    if (isEnoent(err)) return { removed };
    throw err;
  }

  for (const entry of sidecarEntries) {
    if (!PERRY_SIDECAR_REGEX.test(entry.name)) continue;
    const sidecarDir = path.join(paths.antigravitySidecarsDir, entry.name);
    assertInsideDir(paths.antigravitySidecarsDir, sidecarDir);
    const st = await lstat(sidecarDir);
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    if (!opts?.dryRun) {
      await rm(sidecarDir, { recursive: true, force: true });
    }
    removed.push(sidecarDir);
  }

  return { removed };
}
