import { Effect } from 'effect';

import type { DatabaseError } from '../platform/persistence/index.js';
import {
  loadWorktreeCommandCatalog,
  normalizeWorktreeCommandConfig,
  type WorktreeCommandConfig,
} from '../projects/index.js';
import type { CommandRepository, TemporaryCommandRow } from './repository.js';

export type EffectiveWorktreeCommandCatalog =
  | {
      readonly status: 'configured';
      readonly configuredCommands: readonly WorktreeCommandConfig[];
      readonly temporaryCommands: readonly WorktreeCommandConfig[];
      readonly invalidTemporaryCommands: ReadonlyMap<string, string>;
      readonly allCommands: readonly WorktreeCommandConfig[];
      readonly byName: ReadonlyMap<string, WorktreeCommandConfig>;
      readonly configuredNames: ReadonlySet<string>;
      readonly temporaryNames: ReadonlySet<string>;
    }
  | {
      readonly status: 'config_error';
      readonly diagnostic: {
        readonly code: 'command_config_invalid';
        readonly path: string;
        readonly message: string;
      };
      readonly configuredCommands: readonly [];
      readonly temporaryCommands: readonly WorktreeCommandConfig[];
      readonly invalidTemporaryCommands: ReadonlyMap<string, string>;
      readonly allCommands: readonly WorktreeCommandConfig[];
      readonly byName: ReadonlyMap<string, WorktreeCommandConfig>;
      readonly configuredNames: ReadonlySet<string>;
      readonly temporaryNames: ReadonlySet<string>;
    };

/**
 * Unified runtime command catalog for a worktree, merging `.isagi/config.yaml` and persisted
 * SQLite temporary commands with `.isagi/config.yaml` taking precedence on name collisions.
 */
export const loadEffectiveWorktreeCommandCatalog = Effect.fn(
  'commands.loadEffectiveWorktreeCommandCatalog',
)(function* (
  commandRepository: CommandRepository['Service'],
  input: { readonly worktreeId: number; readonly worktreeRootPath: string },
): Effect.fn.Return<EffectiveWorktreeCommandCatalog, DatabaseError> {
  const [configCatalog, temporaryRows] = yield* Effect.all([
    loadWorktreeCommandCatalog({ worktreeRootPath: input.worktreeRootPath }),
    commandRepository.listTemporaryCommandsForWorktree(input.worktreeId),
  ]);

  const decoded = yield* decodeTemporaryCommandRows(temporaryRows, input.worktreeRootPath);

  if (configCatalog.status === 'config_error') {
    const byName = new Map(decoded.valid.map((command) => [command.name, command]));
    const temporaryNames = new Set(decoded.valid.map((command) => command.name));
    return {
      status: 'config_error',
      diagnostic: configCatalog.diagnostic,
      configuredCommands: [],
      temporaryCommands: decoded.valid,
      invalidTemporaryCommands: decoded.invalid,
      allCommands: decoded.valid,
      byName,
      configuredNames: new Set<string>(),
      temporaryNames,
    };
  }

  const configuredCommands = configCatalog.config.commands;
  const configuredNames = new Set(configuredCommands.map((command) => command.name));
  // `.isagi/config.yaml` shadows any temporary command with the same name without deleting it.
  const temporaryCommands = decoded.valid.filter((command) => !configuredNames.has(command.name));
  const invalidTemporaryCommands = new Map(
    [...decoded.invalid.entries()].filter(([name]) => !configuredNames.has(name)),
  );
  const temporaryNames = new Set(temporaryCommands.map((command) => command.name));
  const allCommands = [...configuredCommands, ...temporaryCommands];
  const byName = new Map(allCommands.map((command) => [command.name, command]));

  return {
    status: 'configured',
    configuredCommands,
    temporaryCommands,
    invalidTemporaryCommands,
    allCommands,
    byName,
    configuredNames,
    temporaryNames,
  };
});

const decodeTemporaryCommandRows = Effect.fnUntraced(function* (
  rows: readonly TemporaryCommandRow[],
  worktreeRootPath: string,
) {
  const valid: WorktreeCommandConfig[] = [];
  const invalid = new Map<string, string>();
  for (const row of rows) {
    const decoded = decodeTemporaryCommandRow(row, worktreeRootPath);
    if (decoded.ok) {
      valid.push(decoded.command);
      continue;
    }
    invalid.set(row.commandName, decoded.message);
    yield* Effect.logWarning('Stored temporary command config could not be decoded').pipe(
      Effect.annotateLogs({
        worktreeId: row.worktreeId,
        commandName: row.commandName,
        reason: decoded.message,
      }),
    );
  }
  return { valid, invalid };
});

export function decodeTemporaryCommandRow(
  row: TemporaryCommandRow,
  worktreeRootPath: string,
):
  | { readonly ok: true; readonly command: WorktreeCommandConfig }
  | { readonly ok: false; readonly message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.configJson);
  } catch {
    return { ok: false, message: 'Stored temporary command JSON could not be parsed.' };
  }
  const normalized = normalizeWorktreeCommandConfig(parsed, {
    worktreeRootPath,
    field: 'config',
  });
  if (!normalized.ok) {
    return normalized;
  }
  if (normalized.command.name !== row.commandName) {
    return {
      ok: false,
      message: `Stored temporary command name "${normalized.command.name}" does not match row "${row.commandName}".`,
    };
  }
  return normalized;
}
