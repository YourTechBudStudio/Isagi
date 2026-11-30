/**
 * Codex rollout sources for one session: where each thread's rollout is, and what it says. Copied from the running
 * observer's `nativeSources` (`observer.service.ts`) and kept beside it until phase 03 deletes the observer: hook
 * transcript paths first, then the rollout index, falling back to a full native-tree discovery on the first miss and
 * every twentieth.
 */
import { Effect } from 'effect';

import { jsonlFileState, jsonlTail, type JsonlTail } from '../jsonl-tailer.js';
import type { AgentSessionHarnessJsonlRecord } from '../ledger.js';
import type { CodexRolloutRecord } from './interrupts.js';
import { locateCodexRolloutPaths, type CodexRolloutEntry } from './native-artifacts.js';

export interface CodexThreadSource {
  readonly thread: string;
  /** `transcript_path` values the thread's hook records announced. */
  readonly hookPaths: readonly string[];
}

/** The Codex threads the hook ledger's `SessionStart` records name (optionally filtered), with their announced rollout paths. */
export function codexThreadsOf(
  records: readonly AgentSessionHarnessJsonlRecord[],
  filter: (record: AgentSessionHarnessJsonlRecord) => boolean = () => true,
): readonly CodexThreadSource[] {
  const threads = new Map<string, Set<string>>();
  for (const record of records) {
    if (record.harness !== 'codex' || record.nativeEvent !== 'SessionStart' || !filter(record)) {
      continue;
    }
    const paths = threads.get(record.harnessSessionId) ?? new Set<string>();
    const transcriptPath = (record.event as { readonly transcript_path?: unknown } | null)
      ?.transcript_path;
    if (typeof transcriptPath === 'string' && transcriptPath) paths.add(transcriptPath);
    threads.set(record.harnessSessionId, paths);
  }
  return [...threads].map(([thread, paths]) => ({ thread, hookPaths: [...paths] }));
}

export interface CodexRollouts {
  /** Locates and tails the given threads' rollouts. */
  readonly poll: (
    threads: readonly CodexThreadSource[],
  ) => Effect.Effect<{ readonly changed: boolean; readonly unreadable: readonly string[] }>;
  readonly records: (thread: string) => readonly CodexRolloutRecord[];
  /** Every rollout path resolved so far, for a watch. */
  readonly paths: () => readonly string[];
}

export function codexRollouts(input: {
  readonly agentSessionId: number;
  readonly codexDirectory?: string | undefined;
}): CodexRollouts {
  const tails = new Map<string, { readonly tail: JsonlTail; readonly thread: string }>();
  const recordsByPath = new Map<string, CodexRolloutRecord[]>();
  const missCounts = new Map<string, number>();
  let seq = 0;

  const exists = (path: string) =>
    jsonlFileState(path).pipe(
      Effect.map((state) => state !== null),
      Effect.catchTag('HarnessSourceUnreadable', () => Effect.succeed(true)),
    );

  const locate = Effect.fnUntraced(function* (source: CodexThreadSource) {
    const known = [...tails.entries()]
      .filter(([, entry]) => entry.thread === source.thread)
      .map(([path]) => path);
    const found: string[] = [];
    // A same-thread resume can announce a new page while the old one still exists.
    for (const path of new Set([...known, ...source.hookPaths])) {
      if (yield* exists(path)) found.push(path);
    }
    if (found.length === 0) {
      for (const path of yield* located(source.thread, 'index_only')) found.push(path);
    }
    if (found.length === 0) {
      const misses = (missCounts.get(source.thread) ?? 0) + 1;
      missCounts.set(source.thread, misses);
      if (misses === 1 || misses % 20 === 0) {
        for (const path of yield* located(source.thread, 'full')) found.push(path);
      }
    }
    if (found.length > 0) missCounts.delete(source.thread);
    return found;
  });

  const located = Effect.fnUntraced(function* (thread: string, discovery: 'index_only' | 'full') {
    const paths = yield* locateCodexRolloutPaths({
      agentSessionId: input.agentSessionId,
      harnessSessionId: thread,
      codexDirectory: input.codexDirectory,
      discovery,
    });
    const available: string[] = [];
    for (const { path } of paths) if (yield* exists(path)) available.push(path);
    return available;
  });

  const poll = Effect.fnUntraced(function* (threads: readonly CodexThreadSource[]) {
    let changed = false;
    const unreadable: string[] = [];
    for (const source of threads) {
      for (const path of yield* locate(source)) {
        let entry = tails.get(path);
        if (!entry) {
          entry = { tail: jsonlTail(path), thread: source.thread };
          tails.set(path, entry);
        }
        const read = yield* entry.tail.read.pipe(
          Effect.catchTag('HarnessSourceUnreadable', (error) => {
            unreadable.push(error.path);
            return Effect.succeed(null);
          }),
        );
        if (read === null) continue;
        if (read.rebased) {
          recordsByPath.set(path, []);
          changed = true;
        }
        const records = recordsByPath.get(path) ?? [];
        for (const line of read.lines) {
          const parsed = parseRolloutLine(line.text);
          if (parsed === null) continue;
          seq += 1;
          records.push({ seq, recordedAt: parsed.timestamp, entry: parsed.entry });
          changed = true;
        }
        recordsByPath.set(path, records);
      }
    }
    return { changed, unreadable };
  });

  return {
    poll,
    records: (thread) =>
      [...tails.entries()]
        .filter(([, entry]) => entry.thread === thread)
        .flatMap(([path]) => recordsByPath.get(path) ?? []),
    paths: () => [...tails.keys()],
  };
}

function parseRolloutLine(
  text: string,
): { readonly timestamp: string; readonly entry: CodexRolloutEntry } | null {
  if (!text.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const entry = parsed as CodexRolloutEntry;
    return { timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : '', entry };
  } catch {
    return null;
  }
}
