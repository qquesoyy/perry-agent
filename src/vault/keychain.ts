import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KEY_PREFIX, parseMasterKey } from "./crypto.js";
import { defaultUnlockSocketPath, queryUnlockAgent } from "./unlock-agent.js";

const SERVICE_NAME = "perry-agent";
const ACCOUNT_NAME = "master-key";
const EXEC_TIMEOUT_MS = 10_000;
const EXEC_MAX_BUFFER = 64 * 1024;
const MACOS_SECURITY_BIN = "/usr/bin/security";

export interface KeychainBackend {
  get(): Promise<string | null>;
  set(key: string): Promise<void>;
  delete(): Promise<void>;
  isAvailable(): Promise<boolean>;
}

export type KeySource = "env" | "unlock-agent" | "keychain" | "key-cmd";

interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | string | null;
}

function execFileSafe(
  file: string,
  args: string[],
  opts?: { input?: string; env?: NodeJS.ProcessEnv }
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      {
        env: opts?.env ?? process.env,
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: EXEC_MAX_BUFFER,
        encoding: "utf8",
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout, stderr, code: 0 });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { code?: number | string };
        resolve({
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
          code: execErr.code ?? null,
        });
      }
    );

    if (opts?.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.input, "utf8");
    }
  });
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const pathVar = env.PATH ?? env.Path ?? "";
  const dirs = pathVar.split(path.delimiter).filter((d) => d.length > 0);
  for (const dir of dirs) {
    if (await isExecutable(path.join(dir, name))) return true;
  }
  return false;
}

export function splitCommandArgs(
  command: string,
  platform: NodeJS.Platform = process.platform
): string[] {
  const args: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && platform !== "win32") {
        if (i + 1 >= command.length) {
          throw new Error("PERRY_AGENT_KEY_CMD has a trailing escape character");
        }
        const next = command[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      inToken = true;
      quote = ch;
      continue;
    }
    if (ch === "\\" && platform !== "win32") {
      if (i + 1 >= command.length) {
        throw new Error("PERRY_AGENT_KEY_CMD has a trailing escape character");
      }
      inToken = true;
      current += command[++i];
      continue;
    }
    inToken = true;
    current += ch;
  }

  if (quote !== null) {
    throw new Error("PERRY_AGENT_KEY_CMD contains an unmatched quote");
  }
  if (inToken) {
    args.push(current);
  }
  if (args.length === 0) {
    throw new Error("PERRY_AGENT_KEY_CMD must specify an executable command");
  }
  return args;
}

function validateResolvedKey(raw: string, sourceLabel: string): Buffer {
  try {
    return parseMasterKey(raw);
  } catch {
    throw new Error(
      `Invalid master key from ${sourceLabel}: expected ${KEY_PREFIX}<43 base64url chars>`
    );
  }
}

function createMacOSKeychain(env: NodeJS.ProcessEnv = process.env): KeychainBackend {
  return {
    isAvailable: () => isExecutable(MACOS_SECURITY_BIN),
    async get(): Promise<string | null> {
      const res = await execFileSafe(
        MACOS_SECURITY_BIN,
        [
          "find-generic-password",
          "-s",
          SERVICE_NAME,
          "-a",
          ACCOUNT_NAME,
          "-w",
        ],
        { env }
      );
      if (res.code === 44) return null;
      if (res.code !== 0) {
        throw new Error(`Failed to read master key from macOS Keychain (code: ${String(res.code)})`);
      }
      const value = res.stdout.replace(/\r?\n$/, "");
      return value.length > 0 ? value : null;
    },
    async set(key: string): Promise<void> {
      parseMasterKey(key);
      // Use `security -i` so the secret is sent over stdin and never exposed in argv/ps.
      const res = await execFileSafe(MACOS_SECURITY_BIN, ["-i"], {
        env,
        input: `add-generic-password -U -s ${SERVICE_NAME} -a ${ACCOUNT_NAME} -w ${key}\n`,
      });
      if (res.code !== 0 || res.stderr.trim().length > 0) {
        throw new Error(`Failed to store master key in macOS Keychain (code: ${String(res.code)})`);
      }
    },
    async delete(): Promise<void> {
      const res = await execFileSafe(
        MACOS_SECURITY_BIN,
        [
          "delete-generic-password",
          "-s",
          SERVICE_NAME,
          "-a",
          ACCOUNT_NAME,
        ],
        { env }
      );
      if (res.code !== 0 && res.code !== 44) {
        throw new Error(`Failed to delete master key from macOS Keychain (code: ${String(res.code)})`);
      }
    },
  };
}

function createLinuxKeychain(env: NodeJS.ProcessEnv = process.env): KeychainBackend {
  return {
    isAvailable: () => findExecutable("secret-tool", env),
    async get(): Promise<string | null> {
      const res = await execFileSafe(
        "secret-tool",
        [
          "lookup",
          "service",
          SERVICE_NAME,
          "account",
          ACCOUNT_NAME,
        ],
        { env }
      );
      if (res.code === 1 && res.stdout.length === 0) return null;
      if (res.code !== 0) {
        throw new Error(`Failed to read master key from secret-tool (code: ${String(res.code)})`);
      }
      const value = res.stdout.replace(/\r?\n$/, "");
      return value.length > 0 ? value : null;
    },
    async set(key: string): Promise<void> {
      parseMasterKey(key);
      const res = await execFileSafe(
        "secret-tool",
        [
          "store",
          "--label=perry-agent master key",
          "service",
          SERVICE_NAME,
          "account",
          ACCOUNT_NAME,
        ],
        { env, input: key }
      );
      if (res.code !== 0) {
        throw new Error(`Failed to store master key in secret-tool (code: ${String(res.code)})`);
      }
    },
    async delete(): Promise<void> {
      const res = await execFileSafe(
        "secret-tool",
        [
          "clear",
          "service",
          SERVICE_NAME,
          "account",
          ACCOUNT_NAME,
        ],
        { env }
      );
      if (res.code !== 0 && res.code !== 1) {
        throw new Error(`Failed to delete master key from secret-tool (code: ${String(res.code)})`);
      }
    },
  };
}

function createWindowsKeychain(env: NodeJS.ProcessEnv = process.env): KeychainBackend {
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const dpapiPath = path.join(localAppData, SERVICE_NAME, "key.dpapi");
  const systemRoot = env.SystemRoot || "C:\\Windows";
  const defaultPs = path.join(
    systemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );

  const resolvePowerShell = async (): Promise<string | null> => {
    if (await isExecutable(defaultPs)) return defaultPs;
    if (await findExecutable("pwsh.exe", env)) return "pwsh.exe";
    if (await findExecutable("powershell.exe", env)) return "powershell.exe";
    return null;
  };

  return {
    async isAvailable(): Promise<boolean> {
      return (await resolvePowerShell()) !== null;
    },
    async get(): Promise<string | null> {
      const ps = await resolvePowerShell();
      if (!ps) return null;
      const script = [
        "$p = $env:PERRY_DPAPI_PATH",
        "if (-not (Test-Path -LiteralPath $p)) { exit 0 }",
        "Add-Type -AssemblyName System.Security",
        "$enc = [System.IO.File]::ReadAllBytes($p)",
        "$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($dec))",
      ].join("; ");
      const res = await execFileSafe(
        ps,
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { env: { ...env, PERRY_DPAPI_PATH: dpapiPath } }
      );
      if (res.code !== 0) {
        throw new Error(`Failed to read master key from Windows DPAPI store (code: ${String(res.code)})`);
      }
      const value = res.stdout.replace(/\r?\n$/, "");
      return value.length > 0 ? value : null;
    },
    async set(key: string): Promise<void> {
      parseMasterKey(key);
      const ps = await resolvePowerShell();
      if (!ps) {
        throw new Error("PowerShell is not available for Windows DPAPI keychain storage");
      }
      const script = [
        "$p = $env:PERRY_DPAPI_PATH",
        "$k = [Console]::In.ReadLine()",
        "if ([string]::IsNullOrEmpty($k)) { exit 1 }",
        "$dir = Split-Path -Parent $p",
        "if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }",
        "Add-Type -AssemblyName System.Security",
        "$bytes = [System.Text.Encoding]::UTF8.GetBytes($k)",
        "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
        "$tmp = $p + '.tmp.' + $PID + '.' + [System.Guid]::NewGuid().ToString('N')",
        "try { [System.IO.File]::WriteAllBytes($tmp, $enc); Move-Item -LiteralPath $tmp -Destination $p -Force } finally { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue } }",
      ].join("; ");
      const res = await execFileSafe(
        ps,
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { input: `${key}\n`, env: { ...env, PERRY_DPAPI_PATH: dpapiPath } }
      );
      if (res.code !== 0) {
        throw new Error(`Failed to store master key in Windows DPAPI store (code: ${String(res.code)})`);
      }
    },
    async delete(): Promise<void> {
      await unlink(dpapiPath).catch((err: unknown) => {
        if (
          typeof err === "object" &&
          err !== null &&
          "code" in err &&
          (err as NodeJS.ErrnoException).code === "ENOENT"
        ) {
          return;
        }
        throw err;
      });
    },
  };
}

export function createPlatformKeychain(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): KeychainBackend {
  if (platform === "darwin") return createMacOSKeychain(env);
  if (platform === "linux") return createLinuxKeychain(env);
  if (platform === "win32") return createWindowsKeychain(env);
  return {
    isAvailable: async () => false,
    get: async () => null,
    set: async () => {
      throw new Error(`OS keychain backend is not supported on platform: ${platform}`);
    },
    delete: async () => {
      throw new Error(`OS keychain backend is not supported on platform: ${platform}`);
    },
  };
}

export async function resolveMasterKey(opts?: {
  env?: NodeJS.ProcessEnv;
  socketPath?: string;
  keychain?: KeychainBackend;
}): Promise<{ key: Buffer; source: KeySource }> {
  const env = opts?.env ?? process.env;

  const envKey = env.PERRY_VAULT_KEY;
  if (typeof envKey === "string" && envKey.length > 0) {
    return {
      key: validateResolvedKey(envKey, "PERRY_VAULT_KEY"),
      source: "env",
    };
  }

  const socketPath = opts?.socketPath ?? defaultUnlockSocketPath(env);
  const agentKey = await queryUnlockAgent(socketPath);
  if (agentKey !== null) {
    return {
      key: validateResolvedKey(agentKey, "unlock-agent"),
      source: "unlock-agent",
    };
  }

  const keychain = opts?.keychain ?? createPlatformKeychain(process.platform, env);
  if (await keychain.isAvailable()) {
    const keychainKey = await keychain.get();
    if (keychainKey !== null && keychainKey.length > 0) {
      return {
        key: validateResolvedKey(keychainKey, "keychain"),
        source: "keychain",
      };
    }
  }

  const keyCmd = env.PERRY_AGENT_KEY_CMD;
  if (typeof keyCmd === "string" && keyCmd.length > 0) {
    const argv = splitCommandArgs(keyCmd);
    const res = await execFileSafe(argv[0], argv.slice(1), { env });
    if (res.code !== 0) {
      throw new Error(
        `PERRY_AGENT_KEY_CMD failed (code: ${String(res.code)}); output suppressed to prevent secret leaks`
      );
    }
    const output = res.stdout.replace(/\r?\n$/, "");
    if (output.length === 0) {
      throw new Error("PERRY_AGENT_KEY_CMD returned empty output");
    }
    return {
      key: validateResolvedKey(output, "PERRY_AGENT_KEY_CMD"),
      source: "key-cmd",
    };
  }

  throw new Error(
    "No perry-agent master key found. Configure one of: PERRY_VAULT_KEY env var, " +
      "`perry unlock` RAM unlock agent, OS keychain, or PERRY_AGENT_KEY_CMD."
  );
}
