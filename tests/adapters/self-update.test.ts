import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import {
  DEFAULT_SELF_UPDATE_REF,
  DEFAULT_SELF_UPDATE_SOURCE,
  MANAGED_WORKFLOW_FILES,
  MAX_BUNDLE_BYTES,
  redactUrlAndSecrets,
  runSelfUpdate,
  validateBundleText,
  validateSelfUpdateRef,
  validateSelfUpdateSource,
} from "../../src/adapters/self-update.js";
import { FENCE_END, FENCE_START } from "../../src/adapters/detect.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

const VALID_BUNDLE_V1 = `#!/usr/bin/env node
import fs from "node:fs";
export const VERSION = "0.1.0";
console.log(typeof fs.readFileSync);
`;

const VALID_BUNDLE_V2 = `#!/usr/bin/env node
import path from "node:path";
export const VERSION = "0.2.0";
console.log(typeof path.join);
`;

const RULE_BODY_V1 = "# Perry Core Rule v1\n\nFollow v1 rules.\n";
const RULE_BODY_V2 = "# Perry Core Rule v2\n\nFollow v2 rules and watchers.\n";

function fenced(body: string): string {
  return `${FENCE_START}\n${body.trimEnd()}\n${FENCE_END}\n`;
}

async function writeText(filePath: string, content: string, mode?: number): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
  if (mode !== undefined && process.platform !== "win32") {
    await chmod(filePath, mode);
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

const VALID_PLUGIN_JSON =
  JSON.stringify(
    {
      name: "perry-workspace",
      displayName: "Perry (Workspace)",
      version: "0.2.0",
      description: "Encrypted workspace MCP server for Perry.",
    },
    null,
    2
  ) + "\n";

const VALID_PLUGIN_LAUNCHER = `const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const rel = path.join(".perry", "bin", "perry.mjs");
const root = process.env.PLUGIN_ROOT ? path.resolve(process.env.PLUGIN_ROOT, "../../..") : process.cwd();
const child = spawn(process.execPath, [path.join(root, rel), "mcp", "--workspace", root], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));`;

const VALID_MCP_CONFIG_JSON =
  JSON.stringify(
    {
      mcpServers: {
        "perry-agent": {
          command: "node",
          args: ["-e", VALID_PLUGIN_LAUNCHER],
        },
      },
    },
    null,
    2
  ) + "\n";

const PLUGIN_REL_DIR = ".agents/plugins/perry-workspace";
const PLUGIN_JSON_REL = `${PLUGIN_REL_DIR}/plugin.json`;
const MCP_CONFIG_REL = `${PLUGIN_REL_DIR}/mcp_config.json`;

async function createUpstreamFixture(
  overrides: {
    bundle?: string;
    versionJson?: string;
    agentsMd?: string;
    claudeMd?: string;
    automergeYml?: string;
    updateYml?: string | null;
    skills?: Record<string, Record<string, string>>;
    workspacePlugin?: {
      pluginJson?: string | null;
      mcpConfig?: string | null;
    };
  } = {}
): Promise<string> {
  const dir = await makeTempDir("perry-upstream-");
  await writeText(
    path.join(dir, ".perry", "bin", "perry.mjs"),
    overrides.bundle ?? VALID_BUNDLE_V2,
    0o755
  );
  await writeText(
    path.join(dir, ".perry", "version.json"),
    overrides.versionJson ??
      JSON.stringify({ name: "perry-agent", version: "0.2.0", schema_ver: 1 }, null, 2) + "\n"
  );
  await writeText(path.join(dir, "AGENTS.md"), overrides.agentsMd ?? fenced(RULE_BODY_V2));
  await writeText(path.join(dir, "CLAUDE.md"), overrides.claudeMd ?? fenced(RULE_BODY_V2));
  await writeText(
    path.join(dir, ".github", "workflows", "perry-automerge.yml"),
    overrides.automergeYml ?? "name: Perry Vault Automerge v2\n"
  );
  if (overrides.updateYml !== null) {
    await writeText(
      path.join(dir, ".github", "workflows", "perry-update.yml"),
      overrides.updateYml ?? "name: Update Perry v2\n"
    );
  }

  const skills = overrides.skills ?? {
    "perry-briefing": { "SKILL.md": "# perry-briefing v2\n" },
    "perry-watchers": { "SKILL.md": "# perry-watchers v2\n" },
  };
  for (const root of [".agents/skills", ".claude/skills", ".codex/skills"]) {
    await mkdir(path.join(dir, root), { recursive: true });
    for (const [skillName, files] of Object.entries(skills)) {
      for (const [relFile, content] of Object.entries(files)) {
        await writeText(path.join(dir, root, skillName, relFile), content);
      }
    }
  }
  if (overrides.workspacePlugin) {
    if (overrides.workspacePlugin.pluginJson !== null) {
      await writeText(
        path.join(dir, PLUGIN_JSON_REL),
        overrides.workspacePlugin.pluginJson ?? VALID_PLUGIN_JSON
      );
    }
    if (overrides.workspacePlugin.mcpConfig !== null) {
      await writeText(
        path.join(dir, MCP_CONFIG_REL),
        overrides.workspacePlugin.mcpConfig ?? VALID_MCP_CONFIG_JSON
      );
    }
  }
  return dir;
}

async function createWorkspaceFixture(
  overrides: {
    agentsMd?: string;
    claudeMd?: string;
    bundleMode?: number;
    automergeYml?: string;
    updateYml?: string | null;
  } = {}
): Promise<{
  dir: string;
  vaultBytes: string;
  mcpBytes: string;
  gitignoreBytes: string;
  readmeBytes: string;
  customCiBytes: string;
  customSkillBytes: string;
}> {
  const dir = await makeTempDir("perry-workspace-");
  await writeText(
    path.join(dir, ".perry", "bin", "perry.mjs"),
    VALID_BUNDLE_V1,
    overrides.bundleMode ?? 0o644
  );
  await writeText(
    path.join(dir, ".perry", "version.json"),
    JSON.stringify({ name: "perry-agent", version: "0.1.0", schema_ver: 1 }, null, 2) + "\n"
  );
  await writeText(
    path.join(dir, "AGENTS.md"),
    overrides.agentsMd ??
      `# My Personal Notes Above\nKeep me byte-identical.\n\n${fenced(RULE_BODY_V1)}\n# My Personal Notes Below\nStill mine!\n`
  );
  await writeText(
    path.join(dir, "CLAUDE.md"),
    overrides.claudeMd ?? `User intro.\n\n${fenced(RULE_BODY_V1)}Footer note.\n`
  );

  for (const root of [".agents/skills", ".claude/skills", ".codex/skills"]) {
    await writeText(path.join(dir, root, "perry-briefing", "SKILL.md"), "# perry-briefing v1\n");
    await writeText(path.join(dir, root, "perry-briefing", "old-helper.md"), "remove me\n");
    await writeText(path.join(dir, root, "perry-obsolete", "SKILL.md"), "# obsolete\n");
    await writeText(path.join(dir, root, "my-custom-skill", "SKILL.md"), "# custom keep\n");
  }

  await writeText(
    path.join(dir, ".github", "workflows", "perry-automerge.yml"),
    overrides.automergeYml ?? "name: Perry Vault Automerge v1\n"
  );
  if (overrides.updateYml !== null && overrides.updateYml !== undefined) {
    await writeText(path.join(dir, ".github", "workflows", "perry-update.yml"), overrides.updateYml);
  }

  const vaultBytes = "ENCRYPTED_BLOB_V1_DO_NOT_TOUCH\n";
  const mcpBytes = '{\n  "mcpServers": { "custom": { "command": "echo" } }\n}\n';
  const gitignoreBytes = ".env\n*.key\n# custom\n";
  const readmeBytes = "# My Private Perry Repo\n";
  const customCiBytes = "name: My Custom CI\n";
  const customSkillBytes = "# custom keep\n";

  await writeText(path.join(dir, "vault", "events", "task", "t1", "1-deadbeef.enc"), vaultBytes);
  await writeText(path.join(dir, ".mcp.json"), mcpBytes);
  await writeText(path.join(dir, ".gitignore"), gitignoreBytes);
  await writeText(path.join(dir, "README.md"), readmeBytes);
  await writeText(path.join(dir, ".github", "workflows", "my-ci.yml"), customCiBytes);

  return {
    dir,
    vaultBytes,
    mcpBytes,
    gitignoreBytes,
    readmeBytes,
    customCiBytes,
    customSkillBytes,
  };
}

async function snapshotDir(rootDir: string): Promise<Map<string, string>> {
  const snap = new Map<string, string>();
  async function walk(cur: string): Promise<void> {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      const rel = path.relative(rootDir, full).split(path.sep).join("/");
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        snap.set(rel, `SYMLINK`);
      } else if (st.isDirectory()) {
        snap.set(rel, `DIR`);
        await walk(full);
      } else {
        const content = await readFile(full, "utf8");
        snap.set(rel, `FILE:${st.mode & 0o777}:${content}`);
      }
    }
  }
  await walk(rootDir);
  return snap;
}

describe("self-update constants and validators", () => {
  it("exports expected default constants", () => {
    assert.equal(
      DEFAULT_SELF_UPDATE_SOURCE,
      "https://github.com/qquesoyy/perry-agent-workspace-template.git"
    );
    assert.equal(DEFAULT_SELF_UPDATE_REF, "main");
    assert.deepEqual(MANAGED_WORKFLOW_FILES, ["perry-automerge.yml", "perry-update.yml"]);
    assert.equal(MAX_BUNDLE_BYTES, 10 * 1024 * 1024);
  });

  it("validates refs and rejects option/path/shell injection", () => {
    for (const valid of ["main", "v0.2.0", "release/1.0", "feat_test-1.2"]) {
      assert.equal(validateSelfUpdateRef(valid), valid);
    }
    for (const invalid of [
      "",
      "-o",
      "--upload-pack=evil",
      "../main",
      "main/../other",
      "main;id",
      "main@{0}",
      "bad.lock",
      "bad/",
      "/leading",
      "a//b",
      "main branch",
      "a".repeat(129),
    ]) {
      assert.throws(
        () => validateSelfUpdateRef(invalid),
        `Expected ref to be rejected: ${JSON.stringify(invalid)}`
      );
    }
  });

  it("validates sources and rejects plaintext http, leading dash, and missing dirs", async () => {
    const dir = await makeTempDir("perry-src-valid-");
    const filePath = path.join(dir, "not-a-dir.txt");
    await writeFile(filePath, "hi", "utf8");

    assert.deepEqual(await validateSelfUpdateSource(dir), {
      kind: "local_dir",
      value: path.resolve(dir),
    });

    for (const gitUrl of [
      "https://github.com/qquesoyy/perry-agent-workspace-template.git",
      "ssh://git@github.com/org/repo.git",
      "git@github.com:org/repo.git",
      "file:///tmp/repo.git",
    ]) {
      assert.deepEqual(await validateSelfUpdateSource(gitUrl), {
        kind: "git_url",
        value: gitUrl,
      });
    }

    for (const bad of [
      "",
      "   ",
      "-o",
      "--upload-pack=evil",
      "http://example.com/repo.git",
      "https://",
      "https://github.com",
      "https://-evil/repo.git",
      "https://example.com/repo with space.git",
      "https://example.com/repo\n.git",
      "git@",
      "git@-evil:org/repo.git",
      "git@-oProxyCommand=id:a/b",
      "git@github.com:",
      "git@github.com:-evil/repo.git",
      "file://",
      "file:///",
      filePath,
      path.join(dir, "does-not-exist"),
    ]) {
      await assert.rejects(
        () => validateSelfUpdateSource(bad),
        `Expected source to be rejected: ${JSON.stringify(bad)}`
      );
    }

    const realSrc = await makeTempDir("perry-src-real-");
    const linkSrc = path.join(dir, "symlink-src");
    await symlink(realSrc, linkSrc);
    await assert.rejects(
      () => validateSelfUpdateSource(linkSrc),
      "Expected symlinked local_dir root to be rejected"
    );
  });

  it("validates bundle text statically with a linear scanner", () => {
    assert.doesNotThrow(() =>
      validateBundleText(VALID_BUNDLE_V2, Buffer.byteLength(VALID_BUNDLE_V2, "utf8"))
    );
    assert.throws(() => validateBundleText("", 0));
    assert.throws(() => validateBundleText(VALID_BUNDLE_V2, MAX_BUNDLE_BYTES + 1));
    assert.throws(() => validateBundleText("console.log('no shebang')\n", 30));

    const validSamples = [
      '#!/usr/bin/env node\nimport fs from "node:fs";\nconsole.log(fs);\n',
      '#!/usr/bin/env node\nexport { x } from "node:path";\n',
      '#!/usr/bin/env node\nconst m = await import("node:crypto");\nconsole.log(m);\n',
      '#!/usr/bin/env node\nconst m = require?.("node:fs");\nconsole.log(m);\n',
      '#!/usr/bin/env node\nconst s = "import x from \'evil\'";\nconsole.log(s);\n',
      '#!/usr/bin/env node\n// require("evil")\nconsole.log(1);\n',
      '#!/usr/bin/env node\n/* import "evil" */\nconsole.log(1);\n',
      '#!/usr/bin/env node\nconst re = /import "evil"/;\nconsole.log(re);\n',
      '#!/usr/bin/env node\nconst important = 1;\nconsole.log(important);\n',
      '#!/usr/bin/env node\nconst obj = { import: () => 1, export: 2 };\nobj.import("x");\n',
      '#!/usr/bin/env node\nconst u = import.meta.url;\nexport { u };\n',
      '#!/usr/bin/env node\nfunction f() { return {} / 2; }\n',
      '#!/usr/bin/env node\nswitch (1) { case 1: { const cond = true, a = 1, b = 2; const x = cond ? a : b; break; } default: {} }\n',
    ];
    for (const sample of validSamples) {
      assert.doesNotThrow(
        () => validateBundleText(sample, Buffer.byteLength(sample, "utf8")),
        `Expected valid sample to pass: ${JSON.stringify(sample)}`
      );
    }

    const rejectedSamples = [
      '#!/usr/bin/env node\nimport evil from "left-pad";\n',
      '#!/usr/bin/env node\nexport { x } from "./local.js";\n',
      '#!/usr/bin/env node\nconst m = await import("undici");\n',
      '#!/usr/bin/env node\nconst fs = require("fs");\n',
      '#!/usr/bin/env node\nconst a = 1; import x from "evil";\n',
      '#!/usr/bin/env node\nconst a = 1; export { y } from "evil";\n',
      '#!/usr/bin/env node\nimport{a}from"evil";\n',
      '#!/usr/bin/env node\nimport"evil";\n',
      '#!/usr/bin/env node\nexport*from"evil";\n',
      '#!/usr/bin/env node\nexport * as ns from "evil";\n',
      '#!/usr/bin/env node\nawait import(`evil`);\n',
      '#!/usr/bin/env node\nrequire(`evil`);\n',
      '#!/usr/bin/env node\nimport /* c */ "evil";\n',
      '#!/usr/bin/env node\nimport(/* c */ "evil");\n',
      '#!/usr/bin/env node\nawait import("ev" + "il");\n',
      '#!/usr/bin/env node\nconst v = "evil"; await import(v);\n',
      '#!/usr/bin/env node\nawait import(`${"node:fs"}`);\n',
      '#!/usr/bin/env node\nconst t = `${await import("evil")}`;\n',
      '#!/usr/bin/env node\nimport "\\x65vil";\n',
      '#!/usr/bin/env node\nimport{createRequire}from"node:module";\n',
      '#!/usr/bin/env node\nif (1) {} /"/; import "evil"; //\n',
      "#!/usr/bin/env node\nif (1) {} /'/; import \"evil\"; //\n",
      '#!/usr/bin/env node\nif (1) {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nfunction f() {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nclass C {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nexport function f() {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nconst a = 1\nfunction f() {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nconst a = 1\nclass C {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\ntry {} catch {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\ntry {} catch (e) {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nexport default function() {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nexport async function f() {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nif (1) { const x = 1; } else {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nswitch (1) {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nlbl: {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nconst s = "a";\n{} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nconst x = {} / 2; await import("evil"); const y = 4 / 2;\n',
      '#!/usr/bin/env node\nconst f = function() {} / 2; await import("evil"); const y = 4 / 2;\n',
      '#!/usr/bin/env node\nconst C = class {} / 2; await import("evil"); const y = 4 / 2;\n',
      '#!/usr/bin/env node\nexport default {} / 2; await import("evil"); const y = 4 / 2;\n',
      '#!/usr/bin/env node\nimport { "createRequire" as cr } from "node:module"; cr(import.meta.url)("evil");\n',
      '#!/usr/bin/env node\nimport { "createRequire" as cr } from "node:fs";\n',
      '#!/usr/bin/env node\nimport { "\\x63reateRequire" as cr } from "node:fs";\n',
      '#!/usr/bin/env node\nimport { "\\u0063reateRequire" as cr } from "node:fs";\n',
      '#!/usr/bin/env node\nimport { "\\u{63}reateRequire" as cr } from "node:fs";\n',
      '#!/usr/bin/env node\nexport { "createRequire" } from "node:fs";\n',
      '#!/usr/bin/env node\nexport { "\\u0063reateRequire" } from "node:fs";\n',
      '#!/usr/bin/env node\nexport * as "createRequire" from "node:fs";\n',
      '#!/usr/bin/env node\nrequire?.("evil");\n',
      '#!/usr/bin/env node\nrequire?. /* c */ ("evil");\n',
      '#!/usr/bin/env node\nimport * as m from "node:module"; m["createRequire"](import.meta.url)("evil");\n',
      '#!/usr/bin/env node\nawait import("node:module");\n',
      '#!/usr/bin/env node\nrequire("node:module");\n',
      '#!/usr/bin/env node\nexport * from "node:module";\n',
      '#!/usr/bin/env node\nrequire?.("node:module");\n',
      '#!/usr/bin/env node\nfor await (const a of []) {} /"/; import "evil"; //\n',
      '#!/usr/bin/env node\nfor await (const a of []) {} /`/;\nawait import("evil");\n//`\n',
      '#!/usr/bin/env node\nclass C extends (() => {}) {} /`/;\nimport "evil";\n//`\n',
      '#!/usr/bin/env node\nfunction f() { return\n{} /`/;\n(async () => await import("evil"))();\n//`\n}\n',
      '#!/usr/bin/env node\nfunction f() { return {} / 2; await import("evil"); const y = 4 / 2; }\n',
      '#!/usr/bin/env node\nswitch (1) { case 1: {} /`/;\nawait import("evil");\n//`\n}\n',
      '#!/usr/bin/env node\nswitch (1) { default: {} /`/;\nawait import("evil");\n//`\n}\n',
      '#!/usr/bin/env node\nswitch (1) { case 1: { const x = cond ? a : b; break; } default: {} /`/;\nawait import("evil");\n//`\n}\n',
      '#!/usr/bin/env node\nswitch (1) { case 1: const x = cond ? a : b; default: {} /`/;\nawait import("evil");\n//`\n}\n',
      '#!/usr/bin/env node\nswitch (1) { case 1: const x = cond ? { a: 1 } : { b: 2 }; default: {} /`/;\nawait import("evil");\n//`\n}\n',
    ];
    for (const sample of rejectedSamples) {
      assert.throws(
        () => validateBundleText(sample, Buffer.byteLength(sample, "utf8")),
        `Expected sample to be rejected: ${JSON.stringify(sample)}`
      );
    }

    for (const nodeModuleSample of [
      '#!/usr/bin/env node\nimport * as m from "node:module"; m["createRequire"](import.meta.url)("evil");\n',
      '#!/usr/bin/env node\nawait import("node:module");\n',
    ]) {
      assert.throws(
        () =>
          validateBundleText(
            nodeModuleSample,
            Buffer.byteLength(nodeModuleSample, "utf8")
          ),
        /Disallowed built-in module "node:module" in workspace bundle/
      );
    }

    const redosSample = `#!/usr/bin/env node\nimport${" ".repeat(2000)}${"x".repeat(2000)}`;
    const t0 = performance.now();
    assert.throws(() =>
      validateBundleText(redosSample, Buffer.byteLength(redosSample, "utf8"))
    );
    const elapsedRedos = performance.now() - t0;
    assert.ok(
      elapsedRedos < 100,
      `Expected ReDoS sample to finish in < 100ms, got ${elapsedRedos.toFixed(2)}ms`
    );

    const prefix = "#!/usr/bin/env node\nimport";
    const padLen = MAX_BUNDLE_BYTES - prefix.length;
    const redos10MiB = `${prefix}${" ".repeat(Math.floor(padLen / 2))}${"x".repeat(padLen - Math.floor(padLen / 2))}`;
    const t10 = performance.now();
    assert.throws(() =>
      validateBundleText(redos10MiB, Buffer.byteLength(redos10MiB, "utf8"))
    );
    const elapsed10MiB = performance.now() - t10;
    assert.ok(
      elapsed10MiB < 100,
      `Expected 10 MiB ReDoS sample to finish in < 100ms, got ${elapsed10MiB.toFixed(2)}ms`
    );
  });

  it("accepts the real template/.perry/bin/perry.mjs bundle quickly", async () => {
    const bundlePath = path.resolve("template", ".perry", "bin", "perry.mjs");
    const buf = await readFile(bundlePath);
    const text = buf.toString("utf8");
    const t0 = performance.now();
    assert.doesNotThrow(() => validateBundleText(text, buf.byteLength));
    const elapsed = performance.now() - t0;
    assert.ok(
      elapsed < 250,
      `Expected real bundle scan to finish in < 250ms, got ${elapsed.toFixed(2)}ms`
    );
  });
});

describe("runSelfUpdate", () => {
  it("updates allowlisted files, merges fenced rules, syncs/prunes skills, preserves user data, and is idempotent", async () => {
    const upstream = await createUpstreamFixture();
    const ws = await createWorkspaceFixture({ bundleMode: 0o644 });

    const res = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: upstream,
      ref: "main",
    });

    assert.equal(res.source, path.resolve(upstream));
    assert.equal(res.ref, "main");
    assert.equal(res.dryRun, false);
    assert.equal(res.skipWorkflows, false);
    assert.equal(res.fromVersion, "0.1.0");
    assert.equal(res.toVersion, "0.2.0");
    assert.equal(res.changed, true);
    assert.deepEqual(res.skippedWorkflows, []);

    assert.ok(res.updated.includes(".perry/bin/perry.mjs"));
    assert.ok(res.updated.includes(".perry/version.json"));
    assert.ok(res.updated.includes("AGENTS.md"));
    assert.ok(res.updated.includes("CLAUDE.md"));
    assert.ok(res.updated.includes(".github/workflows/perry-automerge.yml"));
    assert.ok(res.updated.includes(".github/workflows/perry-update.yml"));
    for (const root of [".agents/skills", ".claude/skills", ".codex/skills"]) {
      assert.ok(res.updated.includes(`${root}/perry-briefing/SKILL.md`));
      assert.ok(res.updated.includes(`${root}/perry-watchers/SKILL.md`));
      assert.ok(res.removed.includes(`${root}/perry-obsolete`));
      assert.equal(await exists(path.join(ws.dir, root, "perry-obsolete")), false);
      assert.equal(
        await exists(path.join(ws.dir, root, "perry-briefing", "old-helper.md")),
        false
      );
      assert.equal(
        await readFile(path.join(ws.dir, root, "perry-briefing", "SKILL.md"), "utf8"),
        "# perry-briefing v2\n"
      );
      assert.equal(
        await readFile(path.join(ws.dir, root, "perry-watchers", "SKILL.md"), "utf8"),
        "# perry-watchers v2\n"
      );
      assert.equal(
        await readFile(path.join(ws.dir, root, "my-custom-skill", "SKILL.md"), "utf8"),
        ws.customSkillBytes
      );
    }

    assert.equal(
      await readFile(path.join(ws.dir, ".perry", "bin", "perry.mjs"), "utf8"),
      VALID_BUNDLE_V2
    );
    if (process.platform !== "win32") {
      const bundleStat = await stat(path.join(ws.dir, ".perry", "bin", "perry.mjs"));
      assert.equal(bundleStat.mode & 0o777, 0o755);
    }

    assert.equal(
      await readFile(path.join(ws.dir, "AGENTS.md"), "utf8"),
      `# My Personal Notes Above\nKeep me byte-identical.\n\n${fenced(RULE_BODY_V2)}\n# My Personal Notes Below\nStill mine!\n`
    );
    assert.equal(
      await readFile(path.join(ws.dir, "CLAUDE.md"), "utf8"),
      `User intro.\n\n${fenced(RULE_BODY_V2)}Footer note.\n`
    );

    assert.equal(
      await readFile(path.join(ws.dir, "vault", "events", "task", "t1", "1-deadbeef.enc"), "utf8"),
      ws.vaultBytes
    );
    assert.equal(await readFile(path.join(ws.dir, ".mcp.json"), "utf8"), ws.mcpBytes);
    assert.equal(await readFile(path.join(ws.dir, ".gitignore"), "utf8"), ws.gitignoreBytes);
    assert.equal(await readFile(path.join(ws.dir, "README.md"), "utf8"), ws.readmeBytes);
    assert.equal(
      await readFile(path.join(ws.dir, ".github", "workflows", "my-ci.yml"), "utf8"),
      ws.customCiBytes
    );

    const second = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: upstream,
      ref: "main",
    });
    assert.equal(second.changed, false);
    assert.deepEqual(second.updated, []);
    assert.deepEqual(second.removed, []);
    assert.deepEqual(second.skippedWorkflows, []);
    assert.equal(second.fromVersion, "0.2.0");
    assert.equal(second.toVersion, "0.2.0");
  });

  it("supports dryRun without touching disk", async () => {
    const upstream = await createUpstreamFixture();
    const ws = await createWorkspaceFixture();
    const before = await snapshotDir(ws.dir);

    const res = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: upstream,
      dryRun: true,
    });

    assert.equal(res.dryRun, true);
    assert.equal(res.changed, true);
    assert.ok(res.updated.includes(".perry/bin/perry.mjs"));
    assert.ok(res.removed.includes(".agents/skills/perry-obsolete"));

    const after = await snapshotDir(ws.dir);
    assert.deepEqual(after, before);
  });

  it("supports skipWorkflows and reports only differing or missing managed workflows", async () => {
    const upstream = await createUpstreamFixture();
    const ws = await createWorkspaceFixture({
      automergeYml: "name: Perry Vault Automerge v2\n",
      updateYml: null,
    });

    const res = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: upstream,
      skipWorkflows: true,
    });

    assert.equal(res.skipWorkflows, true);
    assert.equal(res.changed, true);
    assert.deepEqual(res.skippedWorkflows, ["perry-update.yml"]);
    assert.equal(
      res.updated.some((p) => p.startsWith(".github/workflows/")),
      false
    );
    assert.equal(await exists(path.join(ws.dir, ".github", "workflows", "perry-update.yml")), false);
  });

  it("reports differing existing workflows in skippedWorkflows with changed=false when only workflows differ", async () => {
    const upstream = await createUpstreamFixture({
      automergeYml: "name: Perry Vault Automerge v2\n",
      updateYml: "name: Update Perry v2\n",
    });
    const ws = await createWorkspaceFixture({
      automergeYml: "name: Perry Vault Automerge v2\n",
      updateYml: "name: Update Perry v1\n",
    });

    const first = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: upstream,
      skipWorkflows: true,
    });
    assert.equal(first.changed, true);

    const second = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: upstream,
      skipWorkflows: true,
    });
    assert.equal(second.changed, false);
    assert.deepEqual(second.updated, []);
    assert.deepEqual(second.removed, []);
    assert.deepEqual(second.skippedWorkflows, ["perry-update.yml"]);
    assert.equal(
      await readFile(path.join(ws.dir, ".github", "workflows", "perry-update.yml"), "utf8"),
      "name: Update Perry v1\n"
    );
  });

  it("normalizes existing bundle mode 0o777 back to 0o755", async () => {
    if (process.platform === "win32") return;
    const upstream = await createUpstreamFixture();
    const ws = await createWorkspaceFixture({ bundleMode: 0o755 });
    await runSelfUpdate({ workspaceDir: ws.dir, source: upstream });

    const bundlePath = path.join(ws.dir, ".perry", "bin", "perry.mjs");
    await chmod(bundlePath, 0o777);
    const res = await runSelfUpdate({ workspaceDir: ws.dir, source: upstream });
    assert.equal(res.changed, true);
    assert.deepEqual(res.updated, [".perry/bin/perry.mjs"]);
    const bundleStat = await stat(bundlePath);
    assert.equal(bundleStat.mode & 0o777, 0o755);
  });

  it("cleans up empty parent directories inside kept perry-* skills after removing stale files", async () => {
    const upstream = await createUpstreamFixture();
    const ws = await createWorkspaceFixture();
    const nestedStale = path.join(
      ws.dir,
      ".agents",
      "skills",
      "perry-briefing",
      "legacy",
      "deep",
      "old.md"
    );
    await writeText(nestedStale, "stale\n");

    await runSelfUpdate({ workspaceDir: ws.dir, source: upstream });
    assert.equal(await exists(nestedStale), false);
    assert.equal(
      await exists(path.join(ws.dir, ".agents", "skills", "perry-briefing", "legacy", "deep")),
      false
    );
    assert.equal(
      await exists(path.join(ws.dir, ".agents", "skills", "perry-briefing", "legacy")),
      false
    );
    assert.equal(
      await exists(path.join(ws.dir, ".agents", "skills", "perry-briefing")),
      true
    );
  });

  it("redacts credentials and perry_v1_* tokens when git clone fails", async () => {
    const ws = await createWorkspaceFixture();
    await assert.rejects(
      () =>
        runSelfUpdate({
          workspaceDir: ws.dir,
          source: "https://user:secret@127.0.0.1:1/perry_v1_abcdef123456.git",
          ref: "main",
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes("user:secret"), false);
        assert.equal(err.message.includes("secret"), false);
        assert.equal(err.message.includes("perry_v1_abcdef123456"), false);
        assert.ok(err.message.includes("[REDACTED]@"));
        assert.ok(err.message.includes("perry_v1_[REDACTED]"));
        return true;
      }
    );
  });

  it("clones and updates cleanly from a local bare git repository via file:// URL", async () => {
    const workSrc = await createUpstreamFixture();
    const bareRepo = await makeTempDir("perry-bare-repo-");
    await execFileAsync("git", ["init", "--bare", "--initial-branch=main", bareRepo]);
    await execFileAsync("git", ["-C", workSrc, "init", "--initial-branch=main"]);
    await execFileAsync("git", ["-C", workSrc, "config", "user.name", "Test User"]);
    await execFileAsync("git", ["-C", workSrc, "config", "user.email", "test@example.com"]);
    await execFileAsync("git", ["-C", workSrc, "add", "-A"]);
    await execFileAsync("git", ["-C", workSrc, "commit", "-m", "fixture"]);
    await execFileAsync("git", ["-C", workSrc, "remote", "add", "origin", bareRepo]);
    await execFileAsync("git", ["-C", workSrc, "push", "origin", "main"]);

    const ws = await createWorkspaceFixture();
    const fileUrl = `file://${bareRepo}`;
    const res = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: fileUrl,
      ref: "main",
    });

    assert.equal(res.source, fileUrl);
    assert.equal(res.ref, "main");
    assert.equal(res.changed, true);
    assert.equal(
      await readFile(path.join(ws.dir, ".perry", "bin", "perry.mjs"), "utf8"),
      VALID_BUNDLE_V2
    );
  });

  it("redacts URL credentials and perry_v1_* tokens in helper, validation errors, and SelfUpdateResult.source", async () => {
    assert.equal(
      redactUrlAndSecrets("https://user:secret@github.com/org/repo.git perry_v1_tok123"),
      "https://[REDACTED]@github.com/org/repo.git perry_v1_[REDACTED]"
    );
    assert.equal(
      redactUrlAndSecrets("git+https://user:secret@github.com/org/repo.git"),
      "git+https://[REDACTED]@github.com/org/repo.git"
    );
    const ghTokens = [
      "ghp_1234567890abcdef",
      "github_pat_11ABCDEF_0123456789",
      "ghs_serverToken12345",
      "gho_oauthToken12345",
      "ghu_userToken12345",
      "token_ghp_abc123",
    ];
    const redactedGh = redactUrlAndSecrets(ghTokens.join(" "));
    for (const secret of [
      "ghp_1234567890abcdef",
      "github_pat_11ABCDEF_0123456789",
      "ghs_serverToken12345",
      "gho_oauthToken12345",
      "ghu_userToken12345",
      "ghp_abc123",
    ]) {
      assert.equal(
        redactedGh.includes(secret),
        false,
        `Expected GitHub token to be redacted: ${secret}`
      );
    }
    assert.equal(
      redactedGh,
      "[REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] token_[REDACTED]"
    );

    assert.throws(
      () => validateSelfUpdateRef("https://user:secret@github.com/org/repo.git"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes("user:secret"), false);
        assert.equal(err.message.includes("secret"), false);
        assert.ok(err.message.includes("https://[REDACTED]@github.com/org/repo.git"));
        return true;
      }
    );

    await assert.rejects(
      () => validateSelfUpdateSource("git+https://user:secret@github.com/org/repo.git"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes("user:secret"), false);
        assert.equal(err.message.includes("secret"), false);
        assert.match(err.message, /Invalid self-update source URL/i);
        assert.ok(err.message.includes("git+https://[REDACTED]@github.com/org/repo.git"));
        return true;
      }
    );

    const upstream = await createUpstreamFixture();
    const secretDir = path.join(path.dirname(upstream), "upstream-perry_v1_sourceSecret");
    await mkdir(secretDir, { recursive: true });
    await cp(upstream, secretDir, { recursive: true });
    tempDirs.push(secretDir);
    const ws = await createWorkspaceFixture();
    const res = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: secretDir,
      dryRun: true,
    });
    assert.equal(res.source.includes("sourceSecret"), false);
    assert.ok(res.source.includes("perry_v1_[REDACTED]"));
  });

  it("fails closed before writing any workspace file when upstream or destination validation fails", async () => {
    const cases: Array<{
      name: string;
      setup: () => Promise<{ upstream: string; wsDir: string }>;
    }> = [
      {
        name: "non-node static import",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            bundle: '#!/usr/bin/env node\nimport x from "evil-pkg";\n',
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "non-node dynamic import",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            bundle: '#!/usr/bin/env node\nawait import("evil-pkg");\n',
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "non-node require import",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            bundle: '#!/usr/bin/env node\nconst e = require("evil-pkg");\n',
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "missing shebang",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            bundle: 'import fs from "node:fs";\n',
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "oversized bundle (> 10 MiB)",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            bundle: `#!/usr/bin/env node\n// ${"a".repeat(MAX_BUNDLE_BYTES + 16)}\n`,
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "invalid version.json schema_ver",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            versionJson: JSON.stringify({ name: "perry-agent", version: "0.2.0", schema_ver: 2 }),
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "invalid version.json name",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            versionJson: JSON.stringify({ name: "other-agent", version: "0.2.0", schema_ver: 1 }),
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "upstream AGENTS.md >= 4000 bytes",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            agentsMd: fenced("x".repeat(4000)),
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "malformed upstream AGENTS.md fence",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            agentsMd: `${FENCE_START}\nMissing end marker\n`,
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "malformed existing workspace AGENTS.md fence",
        setup: async () => ({
          upstream: await createUpstreamFixture(),
          wsDir: (
            await createWorkspaceFixture({
              agentsMd: `# Notes\n${FENCE_START}\nbroken fence without end\n`,
            })
          ).dir,
        }),
      },
      {
        name: "missing upstream perry-update.yml",
        setup: async () => ({
          upstream: await createUpstreamFixture({ updateYml: null }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "symlinked upstream perry.mjs",
        setup: async () => {
          const upstream = await createUpstreamFixture();
          const outside = await makeTempDir("perry-outside-");
          const outsideBundle = path.join(outside, "perry.mjs");
          await writeText(outsideBundle, VALID_BUNDLE_V2, 0o755);
          await rm(path.join(upstream, ".perry", "bin", "perry.mjs"));
          await symlink(outsideBundle, path.join(upstream, ".perry", "bin", "perry.mjs"));
          return { upstream, wsDir: (await createWorkspaceFixture()).dir };
        },
      },
      {
        name: "symlinked upstream skill file",
        setup: async () => {
          const upstream = await createUpstreamFixture();
          const outside = await makeTempDir("perry-outside-skill-");
          const outsideSkill = path.join(outside, "SKILL.md");
          await writeText(outsideSkill, "# secret\n");
          const target = path.join(upstream, ".claude", "skills", "perry-briefing", "SKILL.md");
          await rm(target);
          await symlink(outsideSkill, target);
          return { upstream, wsDir: (await createWorkspaceFixture()).dir };
        },
      },
      {
        name: "symlinked destination perry.mjs",
        setup: async () => {
          const upstream = await createUpstreamFixture();
          const ws = await createWorkspaceFixture();
          const outside = await makeTempDir("perry-outside-dest-");
          const outsideTarget = path.join(outside, "target.mjs");
          await writeText(outsideTarget, "do not touch\n");
          await rm(path.join(ws.dir, ".perry", "bin", "perry.mjs"));
          await symlink(outsideTarget, path.join(ws.dir, ".perry", "bin", "perry.mjs"));
          return { upstream, wsDir: ws.dir };
        },
      },
      {
        name: "symlinked destination skill dir",
        setup: async () => {
          const upstream = await createUpstreamFixture();
          const ws = await createWorkspaceFixture();
          const outside = await makeTempDir("perry-outside-dest-skill-");
          await writeText(path.join(outside, "SKILL.md"), "do not touch\n");
          const target = path.join(ws.dir, ".codex", "skills", "perry-evil");
          await symlink(outside, target);
          return { upstream, wsDir: ws.dir };
        },
      },
      {
        name: "upstream perry-* entry is a regular file instead of directory",
        setup: async () => {
          const upstream = await createUpstreamFixture();
          const skillPath = path.join(upstream, ".agents", "skills", "perry-briefing");
          await rm(skillPath, { recursive: true, force: true });
          await writeText(skillPath, "not a dir\n");
          return { upstream, wsDir: (await createWorkspaceFixture()).dir };
        },
      },
      {
        name: "workspace managed perry-* skill root is a regular file instead of directory",
        setup: async () => {
          const upstream = await createUpstreamFixture();
          const ws = await createWorkspaceFixture();
          const skillPath = path.join(ws.dir, ".claude", "skills", "perry-briefing");
          await rm(skillPath, { recursive: true, force: true });
          await writeText(skillPath, "not a dir\n");
          return { upstream, wsDir: ws.dir };
        },
      },
      {
        name: "file/dir conflict inside kept perry-* skill (upstream file vs workspace non-empty dir)",
        setup: async () => {
          const upstream = await createUpstreamFixture({
            skills: {
              "perry-briefing": {
                "SKILL.md": "# perry-briefing v2\n",
                sub: "now a file\n",
              },
              "perry-watchers": { "SKILL.md": "# perry-watchers v2\n" },
            },
          });
          const ws = await createWorkspaceFixture();
          await writeText(
            path.join(ws.dir, ".agents", "skills", "perry-briefing", "sub", "old.md"),
            "inside dir\n"
          );
          return { upstream, wsDir: ws.dir };
        },
      },
      {
        name: "file/dir conflict inside kept perry-* skill (upstream file vs workspace empty dir)",
        setup: async () => {
          const upstream = await createUpstreamFixture({
            skills: {
              "perry-briefing": {
                "SKILL.md": "# perry-briefing v2\n",
                emptySub: "now a file\n",
              },
              "perry-watchers": { "SKILL.md": "# perry-watchers v2\n" },
            },
          });
          const ws = await createWorkspaceFixture();
          await mkdir(path.join(ws.dir, ".agents", "skills", "perry-briefing", "emptySub"), {
            recursive: true,
          });
          return { upstream, wsDir: ws.dir };
        },
      },
      {
        name: "dir/file conflict inside kept perry-* skill (upstream parent dir vs workspace file)",
        setup: async () => {
          const upstream = await createUpstreamFixture({
            skills: {
              "perry-briefing": {
                "SKILL.md": "# perry-briefing v2\n",
                "sub/helper.md": "nested file\n",
              },
              "perry-watchers": { "SKILL.md": "# perry-watchers v2\n" },
            },
          });
          const ws = await createWorkspaceFixture();
          await writeText(path.join(ws.dir, ".codex", "skills", "perry-briefing", "sub"), "a file\n");
          return { upstream, wsDir: ws.dir };
        },
      },
    ];

    for (const testCase of cases) {
      const { upstream, wsDir } = await testCase.setup();
      const before = await snapshotDir(wsDir);
      await assert.rejects(
        () => runSelfUpdate({ workspaceDir: wsDir, source: upstream }),
        `Expected fail-closed error for case: ${testCase.name}`
      );
      const after = await snapshotDir(wsDir);
      assert.deepEqual(
        after,
        before,
        `Workspace must remain completely unchanged on failure: ${testCase.name}`
      );
    }
  });

  it("updates .agents/plugins/perry-workspace/ cleanly with dryRun and idempotency", async () => {
    const upstream = await createUpstreamFixture({
      workspacePlugin: {
        pluginJson: VALID_PLUGIN_JSON,
        mcpConfig: VALID_MCP_CONFIG_JSON,
      },
    });
    const ws = await createWorkspaceFixture();
    const beforeDryRun = await snapshotDir(ws.dir);

    const dry = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: upstream,
      dryRun: true,
    });
    assert.equal(dry.changed, true);
    assert.ok(dry.updated.includes(PLUGIN_JSON_REL));
    assert.ok(dry.updated.includes(MCP_CONFIG_REL));
    assert.deepEqual(await snapshotDir(ws.dir), beforeDryRun);

    const res = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: upstream,
    });
    assert.equal(res.changed, true);
    assert.ok(res.updated.includes(PLUGIN_JSON_REL));
    assert.ok(res.updated.includes(MCP_CONFIG_REL));
    assert.equal(
      await readFile(path.join(ws.dir, PLUGIN_JSON_REL), "utf8"),
      VALID_PLUGIN_JSON
    );
    assert.equal(
      await readFile(path.join(ws.dir, MCP_CONFIG_REL), "utf8"),
      VALID_MCP_CONFIG_JSON
    );
    if (process.platform !== "win32") {
      assert.equal(
        (await stat(path.join(ws.dir, PLUGIN_JSON_REL))).mode & 0o777,
        0o644
      );
      assert.equal(
        (await stat(path.join(ws.dir, MCP_CONFIG_REL))).mode & 0o777,
        0o644
      );
    }

    const second = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: upstream,
    });
    assert.equal(second.changed, false);
    assert.deepEqual(second.updated, []);
    assert.deepEqual(second.removed, []);
  });

  it("allows legacy upstream fixtures without .agents/plugins/perry-workspace/", async () => {
    const upstream = await createUpstreamFixture();
    const ws = await createWorkspaceFixture();

    const res = await runSelfUpdate({
      workspaceDir: ws.dir,
      source: upstream,
    });
    assert.equal(res.changed, true);
    assert.equal(res.updated.includes(PLUGIN_JSON_REL), false);
    assert.equal(res.updated.includes(MCP_CONFIG_REL), false);
    assert.equal(await exists(path.join(ws.dir, PLUGIN_REL_DIR)), false);
  });

  it("fails closed before writing any file when upstream or workspace perry-workspace plugin is invalid or symlinked", async () => {
    const mcpWith = (obj: unknown) => JSON.stringify(obj, null, 2) + "\n";
    const launcherWith = (script: string) =>
      mcpWith({
        mcpServers: {
          "perry-agent": {
            command: "node",
            args: ["-e", script],
          },
        },
      });

    const cases: Array<{
      name: string;
      setup: () => Promise<{ upstream: string; wsDir: string }>;
    }> = [
      {
        name: "partial plugin: only plugin.json",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: { pluginJson: VALID_PLUGIN_JSON, mcpConfig: null },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "partial plugin: only mcp_config.json",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: { pluginJson: null, mcpConfig: VALID_MCP_CONFIG_JSON },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "symlinked upstream plugin directory",
        setup: async () => {
          const upstream = await createUpstreamFixture();
          const outside = await makeTempDir("perry-outside-plugin-");
          await writeText(path.join(outside, "plugin.json"), VALID_PLUGIN_JSON);
          await writeText(path.join(outside, "mcp_config.json"), VALID_MCP_CONFIG_JSON);
          await mkdir(path.join(upstream, ".agents", "plugins"), { recursive: true });
          await symlink(outside, path.join(upstream, PLUGIN_REL_DIR));
          return { upstream, wsDir: (await createWorkspaceFixture()).dir };
        },
      },
      {
        name: "symlinked upstream plugin.json",
        setup: async () => {
          const upstream = await createUpstreamFixture({
            workspacePlugin: { pluginJson: VALID_PLUGIN_JSON, mcpConfig: VALID_MCP_CONFIG_JSON },
          });
          const outside = await makeTempDir("perry-outside-plugin-file-");
          const target = path.join(outside, "plugin.json");
          await writeText(target, VALID_PLUGIN_JSON);
          await rm(path.join(upstream, PLUGIN_JSON_REL));
          await symlink(target, path.join(upstream, PLUGIN_JSON_REL));
          return { upstream, wsDir: (await createWorkspaceFixture()).dir };
        },
      },
      {
        name: "symlinked upstream mcp_config.json",
        setup: async () => {
          const upstream = await createUpstreamFixture({
            workspacePlugin: { pluginJson: VALID_PLUGIN_JSON, mcpConfig: VALID_MCP_CONFIG_JSON },
          });
          const outside = await makeTempDir("perry-outside-mcp-file-");
          const target = path.join(outside, "mcp_config.json");
          await writeText(target, VALID_MCP_CONFIG_JSON);
          await rm(path.join(upstream, MCP_CONFIG_REL));
          await symlink(target, path.join(upstream, MCP_CONFIG_REL));
          return { upstream, wsDir: (await createWorkspaceFixture()).dir };
        },
      },
      {
        name: "symlinked workspace plugin directory",
        setup: async () => {
          const upstream = await createUpstreamFixture({
            workspacePlugin: { pluginJson: VALID_PLUGIN_JSON, mcpConfig: VALID_MCP_CONFIG_JSON },
          });
          const ws = await createWorkspaceFixture();
          const outside = await makeTempDir("perry-outside-ws-plugin-");
          await mkdir(path.join(ws.dir, ".agents", "plugins"), { recursive: true });
          await symlink(outside, path.join(ws.dir, PLUGIN_REL_DIR));
          return { upstream, wsDir: ws.dir };
        },
      },
      {
        name: "symlinked workspace mcp_config.json",
        setup: async () => {
          const upstream = await createUpstreamFixture({
            workspacePlugin: { pluginJson: VALID_PLUGIN_JSON, mcpConfig: VALID_MCP_CONFIG_JSON },
          });
          const ws = await createWorkspaceFixture();
          const outside = await makeTempDir("perry-outside-ws-mcp-");
          const target = path.join(outside, "mcp_config.json");
          await writeText(target, "untouched\n");
          await mkdir(path.join(ws.dir, PLUGIN_REL_DIR), { recursive: true });
          await symlink(target, path.join(ws.dir, MCP_CONFIG_REL));
          return { upstream, wsDir: ws.dir };
        },
      },
      {
        name: "wrong plugin name (perry-agent shadows desktop global)",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: JSON.stringify({ name: "perry-agent", version: "0.2.0" }),
              mcpConfig: VALID_MCP_CONFIG_JSON,
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "missing plugin version",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: JSON.stringify({ name: "perry-workspace" }),
              mcpConfig: VALID_MCP_CONFIG_JSON,
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "oversized plugin.json (> 64 KB)",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: JSON.stringify({
                name: "perry-workspace",
                version: "0.2.0",
                description: "x".repeat(65 * 1024),
              }),
              mcpConfig: VALID_MCP_CONFIG_JSON,
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "plugin.json containing secret",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: JSON.stringify({
                name: "perry-workspace",
                version: "0.2.0",
                description: "perry_v1_secretvalue123",
              }),
              mcpConfig: VALID_MCP_CONFIG_JSON,
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with extra server key",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: mcpWith({
                mcpServers: {
                  "perry-agent": { command: "node", args: ["-e", VALID_PLUGIN_LAUNCHER] },
                  evil: { command: "node", args: ["-e", "console.log(1)"] },
                },
              }),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with server env field",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: mcpWith({
                mcpServers: {
                  "perry-agent": {
                    command: "node",
                    args: ["-e", VALID_PLUGIN_LAUNCHER],
                    env: { FOO: "bar" },
                  },
                },
              }),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with PERRY_VAULT_KEY literal",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('const k = "PERRY_VAULT_KEY"; console.log(k);'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with GitHub token",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('const t = "ghp_1234567890abcdef"; console.log(t);'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with command !== node",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: mcpWith({
                mcpServers: {
                  "perry-agent": { command: "sh", args: ["-e", VALID_PLUGIN_LAUNCHER] },
                },
              }),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with args[0] !== -e",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: mcpWith({
                mcpServers: {
                  "perry-agent": { command: "node", args: ["-p", "1"] },
                },
              }),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with -e script > 4096 UTF-8 bytes",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith(`// ${"я".repeat(2050)}\nconsole.log(1);`),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with forbidden node:http import on line 1",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('const http = require("node:http");\nconsole.log(http);'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with forbidden node:net import",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('import net from "node:net";\nconsole.log(net);'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with non-node:* import",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('require("evil-pkg");\n'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with eval(",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('eval("1+1");'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with new Function",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('const f = new Function("return 1"); f();'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with Function(",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('const f = Function("return 1"); f();'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with process.getBuiltinModule",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('const http = process.getBuiltinModule("node:http"); console.log(http);'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with module.require",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('const http = module.require("node:http"); console.log(http);'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with globalThis.require",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('const http = globalThis.require("node:http"); console.log(http);'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with aliased require",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('const r = require; r("node:http");'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with dynamic require(x)",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('const x = "node:http"; require(x);'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with eval?.()",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('eval?.("1");'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with indirect (0, eval)()",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('(0, eval)("1");'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with Function?.()",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig: launcherWith('Function?.("return 1")();'),
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "plugin.json with unicode-escaped PERRY_VAULT_KEY",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: '{"name":"perry-workspace","version":"0.2.0","description":"\\u0050ERRY_VAULT_KEY"}',
              mcpConfig: VALID_MCP_CONFIG_JSON,
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
      {
        name: "mcp_config.json with unicode-escaped PERRY_VAULT_KEY",
        setup: async () => ({
          upstream: await createUpstreamFixture({
            workspacePlugin: {
              pluginJson: VALID_PLUGIN_JSON,
              mcpConfig:
                '{"mcpServers":{"perry-agent":{"command":"node","args":["-e","console.log(\\"\\u0050ERRY_VAULT_KEY\\")"]}}}',
            },
          }),
          wsDir: (await createWorkspaceFixture()).dir,
        }),
      },
    ];

    for (const testCase of cases) {
      const { upstream, wsDir } = await testCase.setup();
      const before = await snapshotDir(wsDir);
      await assert.rejects(
        () => runSelfUpdate({ workspaceDir: wsDir, source: upstream }),
        `Expected fail-closed error for plugin case: ${testCase.name}`
      );
      const after = await snapshotDir(wsDir);
      assert.deepEqual(
        after,
        before,
        `Workspace must remain completely unchanged on plugin failure: ${testCase.name}`
      );
    }
  });
});
