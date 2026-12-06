import { Effect, Option } from 'effect';
import { Flag } from 'effect/cli';

import {
  agentHarnessSchema,
  apiEndpoints,
  type AgentHarness,
  type PaneSessionSpec,
} from '@isagi/shared/contracts';

import { call } from '../runtime-api.js';
import { clientCommand, group } from './define.js';
import { worktreeFlag } from './flags.js';
import { compact } from './query.js';
import { resolveWorktreeTarget } from './target-resolution.js';
import {
  agentHarness,
  argument,
  flag,
  nonEmptyText,
  positiveInteger,
  splitDirection,
} from './values.js';

const surfaces = apiEndpoints.surfaces;

const agentFlag = flag(
  'agent',
  agentHarness,
  `Start an agent session with this harness (${agentHarnessSchema.literals.join(', ')}).`,
).pipe(Flag.optional);

const modelFlag = flag(
  'model',
  nonEmptyText('model'),
  'Model override for --agent (for OpenCode, use provider/model).',
).pipe(Flag.optional);

const effortFlag = flag(
  'effort',
  nonEmptyText('effort'),
  'Reasoning effort override for --agent.',
).pipe(Flag.optional);

const terminalFlag = Flag.Boolean('terminal').pipe(
  Flag.withDescription('Start a plain shell terminal session.'),
  Flag.withDefault(false),
);

function buildPaneSpec(args: {
  readonly agent: Option.Option<AgentHarness>;
  readonly model: Option.Option<string>;
  readonly effort: Option.Option<string>;
  readonly terminal: boolean;
}): PaneSessionSpec {
  if (args.terminal) return { kind: 'terminal_session' };
  return {
    kind: 'agent_session',
    harness: Option.getOrThrow(args.agent),
    ...compact({
      model: Option.getOrUndefined(args.model),
      effort: Option.getOrUndefined(args.effort),
    }),
  };
}

const start = clientCommand('start', {
  summary: 'Start the first pane (agent or terminal) on an empty surface.',
  examples: [
    { command: 'isagi panes start 7 --terminal --json' },
    { command: 'isagi panes start 7 --agent codex --model o3 --effort high --json' },
  ],
  config: {
    surfaceId: argument(positiveInteger('surfaceId'), 'The empty surface.'),
    agent: agentFlag,
    model: modelFlag,
    effort: effortFlag,
    terminal: terminalFlag,
  },
  requires: [
    ['model', 'agent'],
    ['effort', 'agent'],
  ],
  oneOf: [['agent', 'terminal']],
  run: (args) =>
    call(surfaces.startPane, { surfaceId: args.surfaceId }, { newPane: buildPaneSpec(args) }),
});

const split = clientCommand('split', {
  summary: 'Split an existing pane in a direction with a new agent or terminal session.',
  examples: [
    { command: 'isagi panes split 12 --direction right --terminal --json' },
    {
      command:
        'isagi panes split 12 --direction down --agent opencode --model anthropic/claude-sonnet-4-5 --worktree 3 --json',
    },
  ],
  config: {
    paneId: argument(positiveInteger('paneId'), 'The pane to split.'),
    direction: flag('direction', splitDirection, 'Split direction: left, right, up, or down.'),
    agent: agentFlag,
    model: modelFlag,
    effort: effortFlag,
    terminal: terminalFlag,
    worktree: worktreeFlag,
  },
  requires: [
    ['model', 'agent'],
    ['effort', 'agent'],
  ],
  oneOf: [['agent', 'terminal']],
  run: Effect.fn('cli.panes.split')(function* (args) {
    const worktreeId = yield* resolveWorktreeTarget(Option.getOrUndefined(args.worktree));
    return yield* call(
      surfaces.splitPane,
      { worktreeId },
      {
        paneId: args.paneId,
        direction: args.direction,
        newPane: buildPaneSpec(args),
      },
    );
  }),
});

const remove = clientCommand('delete', {
  summary: 'Delete a pane from a surface.',
  examples: [{ command: 'isagi panes delete 12 --surface 7 --json' }],
  config: {
    paneId: argument(positiveInteger('paneId'), 'The pane to delete.'),
    surface: flag('surface', positiveInteger('surfaceId'), 'The surface owning the pane.'),
  },
  run: (args) => call(surfaces.deletePane, { surfaceId: args.surface, paneId: args.paneId }),
});

export const panesGroup = group('panes', {
  summary: 'Start, split, and delete agent or terminal panes.',
  examples: [
    { command: 'isagi panes start 7 --terminal --json' },
    { command: 'isagi panes split 12 --direction right --agent codex --json' },
  ],
  commands: [start, split, remove],
});
