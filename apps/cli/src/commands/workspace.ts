import { Option } from 'effect';

import { apiEndpoints } from '@isagi/shared/contracts';

import { call } from '../runtime-api.js';
import { clientCommand, group } from './define.js';
import { projectFlag } from './flags.js';

const workspace = apiEndpoints.workspace;

const show = clientCommand('show', {
  summary: 'Show the full workspace snapshot: registered projects, worktrees, and surfaces.',
  examples: [{ command: 'isagi workspace show --json' }],
  config: {},
  run: () => call(workspace.get),
});

const context = clientCommand('context', {
  summary:
    'Show the current Isagi project, worktree, surface, pane, or command for the session running the CLI; fails outside Isagi.',
  examples: [{ command: 'isagi workspace context --json' }],
  config: {},
  run: () => call(workspace.context),
});

const reconcile = clientCommand('reconcile', {
  summary: 'Reconcile all projects, or one project when --project is given, against Git on disk.',
  examples: [
    { command: 'isagi workspace reconcile --json', description: 'Reconcile every project' },
    {
      command: 'isagi workspace reconcile --project 1 --json',
      description: 'Reconcile a single project',
    },
  ],
  config: { project: projectFlag },
  run: (args) =>
    call(workspace.reconcile, { projectId: Option.getOrUndefined(args.project) ?? null }),
});

export const workspaceGroup = group('workspace', {
  summary: 'Inspect and reconcile the workspace.',
  examples: [
    { command: 'isagi workspace show --json' },
    { command: 'isagi workspace context --json' },
    { command: 'isagi workspace reconcile --json' },
  ],
  commands: [show, context, reconcile],
});
