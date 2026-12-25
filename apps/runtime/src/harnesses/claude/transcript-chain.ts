/**
 * Shared pure Claude Code native JSONL chain walking and row classification.
 *
 * Used by both `conversation.ts` (harness-level conversation & reply reading, terminal rewind
 * invalidation) and `sdk/history-jsonl.ts` (SDK GUI history stitching & compaction extraction)
 * so both readers share one active-branch walk, parallel `tool_use`/`tool_result` sibling
 * recovery, `logicalParentUuid` compaction traversal, and structural user-row classification.
 */

export type ClaudeJsonlRow = Record<string, unknown>;
export type ClaudeRowKind = 'localCommand' | 'bash' | 'interrupt' | 'skill' | 'normal';

export interface WalkClaudeChainSuccess {
  readonly ok: true;
  /** Active-branch rows in chronological order, including recovered parallel tool siblings. */
  readonly chain: readonly ClaudeJsonlRow[];
  /** UUIDs on the primary spine from root to leaf. */
  readonly spineSet: ReadonlySet<string>;
  /** All UUIDs included in `chain` (spine + recovered off-spine siblings). */
  readonly visited: ReadonlySet<string>;
}

export interface WalkClaudeChainFailure {
  readonly ok: false;
  readonly reason: 'leaf_not_found' | 'missing_parent';
}

export type WalkClaudeChainResult = WalkClaudeChainSuccess | WalkClaudeChainFailure;

const SKILL_ENVELOPE_RE =
  /^\s*(?:<command-message>([\s\S]*?)<\/command-message>\s*)?<command-name>([\s\S]*?)<\/command-name>(?:\s*<command-message>([\s\S]*?)<\/command-message>)?(?:\s*<command-args>([\s\S]*?)<\/command-args>)?\s*$/;

/** Extracts `/skill-name args` from a Claude skill command envelope, or `null` if not an envelope. */
export function extractClaudeSkillText(text: string): string | null {
  const match = SKILL_ENVELOPE_RE.exec(text);
  if (!match) return null;
  const name = (match[2] ?? '').trim();
  if (!name.startsWith('/')) return null;
  const args = (match[4] ?? '').trim();
  return args.length > 0 ? `${name} ${args}` : name;
}

export function parseClaudeJsonlRows(raw: string): readonly ClaudeJsonlRow[] {
  const rows: ClaudeJsonlRow[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) rows.push(parsed);
    } catch {
      // Transcript parsing is best effort; skip malformed native entries.
    }
  }
  return rows;
}

export function claudeRowUuid(row: ClaudeJsonlRow): string | null {
  return nonEmptyStringField(row, 'uuid');
}

export function claudeRowParentUuid(row: ClaudeJsonlRow): string | null {
  return nonEmptyStringField(row, 'parentUuid') ?? nonEmptyStringField(row, 'logicalParentUuid');
}

/** Extracts text from a Claude row's `content` (string or array of content blocks). */
export function rawClaudeRowText(content: unknown): string {
  if (typeof content === 'string') return content;
  return blocksOf(content)
    .flatMap((block) => {
      if (block['type'] !== 'text') return [];
      const value = block['text'];
      return typeof value === 'string' ? [value] : [];
    })
    .join('\n\n');
}

export function hasLocalCommandTag(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith('<command-name>') ||
    trimmed.startsWith('<command-message>') ||
    trimmed.startsWith('<local-command-stdout>') ||
    trimmed.startsWith('<local-command-stderr>')
  );
}

/**
 * Local CLI commands start with `<command-name>` (even when followed by `<command-message>`, e.g.
 * `/compact`) or `<local-command-stdout>` / `<local-command-stderr>`. Skill invocations start with
 * `<command-message>` followed by `<command-name>`.
 */
function isStandaloneLocalCommandText(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith('<command-name>') ||
    trimmed.startsWith('<local-command-stdout>') ||
    trimmed.startsWith('<local-command-stderr>')
  );
}

export function hasBashTag(text: string): boolean {
  const trimmed = text.trimStart();
  return (
    trimmed.startsWith('<bash-input>') ||
    trimmed.startsWith('<bash-stdout>') ||
    trimmed.startsWith('<bash-stderr>')
  );
}

export function isInterruptedMarkerText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed === '[Request interrupted by user]' ||
    trimmed === '[Request interrupted by user for tool use]'
  );
}

/**
 * True when a user row carries an explicit prompt-origin marker (`promptSource`, `turnOrigin: 'sdk'`,
 * or `origin` other than `task-notification`). Claude Code 2.1.357 SDK prompts emit
 * `turnOrigin: 'sdk'` without `promptSource` or `origin`.
 */
export function hasExplicitPromptOrigin(row: ClaudeJsonlRow): boolean {
  if (nonEmptyStringField(row, 'promptSource') !== null) return true;
  if (nonEmptyStringField(row, 'turnOrigin') === 'sdk') return true;
  const origin = row['origin'];
  if (origin === undefined || origin === null) return false;
  if (isRecord(origin) && origin['kind'] === 'task-notification') return false;
  return true;
}

function rowContent(row: ClaudeJsonlRow): unknown {
  const message = isRecord(row['message']) ? row['message'] : null;
  return message ? message['content'] : row['content'];
}

function hasPromptContent(content: unknown): boolean {
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  const blocks = blocksOf(content);
  if (blocks.some((block) => block['type'] === 'tool_result')) return false;
  return blocks.some(
    (block) =>
      block['type'] === 'image' ||
      (block['type'] === 'text' &&
        typeof block['text'] === 'string' &&
        block['text'].trim().length > 0),
  );
}

function isNonPromptUserMeta(row: ClaudeJsonlRow, text: string): boolean {
  if (row['isSidechain'] === true) return true;
  if (
    row['isMeta'] === true ||
    row['is_meta'] === true ||
    row['isCompactSummary'] === true ||
    row['turnCompanion'] === true
  ) {
    return true;
  }
  const origin = row['origin'];
  if (isRecord(origin) && origin['kind'] === 'task-notification') return true;
  if (text.trimStart().startsWith('<task-notification>')) return true;
  return false;
}

/**
 * Unified structural classification of `user` rows along a chronological Claude JSONL chain.
 *
 * Returns a map of `uuid -> ClaudeRowKind` for special rows (`localCommand`, `bash`, `interrupt`,
 * `skill`); omitted user rows are normal (or non-prompt meta/tool_result rows). Callers may pass
 * `initialKinds` to layer SDK-synthesized flags (such as `isCompletedLocalCommand`) on top.
 */
export function classifyClaudeChainRows(
  chain: readonly ClaudeJsonlRow[],
  initialKinds?: ReadonlyMap<string, ClaudeRowKind>,
): Map<string, ClaudeRowKind> {
  const rowKinds = new Map<string, ClaudeRowKind>(initialKinds);
  let inLocalCommandCaveat = false;

  for (const row of chain) {
    const type = nonEmptyStringField(row, 'type');
    if (type !== 'user') {
      if (type === 'assistant') inLocalCommandCaveat = false;
      continue;
    }

    const uuid = claudeRowUuid(row) ?? '';
    const text = rawClaudeRowText(rowContent(row));
    const isMeta = row['isMeta'] === true || row['is_meta'] === true;
    const promptSource = nonEmptyStringField(row, 'promptSource');
    const hasPromptOrigin = hasExplicitPromptOrigin(row);

    if (isMeta && text.trimStart().startsWith('<local-command-caveat>')) {
      inLocalCommandCaveat = true;
      continue;
    }

    if (rowKinds.get(uuid) === 'localCommand' || row['isCompletedLocalCommand'] === true) {
      if (uuid.length > 0) rowKinds.set(uuid, 'localCommand');
      continue;
    }

    // Preserve skills already verified by `classifySdkOnly` (via their following `isMeta` expansion).
    if (rowKinds.get(uuid) === 'skill') {
      inLocalCommandCaveat = false;
      continue;
    }

    // Rows without explicit prompt origin (`promptSource`, `turnOrigin: 'sdk'`, `origin`) that
    // start with synthetic CLI tags are classified regardless of `rowSource` so pre-`rowSource`
    // CLI transcripts and SDK transcripts agree.
    if (!hasPromptOrigin && !isMeta) {
      if (inLocalCommandCaveat && hasLocalCommandTag(text)) {
        if (uuid.length > 0) rowKinds.set(uuid, 'localCommand');
        continue;
      }
      if (hasBashTag(text)) {
        inLocalCommandCaveat = false;
        if (uuid.length > 0) rowKinds.set(uuid, 'bash');
        continue;
      }
      if (isInterruptedMarkerText(text)) {
        inLocalCommandCaveat = false;
        if (uuid.length > 0) rowKinds.set(uuid, 'interrupt');
        continue;
      }
      if (isStandaloneLocalCommandText(text)) {
        if (uuid.length > 0) rowKinds.set(uuid, 'localCommand');
        continue;
      }
    }

    // Any real human/SDK prompt ends a local-command caveat span.
    if (hasPromptOrigin) {
      inLocalCommandCaveat = false;
    }

    // Skill typed as `/skill args`: has `<command-message>` + `<command-name>`, no `promptSource`,
    // and is not a local command.
    if (!isMeta && !promptSource && rowKinds.get(uuid) !== 'localCommand') {
      if (extractClaudeSkillText(text) !== null && text.includes('<command-message>')) {
        if (uuid.length > 0) rowKinds.set(uuid, 'skill');
      }
    }
  }

  return rowKinds;
}

/**
 * True when a JSONL row represents a real user prompt (typed, SDK, image, or skill invocation)
 * rather than a tool-result carrier, meta/companion row, sidechain row, task notification, or
 * local command / bash / interrupt output.
 *
 * When `rowKinds` from `classifyClaudeChainRows` is supplied, uses its caveat-aware classification
 * so both readers share identical user-row classification.
 */
export function isClaudeUserPromptRow(
  row: ClaudeJsonlRow,
  rowKinds?: ReadonlyMap<string, ClaudeRowKind>,
): boolean {
  if (row['type'] !== 'user') return false;
  if (row['isCompletedLocalCommand'] === true) return false;

  const content = rowContent(row);
  if (!hasPromptContent(content)) return false;

  const text = rawClaudeRowText(content);
  if (isNonPromptUserMeta(row, text)) return false;

  const uuid = claudeRowUuid(row);
  if (uuid !== null && rowKinds !== undefined) {
    const kind = rowKinds.get(uuid);
    if (kind === 'localCommand' || kind === 'bash' || kind === 'interrupt') return false;
    if (kind === 'skill') return true;
  }

  if (hasExplicitPromptOrigin(row)) return true;

  if (hasBashTag(text) || isInterruptedMarkerText(text) || isStandaloneLocalCommandText(text)) {
    return false;
  }

  return true;
}

/**
 * Walks backward from `leafUuid` via `parentUuid ?? logicalParentUuid`, then recovers off-spine
 * parallel `tool_use` / `tool_result` sibling rows in chronological order without reviving
 * abandoned branches.
 */
export function walkClaudeActiveChain(
  rows: readonly ClaudeJsonlRow[],
  leafUuid: string,
  options?: { readonly strictMissingParent?: boolean },
): WalkClaudeChainResult {
  const strictMissingParent = options?.strictMissingParent ?? false;
  const byUuid = indexRowsByUuid(rows);
  if (!byUuid.has(leafUuid)) {
    return { ok: false, reason: 'leaf_not_found' };
  }

  const spine: ClaudeJsonlRow[] = [];
  const visited = new Set<string>();
  let currentUuid: string | null = leafUuid;
  while (currentUuid !== null) {
    if (visited.has(currentUuid)) break;
    const row = byUuid.get(currentUuid);
    if (!row) {
      if (strictMissingParent) return { ok: false, reason: 'missing_parent' };
      break;
    }
    visited.add(currentUuid);
    spine.push(row);
    const nextUuid = claudeRowParentUuid(row);
    if (nextUuid !== null && !byUuid.has(nextUuid)) {
      if (strictMissingParent) return { ok: false, reason: 'missing_parent' };
      break;
    }
    currentUuid = nextUuid;
  }
  spine.reverse();

  // Recover off-spine parallel tool-call siblings:
  // 1) assistant rows sharing a `message.id` with an active-spine assistant row
  // 2) user `tool_result` rows answering an active `tool_use` id whose parent is on the active graph
  const spineSet = new Set(visited);
  const activeAssistantMsgIds = new Set<string>();
  const activeToolUseIds = new Set<string>();
  for (const row of spine) {
    const msgId = assistantMessageIdOf(row);
    if (msgId !== null) activeAssistantMsgIds.add(msgId);
    for (const id of toolUseIdsOf(row)) activeToolUseIds.add(id);
  }

  const recoveredByParent = new Map<string, ClaudeJsonlRow[]>();
  const addRecovered = (row: ClaudeJsonlRow, parentKey: string) => {
    const uuid = claudeRowUuid(row) ?? '';
    visited.add(uuid);
    const list = recoveredByParent.get(parentKey) ?? [];
    list.push(row);
    recoveredByParent.set(parentKey, list);
    for (const id of toolUseIdsOf(row)) activeToolUseIds.add(id);
  };

  let progress = true;
  while (progress) {
    progress = false;
    for (const row of rows) {
      const uuid = claudeRowUuid(row);
      if (!uuid || visited.has(uuid)) continue;
      const parentUuid = nonEmptyStringField(row, 'parentUuid');
      if (!parentUuid || !visited.has(parentUuid)) continue;

      const msgId = assistantMessageIdOf(row);
      if (msgId !== null && activeAssistantMsgIds.has(msgId)) {
        addRecovered(row, parentUuid);
        progress = true;
        continue;
      }

      const resultIds = toolResultIdsOf(row);
      if (resultIds.length > 0 && resultIds.some((id) => activeToolUseIds.has(id))) {
        addRecovered(row, parentUuid);
        progress = true;
      }
    }
  }

  // Splice recovered off-spine siblings immediately after their parent (recursively in file order)
  // so every parallel tool call and its result stay in chronological order without reviving
  // abandoned branches.
  const chain: ClaudeJsonlRow[] = [];
  const emittedInChain = new Set<string>();
  const emitWithRecovered = (row: ClaudeJsonlRow) => {
    const uuid = claudeRowUuid(row) ?? '';
    if (uuid.length > 0 && emittedInChain.has(uuid)) return;
    if (uuid.length > 0) emittedInChain.add(uuid);
    chain.push(row);
    const children = uuid.length > 0 ? recoveredByParent.get(uuid) : undefined;
    if (children) {
      for (const child of children) {
        const childUuid = claudeRowUuid(child) ?? '';
        if (!spineSet.has(childUuid)) {
          emitWithRecovered(child);
        }
      }
    }
  };
  for (const row of spine) {
    emitWithRecovered(row);
  }

  return { ok: true, chain, spineSet, visited };
}

/**
 * Selects the active branch of a raw Claude JSONL transcript when no external SDK message list is
 * present. Returns `rows` linearly for flat transcripts that carry no parent links or when a
 * markerless transcript has a broken parent link.
 */
export function selectClaudeActiveEntries(
  rows: readonly ClaudeJsonlRow[],
): readonly ClaudeJsonlRow[] {
  const hasParentLinks = rows.some((row) => claudeRowParentUuid(row) !== null);
  if (!hasParentLinks) return rows;

  const byUuid = indexRowsByUuid(rows);
  const marker = latestLastPromptMarker(rows);
  const hasUsableMarker = marker !== null && byUuid.has(marker.leafUuid);
  const leafUuid = hasUsableMarker
    ? (postMarkerLeafUuid(rows, marker, byUuid) ?? marker.leafUuid)
    : latestConversationalLeafUuid(rows);
  if (!leafUuid) return rows;

  const walked = walkClaudeActiveChain(rows, leafUuid, {
    strictMissingParent: !hasUsableMarker,
  });
  return walked.ok ? walked.chain : rows;
}

function latestLastPromptMarker(rows: readonly ClaudeJsonlRow[]) {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.['type'] !== 'last-prompt') continue;
    const leafUuid = nonEmptyStringField(row, 'leafUuid');
    if (leafUuid) return { index, leafUuid };
  }
  return null;
}

/**
 * Finds the active leaf appended after a `last-prompt` marker.
 *
 * Advances the candidate leaf only to:
 * - a real user prompt (e.g. a rewind branch started after a stale marker),
 * - a non-sidechain `assistant` entry (e.g. sibling continuation after parallel `tool_use`/`tool_result`
 *   where `last-prompt` was written on an earlier parallel `tool_result`), or
 * - a strict descendant of the current candidate leaf (e.g. trailing `system` or `tool_result` rows).
 *
 * Unrelated non-conversational forks (such as local CLI `/copy` or `/compact` forked from root)
 * never advance the leaf, even when they appear after a post-marker assistant entry. Standalone
 * classification (without `rowKinds`) suffices here because local commands start with
 * `<command-name>`, never `<command-message>`.
 */
function postMarkerLeafUuid(
  rows: readonly ClaudeJsonlRow[],
  marker: { readonly index: number; readonly leafUuid: string },
  byUuid: ReadonlyMap<string, ClaudeJsonlRow>,
): string | null {
  let candidateLeafUuid = marker.leafUuid;
  let moved = false;
  for (let index = marker.index + 1; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row || row['isSidechain'] === true) continue;
    const uuid = claudeRowUuid(row);
    if (!uuid) continue;
    if (
      isClaudeUserPromptRow(row) ||
      row['type'] === 'assistant' ||
      descendsFrom(uuid, candidateLeafUuid, byUuid)
    ) {
      candidateLeafUuid = uuid;
      moved = true;
    }
  }
  return moved ? candidateLeafUuid : null;
}

function latestConversationalLeafUuid(rows: readonly ClaudeJsonlRow[]): string | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row || row['isSidechain'] === true) continue;
    if (row['type'] !== 'assistant' && !isClaudeUserPromptRow(row)) continue;
    const uuid = claudeRowUuid(row);
    if (uuid) return uuid;
  }
  return null;
}

function descendsFrom(
  uuid: string,
  ancestorUuid: string,
  byUuid: ReadonlyMap<string, ClaudeJsonlRow>,
): boolean {
  const visited = new Set<string>();
  let current = byUuid.get(uuid);
  while (current) {
    const currentUuid = claudeRowUuid(current);
    if (!currentUuid || visited.has(currentUuid)) return false;
    if (currentUuid === ancestorUuid) return true;
    visited.add(currentUuid);
    const parentUuid = claudeRowParentUuid(current);
    current = parentUuid ? byUuid.get(parentUuid) : undefined;
  }
  return false;
}

function indexRowsByUuid(rows: readonly ClaudeJsonlRow[]): Map<string, ClaudeJsonlRow> {
  const byUuid = new Map<string, ClaudeJsonlRow>();
  for (const row of rows) {
    const uuid = claudeRowUuid(row);
    if (uuid) byUuid.set(uuid, row);
  }
  return byUuid;
}

function assistantMessageIdOf(row: ClaudeJsonlRow): string | null {
  if (row['type'] !== 'assistant') return null;
  const msg = isRecord(row['message']) ? row['message'] : null;
  return msg ? nonEmptyStringField(msg, 'id') : null;
}

function toolUseIdsOf(row: ClaudeJsonlRow): readonly string[] {
  if (row['type'] !== 'assistant') return [];
  const content = rowContent(row);
  const ids: string[] = [];
  for (const block of blocksOf(content)) {
    if (block['type'] === 'tool_use') {
      const id = nonEmptyStringField(block, 'id');
      if (id !== null) ids.push(id);
    }
  }
  return ids;
}

function toolResultIdsOf(row: ClaudeJsonlRow): readonly string[] {
  if (row['type'] !== 'user') return [];
  const content = rowContent(row);
  const ids: string[] = [];
  for (const block of blocksOf(content)) {
    if (block['type'] === 'tool_result') {
      const id = nonEmptyStringField(block, 'tool_use_id');
      if (id !== null) ids.push(id);
    }
  }
  return ids;
}

function blocksOf(content: unknown): readonly ClaudeJsonlRow[] {
  if (!Array.isArray(content)) return [];
  return content.filter((item): item is ClaudeJsonlRow => isRecord(item));
}

function nonEmptyStringField(record: ClaudeJsonlRow, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is ClaudeJsonlRow {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
