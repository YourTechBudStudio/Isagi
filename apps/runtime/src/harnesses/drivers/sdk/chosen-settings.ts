/**
 * The settings a person chose for one agent session's SDK controller (model, effort, approval
 * mode), kept in the session folder's `gui-settings.json` so they outlive the `LiveSdkSession`
 * that applied them: a switch to the terminal and back, or a runtime restart, relaunches the
 * driver with them instead of the harness defaults. Only fields the person set are written; plan
 * mode is per turn and never kept.
 */
import { readFileSync } from 'node:fs';

import { Schema } from 'effect';

import { approvalModeIdSchema, type ApprovalModeId } from '@isagi/shared/contracts';

import { writeJsonFileAtomically } from './shared.js';

export type ChosenSettingField = 'model' | 'effort' | 'approvalMode';

export interface ChosenSettings {
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
  readonly approvalMode?: ApprovalModeId | null | undefined;
}

const chosenSettingsFileSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  effort: Schema.optionalKey(Schema.NullOr(Schema.String)),
  approvalMode: Schema.optionalKey(Schema.NullOr(approvalModeIdSchema)),
});

/** The fields a person chose, or none when the file is missing or no longer decodes. */
export function readChosenSettings(path: string | null | undefined): ChosenSettings {
  if (!path) return {};
  try {
    const decoded = Schema.decodeUnknownOption(chosenSettingsFileSchema)(
      JSON.parse(readFileSync(path, 'utf8')),
    );
    if (decoded._tag === 'None') return {};
    const { schemaVersion: _version, ...chosen } = decoded.value;
    return chosen;
  } catch {
    return {};
  }
}

/** Atomically replaces the file. Throws on a filesystem failure; the caller logs it. */
export function writeChosenSettings(path: string, chosen: ChosenSettings): void {
  writeJsonFileAtomically(path, { schemaVersion: 1, ...chosen });
}

/**
 * The settings a launch starts with. `launch.model` and `launch.effort` are explicit launch options
 * and win over what the person chose for the session; `launch.approvalMode` is the harness default
 * from config, so a chosen mode wins over it.
 */
export function launchSettings(
  launch: {
    readonly model?: string | undefined;
    readonly effort?: string | undefined;
    readonly approvalMode?: ApprovalModeId | null | undefined;
  },
  chosen: ChosenSettings,
): {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly approvalMode?: ApprovalModeId | null | undefined;
} {
  const model = launch.model ?? chosen.model ?? undefined;
  const effort = launch.effort ?? chosen.effort ?? undefined;
  const approvalMode = chosen.approvalMode ?? launch.approvalMode;
  return {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(approvalMode !== undefined ? { approvalMode } : {}),
  };
}
