import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFile,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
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
    assert.deepEqual(versionMeta, {
      name: pkg.name,
      version: pkg.version,
      schema_ver: 1,
    });

    await stat(path.join(TEMPLATE_DIR, "vault", ".gitkeep"));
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
      ".perry/bin/perry.mjs",
      ".perry/version.json",
      "AGENTS.md",
      "CLAUDE.md",
      ".agents/skills/perry-briefing/SKILL.md",
      ".claude/skills/perry-briefing/SKILL.md",
      ".codex/skills/perry-briefing/SKILL.md",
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
