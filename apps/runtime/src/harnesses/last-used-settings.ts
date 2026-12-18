/**
 * Runtime SQLite store for per-harness last-used GUI settings (`model`, `effort`, and remembered
 * composer options).
 *
 * Each field and option key carries its own `updatedAtMs` timestamp and updates atomically with
 * an `ON CONFLICT` upsert, so concurrent panes editing different fields never race or clobber one
 * another, and new sessions can compare each field independently against native harness
 * files/transcripts.
 */
import { eq } from 'drizzle-orm';
import { Clock, Context, Effect, Layer, Schema } from 'effect';

import {
  composerOptionIdSchema,
  composerOptionKeySchema,
  type AgentHarness,
  type ComposerOptionId,
  type ComposerOptionKey,
} from '@isagi/shared/contracts';

import { describeOperationalCause } from '../platform/diagnostics/index.js';
import { RuntimeDatabase } from '../platform/persistence/index.js';
import type { ChosenSettingField } from './drivers/sdk/chosen-settings.js';
import type { LastUsedSettings, TimestampedValue } from './drivers/sdk/last-used-settings.js';
import { harnessLastUsedSettings } from './tables.js';

interface StoredOptionEntry {
  readonly id: string;
  readonly updatedAtMs: number;
}

const decodeOptionKey = Schema.decodeUnknownOption(composerOptionKeySchema);
const decodeOptionId = Schema.decodeUnknownOption(composerOptionIdSchema);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeStoredOptions(raw: string | null): Record<string, StoredOptionEntry> {
  if (raw === null || raw.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return {};
    const out: Record<string, StoredOptionEntry> = {};
    for (const [rawKey, rawEntry] of Object.entries(parsed)) {
      const key = decodeOptionKey(rawKey);
      if (key._tag !== 'Some' || !isPlainRecord(rawEntry)) continue;
      const id = decodeOptionId(rawEntry.id);
      const updatedAtMs = rawEntry.updatedAtMs;
      if (id._tag === 'Some' && typeof updatedAtMs === 'number' && Number.isFinite(updatedAtMs)) {
        out[key.value] = { id: id.value, updatedAtMs };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function rowToLastUsed(row: typeof harnessLastUsedSettings.$inferSelect): LastUsedSettings {
  const stored = decodeStoredOptions(row.optionsJson);
  const options: Record<string, TimestampedValue<string>> = {};
  for (const [key, entry] of Object.entries(stored)) {
    options[key] = { value: entry.id, updatedAtMs: entry.updatedAtMs };
  }
  return {
    ...(row.model !== null && row.modelUpdatedAtMs !== null
      ? { model: { value: row.model, updatedAtMs: row.modelUpdatedAtMs } }
      : {}),
    ...(row.effortUpdatedAtMs !== null
      ? { effort: { value: row.effort, updatedAtMs: row.effortUpdatedAtMs } }
      : {}),
    ...(Object.keys(options).length > 0 ? { options } : {}),
  };
}

const make = Effect.gen(function* () {
  const database = yield* RuntimeDatabase;

  return LastUsedHarnessSettings.of({
    read: Effect.fn('LastUsedHarnessSettings.read')(function* (harness: AgentHarness) {
      return yield* database
        .use('read_harness_last_used_settings', (db) => {
          const rows = db
            .select()
            .from(harnessLastUsedSettings)
            .where(eq(harnessLastUsedSettings.harness, harness))
            .limit(1)
            .all();
          const row = rows[0];
          return row === undefined ? {} : rowToLastUsed(row);
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning('Failed to read harness last-used settings').pipe(
              Effect.annotateLogs({ harness, cause: describeOperationalCause(error) }),
              Effect.as<LastUsedSettings>({}),
            ),
          ),
        );
    }),

    record: Effect.fn('LastUsedHarnessSettings.record')(function* (
      harness: AgentHarness,
      field: ChosenSettingField,
      value: string | null,
    ) {
      const now = yield* Clock.currentTimeMillis;
      if (field === 'model' && value === null) return;
      yield* database
        .use('record_harness_last_used_setting', (db) => {
          if (field === 'model') {
            db.insert(harnessLastUsedSettings)
              .values({ harness, model: value, modelUpdatedAtMs: now })
              .onConflictDoUpdate({
                target: harnessLastUsedSettings.harness,
                set: { model: value, modelUpdatedAtMs: now },
              })
              .run();
          } else {
            db.insert(harnessLastUsedSettings)
              .values({ harness, effort: value, effortUpdatedAtMs: now })
              .onConflictDoUpdate({
                target: harnessLastUsedSettings.harness,
                set: { effort: value, effortUpdatedAtMs: now },
              })
              .run();
          }
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning('Failed to record harness last-used setting').pipe(
              Effect.annotateLogs({ harness, field, cause: describeOperationalCause(error) }),
            ),
          ),
        );
    }),

    recordOption: Effect.fn('LastUsedHarnessSettings.recordOption')(function* (
      harness: AgentHarness,
      key: ComposerOptionKey,
      id: ComposerOptionId,
    ) {
      const decodedKey = decodeOptionKey(key);
      const decodedId = decodeOptionId(id);
      if (decodedKey._tag !== 'Some' || decodedId._tag !== 'Some') return;
      const now = yield* Clock.currentTimeMillis;
      yield* database
        .use('record_harness_last_used_option', (db) => {
          const existing = db
            .select({ optionsJson: harnessLastUsedSettings.optionsJson })
            .from(harnessLastUsedSettings)
            .where(eq(harnessLastUsedSettings.harness, harness))
            .limit(1)
            .all()[0];
          const next = {
            ...decodeStoredOptions(existing?.optionsJson ?? null),
            [decodedKey.value]: { id: decodedId.value, updatedAtMs: now },
          };
          const optionsJson = JSON.stringify(next);
          db.insert(harnessLastUsedSettings)
            .values({ harness, optionsJson })
            .onConflictDoUpdate({
              target: harnessLastUsedSettings.harness,
              set: { optionsJson },
            })
            .run();
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning('Failed to record harness last-used option').pipe(
              Effect.annotateLogs({
                harness,
                key: decodedKey.value,
                cause: describeOperationalCause(error),
              }),
            ),
          ),
        );
    }),
  });
});

export class LastUsedHarnessSettings extends Context.Service<
  LastUsedHarnessSettings,
  {
    readonly read: (harness: AgentHarness) => Effect.Effect<LastUsedSettings>;
    readonly record: (
      harness: AgentHarness,
      field: ChosenSettingField,
      value: string | null,
    ) => Effect.Effect<void>;
    readonly recordOption: (
      harness: AgentHarness,
      key: ComposerOptionKey,
      id: ComposerOptionId,
    ) => Effect.Effect<void>;
  }
>()('isagi/runtime/harnesses/LastUsedHarnessSettings') {
  static readonly layer = Layer.effect(LastUsedHarnessSettings, make);

  /** In-memory test double that behaves like the SQLite store without needing a database. */
  static readonly inMemoryLayer = Layer.sync(LastUsedHarnessSettings, () => {
    const store = new Map<AgentHarness, LastUsedSettings>();
    return LastUsedHarnessSettings.of({
      read: (harness) => Effect.sync(() => store.get(harness) ?? {}),
      record: (harness, field, value) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const prev = store.get(harness) ?? {};
          if (field === 'model') {
            if (value === null) return;
            store.set(harness, { ...prev, model: { value, updatedAtMs: now } });
          } else {
            store.set(harness, { ...prev, effort: { value, updatedAtMs: now } });
          }
        }),
      recordOption: (harness, key, id) =>
        Effect.gen(function* () {
          const decodedKey = decodeOptionKey(key);
          const decodedId = decodeOptionId(id);
          if (decodedKey._tag !== 'Some' || decodedId._tag !== 'Some') return;
          const now = yield* Clock.currentTimeMillis;
          const prev = store.get(harness) ?? {};
          store.set(harness, {
            ...prev,
            options: {
              ...prev.options,
              [decodedKey.value]: { value: decodedId.value, updatedAtMs: now },
            },
          });
        }),
    });
  });
}
