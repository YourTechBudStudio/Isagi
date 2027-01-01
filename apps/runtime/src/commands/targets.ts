import { Effect } from 'effect';

import type { CommandActionOutput, CommandStatus } from '@isagi/shared/contracts';

import type { WorktreeCommandConfig, ProjectRepository } from '../projects/index.js';
import { loadEffectiveWorktreeCommandCatalog } from './catalog.js';
import { CommandError, type CommandServiceError } from './errors.js';
import type { ResolvedPortEntry } from './ports.js';
import type { CommandRepository } from './repository.js';
import { buildCommandSummary } from './summary.js';

// Resolving a (worktreeId, commandName) request to the thing it names, and
// shaping the action result the API returns. Each resolver encodes what its
// callers are allowed to act on: a configured command to launch, anything the
// user can read, anything the runtime can still stop.

export interface CommandTarget {
  readonly worktree: { readonly id: number; readonly path: string };
  readonly command: WorktreeCommandConfig;
}

export interface ManagedCommandTarget {
  readonly worktree: { readonly id: number; readonly path: string };
  readonly commandName: string;
  readonly gracePeriodMs: number | null;
}

export function resolveRunnableCommand(
  projectRepository: ProjectRepository['Service'],
  commandRepository: CommandRepository['Service'],
  input: { readonly worktreeId: number; readonly commandName: string },
): Effect.Effect<CommandTarget, CommandServiceError> {
  return Effect.gen(function* () {
    const target = yield* loadCommandTarget(projectRepository, input.worktreeId);
    const catalog = yield* loadEffectiveWorktreeCommandCatalog(commandRepository, {
      worktreeId: target.worktree.id,
      worktreeRootPath: target.worktree.path,
    });
    const command = catalog.byName.get(input.commandName);
    if (command) {
      return { worktree: target.worktree, command };
    }
    const invalidReason = catalog.invalidTemporaryCommands.get(input.commandName);
    if (invalidReason !== undefined) {
      return yield* Effect.fail(
        new CommandError({
          code: 'command_config_invalid',
          message: `Stored temporary command "${input.commandName}" is invalid: ${invalidReason}`,
          worktreeId: input.worktreeId,
          commandName: input.commandName,
        }),
      );
    }
    if (catalog.status === 'config_error') {
      return yield* Effect.fail(
        new CommandError({
          code: 'command_config_invalid',
          message: catalog.diagnostic.message,
          worktreeId: input.worktreeId,
          commandName: input.commandName,
        }),
      );
    }
    return yield* Effect.fail(
      new CommandError({
        code: 'command_not_found',
        message: `Command ${input.commandName} was not found.`,
        worktreeId: input.worktreeId,
        commandName: input.commandName,
      }),
    );
  });
}

export function resolveReadableCommand(
  projectRepository: ProjectRepository['Service'],
  commandRepository: CommandRepository['Service'],
  input: { readonly worktreeId: number; readonly commandName: string },
): Effect.Effect<void, CommandServiceError> {
  return Effect.gen(function* () {
    const target = yield* loadCommandTarget(projectRepository, input.worktreeId);
    const catalog = yield* loadEffectiveWorktreeCommandCatalog(commandRepository, {
      worktreeId: target.worktree.id,
      worktreeRootPath: target.worktree.path,
    });
    if (
      catalog.byName.has(input.commandName) ||
      catalog.invalidTemporaryCommands.has(input.commandName)
    )
      return;

    const state = yield* commandRepository.findState(input);
    const run = yield* commandRepository.findLatestRun(input);
    if (state || run) return;

    return yield* Effect.fail(
      new CommandError({
        code: catalog.status === 'config_error' ? 'command_config_invalid' : 'command_not_found',
        message:
          catalog.status === 'config_error'
            ? catalog.diagnostic.message
            : `Command ${input.commandName} was not found.`,
        worktreeId: input.worktreeId,
        commandName: input.commandName,
      }),
    );
  });
}

export function resolveStoppableCommand(
  projectRepository: ProjectRepository['Service'],
  commandRepository: CommandRepository['Service'],
  input: { readonly worktreeId: number; readonly commandName: string },
): Effect.Effect<ManagedCommandTarget, CommandServiceError> {
  return Effect.gen(function* () {
    const target = yield* loadCommandTarget(projectRepository, input.worktreeId);
    const catalog = yield* loadEffectiveWorktreeCommandCatalog(commandRepository, {
      worktreeId: target.worktree.id,
      worktreeRootPath: target.worktree.path,
    });
    const command = catalog.byName.get(input.commandName);
    if (command) {
      return {
        worktree: target.worktree,
        commandName: command.name,
        gracePeriodMs: command.gracePeriodMs,
      };
    }
    if (catalog.invalidTemporaryCommands.has(input.commandName)) {
      return {
        worktree: target.worktree,
        commandName: input.commandName,
        gracePeriodMs: null,
      };
    }

    // A command the catalog no longer names is still stoppable while the runtime
    // holds something for it: a live process (`running`), or the intent to bring
    // it back (`suspended`, which Stop is how the user clears).
    const state = yield* commandRepository.findState(input);
    if (state && (state.status === 'running' || state.status === 'suspended')) {
      return {
        worktree: target.worktree,
        commandName: state.commandName,
        gracePeriodMs: null,
      };
    }

    return yield* Effect.fail(
      new CommandError({
        code: catalog.status === 'config_error' ? 'command_config_invalid' : 'command_not_found',
        message:
          catalog.status === 'config_error'
            ? catalog.diagnostic.message
            : `Command ${input.commandName} was not found.`,
        worktreeId: input.worktreeId,
        commandName: input.commandName,
      }),
    );
  });
}

export function loadCommandTarget(
  projectRepository: ProjectRepository['Service'],
  worktreeId: number,
) {
  return Effect.gen(function* () {
    const worktree = yield* projectRepository.findWorktree(worktreeId);
    if (!worktree) {
      return yield* Effect.fail(
        new CommandError({
          code: 'worktree_not_found',
          message: `Worktree ${worktreeId} was not found.`,
          worktreeId,
        }),
      );
    }
    return { worktree };
  });
}

// Both shapers take the incarnation's resolved facts explicitly rather than
// reading them back off fresh config: a summary reports what the running process
// actually got, which a config echo could never promise.
export function actionOutput(
  command: WorktreeCommandConfig,
  status: CommandStatus,
  worktreeId: number,
  resolvedPorts: readonly ResolvedPortEntry[] | null,
): CommandActionOutput {
  return {
    worktreeId,
    commandName: command.name,
    summary: buildCommandSummary({ name: command.name, status, resolvedPorts }),
  };
}

export function commandActionOutput(
  target: ManagedCommandTarget,
  status: CommandStatus,
  resolvedPorts: readonly ResolvedPortEntry[] | null,
): CommandActionOutput {
  return {
    worktreeId: target.worktree.id,
    commandName: target.commandName,
    summary: buildCommandSummary({ name: target.commandName, status, resolvedPorts }),
  };
}
