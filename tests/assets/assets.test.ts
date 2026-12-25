import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { ONBOARDING_MODULES } from "../../src/core/engine.js";
import { MCP_TOOL_DEFINITIONS } from "../../src/mcp/tools.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const CORE_RULE_PATH = path.join(REPO_ROOT, "assets", "rules", "PERRY_CORE.md");
const SKILLS_DIR = path.join(REPO_ROOT, "assets", "skills");
const KEYGEN_PATH = path.join(REPO_ROOT, "assets", "keygen", "index.html");

const EXPECTED_SKILLS = [
  "perry-onboarding",
  "perry-briefing",
  "perry-tasks-followups",
  "perry-comms-calendar",
  "perry-life-goals",
  "perry-research-web",
  "perry-files-docs",
  "perry-migrate",
  "perry-watchers",
] as const;

const KNOWN_MCP_TOOLS = new Set(MCP_TOOL_DEFINITIONS.map((tool) => tool.name));
const KEY_REGEX = /^perry_v1_[A-Za-z0-9_-]{43}$/;

function parseFrontmatter(markdown: string): { fields: Map<string, string>; body: string } {
  assert.match(markdown, /^---\r?\n[\s\S]*?\r?\n---\r?\n/, "SKILL.md must start with YAML frontmatter");
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(match, "Failed to split YAML frontmatter");
  const [, rawYaml, body] = match;
  const fields = new Map<string, string>();
  for (const line of rawYaml.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colonIdx = trimmed.indexOf(":");
    assert.ok(colonIdx > 0, `Invalid frontmatter line: "${line}"`);
    const key = trimmed.slice(0, colonIdx).trim();
    let value = trimmed.slice(colonIdx + 1).trim();
    assert.ok(!fields.has(key), `Duplicate frontmatter key: "${key}"`);
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    fields.set(key, value);
  }
  return { fields, body };
}

function extractReferencedPerryTools(markdown: string): string[] {
  const matches = markdown.match(/\bperry_[a-z][a-z0-9_]*/g) ?? [];
  return Array.from(new Set(matches));
}

function extractKeygenScript(html: string): string {
  const scriptMatch = html.match(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/i);
  assert.ok(scriptMatch, "Expected inline <script> in keygen HTML");
  return scriptMatch[1];
}

function extractFunctionSource(scriptContent: string, fnName: string): string {
  const startMatch = new RegExp(`function\\s+${fnName}\\s*\\([^)]*\\)\\s*\\{`).exec(scriptContent);
  assert.ok(startMatch, `Expected function ${fnName}(...) in keygen inline script`);
  let depth = 0;
  let endIdx = -1;
  for (let i = startMatch.index; i < scriptContent.length; i += 1) {
    const ch = scriptContent[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        endIdx = i + 1;
        break;
      }
    }
  }
  assert.ok(endIdx > startMatch.index, `Unclosed brace in function ${fnName}`);
  return scriptContent.slice(startMatch.index, endIdx);
}

function createKeygenRunner(scriptContent: string, cryptoImpl: Crypto): () => string {
  const fnSource = extractFunctionSource(scriptContent, "generatePerryKey");
  const context = vm.createContext({
    crypto: cryptoImpl,
    Uint8Array,
    btoa: (binary: string) => Buffer.from(binary, "binary").toString("base64"),
    String,
  });
  vm.runInContext(fnSource, context);
  const fn = context.generatePerryKey;
  assert.equal(typeof fn, "function", "generatePerryKey must evaluate to a function");
  return () => (fn as () => string)();
}

describe("PERRY_CORE.md", () => {
  it("stays strictly under 4000 UTF-8 bytes (including fences) and avoids wide Markdown tables", async () => {
    const content = await readFile(CORE_RULE_PATH, "utf8");
    const rawTrimmed = content.replace(/\r\n/g, "\n").trimEnd();
    const fencedContent = `<!-- PERRY-AGENT:START -->\n${rawTrimmed}\n<!-- PERRY-AGENT:END -->\n`;
    const byteLength = Buffer.byteLength(fencedContent, "utf8");
    assert.ok(byteLength > 500, `Expected substantive core rule, got ${byteLength} bytes`);
    assert.ok(byteLength < 4000, `Fenced PERRY_CORE.md must be < 4000 UTF-8 bytes, got ${byteLength}`);

    const lines = content.split(/\r?\n/);
    const wideTableLine = lines.find((line) => /^\s*\|.+\|.+\|/.test(line));
    assert.equal(wideTableLine, undefined, `PERRY_CORE.md must not contain Markdown tables: ${wideTableLine}`);
    assert.doesNotMatch(content, /\/Users\//);
  });

  it("encodes living persona, hidden plumbing, quiet memory, zero-spam, smart activation, key hygiene, trust, and v1 scope", async () => {
    const content = await readFile(CORE_RULE_PATH, "utf8");

    // Smart activation
    assert.match(content, /perry_session_briefing/);
    assert.match(content, /onboarding_state !== "completed"/);
    assert.doesNotMatch(content, /onboarding\.state/);
    assert.match(content, /my-perry/);
    assert.match(content, /unrelated|work/i);
    assert.match(content, /\/perry/);

    // Living persona & mobile-first formatting
    assert.match(content, /chief of staff/i);
    assert.match(content, /partner/i);
    assert.match(content, /1[–-]4\b[^\n]*sentences/i);
    assert.match(content, /no wide (?:markdown )?tables/i);
    assert.match(content, /5[–-]7\b[^\n]*bullets/i);

    // Hidden plumbing & quiet background memory
    assert.match(content, /never mention[^\n]*vault/i);
    assert.match(content, /\.enc/);
    assert.match(content, /tool names/i);
    assert.match(content, /silent(?:ly)?|quiet(?:ly)?/i);
    assert.match(content, /perry_memory/);
    assert.match(content, /perry_life_tracker/);
    assert.match(content, /perry_tasks/);

    // Zero-spam ban on recurring in-chat crons and bare "ok" replies
    assert.match(content, /never[^\n]*schedule[^\n]*cron/i);
    assert.match(content, /15/i);
    assert.match(content, /"ok"/i);

    // Dual MCP/CLI fallback + git sync
    assert.match(content, /node \.perry\/bin\/perry\.mjs/);
    assert.match(content, /--json/);
    assert.match(content, /perry sync/);

    // Strict no-passphrase-in-chat rule
    assert.match(content, /PERRY_VAULT_KEY/);
    assert.match(content, /passphrase/i);
    assert.match(content, /never ask/i);
    assert.match(content, /out-of-band/i);

    // Trust check and approval flow
    assert.match(content, /perry_trust/);
    assert.match(content, /perry_approvals/);
    assert.match(content, /record_outcome/);
    assert.match(content, /payments/i);
    assert.match(content, /loosen/i);

    // Continuity, language/tone, and v1 constraints
    assert.match(content, /perry_handoff/);
    assert.match(content, /language/i);
    assert.match(content, /no telegram/i);
    assert.match(content, /24\/7/);
    assert.match(content, /perry_watchers/);
    assert.match(content, /Silence-on-Git/);
    assert.match(content, /auto_act/);
    assert.match(content, /perry self-update/);
    assert.match(content, /Update Perry/);

    // Only real perry_* tool names referenced (excluding placeholders like perry_*)
    for (const tool of extractReferencedPerryTools(content)) {
      assert.ok(KNOWN_MCP_TOOLS.has(tool), `Unknown tool reference in PERRY_CORE.md: ${tool}`);
    }
  });
});

describe("modular skills (assets/skills)", () => {
  it("contains exactly the 9 expected skill folders with valid YAML frontmatter", async () => {
    const entries = await readdir(SKILLS_DIR, { withFileTypes: true });
    const dirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(dirs, [...EXPECTED_SKILLS].sort());

    const seenTools = new Set<string>();
    for (const skillName of EXPECTED_SKILLS) {
      const skillPath = path.join(SKILLS_DIR, skillName, "SKILL.md");
      const content = await readFile(skillPath, "utf8");
      const { fields, body } = parseFrontmatter(content);

      assert.equal(fields.get("name"), skillName, `${skillName}: frontmatter name must match folder`);
      const description = fields.get("description") ?? "";
      assert.ok(description.trim().length >= 15, `${skillName}: description must be non-empty`);
      assert.ok(body.trim().length > 200, `${skillName}: body must be substantive`);

      const refs = extractReferencedPerryTools(content);
      for (const ref of refs) {
        assert.ok(
          KNOWN_MCP_TOOLS.has(ref),
          `${skillName}/SKILL.md references unknown perry_* tool: ${ref}`
        );
        seenTools.add(ref);
      }

      assert.doesNotMatch(content, /\/Users\//, `${skillName}: must not contain local /Users/ paths`);

      // Never instruct calling forbidden MCP actions
      assert.doesNotMatch(
        content,
        /perry_trust\s*\([^)]*loosen|["']action["']\s*:\s*["']loosen["']/i,
        `${skillName}: must not instruct calling loosen via MCP`
      );
      assert.doesNotMatch(
        content,
        /perry_transcripts\s*\([^)]*purge_source|["']purge_source["']\s*:/i,
        `${skillName}: must not instruct calling purge_source via MCP`
      );
    }

    // All 16 canonical MCP tools are covered across the 9 skills
    for (const toolName of KNOWN_MCP_TOOLS) {
      assert.ok(seenTools.has(toolName), `Expected at least one skill to document ${toolName}`);
    }
  });

  it("wires each skill to the exact domain tools it owns", async () => {
    const expectedBySkill: Record<(typeof EXPECTED_SKILLS)[number], string[]> = {
      "perry-onboarding": ["perry_onboarding", "perry_profile", "perry_tasks", "perry_trust", "perry_schedule"],
      "perry-briefing": ["perry_session_briefing", "perry_comms_snapshot", "perry_handoff", "perry_schedule", "perry_notify"],
      "perry-tasks-followups": ["perry_tasks", "perry_memory"],
      "perry-comms-calendar": ["perry_comms_snapshot", "perry_trust", "perry_approvals"],
      "perry-life-goals": ["perry_life_tracker"],
      "perry-research-web": ["perry_research"],
      "perry-files-docs": ["perry_files_index", "perry_trust"],
      "perry-migrate": ["perry_handoff", "perry_transcripts"],
      "perry-watchers": ["perry_watchers"],
    };

    for (const skillName of EXPECTED_SKILLS) {
      const content = await readFile(path.join(SKILLS_DIR, skillName, "SKILL.md"), "utf8");
      for (const toolName of expectedBySkill[skillName]) {
        assert.match(
          content,
          new RegExp(`\\b${toolName}\\b`),
          `${skillName}/SKILL.md must reference ${toolName}`
        );
      }
    }
  });

  it("implements perry-onboarding opening phrase, 8 adaptive modules, native UX, and pause/resume", async () => {
    const content = await readFile(path.join(SKILLS_DIR, "perry-onboarding", "SKILL.md"), "utf8");

    assert.match(content, /Кратко расскажи о себе/);
    assert.match(content, /Tell me briefly about yourself/i);
    assert.match(content, /ask_question/);
    assert.match(content, /AskUserQuestion/);
    assert.match(content, /numbered/i);

    for (let i = 1; i <= 8; i += 1) {
      assert.match(content, new RegExp(`^\\s*${i}\\.\\s+`, "m"), `Missing module ${i} in perry-onboarding`);
    }
    for (const moduleSlug of ONBOARDING_MODULES) {
      assert.match(
        content,
        new RegExp(`\`${moduleSlug}\``),
        `Missing canonical ONBOARDING_MODULES slug "${moduleSlug}" in perry-onboarding`
      );
    }

    assert.match(content, /record_turn/);
    assert.match(content, /pause/i);
    assert.match(content, /resume/i);
    assert.match(content, /complete/);
    assert.match(content, /module 2/i);
  });

  it("implements perry-briefing schedule and enriched briefing response contracts accurately", async () => {
    const content = await readFile(path.join(SKILLS_DIR, "perry-briefing", "SKILL.md"), "utf8");
    assert.match(content, /\bonboarding_state\b/);
    assert.match(content, /\bonboarding_summary\b/);
    assert.match(content, /\buser_profile\b/);
    assert.match(content, /\bkey_memories\b/);
    assert.match(content, /\bactive_goals\b/);
    assert.match(content, /\bactive_habits\b/);
    assert.match(content, /\brecent_life_logs\b/);
    assert.match(content, /\bsnooze_count\b/);
    assert.match(content, /\boverdue_days\b/);
    assert.match(content, /\bstale_days\b/);
    assert.match(content, /\bmissed_rituals\b[^\n]*morning[^\n]*evening[^\n]*weekly/i);
    assert.match(content, /\blatest_handoff\b/);
    assert.match(content, /`comms_snapshot` is `null`[\s\S]*`perry_comms_snapshot` `get`/);
    const updateLine = content.split(/\r?\n/).find((line) => line.includes("`update`"));
    assert.ok(updateLine, "Expected `update` line in perry-briefing/SKILL.md");
    assert.match(updateLine, /\benabled_rituals\b/);
    assert.doesNotMatch(updateLine, /\britual_type\b/);
    assert.match(content, /`list_runs`[^\n]*\britual_type\b/);
    assert.match(content, /`record_run`[^\n]*\britual_type\b/);
    assert.doesNotMatch(content, /perry schedule apply`?\s*\(or\s*`?perry sync/i);
    assert.match(content, /`perry schedule apply`/);
    assert.match(content, /`perry sync` only syncs/i);
  });

  it("implements perry-migrate handoff, perry-only archive purge CLI, and out-of-band .perry archive", async () => {
    const content = await readFile(path.join(SKILLS_DIR, "perry-migrate", "SKILL.md"), "utf8");

    assert.match(content, /perry_handoff/);
    assert.match(content, /perry transcripts sync/);
    assert.match(content, /perry transcripts archive --purge-source/);
    assert.match(content, /perry-only/);
    assert.match(content, /perry export/);
    assert.match(content, /perry import/);
    assert.match(content, /\.perry/);
    assert.match(content, /passphrase/i);
    assert.match(content, /never.*chat/i);
  });

  it("implements perry-watchers baseline seeding, auto_act consent, payments ban, and setup contracts", async () => {
    const content = await readFile(path.join(SKILLS_DIR, "perry-watchers", "SKILL.md"), "utf8");

    assert.match(content, /\bperry_watchers\b/);
    assert.match(content, /\bseed_seen_keys\b/);
    assert.match(content, /\bcan_auto_act\b/);
    assert.match(content, /\bconfirmed_auto_act\b/);
    assert.match(content, /\bpayments\b/);
    assert.match(content, /\brender_setup\b/);
    assert.match(content, /\bdeferred_watcher_alerts\b/);
    assert.match(content, /\bdeferred_ready\b/);
    assert.match(content, /perry run-ritual reminders/);
    assert.match(content, /perry watchers gate/);
    assert.match(content, /allowed_tools:\s*\[\]`?\s*(?:is\s*)?(?:\*\*)?rejected/i);
    assert.match(content, /Antigravity Cloud[\s\S]*(?:do not|never|forbid)[^\n]*15[- ]min/i);
    assert.match(content, /perry watchers set-mode <id> auto_act --interactive --data/);
    assert.doesNotMatch(content, /runRitual\("reminders"\)/);
    assert.doesNotMatch(content, /Zero plaintext at rest/i);
    assert.doesNotMatch(content, /\/Users\//);
  });
});

describe("offline keygen page (assets/keygen/index.html)", () => {
  it("is self-contained with zero external HTTP(S) URLs or network APIs", async () => {
    const html = await readFile(KEYGEN_PATH, "utf8");

    assert.match(html, /<!doctype html>/i);
    assert.match(html, /name="viewport"/i);
    assert.match(html, /<style>/i);
    assert.match(html, /<script>/i);

    assert.doesNotMatch(html, /https?:\/\//i, "keygen page must not contain any http:// or https:// URLs");
    assert.doesNotMatch(html, /<script[^>]+src=/i, "keygen page must not load external scripts");
    assert.doesNotMatch(html, /<link[^>]+href=/i, "keygen page must not load external stylesheets/fonts");
    assert.doesNotMatch(html, /@import\b/i, "keygen page must not use CSS @import");
    assert.doesNotMatch(html, /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/);
    assert.doesNotMatch(html, /\beval\s*\(|new\s+Function\s*\(/);
  });

  it("provides bilingual EN/RU UI, 1-tap copy fallback, password manager guidance, and honest warning", async () => {
    const html = await readFile(KEYGEN_PATH, "utf8");

    assert.match(html, /crypto\.getRandomValues/);
    assert.match(html, /Uint8Array\(\s*32\s*\)/);
    assert.match(html, /PERRY_VAULT_KEY/);
    assert.match(html, /iCloud Keychain/);
    assert.match(html, /1Password/);
    assert.match(html, /Bitwarden/);
    assert.match(html, /unrecoverable/i);
    assert.match(html, /невосстановим/i);
    assert.match(html, /clipboard/i);
    assert.match(html, /execCommand/);
    assert.match(html, /Copy/);
    assert.match(html, /Скопировать/);
  });

  it("generates distinct canonical perry_v1_* keys matching vault/crypto format", async () => {
    const html = await readFile(KEYGEN_PATH, "utf8");
    const scriptContent = extractKeygenScript(html);

    const generate = createKeygenRunner(scriptContent, webcrypto as unknown as Crypto);
    const seen = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      const key = generate();
      assert.match(key, KEY_REGEX, `Generated key did not match canonical format: ${key}`);
      assert.ok(!seen.has(key), `Duplicate key generated: ${key}`);
      seen.add(key);
    }

    // Verify canonical unpadded base64url encoding on deterministic byte sequences
    const makeFixedCrypto = (fillFn: (idx: number) => number) =>
      ({
        getRandomValues(arr: Uint8Array) {
          for (let i = 0; i < arr.length; i += 1) arr[i] = fillFn(i);
          return arr;
        },
      }) as unknown as Crypto;

    const seqBytes = Uint8Array.from({ length: 32 }, (_, i) => i);
    const seqGen = createKeygenRunner(scriptContent, makeFixedCrypto((i) => i));
    assert.equal(seqGen(), `perry_v1_${Buffer.from(seqBytes).toString("base64url")}`);

    const ffBytes = new Uint8Array(32).fill(0xff);
    const ffGen = createKeygenRunner(scriptContent, makeFixedCrypto(() => 0xff));
    assert.equal(ffGen(), `perry_v1_${Buffer.from(ffBytes).toString("base64url")}`);
  });
});
