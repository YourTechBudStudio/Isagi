import { Effect, Option } from 'effect';

import { apiEndpoints } from '@isagi/shared/contracts';

import { call } from '../runtime-api.js';
import { checkpointsGroup } from './checkpoints.js';
import { clientCommand, group } from './define.js';
import { executionsGroup, operationsGroup } from './executions.js';
import { originFlag } from './flags.js';
import { runsGroup } from './runs.js';
import { resolveOrigin } from './target-resolution.js';

const list = clientCommand('list', {
  summary: 'List the workflows that can be launched from an origin worktree.',
  examples: [
    { command: 'isagi workflows list --json' },
    {
      command: `isagi workflows list --origin '{"worktreeId":3,"surfaceId":9}' --json`,
      description: 'From an explicit origin instead of the current directory',
    },
  ],
  config: { origin: originFlag },
  /** The workflows launchable from the origin worktree, with the origin that was used. */
  run: Effect.fn('cli.workflows.list')(function* (args) {
    const origin = yield* resolveOrigin(Option.getOrUndefined(args.origin));
    const { workflows } = yield* call(apiEndpoints.workflows.descriptors, { origin });
    return { origin, workflows };
  }),
});

/** Workflow commands: runs, executions, operations and checkpoints. */
export const workflowsGroup = group('workflows', {
  summary: 'Work with workflows and their runs, executions, operations and checkpoints.',
  examples: [
    { command: 'isagi workflows list --json' },
    { command: 'isagi workflows runs list --json' },
    { command: 'isagi workflows checkpoints show 5 --json' },
  ],
  commands: [list, runsGroup, executionsGroup, operationsGroup, checkpointsGroup],
});
