/**
 * Tails a session folder's hook ledgers (`<hex(nativeId)>.harness.jsonl`), the Isagi envelope every hook script and
 * extension appends. Each harness's identity tracker reads its own records through it; the envelope is Isagi's, the
 * `event` payload stays harness-private.
 */
import { Effect } from 'effect';

import { discoverJsonlFiles, jsonlTail, type JsonlTail } from './jsonl-tailer.js';
import {
  parseJsonlRecord,
  type AgentSessionHarnessJsonlRecord,
  type SessionFolder,
} from './ledger.js';
import { compareTimes } from './observation/reduce.js';

export interface HookLedger {
  readonly poll: Effect.Effect<{
    readonly changed: boolean;
    readonly unreadable: readonly string[];
  }>;
  /** Every record read so far, ordered by `recordedAt` and then file order. */
  readonly records: () => readonly AgentSessionHarnessJsonlRecord[];
}

export function hookLedger(folder: SessionFolder): HookLedger {
  const tails = new Map<string, JsonlTail>();
  const recordsByPath = new Map<string, AgentSessionHarnessJsonlRecord[]>();
  let ordered: readonly AgentSessionHarnessJsonlRecord[] = [];

  const poll = Effect.gen(function* () {
    const unreadable: string[] = [];
    let changed = false;
    const paths = yield* discoverJsonlFiles(folder.directory).pipe(
      Effect.catchTag('HarnessSourceUnreadable', (error) => {
        unreadable.push(error.path);
        return Effect.succeed<readonly string[]>([...tails.keys()]);
      }),
    );
    for (const path of paths) {
      let tail = tails.get(path);
      if (!tail) {
        tail = jsonlTail(path);
        tails.set(path, tail);
      }
      const read = yield* tail.read.pipe(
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
        const record = parseOrNull(line.text);
        if (record) records.push(record);
      }
      if (read.lines.length > 0) changed = true;
      recordsByPath.set(path, records);
    }
    if (changed) {
      ordered = [...recordsByPath.values()]
        .flat()
        .toSorted((left, right) => compareTimes(left.recordedAt, right.recordedAt));
    }
    return { changed, unreadable };
  });

  return { poll, records: () => ordered };
}

function parseOrNull(text: string): AgentSessionHarnessJsonlRecord | null {
  if (!text.trim()) return null;
  try {
    return parseJsonlRecord(text);
  } catch {
    return null;
  }
}
