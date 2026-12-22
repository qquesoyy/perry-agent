import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { KEY_PREFIX, parseMasterKey } from "./crypto.js";

const DEFAULT_TTL_MS = 8 * 60 * 60 * 1000;
const MAX_TTL_MS = 2_147_483_647;
const REQUEST_TIMEOUT_MS = 500;
const PROBE_TIMEOUT_MS = 200;
const MAX_REQUEST_BYTES = 64;
const MAX_RESPONSE_BYTES = 256;

export interface UnlockAgentHandle {
  socketPath: string;
  close(): Promise<void>;
}

function isNamedPipe(socketPath: string): boolean {
  return socketPath.startsWith("\\\\.\\pipe\\");
}

function isErrno(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as NodeJS.ErrnoException).code === code
  );
}

export function defaultUnlockSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") {
    const user = (env.USERNAME || "user").replace(/[^A-Za-z0-9_-]/g, "_");
    return `\\\\.\\pipe\\perry-agent-unlock-${user}`;
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  if (
    env.XDG_RUNTIME_DIR &&
    env.XDG_RUNTIME_DIR.length > 0 &&
    path.isAbsolute(env.XDG_RUNTIME_DIR)
  ) {
    return path.join(env.XDG_RUNTIME_DIR, "perry-agent", "unlock.sock");
  }
  return path.join(os.tmpdir(), `perry-agent-${uid}`, "unlock.sock");
}

function canConnect(socketPath: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection(socketPath);
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function prepareSocketPath(socketPath: string): Promise<void> {
  if (isNamedPipe(socketPath)) return;

  const parentDir = path.dirname(socketPath);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });
  const parentStat = await lstat(parentDir);
  if (!parentStat.isDirectory()) {
    throw new Error(`Unlock agent socket parent path is not a real directory: ${parentDir}`);
  }
  if (typeof process.getuid === "function" && parentStat.uid !== process.getuid()) {
    throw new Error(`Unlock agent socket parent directory is not owned by current user: ${parentDir}`);
  }
  if (process.platform !== "win32" && (parentStat.mode & 0o077) !== 0) {
    throw new Error(
      `Unlock agent socket parent directory must not be accessible to group/others: ${parentDir}`
    );
  }

  let existing;
  try {
    existing = await lstat(socketPath);
  } catch (err) {
    if (isErrno(err, "ENOENT")) return;
    throw err;
  }

  if (!existing.isSocket()) {
    throw new Error(`Refusing to overwrite non-socket path: ${socketPath}`);
  }
  if (await canConnect(socketPath, PROBE_TIMEOUT_MS)) {
    throw new Error(`Unlock agent is already listening on ${socketPath}`);
  }
  await unlink(socketPath);
}

export async function startUnlockAgent(
  masterKey: string,
  opts?: { socketPath?: string; ttlMs?: number; onClose?: () => void }
): Promise<UnlockAgentHandle> {
  let keyBuf: Buffer | null = parseMasterKey(masterKey);
  const ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    keyBuf.fill(0);
    throw new Error("Unlock agent TTL must be a positive finite number of milliseconds");
  }
  if (ttlMs > MAX_TTL_MS) {
    keyBuf.fill(0);
    throw new Error(
      `Unlock agent TTL exceeds maximum supported timer delay (${MAX_TTL_MS} ms)`
    );
  }

  const socketPath = opts?.socketPath ?? defaultUnlockSocketPath();
  try {
    await prepareSocketPath(socketPath);
  } catch (err) {
    keyBuf.fill(0);
    throw err;
  }

  const clients = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    clients.add(socket);
    let requestBuf = "";
    let responded = false;

    const respondOnce = (payload?: string): void => {
      if (responded) return;
      responded = true;
      if (payload !== undefined) {
        socket.end(payload);
      } else {
        socket.end();
      }
    };

    socket.setTimeout(REQUEST_TIMEOUT_MS, () => {
      socket.destroy();
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      clients.delete(socket);
    });
    socket.on("data", (chunk: Buffer) => {
      if (responded) return;
      requestBuf += chunk.toString("utf8");
      if (Buffer.byteLength(requestBuf, "utf8") > MAX_REQUEST_BYTES) {
        socket.destroy();
        return;
      }
      const newlineIdx = requestBuf.indexOf("\n");
      if (newlineIdx !== -1) {
        const cmd = requestBuf.slice(0, newlineIdx).trim();
        if (cmd === "GET" && keyBuf !== null) {
          respondOnce(`${KEY_PREFIX}${keyBuf.toString("base64url")}\n`);
        } else {
          respondOnce();
        }
      }
    });
    socket.on("end", () => {
      if (responded) return;
      if (requestBuf.trim() === "GET" && keyBuf !== null) {
        respondOnce(`${KEY_PREFIX}${keyBuf.toString("base64url")}\n`);
      } else {
        respondOnce();
      }
    });
  });

  let closePromise: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;
  let didListen = false;

  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    closePromise = (async () => {
      try {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (keyBuf !== null) {
          keyBuf.fill(0);
          keyBuf = null;
        }
        for (const client of clients) {
          client.destroy();
        }
        clients.clear();
        if (didListen) {
          didListen = false;
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
          });
          if (!isNamedPipe(socketPath)) {
            await unlink(socketPath).catch((err: unknown) => {
              if (!isErrno(err, "ENOENT")) throw err;
            });
          }
        }
      } finally {
        opts?.onClose?.();
      }
    })();
    return closePromise;
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once("error", onError);
      server.listen(socketPath, () => {
        server.removeListener("error", onError);
        didListen = true;
        resolve();
      });
    });

    if (!isNamedPipe(socketPath)) {
      await chmod(socketPath, 0o600);
    }
  } catch (err) {
    await close().catch(() => {});
    throw err;
  }

  timer = setTimeout(() => {
    void close().catch(() => {});
  }, ttlMs);
  timer.unref();

  return { socketPath, close };
}

export function queryUnlockAgent(
  socketPath: string,
  opts?: { timeoutMs?: number }
): Promise<string | null> {
  if (!socketPath) return Promise.resolve(null);
  const timeoutMs = opts?.timeoutMs ?? REQUEST_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    let responseBuf = "";

    const socket = net.createConnection(socketPath);
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };

    socket.setTimeout(timeoutMs, () => finish(null));
    socket.once("error", () => finish(null));
    socket.once("connect", () => {
      socket.write("GET\n");
    });
    socket.on("data", (chunk: Buffer) => {
      responseBuf += chunk.toString("utf8");
      if (Buffer.byteLength(responseBuf, "utf8") > MAX_RESPONSE_BYTES) {
        finish(null);
        return;
      }
      const newlineIdx = responseBuf.indexOf("\n");
      if (newlineIdx !== -1) {
        const line = responseBuf.slice(0, newlineIdx).trim();
        finish(line.length > 0 ? line : null);
      }
    });
    socket.once("end", () => {
      const trimmed = responseBuf.trim();
      finish(trimmed.length > 0 ? trimmed : null);
    });
  });
}
