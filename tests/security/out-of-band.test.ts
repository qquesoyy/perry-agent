import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { promptSecretOutOfBand } from "../../src/security/out-of-band.js";

interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendRawRequest(opts: {
  port: number;
  path: string;
  method: "GET" | "POST";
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
