import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Context, Effect, Layer, Ref, Schema, Semaphore } from 'effect';

import { harnessCapabilitiesSchema, type AgentHarness } from '@isagi/shared/contracts';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import { DataDirectory } from '../../../platform/persistence/index.js';
import type { HarnessCapabilities } from './contract.js';
import { writeJsonFileAtomically } from './shared.js';

/**
 * ADR 0010 rationale (no orphan collector required): `<dataRoot>/harness-capabilities.json` is a
 * single fixed, bounded cache file overwritten in place (never per-session or per-run). Atomic
 * writes create a short-lived sibling temp file that is unlinked on error and renamed over the
 * target on success; a hard crash between write and rename can leave a single rare temp file at
 * the data root, which is bounded and acceptable without a periodic collector.
 */
const CACHE_FILE_NAME = 'harness-capabilities.json';

const capabilitiesCacheFileSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  harnesses: Schema.Record(Schema.String, harnessCapabilitiesSchema),
});

function readCacheFile(path: string): Partial<Record<AgentHarness, HarnessCapabilities>> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return {};
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const decoded = Schema.decodeUnknownExit(capabilitiesCacheFileSchema)(parsed);
    if (decoded._tag !== 'Success') return {};
    return decoded.value.harnesses as Partial<Record<AgentHarness, HarnessCapabilities>>;
  } catch {
    return {};
  }
}

const make = Effect.gen(function* () {
  const directory = yield* DataDirectory;
  const path = join(directory.paths.root, CACHE_FILE_NAME);
  const initial = yield* Effect.sync(() => readCacheFile(path));
  const state = yield* Ref.make<Partial<Record<AgentHarness, HarnessCapabilities>>>(initial);
  const lock = yield* Semaphore.make(1);

  return HarnessCapabilitiesCache.of({
    get: (harness) => Ref.get(state).pipe(Effect.map((map) => map[harness] ?? null)),
    getAll: Ref.get(state),
    set: (capabilities) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(state);
          const next: Partial<Record<AgentHarness, HarnessCapabilities>> = {
            ...current,
            [capabilities.harness]: capabilities,
          };
          yield* Ref.set(state, next);
          yield* Effect.try(() =>
            writeJsonFileAtomically(path, { schemaVersion: 1, harnesses: next }),
          ).pipe(
            Effect.catch((error) =>
              Effect.logWarning('Failed to persist harness-capabilities.json').pipe(
                Effect.annotateLogs({
                  harness: capabilities.harness,
                  cause: describeOperationalCause(error),
                }),
              ),
            ),
          );
        }),
      ),
  });
});

export class HarnessCapabilitiesCache extends Context.Service<
  HarnessCapabilitiesCache,
  {
    readonly get: (harness: AgentHarness) => Effect.Effect<HarnessCapabilities | null>;
    readonly getAll: Effect.Effect<Partial<Record<AgentHarness, HarnessCapabilities>>>;
    readonly set: (capabilities: HarnessCapabilities) => Effect.Effect<void>;
  }
>()('isagi/runtime/harnesses/HarnessCapabilitiesCache') {
  static readonly layer = Layer.effect(HarnessCapabilitiesCache, make);
}
