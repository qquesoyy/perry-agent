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

test("static schema audit: exact 15 tools, zero secret/key props, trust cannot loosen", () => {
  assert.equal(MCP_TOOL_DEFINITIONS.length, 15);
  const names = MCP_TOOL_DEFINITIONS.map((t) => t.name);
  assert.deepEqual(names, EXPECTED_TOOLS);

  const forbiddenPropPattern =
    /password|passphrase|vault_key|recovery_key|(^|_)key($|_)|secret/i;

  for (const tool of MCP_TOOL_DEFINITIONS) {
    const props = collectPropertyNames(tool.inputSchema);
    for (const prop of props) {
      assert.ok(
        !forbiddenPropPattern.test(prop),
        `Tool ${tool.name} exposes forbidden property name "${prop}"`
      );
    }
  }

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

    // tools/list returns exact 15 tools
    const listRaw = await server.handleMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    );
    assert.ok(listRaw);
    const list = JSON.parse(listRaw);
    assert.equal(list.result.tools.length, 15);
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

    const server = new StdioMcpServer(engine, undefined, { readOnly: true });

    const listRaw = await server.handleMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    );
    assert.ok(listRaw);
    const listedNames = (JSON.parse(listRaw).result.tools as Array<{ name: string }>).map(
      (t) => t.name
    );
    assert.deepEqual([...listedNames].sort(), [...SAFE_READ_ONLY_PERRY_TOOLS].sort());
    assert.deepEqual(
      Object.keys(READ_ONLY_MCP_ACTIONS).sort(),
      [...SAFE_READ_ONLY_PERRY_TOOLS].sort()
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
    ] as const) {
      const res = await call(tool, args);
      assert.equal(res.isError, false, `Expected ${tool} ${JSON.stringify(args)} to succeed`);
    }

    // Mutating actions and non-read-only tools fail closed BEFORE engine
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
