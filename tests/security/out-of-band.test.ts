import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { PassThrough } from "node:stream";
import {
  promptSecretOutOfBand,
  readMaskedLine,
} from "../../src/security/out-of-band.js";

interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendRawRequest(opts: {
  port: number;
  path: string;
  method: "GET" | "POST" | "PUT";
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        path: opts.path,
        method: opts.method,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

function parsePromptUrl(rawUrl: string): { port: number; token: string; url: URL } {
  const url = new URL(rawUrl);
  assert.equal(url.protocol, "http:");
  assert.equal(url.hostname, "127.0.0.1");
  const port = Number(url.port);
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const token = url.searchParams.get("token") ?? "";
  assert.match(token, /^[0-9a-f]{64}$/);
  return { port, token, url };
}

test("ephemeral web prompt enforces loopback Host/Origin, one-time token, XSS escaping, retry on 400, and immediate shutdown", async () => {
  let capturedUrl = "";
  const promptPromise = promptSecretOutOfBand({
    title: "Export <script>alert(1)</script> Archive",
    label: "Passphrase <b>required</b>",
    confirm: true,
    preferWeb: true,
    timeoutMs: 10_000,
    openBrowser: (url) => {
      capturedUrl = url;
    },
  });

  // Wait a microtask/tick for server listen callback
  while (!capturedUrl) {
    await new Promise((r) => setTimeout(r, 5));
  }

  const { port, token } = parsePromptUrl(capturedUrl);
  const loopbackOrigin = `http://127.0.0.1:${port}`;

  // Wrong token on GET -> 403
  const badTokenGet = await sendRawRequest({
    port,
    path: `/?token=${"0".repeat(64)}`,
    method: "GET",
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(badTokenGet.status, 403);

  // Wrong Host header on GET -> 403
  const badHostGet = await sendRawRequest({
    port,
    path: `/?token=${token}`,
    method: "GET",
    headers: { Host: `evil.example:${port}` },
  });
  assert.equal(badHostGet.status, 403);

  // Valid GET -> 200 with HTML-escaped title and label
  const okGet = await sendRawRequest({
    port,
    path: `/?token=${token}`,
    method: "GET",
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(okGet.status, 200);
  assert.match(okGet.headers["content-type"] ?? "", /^text\/html/i);
  assert.equal(okGet.headers["cache-control"], "no-store");
  assert.equal(okGet.headers["x-frame-options"], "DENY");
  assert.equal(okGet.headers["x-content-type-options"], "nosniff");
  assert.equal(okGet.headers["referrer-policy"], "no-referrer");
  assert.match(String(okGet.headers["content-security-policy"] ?? ""), /default-src 'none'/);
  assert.match(String(okGet.headers["content-security-policy"] ?? ""), /form-action 'self'/);
  assert.ok(!okGet.body.includes("<script>alert(1)</script>"));
  assert.ok(okGet.body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!okGet.body.includes("<b>required</b>"));
  assert.ok(okGet.body.includes("&lt;b&gt;required&lt;/b&gt;"));

  // Cross-origin POST -> 403
  const crossOriginPost = await sendRawRequest({
    port,
    path: `/submit?token=${token}`,
    method: "POST",
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: "https://evil.example",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      token,
      secret: "correct-horse",
      confirm: "correct-horse",
    }).toString(),
  });
  assert.equal(crossOriginPost.status, 403);

  // Missing Origin POST -> 403
  const missingOriginPost = await sendRawRequest({
    port,
    path: `/submit?token=${token}`,
    method: "POST",
    headers: {
      Host: `127.0.0.1:${port}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      token,
      secret: "correct-horse",
      confirm: "correct-horse",
    }).toString(),
  });
  assert.equal(missingOriginPost.status, 403);

  // Wrong token POST -> 403
  const badTokenPost = await sendRawRequest({
    port,
    path: `/submit?token=${"a".repeat(64)}`,
    method: "POST",
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: loopbackOrigin,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      secret: "correct-horse",
      confirm: "correct-horse",
    }).toString(),
  });
  assert.equal(badTokenPost.status, 403);

  // Unsupported content-type -> 415
  const badContentType = await sendRawRequest({
    port,
    path: `/submit?token=${token}`,
    method: "POST",
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: loopbackOrigin,
      "Content-Type": "text/plain",
    },
    body: "secret=correct-horse",
  });
  assert.equal(badContentType.status, 415);

  // Oversized body (>16KB) -> 413
  const hugeBody = `secret=${"x".repeat(20_000)}`;
  const oversizedPost = await sendRawRequest({
    port,
    path: `/submit?token=${token}`,
    method: "POST",
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: loopbackOrigin,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: hugeBody,
  });
  assert.equal(oversizedPost.status, 413);
  assert.equal(oversizedPost.headers.connection, "close");

  // Empty secret -> 400, token NOT burned
  const emptyPost = await sendRawRequest({
    port,
    path: `/submit?token=${token}`,
    method: "POST",
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: loopbackOrigin,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ token, secret: "", confirm: "" }).toString(),
  });
  assert.equal(emptyPost.status, 400);

  // Mismatched confirmation -> 400, token NOT burned
  const mismatchPost = await sendRawRequest({
    port,
    path: `/submit?token=${token}`,
    method: "POST",
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: loopbackOrigin,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      token,
      secret: "alpha-beta",
      confirm: "alpha-gamma",
    }).toString(),
  });
  assert.equal(mismatchPost.status, 400);

  // Valid form POST with matching loopback Origin -> 200 and resolves secret
  const validPost = await sendRawRequest({
    port,
    path: `/submit`,
    method: "POST",
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: loopbackOrigin,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      token,
      secret: "my-super-secret-passphrase",
      confirm: "my-super-secret-passphrase",
    }).toString(),
  });
  assert.equal(validPost.status, 200);
  assert.equal(validPost.headers.connection, "close");
  assert.equal(validPost.headers["cache-control"], "no-store");
  assert.equal(validPost.headers["x-frame-options"], "DENY");
  assert.equal(validPost.headers["x-content-type-options"], "nosniff");
  assert.equal(validPost.headers["referrer-policy"], "no-referrer");
  assert.ok(validPost.headers["content-security-policy"]);

  const secret = await promptPromise;
  assert.equal(secret, "my-super-secret-passphrase");

  // Second request after shutdown must fail/refuse
  await assert.rejects(
    sendRawRequest({
      port,
      path: `/?token=${token}`,
      method: "GET",
      headers: { Host: `127.0.0.1:${port}` },
    })
  );
});

test("ephemeral web prompt accepts valid JSON POST with localhost loopback Origin", async () => {
  let capturedUrl = "";
  const promptPromise = promptSecretOutOfBand({
    title: "Unlock",
    label: "Secret",
    preferWeb: true,
    timeoutMs: 10_000,
    openBrowser: (url) => {
      capturedUrl = url;
    },
  });

  while (!capturedUrl) {
    await new Promise((r) => setTimeout(r, 5));
  }

  const { port, token } = parsePromptUrl(capturedUrl);

  const res = await sendRawRequest({
    port,
    path: `/?token=${token}`,
    method: "POST",
    headers: {
      Host: `localhost:${port}`,
      Origin: `http://localhost:${port}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ secret: "json-secret-value" }),
  });
  assert.equal(res.status, 200);
  assert.equal(await promptPromise, "json-secret-value");
});

test("ephemeral web prompt auto-closes and rejects on timeout", async () => {
  let capturedUrl = "";
  const promptPromise = promptSecretOutOfBand({
    title: "Timeout Test",
    label: "Secret",
    preferWeb: true,
    timeoutMs: 80,
    openBrowser: (url) => {
      capturedUrl = url;
    },
  });

  while (!capturedUrl) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const { port, token } = parsePromptUrl(capturedUrl);

  await assert.rejects(promptPromise, /timed out/i);

  await assert.rejects(
    sendRawRequest({
      port,
      path: `/?token=${token}`,
      method: "GET",
      headers: { Host: `127.0.0.1:${port}` },
    })
  );
});

test("promptSecretOutOfBand validates timeoutMs", async () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      promptSecretOutOfBand({
        title: "Bad timeout",
        label: "Secret",
        preferWeb: true,
        timeoutMs: bad,
      }),
      /timeoutMs/i
    );
  }
});

test("ephemeral web prompt rejects duplicate/conflicting/non-string tokens and returns 404/405", async () => {
  let capturedUrl = "";
  const promptPromise = promptSecretOutOfBand({
    title: "Edge Cases",
    label: "Secret",
    preferWeb: true,
    timeoutMs: 10_000,
    openBrowser: (url) => {
      capturedUrl = url;
    },
  });

  while (!capturedUrl) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const { port, token } = parsePromptUrl(capturedUrl);
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;

  // 404 for unknown GET / POST routes
  const getFavicon = await sendRawRequest({
    port,
    path: "/favicon.ico",
    method: "GET",
    headers: { Host: host },
  });
  assert.equal(getFavicon.status, 404);

  const postUnknown = await sendRawRequest({
    port,
    path: "/other",
    method: "POST",
    headers: { Host: host, Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token, secret: "abc" }),
  });
  assert.equal(postUnknown.status, 404);

  // 405 for unsupported method
  const putRes = await sendRawRequest({
    port,
    path: `/?token=${token}`,
    method: "PUT",
    headers: { Host: host },
  });
  assert.equal(putRes.status, 405);

  // Duplicate query token on GET -> 403
  const dupQueryGet = await sendRawRequest({
    port,
    path: `/?token=${token}&token=${"b".repeat(64)}`,
    method: "GET",
    headers: { Host: host },
  });
  assert.equal(dupQueryGet.status, 403);

  // Duplicate query token on POST -> 403
  const dupQueryPost = await sendRawRequest({
    port,
    path: `/submit?token=${token}&token=${token}`,
    method: "POST",
    headers: { Host: host, Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ secret: "abc" }),
  });
  assert.equal(dupQueryPost.status, 403);

  // Duplicate form token -> 403
  const dupFormToken = await sendRawRequest({
    port,
    path: "/submit",
    method: "POST",
    headers: {
      Host: host,
      Origin: origin,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: `token=${token}&token=${"c".repeat(64)}&secret=abc`,
  });
  assert.equal(dupFormToken.status, 403);

  // Conflicting query token vs body token -> 403
  const conflictToken = await sendRawRequest({
    port,
    path: `/submit?token=${token}`,
    method: "POST",
    headers: { Host: host, Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token: "d".repeat(64), secret: "abc" }),
  });
  assert.equal(conflictToken.status, 403);

  // Non-string JSON token -> 403
  const nonStringToken = await sendRawRequest({
    port,
    path: "/submit",
    method: "POST",
    headers: { Host: host, Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token: 12345, secret: "abc" }),
  });
  assert.equal(nonStringToken.status, 403);

  // Server still accepts valid submission afterward
  const okPost = await sendRawRequest({
    port,
    path: "/submit",
    method: "POST",
    headers: { Host: host, Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token, secret: "after-edge-cases" }),
  });
  assert.equal(okPost.status, 200);
  assert.equal(okPost.headers.connection, "close");
  assert.equal(await promptPromise, "after-edge-cases");
});

test("readMaskedLine masks input, handles backspace, drops CSI/SS3 escape sequences, and handles Ctrl+C/EOF/error", async () => {
  // 1. Masking, backspace, CSI (including split chunk + bracketed paste markers), and SS3
  {
    const input = new PassThrough() as PassThrough & {
      isRaw?: boolean;
      setRawMode?: (mode: boolean) => void;
    };
    const rawModes: boolean[] = [];
    input.isRaw = false;
    input.setRawMode = (mode) => {
      rawModes.push(mode);
      input.isRaw = mode;
    };
    const output = new PassThrough();
    let echoed = "";
    output.on("data", (chunk: Buffer) => {
      echoed += chunk.toString("utf8");
    });

    const promise = readMaskedLine("Secret: ", 5_000, { input, output });
    input.write("ab\x7fc"); // -> "ac"
    input.write("\x1b[A\x1b[D\x1b[3~"); // arrow/delete CSI sequences dropped
    input.write("\x1b["); // split CSI start
    input.write("200~pa\x1b[201~ss"); // paste markers dropped -> "acpass"
    input.write("\x1bOP!"); // SS3 F1 dropped, '!' kept -> "acpass!"
    input.write("\r");

    const secret = await promise;
    assert.equal(secret, "acpass!");
    assert.equal(echoed, "Secret: \n");
    assert.deepEqual(rawModes, [true, false]);
  }

  // 2. Ctrl+C cancels
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const promise = readMaskedLine("Secret: ", 5_000, { input, output });
    input.write("partial\x03");
    await assert.rejects(promise, /cancelled/i);
  }

  // 3. EOF finishes cleanly
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const promise = readMaskedLine("Secret: ", 5_000, { input, output });
    input.write("eof-secret");
    input.end();
    assert.equal(await promise, "eof-secret");
  }

  // 4. Stream close without end rejects cleanly
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const promise = readMaskedLine("Secret: ", 5_000, { input, output });
    input.write("cut");
    input.destroy();
    await assert.rejects(promise, /closed/i);
  }

  // 5. Stream error rejects cleanly
  {
    const input = new PassThrough();
    const output = new PassThrough();
    const promise = readMaskedLine("Secret: ", 5_000, { input, output });
    input.destroy(new Error("tty read failed"));
    await assert.rejects(promise, /tty read failed/i);
  }
});
