import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { StringDecoder } from "node:string_decoder";

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
};

export interface PromptSecretOptions {
  title: string;
  label: string;
  confirm?: boolean;
  preferWeb?: boolean;
  timeoutMs?: number;
  openBrowser?: (url: string) => void;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds maximum allowed size");
    this.name = "PayloadTooLargeError";
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function timingSafeMatch(expected: string, candidate: string | null | undefined): boolean {
  if (typeof candidate !== "string") return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (typeof hostHeader !== "string") return false;
  const host = hostHeader.trim().toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function isAllowedOrigin(originHeader: string | undefined, port: number): boolean {
  if (typeof originHeader !== "string") return false;
  const origin = originHeader.trim().toLowerCase();
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

function sendResponse(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string,
  onFinished?: () => void,
  extraHeaders?: Record<string, string>
): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...extraHeaders,
    "Content-Type": contentType,
  });
  if (onFinished) {
    res.end(body, onFinished);
  } else {
    res.end(body);
  }
}

function renderFormHtml(
  opts: PromptSecretOptions,
  token: string,
  errorMessage?: string
): string {
  const safeTitle = escapeHtml(opts.title);
  const safeLabel = escapeHtml(opts.label);
  const safeToken = escapeHtml(token);
  const errorBlock = errorMessage
    ? `<p class="error" role="alert">${escapeHtml(errorMessage)}</p>`
    : "";
  const confirmBlock = opts.confirm
    ? `<label for="confirm">Confirm ${safeLabel}</label>
       <input id="confirm" name="confirm" type="password" autocomplete="off" required />`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeTitle}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 420px; margin: 48px auto; padding: 0 20px; color: #111; background: #f8f9fb; }
    .card { background: #fff; border: 1px solid #d9dfe7; border-radius: 10px; padding: 24px; }
    h1 { font-size: 1.2rem; margin: 0 0 14px; }
    label { display: block; font-size: 0.9rem; margin: 12px 0 6px; font-weight: 600; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px; border: 1px solid #bcc6d4; border-radius: 6px; font-size: 1rem; }
    button { margin-top: 16px; width: 100%; padding: 10px 14px; border: 0; border-radius: 6px; background: #1a56db; color: #fff; font-size: 1rem; font-weight: 600; cursor: pointer; }
    .error { color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; padding: 8px 10px; font-size: 0.9rem; }
    .note { color: #4b5563; font-size: 0.82rem; margin-top: 12px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${safeTitle}</h1>
    ${errorBlock}
    <form method="POST" action="/submit" autocomplete="off">
      <input type="hidden" name="token" value="${safeToken}" />
      <label for="secret">${safeLabel}</label>
      <input id="secret" name="secret" type="password" autocomplete="off" autofocus required />
      ${confirmBlock}
      <button type="submit">Submit</button>
    </form>
    <p class="note">One-time local prompt. This server shuts down immediately after submission.</p>
  </main>
</body>
</html>`;
}

function readBoundedBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        cleanup();
        req.resume();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(err);
    };

    const onClose = (): void => {
      if (settled || req.readableEnded) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(new Error("Request aborted before completion"));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

function parseSingleFormField(params: URLSearchParams, field: string): string | null | "duplicate" {
  const values = params.getAll(field);
  if (values.length === 0) return null;
  if (values.length > 1) return "duplicate";
  return values[0];
}

function promptViaWeb(opts: PromptSecretOptions, timeoutMs: number): Promise<string> {
  const expectedToken = randomBytes(32).toString("hex");

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let listeningPort = 0;
    let timer: NodeJS.Timeout | undefined;

    const server = http.createServer((req, res) => {
      void handleRequest(req, res).catch((err) => {
        if (!res.headersSent && !res.destroyed) {
          sendResponse(
            res,
            500,
            "text/plain; charset=utf-8",
            "Internal Server Error",
            undefined,
            { Connection: "close" }
          );
        }
        fail(err instanceof Error ? err : new Error(String(err)));
      });
    });

    const forceCloseServer = (fn: () => void): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      server.closeAllConnections?.();
      server.close(() => fn());
    };

    const gracefulCloseServer = (fn: () => void): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      server.closeIdleConnections?.();
      const forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
      }, 200);
      forceTimer.unref?.();
      server.close(() => {
        clearTimeout(forceTimer);
        fn();
      });
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      forceCloseServer(() => reject(err));
    };

    async function handleRequest(
      req: http.IncomingMessage,
      res: http.ServerResponse
    ): Promise<void> {
      if (settled) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Prompt is closed");
        return;
      }
      if (!isAllowedHost(req.headers.host, listeningPort)) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }

      let url: URL;
      try {
        url = new URL(req.url ?? "/", `http://127.0.0.1:${listeningPort}`);
      } catch {
        sendResponse(res, 400, "text/plain; charset=utf-8", "Bad Request");
        return;
      }

      if (req.method === "GET") {
        if (url.pathname !== "/") {
          sendResponse(res, 404, "text/plain; charset=utf-8", "Not Found");
          return;
        }
        const tokens = url.searchParams.getAll("token");
        if (tokens.length !== 1 || !timingSafeMatch(expectedToken, tokens[0])) {
          sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
          return;
        }
        sendResponse(
          res,
          200,
          "text/html; charset=utf-8",
          renderFormHtml(opts, expectedToken)
        );
        return;
      }

      if (req.method !== "POST") {
        sendResponse(res, 405, "text/plain; charset=utf-8", "Method Not Allowed");
        return;
      }

      if (url.pathname !== "/" && url.pathname !== "/submit") {
        sendResponse(res, 404, "text/plain; charset=utf-8", "Not Found");
        return;
      }

      if (!isAllowedOrigin(req.headers.origin, listeningPort)) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }

      const rawContentType = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const isJson = rawContentType === "application/json";
      const isForm = rawContentType === "application/x-www-form-urlencoded";
      if (!isJson && !isForm) {
        sendResponse(res, 415, "text/plain; charset=utf-8", "Unsupported Media Type");
        return;
      }

      const queryTokens = url.searchParams.getAll("token");
      if (queryTokens.length > 1) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      const queryToken = queryTokens.length === 1 ? queryTokens[0] : null;
      if (queryToken !== null && !timingSafeMatch(expectedToken, queryToken)) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }

      let rawBody: string;
      try {
        rawBody = await readBoundedBody(req, MAX_BODY_BYTES);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendResponse(
            res,
            413,
            "text/plain; charset=utf-8",
            "Payload Too Large",
            undefined,
            { Connection: "close" }
          );
          return;
        }
        if (!res.destroyed) {
          sendResponse(res, 400, "text/plain; charset=utf-8", "Bad Request");
        }
        return;
      }

      let bodyToken: string | null = null;
      let secret: string | null = null;
      let confirm: string | null = null;

      if (isJson) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          sendResponse(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Expected JSON object" }));
          return;
        }
        const obj = parsed as Record<string, unknown>;
        if (obj.token !== undefined) {
          if (typeof obj.token !== "string") {
            sendResponse(res, 403, "application/json; charset=utf-8", JSON.stringify({ error: "Forbidden" }));
            return;
          }
          bodyToken = obj.token;
        }
        secret = typeof obj.secret === "string" ? obj.secret : null;
        confirm = typeof obj.confirm === "string" ? obj.confirm : null;
      } else {
        const params = new URLSearchParams(rawBody);
        const tokenField = parseSingleFormField(params, "token");
        if (tokenField === "duplicate") {
          sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
          return;
        }
        bodyToken = tokenField;
        const secretField = parseSingleFormField(params, "secret");
        const confirmField = parseSingleFormField(params, "confirm");
        if (secretField === "duplicate" || confirmField === "duplicate") {
          sendResponse(
            res,
            400,
            "text/html; charset=utf-8",
            renderFormHtml(opts, expectedToken, "Invalid form submission.")
          );
          return;
        }
        secret = secretField;
        confirm = confirmField;
      }

      if (queryToken === null && bodyToken === null) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }
      if (bodyToken !== null && !timingSafeMatch(expectedToken, bodyToken)) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Forbidden");
        return;
      }

      const rejectValidation = (message: string): void => {
        if (isJson) {
          sendResponse(
            res,
            400,
            "application/json; charset=utf-8",
            JSON.stringify({ error: message })
          );
        } else {
          sendResponse(
            res,
            400,
            "text/html; charset=utf-8",
            renderFormHtml(opts, expectedToken, message)
          );
        }
      };

      if (secret === null || secret.trim().length === 0) {
        rejectValidation("Secret cannot be empty.");
        return;
      }
      if (opts.confirm && confirm !== secret) {
        rejectValidation("Confirmation does not match.");
        return;
      }

      if (settled) {
        sendResponse(res, 403, "text/plain; charset=utf-8", "Prompt is closed");
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }

      const acceptedSecret = secret;
      let finished = false;
      const finalize = (): void => {
        if (finished) return;
        finished = true;
        gracefulCloseServer(() => resolve(acceptedSecret));
      };

      res.on("close", finalize);
      if (isJson) {
        sendResponse(
          res,
          200,
          "application/json; charset=utf-8",
          JSON.stringify({ ok: true }),
          finalize,
          { Connection: "close" }
        );
      } else {
        sendResponse(
          res,
          200,
          "text/html; charset=utf-8",
          `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Received</title></head><body><p>Received. You may close this window.</p></body></html>`,
          finalize,
          { Connection: "close" }
        );
      }
    }

    server.on("error", (err) => {
      fail(err);
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        fail(new Error("Failed to bind ephemeral loopback server"));
        return;
      }
      listeningPort = addr.port;
      timer = setTimeout(() => {
        fail(new Error("Out-of-band secret prompt timed out"));
      }, timeoutMs);

      const promptUrl = `http://127.0.0.1:${listeningPort}/?token=${expectedToken}`;
      if (opts.openBrowser) {
        try {
          opts.openBrowser(promptUrl);
        } catch {
          process.stderr.write(`Open this one-time local prompt URL: ${promptUrl}\n`);
        }
      } else {
        process.stderr.write(`Open this one-time local prompt URL: ${promptUrl}\n`);
      }
    });
  });
}

export interface MaskedLineIo {
  input: NodeJS.ReadableStream & {
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => unknown;
  };
  output: NodeJS.WritableStream;
}

type EscapeState = "none" | "esc" | "csi" | "ss3";

export function readMaskedLine(
  promptText: string,
  timeoutMs: number,
  io?: MaskedLineIo
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const stdin = io?.input ?? process.stdin;
    const stderr = io?.output ?? process.stderr;
    const wasRaw = Boolean(stdin.isRaw);
    const decoder = new StringDecoder("utf8");
    let value = "";
    let done = false;
    let escState: EscapeState = "none";

    const timer = setTimeout(() => {
      cleanup();
      stderr.write("\n");
      reject(new Error("Out-of-band secret prompt timed out"));
    }, timeoutMs);

    const cleanup = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("close", onClose);
      stdin.off("error", onError);
      if (typeof stdin.setRawMode === "function") {
        stdin.setRawMode(wasRaw);
      }
      stdin.pause();
    };

    const finish = (err?: Error): void => {
      if (done) return;
      cleanup();
      stderr.write("\n");
      if (err) {
        reject(err);
      } else {
        resolve(value);
      }
    };

    const onEnd = (): void => {
      finish();
    };

    const onClose = (): void => {
      finish(new Error("Secret input stream closed"));
    };

    const onError = (err: Error): void => {
      finish(err instanceof Error ? err : new Error(String(err)));
    };

    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      for (const ch of text) {
        if (done) return;
        if (escState === "esc") {
          if (ch === "[") {
            escState = "csi";
          } else if (ch === "O") {
            escState = "ss3";
          } else {
            escState = "none";
          }
          continue;
        }
        if (escState === "csi") {
          const code = ch.charCodeAt(0);
          if (code >= 0x40 && code <= 0x7e) {
            escState = "none";
          }
          continue;
        }
        if (escState === "ss3") {
          escState = "none";
          continue;
        }
        if (ch === "\x1b") {
          escState = "esc";
          continue;
        }
        if (ch === "\x03") {
          finish(new Error("Secret prompt cancelled"));
          return;
        }
        if (ch === "\r" || ch === "\n" || ch === "\x04") {
          finish();
          return;
        }
        if (ch === "\x7f" || ch === "\b") {
          const chars = Array.from(value);
          chars.pop();
          value = chars.join("");
          continue;
        }
        if (ch >= " ") {
          value += ch;
        }
      }
    };

    stderr.write(promptText);
    if (typeof stdin.setRawMode === "function") {
      stdin.setRawMode(true);
    }
    stdin.resume();
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("close", onClose);
    stdin.on("error", onError);
  });
}

async function promptViaTty(opts: PromptSecretOptions, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  process.stderr.write(`${opts.title}\n`);
  const secret = await readMaskedLine(`${opts.label}: `, timeoutMs);
  if (secret.trim().length === 0) {
    throw new Error("Secret cannot be empty");
  }
  if (opts.confirm) {
    const remaining = Math.max(1, deadline - Date.now());
    const confirmation = await readMaskedLine(`Confirm ${opts.label}: `, remaining);
    if (confirmation !== secret) {
      throw new Error("Confirmation does not match");
    }
  }
  return secret;
}

export async function promptSecretOutOfBand(
  opts: PromptSecretOptions
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("timeoutMs must be a positive finite number");
  }

  if (process.stdin.isTTY && !opts.preferWeb) {
    return promptViaTty(opts, timeoutMs);
  }
  return promptViaWeb(opts, timeoutMs);
}
