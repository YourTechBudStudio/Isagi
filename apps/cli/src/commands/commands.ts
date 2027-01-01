import { Effect, Option } from 'effect';
import { Flag } from 'effect/cli';

import {
  apiEndpoints,
  commandGracePeriodMaxLabel,
  commandLogsDefaultTail,
  commandLogsTailMaximum,
} from '@isagi/shared/contracts';

import { CliFailure } from '../errors.js';
import { call } from '../runtime-api.js';
import { clientCommand, group } from './define.js';
import { worktreeFlag } from './flags.js';
import { readJsonObject } from './json-input.js';
import { compact } from './query.js';
import { resolveWorktreeTarget } from './target-resolution.js';
import {
  argument,
  envAssignment,
  flag,
  logTailLimit,
  nonEmptyText,
  positiveDurationMs,
  positiveDurationString,
} from './values.js';

const commands = apiEndpoints.commands;

const commandName = argument(nonEmptyText('name'), 'The worktree command name.');

const spawnConfigHelp = [
  'Input modes (mutually exclusive): pass either ergonomic flags (--command, with optional --cwd, --grace-period, --env) OR --config <json|@path> for the full command config. Mixing --config with ergonomic flags is rejected.',
  'Temporary commands persist for the life of the worktree (surviving runtime restarts and remaining visible after stop/exit for log inspection) and disappear when the worktree is deleted. The command name comes from <name>; if "name" is included in --config it must match <name>. lifecycle.postCreate is accepted for schema parity but has no effect on spawned commands because the worktree already exists.',
  '',
  '--config JSON schema (identical to a .isagi/config.yaml commands[] entry; unknown fields are rejected):',
  '{',
  '  "command": "string (required, non-blank shell command line)",',
  '  "cwd": "string | null (optional relative path inside the worktree root; default worktree root)",',
  '  "env": { "KEY": "string (optional env overrides; merged over login shell and envFiles)" },',
  '  "envFiles": ["string (optional dotenv paths relative to the worktree root)"],',
  '  "ports": [',
  '    { "port": 3000, "paths": [{ "label": "app", "path": "/" }] },',
  '    { "envVar": "PORT", "paths": [{ "label": "api", "path": "/api" }] }',
  '  ],',
  `  "gracePeriod": "positive duration up to ${commandGracePeriodMaxLabel} (e.g. 500ms, 10s, 2m; default 10s)",`,
  '  "lifecycle": {',
  '    "postCreate": { "start": false },',
  '    "activate": { "start": false },',
  '    "deactivate": { "stop": true },',
  '    "preDelete": { "stop": true }',
  '  }',
  '}',
].join('\n');

const list = clientCommand('list', {
  summary: 'List configured and temporary commands and their current status for a worktree.',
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

const run = clientCommand('run', {
  summary: 'Start a configured or temporary command in a worktree.',
  examples: [
    { command: 'isagi commands run dev --json' },
    { command: 'isagi commands run dev --worktree 3 --json' },
  ],
  config: { name: commandName, worktree: worktreeFlag },
  run: Effect.fn('cli.commands.run')(function* (args) {
    const worktreeId = yield* resolveWorktreeTarget(Option.getOrUndefined(args.worktree));
    return yield* call(commands.run, { worktreeId }, { commandName: args.name });
  }),
});

const spawn = clientCommand('spawn', {
  summary: 'Create and start a temporary command in a worktree.',
  description: spawnConfigHelp,
  examples: [
    { command: 'isagi commands spawn preview-a1b2 --command "pnpm preview" --json' },
    {
      command:
        'isagi commands spawn api-c3d4 --command "node server.js" --cwd apps/api --grace-period 30s --env NODE_ENV=test --json',
    },
    {
      command:
        'isagi commands spawn web-e5f6 --config \'{"command":"pnpm dev --port $PORT","ports":[{"envVar":"PORT","paths":[{"label":"app","path":"/"}]}]}\' --json',
    },
    { command: 'isagi commands spawn web-e5f6 --config @command.json --worktree 3 --json' },
  ],
  config: {
    name: argument(nonEmptyText('name'), 'Unique name for the temporary command.'),
    worktree: worktreeFlag,
    config: flag(
      'config',
      nonEmptyText('json|@path'),
      'Full command config as inline JSON or @<path>. Mutually exclusive with --command, --cwd, --grace-period, and --env.',
    ).pipe(Flag.optional),
    command: flag(
      'command',
      nonEmptyText('cmd'),
      'Shell command line to run. Mutually exclusive with --config.',
    ).pipe(Flag.optional),
    cwd: flag(
      'cwd',
      nonEmptyText('path'),
      'Working directory relative to the worktree root. Mutually exclusive with --config.',
    ).pipe(Flag.optional),
    gracePeriod: flag(
      'grace-period',
      positiveDurationString,
      `Graceful stop timeout before SIGKILL (e.g. 500ms, 10s, 2m; max ${commandGracePeriodMaxLabel}; default 10s). Mutually exclusive with --config.`,
    ).pipe(Flag.optional),
    env: flag(
      'env',
      envAssignment,
      'Environment variable as KEY=VALUE (repeatable). Mutually exclusive with --config.',
    ).pipe(Flag.atLeast(0)),
  },
  oneOf: [['config', 'command']],
  mutuallyExclusive: [
    ['config', 'cwd'],
    ['config', 'gracePeriod'],
    ['config', 'env'],
  ],
  run: Effect.fn('cli.commands.spawn')(function* (args) {
    const worktreeId = yield* resolveWorktreeTarget(Option.getOrUndefined(args.worktree));
    let config: Readonly<Record<string, unknown>>;
    if (Option.isSome(args.config)) {
      const parsed = yield* readJsonObject('--config', args.config.value);
      if ('name' in parsed && parsed.name !== undefined && parsed.name !== args.name) {
        return yield* CliFailure.of(
          'cli_usage_invalid',
          `--config name "${String(parsed.name)}" does not match positional <name> "${args.name}".`,
          {
            context: { flag: '--config' },
            recovery: 'Omit "name" from --config or make it match the positional <name> argument.',
          },
        );
      }
      config = parsed;
    } else {
      const env = args.env.length > 0 ? Object.fromEntries(args.env) : undefined;
      config = {
        command: Option.getOrThrow(args.command),
        ...compact({
          cwd: Option.getOrUndefined(args.cwd),
          gracePeriod: Option.getOrUndefined(args.gracePeriod),
          env,
        }),
      };
    }
    return yield* call(commands.spawn, { worktreeId }, { commandName: args.name, config });
  }),
});

function stopCommandAction(
  verb: 'stop' | 'restart',
  summary: string,
  endpoint: typeof commands.stop | typeof commands.restart,
) {
  return clientCommand(verb, {
    summary,
    examples: [
      { command: `isagi commands ${verb} dev --json` },
      { command: `isagi commands ${verb} dev --grace-period 30s --json` },
      { command: `isagi commands ${verb} dev --force --json` },
      { command: `isagi commands ${verb} dev --worktree 3 --json` },
    ],
    config: {
      name: commandName,
      worktree: worktreeFlag,
      gracePeriod: flag(
        'grace-period',
        positiveDurationMs,
        'Graceful stop timeout before SIGKILL (e.g. 500ms, 10s, 2m; max 4m). Mutually exclusive with --force.',
      ).pipe(Flag.optional),
      force: Flag.Boolean('force').pipe(
        Flag.withDescription(
          'Immediately terminate with SIGKILL without waiting for graceful shutdown. Mutually exclusive with --grace-period.',
        ),
        Flag.withDefault(false),
      ),
    },
    mutuallyExclusive: [['gracePeriod', 'force']],
    run: Effect.fn(`cli.commands.${verb}`)(function* (args) {
      const worktreeId = yield* resolveWorktreeTarget(Option.getOrUndefined(args.worktree));
      return yield* call(
        endpoint,
        { worktreeId },
        {
          commandName: args.name,
          ...compact({
            gracePeriodMs: Option.getOrUndefined(args.gracePeriod),
            force: args.force ? true : undefined,
          }),
        },
      );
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
  summary: 'List, run, spawn, stop, restart, and read logs of worktree commands.',
  examples: [
    { command: 'isagi commands list --json' },
    { command: 'isagi commands run dev --json' },
    { command: 'isagi commands spawn preview-a1b2 --command "pnpm preview" --json' },
    { command: 'isagi commands logs dev --tail 100 --json' },
  ],
  commands: [
    list,
    run,
    spawn,
    stopCommandAction('stop', 'Stop a running command in a worktree.', commands.stop),
    stopCommandAction('restart', 'Restart a command in a worktree.', commands.restart),
    logs,
  ],
});
