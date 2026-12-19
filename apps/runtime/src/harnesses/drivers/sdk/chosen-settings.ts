/**
 * The settings a person chose for one agent session's SDK controller (model, effort, composer
 * options), kept in the session folder's `gui-settings.json` so they outlive the `LiveSdkSession`
 * that applied them: a switch to the terminal and back, or a runtime restart, relaunches the
 * driver with them instead of the harness defaults. Only fields the person set are written; plan
 * mode is per turn and never kept.
 */
import { readFileSync } from 'node:fs';

import { Schema } from 'effect';

import { composerOptionIdSchema, composerOptionKeySchema } from '@isagi/shared/contracts';

import { writeJsonFileAtomically } from './shared.js';

export type ChosenSettingField = 'model' | 'effort';

export type OptionSource = 'explicit' | 'chosen' | 'config';

export interface ChosenSettings {
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
  readonly options?: Readonly<Record<string, string>> | undefined;
}

export interface LaunchSettingsInput {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** Explicit launch options (e.g. workflow `opencode.agent`), winning over chosen and config. */
  readonly explicitOptions?: Readonly<Record<string, string>> | undefined;
  /** Default options from `config.yaml` (`harnesses.<id>.options`), overridden by chosen and explicit. */
  readonly configOptions?: Readonly<Record<string, string>> | undefined;
}

export interface ResolvedLaunchSettings {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly options?: Readonly<Record<string, string>> | undefined;
  readonly optionSources?: Readonly<Record<string, OptionSource>> | undefined;
}

const decodeOptionKey = Schema.decodeUnknownOption(composerOptionKeySchema);
const decodeOptionId = Schema.decodeUnknownOption(composerOptionIdSchema);
const decodeNullableString = Schema.decodeUnknownOption(Schema.NullOr(Schema.String));

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The fields a person chose, or none when the file is missing or unreadable.
 * Decodes `model`, `effort`, and each `options` entry independently so an invalid or unknown
 * option entry never discards the pane's saved model or effort.
 */
export function readChosenSettings(path: string | null | undefined): ChosenSettings {
  if (!path) return {};
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isPlainRecord(raw) || raw.schemaVersion !== 1) return {};
    const chosen: {
      model?: string | null;
      effort?: string | null;
      options?: Record<string, string>;
    } = {};
    if (Object.hasOwn(raw, 'model')) {
      const decoded = decodeNullableString(raw.model);
      if (decoded._tag === 'Some') chosen.model = decoded.value;
    }
    if (Object.hasOwn(raw, 'effort')) {
      const decoded = decodeNullableString(raw.effort);
      if (decoded._tag === 'Some') chosen.effort = decoded.value;
    }
    if (Object.hasOwn(raw, 'options') && isPlainRecord(raw.options)) {
      const options: Record<string, string> = {};
      for (const [rawKey, rawId] of Object.entries(raw.options)) {
        const key = decodeOptionKey(rawKey);
        const id = decodeOptionId(rawId);
        if (key._tag === 'Some' && id._tag === 'Some') {
          options[key.value] = id.value;
        }
      }
      if (Object.keys(options).length > 0) {
        chosen.options = options;
      }
    }
    return chosen;
  } catch {
    return {};
  }
}

/** Atomically replaces the file. Throws on a filesystem failure; the caller logs it. */
export function writeChosenSettings(path: string, chosen: ChosenSettings): void {
  const payload: Record<string, unknown> = { schemaVersion: 1 };
  if (chosen.model !== undefined) payload.model = chosen.model;
  if (chosen.effort !== undefined) payload.effort = chosen.effort;
  if (chosen.options !== undefined && Object.keys(chosen.options).length > 0) {
    payload.options = chosen.options;
  }
  writeJsonFileAtomically(path, payload);
}

/**
 * The settings a launch starts with. `launch.model`, `launch.effort`, and `launch.explicitOptions`
 * are explicit launch options and win over what the person chose for the session; `chosen.options`
 * wins over `launch.configOptions` (the harness defaults from `config.yaml`).
 */
export function launchSettings(
  launch: LaunchSettingsInput,
  chosen: ChosenSettings,
): ResolvedLaunchSettings {
  const model = launch.model ?? chosen.model ?? undefined;
  const effort = launch.effort ?? chosen.effort ?? undefined;
  const options: Record<string, string> = {};
  const optionSources: Record<string, OptionSource> = {};

  if (launch.configOptions !== undefined) {
    for (const [key, id] of Object.entries(launch.configOptions)) {
      options[key] = id;
      optionSources[key] = 'config';
    }
  }
  if (chosen.options !== undefined) {
    for (const [key, id] of Object.entries(chosen.options)) {
      options[key] = id;
      optionSources[key] = 'chosen';
    }
  }
  if (launch.explicitOptions !== undefined) {
    for (const [key, id] of Object.entries(launch.explicitOptions)) {
      options[key] = id;
      optionSources[key] = 'explicit';
    }
  }

  const hasOptions = Object.keys(options).length > 0;
  return {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(hasOptions ? { options, optionSources } : {}),
  };
}
