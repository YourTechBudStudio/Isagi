import { Flag } from 'effect/cli';

import { flag, nonEmptyText, pageLimit, positiveInteger } from './values.js';

/** Flags several client commands share, with one description each. */

export const cursorFlag = flag(
  'cursor',
  positiveInteger('cursor'),
  "Continue from a previous page's nextCursor.",
).pipe(Flag.optional);

export const limitFlag = flag(
  'limit',
  pageLimit,
  'Page size (1–500; the runtime defaults to 100).',
).pipe(Flag.optional);

export const runFlag = flag('run', positiveInteger('runId'), 'The run the record belongs to.');

export const originFlag = flag(
  'origin',
  nonEmptyText('json|@file'),
  'Launch origin as a JSON object ({"worktreeId":<id>,"surfaceId":<id|null>}) or @<path>. Defaults to the current Isagi context, or the worktree containing the current directory.',
).pipe(Flag.optional);

export const projectFlag = flag(
  'project',
  positiveInteger('projectId'),
  'Target project ID. Defaults to the current Isagi context, or the project owning the current directory.',
).pipe(Flag.optional);

export const worktreeFlag = flag(
  'worktree',
  positiveInteger('worktreeId'),
  'Target worktree ID. Defaults to the current Isagi context, or the worktree containing the current directory.',
).pipe(Flag.optional);

export const requiredProjectFlag = flag(
  'project',
  positiveInteger('projectId'),
  'Target project ID (required).',
);

export const requiredWorktreeFlag = flag(
  'worktree',
  positiveInteger('worktreeId'),
  'Target worktree ID (required).',
);
