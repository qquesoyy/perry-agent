import type { VaultEventEnvelope } from "../types.js";

function collectSearchText(value: unknown, parts: string[]): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    parts.push(value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    parts.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSearchText(item, parts);
    }
    return;
  }
  if (typeof value === "object") {
    for (const val of Object.values(value)) {
      collectSearchText(val, parts);
    }
  }
}

export function searchRecords<T>(
  records: VaultEventEnvelope<T>[],
  query: string,
  opts?: { limit?: number; sinceMs?: number }
): VaultEventEnvelope<T>[] {
  const limit = opts?.limit;
  if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
    return [];
  }
  const sinceMs = opts?.sinceMs;
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results: VaultEventEnvelope<T>[] = [];

  for (const record of records) {
    if (record.tombstone === true) continue;
    if (sinceMs !== undefined && record.timestamp_ms < sinceMs) continue;

    if (terms.length > 0) {
      const parts: string[] = [record.id, record.kind];
      collectSearchText(record.data, parts);
      const haystack = parts.join(" ").toLowerCase();
      if (!terms.every((term) => haystack.includes(term))) continue;
    }

    results.push(record);
    if (limit !== undefined && results.length >= limit) {
      break;
    }
  }

  return results;
}
