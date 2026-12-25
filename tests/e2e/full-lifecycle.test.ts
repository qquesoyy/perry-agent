import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { TrustManager } from "../../src/core/trust.js";
import { hashWatcherItemKey } from "../../src/core/watchers.js";
import {
  exportEncryptedArchive,
  importEncryptedArchive,
} from "../../src/portability/archive.js";
import { runRitual } from "../../src/proactive/runner.js";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import { VaultKeyMismatchError, VaultStore } from "../../src/vault/store.js";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const CLI_ENTRY = path.join(REPO_ROOT, "dist", "cli", "index.js");
const BUNDLE_PATH = path.join(REPO_ROOT, "template", ".perry", "bin", "perry.mjs");
const ASSETS_DIR = path.join(REPO_ROOT, "assets");

const COMMIT_MSG_RE = /^perry: sync \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const EXPECTED_MCP_TOOLS = [
  "perry_session_briefing",
  "perry_profile",
  "perry_onboarding",
  "perry_memory",
  "perry_tasks",
  "perry_life_tracker",
  "perry_research",
  "perry_files_index",
  "perry_comms_snapshot",
  "perry_trust",
  "perry_approvals",
  "perry_handoff",
  "perry_transcripts",
  "perry_notify",
  "perry_schedule",
  "perry_watchers",
];

const DOC_FILES = [
  "README.md",
  "README.ru.md",
  "docs/MODELS.md",
  "docs/ru/MODELS.md",
  "docs/CONNECTORS.md",
  "docs/ru/CONNECTORS.md",
  "docs/PRIVACY.md",
  "docs/ru/PRIVACY.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "LICENSE",
] as const;

const MARKDOWN_DOCS = DOC_FILES.filter((f) => f.endsWith(".md"));

function makeIsolatedEnv(homeDir: string, vaultKey?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, ".config"),
    XDG_RUNTIME_DIR: path.join(homeDir, ".runtime"),
    LOCALAPPDATA: path.join(homeDir, ".localappdata"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Perry Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Perry Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  delete env.PERRY_AGENT_HOME;
  delete env.PERRY_AGENT_KEY_CMD;
  if (vaultKey !== undefined) {
    env.PERRY_VAULT_KEY = vaultKey;
  } else {
    delete env.PERRY_VAULT_KEY;
  }
  return env;
}

async function runGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: env ?? {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Perry Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Perry Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
    timeout: 15_000,
  });
  return stdout.trim();
}

async function configureGitIdentity(repoDir: string, env: NodeJS.ProcessEnv): Promise<void> {
  await runGit(repoDir, ["config", "user.name", "Perry Test"], env);
  await runGit(repoDir, ["config", "user.email", "test@example.invalid"], env);
}

async function runNodeCli(
  entry: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv }
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(process.execPath, [entry, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    timeout: 15_000,
  });
}

async function runNodeCliWithStdin(
  entry: string,
  args: string[],
  stdinText: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv }
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI process timed out: ${args.join(" ")} (${stderr})`));
    }, 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
    child.stdin.end(stdinText);
  });
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

class StdioMcpClient {
  private readonly child;
  private readonly pending = new Map<
    number,
    { resolve: (res: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();
  private stderrBuf = "";
  private nextId = 1;

  constructor(
    bundlePath: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    extraArgs: string[] = []
  ) {
    this.child = spawn(process.execPath, [bundlePath, "mcp", ...extraArgs], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuf += chunk.toString("utf8");
    });

    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed) as JsonRpcResponse;
      if (typeof msg.id === "number") {
        const waiter = this.pending.get(msg.id);
        if (waiter) {
          this.pending.delete(msg.id);
          waiter.resolve(msg);
        }
      }
    });

    this.child.on("exit", (code) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(
          new Error(`MCP process exited early (code=${String(code)}): ${this.stderrBuf}`)
        );
      }
      this.pending.clear();
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) {
      payload.params = params;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method} (${this.stderrBuf})`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) {
      payload.params = params;
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async close(): Promise<number | null> {
    if (this.child.exitCode !== null) {
      return this.child.exitCode;
    }
    const exitPromise = new Promise<number | null>((resolve) => {
      this.child.once("exit", (code) => resolve(code));
    });
    this.child.stdin.end();
    return exitPromise;
  }
}

async function collectEncFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  if (!(await pathExists(dir))) return results;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectEncFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".enc")) {
      results.push(full);
    }
  }
  return results;
}

function extractRelativeMarkdownLinks(markdown: string): string[] {
  // Strip fenced code blocks and inline code spans before matching links.
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, "");
  const withoutInlineCode = withoutFences.replace(/`[^`\n]*`/g, "");
  const links: string[] = [];
  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of withoutInlineCode.matchAll(linkRe)) {
    const rawTarget = match[1].trim();
    if (
      !rawTarget ||
      rawTarget.startsWith("http://") ||
      rawTarget.startsWith("https://") ||
      rawTarget.startsWith("mailto:") ||
      rawTarget.startsWith("#")
    ) {
      continue;
    }
    links.push(rawTarget);
  }
  return links;
}

describe("full E2E lifecycle", () => {
  it("runs init -> cross-AI onboarding -> conflict-free git merge -> transcript sync & PERRY1 migration -> uninstall", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "perry-e2e-"));
    try {
      const bareOrigin = path.join(tmpRoot, "origin.git");
      const myPerry = path.join(tmpRoot, "my-perry");
      const phoneClone = path.join(tmpRoot, "clone-phone");
      const laptopClone = path.join(tmpRoot, "clone-laptop");
      const restoredPerry = path.join(tmpRoot, "restored-perry");
      const fakeHome = path.join(tmpRoot, "home");
      const archivePath = path.join(tmpRoot, "backup.perry");

      const key1 = generateMasterKey();
      const key2 = generateMasterKey();
      const envKey1 = makeIsolatedEnv(fakeHome, key1);
      // Opt out of default-on autoCommit so explicit `perry sync` calls exercise commit creation.
      envKey1.PERRY_AUTO_COMMIT = "0";
      const envKey2 = makeIsolatedEnv(fakeHome, key2);

      // Seed fake home with pre-existing configs for all 3 platforms.
      const preExistingClaudeJson = {
        theme: "dark",
        mcpServers: {
          github: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
          },
        },
      };
      const preExistingClaudeMd = "# Custom User Claude Rules\nAlways keep TypeScript strict.\n";
      const preExistingClaudeSettings = {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "echo user-custom-hook" }],
            },
          ],
        },
      };
      const preExistingCodexToml = [
        "# Existing Codex configuration",
        'model = "gpt-6.2-sol"',
        "",
        "[mcp_servers.existing]",
        'command = "custom-mcp"',
        'args = ["--stdio"]',
        "",
      ].join("\n");
      const preExistingCodexAgentsMd = "# Custom Codex Instructions\nKeep diffs small.\n";

      await mkdir(path.join(fakeHome, ".gemini", "config"), { recursive: true });
      await mkdir(path.join(fakeHome, ".claude"), { recursive: true });
      await mkdir(path.join(fakeHome, ".codex"), { recursive: true });
      await mkdir(path.join(fakeHome, ".runtime"), { recursive: true, mode: 0o700 });

      await writeFile(
        path.join(fakeHome, ".claude.json"),
        `${JSON.stringify(preExistingClaudeJson, null, 2)}\n`,
        "utf8"
      );
      await writeFile(path.join(fakeHome, ".claude", "CLAUDE.md"), preExistingClaudeMd, "utf8");
      await writeFile(
        path.join(fakeHome, ".claude", "settings.json"),
        `${JSON.stringify(preExistingClaudeSettings, null, 2)}\n`,
        "utf8"
      );
      await writeFile(path.join(fakeHome, ".codex", "config.toml"), preExistingCodexToml, "utf8");
      await writeFile(path.join(fakeHome, ".codex", "AGENTS.md"), preExistingCodexAgentsMd, "utf8");

      // 1. Bare origin + clone my-perry + vendor offline bundle + perry init
      await runGit(tmpRoot, ["init", "--bare", "--initial-branch=main", bareOrigin], envKey1);
      await runGit(tmpRoot, ["clone", bareOrigin, myPerry], envKey1);
      await configureGitIdentity(myPerry, envKey1);

      const vendoredBundle = path.join(myPerry, ".perry", "bin", "perry.mjs");
      await mkdir(path.dirname(vendoredBundle), { recursive: true });
      await copyFile(BUNDLE_PATH, vendoredBundle);
      await writeFile(
        path.join(myPerry, ".gitignore"),
        ".env\n.env.*\n*.key\nnode_modules/\n*.tmp.*\n",
        "utf8"
      );

      const initRes = await runNodeCli(
        CLI_ENTRY,
        [
          "init",
          "--workspace",
          myPerry,
          "--assets-dir",
          ASSETS_DIR,
          "--perry-bin",
          vendoredBundle,
          "--init-vault",
          "--json",
        ],
        { cwd: myPerry, env: envKey1 }
      );
      const initJson = JSON.parse(initRes.stdout) as {
        installed: string[];
        vaultInitialized: boolean;
      };
      assert.equal(initJson.vaultInitialized, true);
      assert.deepEqual([...initJson.installed].sort(), ["antigravity", "claude", "codex"]);

      assert.equal(await pathExists(path.join(myPerry, "node_modules")), false);
      assert.equal(await pathExists(path.join(myPerry, "vault", "manifest.json")), true);
      assert.equal(await pathExists(path.join(myPerry, "vault", "keycheck.enc")), true);
      assert.equal(
        await pathExists(path.join(fakeHome, ".gemini", "config", "plugins", "perry-agent")),
        true
      );

      // Verify vendored offline bundle works with zero node_modules
      const offlineBriefing = await runNodeCli(vendoredBundle, ["briefing", "--json"], {
        cwd: myPerry,
        env: envKey1,
      });
      const initialBrief = JSON.parse(offlineBriefing.stdout) as {
        onboarding_state: string;
        bullets: string[];
      };
      assert.equal(initialBrief.onboarding_state, "not_started");
      assert.ok(Array.isArray(initialBrief.bullets));

      // 2. Onboarding in Claude CLI -> pause -> resume via Antigravity MCP stdio
      await runNodeCli(
        CLI_ENTRY,
        [
          "onboarding",
          "record-turn",
          "--workspace",
          myPerry,
          "--module",
          "identity_and_rhythm",
          "--question",
          "Tell me briefly about yourself",
          "--answer",
          "I build audio tools and live in Zurich",
          "--open-branches",
          "projects,leaks",
          "--json",
        ],
        { cwd: myPerry, env: envKey1 }
      );
      await runNodeCli(
        CLI_ENTRY,
        [
          "onboarding",
          "pause",
          "--workspace",
          myPerry,
          "--current-module",
          "work_projects_and_leaks",
          "--open-branches",
          "projects,leaks",
          "--summary",
          "Paused in Claude after module 1",
          "--json",
        ],
        { cwd: myPerry, env: envKey1 }
      );

      const mcp = new StdioMcpClient(vendoredBundle, myPerry, envKey1);
      try {
        const initRpc = await mcp.request("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "antigravity-e2e", version: "1.0.0" },
        });
        assert.equal(initRpc.error, undefined);
        mcp.notify("notifications/initialized");

        const listRpc = await mcp.request("tools/list");
        const tools = ((listRpc.result as { tools: Array<{ name: string }> }).tools ?? []).map(
          (t) => t.name
        );
        assert.equal(tools.length, 16);
        assert.deepEqual([...tools].sort(), [...EXPECTED_MCP_TOOLS].sort());

        const briefRpc = await mcp.request("tools/call", {
          name: "perry_session_briefing",
          arguments: {},
        });
        const briefPayload = JSON.parse(
          (briefRpc.result as { content: Array<{ text: string }> }).content[0].text
        ) as { onboarding_state: string };
        assert.equal(briefPayload.onboarding_state, "paused");

        const onboardRpc = await mcp.request("tools/call", {
          name: "perry_onboarding",
          arguments: { action: "status" },
        });
        const onboardPayload = JSON.parse(
          (onboardRpc.result as { content: Array<{ text: string }> }).content[0].text
        ) as {
          state: string;
          current_module: string;
          covered_modules: string[];
          open_branches: string[];
          turns: Array<{ module: string; answer: string }>;
        };
        assert.equal(onboardPayload.state, "paused");
        assert.equal(onboardPayload.current_module, "work_projects_and_leaks");
        assert.ok(onboardPayload.covered_modules.includes("identity_and_rhythm"));
        assert.deepEqual(onboardPayload.open_branches, ["projects", "leaks"]);
        assert.equal(onboardPayload.turns.length, 1);
        assert.equal(onboardPayload.turns[0].answer, "I build audio tools and live in Zurich");

        // Mutate onboarding from Antigravity MCP side and confirm via CLI afterward (bidirectional).
        const mcpRecordRpc = await mcp.request("tools/call", {
          name: "perry_onboarding",
          arguments: {
            action: "record_turn",
            module: "work_projects_and_leaks",
            question: "What are your main active projects?",
            answer: "Shipping audio DSP plugin v2 and weekly launch sync",
            open_branches: ["leaks"],
          },
        });
        assert.equal(
          (mcpRecordRpc.result as { isError?: boolean }).isError,
          false
        );
      } finally {
        const mcpExit = await mcp.close();
        assert.equal(mcpExit, 0);
      }

      const cliAfterMcp = JSON.parse(
        (
          await runNodeCli(
            CLI_ENTRY,
            ["onboarding", "status", "--workspace", myPerry, "--json"],
            { cwd: myPerry, env: envKey1 }
          )
        ).stdout
      ) as {
        state: string;
        current_module: string;
        covered_modules: string[];
        open_branches: string[];
        turns: Array<{ module: string; answer: string }>;
      };
      assert.equal(cliAfterMcp.state, "in_progress");
      assert.equal(cliAfterMcp.current_module, "work_projects_and_leaks");
      assert.ok(cliAfterMcp.covered_modules.includes("identity_and_rhythm"));
      assert.ok(cliAfterMcp.covered_modules.includes("work_projects_and_leaks"));
      assert.deepEqual(cliAfterMcp.open_branches, ["leaks"]);
      assert.equal(cliAfterMcp.turns.length, 2);
      assert.equal(
        cliAfterMcp.turns[1].answer,
        "Shipping audio DSP plugin v2 and weekly launch sync"
      );

      // 3. Concurrent phone & laptop branch edits on same profile & task UUID -> real git merge
      await runGit(myPerry, ["add", ".gitignore", ".perry"], envKey1);
      await runGit(myPerry, ["commit", "-m", "chore: bootstrap workspace"], envKey1);
      const initialSync = JSON.parse(
        (
          await runNodeCli(
            CLI_ENTRY,
            ["sync", "--no-pull", "--no-push", "--workspace", myPerry, "--json"],
            { cwd: myPerry, env: envKey1 }
          )
        ).stdout
      ) as { pulled: boolean; committed: boolean; pushed: boolean };
      assert.equal(initialSync.committed, true);
      assert.match(await runGit(myPerry, ["log", "-1", "--format=%s"], envKey1), COMMIT_MSG_RE);
      await runGit(myPerry, ["push", "-u", "origin", "main"], envKey1);

      await runGit(tmpRoot, ["clone", bareOrigin, phoneClone], envKey1);
      await runGit(tmpRoot, ["clone", bareOrigin, laptopClone], envKey1);
      await configureGitIdentity(phoneClone, envKey1);
      await configureGitIdentity(laptopClone, envKey1);

      await runGit(phoneClone, ["checkout", "-b", "branch-phone"], envKey1);
      await runGit(laptopClone, ["checkout", "-b", "branch-laptop"], envKey1);

      const key1Buf = parseMasterKey(key1);
      const taskUuid = "11111111-2222-4333-8444-555555555555";
      try {
        // Phone edits via compiled CLI.
        await runNodeCli(
          CLI_ENTRY,
          [
            "profile",
            "patch",
            "--workspace",
            phoneClone,
            "--user-name",
            "Alex",
            "--language",
            "en",
            "--json",
          ],
          { cwd: phoneClone, env: envKey1 }
        );
        await runNodeCli(
          CLI_ENTRY,
          [
            "tasks",
            "upsert",
            "--workspace",
            phoneClone,
            "--id",
            taskUuid,
            "--title",
            "Review launch notes",
            "--status",
            "open",
            "--priority",
            "high",
            "--json",
          ],
          { cwd: phoneClone, env: envKey1 }
        );
        const phoneSync = JSON.parse(
          (
            await runNodeCli(
              CLI_ENTRY,
              ["sync", "--no-pull", "--no-push", "--workspace", phoneClone, "--json"],
              { cwd: phoneClone, env: envKey1 }
            )
          ).stdout
        ) as { pulled: boolean; committed: boolean; pushed: boolean };
        assert.equal(phoneSync.committed, true);
        assert.match(await runGit(phoneClone, ["log", "-1", "--format=%s"], envKey1), COMMIT_MSG_RE);
        await runGit(phoneClone, ["push", "-u", "origin", "branch-phone"], envKey1);

        // Ensure laptop revision timestamp sorts deterministically after phone's task edit.
        await new Promise((resolve) => setTimeout(resolve, 20));

        // Laptop edits via vendored offline bundle.
        await runNodeCli(
          vendoredBundle,
          [
            "profile",
            "patch",
            "--workspace",
            laptopClone,
            "--assistant-name",
            "Nova",
            "--timezone",
            "Europe/Zurich",
            "--json",
          ],
          { cwd: laptopClone, env: envKey1 }
        );
        await runNodeCli(
          vendoredBundle,
          [
            "tasks",
            "upsert",
            "--workspace",
            laptopClone,
            "--id",
            taskUuid,
            "--title",
            "Review launch notes",
            "--status",
            "waiting",
            "--waiting-on",
            "Elena",
            "--priority",
            "urgent",
            "--json",
          ],
          { cwd: laptopClone, env: envKey1 }
        );
        const laptopSync = JSON.parse(
          (
            await runNodeCli(
              vendoredBundle,
              ["sync", "--no-pull", "--no-push", "--workspace", laptopClone, "--json"],
              { cwd: laptopClone, env: envKey1 }
            )
          ).stdout
        ) as { pulled: boolean; committed: boolean; pushed: boolean };
        assert.equal(laptopSync.committed, true);
        assert.match(await runGit(laptopClone, ["log", "-1", "--format=%s"], envKey1), COMMIT_MSG_RE);
        await runGit(laptopClone, ["push", "-u", "origin", "branch-laptop"], envKey1);

        // Real git merges into main — must have ZERO conflicts.
        await runGit(myPerry, ["fetch", "origin"], envKey1);
        await runGit(myPerry, ["merge", "--no-edit", "origin/branch-phone"], envKey1);
        await runGit(myPerry, ["merge", "--no-edit", "origin/branch-laptop"], envKey1);

        const mergedProfile = JSON.parse(
          (
            await runNodeCli(
              CLI_ENTRY,
              ["profile", "get", "--workspace", myPerry, "--json"],
              { cwd: myPerry, env: envKey1 }
            )
          ).stdout
        ) as Record<string, unknown>;
        assert.equal(mergedProfile.user_name, "Alex");
        assert.equal(mergedProfile.language, "en");
        assert.equal(mergedProfile.assistant_name, "Nova");
        assert.equal(mergedProfile.timezone, "Europe/Zurich");

        const mergedTasks = JSON.parse(
          (
            await runNodeCli(
              CLI_ENTRY,
              ["tasks", "list", "--workspace", myPerry, "--json"],
              { cwd: myPerry, env: envKey1 }
            )
          ).stdout
        ) as Array<{
          id: string;
          data: { title: string; status: string; waiting_on?: string; priority?: string };
        }>;
        const mergedTask = mergedTasks.find((t) => t.id === taskUuid);
        assert.ok(mergedTask);
        assert.equal(mergedTask.data.title, "Review launch notes");
        assert.equal(mergedTask.data.status, "waiting");
        assert.equal(mergedTask.data.waiting_on, "Elena");
        assert.equal(mergedTask.data.priority, "urgent");

        const trackedVaultFiles = await runGit(myPerry, ["ls-files", "vault/"], envKey1);
        const commitSubjects = await runGit(myPerry, ["log", "--format=%s"], envKey1);
        const encFiles = await collectEncFiles(path.join(myPerry, "vault"));
        assert.ok(encFiles.length > 0);
        const encContents = await Promise.all(
          encFiles.map(async (f) => ({
            file: f,
            raw: (await readFile(f)).toString("latin1"),
          }))
        );
        for (const secretText of [
          "Alex",
          "Nova",
          "Zurich",
          "launch notes",
          "Elena",
          "audio tools",
          "weekly launch sync",
        ]) {
          assert.equal(trackedVaultFiles.includes(secretText), false);
          assert.equal(commitSubjects.includes(secretText), false);
          for (const { file, raw } of encContents) {
            assert.equal(
              raw.includes(secretText),
              false,
              `Encrypted vault file ${file} unexpectedly contained plaintext "${secretText}"`
            );
          }
        }

        // 4. Transcript sync (perry-only protects work repos) + PERRY1 encrypted archive migration
        const claudePersonalFile = path.join(
          fakeHome,
          ".claude",
          "projects",
          "-tmp-my-perry",
          "personal-session.jsonl"
        );
        const claudeWorkFile = path.join(
          fakeHome,
          ".claude",
          "projects",
          "-tmp-work-client",
          "work-session.jsonl"
        );
        const agPersonalFile = path.join(
          fakeHome,
          ".gemini",
          "antigravity",
          "brain",
          "ag-perry-1",
          ".system_generated",
          "logs",
          "transcript.jsonl"
        );
        const codexWorkFile = path.join(
          fakeHome,
          ".codex",
          "sessions",
          "2026",
          "12",
          "22",
          "rollout-work-client.jsonl"
        );

        await mkdir(path.dirname(claudePersonalFile), { recursive: true });
        await mkdir(path.dirname(claudeWorkFile), { recursive: true });
        await mkdir(path.dirname(agPersonalFile), { recursive: true });
        await mkdir(path.dirname(codexWorkFile), { recursive: true });

        await writeFile(
          claudePersonalFile,
          [
            JSON.stringify({
              type: "user",
              cwd: myPerry,
              timestamp: "2026-12-22T09:15:00Z",
              message: {
                role: "user",
                content: [{ type: "text", text: "PERSONAL_PERRY_CHAT_MARKER_7391 plan day" }],
              },
            }),
            JSON.stringify({
              type: "assistant",
              cwd: myPerry,
              timestamp: "2026-12-22T09:15:02Z",
              message: {
                role: "assistant",
                content: [
                  {
                    type: "tool_use",
                    name: "mcp__perry-agent__perry_tasks",
                    input: { action: "list" },
                  },
                ],
              },
            }),
          ].join("\n") + "\n",
          "utf8"
        );

        const workContent =
          JSON.stringify({
            type: "user",
            cwd: "/tmp/work-client",
            timestamp: "2026-12-22T09:16:00Z",
            message: {
              role: "user",
              content: [{ type: "text", text: "WORK_CLIENT_SECRET_CODE_8842 refactor API" }],
            },
          }) + "\n";
        await writeFile(claudeWorkFile, workContent, "utf8");

        await writeFile(
          agPersonalFile,
          [
            JSON.stringify({
              role: "user",
              timestamp: "2026-12-22T09:17:00Z",
              content: "AG_PERRY_BRIEF_4410 open morning briefing",
            }),
            JSON.stringify({
              type: "planner_response",
              timestamp: "2026-12-22T09:17:02Z",
              parts: [{ functionCall: { name: "perry_session_briefing", args: {} } }],
            }),
          ].join("\n") + "\n",
          "utf8"
        );

        const codexWorkContent =
          [
            JSON.stringify({
              type: "session_meta",
              payload: { id: "codex-work-1", cwd: "/tmp/work-client" },
            }),
            JSON.stringify({
              type: "response_item",
              timestamp: "2026-12-22T09:18:00Z",
              payload: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "CODEX_WORK_ONLY_5521 debug client SQL" }],
              },
            }),
          ].join("\n") + "\n";
        await writeFile(codexWorkFile, codexWorkContent, "utf8");

        const syncRes = await runNodeCli(
          CLI_ENTRY,
          ["transcripts", "sync", "--scope", "perry-only", "--workspace", myPerry, "--json"],
          { cwd: myPerry, env: envKey1 }
        );
        const syncJson = JSON.parse(syncRes.stdout) as {
          synced: number;
          skippedWorkSessions: number;
          purged: number;
        };
        assert.equal(syncJson.synced, 2);
        assert.equal(syncJson.skippedWorkSessions, 2);
        assert.equal(syncJson.purged, 0);

        // Work transcript files remain completely untouched on disk.
        assert.equal(await readFile(claudeWorkFile, "utf8"), workContent);
        assert.equal(await readFile(codexWorkFile, "utf8"), codexWorkContent);

        const personalSearch = await runNodeCli(
          CLI_ENTRY,
          [
            "transcripts",
            "search",
            "--query",
            "PERSONAL_PERRY_CHAT_MARKER_7391",
            "--workspace",
            myPerry,
            "--json",
          ],
          { cwd: myPerry, env: envKey1 }
        );
        assert.equal((JSON.parse(personalSearch.stdout) as unknown[]).length, 1);

        const workSearch = await runNodeCli(
          CLI_ENTRY,
          [
            "transcripts",
            "search",
            "--query",
            "WORK_CLIENT_SECRET_CODE_8842",
            "--workspace",
            myPerry,
            "--json",
          ],
          { cwd: myPerry, env: envKey1 }
        );
        assert.equal((JSON.parse(workSearch.stdout) as unknown[]).length, 0);

        // Export encrypted PERRY1 archive and assert zero plaintext inside bytes.
        const passphrase = "transfer-pass-strong-99";
        const exported = await exportEncryptedArchive(
          path.join(myPerry, "vault"),
          key1Buf,
          passphrase,
          archivePath
        );
        assert.ok(exported.recordCount >= 3);
        assert.equal(exported.transcriptCount, 2);

        const archiveBytes = await readFile(archivePath);
        assert.equal(archiveBytes.subarray(0, 6).toString("ascii"), "PERRY1");
        assert.equal(archiveBytes[6], 1);
        const archiveLatin1 = archiveBytes.toString("latin1");
        for (const leaked of [
          "Alex",
          "Nova",
          "Zurich",
          "launch notes",
          "Elena",
          "PERSONAL_PERRY_CHAT_MARKER_7391",
          "AG_PERRY_BRIEF_4410",
          "WORK_CLIENT_SECRET_CODE_8842",
          "CODEX_WORK_ONLY_5521",
          passphrase,
        ]) {
          assert.equal(
            archiveLatin1.includes(leaked),
            false,
            `Archive unexpectedly contained plaintext "${leaked}"`
          );
        }

        // Import into a brand-new workspace with a DIFFERENT PERRY_VAULT_KEY.
        const key2Buf = parseMasterKey(key2);
        try {
          await mkdir(restoredPerry, { recursive: true });
          const imported = await importEncryptedArchive(
            archivePath,
            passphrase,
            path.join(restoredPerry, "vault"),
            key2Buf,
            { mode: "restore" }
          );
          assert.equal(imported.importedRecords, exported.recordCount);
          assert.equal(imported.importedTranscripts, 2);

          // Wrong key (key1) must immediately fail on the restored vault.
          const wrongKeyStore = new VaultStore(path.join(restoredPerry, "vault"), key1Buf);
          await assert.rejects(() => wrongKeyStore.ensureInitialized(), VaultKeyMismatchError);

          // Verify full continuity via CLI using key2.
          const restoredProfile = JSON.parse(
            (
              await runNodeCli(
                CLI_ENTRY,
                ["profile", "get", "--workspace", restoredPerry, "--json"],
                { cwd: restoredPerry, env: envKey2 }
              )
            ).stdout
          ) as Record<string, unknown>;
          assert.equal(restoredProfile.user_name, "Alex");
          assert.equal(restoredProfile.assistant_name, "Nova");
          assert.equal(restoredProfile.timezone, "Europe/Zurich");

          const restoredBrief = JSON.parse(
            (
              await runNodeCli(
                CLI_ENTRY,
                ["briefing", "--workspace", restoredPerry, "--json"],
                { cwd: restoredPerry, env: envKey2 }
              )
            ).stdout
          ) as { onboarding_state: string };
          assert.equal(restoredBrief.onboarding_state, "in_progress");

          const restoredOnboarding = JSON.parse(
            (
              await runNodeCli(
                CLI_ENTRY,
                ["onboarding", "status", "--workspace", restoredPerry, "--json"],
                { cwd: restoredPerry, env: envKey2 }
              )
            ).stdout
          ) as {
            state: string;
            current_module: string;
            covered_modules: string[];
            turns: Array<{ answer: string }>;
          };
          assert.equal(restoredOnboarding.state, "in_progress");
          assert.equal(restoredOnboarding.current_module, "work_projects_and_leaks");
          assert.ok(restoredOnboarding.covered_modules.includes("identity_and_rhythm"));
          assert.ok(restoredOnboarding.covered_modules.includes("work_projects_and_leaks"));
          assert.equal(restoredOnboarding.turns.length, 2);
          assert.equal(
            restoredOnboarding.turns[0].answer,
            "I build audio tools and live in Zurich"
          );
          assert.equal(
            restoredOnboarding.turns[1].answer,
            "Shipping audio DSP plugin v2 and weekly launch sync"
          );

          const restoredTasks = JSON.parse(
            (
              await runNodeCli(
                CLI_ENTRY,
                ["tasks", "list", "--workspace", restoredPerry, "--json"],
                { cwd: restoredPerry, env: envKey2 }
              )
            ).stdout
          ) as Array<{
            id: string;
            data: { title: string; status: string; waiting_on?: string };
          }>;
          assert.ok(
            restoredTasks.some(
              (t) =>
                t.id === taskUuid &&
                t.data.title === "Review launch notes" &&
                t.data.status === "waiting" &&
                t.data.waiting_on === "Elena"
            )
          );

          const restoredTranscripts = JSON.parse(
            (
              await runNodeCli(
                CLI_ENTRY,
                [
                  "transcripts",
                  "search",
                  "--query",
                  "AG_PERRY_BRIEF_4410",
                  "--workspace",
                  restoredPerry,
                  "--json",
                ],
                { cwd: restoredPerry, env: envKey2 }
              )
            ).stdout
          ) as unknown[];
          assert.equal(restoredTranscripts.length, 1);
        } finally {
          key2Buf.fill(0);
        }
      } finally {
        key1Buf.fill(0);
      }

      // 5. Uninstall preserves pre-existing configs verbatim and removes Perry artifacts.
      await runNodeCli(CLI_ENTRY, ["uninstall", "--workspace", myPerry, "--json"], {
        cwd: myPerry,
        env: envKey1,
      });

      const afterClaudeJson = JSON.parse(
        await readFile(path.join(fakeHome, ".claude.json"), "utf8")
      ) as { theme: string; mcpServers: Record<string, unknown> };
      assert.equal(afterClaudeJson.theme, "dark");
      assert.deepEqual(afterClaudeJson.mcpServers.github, preExistingClaudeJson.mcpServers.github);
      assert.equal("perry-agent" in afterClaudeJson.mcpServers, false);

      const afterClaudeMd = await readFile(path.join(fakeHome, ".claude", "CLAUDE.md"), "utf8");
      assert.ok(afterClaudeMd.includes("Always keep TypeScript strict."));
      assert.equal(afterClaudeMd.includes("PERRY-AGENT:START"), false);
      assert.equal(afterClaudeMd.includes("PERRY-AGENT:END"), false);

      const afterClaudeSettings = JSON.parse(
        await readFile(path.join(fakeHome, ".claude", "settings.json"), "utf8")
      ) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
      const remainingCommands = afterClaudeSettings.hooks.PreToolUse.flatMap((e) =>
        e.hooks.map((h) => h.command)
      );
      assert.deepEqual(remainingCommands, ["echo user-custom-hook"]);

      const afterCodexToml = await readFile(path.join(fakeHome, ".codex", "config.toml"), "utf8");
      assert.ok(afterCodexToml.includes("# Existing Codex configuration"));
      assert.ok(afterCodexToml.includes("[mcp_servers.existing]"));
      assert.ok(afterCodexToml.includes('command = "custom-mcp"'));
      assert.equal(afterCodexToml.includes("mcp_servers.perry_agent"), false);

      const afterCodexAgentsMd = await readFile(path.join(fakeHome, ".codex", "AGENTS.md"), "utf8");
      assert.ok(afterCodexAgentsMd.includes("Keep diffs small."));
      assert.equal(afterCodexAgentsMd.includes("PERRY-AGENT:START"), false);

      assert.equal(
        await pathExists(path.join(fakeHome, ".gemini", "config", "plugins", "perry-agent")),
        false
      );
      for (const skillsDir of [
        path.join(fakeHome, ".claude", "skills"),
        path.join(fakeHome, ".codex", "skills"),
      ]) {
        if (await pathExists(skillsDir)) {
          const entries = await readdir(skillsDir);
          assert.deepEqual(
            entries.filter((name) => name.startsWith("perry-")),
            []
          );
        }
      }

      // Vault itself stays intact when --delete-vault is omitted.
      assert.equal(await pathExists(path.join(myPerry, "vault", "manifest.json")), true);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("runs full watcher E2E lifecycle via vendored bundle, git merge, compact, --watcher-mode, grants, and reminders flush", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "perry-watchers-e2e-"));
    const prevXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
    const prevLocalAppData = process.env.LOCALAPPDATA;
    try {
      const runtimeDir = path.join(tmpRoot, "runtime");
      const localAppData = path.join(tmpRoot, "localappdata");
      const fakeHome = path.join(tmpRoot, "home");
      const bareOrigin = path.join(tmpRoot, "origin.git");
      const myPerry = path.join(tmpRoot, "my-perry");
      const phoneClone = path.join(tmpRoot, "clone-phone");
      const laptopClone = path.join(tmpRoot, "clone-laptop");

      await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
      await mkdir(localAppData, { recursive: true, mode: 0o700 });
      await mkdir(fakeHome, { recursive: true, mode: 0o700 });

      process.env.XDG_RUNTIME_DIR = runtimeDir;
      process.env.LOCALAPPDATA = localAppData;

      const key = generateMasterKey();
      const env = {
        ...makeIsolatedEnv(fakeHome, key),
        XDG_RUNTIME_DIR: runtimeDir,
        LOCALAPPDATA: localAppData,
      };

      await runGit(tmpRoot, ["init", "--bare", "--initial-branch=main", bareOrigin], env);
      await runGit(tmpRoot, ["clone", bareOrigin, myPerry], env);
      await configureGitIdentity(myPerry, env);

      const vendoredBundle = path.join(myPerry, ".perry", "bin", "perry.mjs");
      await mkdir(path.dirname(vendoredBundle), { recursive: true });
      await copyFile(BUNDLE_PATH, vendoredBundle);
      await writeFile(
        path.join(myPerry, ".gitignore"),
        ".env\n.env.*\n*.key\nnode_modules/\n*.tmp.*\n",
        "utf8"
      );

      // Bootstrap vault and schedule purely through the zero-node_modules vendored bundle.
      assert.equal(await pathExists(path.join(myPerry, "node_modules")), false);
      await runNodeCli(
        vendoredBundle,
        [
          "profile",
          "patch",
          "--workspace",
          myPerry,
          "--timezone",
          "UTC",
          "--assistant-name",
          "Perry",
          "--json",
        ],
        { cwd: myPerry, env }
      );
      await runNodeCli(
        vendoredBundle,
        [
          "schedule",
          "update",
          "--workspace",
          myPerry,
          "--timezone",
          "UTC",
          "--quiet-hours-start",
          "23:00",
          "--quiet-hours-end",
          "07:00",
          "--max-notifications-per-hour",
          "10",
          "--json",
        ],
        { cwd: myPerry, env }
      );

      // 1. Upsert watcher with seed_seen_keys; raw event keys must never appear in .enc bytes.
      const watcherId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      const seedKeyRaw = "SECRET_SEED_EVENT_KEY_9012_BOARD_CALL";
      const seedHash = hashWatcherItemKey("calendar", seedKeyRaw);
      const upsertRes = JSON.parse(
        (
          await runNodeCli(
            vendoredBundle,
            [
              "watchers",
              "upsert",
              "--workspace",
              myPerry,
              "--data",
              JSON.stringify({
                id: watcherId,
                title: "Calendar watcher",
                source_kind: "calendar",
                condition: "New important meetings",
                interval_minutes: 15,
                seed_seen_keys: [seedKeyRaw],
              }),
              "--json",
            ],
            { cwd: myPerry, env }
          )
        ).stdout
      ) as { id: string; state: { seen_hashes: string[] } };
      assert.equal(upsertRes.id, watcherId);
      assert.deepEqual(upsertRes.state.seen_hashes, [seedHash]);

      const encAfterSeed = await collectEncFiles(path.join(myPerry, "vault"));
      assert.ok(encAfterSeed.length > 0);
      for (const file of encAfterSeed) {
        const raw = (await readFile(file)).toString("latin1");
        assert.equal(raw.includes(seedKeyRaw), false, `Raw seed key leaked in ${file}`);
        assert.equal(raw.includes("BOARD_CALL"), false, `Seed key fragment leaked in ${file}`);
      }

      // 2. Repeated ok_silent record_check writes 0 new .enc files (Silence-on-Git).
      for (let i = 0; i < 2; i += 1) {
        const silentRes = JSON.parse(
          (
            await runNodeCli(
              vendoredBundle,
              [
                "watchers",
                "record-check",
                "--workspace",
                myPerry,
                "--data",
                JSON.stringify({ id: watcherId, status: "ok_silent" }),
                "--json",
              ],
              { cwd: myPerry, env }
            )
          ).stdout
        ) as { written: boolean };
        assert.equal(silentRes.written, false);
      }
      const encAfterSilent = await collectEncFiles(path.join(myPerry, "vault"));
      assert.equal(encAfterSilent.length, encAfterSeed.length);

      // 3. Concurrent record_check on phone & laptop clones -> git merge -> vault compact.
      await runGit(myPerry, ["add", ".gitignore", ".perry"], env);
      await runGit(myPerry, ["commit", "-m", "chore: bootstrap watcher workspace"], env);
      await runNodeCli(
        vendoredBundle,
        ["sync", "--no-pull", "--no-push", "--workspace", myPerry, "--json"],
        { cwd: myPerry, env }
      );
      await runGit(myPerry, ["push", "-u", "origin", "main"], env);

      await runGit(tmpRoot, ["clone", bareOrigin, phoneClone], env);
      await runGit(tmpRoot, ["clone", bareOrigin, laptopClone], env);
      await configureGitIdentity(phoneClone, env);
      await configureGitIdentity(laptopClone, env);
      await runGit(phoneClone, ["checkout", "-b", "branch-phone"], env);
      await runGit(laptopClone, ["checkout", "-b", "branch-laptop"], env);

      const phoneKey = "PHONE_EVENT_1111";
      const laptopKey = "LAPTOP_EVENT_4444";
      const ackAlertKey = "ALERT_ACK_2222";
      const keepPhoneAlertKey = "ALERT_KEEP_3333";
      const keepLaptopAlertKey = "ALERT_LAPTOP_5555";
      const ackAlertHash = hashWatcherItemKey("calendar", ackAlertKey);
      const keepPhoneAlertHash = hashWatcherItemKey("calendar", keepPhoneAlertKey);
      const keepLaptopAlertHash = hashWatcherItemKey("calendar", keepLaptopAlertKey);

      await runNodeCli(
        vendoredBundle,
        [
          "watchers",
          "record-check",
          "--workspace",
          phoneClone,
          "--data",
          JSON.stringify({
            id: watcherId,
            status: "deferred_quiet",
            new_seen_keys: [phoneKey],
            checked_at: "2026-12-22T01:10:00Z",
            deferred_alerts: [
              {
                item_key: ackAlertKey,
                title: "Acked phone alert",
                summary: "Should be excluded after merge and compact",
                detected_at: "2026-12-22T01:05:00Z",
              },
              {
                item_key: keepPhoneAlertKey,
                title: "Phone alert to keep",
                summary: "Should be flushed outside quiet hours",
                detected_at: "2026-12-22T01:08:00Z",
              },
            ],
          }),
          "--json",
        ],
        { cwd: phoneClone, env }
      );
      await runNodeCli(
        vendoredBundle,
        [
          "watchers",
          "ack-deferred",
          watcherId,
          "--hashes",
          ackAlertHash,
          "--workspace",
          phoneClone,
          "--json",
        ],
        { cwd: phoneClone, env }
      );
      await runNodeCli(
        vendoredBundle,
        ["sync", "--no-pull", "--no-push", "--workspace", phoneClone, "--json"],
        { cwd: phoneClone, env }
      );
      await runGit(phoneClone, ["push", "-u", "origin", "branch-phone"], env);

      await new Promise((resolve) => setTimeout(resolve, 20));

      await runNodeCli(
        vendoredBundle,
        [
          "watchers",
          "record-check",
          "--workspace",
          laptopClone,
          "--data",
          JSON.stringify({
            id: watcherId,
            status: "deferred_quiet",
            new_seen_keys: [laptopKey],
            checked_at: "2026-12-22T01:20:00Z",
            deferred_alerts: [
              {
                item_key: ackAlertKey,
                title: "Stale laptop copy",
                summary: "Must not resurrect after merge",
                detected_at: "2026-12-22T01:15:00Z",
              },
              {
                item_key: keepLaptopAlertKey,
                title: "Laptop alert to keep",
                summary: "Should also be flushed outside quiet hours",
                detected_at: "2026-12-22T01:18:00Z",
              },
            ],
          }),
          "--json",
        ],
        { cwd: laptopClone, env }
      );
      await runNodeCli(
        vendoredBundle,
        ["sync", "--no-pull", "--no-push", "--workspace", laptopClone, "--json"],
        { cwd: laptopClone, env }
      );
      await runGit(laptopClone, ["push", "-u", "origin", "branch-laptop"], env);

      await runGit(myPerry, ["fetch", "origin"], env);
      await runGit(myPerry, ["merge", "--no-edit", "origin/branch-phone"], env);
      await runGit(myPerry, ["merge", "--no-edit", "origin/branch-laptop"], env);

      const compactRes = JSON.parse(
        (
          await runNodeCli(
            vendoredBundle,
            ["vault", "compact", "--min-revisions", "2", "--workspace", myPerry, "--json"],
            { cwd: myPerry, env }
          )
        ).stdout
      ) as { compactedRecords: number; removedFiles: number };
      assert.ok(compactRes.compactedRecords >= 1);
      assert.ok(compactRes.removedFiles >= 1);

      const mergedWatcher = JSON.parse(
        (
          await runNodeCli(
            vendoredBundle,
            ["watchers", "get", watcherId, "--workspace", myPerry, "--json"],
            { cwd: myPerry, env }
          )
        ).stdout
      ) as {
        state: {
          seen_hashes: string[];
          acked_deferred_hashes: string[];
          deferred_alerts: Array<{ item_hash: string }>;
        };
      };
      for (const expectedHash of [
        seedHash,
        hashWatcherItemKey("calendar", phoneKey),
        hashWatcherItemKey("calendar", laptopKey),
      ]) {
        assert.ok(mergedWatcher.state.seen_hashes.includes(expectedHash));
      }
      assert.ok(mergedWatcher.state.acked_deferred_hashes.includes(ackAlertHash));
      const mergedAlertHashes = mergedWatcher.state.deferred_alerts.map((a) => a.item_hash);
      assert.equal(mergedAlertHashes.includes(ackAlertHash), false);
      assert.ok(mergedAlertHashes.includes(keepPhoneAlertHash));
      assert.ok(mergedAlertHashes.includes(keepLaptopAlertHash));

      for (const file of await collectEncFiles(path.join(myPerry, "vault"))) {
        const raw = (await readFile(file)).toString("latin1");
        for (const secretKey of [
          seedKeyRaw,
          phoneKey,
          laptopKey,
          ackAlertKey,
          keepPhoneAlertKey,
          keepLaptopAlertKey,
        ]) {
          assert.equal(raw.includes(secretKey), false, `Plaintext key leaked in ${file}`);
        }
      }

      // 4. Isolated perry mcp --watcher-mode via vendored bundle stdio process.
      const watcherMcp = new StdioMcpClient(vendoredBundle, myPerry, env, ["--watcher-mode"]);
      try {
        const initRpc = await watcherMcp.request("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "watcher-e2e", version: "1.0.0" },
        });
        assert.equal(initRpc.error, undefined);
        watcherMcp.notify("notifications/initialized");

        for (const call of [
          { name: "perry_watchers", arguments: { action: "list" } },
          { name: "perry_watchers", arguments: { action: "get", id: watcherId } },
          { name: "perry_watchers", arguments: { action: "due", platform: "codex" } },
          { name: "perry_watchers", arguments: { action: "render_setup", platform: "codex" } },
          { name: "perry_watchers", arguments: { action: "can_auto_act", id: watcherId } },
          {
            name: "perry_watchers",
            arguments: { action: "record_check", id: watcherId, status: "ok_silent" },
          },
          {
            name: "perry_watchers",
            arguments: {
              action: "ack_deferred",
              id: watcherId,
              item_hashes: [ackAlertHash],
            },
          },
        ]) {
          const res = await watcherMcp.request("tools/call", call);
          assert.equal(
            (res.result as { isError?: boolean }).isError,
            false,
            `Expected watcher-mode to allow ${call.name}(${String(call.arguments.action)})`
          );
        }

        for (const blockedCall of [
          {
            name: "perry_watchers",
            arguments: {
              action: "upsert",
              title: "Injected watcher",
              source_kind: "web",
              condition: "anything",
            },
          },
          { name: "perry_watchers", arguments: { action: "delete", id: watcherId } },
          {
            name: "perry_memory",
            arguments: {
              action: "upsert",
              topic: "injection",
              content: "malicious fact",
            },
          },
        ]) {
          const res = await watcherMcp.request("tools/call", blockedCall);
          const result = res.result as {
            isError?: boolean;
            content?: Array<{ text: string }>;
          };
          assert.equal(
            result.isError,
            true,
            `Expected watcher-mode to block ${blockedCall.name}(${String(blockedCall.arguments.action)})`
          );
          assert.equal(
            result.content?.[0]?.text,
            `Tool "${blockedCall.name}" action "${String(blockedCall.arguments.action)}" is not allowed in watcher-mode MCP mode`
          );
        }
      } finally {
        assert.equal(await watcherMcp.close(), 0);
      }

      // 5. auto_act approval, payments ban, single-use 120s grant, and immutable audit trail.
      const autoWatcherId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
      const mcp = new StdioMcpClient(vendoredBundle, myPerry, env);
      try {
        const initRpc = await mcp.request("initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "interactive-e2e", version: "1.0.0" },
        });
        assert.equal(initRpc.error, undefined);
        mcp.notify("notifications/initialized");

        const paymentsRpc = await mcp.request("tools/call", {
          name: "perry_watchers",
          arguments: {
            action: "upsert",
            title: "Forbidden payments auto-act",
            source_kind: "email",
            condition: "New invoice",
            action_mode: "auto_act",
            confirmed_auto_act: true,
            auto_action: {
              category: "payments",
              instruction: "Pay invoice",
              target_scope: "Primary account",
              allowed_tools: ["stripe_charge"],
            },
          },
        });
        const paymentsResult = paymentsRpc.result as {
          isError?: boolean;
          content?: Array<{ text: string }>;
        };
        assert.equal(paymentsResult.isError, true);
        assert.equal(
          paymentsResult.content?.[0]?.text,
          'auto_act is permanently forbidden for category "payments"'
        );

        const autoUpsertRpc = await mcp.request("tools/call", {
          name: "perry_watchers",
          arguments: {
            action: "upsert",
            id: autoWatcherId,
            title: "Calendar copy auto-act",
            source_kind: "email",
            condition: "Confirmed dentist booking email",
            action_mode: "auto_act",
            confirmed_auto_act: true,
            auto_action: {
              category: "calendar_write",
              instruction: "Create calendar event from booking",
              target_scope: "Personal Google Calendar",
              allowed_tools: ["google_calendar_create_event"],
              max_actions_per_hour: 3,
              notify_on_action: true,
            },
          },
        });
        assert.equal((autoUpsertRpc.result as { isError?: boolean }).isError, false);

        const canActRpc = await mcp.request("tools/call", {
          name: "perry_watchers",
          arguments: { action: "can_auto_act", id: autoWatcherId },
        });
        assert.equal((canActRpc.result as { isError?: boolean }).isError, false);
        const canActPayload = JSON.parse(
          (canActRpc.result as { content: Array<{ text: string }> }).content[0].text
        ) as { allowed: boolean; category: string; grant_expires_at?: string };
        assert.equal(canActPayload.allowed, true);
        assert.equal(canActPayload.category, "calendar_write");
        assert.ok(typeof canActPayload.grant_expires_at === "string");
        const ttlDeltaMs = Date.parse(canActPayload.grant_expires_at) - Date.now();
        assert.ok(ttlDeltaMs > 0 && ttlDeltaMs <= 125_000);

        const hookPayload = JSON.stringify({ tool_name: "google_calendar_create_event" });
        const hookFirst = await runNodeCliWithStdin(
          vendoredBundle,
          ["hook", "pre-tool-use", "--workspace", myPerry],
          hookPayload,
          { cwd: myPerry, env }
        );
        assert.equal(hookFirst.code, 0);
        const firstDecision = JSON.parse(hookFirst.stdout) as {
          hookSpecificOutput: {
            permissionDecision: string;
            permissionDecisionReason?: string;
          };
        };
        assert.equal(firstDecision.hookSpecificOutput.permissionDecision, "allow");
        assert.equal(
          firstDecision.hookSpecificOutput.permissionDecisionReason,
          `watcher_auto_act:${autoWatcherId}`
        );

        const hookSecond = await runNodeCliWithStdin(
          vendoredBundle,
          ["hook", "pre-tool-use", "--workspace", myPerry],
          hookPayload,
          { cwd: myPerry, env }
        );
        assert.equal(hookSecond.code, 0);
        const secondDecision = JSON.parse(hookSecond.stdout) as {
          hookSpecificOutput: { permissionDecision: string };
        };
        assert.equal(secondDecision.hookSpecificOutput.permissionDecision, "ask");

        const executedRpc = await mcp.request("tools/call", {
          name: "perry_watchers",
          arguments: {
            action: "record_check",
            id: autoWatcherId,
            status: "auto_acted",
            executed_actions: [
              {
                status: "executed",
                target: "Personal Google Calendar",
                preview: "Created dentist appointment",
                item_key: "CAL_ITEM_7777",
              },
            ],
          },
        });
        assert.equal((executedRpc.result as { isError?: boolean }).isError, false);

        const auditRpc = await mcp.request("tools/call", {
          name: "perry_approvals",
          arguments: { action: "audit_log", limit: 10 },
        });
        assert.equal((auditRpc.result as { isError?: boolean }).isError, false);
        const auditEntries = JSON.parse(
          (auditRpc.result as { content: Array<{ text: string }> }).content[0].text
        ) as Array<{
          status: string;
          category: string;
          action: string;
          target?: string;
          preview: string;
        }>;
        assert.ok(
          auditEntries.some(
            (entry) =>
              entry.status === "executed" &&
              entry.category === "calendar_write" &&
              entry.action === `watcher_auto_act:${autoWatcherId}` &&
              entry.target === "Personal Google Calendar" &&
              entry.preview === "Created dentist appointment"
          )
        );

        for (const file of await collectEncFiles(path.join(myPerry, "vault"))) {
          const raw = (await readFile(file)).toString("latin1");
          assert.equal(raw.includes("CAL_ITEM_7777"), false, `Plaintext key leaked in ${file}`);
        }
      } finally {
        assert.equal(await mcp.close(), 0);
      }

      // 6. runRitual("reminders") flushes deferred watcher alerts outside quiet hours using mock notify.
      const keyBuf = parseMasterKey(key);
      try {
        const store = new VaultStore(path.join(myPerry, "vault"), keyBuf);
        const trust = new TrustManager(store);
        const delivered: Array<{ title: string; body: string }> = [];
        const flushNow = new Date("2026-12-22T12:00:00Z");
        const mockNotify = async (title: string, body: string) => {
          delivered.push({ title, body });
          return { sent: true };
        };

        const flushRun = await runRitual(store, trust, "reminders", {
          now: flushNow,
          notify: mockNotify,
        });
        assert.equal(flushRun.status, "sent");
        assert.equal(delivered.length, 2);
        assert.ok(delivered.some((m) => m.title.includes("Phone alert to keep")));
        assert.ok(delivered.some((m) => m.title.includes("Laptop alert to keep")));
        assert.equal(
          delivered.some((m) => m.title.includes("Acked phone alert") || m.title.includes("Stale laptop")),
          false
        );

        const secondRun = await runRitual(store, trust, "reminders", {
          now: flushNow,
          notify: mockNotify,
        });
        assert.equal(secondRun.status, "skipped_empty");
        assert.equal(delivered.length, 2);
      } finally {
        keyBuf.fill(0);
      }

      const afterFlushWatcher = JSON.parse(
        (
          await runNodeCli(
            vendoredBundle,
            ["watchers", "get", watcherId, "--workspace", myPerry, "--json"],
            { cwd: myPerry, env }
          )
        ).stdout
      ) as { state: { deferred_alerts: unknown[] } };
      assert.equal(afterFlushWatcher.state.deferred_alerts.length, 0);
    } finally {
      if (prevXdgRuntimeDir === undefined) {
        delete process.env.XDG_RUNTIME_DIR;
      } else {
        process.env.XDG_RUNTIME_DIR = prevXdgRuntimeDir;
      }
      if (prevLocalAppData === undefined) {
        delete process.env.LOCALAPPDATA;
      } else {
        process.env.LOCALAPPDATA = prevLocalAppData;
      }
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("runs full self-update E2E lifecycle via isolated vendored bundle with zero node_modules and zero PERRY_VAULT_KEY", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "perry-self-update-e2e-"));
    try {
      const fakeHome = path.join(tmpRoot, "home");
      const templateStage = path.join(tmpRoot, "template-stage");
      const bareTemplateRepo = path.join(tmpRoot, "template-origin.git");
      const myPerry = path.join(tmpRoot, "my-perry");
      const templateDir = path.join(REPO_ROOT, "template");

      await mkdir(fakeHome, { recursive: true, mode: 0o700 });
      await mkdir(path.join(fakeHome, ".runtime"), { recursive: true, mode: 0o700 });
      await mkdir(path.join(fakeHome, ".localappdata"), { recursive: true, mode: 0o700 });

      const envNoKey = makeIsolatedEnv(fakeHome);
      assert.equal("PERRY_VAULT_KEY" in envNoKey, false);
      assert.equal(envNoKey.PERRY_VAULT_KEY, undefined);

      // Build a real bare git repo directly from the repo's template/ directory.
      await cp(templateDir, templateStage, { recursive: true });
      await runGit(tmpRoot, ["init", "--bare", "--initial-branch=main", bareTemplateRepo], envNoKey);
      await runGit(templateStage, ["-c", "core.autocrlf=false", "init", "--initial-branch=main"], envNoKey);
      await configureGitIdentity(templateStage, envNoKey);
      await runGit(templateStage, ["-c", "core.autocrlf=false", "add", "-A"], envNoKey);
      await runGit(templateStage, ["-c", "core.autocrlf=false", "commit", "-m", "chore: seed template"], envNoKey);
      await runGit(templateStage, ["-c", "core.autocrlf=false", "push", bareTemplateRepo, "main"], envNoKey);
      const bareTemplateUrl = pathToFileURL(bareTemplateRepo).href;

      const templateBundleBytes = await readFile(BUNDLE_PATH);
      const templateVersionText = await readFile(
        path.join(templateDir, ".perry", "version.json"),
        "utf8"
      );
      const templateVersion = JSON.parse(templateVersionText) as { version: string };
      const templateAgentsText = await readFile(path.join(templateDir, "AGENTS.md"), "utf8");
      const templateClaudeText = await readFile(path.join(templateDir, "CLAUDE.md"), "utf8");
      const templateAutomergeText = await readFile(
        path.join(templateDir, ".github", "workflows", "perry-automerge.yml"),
        "utf8"
      );
      const templateUpdateWfText = await readFile(
        path.join(templateDir, ".github", "workflows", "perry-update.yml"),
        "utf8"
      );
      const templateWatchersSkillText = await readFile(
        path.join(templateDir, ".agents", "skills", "perry-watchers", "SKILL.md"),
        "utf8"
      );

      // Simulate an older my-perry workspace with zero node_modules.
      const isolatedBundle = path.join(myPerry, ".perry", "bin", "perry.mjs");
      await mkdir(path.dirname(isolatedBundle), { recursive: true });
      await writeFile(
        isolatedBundle,
        Buffer.concat([templateBundleBytes, Buffer.from("\n// old-perry-bundle-marker\n", "utf8")])
      );
      if (process.platform !== "win32") {
        await chmod(isolatedBundle, 0o644);
      }
      await writeFile(
        path.join(myPerry, ".perry", "version.json"),
        JSON.stringify({ name: "perry-agent", version: "0.0.9", schema_ver: 1 }, null, 2) + "\n",
        "utf8"
      );

      // Seed opaque encrypted vault files that self-update must never touch.
      const vaultManifestPath = path.join(myPerry, "vault", "manifest.json");
      const vaultKeycheckPath = path.join(myPerry, "vault", "keycheck.enc");
      const vaultEventPath = path.join(
        myPerry,
        "vault",
        "events",
        "memory",
        "12345678-1234-4123-8123-1234567890ab",
        "1734825600000-0a1b2c3d.enc"
      );
      const vaultManifestBytes = Buffer.from('{"version":1,"opaque":"seed"}\n', "utf8");
      const vaultKeycheckBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x11, 0x22, 0x33]);
      const vaultEventBytes = Buffer.from([0x99, 0x01, 0x7f, 0xfe, 0x42, 0xaa, 0xbb, 0xcc]);
      await mkdir(path.dirname(vaultEventPath), { recursive: true });
      await writeFile(vaultManifestPath, vaultManifestBytes);
      await writeFile(vaultKeycheckPath, vaultKeycheckBytes);
      await writeFile(vaultEventPath, vaultEventBytes);

      // Seed AGENTS.md and CLAUDE.md with custom notes above & below fenced markers.
      const agentsTopNote = "# Personal Workspace Notes (Top)\nKeep dentist reminder on Fridays.\n\n";
      const agentsBottomNote = "\n\n## Personal Workspace Notes (Bottom)\nCustom footer stays intact.\n";
      const claudeTopNote = "# Claude Personal Preamble\nPrefer crisp summaries.\n\n";
      const claudeBottomNote = "\n\n## Claude Personal Postscript\nDo not erase this section.\n";
      const oldFencedBlock =
        "<!-- PERRY-AGENT:START -->\n# Legacy Perry Rules\nOLD_RULE_MARKER_TO_REPLACE\n<!-- PERRY-AGENT:END -->";
      await writeFile(
        path.join(myPerry, "AGENTS.md"),
        `${agentsTopNote}${oldFencedBlock}${agentsBottomNote}`,
        "utf8"
      );
      await writeFile(
        path.join(myPerry, "CLAUDE.md"),
        `${claudeTopNote}${oldFencedBlock}${claudeBottomNote}`,
        "utf8"
      );

      // Seed a custom non-perry skill plus a stale removed perry-obsolete skill across all 3 roots.
      const customSkillPath = path.join(myPerry, ".agents", "skills", "my-custom-skill", "SKILL.md");
      const customSkillBytes = Buffer.from("# My Custom Skill\nUser-authored content.\n", "utf8");
      await mkdir(path.dirname(customSkillPath), { recursive: true });
      await writeFile(customSkillPath, customSkillBytes);

      for (const rootRel of [".agents/skills", ".claude/skills", ".codex/skills"]) {
        const obsoleteFile = path.join(myPerry, rootRel, "perry-obsolete", "SKILL.md");
        await mkdir(path.dirname(obsoleteFile), { recursive: true });
        await writeFile(obsoleteFile, "# Obsolete Skill\nShould be removed.\n", "utf8");
      }

      // Seed preserved workspace root files.
      const mcpJsonPath = path.join(myPerry, ".mcp.json");
      const gitignorePath = path.join(myPerry, ".gitignore");
      const readmePath = path.join(myPerry, "README.md");
      const mcpJsonBytes = Buffer.from('{"mcpServers":{"custom":{"command":"echo"}}}\n', "utf8");
      const gitignoreBytes = Buffer.from(".env\nnode_modules/\n", "utf8");
      const readmeBytes = Buffer.from("# My Private Perry Workspace\nCustom README.\n", "utf8");
      await writeFile(mcpJsonPath, mcpJsonBytes);
      await writeFile(gitignorePath, gitignoreBytes);
      await writeFile(readmePath, readmeBytes);

      // Seed an older perry-automerge.yml missing watcher|watcher_state, no perry-update.yml, plus custom-ci.yml.
      const automergePath = path.join(myPerry, ".github", "workflows", "perry-automerge.yml");
      const updateWfPath = path.join(myPerry, ".github", "workflows", "perry-update.yml");
      const customCiPath = path.join(myPerry, ".github", "workflows", "custom-ci.yml");
      const oldAutomergeText = templateAutomergeText.replace("|watcher|watcher_state", "");
      assert.notEqual(oldAutomergeText, templateAutomergeText);
      assert.equal(oldAutomergeText.includes("watcher|watcher_state"), false);
      const customCiBytes = Buffer.from("name: Custom CI\non: [push]\njobs: {}\n", "utf8");
      await mkdir(path.dirname(automergePath), { recursive: true });
      await writeFile(automergePath, oldAutomergeText, "utf8");
      await writeFile(customCiPath, customCiBytes);

      const assertUserFilesUnchanged = async (): Promise<void> => {
        assert.equal((await readFile(customCiPath)).equals(customCiBytes), true);
        assert.equal((await readFile(vaultManifestPath)).equals(vaultManifestBytes), true);
        assert.equal((await readFile(vaultKeycheckPath)).equals(vaultKeycheckBytes), true);
        assert.equal((await readFile(vaultEventPath)).equals(vaultEventBytes), true);
        assert.equal((await readFile(customSkillPath)).equals(customSkillBytes), true);
        assert.equal((await readFile(mcpJsonPath)).equals(mcpJsonBytes), true);
        assert.equal((await readFile(gitignorePath)).equals(gitignoreBytes), true);
        assert.equal((await readFile(readmePath)).equals(readmeBytes), true);
      };

      assert.equal(await pathExists(path.join(myPerry, "node_modules")), false);
      assert.equal(await pathExists(updateWfPath), false);

      // 1. Run self-update with --skip-workflows and zero PERRY_VAULT_KEY.
      const run1Res = await runNodeCli(
        isolatedBundle,
        ["self-update", "--source", bareTemplateUrl, "--skip-workflows", "--json"],
        { cwd: myPerry, env: envNoKey }
      );
      const run1 = JSON.parse(run1Res.stdout) as {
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
      };
      assert.equal(run1.source, bareTemplateUrl);
      assert.equal(run1.ref, "main");
      assert.equal(run1.dryRun, false);
      assert.equal(run1.skipWorkflows, true);
      assert.equal(run1.fromVersion, "0.0.9");
      assert.equal(run1.toVersion, templateVersion.version);
      assert.equal(run1.changed, true);
      assert.deepEqual(run1.skippedWorkflows, ["perry-automerge.yml", "perry-update.yml"]);
      assert.deepEqual(run1.removed, [
        ".agents/skills/perry-obsolete",
        ".claude/skills/perry-obsolete",
        ".codex/skills/perry-obsolete",
      ]);
      for (const expectedPath of [
        ".perry/bin/perry.mjs",
        ".perry/version.json",
        "AGENTS.md",
        "CLAUDE.md",
        ".agents/skills/perry-watchers/SKILL.md",
        ".claude/skills/perry-watchers/SKILL.md",
        ".codex/skills/perry-watchers/SKILL.md",
      ]) {
        assert.ok(run1.updated.includes(expectedPath), `Expected updated to include ${expectedPath}`);
      }

      // Workflows left untouched on --skip-workflows.
      assert.equal(await readFile(automergePath, "utf8"), oldAutomergeText);
      assert.equal(await pathExists(updateWfPath), false);

      // Bundle updated byte-for-byte with 0o755 on POSIX.
      assert.equal((await readFile(isolatedBundle)).equals(templateBundleBytes), true);
      if (process.platform !== "win32") {
        assert.equal((await stat(isolatedBundle)).mode & 0o777, 0o755);
      }

      // Fenced rule files updated while preserving custom notes byte-identical.
      const expectedMergedAgents = `${agentsTopNote}${templateAgentsText.trim()}${agentsBottomNote}`;
      const expectedMergedClaude = `${claudeTopNote}${templateClaudeText.trim()}${claudeBottomNote}`;
      const actualAgents = await readFile(path.join(myPerry, "AGENTS.md"), "utf8");
      const actualClaude = await readFile(path.join(myPerry, "CLAUDE.md"), "utf8");
      assert.equal(actualAgents, expectedMergedAgents);
      assert.equal(actualClaude, expectedMergedClaude);
      assert.equal(actualAgents.includes("OLD_RULE_MARKER_TO_REPLACE"), false);
      assert.equal(actualClaude.includes("OLD_RULE_MARKER_TO_REPLACE"), false);

      // perry-watchers installed and perry-obsolete removed across all 3 skill roots.
      for (const rootRel of [".agents/skills", ".claude/skills", ".codex/skills"]) {
        assert.equal(
          await pathExists(path.join(myPerry, rootRel, "perry-obsolete")),
          false
        );
        assert.equal(
          await readFile(path.join(myPerry, rootRel, "perry-watchers", "SKILL.md"), "utf8"),
          templateWatchersSkillText
        );
      }

      // Preserved files remain byte-identical after run1.
      await assertUserFilesUnchanged();

      // 2. Run self-update without --skip-workflows: updates workflows, preserves everything else.
      const run2Res = await runNodeCli(
        isolatedBundle,
        ["self-update", "--source", bareTemplateUrl, "--json"],
        { cwd: myPerry, env: envNoKey }
      );
      const run2 = JSON.parse(run2Res.stdout) as {
        skipWorkflows: boolean;
        changed: boolean;
        updated: string[];
        removed: string[];
        skippedWorkflows: string[];
      };
      assert.equal(run2.skipWorkflows, false);
      assert.equal(run2.changed, true);
      assert.deepEqual(run2.updated, [
        ".github/workflows/perry-automerge.yml",
        ".github/workflows/perry-update.yml",
      ]);
      assert.deepEqual(run2.removed, []);
      assert.deepEqual(run2.skippedWorkflows, []);

      const updatedAutomerge = await readFile(automergePath, "utf8");
      assert.equal(updatedAutomerge, templateAutomergeText);
      assert.ok(updatedAutomerge.includes("watcher|watcher_state"));
      assert.equal(await readFile(updateWfPath, "utf8"), templateUpdateWfText);

      // Preserved files remain byte-identical after run2.
      await assertUserFilesUnchanged();
      assert.equal(await readFile(path.join(myPerry, "AGENTS.md"), "utf8"), expectedMergedAgents);
      assert.equal(await readFile(path.join(myPerry, "CLAUDE.md"), "utf8"), expectedMergedClaude);
      assert.equal(await pathExists(path.join(myPerry, "node_modules")), false);

      // 3. Third run is a clean idempotent no-op.
      const run3Res = await runNodeCli(
        isolatedBundle,
        ["self-update", "--source", bareTemplateUrl, "--json"],
        { cwd: myPerry, env: envNoKey }
      );
      const run3 = JSON.parse(run3Res.stdout) as {
        fromVersion: string | null;
        toVersion: string;
        changed: boolean;
        updated: string[];
        removed: string[];
        skippedWorkflows: string[];
      };
      assert.equal(run3.fromVersion, templateVersion.version);
      assert.equal(run3.toVersion, templateVersion.version);
      assert.equal(run3.changed, false);
      assert.deepEqual(run3.updated, []);
      assert.deepEqual(run3.removed, []);
      assert.deepEqual(run3.skippedWorkflows, []);
      assert.equal("PERRY_VAULT_KEY" in envNoKey, false);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it("v0.2.0 end-to-end: living briefing, zero-LLM watcher gate, Antigravity toolCall hook, and opaque autoCommit", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "perry-v02-e2e-"));
    try {
      const fakeHome = path.join(tmpRoot, "home");
      const myPerry = path.join(tmpRoot, "my-perry");
      const key = generateMasterKey();
      const env = makeIsolatedEnv(fakeHome, key);
      // Verify default-on production autoCommit (no explicit PERRY_AUTO_COMMIT=1).
      delete env.PERRY_AUTO_COMMIT;

      await mkdir(fakeHome, { recursive: true, mode: 0o700 });
      await mkdir(path.join(fakeHome, ".runtime"), { recursive: true, mode: 0o700 });
      await mkdir(path.join(fakeHome, ".localappdata"), { recursive: true, mode: 0o700 });
      await mkdir(myPerry, { recursive: true });

      await runGit(myPerry, ["init", "--initial-branch=main"], env);
      await configureGitIdentity(myPerry, env);

      const vendoredBundle = path.join(myPerry, ".perry", "bin", "perry.mjs");
      await mkdir(path.dirname(vendoredBundle), { recursive: true });
      await copyFile(BUNDLE_PATH, vendoredBundle);
      await writeFile(
        path.join(myPerry, ".gitignore"),
        ".env\n.env.*\n*.key\nnode_modules/\n*.tmp.*\n",
        "utf8"
      );
      await runGit(myPerry, ["add", ".gitignore", ".perry"], env);
      await runGit(myPerry, ["commit", "-m", "chore: seed repo"], env);

      // Populate living context: profile, onboarding summary, memory, goal, habit, life_log, snoozed task.
      await runNodeCli(
        vendoredBundle,
        [
          "profile",
          "patch",
          "--workspace",
          myPerry,
          "--assistant-name",
          "Perry",
          "--user-name",
          "Alex",
          "--roles",
          "founder,engineer",
          "--daily-rhythm",
          "early bird",
          "--timezone",
          "UTC",
          "--notes",
          "Prefers concise briefs",
          "--json",
        ],
        { cwd: myPerry, env }
      );
      await runNodeCli(
        vendoredBundle,
        [
          "onboarding",
          "pause",
          "--workspace",
          myPerry,
          "--current-module",
          "goals_habits_health_finance",
          "--summary",
          "Paused halfway through onboarding",
          "--json",
        ],
        { cwd: myPerry, env }
      );
      await runNodeCli(
        vendoredBundle,
        [
          "memory",
          "upsert",
          "--workspace",
          myPerry,
          "--topic",
          "coffee",
          "--content",
          "Drinks pour-over before 10am",
          "--importance",
          "high",
          "--tags",
          "routine",
          "--json",
        ],
        { cwd: myPerry, env }
      );
      await runNodeCli(
        vendoredBundle,
        [
          "life-tracker",
          "upsert-goal",
          "--workspace",
          myPerry,
          "--title",
          "Ship Perry v0.2.0",
          "--area",
          "career",
          "--progress",
          "90",
          "--json",
        ],
        { cwd: myPerry, env }
      );

      const habitId = "habit-morning-walk";
      const keyBuf = parseMasterKey(key);
      try {
        const store = new VaultStore(path.join(myPerry, "vault"), keyBuf);
        await store.put("habit", habitId, {
          title: "Morning walk",
          cadence: "daily",
          target_per_period: 1,
          active: true,
        });
      } finally {
        keyBuf.fill(0);
      }

      const todayIso = new Date().toISOString().slice(0, 10);
      const twoDaysAgoIso = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
      const oneHourAgoIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();

      await runNodeCli(
        vendoredBundle,
        [
          "life-tracker",
          "log",
          "--workspace",
          myPerry,
          "--area",
          "habit",
          "--date",
          todayIso,
          "--summary",
          "Walked 30 minutes",
          "--value",
          "30",
          "--unit",
          "min",
          "--habit-id",
          habitId,
          "--json",
        ],
        { cwd: myPerry, env }
      );

      const taskId = "22222222-3333-4444-8555-666666666666";
      await runNodeCli(
        vendoredBundle,
        [
          "tasks",
          "upsert",
          "--workspace",
          myPerry,
          "--id",
          taskId,
          "--title",
          "Send quarterly invoice",
          "--priority",
          "high",
          "--due-at",
          twoDaysAgoIso,
          "--json",
        ],
        { cwd: myPerry, env }
      );
      await runNodeCli(
        vendoredBundle,
        [
          "tasks",
          "snooze",
          "--workspace",
          myPerry,
          "--id",
          taskId,
          "--until",
          oneHourAgoIso,
          "--json",
        ],
        { cwd: myPerry, env }
      );

      // Verify enriched single-call briefing and opaque autoCommit in git log.
      const briefRes = await runNodeCli(
        vendoredBundle,
        ["briefing", "--workspace", myPerry, "--json"],
        { cwd: myPerry, env }
      );
      const brief = JSON.parse(briefRes.stdout) as {
        assistant_name: string;
        user_profile?: { user_name?: string; roles?: string[]; daily_rhythm?: string; notes?: string };
        onboarding_state: string;
        onboarding_summary?: string;
        key_memories: Array<{ topic: string; content: string }>;
        active_goals: Array<{ title: string }>;
        active_habits: Array<{ title: string }>;
        recent_life_logs: Array<{ summary: string; value?: number }>;
        urgent_tasks: Array<{ id: string; title: string; snooze_count?: number; overdue_days?: number }>;
        missed_rituals: string[];
      };
      assert.equal(brief.assistant_name, "Perry");
      assert.equal(brief.user_profile?.user_name, "Alex");
      assert.deepEqual(brief.user_profile?.roles, ["founder", "engineer"]);
      assert.equal(brief.user_profile?.daily_rhythm, "early bird");
      assert.equal(brief.onboarding_state, "paused");
      assert.equal(brief.onboarding_summary, "Paused halfway through onboarding");
      assert.ok(brief.key_memories.some((m) => m.topic === "coffee"));
      assert.ok(brief.active_goals.some((g) => g.title === "Ship Perry v0.2.0"));
      assert.ok(brief.active_habits.some((h) => h.title === "Morning walk"));
      assert.ok(brief.recent_life_logs.some((l) => l.summary === "Walked 30 minutes"));
      const snoozed = brief.urgent_tasks.find((t) => t.id === taskId);
      assert.ok(snoozed, "Expected resurfaced snoozed task in urgent_tasks");
      assert.equal(snoozed?.snooze_count, 1);
      assert.ok((snoozed?.overdue_days ?? 0) >= 1);
      assert.ok(Array.isArray(brief.missed_rituals));

      const gitSubjects = (await runGit(myPerry, ["log", "--format=%s"], env))
        .split(/\r?\n/)
        .filter(Boolean);
      const syncCommits = gitSubjects.filter((s) => COMMIT_MSG_RE.test(s));
      assert.ok(
        syncCommits.length >= 1,
        `Expected opaque perry: sync autoCommit(s) in git log, got: ${gitSubjects.join(" | ")}`
      );
      for (const secretText of ["Alex", "pour-over", "Ship Perry", "Morning walk", "quarterly invoice"]) {
        assert.equal(
          gitSubjects.join("\n").includes(secretText),
          false,
          `Opaque git commit subject leaked plaintext: ${secretText}`
        );
      }

      // Zero-LLM watcher gate: open when watcher is due, closed after ok_silent local check-clock cache.
      const watcherId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
      await runNodeCli(
        vendoredBundle,
        [
          "watchers",
          "upsert",
          "--workspace",
          myPerry,
          "--data",
          JSON.stringify({
            id: watcherId,
            title: "Inbox VIP watcher",
            source_kind: "email",
            condition: "New urgent email",
            interval_minutes: 30,
          }),
          "--json",
        ],
        { cwd: myPerry, env }
      );

      const gateOpen = JSON.parse(
        (
          await runNodeCli(
            vendoredBundle,
            ["watchers", "gate", "--workspace", myPerry, "--json"],
            { cwd: myPerry, env }
          )
        ).stdout
      ) as { should_wake: boolean; due_ids: string[]; deferred_count: number; prompt?: string };
      assert.equal(gateOpen.should_wake, true);
      assert.deepEqual(gateOpen.due_ids, [watcherId]);
      assert.equal(gateOpen.deferred_count, 0);
      assert.match(gateOpen.prompt ?? "", /ok_silent/);

      await runNodeCli(
        vendoredBundle,
        [
          "watchers",
          "record-check",
          "--workspace",
          myPerry,
          "--data",
          JSON.stringify({ id: watcherId, status: "ok_silent" }),
          "--json",
        ],
        { cwd: myPerry, env }
      );

      const gateClosed = JSON.parse(
        (
          await runNodeCli(
            vendoredBundle,
            ["watchers", "gate", "--workspace", myPerry, "--json"],
            { cwd: myPerry, env }
          )
        ).stdout
      ) as { should_wake: boolean; due_ids: string[]; deferred_count: number };
      assert.deepEqual(gateClosed, {
        should_wake: false,
        due_ids: [],
        deferred_count: 0,
      });

      // Antigravity toolCall envelope: PreToolUse allow/ask and strictly {} PostToolUse stdout.
      const preAllow = await runNodeCliWithStdin(
        vendoredBundle,
        ["hook", "pre-tool-use", "--platform", "antigravity", "--workspace", myPerry],
        JSON.stringify({
          platform: "antigravity",
          toolCall: {
            id: "call-1",
            name: "mcp_perry-agent_perry_memory",
            args: { action: "search", query: "coffee" },
          },
        }),
        { cwd: myPerry, env }
      );
      assert.equal(preAllow.code, 0, `PreToolUse allow failed: ${preAllow.stderr}`);
      assert.equal(
        (JSON.parse(preAllow.stdout) as { decision: string }).decision,
        "allow"
      );

      const preAsk = await runNodeCliWithStdin(
        vendoredBundle,
        ["hook", "pre-tool-use", "--platform", "antigravity", "--workspace", myPerry],
        JSON.stringify({
          platform: "antigravity",
          toolCall: {
            id: "call-2",
            name: "send_email",
            args: { to: "client@example.com", subject: "Hello" },
          },
        }),
        { cwd: myPerry, env }
      );
      assert.equal(preAsk.code, 0, `PreToolUse ask failed: ${preAsk.stderr}`);
      assert.equal(
        (JSON.parse(preAsk.stdout) as { decision: string }).decision,
        "ask"
      );

      const postRes = await runNodeCliWithStdin(
        vendoredBundle,
        ["hook", "post-tool-use", "--platform", "antigravity", "--workspace", myPerry],
        JSON.stringify({
          platform: "antigravity",
          toolCall: {
            id: "call-2",
            name: "send_email",
            args: { to: "client@example.com" },
          },
        }),
        { cwd: myPerry, env }
      );
      assert.equal(postRes.code, 0, `PostToolUse failed: ${postRes.stderr}`);
      assert.equal(postRes.stdout, "{}\n");
    } finally {
      await rm(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it("ships complete bilingual EN/RU docs with valid cross-links and relative links", async () => {
    for (const rel of DOC_FILES) {
      const fullPath = path.join(REPO_ROOT, rel);
      const info = await stat(fullPath);
      assert.ok(info.isFile() && info.size > 0, `Missing or empty doc: ${rel}`);
    }

    const crossLinkPairs: Array<[string, string, string, string]> = [
      ["README.md", "README.ru.md", "README.ru.md", "README.md"],
      ["docs/MODELS.md", "ru/MODELS.md", "docs/ru/MODELS.md", "../MODELS.md"],
      ["docs/CONNECTORS.md", "ru/CONNECTORS.md", "docs/ru/CONNECTORS.md", "../CONNECTORS.md"],
      ["docs/PRIVACY.md", "ru/PRIVACY.md", "docs/ru/PRIVACY.md", "../PRIVACY.md"],
    ];

    for (const [enFile, enToRu, ruFile, ruToEn] of crossLinkPairs) {
      const enText = await readFile(path.join(REPO_ROOT, enFile), "utf8");
      const ruText = await readFile(path.join(REPO_ROOT, ruFile), "utf8");
      assert.ok(
        extractRelativeMarkdownLinks(enText).some((l) => l.split("#")[0] === enToRu),
        `${enFile} must link to ${enToRu}`
      );
      assert.ok(
        extractRelativeMarkdownLinks(ruText).some((l) => l.split("#")[0] === ruToEn),
        `${ruFile} must link to ${ruToEn}`
      );
    }

    // Verify every relative Markdown link resolves to an existing file on disk.
    for (const rel of MARKDOWN_DOCS) {
      const absDoc = path.join(REPO_ROOT, rel);
      const content = await readFile(absDoc, "utf8");
      const links = extractRelativeMarkdownLinks(content);
      for (const rawLink of links) {
        const cleanTarget = rawLink.split("#")[0];
        if (!cleanTarget) continue;
        const resolved = path.resolve(path.dirname(absDoc), cleanTarget);
        assert.equal(
          await pathExists(resolved),
          true,
          `Broken link in ${rel}: "${rawLink}" -> ${resolved}`
        );
      }
    }

    // Key content guarantees for release docs.
    const readmeEn = await readFile(path.join(REPO_ROOT, "README.md"), "utf8");
    const readmeRu = await readFile(path.join(REPO_ROOT, "README.ru.md"), "utf8");
    for (const text of [readmeEn, readmeRu]) {
      for (const token of [
        "perry-agent-workspace-template",
        "PERRY_VAULT_KEY",
        "npx perry-agent init",
        "brew install perry-agent",
        "CODEOWNERS",
        "perry-automerge.yml",
        "perry-update.yml",
        "perry self-update",
        "perry upgrade",
        "perry uninstall",
        "perry sync",
        "perry schedule apply",
      ]) {
        assert.ok(text.includes(token), `README missing required token: ${token}`);
      }
    }

    for (const modelDoc of ["docs/MODELS.md", "docs/ru/MODELS.md"]) {
      const text = await readFile(path.join(REPO_ROOT, modelDoc), "utf8");
      for (const model of [
        "Gemini 4 Neon",
        "Orchestrator (Neon)",
        "Gemini 4 Hydrogen",
        "Gemini Helium",
        "Claude Opus 5.6",
        "Claude Sonnet 5.6",
        "Claude Haiku 5.5",
        "GPT-6.3 Astra",
        "GPT-6.2 Sol",
        "GPT-6 Luna",
        "GPT-6.1 Terra",
      ]) {
        assert.ok(text.includes(model), `${modelDoc} missing model: ${model}`);
      }
    }

    for (const privacyDoc of ["docs/PRIVACY.md", "docs/ru/PRIVACY.md"]) {
      const text = await readFile(path.join(REPO_ROOT, privacyDoc), "utf8");
      for (const token of [
        "AES-256-GCM",
        "scrypt",
        "131072",
        "perry_v1_",
        "PERRY1",
        "perry transcripts archive --purge-source",
        "CODEOWNERS",
        "perry-automerge.yml",
      ]) {
        assert.ok(text.includes(token), `${privacyDoc} missing required token: ${token}`);
      }
    }

    const licenseText = await readFile(path.join(REPO_ROOT, "LICENSE"), "utf8");
    assert.ok(licenseText.includes("MIT License"));
    assert.ok(licenseText.includes("2026 perry-agent contributors"));
  });
});
