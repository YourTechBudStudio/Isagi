/**
 * Runtime SQLite store for per-harness last-used GUI settings (`model`, `effort`, `approvalMode`).
 *
 * Each field carries its own `updatedAtMs` timestamp and updates atomically with an `ON CONFLICT`
 * upsert, so concurrent panes editing different fields never race or clobber one another, and new
 * sessions can compare each field independently against native harness files/transcripts.
 */
import { eq } from 'drizzle-orm';
import { Clock, Context, Effect, Layer, Schema } from 'effect';

import {
  approvalModeIdSchema,
  type AgentHarness,
  type ApprovalModeId,
} from '@isagi/shared/contracts';

import { describeOperationalCause } from '../platform/diagnostics/index.js';
import { RuntimeDatabase } from '../platform/persistence/index.js';
import type { ChosenSettingField } from './drivers/sdk/chosen-settings.js';
import type { LastUsedSettings } from './drivers/sdk/last-used-settings.js';
import { harnessLastUsedSettings } from './tables.js';

function decodeApprovalMode(raw: string | null): ApprovalModeId | null {
  if (raw === null) return null;
  const decoded = Schema.decodeUnknownOption(approvalModeIdSchema)(raw);
  return decoded._tag === 'Some' ? decoded.value : null;
}

function rowToLastUsed(row: typeof harnessLastUsedSettings.$inferSelect): LastUsedSettings {
  const approvalMode = decodeApprovalMode(row.approvalMode);
  return {
    ...(row.model !== null && row.modelUpdatedAtMs !== null
      ? { model: { value: row.model, updatedAtMs: row.modelUpdatedAtMs } }
      : {}),
    ...(row.effortUpdatedAtMs !== null
      ? { effort: { value: row.effort, updatedAtMs: row.effortUpdatedAtMs } }
      : {}),
    ...(approvalMode !== null && row.approvalModeUpdatedAtMs !== null
      ? { approvalMode: { value: approvalMode, updatedAtMs: row.approvalModeUpdatedAtMs } }
      : {}),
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
      if (field === 'approvalMode' && (value === null || decodeApprovalMode(value) === null)) {
        return;
      }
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
          } else if (field === 'effort') {
            db.insert(harnessLastUsedSettings)
              .values({ harness, effort: value, effortUpdatedAtMs: now })
              .onConflictDoUpdate({
                target: harnessLastUsedSettings.harness,
                set: { effort: value, effortUpdatedAtMs: now },
              })
              .run();
          } else {
            db.insert(harnessLastUsedSettings)
              .values({ harness, approvalMode: value, approvalModeUpdatedAtMs: now })
              .onConflictDoUpdate({
                target: harnessLastUsedSettings.harness,
                set: { approvalMode: value, approvalModeUpdatedAtMs: now },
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
          } else if (field === 'effort') {
            store.set(harness, { ...prev, effort: { value, updatedAtMs: now } });
          } else {
            const mode = decodeApprovalMode(value);
            if (mode === null) return;
            store.set(harness, { ...prev, approvalMode: { value: mode, updatedAtMs: now } });
          }
        }),
    });
  });
}
