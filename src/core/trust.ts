import { randomUUID } from "node:crypto";
import {
  TRUST_CATEGORIES,
  type ApprovalRecord,
  type TranscriptPlatform,
  type TrustCategory,
  type TrustMode,
  type TrustPolicyData,
} from "../types.js";
import type { VaultStore } from "../vault/store.js";

export const TRUST_MODES = ["auto", "ask", "deny"] as const;

const VALID_CATEGORIES = new Set<string>(TRUST_CATEGORIES);
const VALID_MODES = new Set<string>(TRUST_MODES);
const VALID_OUTCOMES = new Set<string>(["executed", "declined", "failed"]);
const SAFE_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const AUDIT_HISTORY_CONCURRENCY = 16;

const TRUST_RANK: Record<TrustMode, number> = {
  auto: 0,
  ask: 1,
  deny: 2,
};

export const DEFAULT_TRUST_POLICIES: Readonly<Record<TrustCategory, TrustMode>> =
  Object.freeze({
    read_only: "auto",
    drafts_and_vault: "auto",
    file_organize: "ask",
    comms_send: "ask",
    calendar_write: "ask",
    file_delete: "ask",
    web_submit: "ask",
    payments: "deny",
  });

export class TrustEscalationForbiddenError extends Error {
  constructor(category: TrustCategory, currentMode: TrustMode, requestedMode: TrustMode) {
    super(
      `Trust escalation forbidden for "${category}": cannot loosen from "${currentMode}" to "${requestedMode}". Use out-of-band confirmation instead.`
    );
    this.name = "TrustEscalationForbiddenError";
  }
}

export interface ApprovalRequestInput {
  category: TrustCategory;
  action: string;
  target?: string;
  preview: string;
  impact?: string;
  platform?: TranscriptPlatform | string;
}

export type ApprovalOutcome = "executed" | "declined" | "failed";

export interface DirectOutcomeInput {
  category: TrustCategory;
  action: string;
  status: "executed" | "failed";
  target?: string;
  preview: string;
  impact?: string;
  note?: string;
  platform?: TranscriptPlatform | string;
  executed_at?: string;
}

function assertTrustCategory(category: string): asserts category is TrustCategory {
  if (!VALID_CATEGORIES.has(category)) {
    throw new Error(`Invalid trust category: ${category}`);
  }
}

function assertTrustMode(mode: string): asserts mode is TrustMode {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid trust mode: ${mode}`);
  }
}

function assertApprovalOutcome(outcome: string): asserts outcome is ApprovalOutcome {
  if (!VALID_OUTCOMES.has(outcome)) {
    throw new Error(`Invalid approval outcome: ${outcome}`);
  }
}

function assertSafeApprovalId(approvalId: string): void {
  if (typeof approvalId !== "string" || !SAFE_ID_REGEX.test(approvalId)) {
    throw new Error("Invalid approvalId: must be a safe opaque identifier");
  }
}

function assertNonEmptyText(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

export class TrustManager {
  private readonly store: VaultStore;
  private readonly approvalLocks = new Map<string, Promise<void>>();

  constructor(store: VaultStore) {
    this.store = store;
  }

  private async withApprovalLock<T>(
    approvalId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const previous = this.approvalLocks.get(approvalId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.approvalLocks.set(approvalId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.approvalLocks.get(approvalId) === tail) {
        this.approvalLocks.delete(approvalId);
      }
    }
  }

  async check(category: TrustCategory): Promise<{ mode: TrustMode; allowed: boolean }> {
    assertTrustCategory(category);
    const stored = await this.store.get<TrustPolicyData>("trust_policy", category);
    let mode: TrustMode = DEFAULT_TRUST_POLICIES[category];
    if (stored) {
      assertTrustMode(stored.data.mode);
      mode = stored.data.mode;
    }
    return { mode, allowed: mode === "auto" };
  }

  async listPolicies(): Promise<Record<TrustCategory, TrustMode>> {
    const policies: Record<TrustCategory, TrustMode> = { ...DEFAULT_TRUST_POLICIES };
    const storedList = await this.store.list<TrustPolicyData>("trust_policy");
    // store.list() returns newest-first; iterate oldest-to-newest so newer wins.
    for (let i = storedList.length - 1; i >= 0; i -= 1) {
      const env = storedList[i];
      if (
        VALID_CATEGORIES.has(env.data.category) &&
        env.id === env.data.category
      ) {
        assertTrustMode(env.data.mode);
        policies[env.data.category] = env.data.mode;
      }
    }
    return policies;
  }

  async tighten(category: TrustCategory, mode: TrustMode): Promise<TrustMode> {
    assertTrustCategory(category);
    assertTrustMode(mode);
    return this.withApprovalLock(`policy:${category}`, async () => {
      const current = await this.check(category);
      if (TRUST_RANK[mode] < TRUST_RANK[current.mode]) {
        throw new TrustEscalationForbiddenError(category, current.mode, mode);
      }
      if (mode === current.mode) {
        return mode;
      }
      const data: TrustPolicyData = {
        category,
        mode,
        updated_at: new Date().toISOString(),
        updated_by: "agent_tighten",
      };
      await this.store.put("trust_policy", category, data, { mergeFields: false });
      return mode;
    });
  }

  async setPolicyOutOfBand(category: TrustCategory, mode: TrustMode): Promise<TrustMode> {
    assertTrustCategory(category);
    assertTrustMode(mode);
    const data: TrustPolicyData = {
      category,
      mode,
      updated_at: new Date().toISOString(),
      updated_by: "out_of_band",
    };
    await this.store.put("trust_policy", category, data, { mergeFields: false });
    return mode;
  }

  async requestApproval(input: ApprovalRequestInput): Promise<ApprovalRecord> {
    assertTrustCategory(input.category);
    const action = assertNonEmptyText(input.action, "action");
    const preview = assertNonEmptyText(input.preview, "preview");
    const approvalId = randomUUID();
    const record: ApprovalRecord = {
      approval_id: approvalId,
      status: "pending",
      category: input.category,
      action,
      ...(input.target !== undefined ? { target: input.target } : {}),
      preview,
      ...(input.impact !== undefined ? { impact: input.impact } : {}),
      requested_at: new Date().toISOString(),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    };
    await this.store.put("approval", approvalId, record, { mergeFields: false });
    return record;
  }

  async recordOutcome(
    approvalId: string,
    outcome: ApprovalOutcome,
    note?: string
  ): Promise<ApprovalRecord> {
    assertSafeApprovalId(approvalId);
    assertApprovalOutcome(outcome);
    return this.withApprovalLock(approvalId, async () => {
      const existing = await this.store.get<ApprovalRecord>("approval", approvalId);
      if (!existing) {
        throw new Error(`Approval not found: ${approvalId}`);
      }
      if (existing.data.status !== "pending") {
        throw new Error(
          `Approval ${approvalId} is already resolved with status "${existing.data.status}"`
        );
      }
      const updated: ApprovalRecord = {
        ...existing.data,
        status: outcome,
        resolved_at: new Date().toISOString(),
        ...(note !== undefined ? { outcome_note: note } : {}),
      };
      await this.store.put("approval", approvalId, updated, { mergeFields: false });
      return updated;
    });
  }

  async recordDirectOutcome(input: DirectOutcomeInput): Promise<ApprovalRecord> {
    assertTrustCategory(input.category);
    if (input.status !== "executed" && input.status !== "failed") {
      throw new Error(`Invalid direct outcome status: ${String(input.status)}`);
    }
    const action = assertNonEmptyText(input.action, "action");
    const preview = assertNonEmptyText(input.preview, "preview");
    const executedAt =
      input.executed_at !== undefined
        ? assertNonEmptyText(input.executed_at, "executed_at")
        : new Date().toISOString();
    if (!Number.isFinite(Date.parse(executedAt))) {
      throw new Error("executed_at must be a valid timestamp");
    }
    const approvalId = randomUUID();
    const record: ApprovalRecord = {
      approval_id: approvalId,
      status: input.status,
      category: input.category,
      action,
      ...(input.target !== undefined ? { target: input.target } : {}),
      preview,
      ...(input.impact !== undefined ? { impact: input.impact } : {}),
      requested_at: executedAt,
      resolved_at: executedAt,
      ...(input.note !== undefined ? { outcome_note: input.note } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    };
    await this.store.put("approval", approvalId, record, { mergeFields: false });
    return record;
  }

  async listPending(): Promise<ApprovalRecord[]> {
    const records = await this.store.list<ApprovalRecord>("approval");
    return records
      .filter((env) => env.data.status === "pending")
      .map((env) => env.data);
  }

  async auditLog(limit?: number): Promise<ApprovalRecord[]> {
    if (limit !== undefined) {
      if (!Number.isFinite(limit) || limit <= 0) {
        return [];
      }
    }
    const records = await this.store.list<ApprovalRecord>("approval", {
      includeDeleted: true,
    });
    const events = [];
    for (let i = 0; i < records.length; i += AUDIT_HISTORY_CONCURRENCY) {
      const batch = records.slice(i, i + AUDIT_HISTORY_CONCURRENCY);
      const histories = await Promise.all(
        batch.map((env) => this.store.getHistory<ApprovalRecord>("approval", env.id))
      );
      for (const history of histories) {
        events.push(...history);
      }
    }
    events.sort((a, b) => {
      if (a.timestamp_ms !== b.timestamp_ms) {
        return b.timestamp_ms - a.timestamp_ms;
      }
      if (a.data.status !== b.data.status) {
        if (a.data.status === "pending") return 1;
        if (b.data.status === "pending") return -1;
      }
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });
    const sliced = limit !== undefined ? events.slice(0, Math.floor(limit)) : events;
    return sliced.map((env) => env.data);
  }
}
