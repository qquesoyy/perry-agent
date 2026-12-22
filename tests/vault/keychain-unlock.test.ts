import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, stat, symlink, writeFile, chmod } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import {
  resolveMasterKey,
  createPlatformKeychain,
  splitCommandArgs,
  type KeychainBackend,
} from "../../src/vault/keychain.js";
import {
  defaultUnlockSocketPath,
  startUnlockAgent,
  queryUnlockAgent,
} from "../../src/vault/unlock-agent.js";

function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeMockKeychain(
  value: string | null,
  available = true
): KeychainBackend & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async isAvailable() {
      calls.push("isAvailable");
      return available;
    },
    async get() {
      calls.push("get");
      return value;
    },
    async set(key: string) {
      calls.push(`set:${key.slice(0, 9)}`);
      value = key;
    },
    async delete() {
      calls.push("delete");
      value = null;
    },
  };
}

function makeNodePrintCmd(output: string): string {
  return `"${process.execPath}" -e 'process.stdout.write(${JSON.stringify(output)})'`;
}

test("resolveMasterKey follows strict priority: env > unlock-agent > keychain > key-cmd", async () => {
  const dir = await makeTempDir("perry-keychain-");
  const socketPath = path.join(dir, "agent", "unlock.sock");
  const envKey = generateMasterKey();
  const agentKey = generateMasterKey();
  const keychainKey = generateMasterKey();
  const cmdKey = generateMasterKey();
  const agent = await startUnlockAgent(agentKey, { socketPath, ttlMs: 10_000 });
  const keychain = makeMockKeychain(keychainKey);

  try {
    // 1. env wins over unlock-agent, keychain, and key-cmd
    const fromEnv = await resolveMasterKey({
      env: {
        PERRY_VAULT_KEY: envKey,
        PERRY_AGENT_KEY_CMD: makeNodePrintCmd(cmdKey),
      },
      socketPath,
      keychain,
    });
    assert.equal(fromEnv.source, "env");
    assert.deepEqual(fromEnv.key, parseMasterKey(envKey));
    assert.equal(keychain.calls.length, 0);

    // 2. unlock-agent wins over keychain and key-cmd
    const fromAgent = await resolveMasterKey({
      env: { PERRY_AGENT_KEY_CMD: makeNodePrintCmd(cmdKey) },
      socketPath,
      keychain,
    });
    assert.equal(fromAgent.source, "unlock-agent");
    assert.deepEqual(fromAgent.key, parseMasterKey(agentKey));
    assert.equal(keychain.calls.length, 0);

    // 3. keychain wins over key-cmd when agent socket is absent
    const missingSocket = path.join(dir, "missing.sock");
    const fromKeychain = await resolveMasterKey({
      env: { PERRY_AGENT_KEY_CMD: makeNodePrintCmd(cmdKey) },
      socketPath: missingSocket,
      keychain,
    });
    assert.equal(fromKeychain.source, "keychain");
    assert.deepEqual(fromKeychain.key, parseMasterKey(keychainKey));
    assert.deepEqual(keychain.calls, ["isAvailable", "get"]);

    // 4. key-cmd is used when env, agent, and keychain are absent (trims trailing newline)
    const emptyKeychain = makeMockKeychain(null);
    const fromCmd = await resolveMasterKey({
      env: { PERRY_AGENT_KEY_CMD: makeNodePrintCmd(`${cmdKey}\n`) },
      socketPath: missingSocket,
      keychain: emptyKeychain,
    });
    assert.equal(fromCmd.source, "key-cmd");
    assert.deepEqual(fromCmd.key, parseMasterKey(cmdKey));

    // 5. unavailable keychain falls through to key-cmd
    const unavailableKeychain = makeMockKeychain(keychainKey, false);
    const fromCmdFallback = await resolveMasterKey({
      env: { PERRY_AGENT_KEY_CMD: makeNodePrintCmd(cmdKey) },
      socketPath: missingSocket,
      keychain: unavailableKeychain,
    });
    assert.equal(fromCmdFallback.source, "key-cmd");
    assert.deepEqual(unavailableKeychain.calls, ["isAvailable"]);
  } finally {
    await agent.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveMasterKey throws actionable error when no key source is configured", async () => {
  const dir = await makeTempDir("perry-keychain-empty-");
  try {
    await assert.rejects(
      () =>
        resolveMasterKey({
          env: {},
          socketPath: path.join(dir, "none.sock"),
          keychain: makeMockKeychain(null),
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /PERRY_VAULT_KEY/);
        assert.match(err.message, /unlock/i);
        assert.match(err.message, /keychain/i);
        assert.match(err.message, /PERRY_AGENT_KEY_CMD/);
        return true;
      }
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveMasterKey validates keys strictly and never leaks secrets or runs a shell", async () => {
  const dir = await makeTempDir("perry-keychain-sec-");
  const missingSocket = path.join(dir, "none.sock");
  const markerFile = path.join(dir, "pwned");
  const fakeSecret = "perry_v1_INVALID_SECRET_VALUE_SHOULD_NOT_LEAK";

  try {
    // Invalid env key fails without falling through to keychain or leaking value
    await assert.rejects(
      () =>
        resolveMasterKey({
          env: { PERRY_VAULT_KEY: fakeSecret },
          socketPath: missingSocket,
          keychain: makeMockKeychain(generateMasterKey()),
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(fakeSecret), false);
        assert.match(err.message, /PERRY_VAULT_KEY/);
        return true;
      }
    );

    // Invalid keychain key fails without leaking value
    await assert.rejects(
      () =>
        resolveMasterKey({
          env: {},
          socketPath: missingSocket,
          keychain: makeMockKeychain(fakeSecret),
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(fakeSecret), false);
        assert.match(err.message, /keychain/i);
        return true;
      }
    );

    // PERRY_AGENT_KEY_CMD failure must not leak stdout/stderr secrets
    const failingCmd = `"${process.execPath}" -e 'process.stdout.write(${JSON.stringify(fakeSecret)}); process.stderr.write(${JSON.stringify(fakeSecret)}); process.exit(2)'`;
    await assert.rejects(
      () =>
        resolveMasterKey({
          env: { PERRY_AGENT_KEY_CMD: failingCmd },
          socketPath: missingSocket,
          keychain: makeMockKeychain(null),
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(fakeSecret), false);
        assert.match(err.message, /PERRY_AGENT_KEY_CMD/);
        return true;
      }
    );

    // PERRY_AGENT_KEY_CMD uses execFile (never shell): shell operators are passed literally
    const injectionCmd = `"${process.execPath}" -e "process.exit(0)" ; touch "${markerFile}"`;
    await assert.rejects(() =>
      resolveMasterKey({
        env: { PERRY_AGENT_KEY_CMD: injectionCmd },
        socketPath: missingSocket,
        keychain: makeMockKeychain(null),
      })
    );
    await assert.rejects(() => stat(markerFile));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createPlatformKeychain returns KeychainBackend and handles unsupported platforms", async () => {
  const current = createPlatformKeychain();
  assert.equal(typeof current.get, "function");
  assert.equal(typeof current.set, "function");
  assert.equal(typeof current.delete, "function");
  assert.equal(typeof current.isAvailable, "function");

  const unsupported = createPlatformKeychain("freebsd");
  assert.equal(await unsupported.isAvailable(), false);
  assert.equal(await unsupported.get(), null);
  await assert.rejects(() => unsupported.set(generateMasterKey()));
  await assert.rejects(() => unsupported.delete());
});

test("RAM unlock agent serves key over 0600 socket, writes no key files, and expires after TTL", async () => {
  const dir = await makeTempDir("perry-unlock-");
  const agentDir = path.join(dir, "runtime");
  const socketPath = path.join(agentDir, "unlock.sock");
  const masterKey = generateMasterKey();

  try {
    // Rejects invalid key before touching disk
    await assert.rejects(() => startUnlockAgent("not-a-key", { socketPath }));
    await assert.rejects(() => stat(socketPath));

    const agent = await startUnlockAgent(masterKey, { socketPath, ttlMs: 150 });
    assert.equal(agent.socketPath, socketPath);

    if (process.platform !== "win32") {
      const sockStat = await stat(socketPath);
      assert.equal(sockStat.mode & 0o777, 0o600);
      const dirStat = await stat(agentDir);
      assert.equal(dirStat.mode & 0o777, 0o700);
    }

    // Zero regular key files written to disk
    const entries = await readdir(agentDir);
    assert.deepEqual(entries, ["unlock.sock"]);

    // Returns exact master key while alive
    assert.equal(await queryUnlockAgent(socketPath), masterKey);

    // Wait for TTL expiry and verify cleanup
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(await queryUnlockAgent(socketPath), null);
    await assert.rejects(() => stat(socketPath));

    // close() is idempotent even after TTL expiry
    await agent.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unlock agent rejects active duplicate socket and regular file, cleans stale socket", async () => {
  const dir = await makeTempDir("perry-unlock-edge-");
  const socketPath = path.join(dir, "unlock.sock");
  const regularFile = path.join(dir, "not-a-socket");
  const masterKey = generateMasterKey();

  try {
    // Non-existent socket returns null
    assert.equal(await queryUnlockAgent(path.join(dir, "missing.sock")), null);

    // Regular file is never unlinked or overwritten
    await writeFile(regularFile, "keep me", "utf8");
    await assert.rejects(() => startUnlockAgent(masterKey, { socketPath: regularFile }));
    assert.equal((await stat(regularFile)).isFile(), true);

    // Create a stale socket by closing a raw server without unlinking
    const staleServer = net.createServer();
    await new Promise<void>((resolve) => staleServer.listen(socketPath, resolve));
    const serverHandle = staleServer as net.Server & { _handle?: { close?: () => void } };
    serverHandle._handle?.close?.();
    await chmod(socketPath, 0o600).catch(() => {});

    // Starting unlock agent cleans up the stale socket and succeeds
    const agent = await startUnlockAgent(masterKey, { socketPath, ttlMs: 10_000 });
    assert.equal(await queryUnlockAgent(socketPath), masterKey);

    // Second agent on same active socket is rejected
    await assert.rejects(() => startUnlockAgent(masterKey, { socketPath }));

    await agent.close();
    assert.equal(await queryUnlockAgent(socketPath), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unlock agent validates parent directory permissions and ignores relative XDG_RUNTIME_DIR", async () => {
  const dir = await makeTempDir("perry-unlock-dir-");
  const masterKey = generateMasterKey();
  try {
    if (process.platform !== "win32") {
      // Relative XDG_RUNTIME_DIR must be ignored so sockets never land in the repo cwd
      const fromRelative = defaultUnlockSocketPath({ XDG_RUNTIME_DIR: "relative/runtime" });
      assert.equal(path.isAbsolute(fromRelative), true);
      assert.equal(fromRelative.includes("relative"), false);
      assert.equal(
        defaultUnlockSocketPath({ XDG_RUNTIME_DIR: "/run/user/1000" }),
        path.join("/run/user/1000", "perry-agent", "unlock.sock")
      );

      // Existing group/world-accessible parent dir must be rejected without chmod-ing it
      const openDir = path.join(dir, "open");
      await mkdir(openDir, { mode: 0o755 });
      await chmod(openDir, 0o755);
      await assert.rejects(() =>
        startUnlockAgent(masterKey, { socketPath: path.join(openDir, "unlock.sock") })
      );
      assert.equal((await stat(openDir)).mode & 0o777, 0o755);

      // Symlink parent dir must be rejected
      const realDir = path.join(dir, "real");
      await mkdir(realDir, { mode: 0o700 });
      const linkDir = path.join(dir, "link");
      await symlink(realDir, linkDir);
      await assert.rejects(() =>
        startUnlockAgent(masterKey, { socketPath: path.join(linkDir, "unlock.sock") })
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("splitCommandArgs preserves unquoted and quoted Windows backslashes on win32", () => {
  assert.deepEqual(splitCommandArgs("C:\\Tools\\get-key.cmd --flag", "win32"), [
    "C:\\Tools\\get-key.cmd",
    "--flag",
  ]);
  assert.deepEqual(splitCommandArgs('"C:\\Program Files\\Perry\\key.cmd" --flag', "win32"), [
    "C:\\Program Files\\Perry\\key.cmd",
    "--flag",
  ]);
  assert.deepEqual(splitCommandArgs("/usr/bin/tool foo\\ bar", "linux"), [
    "/usr/bin/tool",
    "foo bar",
  ]);
});

test("createPlatformKeychain honors passed env and startUnlockAgent enforces max TTL", async () => {
  const dir = await makeTempDir("perry-keychain-env-");
  try {
    const fakeBinDir = path.join(dir, "bin");
    await mkdir(fakeBinDir, { recursive: true });
    const fakeTool = path.join(fakeBinDir, "secret-tool");
    await writeFile(fakeTool, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const linuxWithCustomPath = createPlatformKeychain("linux", { PATH: fakeBinDir });
    assert.equal(await linuxWithCustomPath.isAvailable(), true);
    const linuxWithEmptyPath = createPlatformKeychain("linux", { PATH: "" });
    assert.equal(await linuxWithEmptyPath.isAvailable(), false);

    await assert.rejects(
      () =>
        startUnlockAgent(generateMasterKey(), {
          socketPath: path.join(dir, "unlock.sock"),
          ttlMs: 2_147_483_648,
        }),
      /maximum/i
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
