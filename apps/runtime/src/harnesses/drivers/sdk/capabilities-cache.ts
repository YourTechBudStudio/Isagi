import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Skill } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Context, Effect, Layer, Ref, Schema, Semaphore } from 'effect';

import { harnessCapabilitiesSchema, type AgentHarness } from '@isagi/shared/contracts';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import { DataDirectory } from '../../../platform/persistence/index.js';
import type { DriverCapabilities } from './contract.js';
import { writeJsonFileAtomically } from './shared.js';

/**
 * ADR 0010 rationale (no orphan collector required): `<dataRoot>/harness-capabilities.json` is a
 * single fixed, bounded cache file overwritten in place (never per-session or per-run), keyed only
 * by the fixed `AgentHarness` roster. Workspace-scoped `skills` are intentionally excluded from
 * disk persistence (kept in a small bounded in-memory map keyed by `(harness, cwd)`) so worktrees
 * never leak skills into one another and deleted worktrees leave zero disk orphans.
 */
const CACHE_FILE_NAME = 'harness-capabilities.json';
const MAX_IN_MEMORY_SKILL_ENTRIES = 64;

const { skills: _skills, ...driverCapabilityFields } = harnessCapabilitiesSchema.fields;
const driverCapabilitiesSchema = Schema.Struct(driverCapabilityFields);

const capabilitiesCacheFileSchema = Schema.Struct({
  schemaVersion: Schema.Literal(2),
  harnesses: Schema.Record(Schema.String, driverCapabilitiesSchema),
});

function readCacheFile(path: string): Partial<Record<AgentHarness, DriverCapabilities>> {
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
    const result: Partial<Record<AgentHarness, DriverCapabilities>> = {};
    for (const entry of Object.values(decoded.value.harnesses)) {
      result[entry.harness] = entry;
    }
    return result;
  } catch {
    return {};
  }
}

const skillCacheKey = (harness: AgentHarness, cwd: string) => `${harness}\0${cwd}`;

const make = Effect.gen(function* () {
  const directory = yield* DataDirectory;
  const path = join(directory.paths.root, CACHE_FILE_NAME);
  const initial = yield* Effect.sync(() => readCacheFile(path));
  const state = yield* Ref.make<Partial<Record<AgentHarness, DriverCapabilities>>>(initial);
  const skillsCache = new Map<string, readonly Skill[]>();
  const lock = yield* Semaphore.make(1);

  return HarnessCapabilitiesCache.of({
    get: (harness) => Ref.get(state).pipe(Effect.map((map) => map[harness] ?? null)),
    getAll: Ref.get(state),
    set: (capabilities) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(state);
          const next: Partial<Record<AgentHarness, DriverCapabilities>> = {
            ...current,
            [capabilities.harness]: capabilities,
          };
          yield* Ref.set(state, next);
          yield* Effect.try(() =>
            writeJsonFileAtomically(path, { schemaVersion: 2, harnesses: next }),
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
    getSkills: (harness, cwd) =>
      Effect.sync(() => skillsCache.get(skillCacheKey(harness, cwd)) ?? null),
    setSkills: (harness, cwd, skills) =>
      Effect.sync(() => {
        const key = skillCacheKey(harness, cwd);
        if (skillsCache.has(key)) skillsCache.delete(key);
        skillsCache.set(key, skills);
        if (skillsCache.size > MAX_IN_MEMORY_SKILL_ENTRIES) {
          const oldest = skillsCache.keys().next().value;
          if (oldest !== undefined) skillsCache.delete(oldest);
        }
      }),
  });
});

export class HarnessCapabilitiesCache extends Context.Service<
  HarnessCapabilitiesCache,
  {
    readonly get: (harness: AgentHarness) => Effect.Effect<DriverCapabilities | null>;
    readonly getAll: Effect.Effect<Partial<Record<AgentHarness, DriverCapabilities>>>;
    readonly set: (capabilities: DriverCapabilities) => Effect.Effect<void>;
    readonly getSkills: (
      harness: AgentHarness,
      cwd: string,
    ) => Effect.Effect<readonly Skill[] | null>;
    readonly setSkills: (
      harness: AgentHarness,
      cwd: string,
      skills: readonly Skill[],
    ) => Effect.Effect<void>;
  }
>()('isagi/runtime/harnesses/HarnessCapabilitiesCache') {
  static readonly layer = Layer.effect(HarnessCapabilitiesCache, make);
}
