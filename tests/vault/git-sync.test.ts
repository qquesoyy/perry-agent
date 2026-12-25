import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { generateMasterKey } from "../../src/vault/crypto.js";
import {
  assertNoSecretLeaks,
  commitVaultChanges,
  isGitWorkTree,
  syncWorkspaceRepo,
} from "../../src/vault/git-sync.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

async function initTempRepo(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.name", "Perry Test"]);
  await git(dir, ["config", "user.email", "test@example.invalid"]);
  await git(dir, ["config", "commit.gpgsign", "false"]);
  return dir;
}

async function writeVaultEvent(
  repoDir: string,
  kind: string,
  uuid: string,
  fileName: string,
  content: Buffer
): Promise<string> {
  const fullPath = path.join(repoDir, "vault", "events", kind, uuid, fileName);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content);
  return fullPath;
}

test("commitVaultChanges writes opaque UTC ISO commit messages with no millis or user text", async () => {
  const repoDir = await initTempRepo("perry-git-opaque-");
  try {
    // Nothing to commit initially
    assert.deepEqual(await commitVaultChanges(repoDir), { committed: false });

    await writeVaultEvent(
      repoDir,
      "task",
      "uuid-1",
      "1700000000-aaaa1111.enc",
      Buffer.from([1, 2, 3, 4])
    );

    const fixedDate = new Date("2026-12-22T09:15:04.789Z");
    const result = await commitVaultChanges(repoDir, fixedDate);
    assert.equal(result.committed, true);
    assert.equal(result.message, "perry: sync 2026-12-22T09:15:04Z");
    assert.match(result.message!, /^perry: sync \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.equal(result.sha, await git(repoDir, ["rev-parse", "HEAD"]));
    assert.equal(await git(repoDir, ["log", "-1", "--format=%s"]), result.message);

    // Second call with no new changes returns committed: false
    assert.deepEqual(await commitVaultChanges(repoDir), { committed: false });
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});

test("assertNoSecretLeaks and commitVaultChanges block .env, *.key, and perry_v1_* blobs", async () => {
  const repoDir = await initTempRepo("perry-git-leaks-");
  const secretKey = generateMasterKey();
  try {
    // Seed an initial valid commit so we can assert HEAD stays unchanged
    await writeVaultEvent(
      repoDir,
      "note",
      "uuid-0",
      "1700000000-00000001.enc",
      Buffer.from([1, 2, 3])
    );
    const seed = await commitVaultChanges(repoDir, new Date("2026-12-22T00:00:00Z"));
    assert.equal(seed.committed, true);
    const baseSha = await git(repoDir, ["rev-parse", "HEAD"]);

    // 1. Staged .env file is blocked before commit
    await writeFile(path.join(repoDir, ".env"), "FOO=bar\n", "utf8");
    await git(repoDir, ["add", "--", ".env"]);
    await assert.rejects(() => assertNoSecretLeaks(repoDir), /\.env/);
    await assert.rejects(() => commitVaultChanges(repoDir), /\.env/);
    assert.equal(await git(repoDir, ["rev-parse", "HEAD"]), baseSha);
    await git(repoDir, ["reset", "HEAD", "--", ".env"]);

    // 2. Staged .env.local and *.key files are blocked
    await writeFile(path.join(repoDir, ".env.local"), "FOO=baz\n", "utf8");
    await git(repoDir, ["add", "--", ".env.local"]);
    await assert.rejects(() => assertNoSecretLeaks(repoDir), /\.env\.local/);
    await git(repoDir, ["reset", "HEAD", "--", ".env.local"]);

    await writeFile(path.join(repoDir, "backup.key"), "not-even-a-real-key\n", "utf8");
    await git(repoDir, ["add", "--", "backup.key"]);
    await assert.rejects(() => assertNoSecretLeaks(repoDir), /backup\.key/);
    await git(repoDir, ["reset", "HEAD", "--", "backup.key"]);

    // 3. Staged file containing perry_v1_* token is blocked without printing the token
    const leakFile = path.join(repoDir, "vault", "events", "note", "uuid-1", "leak.enc");
    await mkdir(path.dirname(leakFile), { recursive: true });
    await writeFile(leakFile, `oops ${secretKey}\n`, "utf8");
    await assert.rejects(
      () => commitVaultChanges(repoDir),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /leak\.enc/);
        assert.equal(err.message.includes(secretKey), false);
        return true;
      }
    );
    assert.equal(await git(repoDir, ["rev-parse", "HEAD"]), baseSha);
    await git(repoDir, ["reset", "HEAD", "--", "vault/events/note/uuid-1/leak.enc"]);
    await rm(leakFile);

    // 4. Deleting a previously tracked .env file is allowed
    const trackedEnv = path.join(repoDir, ".env.old");
    await writeFile(trackedEnv, "OLD=1\n", "utf8");
    await git(repoDir, ["add", "--", ".env.old"]);
    await git(repoDir, ["commit", "--no-verify", "-m", "seed tracked env"]);
    await git(repoDir, ["rm", "--", ".env.old"]);
    await assertNoSecretLeaks(repoDir);

    // 5. Case-insensitive forbidden names (.ENV, SECRET.KEY) are blocked
    await rm(path.join(repoDir, ".env"), { force: true });
    await writeFile(path.join(repoDir, ".ENV"), "FOO=bar\n", "utf8");
    await git(repoDir, ["add", "--", ".ENV"]);
    await assert.rejects(() => assertNoSecretLeaks(repoDir), /\.ENV/);
    await git(repoDir, ["reset", "HEAD", "--", ".ENV"]);
    await rm(path.join(repoDir, ".ENV"));

    await writeFile(path.join(repoDir, "SECRET.KEY"), "k\n", "utf8");
    await git(repoDir, ["add", "--", "SECRET.KEY"]);
    await assert.rejects(() => assertNoSecretLeaks(repoDir), /SECRET\.KEY/);
    await git(repoDir, ["reset", "HEAD", "--", "SECRET.KEY"]);
    await rm(path.join(repoDir, "SECRET.KEY"));

    // 6. Secret token inside filename is blocked without echoing the secret
    const secretFilename = `vault-${secretKey}.txt`;
    await writeFile(path.join(repoDir, secretFilename), "harmless\n", "utf8");
    await git(repoDir, ["add", "--", secretFilename]);
    await assert.rejects(
      () => assertNoSecretLeaks(repoDir),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(secretKey), false);
        assert.match(err.message, /perry_v1_\*/);
        return true;
      }
    );
    await git(repoDir, ["reset", "HEAD", "--", secretFilename]);
    await rm(path.join(repoDir, secretFilename));

    // 7. Typechange (T) from symlink to regular file containing secret token is blocked
    const typePath = path.join(repoDir, "vault", "typed-entry.enc");
    await mkdir(path.dirname(typePath), { recursive: true });
    await symlink("target-none", typePath);
    await git(repoDir, ["add", "--", "vault/typed-entry.enc"]);
    await git(repoDir, ["commit", "--no-verify", "-m", "seed symlink"]);
    await rm(typePath);
    await writeFile(typePath, `leaked ${secretKey}\n`, "utf8");
    await git(repoDir, ["add", "--", "vault/typed-entry.enc"]);
    await assert.rejects(
      () => assertNoSecretLeaks(repoDir),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /typed-entry\.enc/);
        assert.equal(err.message.includes(secretKey), false);
        return true;
      }
    );
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});

test("syncWorkspaceRepo syncs concurrent append-only writes across two clones with zero conflicts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "perry-git-sync-"));
  const originDir = path.join(root, "origin.git");
  const cloneA = path.join(root, "clone-a");
  const cloneB = path.join(root, "clone-b");
  try {
    await git(root, ["init", "--bare", "-b", "main", originDir]);
    await git(root, ["clone", originDir, cloneA]);
    await git(cloneA, ["config", "user.name", "Clone A"]);
    await git(cloneA, ["config", "user.email", "a@example.invalid"]);
    await git(cloneA, ["config", "commit.gpgsign", "false"]);

    // Seed initial commit and push with upstream tracking
    await writeVaultEvent(
      cloneA,
      "profile",
      "uuid-seed",
      "1700000000-00000000.enc",
      Buffer.from("seed")
    );
    await commitVaultChanges(cloneA, new Date("2026-12-22T01:00:00Z"));
    await git(cloneA, ["push", "-u", "origin", "main"]);

    await git(root, ["clone", originDir, cloneB]);
    await git(cloneB, ["config", "user.name", "Clone B"]);
    await git(cloneB, ["config", "user.email", "b@example.invalid"]);
    await git(cloneB, ["config", "commit.gpgsign", "false"]);

    // Concurrent immutable append-only writes to the SAME record UUID
    const fileA = await writeVaultEvent(
      cloneA,
      "task",
      "shared-uuid",
      "1700000001-aaaa1111.enc",
      Buffer.from("from-a")
    );
    const fileB = await writeVaultEvent(
      cloneB,
      "task",
      "shared-uuid",
      "1700000002-bbbb2222.enc",
      Buffer.from("from-b")
    );

    const resA = await syncWorkspaceRepo(cloneA);
    assert.deepEqual(resA, { pulled: true, committed: true, pushed: true });

    const resB = await syncWorkspaceRepo(cloneB);
    assert.deepEqual(resB, { pulled: true, committed: true, pushed: true });

    const resA2 = await syncWorkspaceRepo(cloneA);
    assert.deepEqual(resA2, { pulled: true, committed: false, pushed: true });

    // Both clones contain both immutable event files intact
    assert.equal(
      (await readFile(fileA.replace(cloneA, cloneB))).toString("utf8"),
      "from-a"
    );
    assert.equal(
      (await readFile(fileB.replace(cloneB, cloneA))).toString("utf8"),
      "from-b"
    );

    // Every commit message in origin matches opaque UTC format
    const subjects = (await git(originDir, ["log", "--format=%s"])).split("\n");
    assert.ok(subjects.length >= 3);
    for (const subject of subjects) {
      assert.match(subject, /^perry: sync \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("syncWorkspaceRepo handles no-remote, no-upstream, and pull/push flags cleanly", async () => {
  const localOnly = await initTempRepo("perry-git-local-");
  const root = await mkdtemp(path.join(os.tmpdir(), "perry-git-noupstream-"));
  const originDir = path.join(root, "origin.git");
  const noUpstream = path.join(root, "work");
  try {
    // No remote configured
    await writeVaultEvent(
      localOnly,
      "note",
      "uuid-local",
      "1700000000-11111111.enc",
      Buffer.from("local")
    );
    assert.deepEqual(await syncWorkspaceRepo(localOnly), {
      pulled: false,
      committed: true,
      pushed: false,
    });

    // Remote exists, no upstream tracking branch configured yet
    await git(root, ["init", "--bare", "-b", "main", originDir]);
    await git(root, ["clone", originDir, noUpstream]);
    await git(noUpstream, ["config", "user.name", "No Upstream"]);
    await git(noUpstream, ["config", "user.email", "nu@example.invalid"]);
    await git(noUpstream, ["config", "commit.gpgsign", "false"]);
    await writeVaultEvent(
      noUpstream,
      "note",
      "uuid-nu",
      "1700000001-22222222.enc",
      Buffer.from("nu")
    );
    assert.deepEqual(await syncWorkspaceRepo(noUpstream), {
      pulled: false,
      committed: true,
      pushed: false,
    });

    // Explicit pull: false, push: false
    await writeVaultEvent(
      noUpstream,
      "note",
      "uuid-nu2",
      "1700000002-33333333.enc",
      Buffer.from("nu2")
    );
    assert.deepEqual(
      await syncWorkspaceRepo(noUpstream, { pull: false, push: false }),
      {
        pulled: false,
        committed: true,
        pushed: false,
      }
    );
  } finally {
    await rm(localOnly, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

test("commitVaultChanges leaves unrelated safe staged files out of perry: sync commits", async () => {
  const repoDir = await initTempRepo("perry-git-scope-");
  try {
    await writeVaultEvent(
      repoDir,
      "note",
      "uuid-seed",
      "1700000000-00000001.enc",
      Buffer.from("seed")
    );
    const seed = await commitVaultChanges(repoDir, new Date("2026-12-22T00:00:00Z"));
    assert.equal(seed.committed, true);
    const baseSha = await git(repoDir, ["rev-parse", "HEAD"]);

    // Safe unrelated file staged with no vault/ changes -> no commit, stays staged
    await writeFile(path.join(repoDir, "notes.txt"), "unrelated work\n", "utf8");
    await git(repoDir, ["add", "--", "notes.txt"]);
    assert.deepEqual(await commitVaultChanges(repoDir), { committed: false });
    assert.equal(await git(repoDir, ["rev-parse", "HEAD"]), baseSha);
    assert.equal(await git(repoDir, ["diff", "--cached", "--name-only"]), "notes.txt");

    // Adding a vault event commits only vault/ while keeping notes.txt staged
    await writeVaultEvent(
      repoDir,
      "task",
      "uuid-2",
      "1700000001-00000002.enc",
      Buffer.from("vault-only")
    );
    const result = await commitVaultChanges(repoDir, new Date("2026-12-22T00:01:00Z"));
    assert.equal(result.committed, true);
    assert.equal(
      await git(repoDir, ["show", "--name-only", "--format=", "HEAD"]),
      "vault/events/task/uuid-2/1700000001-00000002.enc"
    );
    assert.equal(await git(repoDir, ["diff", "--cached", "--name-only"]), "notes.txt");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
});

test("syncWorkspaceRepo aborts rebase on pull conflict so repo is not left mid-rebase", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "perry-git-conflict-"));
  const originDir = path.join(root, "origin.git");
  const cloneA = path.join(root, "clone-a");
  const cloneB = path.join(root, "clone-b");
  try {
    await git(root, ["init", "--bare", "-b", "main", originDir]);
    await git(root, ["clone", originDir, cloneA]);
    await git(cloneA, ["config", "user.name", "Clone A"]);
    await git(cloneA, ["config", "user.email", "a@example.invalid"]);
    await git(cloneA, ["config", "commit.gpgsign", "false"]);

    await writeFile(path.join(cloneA, "shared.txt"), "line1\n", "utf8");
    await git(cloneA, ["add", "--", "shared.txt"]);
    await git(cloneA, ["commit", "-m", "seed shared"]);
    await git(cloneA, ["push", "-u", "origin", "main"]);

    await git(root, ["clone", originDir, cloneB]);
    await git(cloneB, ["config", "user.name", "Clone B"]);
    await git(cloneB, ["config", "user.email", "b@example.invalid"]);
    await git(cloneB, ["config", "commit.gpgsign", "false"]);

    // Conflicting edit from Clone A pushed to origin
    await writeFile(path.join(cloneA, "shared.txt"), "from-a\n", "utf8");
    await git(cloneA, ["add", "--", "shared.txt"]);
    await git(cloneA, ["commit", "-m", "update a"]);
    await git(cloneA, ["push"]);

    // Conflicting local commit + pending vault event in Clone B
    await writeFile(path.join(cloneB, "shared.txt"), "from-b\n", "utf8");
    await git(cloneB, ["add", "--", "shared.txt"]);
    await git(cloneB, ["commit", "-m", "update b"]);
    await writeVaultEvent(
      cloneB,
      "note",
      "uuid-conflict",
      "1700000003-cccc3333.enc",
      Buffer.from("vault-change")
    );

    await assert.rejects(() => syncWorkspaceRepo(cloneB));

    const rebaseMerge = path.resolve(
      cloneB,
      await git(cloneB, ["rev-parse", "--git-path", "rebase-merge"])
    );
    const rebaseApply = path.resolve(
      cloneB,
      await git(cloneB, ["rev-parse", "--git-path", "rebase-apply"])
    );
    await assert.rejects(() => access(rebaseMerge));
    await assert.rejects(() => access(rebaseApply));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("isGitWorkTree returns true for a git repo and false for a plain temp dir", async () => {
  const repoDir = await initTempRepo("perry-git-worktree-yes-");
  const plainDir = await mkdtemp(path.join(os.tmpdir(), "perry-git-worktree-no-"));
  try {
    assert.equal(await isGitWorkTree(repoDir), true);
    assert.equal(await isGitWorkTree(plainDir), false);
    assert.equal(await isGitWorkTree(path.join(plainDir, "missing")), false);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(plainDir, { recursive: true, force: true });
  }
});

test("commitVaultChanges falls back to Perry author only for missing user.name/user.email", async () => {
  const fakeHome = await mkdtemp(path.join(os.tmpdir(), "perry-git-empty-home-"));
  const repoUnset = await mkdtemp(path.join(os.tmpdir(), "perry-git-no-author-"));
  const repoPartial = await mkdtemp(path.join(os.tmpdir(), "perry-git-partial-author-"));
  const repoConfigured = await initTempRepo("perry-git-set-author-");

  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "HOME",
    "XDG_CONFIG_HOME",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_CONFIG_GLOBAL",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
  ];
  for (const key of envKeys) {
    savedEnv[key] = process.env[key];
  }

  try {
    process.env.HOME = fakeHome;
    process.env.XDG_CONFIG_HOME = path.join(fakeHome, ".config");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_CONFIG_GLOBAL = path.join(fakeHome, ".gitconfig");
    delete process.env.GIT_AUTHOR_NAME;
    delete process.env.GIT_AUTHOR_EMAIL;
    delete process.env.GIT_COMMITTER_NAME;
    delete process.env.GIT_COMMITTER_EMAIL;

    // 1. Both user.name and user.email unset -> uses Perry <perry@local>
    await git(repoUnset, ["init", "-b", "main"]);
    await git(repoUnset, ["config", "commit.gpgsign", "false"]);
    await writeVaultEvent(
      repoUnset,
      "task",
      "uuid-a",
      "1700000000-aaaa0001.enc",
      Buffer.from("unset")
    );
    const resUnset = await commitVaultChanges(repoUnset, new Date("2026-12-25T10:00:00Z"));
    assert.equal(resUnset.committed, true);
    assert.equal(await git(repoUnset, ["log", "-1", "--format=%an <%ae>"]), "Perry <perry@local>");

    // 2. Only user.name configured -> preserves user.name, falls back email to perry@local
    await git(repoPartial, ["init", "-b", "main"]);
    await git(repoPartial, ["config", "user.name", "Custom User"]);
    await git(repoPartial, ["config", "commit.gpgsign", "false"]);
    await writeVaultEvent(
      repoPartial,
      "task",
      "uuid-b",
      "1700000000-bbbb0001.enc",
      Buffer.from("partial")
    );
    const resPartial = await commitVaultChanges(repoPartial, new Date("2026-12-25T10:01:00Z"));
    assert.equal(resPartial.committed, true);
    assert.equal(
      await git(repoPartial, ["log", "-1", "--format=%an <%ae>"]),
      "Custom User <perry@local>"
    );

    // 3. Both configured -> preserves configured author verbatim
    await writeVaultEvent(
      repoConfigured,
      "task",
      "uuid-c",
      "1700000000-cccc0001.enc",
      Buffer.from("configured")
    );
    const resConfigured = await commitVaultChanges(
      repoConfigured,
      new Date("2026-12-25T10:02:00Z")
    );
    assert.equal(resConfigured.committed, true);
    assert.equal(
      await git(repoConfigured, ["log", "-1", "--format=%an <%ae>"]),
      "Perry Test <test@example.invalid>"
    );
  } finally {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    await rm(fakeHome, { recursive: true, force: true });
    await rm(repoUnset, { recursive: true, force: true });
    await rm(repoPartial, { recursive: true, force: true });
    await rm(repoConfigured, { recursive: true, force: true });
  }
});
