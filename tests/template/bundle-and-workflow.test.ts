import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { RECORD_KINDS, type TranscriptPlatform } from "../../src/types.js";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const TEMPLATE_DIR = path.join(REPO_ROOT, "template");
const BUNDLE_PATH = path.join(TEMPLATE_DIR, ".perry", "bin", "perry.mjs");
const WORKFLOW_PATH = path.join(
  TEMPLATE_DIR,
  ".github",
  "workflows",
  "perry-automerge.yml"
);
const UPDATE_WORKFLOW_PATH = path.join(
  TEMPLATE_DIR,
  ".github",
  "workflows",
  "perry-update.yml"
);
const CORE_RULE_PATH = path.join(REPO_ROOT, "assets", "rules", "PERRY_CORE.md");
const SKILLS_SRC_DIR = path.join(REPO_ROOT, "assets", "skills");

const FENCE_START = "<!-- PERRY-AGENT:START -->";
const FENCE_END = "<!-- PERRY-AGENT:END -->";
const EXPECTED_SKILLS = [
  "perry-briefing",
  "perry-comms-calendar",
  "perry-files-docs",
  "perry-life-goals",
  "perry-migrate",
  "perry-onboarding",
  "perry-research-web",
  "perry-tasks-followups",
  "perry-watchers",
] as const;
const TRANSCRIPT_PLATFORMS: readonly TranscriptPlatform[] = [
  "antigravity",
  "claude",
  "codex",
];

function extractWorkflowValidator(yaml: string): (input: {
  files: Array<{
    filename: string;
    status: string;
    previous_filename?: string;
  }>;
  baseExistingFiles?: string[] | Set<string>;
  changedFilesCount?: number;
  headTreeEntries?: Array<{
    path: string;
    type: string;
    mode: string;
  }>;
  headTreeTruncated?: boolean;
}) => { ok: boolean; reason?: string } {
  const match = yaml.match(
    /\/\/ PERRY-AUTOMERGE-VALIDATOR:START\r?\n([\s\S]*?)\r?\n[ \t]*\/\/ PERRY-AUTOMERGE-VALIDATOR:END/
  );
  assert.ok(
    match,
    "perry-automerge.yml must contain PERRY-AUTOMERGE-VALIDATOR:START/END markers"
  );
  const lines = match[1].split(/\r?\n/);
  const minIndent = lines
    .filter((line) => line.trim().length > 0)
    .reduce((min, line) => {
      const leading = line.match(/^[ \t]*/)?.[0].length ?? 0;
      return Math.min(min, leading);
    }, Number.POSITIVE_INFINITY);
  const source = lines
    .map((line) => line.slice(Number.isFinite(minIndent) ? minIndent : 0))
    .join("\n");

  const context = vm.createContext({ Set, Map, Number, RegExp, Array, String });
  const script = new vm.Script(
    `${source}\nvalidateVaultOnlyPullRequest;`,
    { filename: "perry-automerge-validator.js" }
  );
  const fn = script.runInContext(context);
  assert.equal(
    typeof fn,
    "function",
    "Extracted validator must evaluate to validateVaultOnlyPullRequest function"
  );
  return (input) => {
    const res = fn(input);
    return res.reason === undefined
      ? { ok: Boolean(res.ok) }
      : { ok: Boolean(res.ok), reason: String(res.reason) };
  };
}

function extractUpdateWorkflowHelpers(yaml: string): {
  validateUpdateRef: (ref: unknown) => {
    ok: boolean;
    ref?: string;
    reason?: string;
  };
  sanitizeVersion: (version: unknown) => string;
  filterManagedWorkflows: (workflows: unknown) => string[];
  redactErrorText: (text: unknown) => string;
  isAllowedManagedPath: (relPath: unknown, allowWorkflows: boolean) => boolean;
  encodePathSegments: (value: string) => string;
  buildCompareUrl: (input: {
    serverUrl: string;
    repoFullName: string;
    baseBranch: string;
    headBranch: string;
  }) => string;
  formatUpdateSummary: (input: {
    result: {
      fromVersion: string | null;
      toVersion: string;
      changed: boolean;
      updated: string[];
      removed: string[];
      skippedWorkflows: string[];
      ref?: string;
    };
    ref?: string;
    baseBranch: string;
    headBranch: string;
    prUrl?: string;
    prAction?: string;
    compareUrl?: string;
    permissionDenied?: boolean;
    hasUpdateToken?: boolean;
  }) => string;
} {
  const match = yaml.match(
    /\/\/ PERRY-UPDATE-HELPER:START\r?\n([\s\S]*?)\r?\n[ \t]*\/\/ PERRY-UPDATE-HELPER:END/
  );
  assert.ok(
    match,
    "perry-update.yml must contain PERRY-UPDATE-HELPER:START/END markers"
  );
  const lines = match[1].split(/\r?\n/);
  const minIndent = lines
    .filter((line) => line.trim().length > 0)
    .reduce((min, line) => {
      const leading = line.match(/^[ \t]*/)?.[0].length ?? 0;
      return Math.min(min, leading);
    }, Number.POSITIVE_INFINITY);
  const source = lines
    .map((line) => line.slice(Number.isFinite(minIndent) ? minIndent : 0))
    .join("\n");

  const context = vm.createContext({
    Array,
    Boolean,
    Number,
    Object,
    RegExp,
    Set,
    String,
    Error,
    encodeURIComponent,
  });
  const script = new vm.Script(
    `${source}\n({ validateUpdateRef, sanitizeVersion, filterManagedWorkflows, redactErrorText, isAllowedManagedPath, encodePathSegments, buildCompareUrl, formatUpdateSummary });`,
    { filename: "perry-update-helper.js" }
  );
  const helpers = script.runInContext(context) as ReturnType<
    typeof extractUpdateWorkflowHelpers
  >;
  assert.equal(typeof helpers.validateUpdateRef, "function");
  assert.equal(typeof helpers.sanitizeVersion, "function");
  assert.equal(typeof helpers.filterManagedWorkflows, "function");
  assert.equal(typeof helpers.redactErrorText, "function");
  assert.equal(typeof helpers.isAllowedManagedPath, "function");
  assert.equal(typeof helpers.encodePathSegments, "function");
  assert.equal(typeof helpers.buildCompareUrl, "function");
  assert.equal(typeof helpers.formatUpdateSummary, "function");
  return {
    validateUpdateRef: (ref) => {
      const res = helpers.validateUpdateRef(ref);
      return res.ok
        ? { ok: true, ref: String(res.ref) }
        : { ok: false, reason: String(res.reason) };
    },
    sanitizeVersion: (version) => String(helpers.sanitizeVersion(version)),
    filterManagedWorkflows: (workflows) =>
      Array.from(helpers.filterManagedWorkflows(workflows), String),
    redactErrorText: (text) => String(helpers.redactErrorText(text)),
    isAllowedManagedPath: (relPath, allowWorkflows) =>
      Boolean(helpers.isAllowedManagedPath(relPath, allowWorkflows)),
    encodePathSegments: (value) => String(helpers.encodePathSegments(value)),
    buildCompareUrl: (input) => String(helpers.buildCompareUrl(input)),
    formatUpdateSummary: (input) => String(helpers.formatUpdateSummary(input)),
  };
}

function assertNoExpressionInKeyBlocks(
  yaml: string,
  key: "run" | "script"
): void {
  const lines = yaml.split(/\r?\n/);
  const keyRe = new RegExp(`^([ \\t]*)(?:-\\s+)?${key}:\\s*(.*)$`);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = line.match(keyRe);
    if (!match) continue;
    const baseIndent = match[1].length + (line.trimStart().startsWith("-") ? 2 : 0);
    const inlineValue = match[2];
    assert.ok(
      !inlineValue.includes("${{"),
      `Found \${{ ... }} interpolation in ${key}: at line ${i + 1}: ${line}`
    );
    if (/^[|>][+-]?\d*\s*$/.test(inlineValue.trim())) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j];
        if (next.trim().length === 0) continue;
        const nextIndent = next.match(/^[ \t]*/)?.[0].length ?? 0;
        if (nextIndent <= baseIndent) break;
        assert.ok(
          !next.includes("${{"),
          `Found \${{ ... }} interpolation in ${key}: block at line ${j + 1}: ${next}`
        );
      }
    }
  }
}

describe("template/.perry/bin/perry.mjs bundle", () => {
  it("runs briefing --json in an isolated dir with zero node_modules in < 500ms", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "perry-bundle-test-"));
    try {
      const isolatedBundle = path.join(tempDir, "perry.mjs");
      await copyFile(BUNDLE_PATH, isolatedBundle);

      const key = `perry_v1_${randomBytes(32).toString("base64url")}`;
      const cleanEnv: NodeJS.ProcessEnv = { ...process.env, PERRY_VAULT_KEY: key };
      delete cleanEnv.PERRY_AGENT_HOME;
      delete cleanEnv.PERRY_AGENT_KEY_CMD;

      const start = performance.now();
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [isolatedBundle, "briefing", "--json"],
        { cwd: tempDir, env: cleanEnv, timeout: 5000 }
      );
      const elapsedMs = performance.now() - start;

      assert.equal(stderr.trim(), "", `Unexpected stderr: ${stderr}`);
      assert.ok(
        elapsedMs < 500,
        `Cold spawn took ${elapsedMs.toFixed(1)}ms (expected < 500ms)`
      );

      const briefing = JSON.parse(stdout) as Record<string, unknown>;
      assert.equal(typeof briefing.assistant_name, "string");
      assert.equal(briefing.onboarding_state, "not_started");
      assert.ok(Array.isArray(briefing.urgent_tasks));
      assert.ok(Array.isArray(briefing.pending_approvals));
      assert.ok(Array.isArray(briefing.missed_rituals));
      assert.ok(Array.isArray(briefing.bullets));
      assert.equal(typeof briefing.generated_at, "string");

      const manifestRaw = await readFile(
        path.join(tempDir, "vault", "manifest.json"),
        "utf8"
      );
      const manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
      assert.equal(manifest.schema_ver, 1);
      assert.equal(manifest.cipher, "aes-256-gcm");

      const keycheckStat = await stat(
        path.join(tempDir, "vault", "keycheck.enc")
      );
      assert.ok(keycheckStat.size > 0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("is executable, has a single shebang, and zero non-node:* imports", async () => {
    const bundleStat = await stat(BUNDLE_PATH);
    assert.notEqual(
      bundleStat.mode & 0o111,
      0,
      "template/.perry/bin/perry.mjs must be executable"
    );

    const content = await readFile(BUNDLE_PATH, "utf8");
    const shebangLines = content
      .split(/\r?\n/)
      .slice(0, 5)
      .filter((line) => line.startsWith("#!"));
    assert.deepEqual(shebangLines, ["#!/usr/bin/env node"]);

    const importSpecifiers: string[] = [];
    const staticImportRe =
      /^[ \t]*(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/gm;
    const dynamicImportRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
    const requireRe = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;

    for (const re of [staticImportRe, dynamicImportRe, requireRe]) {
      for (const match of content.matchAll(re)) {
        importSpecifiers.push(match[1]);
      }
    }

    assert.ok(importSpecifiers.length > 0, "Expected node:* built-in imports");
    const nonNodeImports = importSpecifiers.filter(
      (spec) => !spec.startsWith("node:")
    );
    assert.deepEqual(
      nonNodeImports,
      [],
      `Found non-node:* imports in bundle: ${nonNodeImports.join(", ")}`
    );
  });

  it("runs self-update --help in an isolated dir without PERRY_VAULT_KEY", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "perry-bundle-help-"));
    try {
      const isolatedBundle = path.join(tempDir, "perry.mjs");
      await copyFile(BUNDLE_PATH, isolatedBundle);

      const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
      delete cleanEnv.PERRY_VAULT_KEY;
      delete cleanEnv.PERRY_AGENT_HOME;
      delete cleanEnv.PERRY_AGENT_KEY_CMD;

      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [isolatedBundle, "self-update", "--help"],
        { cwd: tempDir, env: cleanEnv, timeout: 5000 }
      );

      assert.equal(stderr.trim(), "", `Unexpected stderr: ${stderr}`);
      assert.match(stdout, /self-update/i);
      await assert.rejects(() => stat(path.join(tempDir, "vault")));
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("template/ rules, skills, and static files", () => {
  it("syncs PERRY_CORE.md identically into AGENTS.md and CLAUDE.md under 4000 bytes", async () => {
    const coreRule = (await readFile(CORE_RULE_PATH, "utf8"))
      .replace(/\r\n/g, "\n")
      .trimEnd();
    const expected = `${FENCE_START}\n${coreRule}\n${FENCE_END}\n`;

    for (const filename of ["AGENTS.md", "CLAUDE.md"]) {
      const fullPath = path.join(TEMPLATE_DIR, filename);
      const actual = await readFile(fullPath, "utf8");
      assert.ok(
        Buffer.byteLength(actual, "utf8") < 4000,
        `${filename} must stay < 4000 bytes`
      );
      assert.equal(actual, expected, `${filename} must match fenced PERRY_CORE.md`);
    }
  });

  it("syncs identical 9 SKILL.md directories to .agents, .claude, and .codex", async () => {
    const targetRoots = [
      path.join(TEMPLATE_DIR, ".agents", "skills"),
      path.join(TEMPLATE_DIR, ".claude", "skills"),
      path.join(TEMPLATE_DIR, ".codex", "skills"),
    ];

    for (const targetRoot of targetRoots) {
      const dirs = (await readdir(targetRoot)).sort();
      assert.deepEqual(
        dirs,
        [...EXPECTED_SKILLS].sort(),
        `${targetRoot} must contain exact 9 perry-* skill directories`
      );
      for (const skill of EXPECTED_SKILLS) {
        const srcSkill = await readFile(
          path.join(SKILLS_SRC_DIR, skill, "SKILL.md"),
          "utf8"
        );
        const destSkill = await readFile(
          path.join(targetRoot, skill, "SKILL.md"),
          "utf8"
        );
        assert.equal(
          destSkill,
          srcSkill,
          `${targetRoot}/${skill}/SKILL.md must match assets/skills/`
        );
      }
    }
  });

  it("ships safe static .gitignore, .mcp.json, .perry/version.json, and vault/.gitkeep", async () => {
    const gitignore = await readFile(
      path.join(TEMPLATE_DIR, ".gitignore"),
      "utf8"
    );
    const ignoreLines = gitignore
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    for (const required of [
      ".env",
      ".env.*",
      "*.key",
      ".DS_Store",
      "node_modules/",
      "*.tmp.*",
    ]) {
      assert.ok(
        ignoreLines.includes(required),
        `.gitignore must include "${required}"`
      );
    }
    assert.ok(
      !ignoreLines.some((line) => line === "vault/" || line === "vault" || line.includes(".perry")),
      ".gitignore must not ignore vault/ or .perry/bin/perry.mjs"
    );

    const mcpRaw = await readFile(path.join(TEMPLATE_DIR, ".mcp.json"), "utf8");
    assert.ok(
      !mcpRaw.includes("PERRY_VAULT_KEY") && !mcpRaw.includes("perry_v1_"),
      ".mcp.json must never embed PERRY_VAULT_KEY or secrets"
    );
    const mcp = JSON.parse(mcpRaw) as {
      mcpServers: Record<string, { command: string; args: string[]; env?: unknown }>;
    };
    assert.deepEqual(mcp.mcpServers["perry-agent"], {
      command: "node",
      args: [".perry/bin/perry.mjs", "mcp"],
    });

    const pkg = JSON.parse(
      await readFile(path.join(REPO_ROOT, "package.json"), "utf8")
    ) as { name: string; version: string };
    const versionMeta = JSON.parse(
      await readFile(path.join(TEMPLATE_DIR, ".perry", "version.json"), "utf8")
    ) as { name: string; version: string; schema_ver: number };
    assert.equal(versionMeta.version, "0.2.0");
    assert.deepEqual(versionMeta, {
      name: pkg.name,
      version: pkg.version,
      schema_ver: 1,
    });

    await stat(path.join(TEMPLATE_DIR, "vault", ".gitkeep"));
  });

  it("ships perry-workspace Antigravity plugin with zero secrets and working MCP launcher", async () => {
    const pluginDir = path.join(TEMPLATE_DIR, ".agents", "plugins", "perry-workspace");
    const pluginJsonPath = path.join(pluginDir, "plugin.json");
    const mcpConfigPath = path.join(pluginDir, "mcp_config.json");

    const pluginRaw = await readFile(pluginJsonPath, "utf8");
    const mcpRaw = await readFile(mcpConfigPath, "utf8");
    for (const [label, raw] of [
      ["plugin.json", pluginRaw],
      ["mcp_config.json", mcpRaw],
    ] as const) {
      assert.equal(raw.includes("PERRY_VAULT_KEY"), false, `${label} must not embed PERRY_VAULT_KEY`);
      assert.equal(raw.includes("perry_v1_"), false, `${label} must not embed master keys`);
      assert.equal(raw.includes("ghp_"), false, `${label} must not embed GitHub tokens`);
      assert.equal(raw.includes("github_pat_"), false, `${label} must not embed GitHub PATs`);
      assert.equal(/"env"\s*:/.test(raw), false, `${label} must not declare env blocks`);
    }

    const pluginJson = JSON.parse(pluginRaw) as { name: string; version: string };
    assert.equal(pluginJson.name, "perry-workspace");
    assert.equal(pluginJson.version, "0.2.0");

    const mcpConfig = JSON.parse(mcpRaw) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    const serverEntry = mcpConfig.mcpServers["perry-agent"];
    assert.ok(serverEntry, "mcp_config.json must define mcpServers.perry-agent");
    assert.equal(typeof serverEntry.command, "string");
    assert.ok(Array.isArray(serverEntry.args) && serverEntry.args.length > 0);
    assert.ok(
      Buffer.byteLength(serverEntry.args[1], "utf8") < 4096,
      `launcherCode must stay well under 4096 UTF-8 bytes, got ${Buffer.byteLength(serverEntry.args[1], "utf8")}`
    );

    const tempWs = await mkdtemp(path.join(os.tmpdir(), "perry-ws-plugin-test-"));
    try {
      const wsBundle = path.join(tempWs, ".perry", "bin", "perry.mjs");
      const wsPluginDir = path.join(tempWs, ".agents", "plugins", "perry-workspace");
      await mkdir(path.dirname(wsBundle), { recursive: true });
      await copyFile(BUNDLE_PATH, wsBundle);
      await cp(pluginDir, wsPluginDir, { recursive: true });

      const key = `perry_v1_${randomBytes(32).toString("base64url")}`;
      const cases = [
        { label: "ws root, PLUGIN_ROOT unset", cwd: tempWs, pluginRoot: undefined },
        { label: "ws root, PLUGIN_ROOT set", cwd: tempWs, pluginRoot: wsPluginDir },
        { label: "plugin subdir, PLUGIN_ROOT unset", cwd: wsPluginDir, pluginRoot: undefined },
        { label: "plugin subdir, PLUGIN_ROOT set", cwd: wsPluginDir, pluginRoot: wsPluginDir },
        { label: "nested subdir, PLUGIN_ROOT unset", cwd: path.join(wsPluginDir, "nested"), pluginRoot: undefined },
      ];
      await mkdir(path.join(wsPluginDir, "nested"), { recursive: true });

      for (const tc of cases) {
        const env: NodeJS.ProcessEnv = { ...process.env, PERRY_VAULT_KEY: key };
        delete env.PERRY_AGENT_HOME;
        delete env.PERRY_AGENT_KEY_CMD;
        if (tc.pluginRoot) {
          env.PLUGIN_ROOT = tc.pluginRoot;
        } else {
          delete env.PLUGIN_ROOT;
        }

        const result = await new Promise<{
          response: { result?: { serverInfo?: { name?: string; version?: string } }; error?: unknown };
          code: number | null;
          stderr: string;
        }>((resolve, reject) => {
          const child = spawn(serverEntry.command, serverEntry.args, {
            cwd: tc.cwd,
            env,
            stdio: ["pipe", "pipe", "pipe"],
          });
          let stderr = "";
          let responseLine = "";
          const timer = setTimeout(() => {
            child.kill();
            reject(new Error(`Plugin MCP launcher timed out (${tc.label}): ${stderr}`));
          }, 10_000);
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
          rl.on("line", (line) => {
            if (!responseLine && line.trim()) {
              responseLine = line.trim();
              child.stdin.end();
            }
          });
          child.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            try {
              resolve({
                response: JSON.parse(responseLine) as {
                  result?: { serverInfo?: { name?: string; version?: string } };
                  error?: unknown;
                },
                code,
                stderr,
              });
            } catch (err) {
              reject(
                new Error(
                  `Invalid MCP response (${tc.label}): "${responseLine}" stderr="${stderr}": ${String(err)}`
                )
              );
            }
          });
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2024-11-05",
                capabilities: {},
                clientInfo: { name: "bundle-test", version: "1.0.0" },
              },
            })}\n`
          );
        });

        assert.equal(result.code, 0, `${tc.label}: exit code should be 0 (stderr=${result.stderr})`);
        assert.equal(result.response.error, undefined, `${tc.label}: unexpected JSON-RPC error`);
        assert.equal(
          result.response.result?.serverInfo?.version,
          "0.2.0",
          `${tc.label}: expected serverInfo.version === "0.2.0"`
        );
      }

      // Symlinked .perry/bin/perry.mjs must be rejected both via PLUGIN_ROOT and walk-up
      const symlinkWs = await mkdtemp(path.join(os.tmpdir(), "perry-ws-symlink-test-"));
      try {
        const realBinDir = path.join(symlinkWs, ".perry", "bin");
        await mkdir(realBinDir, { recursive: true });
        await symlink(BUNDLE_PATH, path.join(realBinDir, "perry.mjs"));
        const symlinkPluginDir = path.join(symlinkWs, ".agents", "plugins", "perry-workspace");
        await mkdir(symlinkPluginDir, { recursive: true });

        for (const tc of [
          { label: "symlink walk-up", pluginRoot: undefined },
          { label: "symlink PLUGIN_ROOT", pluginRoot: symlinkPluginDir },
        ]) {
          const env: NodeJS.ProcessEnv = { ...process.env, PERRY_VAULT_KEY: key };
          if (tc.pluginRoot) {
            env.PLUGIN_ROOT = tc.pluginRoot;
          } else {
            delete env.PLUGIN_ROOT;
          }
          const exitCode = await new Promise<number | null>((resolve, reject) => {
            const child = spawn(serverEntry.command, serverEntry.args, {
              cwd: symlinkWs,
              env,
              stdio: ["ignore", "ignore", "pipe"],
            });
            child.on("error", reject);
            child.on("close", resolve);
          });
          assert.equal(exitCode, 1, `${tc.label}: symlinked perry.mjs must exit 1`);
        }
      } finally {
        await rm(symlinkWs, { recursive: true, force: true });
      }
    } finally {
      await rm(tempWs, { recursive: true, force: true });
    }
  });
});

describe("template/.github/workflows/perry-automerge.yml", () => {
  it("uses pull_request (not pull_request_target) with no shell interpolation", async () => {
    const yaml = await readFile(WORKFLOW_PATH, "utf8");
    assert.ok(
      !/^\s*pull_request_target\s*:/m.test(yaml),
      "Workflow must never use pull_request_target"
    );
    assert.match(yaml, /^\s*pull_request\s*:/m);
    assert.match(yaml, /^\s*contents:\s*write\s*$/m);
    assert.match(yaml, /^\s*pull-requests:\s*write\s*$/m);
    assert.match(yaml, /draft\s*==\s*false/);
    assert.match(yaml, /github\.rest\.repos\.compareCommitsWithBasehead/);
    assert.match(yaml, /\$\{pr\.base\.sha\}\.\.\.\$\{pr\.head\.sha\}/);
    assert.match(yaml, /per_page:\s*100/);
    assert.match(yaml, /files\.length\s*>=\s*300/);
    assert.match(yaml, /latestPr\.head\.sha\s*!==\s*pr\.head\.sha/);
    assert.match(yaml, /latestPr\.base\.sha\s*!==\s*pr\.base\.sha/);
    assert.match(
      yaml,
      /pr\.head\.repo\?\.full_name\s*!==\s*pr\.base\.repo\?\.full_name/
    );
    assert.match(yaml, /github\.rest\.git\.getCommit/);
    assert.match(yaml, /github\.rest\.git\.getTree/);
    assert.match(yaml, /recursive:\s*"1"/);
    assert.match(yaml, /headTreeTruncated:\s*headTree\.truncated/);
    assert.match(yaml, /headTreeTruncated\s*!==\s*false/);
    assert.match(yaml, /Branch Protection \/ Ruleset/);
    assert.match(yaml, /CODEOWNERS/);
    assert.ok(
      !/^\s*run:\s*.*github\.event\.pull_request\./m.test(yaml),
      "Workflow must not interpolate github.event.pull_request.* in run:"
    );
    assert.ok(
      !/^\s*run:\s*/m.test(yaml),
      "Workflow should run pure actions/github-script without shell run: steps"
    );
  });

  it("allows only added vault events, transcripts, and initial manifest/keycheck", async () => {
    const yaml = await readFile(WORKFLOW_PATH, "utf8");
    const validate = extractWorkflowValidator(yaml);

    const toBlobEntries = (files: Array<{ filename: string }>) =>
      files.map((file) => ({
        path: file.filename,
        type: "blob",
        mode: "100644",
      }));

    for (const kind of RECORD_KINDS) {
      const files = [
        {
          filename: `vault/events/${kind}/rec_01-ab/1734825600000-0a1b2c3d.enc`,
          status: "added",
        },
      ];
      assert.deepEqual(
        validate({
          files,
          baseExistingFiles: [],
          changedFilesCount: 1,
          headTreeEntries: toBlobEntries(files),
          headTreeTruncated: false,
        }),
        { ok: true },
        `Should allow added event kind: ${kind}`
      );
    }

    for (const platform of TRANSCRIPT_PLATFORMS) {
      const files = [
        {
          filename: `vault/transcripts/${platform}/session-123_abc/1734825600001-deadbeef.enc`,
          status: "added",
        },
      ];
      assert.deepEqual(
        validate({
          files,
          baseExistingFiles: [],
          changedFilesCount: 1,
          headTreeEntries: toBlobEntries(files),
          headTreeTruncated: false,
        }),
        { ok: true },
        `Should allow added transcript platform: ${platform}`
      );
    }

    const bootstrapBatch = [
      { filename: "vault/manifest.json", status: "added" },
      { filename: "vault/keycheck.enc", status: "added" },
      {
        filename: "vault/events/profile/primary/1734825600000-aabbccdd.enc",
        status: "added",
      },
      {
        filename: "vault/transcripts/codex/sess1/1734825600002-11223344.enc",
        status: "added",
      },
    ];
    assert.deepEqual(
      validate({
        files: bootstrapBatch,
        baseExistingFiles: [],
        changedFilesCount: bootstrapBatch.length,
        headTreeEntries: toBlobEntries(bootstrapBatch),
        headTreeTruncated: false,
      }),
      { ok: true }
    );

    const watcherUuid = "550e8400-e29b-41d4-a716-446655440000";
    for (const watcherKind of ["watcher", "watcher_state"] as const) {
      const files = [
        {
          filename: `vault/events/${watcherKind}/${watcherUuid}/1734825600003-cafebabe.enc`,
          status: "added",
        },
      ];
      assert.deepEqual(
        validate({
          files,
          baseExistingFiles: [],
          changedFilesCount: 1,
          headTreeEntries: toBlobEntries(files),
          headTreeTruncated: false,
        }),
        { ok: true },
        `Should allow added ${watcherKind} UUID event`
      );
    }
  });

  it("rejects empty, truncated, modified/deleted/renamed, duplicate bootstrap, traversal, and non-vault PRs", async () => {
    const yaml = await readFile(WORKFLOW_PATH, "utf8");
    const validate = extractWorkflowValidator(yaml);

    const toBlobEntries = (files: Array<{ filename: string }>) =>
      files.map((file) => ({
        path: file.filename,
        type: "blob",
        mode: "100644",
      }));

    assert.equal(
      validate({
        files: [],
        baseExistingFiles: [],
        changedFilesCount: 0,
        headTreeEntries: [],
      }).ok,
      false,
      "Empty file list must be rejected"
    );

    const sampleEvent = [
      {
        filename: "vault/events/task/t1/1734825600000-deadbeef.enc",
        status: "added",
      },
    ];

    for (const badCount of [undefined, 1.5, 2, 3001]) {
      assert.equal(
        validate({
          files: sampleEvent,
          baseExistingFiles: [],
          changedFilesCount: badCount,
          headTreeEntries: toBlobEntries(sampleEvent),
        }).ok,
        false,
        `Invalid changedFilesCount (${String(badCount)}) must be rejected`
      );
    }

    for (const badEntry of [
      { path: sampleEvent[0].filename, type: "blob", mode: "120000" },
      { path: sampleEvent[0].filename, type: "commit", mode: "160000" },
      { path: sampleEvent[0].filename, type: "blob", mode: "100755" },
      { path: sampleEvent[0].filename, type: "tree", mode: "040000" },
    ]) {
      assert.equal(
        validate({
          files: sampleEvent,
          baseExistingFiles: [],
          changedFilesCount: 1,
          headTreeEntries: [badEntry],
        }).ok,
        false,
        `Disallowed git object (${badEntry.type} ${badEntry.mode}) must be rejected`
      );
    }

    assert.equal(
      validate({
        files: sampleEvent,
        baseExistingFiles: [],
        changedFilesCount: 1,
        headTreeEntries: [],
      }).ok,
      false,
      "Missing entry in headTreeEntries must be rejected"
    );

    assert.equal(
      validate({
        files: sampleEvent,
        baseExistingFiles: [],
        changedFilesCount: 1,
        headTreeEntries: undefined,
      }).ok,
      false,
      "Missing headTreeEntries array must be rejected"
    );

    for (const badTruncated of [true, undefined, "false" as unknown as boolean]) {
      assert.equal(
        validate({
          files: sampleEvent,
          baseExistingFiles: [],
          changedFilesCount: 1,
          headTreeEntries: toBlobEntries(sampleEvent),
          headTreeTruncated: badTruncated,
        }).ok,
        false,
        `headTreeTruncated=${String(badTruncated)} must be rejected`
      );
    }

    assert.equal(
      validate({
        files: sampleEvent,
        baseExistingFiles: [],
        changedFilesCount: 1,
        headTreeEntries: [
          ...toBlobEntries(sampleEvent),
          { path: sampleEvent[0].filename, type: "blob", mode: "120000" },
        ],
      }).ok,
      false,
      "Duplicate head git tree entry must be rejected"
    );

    const forbiddenPaths = [
      ".github/workflows/perry-automerge.yml",
      ".github/workflows/perry-update.yml",
      ".perry/bin/perry.mjs",
      ".perry/version.json",
      "AGENTS.md",
      "CLAUDE.md",
      ".agents/skills/perry-briefing/SKILL.md",
      ".agents/skills/perry-watchers/SKILL.md",
      ".agents/plugins/perry-workspace/plugin.json",
      ".agents/plugins/perry-workspace/mcp_config.json",
      ".claude/skills/perry-briefing/SKILL.md",
      ".codex/skills/perry-briefing/SKILL.md",
      ".agents/plugins/perry-workspace/plugin.json",
      ".agents/plugins/perry-workspace/mcp_config.json",
      ".mcp.json",
      ".gitignore",
      "vault/key.enc",
      "vault/notes.txt",
      "vault/events/task/../evil/1734825600000-deadbeef.enc",
      "vault/events/task/abc/../1734825600000-deadbeef.enc",
      "vault/events/task/./1734825600000-deadbeef.enc",
      "vault/transcripts/claude/../evil/1734825600000-deadbeef.enc",
      "vault/events/unknown/abc/1734825600000-deadbeef.enc",
      "vault/transcripts/gemini/abc/1734825600000-deadbeef.enc",
      "vault/events/task/abc/1734825600000-DEADBEEF.enc",
      "vault/events/task/abc/173482560000-deadbeef.enc",
      "vault/events/task/abc/1734825600000-deadbeef.json",
      "vault/events/task/abc/sub/1734825600000-deadbeef.enc",
      "/vault/events/task/abc/1734825600000-deadbeef.enc",
      "vault/events/task/-bad/1734825600000-deadbeef.enc",
      `vault/events/task/${"a".repeat(129)}/1734825600000-deadbeef.enc`,
      "vault/events/watcher/../evil/1734825600000-deadbeef.enc",
      "vault/events/watcher_state/550e8400-e29b-41d4-a716-446655440000/../1734825600000-deadbeef.enc",
    ];

    for (const filename of forbiddenPaths) {
      const files = [{ filename, status: "added" }];
      const result = validate({
        files,
        baseExistingFiles: [],
        changedFilesCount: 1,
        headTreeEntries: toBlobEntries(files),
        headTreeTruncated: false,
      });
      assert.equal(result.ok, false, `Should reject forbidden path: ${filename}`);
      assert.match(
        result.reason ?? "",
        /Disallowed path/i,
        `Should reject forbidden path via path allowlist: ${filename}`
      );
    }

    for (const watcherKind of ["watcher", "watcher_state"] as const) {
      for (const status of ["modified", "removed"]) {
        const files = [
          {
            filename: `vault/events/${watcherKind}/550e8400-e29b-41d4-a716-446655440000/1734825600003-cafebabe.enc`,
            status,
          },
        ];
        assert.equal(
          validate({
            files,
            baseExistingFiles: [],
            changedFilesCount: 1,
            headTreeEntries: toBlobEntries(files),
            headTreeTruncated: false,
          }).ok,
          false,
          `Should reject status="${status}" on ${watcherKind} event`
        );
      }
    }

    const mixedFiles = [
      {
        filename: "vault/events/task/t1/1734825600000-deadbeef.enc",
        status: "added",
      },
      { filename: "AGENTS.md", status: "modified" },
    ];
    assert.equal(
      validate({
        files: mixedFiles,
        baseExistingFiles: [],
        changedFilesCount: 2,
        headTreeEntries: toBlobEntries(mixedFiles),
      }).ok,
      false,
      "Mixed PR containing a forbidden file must be rejected"
    );

    for (const status of ["modified", "removed", "renamed", "copied", "changed"]) {
      const files = [
        {
          filename: "vault/events/task/t1/1734825600000-deadbeef.enc",
          status,
        },
      ];
      assert.equal(
        validate({
          files,
          baseExistingFiles: [],
          changedFilesCount: 1,
          headTreeEntries: toBlobEntries(files),
        }).ok,
        false,
        `Should reject status="${status}" on vault file`
      );
    }

    const renamedFiles = [
      {
        filename: "vault/events/task/t1/1734825600000-deadbeef.enc",
        status: "added",
        previous_filename: "vault/events/task/t0/1734825600000-deadbeef.enc",
      },
    ];
    assert.equal(
      validate({
        files: renamedFiles,
        baseExistingFiles: [],
        changedFilesCount: 1,
        headTreeEntries: toBlobEntries(renamedFiles),
      }).ok,
      false,
      "File with previous_filename must be rejected"
    );

    for (const bootstrapFile of ["vault/manifest.json", "vault/keycheck.enc"]) {
      const files = [{ filename: bootstrapFile, status: "added" }];
      assert.equal(
        validate({
          files,
          baseExistingFiles: [bootstrapFile],
          changedFilesCount: 1,
          headTreeEntries: toBlobEntries(files),
        }).ok,
        false,
        `Duplicate ${bootstrapFile} already on base branch must be rejected`
      );
    }
  });
});

describe("template/.github/workflows/perry-update.yml", () => {
  it("uses workflow_dispatch (never pull_request_target) with safe token, zero run steps, and stripped child env", async () => {
    const yaml = await readFile(UPDATE_WORKFLOW_PATH, "utf8");
    assert.match(yaml, /^name:\s*Update Perry\s*$/m);
    assert.match(yaml, /^\s*workflow_dispatch\s*:/m);
    assert.ok(
      !/^\s*pull_request_target\s*:/m.test(yaml),
      "Workflow must never use pull_request_target"
    );
    assert.match(yaml, /^\s*contents:\s*write\s*$/m);
    assert.match(yaml, /^\s*pull-requests:\s*write\s*$/m);
    assert.match(yaml, /cancel-in-progress:\s*false/);
    assert.match(yaml, /secrets\.PERRY_UPDATE_TOKEN\s*\|\|\s*github\.token/);
    assert.match(yaml, /HAS_UPDATE_TOKEN\s*!==\s*["']true["']/);
    assert.match(yaml, /--skip-workflows/);
    assert.match(yaml, /perry-update\.json/);
    assert.match(yaml, /\bls-remote\b/);
    assert.match(yaml, /--force-with-lease=refs\/heads\//);
    assert.match(yaml, /persist-credentials:\s*false/);
    assert.ok(
      !/persist-credentials:\s*true/.test(yaml),
      "Workflow must never persist git credentials to .git/config"
    );
    assert.match(
      yaml,
      /PERRY_PUSH_TOKEN:\s*\$\{\{\s*secrets\.PERRY_UPDATE_TOKEN\s*\|\|\s*github\.token\s*\}\}/
    );
    assert.match(yaml, /delete\s+childEnv\["INPUT_GITHUB-TOKEN"\]/);
    assert.match(yaml, /delete\s+childEnv\.GITHUB_TOKEN/);
    assert.match(yaml, /delete\s+childEnv\.GH_TOKEN/);
    assert.match(yaml, /delete\s+childEnv\.PERRY_PUSH_TOKEN/);
    assert.match(yaml, /delete\s+childEnv\.PERRY_VAULT_KEY/);
    assert.match(yaml, /gitAuthEnv\.GIT_CONFIG_COUNT\s*=\s*["']1["']/);
    assert.match(
      yaml,
      /gitAuthEnv\.GIT_CONFIG_KEY_0\s*=\s*`http\.\$\{origin\}\/\.extraheader`/
    );
    assert.match(
      yaml,
      /gitAuthEnv\.GIT_CONFIG_VALUE_0\s*=\s*`AUTHORIZATION:\s*basic\s*\$\{basicAuth\}`/
    );
    assert.match(
      yaml,
      /\["ls-remote",\s*"--heads",\s*"origin",\s*`refs\/heads\/\$\{headBranch\}`\],\s*\{\s*encoding:\s*"utf8",\s*env:\s*gitAuthEnv\s*\}/
    );
    assert.match(
      yaml,
      /\["push",\s*leaseArg,\s*"origin",\s*`HEAD:refs\/heads\/\$\{headBranch\}`\],\s*\{\s*stdio:\s*"inherit",\s*env:\s*gitAuthEnv\s*\}/
    );
    assert.match(yaml, /status\s*===\s*422/);
    assert.match(
      yaml,
      /status\s*===\s*422[\s\S]*?try\s*\{[\s\S]*?github\.rest\.pulls\.list\([\s\S]*?\}\s*catch\s*\(listErr\)\s*\{[\s\S]*?listErr\.status\s*===\s*403[\s\S]*?throw\s+listErr;[\s\S]*?throw\s+createErr;/
    );
    assert.match(yaml, /actions\/setup-node@v4/);
    assert.match(yaml, /\/\/ PERRY-UPDATE-HELPER:START/);
    assert.match(yaml, /\/\/ PERRY-UPDATE-HELPER:END/);
    assert.ok(
      !/^\s*(?:-\s+)?run:\s*/m.test(yaml),
      "Workflow should run pure actions/github-script without shell run: steps"
    );
    assertNoExpressionInKeyBlocks(yaml, "run");
    assertNoExpressionInKeyBlocks(yaml, "script");
  });

  it("validates update refs strictly matching validateSelfUpdateRef rules", async () => {
    const yaml = await readFile(UPDATE_WORKFLOW_PATH, "utf8");
    const { validateUpdateRef } = extractUpdateWorkflowHelpers(yaml);

    for (const valid of ["main", "v0.2.0", "release/1.0"]) {
      const res = validateUpdateRef(valid);
      assert.deepEqual(res, { ok: true, ref: valid }, `Should accept ref: ${valid}`);
    }

    for (const invalid of [
      "-x",
      "../main",
      "main;id",
      "main@{0}",
      "bad.lock",
      "bad/",
      "/main",
      "a//b",
      "",
      "a".repeat(129),
      null,
    ]) {
      const res = validateUpdateRef(invalid);
      assert.equal(res.ok, false, `Should reject ref: ${String(invalid)}`);
      assert.equal(typeof res.reason, "string");
      assert.ok((res.reason ?? "").length > 0);
    }
  });

  it("sanitizes versions, filters workflows, redacts secrets, and enforces managed path allowlist", async () => {
    const yaml = await readFile(UPDATE_WORKFLOW_PATH, "utf8");
    const {
      sanitizeVersion,
      filterManagedWorkflows,
      redactErrorText,
      isAllowedManagedPath,
    } = extractUpdateWorkflowHelpers(yaml);

    assert.equal(sanitizeVersion("0.2.0-beta.1+build"), "0.2.0-beta.1+build");
    assert.equal(
      sanitizeVersion("0.2.0`](https://evil.test)\n# h1"),
      "0.2.0httpsevil.testh1"
    );
    for (const empty of ["", null, undefined, "`[]() \n\t"]) {
      assert.equal(
        sanitizeVersion(empty),
        "unknown",
        `Expected unknown for ${String(empty)}`
      );
    }

    assert.deepEqual(
      filterManagedWorkflows([
        "perry-automerge.yml",
        "perry-update.yml",
        "custom.yml",
        "evil`](https://x).yml",
        42,
        null,
      ]),
      ["perry-automerge.yml", "perry-update.yml"]
    );
    assert.deepEqual(filterManagedWorkflows("perry-update.yml"), []);

    const ghp = "ghp_1234567890abcdef";
    const pat = "github_pat_11ABCDEF_0123456789";
    const ghs = "ghs_serverToken12345";
    const gho = "gho_oauthToken12345";
    const ghu = "ghu_userToken12345";
    const prefixedGhp = "token_ghp_abc123";
    const perryKey = "perry_v1_secretKeyValue_123";
    const redacted = redactErrorText(
      [
        "https://alice:supersecret@github.com/org/repo.git",
        perryKey,
        ghp,
        pat,
        ghs,
        gho,
        ghu,
        prefixedGhp,
      ].join(" ")
    );
    for (const secret of [
      "supersecret",
      perryKey,
      ghp,
      pat,
      ghs,
      gho,
      ghu,
      "ghp_abc123",
    ]) {
      assert.ok(
        !redacted.includes(secret),
        `Expected secret to be redacted: ${secret}`
      );
    }
    assert.match(redacted, /https:\/\/\[REDACTED\]@github\.com\/org\/repo\.git/);
    assert.match(redacted, /perry_v1_\[REDACTED\]/);
    assert.match(redacted, /ghp_\[REDACTED\]/);
    assert.match(redacted, /github_pat_\[REDACTED\]/);
    assert.match(redacted, /ghs_\[REDACTED\]/);
    assert.match(redacted, /gho_\[REDACTED\]/);
    assert.match(redacted, /ghu_\[REDACTED\]/);
    assert.match(redacted, /token_ghp_\[REDACTED\]/);

    for (const allowed of [
      ".perry/bin/perry.mjs",
      ".perry/version.json",
      "AGENTS.md",
      "CLAUDE.md",
      ".agents/skills/perry-watchers",
      ".agents/skills/perry-watchers/SKILL.md",
      ".agents/plugins/perry-workspace/plugin.json",
      ".agents/plugins/perry-workspace/mcp_config.json",
      ".claude/skills/perry-briefing/SKILL.md",
      ".codex/skills/perry-onboarding/SKILL.md",
    ]) {
      assert.equal(
        isAllowedManagedPath(allowed, false),
        true,
        `Should allow managed path: ${allowed}`
      );
    }

    for (const wf of [
      ".github/workflows/perry-automerge.yml",
      ".github/workflows/perry-update.yml",
    ]) {
      assert.equal(
        isAllowedManagedPath(wf, false),
        false,
        `Should reject workflow when allowWorkflows=false: ${wf}`
      );
      assert.equal(
        isAllowedManagedPath(wf, true),
        true,
        `Should allow managed workflow when allowWorkflows=true: ${wf}`
      );
    }

    for (const rejected of [
      ".github/workflows/custom.yml",
      "vault/manifest.json",
      "vault/events/task/t1/1734825600000-deadbeef.enc",
      "../AGENTS.md",
      ".agents/skills/perry-watchers/../evil",
      "-AGENTS.md",
      "/AGENTS.md",
      ".agents/skills/my-custom/SKILL.md",
      ".mcp.json",
      "README.md",
      "random/file.txt",
      "AGENTS.md\0.txt",
      "",
      null,
    ]) {
      assert.equal(
        isAllowedManagedPath(rejected, true),
        false,
        `Should reject non-allowlisted path: ${String(rejected)}`
      );
    }
  });

  it("builds safe compare URLs preserving slash-separated branch segments and encoding parens", async () => {
    const yaml = await readFile(UPDATE_WORKFLOW_PATH, "utf8");
    const { encodePathSegments, buildCompareUrl } =
      extractUpdateWorkflowHelpers(yaml);

    assert.equal(
      encodePathSegments("release/v1(beta)"),
      "release/v1%28beta%29"
    );

    assert.equal(
      buildCompareUrl({
        serverUrl: "https://github.com/",
        repoFullName: "octocat/my-perry",
        baseBranch: "main",
        headBranch: "perry/update",
      }),
      "https://github.com/octocat/my-perry/compare/main...perry/update"
    );
    assert.equal(
      buildCompareUrl({
        serverUrl: "https://ghes.example.com",
        repoFullName: "team/my-perry",
        baseBranch: "release/v1 (beta)",
        headBranch: "perry/update",
      }),
      "https://ghes.example.com/team/my-perry/compare/release/v1%20%28beta%29...perry/update"
    );
    assert.throws(() =>
      buildCompareUrl({
        serverUrl: "http://github.com",
        repoFullName: "octocat/my-perry",
        baseBranch: "main",
        headBranch: "perry/update",
      })
    );
    assert.throws(() =>
      buildCompareUrl({
        serverUrl: "https://github.com",
        repoFullName: "octocat/../evil",
        baseBranch: "main",
        headBranch: "perry/update",
      })
    );
  });

  it("formats step summaries for up-to-date, PR created/updated, 403 fallback, sanitization, and skippedWorkflows", async () => {
    const yaml = await readFile(UPDATE_WORKFLOW_PATH, "utf8");
    const { formatUpdateSummary } = extractUpdateWorkflowHelpers(yaml);

    const upToDate = formatUpdateSummary({
      result: {
        fromVersion: "0.1.0",
        toVersion: "0.1.0",
        changed: false,
        updated: [],
        removed: [],
        skippedWorkflows: [],
        ref: "untrusted-result-ref",
      },
      ref: "main",
      baseBranch: "main",
      headBranch: "perry/update",
    });
    assert.match(upToDate, /already up to date/i);
    assert.match(upToDate, /- \*\*Ref:\*\* `main`/);
    assert.doesNotMatch(upToDate, /untrusted-result-ref/);
    assert.doesNotMatch(upToDate, /PERRY_UPDATE_TOKEN/);

    const sanitized = formatUpdateSummary({
      result: {
        fromVersion: "0.1.0`](https://evil.test)",
        toVersion: "`***`",
        changed: false,
        updated: [],
        removed: [],
        skippedWorkflows: ["perry-automerge.yml", "evil](https://x).yml"],
        ref: "evil`](https://bad.test)",
      },
      baseBranch: "main",
      headBranch: "perry/update",
    });
    assert.doesNotMatch(sanitized, /\]\(https:\/\/evil\.test\)/);
    assert.doesNotMatch(sanitized, /`0\.1\.0`/);
    assert.match(sanitized, /-> `unknown`/);
    assert.doesNotMatch(sanitized, /\*\*Ref:\*\*/);
    assert.doesNotMatch(sanitized, /bad\.test/);
    assert.match(sanitized, /perry-automerge\.yml/);
    assert.doesNotMatch(sanitized, /evil\]\(https:\/\/x\)\.yml/);

    const upToDateWithSkipped = formatUpdateSummary({
      result: {
        fromVersion: "0.1.0",
        toVersion: "0.1.0",
        changed: false,
        updated: [],
        removed: [],
        skippedWorkflows: ["perry-automerge.yml"],
      },
      ref: "main",
      baseBranch: "main",
      headBranch: "perry/update",
    });
    assert.match(upToDateWithSkipped, /already up to date/i);
    assert.match(upToDateWithSkipped, /perry-automerge\.yml/);
    assert.match(upToDateWithSkipped, /PERRY_UPDATE_TOKEN/);
    assert.match(upToDateWithSkipped, /node \.perry\/bin\/perry\.mjs self-update/);

    const prCreated = formatUpdateSummary({
      result: {
        fromVersion: "0.1.0",
        toVersion: "0.2.0",
        changed: true,
        updated: [".perry/bin/perry.mjs", ".perry/version.json"],
        removed: [".agents/skills/perry-old"],
        skippedWorkflows: [],
      },
      ref: "v0.2.0",
      baseBranch: "main",
      headBranch: "perry/update",
      prUrl: "https://github.com/octocat/my-perry/pull/42",
      prAction: "created",
      compareUrl: "https://github.com/octocat/my-perry/compare/main...perry/update",
      permissionDenied: false,
    });
    assert.match(prCreated, /created/i);
    assert.match(prCreated, /https:\/\/github\.com\/octocat\/my-perry\/pull\/42/);
    assert.match(prCreated, /0\.1\.0.*0\.2\.0/);
    assert.match(prCreated, /\.perry\/bin\/perry\.mjs/);
    assert.match(prCreated, /\.agents\/skills\/perry-old/);

    const prUpdated = formatUpdateSummary({
      result: {
        fromVersion: "0.1.0",
        toVersion: "0.2.0",
        changed: true,
        updated: [".perry/bin/perry.mjs"],
        removed: [],
        skippedWorkflows: ["perry-update.yml"],
      },
      ref: "main",
      baseBranch: "main",
      headBranch: "perry/update",
      prUrl: "https://github.com/octocat/my-perry/pull/42",
      prAction: "updated",
      compareUrl: "https://github.com/octocat/my-perry/compare/main...perry/update",
      permissionDenied: false,
    });
    assert.match(prUpdated, /updated/i);
    assert.match(prUpdated, /perry-update\.yml/);
    assert.match(prUpdated, /PERRY_UPDATE_TOKEN/);

    const compareUrl =
      "https://github.com/octocat/my-perry/compare/main...perry/update";
    const forbiddenDefault = formatUpdateSummary({
      result: {
        fromVersion: "0.1.0",
        toVersion: "0.2.0",
        changed: true,
        updated: [".perry/bin/perry.mjs"],
        removed: [],
        skippedWorkflows: ["perry-automerge.yml", "perry-update.yml"],
      },
      ref: "main",
      baseBranch: "main",
      headBranch: "perry/update",
      compareUrl,
      permissionDenied: true,
      hasUpdateToken: false,
    });
    assert.match(
      forbiddenDefault,
      /GitHub Actions is not permitted to create or approve pull requests/i
    );
    assert.ok(
      forbiddenDefault.includes(`](${compareUrl})`),
      "403 fallback summary must include clickable markdown compare URL"
    );
    assert.match(forbiddenDefault, /perry-automerge\.yml/);
    assert.match(forbiddenDefault, /perry-update\.yml/);
    assert.match(forbiddenDefault, /PERRY_UPDATE_TOKEN/);
    assert.doesNotMatch(forbiddenDefault, /pull-requests:\s*write/);

    const forbiddenWithToken = formatUpdateSummary({
      result: {
        fromVersion: "0.1.0",
        toVersion: "0.2.0",
        changed: true,
        updated: [".perry/bin/perry.mjs"],
        removed: [],
        skippedWorkflows: [],
      },
      ref: "main",
      baseBranch: "main",
      headBranch: "perry/update",
      compareUrl,
      permissionDenied: true,
      hasUpdateToken: true,
    });
    assert.match(forbiddenWithToken, /PERRY_UPDATE_TOKEN/);
    assert.match(forbiddenWithToken, /pull-requests:\s*write/);
    assert.match(
      forbiddenWithToken,
      /Allow GitHub Actions to create and approve pull requests/i
    );
    assert.ok(forbiddenWithToken.includes(`](${compareUrl})`));

    const sanitizedPaths = formatUpdateSummary({
      result: {
        fromVersion: "0.1.0",
        toVersion: "0.2.0",
        changed: true,
        updated: [".agents/skills/perry-a/foo`[x](https://evil.test)\r\nbar.md"],
        removed: [".agents/skills/perry-b/baz`qux\nline"],
        skippedWorkflows: [],
      },
      ref: "main",
      baseBranch: "main",
      headBranch: "perry/update",
      prUrl: "https://github.com/octocat/my-perry/pull/43",
      prAction: "created",
      compareUrl,
      permissionDenied: false,
    });
    assert.ok(
      sanitizedPaths.includes(
        "- `.agents/skills/perry-a/foo'[x](https://evil.test)bar.md`"
      ),
      `Expected updated path backticks/newlines to be neutralized, got:\n${sanitizedPaths}`
    );
    assert.ok(
      sanitizedPaths.includes("- `.agents/skills/perry-b/baz'quxline`"),
      `Expected removed path backticks/newlines to be neutralized, got:\n${sanitizedPaths}`
    );
    assert.ok(!sanitizedPaths.includes("foo`"));
    assert.ok(!sanitizedPaths.includes("baz`"));
  });
});
