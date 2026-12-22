import { copyFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readProfileTimezone, readScheduleConfig } from "../proactive/runner.js";
import { removeLocalSchedules } from "../proactive/scheduler.js";
import type { ScheduleConfig } from "../types.js";
import { verifyKeyCheck } from "../vault/crypto.js";
import {
  resolveMasterKey,
  type KeySource,
  type KeychainBackend,
} from "../vault/keychain.js";
import { VaultStore } from "../vault/store.js";
import { installAntigravity, uninstallAntigravity } from "./antigravity.js";
import { installClaude, uninstallClaude } from "./claude.js";
import { installCodex, uninstallCodex } from "./codex.js";
import {
  detectInstalledPlatforms,
  getPlatformPaths,
  isEnoent,
  pathExists,
  type DetectedPlatforms,
} from "./detect.js";

export type PlatformName = "antigravity" | "claude" | "codex";

export interface InitOptions {
  homeDir?: string;
  workspaceDir?: string;
  assetsDir?: string;
  perryBin?: string;
  platforms?: PlatformName[];
  dryRun?: boolean;
  initVault?: boolean;
  key?: Buffer;
  schedule?: ScheduleConfig;
  timezone?: string;
  preserveExistingSidecars?: boolean;
}

export interface InitResult {
  detected: DetectedPlatforms;
  installed: PlatformName[];
  files: string[];
  vaultInitialized: boolean;
}

export interface DoctorOptions {
  homeDir?: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  socketPath?: string;
  keychain?: KeychainBackend;
  platform?: NodeJS.Platform;
}

export interface DoctorReport {
  workspaceDir: string;
  vault: {
    path: string;
    initialized: boolean;
    manifestValid: boolean;
    keycheckPresent: boolean;
    keyMatch: boolean | null;
    error?: string;
  };
  key: {
    status: KeySource | "missing";
    available: boolean;
    error?: string;
  };
  platforms: DetectedPlatforms;
  schedules: {
    platform: NodeJS.Platform;
    configured: boolean;
    artifacts: string[];
    sidecars: string[];
  };
  ok: boolean;
}

export interface UpgradeOptions {
  homeDir?: string;
  workspaceDir?: string;
  assetsDir?: string;
  bundleSourcePath?: string;
  perryBin?: string;
  env?: NodeJS.ProcessEnv;
  socketPath?: string;
  keychain?: KeychainBackend;
  dryRun?: boolean;
}

export interface UpgradeResult {
  upgradedBundle: boolean;
  bundlePath?: string;
  platforms: PlatformName[];
  files: string[];
}

export interface UninstallOptions {
  homeDir?: string;
  workspaceDir?: string;
  deleteVault?: boolean;
  confirmedDeleteVault?: boolean;
  dryRun?: boolean;
}

export interface UninstallResult {
  removed: string[];
  vaultDeleted: boolean;
}

function redactSecrets(message: string): string {
  return message.replace(/perry_v1_[A-Za-z0-9_-]+/g, "perry_v1_[REDACTED]");
}

async function listMatchingFiles(
  dirPath: string,
  predicate: (name: string) => boolean
): Promise<string[]> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((entry) => predicate(entry.name))
      .map((entry) => path.join(dirPath, entry.name))
      .sort();
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
}

async function resolveDefaultBundleSource(): Promise<string | null> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../template/.perry/bin/perry.mjs"),
    path.resolve(here, "../../../template/.perry/bin/perry.mjs"),
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function runInit(opts?: InitOptions): Promise<InitResult> {
  const homeDir = opts?.homeDir ? path.resolve(opts.homeDir) : os.homedir();
  const workspaceDir = opts?.workspaceDir
    ? path.resolve(opts.workspaceDir)
    : process.env.PERRY_AGENT_HOME || process.cwd();

  const detected = await detectInstalledPlatforms(homeDir);
  const targetPlatforms: PlatformName[] = opts?.platforms
    ? [...opts.platforms]
    : (["antigravity", "claude", "codex"] as PlatformName[]).filter(
        (p) => detected[p]
      );

  if (opts?.initVault && !opts?.dryRun && !opts?.key) {
    throw new Error("runInit requires a master key when initVault is true.");
  }

  const installed: PlatformName[] = [];
  const files: string[] = [];

  const adapterOpts = {
    homeDir,
    assetsDir: opts?.assetsDir,
    workspaceDir,
    perryBin: opts?.perryBin,
    dryRun: opts?.dryRun,
  };

  for (const platform of targetPlatforms) {
    if (platform === "antigravity") {
      const res = await installAntigravity({
        ...adapterOpts,
        schedule: opts?.schedule,
        timezone: opts?.timezone,
        preserveExistingSidecars: opts?.preserveExistingSidecars,
      });
      files.push(...res.files);
      installed.push("antigravity");
    } else if (platform === "claude") {
      const res = await installClaude(adapterOpts);
      files.push(...res.updatedFiles);
      installed.push("claude");
    } else if (platform === "codex") {
      const res = await installCodex(adapterOpts);
      files.push(...res.updatedFiles);
      installed.push("codex");
    }
  }

  let vaultInitialized = false;
  if (opts?.initVault && opts?.key && !opts?.dryRun) {
    const store = new VaultStore(path.join(workspaceDir, "vault"), opts.key);
    await store.ensureInitialized();
    vaultInitialized = true;
  }

  return { detected, installed, files, vaultInitialized };
}

export async function runDoctor(opts?: DoctorOptions): Promise<DoctorReport> {
  const homeDir = opts?.homeDir ? path.resolve(opts.homeDir) : os.homedir();
  const env = opts?.env ?? process.env;
  const workspaceDir = path.resolve(
    opts?.workspaceDir ?? env.PERRY_AGENT_HOME ?? process.cwd()
  );
  const platform = opts?.platform ?? process.platform;
  const vaultPath = path.join(workspaceDir, "vault");
  const manifestPath = path.join(vaultPath, "manifest.json");
  const keycheckPath = path.join(vaultPath, "keycheck.enc");

  const [platforms, hasManifest, hasKeycheck] = await Promise.all([
    detectInstalledPlatforms(homeDir),
    pathExists(manifestPath),
    pathExists(keycheckPath),
  ]);

  let manifestValid = false;
  let vaultError: string | undefined;
  if (hasManifest) {
    try {
      const raw = JSON.parse(await readFile(manifestPath, "utf8")) as Record<
        string,
        unknown
      >;
      manifestValid =
        raw.schema_ver === 1 &&
        typeof raw.vault_id === "string" &&
        raw.cipher === "aes-256-gcm";
      if (!manifestValid) {
        vaultError = "Invalid vault manifest schema";
      }
    } catch (err) {
      vaultError = redactSecrets(err instanceof Error ? err.message : String(err));
    }
  }

  let keyStatus: KeySource | "missing" = "missing";
  let keyAvailable = false;
  let keyError: string | undefined;
  let keyMatch: boolean | null = null;
  let resolvedKey: Buffer | null = null;

  try {
    const resolved = await resolveMasterKey({
      env,
      socketPath: opts?.socketPath,
      keychain: opts?.keychain,
    });
    keyStatus = resolved.source;
    keyAvailable = true;
    resolvedKey = resolved.key;
  } catch (err) {
    keyError = redactSecrets(err instanceof Error ? err.message : String(err));
  }

  try {
    if (resolvedKey && hasKeycheck) {
      const blob = await readFile(keycheckPath);
      keyMatch = verifyKeyCheck(resolvedKey, blob);
    }
  } catch (err) {
    keyMatch = false;
    vaultError = redactSecrets(err instanceof Error ? err.message : String(err));
  } finally {
    resolvedKey?.fill(0);
  }

  const paths = getPlatformPaths(homeDir);
  let scheduleArtifacts: string[] = [];
  if (platform === "darwin") {
    scheduleArtifacts = await listMatchingFiles(
      path.join(homeDir, "Library", "LaunchAgents"),
      (name) => name.startsWith("io.perry-agent.") && name.endsWith(".plist")
    );
  } else if (platform === "linux") {
    scheduleArtifacts = await listMatchingFiles(
      path.join(homeDir, ".config", "systemd", "user"),
      (name) => name.startsWith("perry-agent-") && name.endsWith(".timer")
    );
  } else if (platform === "win32") {
    scheduleArtifacts = await listMatchingFiles(
      path.join(homeDir, ".perry-agent", "schedules"),
      (name) => name.startsWith("perry-agent-") && name.endsWith(".schtasks.json")
    );
  }

  const sidecarDirs = await listMatchingFiles(
    paths.antigravitySidecarsDir,
    (name) => name.startsWith("perry-agent-")
  );
  const sidecars: string[] = [];
  for (const dir of sidecarDirs) {
    const sidecarJson = path.join(dir, "sidecar.json");
    if (await pathExists(sidecarJson)) {
      sidecars.push(sidecarJson);
    }
  }

  const initialized = hasManifest && hasKeycheck;
  const ok = initialized && manifestValid && keyAvailable && keyMatch === true;

  return {
    workspaceDir,
    vault: {
      path: vaultPath,
      initialized,
      manifestValid,
      keycheckPresent: hasKeycheck,
      keyMatch,
      ...(vaultError ? { error: vaultError } : {}),
    },
    key: {
      status: keyStatus,
      available: keyAvailable,
      ...(keyError ? { error: keyError } : {}),
    },
    platforms,
    schedules: {
      platform,
      configured: scheduleArtifacts.length > 0 || sidecars.length > 0,
      artifacts: scheduleArtifacts,
      sidecars,
    },
    ok,
  };
}

export async function runUpgrade(opts?: UpgradeOptions): Promise<UpgradeResult> {
  const homeDir = opts?.homeDir ? path.resolve(opts.homeDir) : os.homedir();
  const workspaceDir = path.resolve(
    opts?.workspaceDir ?? process.env.PERRY_AGENT_HOME ?? process.cwd()
  );

  let upgradedBundle = false;
  let bundlePath: string | undefined;
  const sourceBundle = opts?.bundleSourcePath
    ? path.resolve(opts.bundleSourcePath)
    : await resolveDefaultBundleSource();

  if (sourceBundle && (await pathExists(sourceBundle))) {
    const targetBundle = path.join(workspaceDir, ".perry", "bin", "perry.mjs");
    if (!opts?.dryRun) {
      await mkdir(path.dirname(targetBundle), { recursive: true });
      await copyFile(sourceBundle, targetBundle);
    }
    upgradedBundle = true;
    bundlePath = targetBundle;
  }

  let schedule: ScheduleConfig | undefined;
  let timezone: string | undefined;
  let preserveExistingSidecars = false;

  const vaultDir = path.join(workspaceDir, "vault");
  const hasVault =
    (await pathExists(path.join(vaultDir, "manifest.json"))) &&
    (await pathExists(path.join(vaultDir, "keycheck.enc")));

  if (hasVault) {
    let resolvedKey: Buffer | null = null;
    try {
      const resolved = await resolveMasterKey({
        env: opts?.env,
        socketPath: opts?.socketPath,
        keychain: opts?.keychain,
      });
      resolvedKey = resolved.key;
      const store = new VaultStore(vaultDir, resolvedKey);
      const [vaultSchedule, profileTz] = await Promise.all([
        readScheduleConfig(store),
        readProfileTimezone(store),
      ]);
      schedule = vaultSchedule;
      timezone = profileTz?.trim() || vaultSchedule.timezone;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.startsWith("No perry-agent master key found.")) {
        throw err;
      }
      preserveExistingSidecars = true;
    } finally {
      resolvedKey?.fill(0);
    }
  } else {
    preserveExistingSidecars = true;
  }

  const initRes = await runInit({
    homeDir,
    workspaceDir,
    assetsDir: opts?.assetsDir,
    perryBin: opts?.perryBin ?? bundlePath,
    schedule,
    timezone,
    preserveExistingSidecars,
    dryRun: opts?.dryRun,
  });

  return {
    upgradedBundle,
    ...(bundlePath ? { bundlePath } : {}),
    platforms: initRes.installed,
    files: initRes.files,
  };
}

export async function runUninstall(
  opts?: UninstallOptions
): Promise<UninstallResult> {
  if (opts?.deleteVault === true && opts?.confirmedDeleteVault !== true) {
    throw new Error(
      "Refusing to delete vault/ without explicit confirmation (confirmedDeleteVault: true)."
    );
  }

  const homeDir = opts?.homeDir ? path.resolve(opts.homeDir) : os.homedir();
  const workspaceDir = path.resolve(
    opts?.workspaceDir ?? process.env.PERRY_AGENT_HOME ?? process.cwd()
  );

  const [agRes, claudeRes, codexRes, schedRes] = await Promise.all([
    uninstallAntigravity({ homeDir, dryRun: opts?.dryRun }),
    uninstallClaude({ homeDir, dryRun: opts?.dryRun }),
    uninstallCodex({ homeDir, dryRun: opts?.dryRun }),
    removeLocalSchedules({
      platform: process.platform,
      homeDir,
      dryRun: opts?.dryRun,
    }),
  ]);

  const removed = [
    ...agRes.removed,
    ...claudeRes.updatedFiles,
    ...claudeRes.removedSkills,
    ...codexRes.updatedFiles,
    ...codexRes.removedSkills,
    ...schedRes.removed,
  ];

  let vaultDeleted = false;
  if (opts?.deleteVault === true && opts?.confirmedDeleteVault === true) {
    const vaultPath = path.join(workspaceDir, "vault");
    if (await pathExists(vaultPath)) {
      if (!opts?.dryRun) {
        await rm(vaultPath, { recursive: true, force: true });
      }
      vaultDeleted = true;
    }
  }

  return { removed, vaultDeleted };
}
