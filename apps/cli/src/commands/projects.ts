import { Effect } from 'effect';

import { apiEndpoints } from '@isagi/shared/contracts';

import { CliContext } from '../context.js';
import { call } from '../runtime-api.js';
import { clientCommand, group } from './define.js';
import { resolveProjectPath } from './target-resolution.js';
import { argument, nonEmptyText, positiveInteger } from './values.js';

const projects = apiEndpoints.projects;

const projectId = argument(positiveInteger('projectId'), 'The project.');
const projectPath = argument(
  nonEmptyText('path'),
  "Directory path (relative paths resolve against the current directory; quote ~ paths like '~/repo' so the runtime host expands ~ instead of the local shell).",
);

const add = clientCommand('add', {
  summary: 'Register a Git repository or folder as a project.',
  examples: [
    { command: 'isagi projects add . --json', description: 'Register the current directory' },
    { command: "isagi projects add '~/code/my-repo' --json" },
  ],
  config: { path: projectPath },
  run: Effect.fn('cli.projects.add')(function* (args) {
    const io = yield* CliContext;
    return yield* call(projects.add, { path: resolveProjectPath(io.cwd, args.path) });
  }),
});

const relocate = clientCommand('relocate', {
  summary: 'Point a missing project at its new directory path.',
  examples: [{ command: 'isagi projects relocate 1 /new/path/to/repo --json' }],
  config: { projectId, path: projectPath },
  run: Effect.fn('cli.projects.relocate')(function* (args) {
    const io = yield* CliContext;
    return yield* call(
      projects.relocate,
      { projectId: args.projectId },
      { path: resolveProjectPath(io.cwd, args.path) },
    );
  }),
});

const remove = clientCommand('delete', {
  summary: 'Remove a project from the workspace (does not delete files on disk).',
  examples: [{ command: 'isagi projects delete 1 --json' }],
  config: { projectId },
  run: (args) => call(projects.delete, { projectId: args.projectId }),
});

export const projectsGroup = group('projects', {
  summary: 'Register, relocate and delete workspace projects.',
  examples: [
    { command: 'isagi projects add . --json' },
    { command: "isagi projects relocate 1 '~/code/repo' --json" },
  ],
  commands: [add, relocate, remove],
});
