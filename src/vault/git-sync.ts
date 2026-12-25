import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";

const SECRET_TOKEN_REGEX = /perry_v1_[A-Za-z0-9_-]{16,}/;
const COMMIT_MESSAGE_REGEX = /^perry: sync \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const MAX_BLOB_BUFFER = 50 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;

function execGitBuffer(
  repoDir: string,
  args: string[],
  timeoutMs: number = GIT_TIMEOUT_MS
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd: repoDir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        encoding: "buffer",
        maxBuffer: MAX_BLOB_BUFFER,
        timeout: timeoutMs,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const cmdLabel = args[0] === "-c" ? "commit" : args[0];
          const detail = stderr ? stderr.toString("utf8").trim() : err.message;
          reject(new Error(`git ${cmdLabel} failed: ${detail}`));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

async function execGitText(
  repoDir: string,
  args: string[],
  timeoutMs?: number
): Promise<string> {
  const buf = await execGitBuffer(repoDir, args, timeoutMs);
  return buf.toString("utf8");
}

export async function isGitWorkTree(dir: string): Promise<boolean> {
  try {
    const out = await execGitText(
      dir,
      ["rev-parse", "--is-inside-work-tree"],
      3000
    );
    return out.trim() === "true";
  } catch {
    return false;
  }
}

async function hasGitConfigValue(repoDir: string, key: string): Promise<boolean> {
  try {
    const out = await execGitText(repoDir, ["config", "--get", key], 3000);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

function isForbiddenFilename(filePath: string): boolean {
  const base = path.posix.basename(filePath).toLowerCase();
  return base === ".env" || base.startsWith(".env.") || base.endsWith(".key");
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function assertNoSecretLeaks(repoDir: string): Promise<void> {
  const rawList = await execGitText(repoDir, [
    "diff",
    "--cached",
    "--name-only",
    "-z",
    "--diff-filter=ACMRT",
  ]);
  const stagedFiles = rawList.split("\0").filter((entry) => entry.length > 0);

  for (const filePath of stagedFiles) {
    if (isForbiddenFilename(filePath)) {
      throw new Error(`Refusing to commit forbidden secret file: ${filePath}`);
    }
    if (SECRET_TOKEN_REGEX.test(filePath)) {
      throw new Error(
        "Refusing to commit staged path matching perry_v1_* secret token pattern"
      );
    }
    const blob = await execGitBuffer(repoDir, ["show", `:0:${filePath}`]);
    if (SECRET_TOKEN_REGEX.test(blob.toString("latin1"))) {
      throw new Error(
        `Refusing to commit secret token matching perry_v1_* in staged file: ${filePath}`
      );
    }
  }
}

export async function commitVaultChanges(
  repoDir: string,
  now: Date = new Date()
): Promise<{ committed: boolean; message?: string; sha?: string }> {
  const hasVaultDir = await pathExists(path.join(repoDir, "vault"));
  const trackedVault = hasVaultDir
    ? ""
    : await execGitText(repoDir, ["ls-files", "-z", "--", "vault/"]);

  if (hasVaultDir || trackedVault.length > 0) {
    await execGitBuffer(repoDir, ["add", "--", "vault/"]);
  }

  const stagedRaw = await execGitText(repoDir, ["diff", "--cached", "--name-only", "-z"]);
  if (stagedRaw.split("\0").every((entry) => entry.length === 0)) {
    return { committed: false };
  }

  await assertNoSecretLeaks(repoDir);

  const vaultStagedRaw = await execGitText(repoDir, [
    "diff",
    "--cached",
    "--name-only",
    "-z",
    "--",
    "vault/",
  ]);
  if (vaultStagedRaw.split("\0").every((entry) => entry.length === 0)) {
    return { committed: false };
  }

  const isoUtcNoMillis = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const message = `perry: sync ${isoUtcNoMillis}`;
  if (!COMMIT_MESSAGE_REGEX.test(message)) {
    throw new Error("Generated commit message failed opaque format check");
  }

  const [hasUserName, hasUserEmail] = await Promise.all([
    hasGitConfigValue(repoDir, "user.name"),
    hasGitConfigValue(repoDir, "user.email"),
  ]);
  const commitArgs: string[] = [];
  if (!hasUserName) commitArgs.push("-c", "user.name=Perry");
  if (!hasUserEmail) commitArgs.push("-c", "user.email=perry@local");
  commitArgs.push("commit", "-m", message, "--", "vault/");
  await execGitBuffer(repoDir, commitArgs);
  const sha = (await execGitText(repoDir, ["rev-parse", "HEAD"])).trim();
  return { committed: true, message, sha };
}

async function hasUpstream(repoDir: string): Promise<boolean> {
  try {
    await execGitText(repoDir, [
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{u}",
    ]);
    return true;
  } catch {
    return false;
  }
}

export async function syncWorkspaceRepo(
  repoDir: string,
  opts?: { push?: boolean; pull?: boolean }
): Promise<{ pulled: boolean; committed: boolean; pushed: boolean }> {
  const commitResult = await commitVaultChanges(repoDir);
  const wantPull = opts?.pull !== false;
  const wantPush = opts?.push !== false;

  if (!wantPull && !wantPush) {
    return { pulled: false, committed: commitResult.committed, pushed: false };
  }

  const remotes = (await execGitText(repoDir, ["remote"])).trim();
  if (remotes.length === 0) {
    return { pulled: false, committed: commitResult.committed, pushed: false };
  }
  if (!(await hasUpstream(repoDir))) {
    return { pulled: false, committed: commitResult.committed, pushed: false };
  }

  let pulled = false;
  let pushed = false;

  if (wantPull) {
    try {
      await execGitBuffer(repoDir, ["pull", "--rebase"]);
      pulled = true;
    } catch (err) {
      await execGitBuffer(repoDir, ["rebase", "--abort"]).catch(() => {});
      throw err;
    }
  }
  if (wantPush) {
    await execGitBuffer(repoDir, ["push"]);
    pushed = true;
  }

  return { pulled, committed: commitResult.committed, pushed };
}
