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

const bundleBytes = await buildBundle();
const { ruleBytes, syncedSkills } = await syncRulesAndSkills();
const metadata = await writeVersionMetadata();

console.log(
  `Built template workspace: perry.mjs=${bundleBytes}B, rule=${ruleBytes}B, skills=${syncedSkills.length}, version=${metadata.version}`
);
