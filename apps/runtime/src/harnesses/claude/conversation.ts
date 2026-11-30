import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';

import type { AgentHarness } from '@isagi/shared/contracts';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import type { HarnessConversationTurn } from '../definition-types.js';
import type { AgentSessionHarnessJsonlRecord as HarnessHookRecord } from '../ledger.js';
import { inReplyWindow, type ReplyWindow } from '../observation/reply-window.js';
import type { HarnessObservationRecord } from '../projection.js';
import type { ConversationMessage } from '../types.js';
import { reduceClaudeLifecycle } from './lifecycle.js';

export function readClaudeConversation(input: {
  readonly turn?: HarnessConversationTurn | undefined;
  readonly agentSessionId: number;
  readonly cwd?: string | null | undefined;
  readonly harnessSessionId?: string | null | undefined;
  readonly claudeDirectory?: string | undefined;
  readonly streams: readonly [
    harnessSessionId: string,
    records: readonly HarnessObservationRecord[],
  ][];
}): Effect.Effect<readonly ConversationMessage[]> {
  return Effect.gen(function* () {
    if (input.turn) return completedClaudeTurn(input.streams, input.turn);
    const nativePaths = directNativeTranscriptPaths(input);
    const nativeEntries = yield* readClaudeEntriesFromPaths({
      agentSessionId: input.agentSessionId,
      paths: nativePaths,
      missingIsExpected: true,
    });
    const fallbackNativeEntries = nativeEntries.foundReadable
      ? nativeEntries
      : yield* readClaudeEntriesFromPaths({
          agentSessionId: input.agentSessionId,
          paths: yield* discoverNativeTranscriptPaths(input),
          missingIsExpected: true,
        });
    const transcriptRead = fallbackNativeEntries.foundReadable
      ? fallbackNativeEntries
      : yield* readClaudeEntriesFromPaths({
          agentSessionId: input.agentSessionId,
          paths: stopHookTranscriptPaths(input.streams),
          missingIsExpected: false,
        });
    return reconcileLatestTerminalMessage(
      conversationFromClaudeEntries(transcriptRead.entries),
      latestTerminalMessage(input.streams),
    );
  });
}

function completedClaudeTurn(
  streams: readonly [string, readonly HarnessObservationRecord[]][],
  turn: HarnessConversationTurn,
): readonly ConversationMessage[] {
  if (!turn.completedAt) return [];
  const records = streams.find(([id]) => id === turn.harnessSessionId)?.[1] ?? [];
  const terminal = reduceClaudeLifecycle(records).terminalEdges.find(
    (edge) =>
      edge.type === 'turn_ended' && edge.seq === turn.seq && edge.recordedAt === turn.completedAt,
  );
  if (!terminal) return [];
  const stop = records.find(
    (record) => record.nativeEvent === 'Stop' && record.recordedAt === terminal.recordedAt,
  );
  const text = stringField(stop?.event, 'last_assistant_message');
  return text?.trim() ? [{ role: 'assistant', parts: [{ type: 'text', text }] }] : [];
}

export function parseClaudeTranscript(raw: string): readonly ConversationMessage[] {
  return conversationFromClaudeEntries(
    activeClaudeTranscriptEntries(parseClaudeTranscriptEntries(raw)),
  );
}

function readClaudeEntriesFromPaths(input: {
  readonly agentSessionId: number;
  readonly paths: readonly ClaudeTranscriptPath[];
  readonly missingIsExpected: boolean;
}) {
  return Effect.gen(function* () {
    const entries: ClaudeTranscriptEntry[] = [];
    const seenUuids = new Set<string>();
    const seenPaths = new Set<string>();
    let foundReadable = false;
    for (const transcript of input.paths) {
      if (seenPaths.has(transcript.path)) continue;
      seenPaths.add(transcript.path);
      const raw = yield* readTranscriptFile({
        agentSessionId: input.agentSessionId,
        harnessSessionId: transcript.harnessSessionId,
        transcriptPath: transcript.path,
        missingIsExpected: input.missingIsExpected,
      });
      if (raw === null) continue;
      foundReadable = true;
      for (const entry of activeClaudeTranscriptEntries(parseClaudeTranscriptEntries(raw))) {
        const uuid = stableUuid(entry);
        if (uuid) {
          if (seenUuids.has(uuid)) continue;
          seenUuids.add(uuid);
        }
        entries.push(entry);
      }
    }
    return { entries, foundReadable };
  });
}

function readTranscriptFile(input: {
  readonly agentSessionId: number;
  readonly harnessSessionId: string;
  readonly transcriptPath: string;
  readonly missingIsExpected: boolean;
}): Effect.Effect<string | null> {
  return Effect.tryPromise({
    try: () => readFile(input.transcriptPath, 'utf8'),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) =>
      input.missingIsExpected && isMissingFileError(error)
        ? Effect.succeed(null)
        : Effect.logWarning('Claude transcript could not be read').pipe(
            Effect.annotateLogs({
              agentSessionId: input.agentSessionId,
              harnessSessionId: input.harnessSessionId,
              transcriptPath: input.transcriptPath,
              cause: describeOperationalCause(error),
            }),
            Effect.as(null),
          ),
    ),
  );
}

interface ClaudeTranscriptPath {
  readonly harnessSessionId: string;
  readonly path: string;
}

function directNativeTranscriptPaths(input: {
  readonly cwd?: string | null | undefined;
  readonly harnessSessionId?: string | null | undefined;
  readonly claudeDirectory?: string | undefined;
}): readonly ClaudeTranscriptPath[] {
  if (!input.cwd || !input.harnessSessionId) return [];
  return [
    {
      harnessSessionId: input.harnessSessionId,
      path: nativeClaudeTranscriptPath({
        claudeDirectory: input.claudeDirectory ?? join(homedir(), '.claude'),
        cwd: input.cwd,
        harnessSessionId: input.harnessSessionId,
      }),
    },
  ];
}

function discoverNativeTranscriptPaths(input: {
  readonly agentSessionId: number;
  readonly harnessSessionId?: string | null | undefined;
  readonly claudeDirectory?: string | undefined;
}) {
  return Effect.gen(function* () {
    if (!input.harnessSessionId) return [];
    const claudeDirectory = input.claudeDirectory ?? join(homedir(), '.claude');
    const projectsDirectory = join(claudeDirectory, 'projects');
    const projectDirectories = yield* Effect.tryPromise({
      try: () => readdir(projectsDirectory, { withFileTypes: true }),
      catch: (error) => error,
    }).pipe(Effect.catch(() => Effect.succeed([])));

    const candidates: ClaudeTranscriptPath[] = [];
    for (const entry of projectDirectories) {
      if (!entry.isDirectory()) continue;
      const path = join(projectsDirectory, entry.name, `${input.harnessSessionId}.jsonl`);
      const raw = yield* readTranscriptFile({
        agentSessionId: input.agentSessionId,
        harnessSessionId: input.harnessSessionId,
        transcriptPath: path,
        missingIsExpected: true,
      });
      if (raw === null) continue;
      if (!transcriptContainsSessionId(raw, input.harnessSessionId)) continue;
      candidates.push({ harnessSessionId: input.harnessSessionId, path });
    }
    return candidates;
  });
}

export function nativeClaudeTranscriptPath(input: {
  readonly claudeDirectory: string;
  readonly cwd: string;
  readonly harnessSessionId: string;
}) {
  return join(
    input.claudeDirectory,
    'projects',
    claudeProjectDirectoryName(input.cwd),
    `${input.harnessSessionId}.jsonl`,
  );
}

function claudeProjectDirectoryName(cwd: string) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

function stopHookTranscriptPaths(
  streams: readonly [
    harnessSessionId: string,
    records: readonly {
      readonly harness: AgentHarness;
      readonly nativeEvent: string;
      readonly event: unknown;
    }[],
  ][],
) {
  const paths: ClaudeTranscriptPath[] = [];
  const seen = new Set<string>();
  for (const [harnessSessionId, records] of streams) {
    for (const record of records) {
      if (record.harness !== 'claude' || record.nativeEvent !== 'Stop') continue;
      const event = eventObject(record.event);
      const transcriptPath = stringField(event, 'transcript_path');
      if (!transcriptPath || seen.has(transcriptPath)) continue;
      seen.add(transcriptPath);
      paths.push({ harnessSessionId, path: transcriptPath });
    }
  }
  return paths;
}

function latestTerminalMessage(
  streams: readonly [harnessSessionId: string, records: readonly HarnessObservationRecord[]][],
): string | null {
  const records = streams.at(-1)?.[1];
  if (!records) return null;
  const lifecycle = reduceClaudeLifecycle(records);
  if (lifecycle.activeTurn) return null;
  const terminal = lifecycle.terminalEdges.at(-1);
  if (!terminal || terminal.type !== 'turn_ended') return null;
  const stop = records.findLast(
    (record) =>
      record.harness === 'claude' &&
      record.nativeEvent === 'Stop' &&
      record.recordedAt === terminal.recordedAt,
  );
  const message = stringField(stop?.event, 'last_assistant_message');
  return message?.trim() ? message : null;
}

function reconcileLatestTerminalMessage(
  history: readonly ConversationMessage[],
  terminalMessage: string | null,
): readonly ConversationMessage[] {
  if (!terminalMessage) return history;
  const latestUserIndex = findLastIndex(history, (message) => message.role === 'user');
  const latestAssistantIndex = findLastIndex(
    history,
    (message, index) => index > latestUserIndex && message.role === 'assistant',
  );
  if (latestAssistantIndex >= 0) {
    const assistant = history[latestAssistantIndex];
    if (!assistant) return history;
    if (assistant.parts.some((part) => part.type === 'text' && part.text === terminalMessage)) {
      return history;
    }
    return history.map((message, index) =>
      index === latestAssistantIndex
        ? { ...message, parts: [...message.parts, { type: 'text', text: terminalMessage }] }
        : message,
    );
  }
  return [...history, { role: 'assistant', parts: [{ type: 'text', text: terminalMessage }] }];
}

function findLastIndex<Value>(
  values: readonly Value[],
  predicate: (value: Value, index: number) => boolean,
) {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (value !== undefined && predicate(value, index)) return index;
  }
  return -1;
}

type ClaudeTranscriptEntry = Record<string, unknown>;

function parseClaudeTranscriptEntries(raw: string): readonly ClaudeTranscriptEntry[] {
  const entries: ClaudeTranscriptEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object') entries.push(parsed as ClaudeTranscriptEntry);
    } catch {
      // Transcript parsing is best effort; skip malformed native entries.
    }
  }
  return entries;
}

function activeClaudeTranscriptEntries(
  entries: readonly ClaudeTranscriptEntry[],
): readonly ClaudeTranscriptEntry[] {
  const byUuid = entriesByUuid(entries);
  const leafUuid = activeLeafUuid(entries, byUuid);
  if (!leafUuid) return entries;

  const leaf = byUuid.get(leafUuid);
  if (!leaf) return entries;

  const activeEntries: ClaudeTranscriptEntry[] = [];
  const visited = new Set<string>();
  let current: ClaudeTranscriptEntry | undefined = leaf;
  while (current) {
    const uuid = stableUuid(current);
    if (!uuid || visited.has(uuid)) return entries;
    visited.add(uuid);
    activeEntries.unshift(current);
    const parentUuid = stringField(current, 'parentUuid');
    current = parentUuid ? byUuid.get(parentUuid) : undefined;
  }

  return activeEntries;
}

function activeLeafUuid(
  entries: readonly ClaudeTranscriptEntry[],
  byUuid: ReadonlyMap<string, ClaudeTranscriptEntry>,
) {
  const marker = latestLastPromptMarker(entries);
  if (!marker) return null;
  return postMarkerBranchLeafUuid(entries, marker, byUuid) ?? marker.leafUuid;
}

function latestLastPromptMarker(entries: readonly ClaudeTranscriptEntry[]) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== 'last-prompt') continue;
    const leafUuid = stringField(entry, 'leafUuid');
    if (leafUuid) return { index, leafUuid };
  }
  return null;
}

function postMarkerBranchLeafUuid(
  entries: readonly ClaudeTranscriptEntry[],
  marker: { readonly index: number; readonly leafUuid: string },
  byUuid: ReadonlyMap<string, ClaudeTranscriptEntry>,
) {
  let sawTypedUser = false;
  let latestTypedBranchUuid: string | null = null;
  let latestDescendantUuid: string | null = null;
  for (let index = marker.index + 1; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    if (isTypedUserEntry(entry)) sawTypedUser = true;
    const uuid = stableUuid(entry);
    if (!uuid) continue;
    if (sawTypedUser) latestTypedBranchUuid = uuid;
    if (descendsFrom(uuid, marker.leafUuid, byUuid)) latestDescendantUuid = uuid;
  }
  return latestTypedBranchUuid ?? latestDescendantUuid;
}

function descendsFrom(
  uuid: string,
  ancestorUuid: string,
  byUuid: ReadonlyMap<string, ClaudeTranscriptEntry>,
) {
  const visited = new Set<string>();
  let current = byUuid.get(uuid);
  while (current) {
    const currentUuid = stableUuid(current);
    if (!currentUuid || visited.has(currentUuid)) return false;
    if (currentUuid === ancestorUuid) return true;
    visited.add(currentUuid);
    const parentUuid = stringField(current, 'parentUuid');
    current = parentUuid ? byUuid.get(parentUuid) : undefined;
  }
  return false;
}

function entriesByUuid(entries: readonly ClaudeTranscriptEntry[]) {
  const byUuid = new Map<string, ClaudeTranscriptEntry>();
  for (const entry of entries) {
    const uuid = stableUuid(entry);
    if (uuid) byUuid.set(uuid, entry);
  }
  return byUuid;
}

function conversationFromClaudeEntries(
  entries: readonly ClaudeTranscriptEntry[],
): readonly ConversationMessage[] {
  const messages: ConversationMessage[] = [];
  let assistantParts: ConversationMessage['parts'] = [];

  const flushAssistant = () => {
    if (assistantParts.length === 0) return;
    messages.push({ role: 'assistant', parts: assistantParts });
    assistantParts = [];
  };

  for (const entry of entries) {
    if (isTypedUserEntry(entry)) {
      flushAssistant();
      const parts = textPart(userPromptText(entry));
      if (parts.length > 0) messages.push({ role: 'user', parts });
      continue;
    }
    if (isAssistantEntry(entry)) {
      assistantParts = [...assistantParts, ...assistantTextParts(entry)];
    }
  }

  flushAssistant();
  return messages;
}

function isTypedUserEntry(entry: ClaudeTranscriptEntry) {
  return entry.type === 'user' && entry.promptSource === 'typed';
}

function isAssistantEntry(entry: ClaudeTranscriptEntry) {
  return entry.type === 'assistant';
}

function userPromptText(entry: ClaudeTranscriptEntry) {
  const message = eventObject(entry.message);
  const content = message.content ?? entry.content;
  return typeof content === 'string' ? content : '';
}

function assistantTextParts(entry: ClaudeTranscriptEntry): ConversationMessage['parts'] {
  const message = eventObject(entry.message);
  const content = message.content ?? entry.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    const object = eventObject(part);
    if (object.type === 'text' && typeof object.text === 'string') return textPart(object.text);
    // v1: intentionally skipping tool-call parts
    return [];
  });
}

function textPart(text: string): ConversationMessage['parts'] {
  return text ? [{ type: 'text', text }] : [];
}

function stableUuid(entry: ClaudeTranscriptEntry) {
  return typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : null;
}

function stringField(value: unknown, key: string) {
  const object = eventObject(value);
  const field = object[key];
  return typeof field === 'string' && field ? field : null;
}

function eventObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function transcriptContainsSessionId(raw: string, harnessSessionId: string) {
  return parseClaudeTranscriptEntries(raw).some(
    (entry) => stringField(entry, 'sessionId') === harnessSessionId,
  );
}

function isMissingFileError(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ENOENT'
  );
}

// ---- Harness contract readers (program design §9.2, §9.7) -----------------------------------------------------
// Added beside `readClaudeConversation`, which the running observer still calls; phase 03 deletes the old entry point.

/**
 * A turn's reply, from the turn's own completion records: those of its conversation inside the reply window, after the
 * turn's own `UserPromptSubmit` (the last one in the window at or before the turn's end).
 *
 * - The last completion record decides. A `Stop` gives its `last_assistant_message`. It is the last, not the first,
 *   because a turn held open by a background shell or monitor ends one model reply per `Stop` before its follow-up
 *   reply ends the turn, so earlier `Stop`s are progress.
 * - A `StopFailure` as the last completion record, or no completion record, falls back to the last assistant message
 *   of the native transcript inside the window and after the turn's prompt.
 * - Anchoring on the prompt keeps a previous turn's late `Stop`, recorded just after that turn's `done` and so inside
 *   this window, from answering for a turn that has no `Stop` of its own.
 *
 * Neither found is `null` (reply not found).
 */
export function readClaudeTurnReply(input: {
  readonly agentSessionId: number;
  readonly cwd: string;
  readonly conversation: string;
  readonly records: readonly HarnessHookRecord[];
  readonly window: ReplyWindow;
  /** The turn's end (runtime clock): the next turn's prompt can fall inside the window before the next turn starts. */
  readonly endedAt: string;
  readonly claudeDirectory?: string | undefined;
}): Effect.Effect<readonly ConversationMessage[] | null> {
  return Effect.gen(function* () {
    const inWindow = input.records.filter(
      (record) =>
        record.harnessSessionId === input.conversation &&
        inReplyWindow(input.window, record.recordedAt),
    );
    const promptIndex = inWindow.findLastIndex(
      (record) =>
        record.nativeEvent === 'UserPromptSubmit' &&
        Date.parse(record.recordedAt) <= Date.parse(input.endedAt),
    );
    const promptAt = promptIndex < 0 ? null : (inWindow[promptIndex]?.recordedAt ?? null);
    const completion = inWindow
      .slice(promptIndex + 1)
      .findLast((record) => record.nativeEvent === 'Stop' || record.nativeEvent === 'StopFailure');
    const stopText =
      completion?.nativeEvent === 'Stop'
        ? stringField(completion.event, 'last_assistant_message')
        : null;
    if (stopText?.trim()) return [{ role: 'assistant', parts: [{ type: 'text', text: stopText }] }];
    const read = yield* readClaudeEntriesFromPaths({
      agentSessionId: input.agentSessionId,
      paths: directNativeTranscriptPaths({
        cwd: input.cwd,
        harnessSessionId: input.conversation,
        claudeDirectory: input.claudeDirectory,
      }),
      missingIsExpected: true,
    });
    const entries = read.entries.filter((entry) => {
      const timestamp = stringField(entry, 'timestamp');
      return (
        timestamp !== null &&
        inReplyWindow(input.window, timestamp) &&
        (promptAt === null || Date.parse(timestamp) >= Date.parse(promptAt))
      );
    });
    const assistant = conversationFromClaudeEntries(entries).findLast(
      (message) => message.role === 'assistant',
    );
    return assistant ? [assistant] : null;
  });
}

/** The latest conversation's history, reconciled with its latest completed `Stop`, as today's latest read. */
export function readClaudeLatestConversation(input: {
  readonly agentSessionId: number;
  readonly cwd: string;
  readonly conversation: string | null;
  readonly records: readonly HarnessHookRecord[];
  readonly claudeDirectory?: string | undefined;
}): Effect.Effect<readonly ConversationMessage[]> {
  return Effect.gen(function* () {
    if (input.conversation === null) return [];
    const conversation = input.conversation;
    const records = input.records.filter((record) => record.harnessSessionId === conversation);
    const streams: readonly [string, readonly HarnessHookRecord[]][] = [[conversation, records]];
    const pathsInput = {
      agentSessionId: input.agentSessionId,
      cwd: input.cwd,
      harnessSessionId: conversation,
      claudeDirectory: input.claudeDirectory,
    };
    const direct = yield* readClaudeEntriesFromPaths({
      agentSessionId: input.agentSessionId,
      paths: directNativeTranscriptPaths(pathsInput),
      missingIsExpected: true,
    });
    const discovered = direct.foundReadable
      ? direct
      : yield* readClaudeEntriesFromPaths({
          agentSessionId: input.agentSessionId,
          paths: yield* discoverNativeTranscriptPaths(pathsInput),
          missingIsExpected: true,
        });
    const transcript = discovered.foundReadable
      ? discovered
      : yield* readClaudeEntriesFromPaths({
          agentSessionId: input.agentSessionId,
          paths: stopHookTranscriptPaths(streams),
          missingIsExpected: false,
        });
    return reconcileLatestTerminalMessage(
      conversationFromClaudeEntries(transcript.entries),
      latestCompletedStopMessage(records),
    );
  });
}

/** The latest `Stop` reply, when no prompt was submitted after it (the latest turn has completed). */
function latestCompletedStopMessage(records: readonly HarnessHookRecord[]): string | null {
  const lastStop = records.findLastIndex((record) => record.nativeEvent === 'Stop');
  if (lastStop < 0) return null;
  if (records.slice(lastStop + 1).some((record) => record.nativeEvent === 'UserPromptSubmit')) {
    return null;
  }
  const message = stringField(records[lastStop]?.event, 'last_assistant_message');
  return message?.trim() ? message : null;
}
