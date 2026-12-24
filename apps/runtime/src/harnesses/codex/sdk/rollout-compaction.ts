/**
 * One-shot Codex rollout parser for compaction before/after token sizes. Pure.
 *
 * Reads `compacted`, `event_msg/item_completed` (`ContextCompaction`), and `event_msg/token_count`
 * records in file order. Matches by `item_completed` id; for legacy threads without `item_completed`,
 * falls back to ordinal position only when the count of `compacted` records equals the count of
 * `contextCompaction` items.
 */
import type { ContextSize } from '../../drivers/sdk/index.js';

export interface CodexRolloutCompactionSizes {
  readonly before: ContextSize | null;
  readonly after: ContextSize | null;
}

interface ParsedCompactionRecord {
  itemId: string | null;
  beforeTokens: number | null;
  afterTokens: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Extracts `{ before, after }` token sizes for each `contextCompaction` item id from raw rollout
 * JSONL content. Never reads `after` past a subsequent compaction, and skips the immediate
 * zero-input/zero-output estimate written right after compacting.
 */
export function parseCodexRolloutCompactionSizes(
  rawJsonl: string,
  compactionItemIds: readonly string[],
): ReadonlyMap<string, CodexRolloutCompactionSizes> {
  if (compactionItemIds.length === 0) return new Map();

  const records: ParsedCompactionRecord[] = [];
  let active: ParsedCompactionRecord | null = null;

  for (const line of rawJsonl.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;

    const topType = parsed['type'];
    const payload = isRecord(parsed['payload']) ? parsed['payload'] : null;

    if (topType === 'compacted') {
      const latestUsageRecord = isRecord(payload?.['latest_token_usage_record'])
        ? payload['latest_token_usage_record']
        : null;
      const usage = isRecord(latestUsageRecord?.['usage']) ? latestUsageRecord['usage'] : null;
      const beforeTokens = numberOrNull(usage?.['input_tokens']);
      active = {
        itemId: null,
        beforeTokens: beforeTokens !== null && beforeTokens > 0 ? beforeTokens : null,
        afterTokens: null,
      };
      records.push(active);
      continue;
    }

    if (topType !== 'event_msg' || !payload || active === null) continue;
    const payloadType = payload['type'];

    if (payloadType === 'item_completed') {
      const item = isRecord(payload['item']) ? payload['item'] : null;
      if (
        item &&
        (item['type'] === 'ContextCompaction' || item['type'] === 'contextCompaction') &&
        typeof item['id'] === 'string' &&
        item['id'].length > 0 &&
        active.itemId === null
      ) {
        active.itemId = item['id'];
      }
      continue;
    }

    if (payloadType === 'token_count' && active.afterTokens === null) {
      const info = isRecord(payload['info']) ? payload['info'] : null;
      const lastUsage = isRecord(info?.['last_token_usage']) ? info['last_token_usage'] : null;
      if (!lastUsage) continue;
      const inputTokens = numberOrNull(lastUsage['input_tokens']) ?? 0;
      const outputTokens = numberOrNull(lastUsage['output_tokens']) ?? 0;
      // Skip the immediate post-compaction estimate (`input_tokens === 0 && output_tokens === 0`).
      if (inputTokens === 0 && outputTokens === 0) continue;
      if (inputTokens > 0) {
        active.afterTokens = inputTokens;
      }
    }
  }

  const byItemId = new Map<string, ParsedCompactionRecord>();
  for (const record of records) {
    if (record.itemId !== null) {
      byItemId.set(record.itemId, record);
    }
  }

  const canMatchByOrdinal = records.length === compactionItemIds.length;
  const result = new Map<string, CodexRolloutCompactionSizes>();
  for (let i = 0; i < compactionItemIds.length; i += 1) {
    const id = compactionItemIds[i]!;
    const matched = byItemId.get(id) ?? (canMatchByOrdinal ? records[i] : undefined);
    if (!matched) continue;
    result.set(id, {
      before:
        matched.beforeTokens !== null
          ? { tokens: matched.beforeTokens, estimated: false, groups: null }
          : null,
      after:
        matched.afterTokens !== null
          ? { tokens: matched.afterTokens, estimated: true, groups: null }
          : null,
    });
  }
  return result;
}
