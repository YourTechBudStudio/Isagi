/**
 * Claude Code raw session JSONL stitching, row classification, and compaction extraction. Pure.
 *
 * `getSessionMessages` truncates history before the last compaction boundary and strips raw
 * metadata (`rowSource`, `promptSource`, `origin`, `compactMetadata`, assistant `usage`). Reading
 * the session's JSONL and following `parentUuid ?? logicalParentUuid` back from the active leaf
 * restores earlier turns across every compaction boundary without reviving abandoned branches.
 */
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';

import type { CompactionEntry, ContextSize } from '../../drivers/sdk/index.js';
import {
  type ClaudeRowKind,
  classifyClaudeChainRows,
  claudeRowUuid,
  extractClaudeSkillText,
  parseClaudeJsonlRows,
  rawClaudeRowText,
  walkClaudeActiveChain,
} from '../transcript-chain.js';
import { isRecord, stringField, type UnknownRecord } from './blocks.js';

export { extractClaudeSkillText, type ClaudeRowKind };

/**
 * Reads the undocumented `isCompletedLocalCommand` boolean synthesized by `@anthropic-ai/claude-agent-sdk`'s
 * `getSessionMessages` on genuine local-command and command-stdout rows (never set on user-pasted tags).
 */
export function isCompletedLocalCommandRow(message: SessionMessage): boolean {
  const raw = message as unknown as UnknownRecord;
  return raw['isCompletedLocalCommand'] === true;
}

const COMPACT_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;

/** Extracts `<command-args>` from a `/compact` local command row, or `null` when absent/empty. */
export function extractCompactInstructions(text: string): string | null {
  const match = COMPACT_ARGS_RE.exec(text);
  if (!match) return null;
  const args = (match[1] ?? '').trim();
  return args.length > 0 ? args : null;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.length > 0) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

function isCompactCommandRow(text: string): boolean {
  return /<command-name>\s*\/compact\s*<\/command-name>/.test(text);
}

function assistantUsageInputTokens(row: UnknownRecord): number | null {
  const message = isRecord(row['message']) ? row['message'] : null;
  const usage = isRecord(message?.['usage']) ? message['usage'] : null;
  if (!usage) return null;
  const input = typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : 0;
  const cacheRead =
    typeof usage['cache_read_input_tokens'] === 'number' ? usage['cache_read_input_tokens'] : 0;
  const cacheCreate =
    typeof usage['cache_creation_input_tokens'] === 'number'
      ? usage['cache_creation_input_tokens']
      : 0;
  const total = input + cacheRead + cacheCreate;
  return total > 0 ? total : null;
}

function preservedUuidsOf(meta: UnknownRecord | null): Set<string> {
  const result = new Set<string>();
  const preserved = isRecord(meta?.['preservedMessages']) ? meta['preservedMessages'] : null;
  for (const key of ['allUuids', 'uuids'] as const) {
    const list = preserved?.[key];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item.length > 0) result.add(item);
      }
    }
  }
  return result;
}

export interface StitchedClaudeHistory {
  readonly ok: true;
  /** SessionMessage-compatible rows in chronological order (including `system/compact_boundary` sentinels). */
  readonly messages: ReadonlyArray<SessionMessage>;
  /** Unified uuid-keyed classification for projection and rewind. */
  readonly rowKinds: ReadonlyMap<string, ClaudeRowKind>;
  /** Extracted `CompactionEntry` keyed by boundary `uuid`. */
  readonly compactionsByUuid: ReadonlyMap<string, CompactionEntry>;
  /** UUIDs of rows that preceded the last compaction boundary (including preserved messages). */
  readonly preBoundaryUuids: ReadonlySet<string>;
}

export interface StitchClaudeFailure {
  readonly ok: false;
  readonly reason: 'empty_jsonl' | 'leaf_not_found' | 'missing_parent' | 'broken_chain';
}

export type StitchClaudeResult = StitchedClaudeHistory | StitchClaudeFailure;

function classifySdkOnly(sdkMessages: ReadonlyArray<SessionMessage>): Map<string, ClaudeRowKind> {
  const kinds = new Map<string, ClaudeRowKind>();
  for (let i = 0; i < sdkMessages.length; i += 1) {
    const msg = sdkMessages[i]!;
    if (typeof msg.uuid !== 'string' || msg.uuid.length === 0) continue;
    if (isCompletedLocalCommandRow(msg)) {
      kinds.set(msg.uuid, 'localCommand');
      continue;
    }
    if (msg.type === 'user' && isRecord(msg.message)) {
      const text = rawClaudeRowText(msg.message['content']);
      if (extractClaudeSkillText(text) !== null) {
        const next = sdkMessages[i + 1];
        const nextRaw = next as unknown as UnknownRecord | undefined;
        const nextContent =
          next && isRecord(next.message) ? rawClaudeRowText(next.message['content']) : '';
        if (
          next?.type === 'user' &&
          (nextRaw?.['isMeta'] === true || nextRaw?.['is_meta'] === true) &&
          nextContent.trimStart().startsWith('Base directory for this skill:')
        ) {
          kinds.set(msg.uuid, 'skill');
        }
      }
    }
  }
  return kinds;
}

/**
 * Classifies SDK messages when raw JSONL is unavailable (fallback path). Never matches bash or
 * interrupt rows by text alone; only drops `isCompletedLocalCommand === true` rows and unwraps
 * skills verified by their immediately following `isMeta` skill-expansion row.
 */
export function classifyClaudeSdkMessages(
  sdkMessages: ReadonlyArray<SessionMessage>,
): ReadonlyMap<string, ClaudeRowKind> {
  return classifySdkOnly(sdkMessages);
}

function toSessionMessage(row: UnknownRecord): SessionMessage {
  const uuid = stringField(row, 'uuid') ?? '';
  const type = stringField(row, 'type') ?? 'user';
  const sessionId = stringField(row, 'sessionId') ?? stringField(row, 'session_id') ?? '';
  const parentToolUseId =
    typeof row['parentToolUseId'] === 'string'
      ? row['parentToolUseId']
      : typeof row['parent_tool_use_id'] === 'string'
        ? row['parent_tool_use_id']
        : null;
  // Raw JSONL rows store `message: { role, content, ... }`, or flattened `content` in compact captures.
  const message = isRecord(row['message'])
    ? row['message']
    : {
        role: type === 'assistant' ? 'assistant' : 'user',
        content: row['content'] ?? '',
      };
  return {
    type,
    uuid,
    session_id: sessionId,
    message,
    parent_tool_use_id: parentToolUseId,
    ...(row['isMeta'] === true || row['is_meta'] === true ? { isMeta: true, is_meta: true } : {}),
    ...(row['isCompactSummary'] === true ? { isCompactSummary: true } : {}),
    ...(row['origin'] !== undefined ? { origin: row['origin'] } : {}),
    ...(row['timestamp'] !== undefined ? { timestamp: row['timestamp'] } : {}),
    ...(row['subtype'] !== undefined ? { subtype: row['subtype'] } : {}),
  } as unknown as SessionMessage;
}

/**
 * Parses Claude's raw session JSONL, walks the active branch from `sdkMessages`'s leaf backward
 * across `parentUuid ?? logicalParentUuid`, recovers off-spine parallel `tool_use` / `tool_result`
 * sibling rows without reviving abandoned branches, classifies rows, and extracts every
 * `compact_boundary`.
 *
 * Returns `{ ok: false, reason }` if the JSONL cannot be joined cleanly to `sdkMessages`, so the
 * caller can fall back to `sdkMessages` without ever showing a half-joined history.
 */
export function stitchClaudeSessionJsonl(
  rawJsonl: string,
  sdkMessages: ReadonlyArray<SessionMessage>,
): StitchClaudeResult {
  if (sdkMessages.length === 0) {
    return {
      ok: true,
      messages: [],
      rowKinds: new Map(),
      compactionsByUuid: new Map(),
      preBoundaryUuids: new Set(),
    };
  }

  const parsedRows = parseClaudeJsonlRows(rawJsonl);
  const byUuid = new Map<string, UnknownRecord>();
  for (const row of parsedRows) {
    const uuid = claudeRowUuid(row);
    if (uuid !== null) byUuid.set(uuid, row);
  }

  if (byUuid.size === 0) {
    return { ok: false, reason: 'empty_jsonl' };
  }

  // Find the active leaf UUID from the end of `sdkMessages`.
  let leafUuid: string | null = null;
  for (let i = sdkMessages.length - 1; i >= 0; i -= 1) {
    const uuid = sdkMessages[i]?.uuid;
    if (typeof uuid === 'string' && uuid.length > 0 && byUuid.has(uuid)) {
      leafUuid = uuid;
      break;
    }
  }
  if (leafUuid === null) {
    return { ok: false, reason: 'leaf_not_found' };
  }

  const walked = walkClaudeActiveChain(parsedRows, leafUuid, { strictMissingParent: true });
  if (!walked.ok) {
    return walked;
  }
  const { chain, visited } = walked;

  // Verify every SDK message that exists in the JSONL is present on the walked+recovered chain.
  for (const msg of sdkMessages) {
    const uuid = msg.uuid;
    if (typeof uuid !== 'string' || uuid.length === 0) continue;
    if (byUuid.has(uuid) && !visited.has(uuid)) {
      return { ok: false, reason: 'broken_chain' };
    }
  }

  // Unified uuid-keyed classification combining SDK flags and raw JSONL structural metadata.
  const rowKinds = classifyClaudeChainRows(chain, classifySdkOnly(sdkMessages));

  // Extract compaction entries from `system/compact_boundary` rows on the active chain.
  const compactionsByUuid = new Map<string, CompactionEntry>();
  let sawAssistantSinceLastCompaction = true;
  for (let i = 0; i < chain.length; i += 1) {
    const row = chain[i]!;
    if (row['type'] === 'assistant') {
      sawAssistantSinceLastCompaction = true;
      continue;
    }
    if (row['type'] !== 'system' || row['subtype'] !== 'compact_boundary') continue;
    const uuid = stringField(row, 'uuid');
    if (!uuid) continue;

    const meta = isRecord(row['compactMetadata']) ? row['compactMetadata'] : null;
    const rawTrigger = meta ? stringField(meta, 'trigger') : undefined;
    const trigger = rawTrigger === 'manual' || rawTrigger === 'auto' ? rawTrigger : null;
    // `preTokens` is far too low when nothing has run since the previous compaction; treat as null
    // so Isagi's saved reading fills it and live/reloaded values stay identical.
    const preTokens =
      sawAssistantSinceLastCompaction &&
      meta &&
      typeof meta['preTokens'] === 'number' &&
      Number.isFinite(meta['preTokens'])
        ? meta['preTokens']
        : null;
    sawAssistantSinceLastCompaction = false;
    const durationMs =
      meta && typeof meta['durationMs'] === 'number' && Number.isFinite(meta['durationMs'])
        ? meta['durationMs']
        : null;
    const completedAt = parseTimestampMs(row['timestamp']);
    const preserved = preservedUuidsOf(meta);

    // Manual compaction instructions sit in `<command-args>` of the `/compact` command row after the boundary.
    let instructions: string | null = null;
    if (trigger === 'manual') {
      for (let j = i + 1; j < chain.length; j += 1) {
        const next = chain[j]!;
        if (next['type'] === 'system' && next['subtype'] === 'compact_boundary') break;
        if (next['type'] !== 'user') continue;
        const nextUuid = stringField(next, 'uuid') ?? '';
        if (rowKinds.get(nextUuid) === 'localCommand') {
          const nextContent = isRecord(next['message'])
            ? next['message']['content']
            : next['content'];
          const nextText = rawClaudeRowText(nextContent);
          if (isCompactCommandRow(nextText)) {
            instructions = extractCompactInstructions(nextText);
            break;
          }
        }
      }
    }

    // Restored `after` size: first assistant response actually generated AFTER this compaction
    // (excluding preserved messages, stopping before any subsequent compaction). Never use `postTokens`.
    let after: ContextSize | null = null;
    for (let j = i + 1; j < chain.length; j += 1) {
      const next = chain[j]!;
      if (next['type'] === 'system' && next['subtype'] === 'compact_boundary') break;
      if (next['type'] !== 'assistant') continue;
      const nextUuid = stringField(next, 'uuid') ?? '';
      if (preserved.has(nextUuid)) continue;
      const tokens = assistantUsageInputTokens(next);
      if (tokens !== null) {
        after = { tokens, estimated: true, groups: null };
        break;
      }
    }

    compactionsByUuid.set(uuid, {
      _tag: 'compaction',
      parentToolUseId: null,
      id: uuid,
      trigger,
      before: preTokens !== null ? { tokens: preTokens, estimated: false, groups: null } : null,
      after,
      durationMs,
      instructions,
      completedAt,
    });
  }

  // Convert active-chain `user`, `assistant`, and `system/compact_boundary` rows into SessionMessages.
  const messages: SessionMessage[] = [];
  const emittedUuids = new Set<string>();
  for (const row of chain) {
    const uuid = stringField(row, 'uuid') ?? '';
    if (uuid.length > 0 && emittedUuids.has(uuid)) continue;
    if (row['type'] === 'user' || row['type'] === 'assistant') {
      if (uuid.length > 0) emittedUuids.add(uuid);
      messages.push(toSessionMessage(row));
    } else if (row['type'] === 'system' && row['subtype'] === 'compact_boundary') {
      if (uuid.length > 0) emittedUuids.add(uuid);
      messages.push(toSessionMessage(row));
    }
  }

  // Collect UUIDs that preceded the last compaction boundary (including preserved messages)
  // so rewind can refuse targets or resume points from before the last boundary.
  const preBoundaryUuids = new Set<string>();
  let lastBoundaryIdx = -1;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const row = chain[i]!;
    if (row['type'] === 'system' && row['subtype'] === 'compact_boundary') {
      lastBoundaryIdx = i;
      const meta = isRecord(row['compactMetadata']) ? row['compactMetadata'] : null;
      for (const u of preservedUuidsOf(meta)) preBoundaryUuids.add(u);
      break;
    }
  }
  if (lastBoundaryIdx >= 0) {
    for (let i = 0; i <= lastBoundaryIdx; i += 1) {
      const uuid = stringField(chain[i]!, 'uuid');
      if (uuid && uuid.length > 0) preBoundaryUuids.add(uuid);
    }
  }

  return { ok: true, messages, rowKinds, compactionsByUuid, preBoundaryUuids };
}
