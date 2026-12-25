import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const TEMPLATE_DIR = path.join(REPO_ROOT, "template");
const ASSETS_DIR = path.join(REPO_ROOT, "assets");
const CORE_RULE_PATH = path.join(ASSETS_DIR, "rules", "PERRY_CORE.md");
const SKILLS_SOURCE_DIR = path.join(ASSETS_DIR, "skills");
const BUNDLE_OUT_PATH = path.join(TEMPLATE_DIR, ".perry", "bin", "perry.mjs");
const VERSION_OUT_PATH = path.join(TEMPLATE_DIR, ".perry", "version.json");
const WORKSPACE_PLUGIN_DIR = path.join(
  TEMPLATE_DIR,
  ".agents",
  "plugins",
  "perry-workspace"
);

const FENCE_START = "<!-- PERRY-AGENT:START -->";
const FENCE_END = "<!-- PERRY-AGENT:END -->";
const PERRY_SKILL_DIR_RE = /^perry-[A-Za-z0-9_-]+$/;
const MAX_CORE_RULE_BYTES = 4000;

async function copyDirNoSymlinks(srcDir, destDir) {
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

async function syncSkillsDir(sourceDir, targetDir) {
  await mkdir(targetDir, { recursive: true });

  const existingEntries = await readdir(targetDir, { withFileTypes: true });
  for (const entry of existingEntries) {
    if (!PERRY_SKILL_DIR_RE.test(entry.name)) continue;
    const stalePath = path.join(targetDir, entry.name);
    await rm(stalePath, { recursive: true, force: true });
  }

  const sourceEntries = await readdir(sourceDir, { withFileTypes: true });
  const synced = [];
  for (const entry of sourceEntries) {
    if (!PERRY_SKILL_DIR_RE.test(entry.name)) continue;
    const srcSkillDir = path.join(sourceDir, entry.name);
    const st = await lstat(srcSkillDir);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to sync symlinked skill directory: ${srcSkillDir}`);
    }
    if (!st.isDirectory()) continue;

    const destSkillDir = path.join(targetDir, entry.name);
    await copyDirNoSymlinks(srcSkillDir, destSkillDir);
    synced.push(entry.name);
  }
  return synced.sort();
}

async function buildBundle() {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src", "cli", "index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "bundle",
    outfile: BUNDLE_OUT_PATH,
    write: false,
    metafile: true,
    minify: false,
    logLevel: "silent",
  });

  if (result.outputFiles.length !== 1) {
    throw new Error(
      `Expected 1 bundle output file, got ${result.outputFiles.length}`
    );
  }

  const outputMeta = Object.values(result.metafile.outputs)[0];
  const badImports = outputMeta.imports
    .filter((imp) => imp.external && !imp.path.startsWith("node:"))
    .map((imp) => imp.path);
  if (badImports.length > 0) {
    throw new Error(
      `Workspace bundle must have zero non-node:* external imports; found: ${badImports.join(", ")}`
    );
  }

  let code = result.outputFiles[0].text;
  code = code.replace(/^(?:#![^\r\n]*\r?\n)+/, "");
  const finalBundle = `#!/usr/bin/env node\n${code}`;

  await mkdir(path.dirname(BUNDLE_OUT_PATH), { recursive: true });
  await writeFile(BUNDLE_OUT_PATH, finalBundle, { encoding: "utf8", mode: 0o755 });
  await chmod(BUNDLE_OUT_PATH, 0o755);

  return Buffer.byteLength(finalBundle, "utf8");
}

async function syncRulesAndSkills() {
  const rawRule = (await readFile(CORE_RULE_PATH, "utf8"))
    .replace(/\r\n/g, "\n")
    .trimEnd();
  const fencedRule = `${FENCE_START}\n${rawRule}\n${FENCE_END}\n`;
  const ruleBytes = Buffer.byteLength(fencedRule, "utf8");
  if (ruleBytes >= MAX_CORE_RULE_BYTES) {
    throw new Error(
      `Fenced PERRY_CORE.md exceeds ${MAX_CORE_RULE_BYTES} bytes (${ruleBytes})`
    );
  }

  await mkdir(TEMPLATE_DIR, { recursive: true });
  for (const filename of ["AGENTS.md", "CLAUDE.md"]) {
    await writeFile(path.join(TEMPLATE_DIR, filename), fencedRule, "utf8");
  }

  const skillTargets = [
    path.join(TEMPLATE_DIR, ".agents", "skills"),
    path.join(TEMPLATE_DIR, ".claude", "skills"),
    path.join(TEMPLATE_DIR, ".codex", "skills"),
  ];
  let syncedSkills = [];
  for (const target of skillTargets) {
    syncedSkills = await syncSkillsDir(SKILLS_SOURCE_DIR, target);
  }
  return { ruleBytes, syncedSkills };
}

async function writeVersionMetadata() {
  const pkg = JSON.parse(
    await readFile(path.join(REPO_ROOT, "package.json"), "utf8")
  );
  const metadata = {
    name: pkg.name,
    version: pkg.version,
    schema_ver: 1,
  };
  await mkdir(path.dirname(VERSION_OUT_PATH), { recursive: true });
  await writeFile(
    VERSION_OUT_PATH,
    `${JSON.stringify(metadata, null, 2)}\n`,
    "utf8"
  );
  return metadata;
}

async function writeAntigravityWorkspacePlugin(pkgVersion) {
  const pluginJson = {
    name: "perry-workspace",
    displayName: "Perry (Workspace)",
    version: pkgVersion,
    description:
      "Encrypted workspace MCP server for Perry (Chief of Staff + partner) in cloud and mobile sessions.",
  };

  const launcherCode = [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const { spawn } = require("node:child_process");',
    'const rel = path.join(".perry", "bin", "perry.mjs");',
    'const uid = typeof process.getuid === "function" ? process.getuid() : null;',
    "const isSafeFile = (p) => { try { const st = fs.lstatSync(p); return st.isFile() && (uid === null || st.uid === uid); } catch { return false; } };",
    "const isSafeDir = (d) => { try { const st = fs.lstatSync(d); return st.isDirectory() && (uid === null || st.uid === uid); } catch { return false; } };",
    "const has = (d) => isSafeFile(path.join(d, rel));",
    'let root = "";',
    "if (process.env.PLUGIN_ROOT) {",
    '  const candidate = path.resolve(process.env.PLUGIN_ROOT, "../../..");',
    "  if (has(candidate)) root = candidate;",
    "}",
    "if (!root) {",
    "  let cur = path.resolve(process.cwd());",
    "  while (true) {",
    "    if (!isSafeDir(cur)) break;",
    "    if (has(cur)) { root = cur; break; }",
    "    const parent = path.dirname(cur);",
    "    if (parent === cur) break;",
    "    cur = parent;",
    "  }",
    "}",
    "if (!root) {",
    '  process.stderr.write("perry-workspace: could not locate .perry/bin/perry.mjs\\n");',
    "  process.exit(1);",
    "}",
    'const child = spawn(process.execPath, [path.join(root, rel), "mcp", "--workspace", root], { stdio: "inherit" });',
    'for (const sig of ["SIGINT", "SIGTERM"]) {',
    "  process.on(sig, () => { if (child.exitCode === null && child.signalCode === null) child.kill(sig); });",
    "}",
    'child.on("error", (err) => {',
    '  process.stderr.write("perry-workspace: " + err.message + "\\n");',
    "  process.exit(1);",
    "});",
    'child.on("exit", (code, sig) => {',
    '  process.exit(code ?? (sig === "SIGINT" ? 130 : sig === "SIGTERM" ? 143 : 1));',
    "});",
  ].join("\n");

  const mcpConfig = {
    mcpServers: {
      "perry-agent": {
        command: "node",
        args: ["-e", launcherCode],
      },
    },
  };

  await mkdir(WORKSPACE_PLUGIN_DIR, { recursive: true });
  await writeFile(
    path.join(WORKSPACE_PLUGIN_DIR, "plugin.json"),
    `${JSON.stringify(pluginJson, null, 2)}\n`,
    { encoding: "utf8", mode: 0o644 }
  );
  await writeFile(
    path.join(WORKSPACE_PLUGIN_DIR, "mcp_config.json"),
    `${JSON.stringify(mcpConfig, null, 2)}\n`,
    { encoding: "utf8", mode: 0o644 }
  );
  return Buffer.byteLength(launcherCode, "utf8");
}

const bundleBytes = await buildBundle();
const { ruleBytes, syncedSkills } = await syncRulesAndSkills();
const metadata = await writeVersionMetadata();
const launcherBytes = await writeAntigravityWorkspacePlugin(metadata.version);

console.log(
  `Built template workspace: perry.mjs=${bundleBytes}B, rule=${ruleBytes}B, skills=${syncedSkills.length}, pluginLauncher=${launcherBytes}B, version=${metadata.version}`
);
