import { Effect, Option } from 'effect';
import { Flag } from 'effect/cli';

import { apiEndpoints } from '@isagi/shared/contracts';

import { call } from '../runtime-api.js';
import { clientCommand, group } from './define.js';
import { worktreeFlag } from './flags.js';
import { compact } from './query.js';
import { resolveWorktreeTarget } from './target-resolution.js';
import { argument, flag, nonEmptyText, positiveInteger } from './values.js';

const surfaces = apiEndpoints.surfaces;

const surfaceId = argument(positiveInteger('surfaceId'), 'The surface.');

const show = clientCommand('show', {
  summary: 'Show a surface, its split layout, and its panes and session statuses.',
  examples: [{ command: 'isagi surfaces show 7 --json' }],
  config: { surfaceId },
  run: (args) => call(surfaces.get, { surfaceId: args.surfaceId }),
});

const focus = clientCommand('focus', {
  summary:
    'Bring a surface, and optionally one of its panes, into view in every open Isagi app window, selecting its worktree. Keyboard input stays with the user until they click into it. Changes nothing when no window is open.',
  examples: [
    { command: 'isagi surfaces focus 7 --json' },
    { command: 'isagi surfaces focus 7 --pane 12 --json', description: 'Focus one pane' },
  ],
  config: {
    surfaceId,
    pane: flag(
      'pane',
      positiveInteger('paneId'),
      "A pane of the surface to focus; omit for the surface's active pane.",
    ).pipe(Flag.optional),
  },
  run: (args) =>
    call(
      surfaces.requestFocus,
      { surfaceId: args.surfaceId },
      compact({ paneId: Option.getOrUndefined(args.pane) }),
    ),
});

const create = clientCommand('create', {
  summary: 'Create a new empty surface in a worktree without changing UI focus.',
  examples: [
    { command: 'isagi surfaces create --json' },
    { command: 'isagi surfaces create --worktree 3 --title "Backend" --json' },
  ],
  config: {
    worktree: worktreeFlag,
    title: flag('title', nonEmptyText('title'), 'Surface title (1–80 characters).').pipe(
      Flag.optional,
    ),
  },
  run: Effect.fn('cli.surfaces.create')(function* (args) {
    const worktreeId = yield* resolveWorktreeTarget(Option.getOrUndefined(args.worktree));
    return yield* call(
      surfaces.createSurface,
      { worktreeId },
      compact({ title: Option.getOrUndefined(args.title) }),
    );
  }),
});

const rename = clientCommand('rename', {
  summary: 'Rename an existing surface.',
  examples: [{ command: 'isagi surfaces rename 7 "Review" --json' }],
  config: {
    surfaceId,
    title: argument(nonEmptyText('title'), 'The new surface title (1–80 characters).'),
  },
  run: (args) => call(surfaces.rename, { surfaceId: args.surfaceId }, { title: args.title }),
});

const remove = clientCommand('delete', {
  summary: 'Delete a surface and tear down its panes.',
  examples: [{ command: 'isagi surfaces delete 7 --json' }],
  config: { surfaceId },
  run: (args) => call(surfaces.delete, { surfaceId: args.surfaceId }),
});

export const surfacesGroup = group('surfaces', {
  summary: 'Inspect, create, focus, rename, and delete worktree surfaces.',
  examples: [
    { command: 'isagi surfaces create --title "Backend" --json' },
    { command: 'isagi surfaces show 7 --json' },
  ],
  commands: [show, create, focus, rename, remove],
});
