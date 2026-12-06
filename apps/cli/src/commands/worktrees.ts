import { Effect, Option } from 'effect';
import { Flag } from 'effect/cli';

import { apiEndpoints, type WorktreeSetupTrustInput } from '@isagi/shared/contracts';

import { call } from '../runtime-api.js';
import { clientCommand, group } from './define.js';
import { projectFlag, requiredProjectFlag, requiredWorktreeFlag } from './flags.js';
import { compact } from './query.js';
import { resolveProjectTarget } from './target-resolution.js';
import { argument, flag, nonEmptyText, openWorktreeMode, worktreeBaseRef } from './values.js';

const worktrees = apiEndpoints.worktrees;

const branches = clientCommand('branches', {
  summary: 'List Git branches of a project and any worktrees attached to them.',
  examples: [
    { command: 'isagi worktrees branches --json' },
    { command: 'isagi worktrees branches --project 1 --json' },
  ],
  config: { project: projectFlag },
  run: Effect.fn('cli.worktrees.branches')(function* (args) {
    const projectId = yield* resolveProjectTarget(Option.getOrUndefined(args.project));
    return yield* call(worktrees.branches, { projectId });
  }),
});

const open = clientCommand('open', {
  summary: 'Open an existing branch/worktree or create a new branch worktree.',
  examples: [
    { command: 'isagi worktrees open feat/cli --base main --json' },
    {
      command: 'isagi worktrees open feat/cli --project 1 --base main --mode create_new --json',
      description: 'Fail if the branch or worktree already exists',
    },
  ],
  config: {
    branch: argument(nonEmptyText('branch'), 'The branch name to open or create.'),
    project: projectFlag,
    base: flag(
      'base',
      worktreeBaseRef,
      'Base ref when creating a new branch: <branch>, branch:<ref>, commit:<40-hex>, or detached-worktree:<id>.',
    ).pipe(Flag.optional),
    mode: flag(
      'mode',
      openWorktreeMode,
      'open (default, adopts existing branch/worktree) or create_new (refuses existing).',
    ).pipe(Flag.optional),
  },
  run: Effect.fn('cli.worktrees.open')(function* (args) {
    const projectId = yield* resolveProjectTarget(Option.getOrUndefined(args.project));
    return yield* call(
      worktrees.open,
      { projectId },
      {
        branch: args.branch,
        ...compact({
          base: Option.getOrUndefined(args.base),
          mode: Option.getOrUndefined(args.mode),
        }),
      },
    );
  }),
});

const setupPreflight = clientCommand('preflight', {
  summary: 'Inspect a project’s worktree setup hooks and their trust hash.',
  examples: [
    { command: 'isagi worktrees setup preflight --json' },
    { command: 'isagi worktrees setup preflight --project 1 --json' },
  ],
  config: { project: projectFlag },
  run: Effect.fn('cli.worktrees.setup.preflight')(function* (args) {
    const projectId = yield* resolveProjectTarget(Option.getOrUndefined(args.project));
    return yield* call(worktrees.setupPreflight, { projectId });
  }),
});

const setupTrust = clientCommand('trust', {
  summary: 'Trust a worktree setup hook hash (once or always) or disable hooks for a project.',
  examples: [
    { command: 'isagi worktrees setup trust --hash sha256:abc --json' },
    { command: 'isagi worktrees setup trust --project 1 --hash sha256:abc --always --json' },
    { command: 'isagi worktrees setup trust --project 1 --disable --json' },
  ],
  config: {
    project: projectFlag,
    hash: flag('hash', nonEmptyText('hash'), 'The setup hook hash from setup preflight.').pipe(
      Flag.optional,
    ),
    always: Flag.Boolean('always').pipe(
      Flag.withDescription('Always trust setup hooks for this project (requires --hash).'),
      Flag.withDefault(false),
    ),
    disable: Flag.Boolean('disable').pipe(
      Flag.withDescription('Disable worktree setup hooks for this project.'),
      Flag.withDefault(false),
    ),
  },
  requires: [['always', 'hash']],
  oneOf: [['hash', 'disable']],
  run: Effect.fn('cli.worktrees.setup.trust')(function* (args) {
    const projectId = yield* resolveProjectTarget(Option.getOrUndefined(args.project));
    const body: WorktreeSetupTrustInput = args.disable
      ? { action: 'disable_hooks' }
      : args.always
        ? { action: 'always_trust_project', hash: Option.getOrThrow(args.hash) }
        : { action: 'trust_hook_config', hash: Option.getOrThrow(args.hash) };
    return yield* call(worktrees.setupTrust, { projectId }, body);
  }),
});

const setupGroup = group('setup', {
  summary: 'Inspect and trust worktree setup hooks.',
  examples: [
    { command: 'isagi worktrees setup preflight --json' },
    { command: 'isagi worktrees setup trust --hash sha256:abc --json' },
  ],
  commands: [setupPreflight, setupTrust],
});

const deletePreflight = clientCommand('preflight', {
  summary: 'Check whether a worktree is root or dirty before deleting it.',
  examples: [{ command: 'isagi worktrees delete preflight --project 1 --worktree 3 --json' }],
  config: {
    project: requiredProjectFlag,
    worktree: requiredWorktreeFlag,
  },
  run: (args) =>
    call(worktrees.deletePreflight, {
      projectId: args.project,
      worktreeId: args.worktree,
    }),
});

const deleteWorktree = clientCommand('delete', {
  summary: 'Delete a non-root worktree (or run `delete preflight` first to inspect dirty state).',
  examples: [
    { command: 'isagi worktrees delete preflight --project 1 --worktree 3 --json' },
    { command: 'isagi worktrees delete --project 1 --worktree 3 --json' },
    {
      command: 'isagi worktrees delete --project 1 --worktree 3 --force --delete-branch --json',
      description: 'Force removal of a dirty checkout and delete the branch if safe',
    },
  ],
  config: {
    project: requiredProjectFlag,
    worktree: requiredWorktreeFlag,
    force: Flag.Boolean('force').pipe(
      Flag.withDescription(
        'Force checkout removal even when the worktree has uncommitted changes.',
      ),
      Flag.withDefault(false),
    ),
    deleteBranch: Flag.Boolean('delete-branch').pipe(
      Flag.withDescription('Delete the branch if it is safe to remove.'),
      Flag.withDefault(false),
    ),
  },
  subcommands: [deletePreflight],
  run: (args) =>
    call(
      worktrees.delete,
      { projectId: args.project, worktreeId: args.worktree },
      {
        checkoutRemovalMode: args.force ? 'force' : 'normal',
        branchRemovalMode: args.deleteBranch ? 'delete_if_safe' : 'preserve',
      },
    ),
});

export const worktreesGroup = group('worktrees', {
  summary: 'List branches, open worktrees, manage setup trust, and delete worktrees.',
  examples: [
    { command: 'isagi worktrees branches --json' },
    { command: 'isagi worktrees open feat/cli --base main --json' },
    { command: 'isagi worktrees delete --project 1 --worktree 3 --json' },
  ],
  commands: [branches, open, setupGroup, deleteWorktree],
});
