import { Effect, Option } from 'effect';
import { Flag } from 'effect/cli';

import {
  apiEndpoints,
  commandLogsDefaultTail,
  commandLogsTailMaximum,
} from '@isagi/shared/contracts';

import { call } from '../runtime-api.js';
import { clientCommand, group } from './define.js';
import { worktreeFlag } from './flags.js';
import { compact } from './query.js';
import { resolveWorktreeTarget } from './target-resolution.js';
import { argument, flag, logTailLimit, nonEmptyText } from './values.js';

const commands = apiEndpoints.commands;

const commandName = argument(nonEmptyText('name'), 'The configured command name.');

const list = clientCommand('list', {
  summary: 'List configured commands and their current status for a worktree.',
  examples: [
    { command: 'isagi commands list --json' },
    { command: 'isagi commands list --worktree 3 --json' },
  ],
  config: { worktree: worktreeFlag },
  run: Effect.fn('cli.commands.list')(function* (args) {
    const worktreeId = yield* resolveWorktreeTarget(Option.getOrUndefined(args.worktree));
    return yield* call(commands.listForWorktree, { worktreeId });
  }),
});

function commandAction(
  verb: 'run' | 'stop' | 'restart',
  summary: string,
  endpoint: typeof commands.run | typeof commands.stop | typeof commands.restart,
) {
  return clientCommand(verb, {
    summary,
    examples: [
      { command: `isagi commands ${verb} dev --json` },
      { command: `isagi commands ${verb} dev --worktree 3 --json` },
    ],
    config: { name: commandName, worktree: worktreeFlag },
    run: Effect.fn(`cli.commands.${verb}`)(function* (args) {
      const worktreeId = yield* resolveWorktreeTarget(Option.getOrUndefined(args.worktree));
      return yield* call(endpoint, { worktreeId }, { commandName: args.name });
    }),
  });
}

const logs = clientCommand('logs', {
  summary: 'Read the recent log lines of a worktree command.',
  examples: [
    { command: 'isagi commands logs dev --json' },
    { command: 'isagi commands logs dev --worktree 3 --tail 100 --json' },
  ],
  config: {
    name: commandName,
    worktree: worktreeFlag,
    tail: flag(
      'tail',
      logTailLimit,
      `Number of trailing lines to return (1–${commandLogsTailMaximum}; default ${commandLogsDefaultTail}).`,
    ).pipe(Flag.optional),
  },
  run: Effect.fn('cli.commands.logs')(function* (args) {
    const worktreeId = yield* resolveWorktreeTarget(Option.getOrUndefined(args.worktree));
    return yield* call(
      commands.logs,
      { worktreeId },
      {
        commandName: args.name,
        ...compact({ tail: Option.getOrUndefined(args.tail) }),
      },
    );
  }),
});

export const commandsGroup = group('commands', {
  summary: 'List, run, stop, restart, and read logs of worktree commands.',
  examples: [
    { command: 'isagi commands list --json' },
    { command: 'isagi commands run dev --json' },
    { command: 'isagi commands logs dev --tail 100 --json' },
  ],
  commands: [
    list,
    commandAction('run', 'Start a configured command in a worktree.', commands.run),
    commandAction('stop', 'Stop a running command in a worktree.', commands.stop),
    commandAction('restart', 'Restart a command in a worktree.', commands.restart),
    logs,
  ],
});
