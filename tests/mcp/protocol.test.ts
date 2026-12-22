import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { generateMasterKey, parseMasterKey } from "../../src/vault/crypto.js";
import { VaultStore } from "../../src/vault/store.js";
import { TrustManager } from "../../src/core/trust.js";
import { PerryEngine } from "../../src/core/engine.js";
import { StdioMcpServer } from "../../src/mcp/protocol.js";
import {
  MCP_TOOL_DEFINITIONS,
  READ_ONLY_MCP_ACTIONS,
  WATCHER_MODE_MCP_ACTIONS,
} from "../../src/mcp/tools.js";
import { SAFE_READ_ONLY_PERRY_TOOLS } from "../../src/proactive/runner.js";

const EXPECTED_TOOLS = [
  "perry_session_briefing",
  "perry_profile",
  "perry_onboarding",
  "perry_memory",
  "perry_tasks",
  "perry_life_tracker",
  "perry_research",
  "perry_files_index",
  "perry_comms_snapshot",
  "perry_trust",
  "perry_approvals",
  "perry_handoff",
  "perry_transcripts",
  "perry_notify",
  "perry_schedule",
  "perry_watchers",
];

async function withTempEngine(
  fn: (ctx: { engine: PerryEngine; trust: TrustManager; store: VaultStore }) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "perry-mcp-test-"));
  const vaultDir = path.join(dir, "vault");
  const key = parseMasterKey(generateMasterKey());
  const store = new VaultStore(vaultDir, key);
  const trust = new TrustManager(store);
  const engine = new PerryEngine(store, trust, {
    sendNotification: async ({ title, body }) => ({
      sent: Boolean(title && body),
      reason: "mock_sent",
    }),
    syncTranscripts: async () => ({
      synced: 1,
      skippedWorkSessions: 2,
      purged: 0,
    }),
  });
  try {
    await fn({ engine, trust, store });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function collectPropertyNames(schema: unknown, acc: string[] = []): string[] {
  if (!schema || typeof schema !== "object") return acc;
  if (Array.isArray(schema)) {
    for (const item of schema) collectPropertyNames(item, acc);
    return acc;
  }
  const obj = schema as Record<string, unknown>;
  if (obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)) {
    for (const [key, value] of Object.entries(obj.properties as Record<string, unknown>)) {
      acc.push(key);
      collectPropertyNames(value, acc);
    }
  }
  if (obj.items) collectPropertyNames(obj.items, acc);
  for (const combiner of ["anyOf", "oneOf", "allOf"]) {
    if (obj[combiner]) collectPropertyNames(obj[combiner], acc);
  }
  if (obj.additionalProperties && typeof obj.additionalProperties === "object") {
    collectPropertyNames(obj.additionalProperties, acc);
  }
  return acc;
}

test("static schema audit: exact 16 tools, zero secret/key props, trust cannot loosen", () => {
  assert.equal(MCP_TOOL_DEFINITIONS.length, 16);
  const names = MCP_TOOL_DEFINITIONS.map((t) => t.name);
  assert.deepEqual(names, EXPECTED_TOOLS);

  const forbiddenPropPattern =
    /password|passphrase|vault_key|recovery_key|(^|_)key($|_)|secret/i;

  for (const tool of MCP_TOOL_DEFINITIONS) {
    const props = collectPropertyNames(tool.inputSchema);
    for (const prop of props) {
      if (tool.name === "perry_watchers" && prop === "item_key") {
        // item_key is the non-secret watcher deduplication identifier hashed with SHA-256 in core.
        continue;
      }
      assert.ok(
        !forbiddenPropPattern.test(prop),
        `Tool ${tool.name} exposes forbidden property name "${prop}"`
      );
    }
  }

  const watchersTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === "perry_watchers");
  assert.ok(watchersTool);
  assert.equal(watchersTool.inputSchema.additionalProperties, false);
  const watcherProps = watchersTool.inputSchema.properties as Record<string, Record<string, unknown>>;
  const autoActionSchema = watcherProps.auto_action as {
    additionalProperties?: boolean;
    properties: Record<string, { enum?: string[] }>;
  };
  assert.equal(autoActionSchema.additionalProperties, false);
  assert.ok(Array.isArray(autoActionSchema.properties.category.enum));
  assert.equal(autoActionSchema.properties.category.enum.includes("payments"), false);
  assert.equal(
    (watcherProps.active_hours as { additionalProperties?: boolean }).additionalProperties,
    false
  );
  assert.equal(
    ((watcherProps.deferred_alerts as { items: { additionalProperties?: boolean } }).items)
      .additionalProperties,
    false
  );
  assert.equal(
    ((watcherProps.executed_actions as { items: { additionalProperties?: boolean } }).items)
      .additionalProperties,
    false
  );

  const trustTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === "perry_trust");
  assert.ok(trustTool);
  const actionSchema = (trustTool.inputSchema.properties as Record<string, Record<string, unknown>>)
    .action;
  assert.ok(actionSchema);
  assert.deepEqual(actionSchema.enum, ["check", "list_policies", "tighten"]);
  assert.ok(!(actionSchema.enum as string[]).includes("loosen"));
  assert.ok(!(actionSchema.enum as string[]).includes("set_policy"));

  const transcriptsTool = MCP_TOOL_DEFINITIONS.find((t) => t.name === "perry_transcripts");
  assert.ok(transcriptsTool);
  const transcriptProps = Object.keys(transcriptsTool.inputSchema.properties);
  assert.ok(!transcriptProps.includes("purge_source"));
  assert.ok(!transcriptProps.includes("confirmed_purge"));
});

test("StdioMcpServer handles initialize, notifications, ping, tools/list, tools/call, and JSON-RPC errors", async () => {
  await withTempEngine(async ({ engine }) => {
    const server = new StdioMcpServer(engine);

    // Blank line ignored
    assert.equal(await server.handleMessage("   "), null);

    // initialize
    const initRaw = await server.handleMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    );
    assert.ok(initRaw);
    const init = JSON.parse(initRaw);
    assert.equal(init.jsonrpc, "2.0");
    assert.equal(init.id, 1);
    assert.equal(init.result.protocolVersion, "2024-11-05");
    assert.deepEqual(init.result.capabilities, { tools: {} });
    assert.deepEqual(init.result.serverInfo, { name: "perry-agent", version: "0.1.0" });

    // notifications/initialized emits nothing
    const notifRaw = await server.handleMessage(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    );
    assert.equal(notifRaw, null);

    // ping
    const pingRaw = await server.handleMessage(
      JSON.stringify({ jsonrpc: "2.0", id: "p-1", method: "ping" })
    );
    assert.ok(pingRaw);
    assert.deepEqual(JSON.parse(pingRaw), { jsonrpc: "2.0", id: "p-1", result: {} });

    // tools/list returns exact 16 tools
    const listRaw = await server.handleMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    );
    assert.ok(listRaw);
    const list = JSON.parse(listRaw);
    assert.equal(list.result.tools.length, 16);
    assert.deepEqual(
      list.result.tools.map((t: { name: string }) => t.name),
      EXPECTED_TOOLS
    );

    // tools/call: perry_tasks upsert + list + complete
    const upsertRaw = await server.handleMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "perry_tasks",
          arguments: { action: "upsert", title: "Buy train ticket", priority: "high" },
        },
      })
    );
    assert.ok(upsertRaw);
    const upsertRes = JSON.parse(upsertRaw);
    assert.equal(upsertRes.result.isError, false);
    const taskEnv = JSON.parse(upsertRes.result.content[0].text);
    assert.equal(taskEnv.data.title, "Buy train ticket");

    const tasksListRaw = await server.handleMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "perry_tasks",
          arguments: { action: "list" },
        },
      })
    );
    assert.ok(tasksListRaw);
    const tasksListRes = JSON.parse(tasksListRaw);
    assert.equal(tasksListRes.result.isError, false);
    const tasks = JSON.parse(tasksListRes.result.content[0].text);
    assert.equal(tasks.length, 1);

    // tools/call: perry_session_briefing
    const briefingRaw = await server.handleMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "perry_session_briefing", arguments: {} },
      })
    );
    assert.ok(briefingRaw);
    const briefingRes = JSON.parse(briefingRaw);
    assert.equal(briefingRes.result.isError, false);
    const briefing = JSON.parse(briefingRes.result.content[0].text);
    assert.equal(briefing.assistant_name, "Perry");

    // tools/call: perry_trust tighten allowed, loosen rejected with isError: true
    const tightenRaw = await server.handleMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "perry_trust",
          arguments: { action: "tighten", category: "comms_send", mode: "deny" },
        },
      })
    );
    assert.ok(tightenRaw);
    const tightenRes = JSON.parse(tightenRaw);
    assert.equal(tightenRes.result.isError, false);
    assert.equal(JSON.parse(tightenRes.result.content[0].text), "deny");

    const loosenRaw = await server.handleMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "perry_trust",
          arguments: { action: "tighten", category: "comms_send", mode: "auto" },
        },
      })
    );
    assert.ok(loosenRaw);
    const loosenRes = JSON.parse(loosenRaw);
    assert.equal(loosenRes.result.isError, true);
    assert.match(loosenRes.result.content[0].text, /escalation forbidden|cannot loosen/i);

    const badTrustActionRaw = await server.handleMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "perry_trust",
          arguments: { action: "set_policy", category: "payments", mode: "auto" },
        },
      })
    );
    assert.ok(badTrustActionRaw);
    const badTrustActionRes = JSON.parse(badTrustActionRaw);
    assert.equal(badTrustActionRes.result.isError, true);

    // Invalid tool args -> isError: true without crashing
    const invalidArgsRaw = await server.handleMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "perry_tasks", arguments: { action: "upsert" } },
      })
    );
    assert.ok(invalidArgsRaw);
    const invalidArgsRes = JSON.parse(invalidArgsRaw);
    assert.equal(invalidArgsRes.result.isError, true);

    // Unknown tool -> isError: true
    const unknownToolRaw = await server.handleMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "perry_nonexistent", arguments: {} },
      })
    );
    assert.ok(unknownToolRaw);
    assert.equal(JSON.parse(unknownToolRaw).result.isError, true);

    // Unknown method -> -32601
    const unknownMethodRaw = await server.handleMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 11, method: "resources/list" })
    );
    assert.ok(unknownMethodRaw);
    const unknownMethod = JSON.parse(unknownMethodRaw);
    assert.equal(unknownMethod.error.code, -32601);

    // Malformed JSON -> -32700
    const parseErrRaw = await server.handleMessage("{not valid json");
    assert.ok(parseErrRaw);
    assert.equal(JSON.parse(parseErrRaw).error.code, -32700);

    // Invalid request -> -32600
    const invalidReqRaw = await server.handleMessage(
      JSON.stringify({ jsonrpc: "1.0", id: 12, method: "ping" })
    );
    assert.ok(invalidReqRaw);
    assert.equal(JSON.parse(invalidReqRaw).error.code, -32600);

    // Invalid request missing method (even without id) -> -32600
    const missingMethodRaw = await server.handleMessage(
      JSON.stringify({ jsonrpc: "2.0", params: {} })
    );
    assert.ok(missingMethodRaw);
    assert.equal(JSON.parse(missingMethodRaw).error.code, -32600);
  });
});

test("dispatchMcpTool exercises remaining 12 tools cleanly", async () => {
  await withTempEngine(async ({ engine }) => {
    const server = new StdioMcpServer(engine);
    const call = async (name: string, args: Record<string, unknown>) => {
      const raw = await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        })
      );
      assert.ok(raw);
      const parsed = JSON.parse(raw);
      assert.equal(parsed.result.isError, false, `${name} failed: ${parsed.result.content[0].text}`);
      return JSON.parse(parsed.result.content[0].text);
    };

    // profile
    await call("perry_profile", { action: "patch", patch: { user_name: "Alex", language: "en" } });
    const prof = await call("perry_profile", { action: "get" });
    assert.equal(prof.user_name, "Alex");

    // onboarding
    await call("perry_onboarding", {
      action: "record_turn",
      module: "identity_and_rhythm",
      question: "Tell me about yourself",
      answer: "Founder in UTC",
    });
    const onb = await call("perry_onboarding", { action: "status" });
    assert.equal(onb.state, "in_progress");

    // memory
    const mem = await call("perry_memory", {
      action: "upsert",
      topic: "coffee",
      content: "Prefers flat white",
    });
    const memFound = await call("perry_memory", { action: "search", query: "flat white" });
    assert.equal(memFound.length, 1);
    const memForgot = await call("perry_memory", { action: "forget", id: mem.id });
    assert.equal(memForgot.forgotten, true);

    // life_tracker
    await call("perry_life_tracker", {
      action: "log",
      area: "health",
      summary: "5k run",
      value: 5,
      unit: "km",
    });
    const goal = await call("perry_life_tracker", {
      action: "upsert_goal",
      title: "Run half marathon",
      area: "health",
    });
    assert.equal(goal.data.title, "Run half marathon");
    const lifeSummary = await call("perry_life_tracker", { action: "summary" });
    assert.equal(lifeSummary.entries.length, 1);
    const weekly = await call("perry_life_tracker", { action: "weekly_review" });
    assert.equal(weekly.logs_in_window.length, 1);

    // research
    const resItem = await call("perry_research", {
      action: "upsert",
      title: "Lisbon flights",
      findings: "Direct daily",
    });
    const resList = await call("perry_research", { action: "list", query: "Lisbon" });
    assert.equal(resList.length, 1);
    const archived = await call("perry_research", { action: "archive", id: resItem.id });
    assert.equal(archived.data.status, "archived");

    // files_index
    const fref = await call("perry_files_index", {
      action: "register",
      path: "/docs/passport.pdf",
      title: "Passport scan",
      tags: ["travel"],
    });
    const foundFiles = await call("perry_files_index", { action: "search", tag: "travel" });
    assert.equal(foundFiles.length, 1);
    const removed = await call("perry_files_index", { action: "remove", id: fref.id });
    assert.equal(removed.removed, true);

    // comms_snapshot
    await call("perry_comms_snapshot", {
      action: "save",
      inbox_summary: "2 urgent emails",
      fresh_until: new Date(Date.now() + 60_000).toISOString(),
    });
    const comms = await call("perry_comms_snapshot", { action: "get" });
    assert.equal(comms.fresh, true);

    // approvals
    const approval = await call("perry_approvals", {
      action: "request",
      category: "comms_send",
      operation: "send_email",
      target: "ivan@example.com",
      preview: "Send quarterly update",
    });
    const pending = await call("perry_approvals", { action: "list_pending" });
    assert.equal(pending.length, 1);
    const resolved = await call("perry_approvals", {
      action: "record_outcome",
      approval_id: approval.approval_id,
      outcome: "executed",
      note: "User approved",
    });
    assert.equal(resolved.status, "executed");
    const audit = await call("perry_approvals", { action: "audit_log", limit: 10 });
    assert.equal(audit.length, 2);

    // handoff
    await call("perry_handoff", {
      action: "save",
      summary: "Paused after booking flights",
      platform: "claude",
      next_steps: ["Check hotel"],
    });
    const handoff = await call("perry_handoff", { action: "latest" });
    assert.equal(handoff.summary, "Paused after booking flights");

    // transcripts
    const synced = await call("perry_transcripts", {
      action: "sync",
      scope: "perry-only",
    });
    assert.equal(synced.synced, 1);

    // notify
    const notified = await call("perry_notify", {
      title: "Morning Plan",
      body: "3 tasks due today",
    });
    assert.equal(notified.sent, true);

    // schedule
    const sched = await call("perry_schedule", {
      action: "update",
      morning_time: "07:45",
    });
    assert.equal(sched.morning_time, "07:45");
    await call("perry_schedule", {
      action: "record_run",
      ritual_type: "morning",
      local_date: "2026-12-22",
      status: "completed",
    });
    const runs = await call("perry_schedule", {
      action: "list_runs",
      ritual_type: "morning",
    });
    assert.equal(runs.length, 1);
  });
});

test("dispatchMcpTool enforces additionalProperties: false, profile.patch validation, and forbids transcript purge", async () => {
  await withTempEngine(async ({ engine }) => {
    const server = new StdioMcpServer(engine);
    const callRaw = async (name: string, args: Record<string, unknown>) => {
      const raw = await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        })
      );
      assert.ok(raw);
      return JSON.parse(raw).result as { isError: boolean; content: { text: string }[] };
    };

    // perry_profile.patch rejects unknown keys and wrong field types
    for (const badPatch of [
      { vault_key: "perry_v1_" + "A".repeat(43) },
      { password: "secret-password" },
      { roles: 123 },
      { roles: ["valid", 42] },
      { user_name: 99 },
    ]) {
      const res = await callRaw("perry_profile", { action: "patch", patch: badPatch });
      assert.equal(res.isError, true, `Expected error for patch ${JSON.stringify(badPatch)}`);
    }
    const profileAfter = await callRaw("perry_profile", { action: "get" });
    assert.equal(profileAfter.isError, false);
    const profileObj = JSON.parse(profileAfter.content[0].text) as Record<string, unknown>;
    assert.equal("vault_key" in profileObj, false);
    assert.equal("password" in profileObj, false);
    assert.equal("roles" in profileObj, false);
    assert.equal("user_name" in profileObj, false);

    // Unknown top-level arguments rejected on all tools
    const briefingWithPassword = await callRaw("perry_session_briefing", {
      password: "should-not-be-allowed",
    });
    assert.equal(briefingWithPassword.isError, true);
    assert.match(briefingWithPassword.content[0].text, /unexpected property "password"/i);

    const trustWithLoosen = await callRaw("perry_trust", {
      action: "list_policies",
      loosen: true,
    });
    assert.equal(trustWithLoosen.isError, true);
    assert.match(trustWithLoosen.content[0].text, /unexpected property "loosen"/i);

    // Nested meetings item rejects unknown properties
    const commsBadMeeting = await callRaw("perry_comms_snapshot", {
      action: "save",
      meetings: [{ title: "Standup", start_at: "2026-12-22T09:00:00Z", extra: "nope" }],
    });
    assert.equal(commsBadMeeting.isError, true);
    assert.match(commsBadMeeting.content[0].text, /unexpected property "extra"/i);

    // perry_transcripts rejects purge_source and confirmed_purge
    const purgeSource = await callRaw("perry_transcripts", {
      action: "sync",
      purge_source: true,
    });
    assert.equal(purgeSource.isError, true);
    assert.match(purgeSource.content[0].text, /unexpected property "purge_source"/i);

    const confirmedPurge = await callRaw("perry_transcripts", {
      action: "sync",
      confirmed_purge: true,
    });
    assert.equal(confirmedPurge.isError, true);
    assert.match(confirmedPurge.content[0].text, /unexpected property "confirmed_purge"/i);
  });
});

test("StdioMcpServer.start() keeps stdout strictly JSON-RPC lines and sends diagnostics to stderr", async () => {
  await withTempEngine(async ({ engine }) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const error = new PassThrough();

    let stdoutData = "";
    let stderrData = "";
    output.on("data", (chunk: Buffer) => {
      stdoutData += chunk.toString("utf8");
    });
    error.on("data", (chunk: Buffer) => {
      stderrData += chunk.toString("utf8");
    });

    const server = new StdioMcpServer(engine, { input, output, error });
    server.start();

    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n");
    input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    input.write("broken-json\n");
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "perry_trust", arguments: { action: "tighten", category: "payments", mode: "auto" } },
      }) + "\n"
    );
    input.end();

    await new Promise<void>((resolve, reject) => {
      const check = () => {
        const count = stdoutData.split("\n").filter((l) => l.length > 0).length;
        if (stdoutData.endsWith("\n") && count >= 3) {
          clearTimeout(guard);
          output.off("data", check);
          resolve();
        }
      };
      const guard = setTimeout(() => {
        output.off("data", check);
        reject(new Error(`Timed out waiting for 3 JSON-RPC lines; got: ${stdoutData}`));
      }, 2_000);
      output.on("data", check);
      check();
    });

    const lines = stdoutData.trim().split("\n").filter(Boolean);
    assert.equal(lines.length, 3);
    for (const line of lines) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.jsonrpc, "2.0");
    }
    assert.equal(JSON.parse(lines[0]).id, 1);
    assert.equal(JSON.parse(lines[1]).error.code, -32700);
    assert.equal(JSON.parse(lines[2]).result.isError, true);
    assert.ok(stderrData.length > 0);
  });
});

test("StdioMcpServer readOnly mode filters tools/list and blocks all mutating calls before engine", async () => {
  await withTempEngine(async ({ engine }) => {
    let taskUpsertCalled = false;
    let scheduleUpdateCalled = false;
    let scheduleRecordCalled = false;
    let approvalReqCalled = false;
    let memoryUpsertCalled = false;
    let notifyCalled = false;

    const origTaskUpsert = engine.tasks.upsert;
    const origSchedUpdate = engine.schedule.update;
    const origSchedRecord = engine.schedule.record_run;
    const origApprovalReq = engine.approvals.request;
    const origMemoryUpsert = engine.memory.upsert;
    const origNotify = engine.notify.bind(engine);

    engine.tasks.upsert = async (...a) => {
      taskUpsertCalled = true;
      return origTaskUpsert(...a);
    };
    engine.schedule.update = async (...a) => {
      scheduleUpdateCalled = true;
      return origSchedUpdate(...a);
    };
    engine.schedule.record_run = async (...a) => {
      scheduleRecordCalled = true;
      return origSchedRecord(...a);
    };
    engine.approvals.request = async (...a) => {
      approvalReqCalled = true;
      return origApprovalReq(...a);
    };
    engine.memory.upsert = async (...a) => {
      memoryUpsertCalled = true;
      return origMemoryUpsert(...a);
    };
    engine.notify = async (...a) => {
      notifyCalled = true;
      return origNotify(...a);
    };

    const createdWatcher = await engine.watchers.upsert({
      title: "Studio bookings",
      source_kind: "calendar",
      condition: "New booking with Kirill",
    });

    const server = new StdioMcpServer(engine, undefined, { readOnly: true });

    const listRaw = await server.handleMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    );
    assert.ok(listRaw);
    const listedNames = (JSON.parse(listRaw).result.tools as Array<{ name: string }>).map(
      (t) => t.name
    );
    assert.equal(SAFE_READ_ONLY_PERRY_TOOLS.length, 9);
    assert.equal(SAFE_READ_ONLY_PERRY_TOOLS.includes("perry_watchers"), false);
    assert.deepEqual(
      [...listedNames].sort(),
      [...SAFE_READ_ONLY_PERRY_TOOLS, "perry_watchers"].sort()
    );
    assert.deepEqual(
      Object.keys(READ_ONLY_MCP_ACTIONS).sort(),
      [...SAFE_READ_ONLY_PERRY_TOOLS, "perry_watchers"].sort()
    );

    const call = async (name: string, args: Record<string, unknown>) => {
      const raw = await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name, arguments: args },
        })
      );
      assert.ok(raw);
      return JSON.parse(raw).result as { isError: boolean; content: { text: string }[] };
    };

    // Allowed read-only calls succeed
    for (const [tool, args] of [
      ["perry_session_briefing", {}],
      ["perry_tasks", { action: "list" }],
      ["perry_life_tracker", { action: "summary" }],
      ["perry_life_tracker", { action: "weekly_review" }],
      ["perry_research", { action: "list" }],
      ["perry_memory", { action: "search", query: "" }],
      ["perry_comms_snapshot", { action: "get" }],
      ["perry_approvals", { action: "list_pending" }],
      ["perry_approvals", { action: "audit_log" }],
      ["perry_handoff", { action: "latest" }],
      ["perry_schedule", { action: "get" }],
      ["perry_schedule", { action: "list_runs" }],
      ["perry_watchers", { action: "list" }],
      ["perry_watchers", { action: "get", id: createdWatcher.id }],
      ["perry_watchers", { action: "due" }],
      ["perry_watchers", { action: "render_setup", platform: "claude" }],
    ] as const) {
      const res = await call(tool, args);
      assert.equal(res.isError, false, `Expected ${tool} ${JSON.stringify(args)} to succeed`);
    }

    // Mutating actions and non-read-only tools fail closed BEFORE engine
    let watcherCanAutoActCalled = false;
    let watcherRecordCalled = false;
    let watcherAckCalled = false;
    const origCanAutoAct = engine.watchers.can_auto_act;
    const origRecordCheck = engine.watchers.record_check;
    const origAckDeferred = engine.watchers.ack_deferred;
    engine.watchers.can_auto_act = async (...a) => {
      watcherCanAutoActCalled = true;
      return origCanAutoAct(...a);
    };
    engine.watchers.record_check = async (...a) => {
      watcherRecordCalled = true;
      return origRecordCheck(...a);
    };
    engine.watchers.ack_deferred = async (...a) => {
      watcherAckCalled = true;
      return origAckDeferred(...a);
    };

    for (const [tool, args] of [
      ["perry_tasks", { action: "upsert", title: "Hack" }],
      ["perry_schedule", { action: "update", morning_time: "06:00" }],
      [
        "perry_schedule",
        { action: "record_run", ritual_type: "morning", local_date: "2026-12-22", status: "completed" },
      ],
      [
        "perry_approvals",
        { action: "request", category: "comms_send", operation: "send", preview: "p" },
      ],
      [
        "perry_approvals",
        { action: "record_outcome", approval_id: "id-1", outcome: "executed" },
      ],
      ["perry_memory", { action: "upsert", topic: "t", content: "c" }],
      ["perry_memory", { action: "forget", id: "id-1" }],
      ["perry_watchers", { action: "can_auto_act", id: createdWatcher.id }],
      ["perry_watchers", { action: "record_check", id: createdWatcher.id, status: "ok_silent" }],
      ["perry_watchers", { action: "ack_deferred", id: createdWatcher.id }],
      [
        "perry_watchers",
        { action: "upsert", title: "X", source_kind: "web", condition: "c" },
      ],
      ["perry_watchers", { action: "set_mode", id: createdWatcher.id, action_mode: "notify_only" }],
      ["perry_watchers", { action: "pause", id: createdWatcher.id }],
      ["perry_watchers", { action: "resume", id: createdWatcher.id }],
      ["perry_watchers", { action: "delete", id: createdWatcher.id }],
      ["perry_notify", { title: "hi", body: "there" }],
      ["perry_trust", { action: "list_policies" }],
      ["perry_profile", { action: "get" }],
      ["perry_onboarding", { action: "status" }],
      ["perry_files_index", { action: "search" }],
      ["perry_transcripts", { action: "search" }],
      ["toString", {}],
    ] as const) {
      const res = await call(tool, args);
      assert.equal(res.isError, true, `Expected ${tool} ${JSON.stringify(args)} to be blocked`);
    }

    assert.equal(taskUpsertCalled, false);
    assert.equal(scheduleUpdateCalled, false);
    assert.equal(scheduleRecordCalled, false);
    assert.equal(approvalReqCalled, false);
    assert.equal(memoryUpsertCalled, false);
    assert.equal(notifyCalled, false);
    assert.equal(watcherCanAutoActCalled, false);
    assert.equal(watcherRecordCalled, false);
    assert.equal(watcherAckCalled, false);
  });
});

test("MCP blocks privileged schedule fields and non-perry-only transcript sync options", async () => {
  await withTempEngine(async ({ engine }) => {
    let syncCalled = false;
    const origSync = engine.transcripts.sync;
    engine.transcripts.sync = async (...a) => {
      syncCalled = true;
      return origSync(...a);
    };

    const server = new StdioMcpServer(engine);
    const callRaw = async (name: string, args: Record<string, unknown>) => {
      const raw = await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        })
      );
      assert.ok(raw);
      return JSON.parse(raw).result as { isError: boolean; content: { text: string }[] };
    };

    const schedDef = MCP_TOOL_DEFINITIONS.find((t) => t.name === "perry_schedule");
    assert.ok(schedDef);
    assert.equal(/idempotent/i.test(schedDef.description), false);

    const grantConnectors = await callRaw("perry_schedule", {
      action: "update",
      approved_background_connectors: ["calendar_list_events"],
    });
    assert.equal(grantConnectors.isError, true);
    assert.match(grantConnectors.content[0].text, /interactive|CLI/i);

    const enableSidecar = await callRaw("perry_schedule", {
      action: "update",
      sidecar_enabled: true,
    });
    assert.equal(enableSidecar.isError, true);
    assert.match(enableSidecar.content[0].text, /interactive|CLI/i);

    const syncAll = await callRaw("perry_transcripts", {
      action: "sync",
      scope: "all",
    });
    assert.equal(syncAll.isError, true);
    assert.match(syncAll.content[0].text, /perry-only/i);

    const syncPersonalDirs = await callRaw("perry_transcripts", {
      action: "sync",
      scope: "perry-only",
      approved_personal_dirs: ["/tmp/personal"],
    });
    assert.equal(syncPersonalDirs.isError, true);
    assert.match(syncPersonalDirs.content[0].text, /approved_personal_dirs/i);
    assert.equal(syncCalled, false);
  });
});

test("StdioMcpServer perry_watchers enforces confirmed_auto_act, bans payments, and supports full lifecycle", async () => {
  await withTempEngine(async ({ engine }) => {
    let upsertCalls = 0;
    const origUpsert = engine.watchers.upsert;
    engine.watchers.upsert = async (...a) => {
      upsertCalls += 1;
      return origUpsert(...a);
    };

    const server = new StdioMcpServer(engine);
    const callRaw = async (name: string, args: Record<string, unknown>) => {
      const raw = await server.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        })
      );
      assert.ok(raw);
      return JSON.parse(raw).result as { isError: boolean; content: { text: string }[] };
    };

    // auto_act rejected without confirmed_auto_act: true
    const noConfirm = await callRaw("perry_watchers", {
      action: "upsert",
      title: "Copy Studio Booking",
      source_kind: "calendar",
      condition: "Booking with Kirill",
      action_mode: "auto_act",
      auto_action: {
        category: "calendar_write",
        instruction: "Copy booking to Stability calendar",
        target_scope: "Stability calendar only",
        allowed_tools: ["create_event"],
      },
    });
    assert.equal(noConfirm.isError, true);
    assert.match(noConfirm.content[0].text, /confirmed_auto_act/i);

    // payments permanently rejected before calling engine even with confirmed_auto_act: true
    const callsBeforePayments = upsertCalls;
    const payReject = await callRaw("perry_watchers", {
      action: "upsert",
      title: "Pay invoices",
      source_kind: "email",
      condition: "Invoice arrives",
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "payments",
        instruction: "Pay automatically",
        target_scope: "All invoices",
      },
    });
    assert.equal(payReject.isError, true);
    assert.match(payReject.content[0].text, /payments/i);
    assert.equal(upsertCalls, callsBeforePayments);

    // Nested unknown properties rejected
    const badNested = await callRaw("perry_watchers", {
      action: "upsert",
      title: "Bad nested",
      source_kind: "web",
      condition: "Price drop",
      active_hours: { start: "09:00", end: "18:00", extra: "nope" },
    });
    assert.equal(badNested.isError, true);
    assert.match(badNested.content[0].text, /unexpected property "extra"/i);

    // auto_act allowed with confirmed_auto_act: true in interactive MCP chat
    const createdRes = await callRaw("perry_watchers", {
      action: "upsert",
      title: "Copy Studio Booking",
      source_kind: "calendar",
      condition: "Booking with Kirill",
      interval_minutes: 15,
      active_hours: { start: "09:00", end: "22:00" },
      action_mode: "auto_act",
      confirmed_auto_act: true,
      seed_seen_keys: ["evt-existing-1"],
      auto_action: {
        category: "calendar_write",
        instruction: "Copy booking to Stability calendar",
        target_scope: "Stability calendar only",
        allowed_tools: ["create_event"],
        max_actions_per_hour: 3,
      },
    });
    assert.equal(createdRes.isError, false, createdRes.content[0].text);
    const created = JSON.parse(createdRes.content[0].text);
    assert.equal(created.watcher.action_mode, "auto_act");
    assert.equal(created.watcher.auto_action.approved_via, "interactive_chat");

    const id = created.id as string;
    const listRes = await callRaw("perry_watchers", { action: "list", enabled_only: true });
    assert.equal(listRes.isError, false);
    assert.equal(JSON.parse(listRes.content[0].text).length, 1);

    const getRes = await callRaw("perry_watchers", { action: "get", id });
    assert.equal(getRes.isError, false);
    assert.equal(JSON.parse(getRes.content[0].text).id, id);

    const dueRes = await callRaw("perry_watchers", { action: "due", platform: "codex" });
    assert.equal(dueRes.isError, false);
    assert.equal(JSON.parse(dueRes.content[0].text).due.length, 1);

    const setupRes = await callRaw("perry_watchers", {
      action: "render_setup",
      platform: "antigravity",
      watcher_id: id,
    });
    assert.equal(setupRes.isError, false);
    assert.ok(JSON.parse(setupRes.content[0].text).sidecar);

    const recordRes = await callRaw("perry_watchers", {
      action: "record_check",
      id,
      status: "deferred_quiet",
      new_seen_keys: ["evt-new-1"],
      deferred_alerts: [
        {
          item_key: "evt-new-1",
          title: "New booking",
          summary: "Kirill booked 14:00",
          urgency: "normal",
        },
      ],
      executed_actions: [
        {
          status: "executed",
          target: "Stability calendar",
          preview: "Copied Kirill booking",
          item_key: "evt-new-1",
        },
      ],
    });
    assert.equal(recordRes.isError, false, recordRes.content[0].text);
    const recorded = JSON.parse(recordRes.content[0].text);
    assert.equal(recorded.written, true);
    assert.equal(recorded.state.deferred_alerts.length, 1);

    const itemHash = recorded.state.deferred_alerts[0].item_hash as string;
    const ackRes = await callRaw("perry_watchers", {
      action: "ack_deferred",
      id,
      item_hashes: [itemHash],
    });
    assert.equal(ackRes.isError, false, ackRes.content[0].text);
    assert.equal(JSON.parse(ackRes.content[0].text).remaining, 0);

    const setNotify = await callRaw("perry_watchers", {
      action: "set_mode",
      id,
      action_mode: "notify_only",
    });
    assert.equal(setNotify.isError, false);
    assert.equal(JSON.parse(setNotify.content[0].text).watcher.action_mode, "notify_only");

    // set_mode rejects auto_act without confirmed_auto_act: true
    const setModeNoConfirm = await callRaw("perry_watchers", {
      action: "set_mode",
      id,
      action_mode: "auto_act",
      auto_action: {
        category: "calendar_write",
        instruction: "Copy booking to Stability calendar",
        target_scope: "Stability calendar only",
      },
    });
    assert.equal(setModeNoConfirm.isError, true);
    assert.match(setModeNoConfirm.content[0].text, /confirmed_auto_act/i);

    // set_mode rejects payments before calling engine even with confirmed_auto_act: true
    let setModeCalls = 0;
    const origSetMode = engine.watchers.set_mode;
    engine.watchers.set_mode = async (...a) => {
      setModeCalls += 1;
      return origSetMode(...a);
    };
    const setModePayments = await callRaw("perry_watchers", {
      action: "set_mode",
      id,
      action_mode: "auto_act",
      confirmed_auto_act: true,
      auto_action: {
        category: "payments",
        instruction: "Pay invoices",
        target_scope: "All invoices",
      },
    });
    assert.equal(setModePayments.isError, true);
    assert.match(setModePayments.content[0].text, /payments/i);
    assert.equal(setModeCalls, 0);

    // Negative tests for invalid nested fields in record_check and item_hashes
    for (const badArgs of [
      {
        action: "record_check",
        id,
        status: "auto_acted",
        executed_actions: [
          { status: "executed", target: "Stability", preview: "ok", extra: true },
        ],
      },
      {
        action: "record_check",
        id,
        status: "auto_acted",
        executed_actions: [{ status: "unknown", target: "Stability", preview: "ok" }],
      },
      {
        action: "record_check",
        id,
        status: "deferred_quiet",
        deferred_alerts: [
          { item_key: "k1", title: "T", summary: "S", unexpected: 1 },
        ],
      },
      {
        action: "record_check",
        id,
        status: "deferred_quiet",
        deferred_alerts: [{ title: "T", summary: "S" }],
      },
      {
        action: "ack_deferred",
        id,
        item_hashes: "not-an-array",
      },
      {
        action: "ack_deferred",
        id,
        item_hashes: [123],
      },
      {
        action: "ack_deferred",
        id,
        item_hashes: ["not-a-sha256"],
      },
    ]) {
      const res = await callRaw("perry_watchers", badArgs);
      assert.equal(res.isError, true, `Expected error for ${JSON.stringify(badArgs)}`);
    }

    const paused = await callRaw("perry_watchers", { action: "pause", id });
    assert.equal(paused.isError, false);
    assert.equal(JSON.parse(paused.content[0].text).enabled, false);

    const resumed = await callRaw("perry_watchers", { action: "resume", id });
    assert.equal(resumed.isError, false);
    assert.equal(JSON.parse(resumed.content[0].text).enabled, true);

    const deleted = await callRaw("perry_watchers", { action: "delete", id });
    assert.equal(deleted.isError, false);
    assert.equal(JSON.parse(deleted.content[0].text).deleted, true);
  });
});

test("StdioMcpServer watcherMode isolates writes to watcher state only and yields to readOnly", async () => {
  await withTempEngine(async ({ engine }) => {
    const created = await engine.watchers.upsert({
      title: "Email watch",
      source_kind: "email",
      condition: "VIP email",
    });
    const id = created.id;

    let watcherUpsertCalled = false;
    let watcherSetModeCalled = false;
    let watcherPauseCalled = false;
    let watcherResumeCalled = false;
    let watcherDeleteCalled = false;
    let memoryUpsertCalled = false;
    let tasksUpsertCalled = false;
    let trustTightenCalled = false;
    let scheduleUpdateCalled = false;
    let approvalsRequestCalled = false;
    let notifyCalled = false;

    const origWUpsert = engine.watchers.upsert;
    const origWSetMode = engine.watchers.set_mode;
    const origWPause = engine.watchers.pause;
    const origWResume = engine.watchers.resume;
    const origWDelete = engine.watchers.delete;
    const origMemUpsert = engine.memory.upsert;
    const origTaskUpsert = engine.tasks.upsert;
    const origTrustTighten = engine.trust.tighten;
    const origSchedUpdate = engine.schedule.update;
    const origAppReq = engine.approvals.request;
    const origNotify = engine.notify.bind(engine);

    engine.watchers.upsert = async (...a) => {
      watcherUpsertCalled = true;
      return origWUpsert(...a);
    };
    engine.watchers.set_mode = async (...a) => {
      watcherSetModeCalled = true;
      return origWSetMode(...a);
    };
    engine.watchers.pause = async (...a) => {
      watcherPauseCalled = true;
      return origWPause(...a);
    };
    engine.watchers.resume = async (...a) => {
      watcherResumeCalled = true;
      return origWResume(...a);
    };
    engine.watchers.delete = async (...a) => {
      watcherDeleteCalled = true;
      return origWDelete(...a);
    };
    engine.memory.upsert = async (...a) => {
      memoryUpsertCalled = true;
      return origMemUpsert(...a);
    };
    engine.tasks.upsert = async (...a) => {
      tasksUpsertCalled = true;
      return origTaskUpsert(...a);
    };
    engine.trust.tighten = async (...a) => {
      trustTightenCalled = true;
      return origTrustTighten(...a);
    };
    engine.schedule.update = async (...a) => {
      scheduleUpdateCalled = true;
      return origSchedUpdate(...a);
    };
    engine.approvals.request = async (...a) => {
      approvalsRequestCalled = true;
      return origAppReq(...a);
    };
    engine.notify = async (...a) => {
      notifyCalled = true;
      return origNotify(...a);
    };

    const server = new StdioMcpServer(engine, undefined, { watcherMode: true });
    const listRaw = await server.handleMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    );
    assert.ok(listRaw);
    const listedNames = (JSON.parse(listRaw).result.tools as Array<{ name: string }>).map(
      (t) => t.name
    );
    assert.deepEqual(
      [...listedNames].sort(),
      Object.keys(WATCHER_MODE_MCP_ACTIONS).sort()
    );
    assert.deepEqual(
      Object.keys(WATCHER_MODE_MCP_ACTIONS).sort(),
      [...SAFE_READ_ONLY_PERRY_TOOLS, "perry_watchers"].sort()
    );

    const call = async (srv: StdioMcpServer, name: string, args: Record<string, unknown>) => {
      const raw = await srv.handleMessage(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name, arguments: args },
        })
      );
      assert.ok(raw);
      return JSON.parse(raw).result as { isError: boolean; content: { text: string }[] };
    };

    // Allowed watcher-mode calls succeed
    for (const [tool, args] of [
      ["perry_watchers", { action: "list" }],
      ["perry_watchers", { action: "get", id }],
      ["perry_watchers", { action: "due", platform: "claude" }],
      ["perry_watchers", { action: "render_setup", platform: "codex" }],
      ["perry_watchers", { action: "can_auto_act", id }],
      ["perry_watchers", { action: "record_check", id, status: "ok_silent" }],
      ["perry_watchers", { action: "ack_deferred", id }],
      ["perry_session_briefing", {}],
      ["perry_tasks", { action: "list" }],
      ["perry_memory", { action: "search", query: "" }],
    ] as const) {
      const res = await call(server, tool, args);
      assert.equal(res.isError, false, `Expected ${tool} ${JSON.stringify(args)} to succeed`);
    }

    // Mutating watcher rule actions and writes on other tools fail closed BEFORE engine
    for (const [tool, args] of [
      [
        "perry_watchers",
        { action: "upsert", title: "Injected", source_kind: "web", condition: "evil" },
      ],
      ["perry_watchers", { action: "set_mode", id, action_mode: "auto_act", confirmed_auto_act: true }],
      ["perry_watchers", { action: "pause", id }],
      ["perry_watchers", { action: "resume", id }],
      ["perry_watchers", { action: "delete", id }],
      ["perry_memory", { action: "upsert", topic: "t", content: "c" }],
      ["perry_memory", { action: "forget", id }],
      ["perry_tasks", { action: "upsert", title: "Injected task" }],
      ["perry_trust", { action: "tighten", category: "comms_send", mode: "deny" }],
      ["perry_schedule", { action: "update", morning_time: "05:00" }],
      [
        "perry_approvals",
        { action: "request", category: "comms_send", operation: "send", preview: "p" },
      ],
      ["perry_notify", { title: "hi", body: "spam" }],
    ] as const) {
      const res = await call(server, tool, args);
      assert.equal(res.isError, true, `Expected ${tool} ${JSON.stringify(args)} to be blocked`);
    }

    assert.equal(watcherUpsertCalled, false);
    assert.equal(watcherSetModeCalled, false);
    assert.equal(watcherPauseCalled, false);
    assert.equal(watcherResumeCalled, false);
    assert.equal(watcherDeleteCalled, false);
    assert.equal(memoryUpsertCalled, false);
    assert.equal(tasksUpsertCalled, false);
    assert.equal(trustTightenCalled, false);
    assert.equal(scheduleUpdateCalled, false);
    assert.equal(approvalsRequestCalled, false);
    assert.equal(notifyCalled, false);

    // When both readOnly and watcherMode are set, readOnly (stricter) wins
    const bothServer = new StdioMcpServer(engine, undefined, {
      readOnly: true,
      watcherMode: true,
    });
    const bothListRaw = await bothServer.handleMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })
    );
    assert.ok(bothListRaw);
    const bothListedNames = (
      JSON.parse(bothListRaw).result.tools as Array<{ name: string }>
    ).map((t) => t.name);
    assert.deepEqual(
      [...bothListedNames].sort(),
      Object.keys(READ_ONLY_MCP_ACTIONS).sort()
    );
    for (const action of ["can_auto_act", "record_check", "ack_deferred"] as const) {
      const res = await call(
        bothServer,
        "perry_watchers",
        action === "record_check"
          ? { action, id, status: "ok_silent" }
          : { action, id }
      );
      assert.equal(res.isError, true, `Expected readOnly to override watcherMode for ${action}`);
      assert.match(res.content[0].text, /read-only MCP mode/i);
    }
  });
});
