import { Clock, Duration, Effect, Option, Result, Schema } from 'effect';
import { Flag } from 'effect/cli';

import {
  apiEndpoints,
  workflowUserInputAnswersSchema,
  type WorkflowPlacementRequestDto,
  type WorkflowRunSummary,
} from '@isagi/shared/contracts';

import { CliFailure } from '../errors.js';
import { call } from '../runtime-api.js';
import { clientCommand, group } from './define.js';
import { cursorFlag, limitFlag, originFlag } from './flags.js';
import { readJsonObject } from './json-input.js';
import { compact } from './query.js';
import { resolveOrigin } from './target-resolution.js';
import {
  argument,
  flag,
  nonEmptyText,
  positiveInteger,
  runStatus,
  surfacePlacement,
  worktreePlacement,
} from './values.js';

const workflows = apiEndpoints.workflows;

export const waitPollIntervalMs = 1_000;

export type WorkflowWaitOutcome =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'paused'
  | 'user_continue'
  | 'user_input'
  | 'timeout';

export function classifyWaitRun(
  run: WorkflowRunSummary,
): Exclude<WorkflowWaitOutcome, 'timeout'> | null {
  switch (run.status) {
    case 'completed':
    case 'failed':
    case 'cancelled':
    case 'paused':
      return run.status;
    case 'waiting': {
      const kind = run.current?.wait?.kind;
      return kind === 'user_continue' || kind === 'user_input' ? kind : null;
    }
    case 'preparing':
    case 'running':
      return null;
  }
}

const runId = argument(positiveInteger('runId'), 'The run.');

/** A verb that takes only a run id and calls one route with it. */
function runAction(
  verb: string,
  summary: string,
  endpoint:
    | typeof workflows.getRun
    | typeof workflows.pause
    | typeof workflows.resume
    | typeof workflows.retry
    | typeof workflows.cancel
    | typeof workflows.dismiss,
) {
  return clientCommand(verb, {
    summary,
    examples: [{ command: `isagi workflows runs ${verb} 42 --json` }],
    config: { runId },
    run: (args) => call(endpoint, { runId: args.runId }),
  });
}

const launch = clientCommand('launch', {
  summary: 'Start a fresh run of a workflow, with explicit inputs and placement.',
  examples: [
    {
      command: `isagi workflows runs launch implement-story --inputs '{"story":47}' --json`,
      description: 'Launch from the worktree containing the current directory',
    },
    {
      command:
        'isagi workflows runs launch implement-story --inputs @inputs.json --worktree-placement existing:31 --surface-placement create:Experiment --json',
      description: 'Choose where the run works instead of the workflow’s placement hook',
    },
    {
      command: `isagi workflows runs launch implement-story --origin '{"worktreeId":3,"surfaceId":9}' --json`,
      description: 'Launch from an explicit origin',
    },
  ],
  config: {
    workflowKey: argument(nonEmptyText('workflowKey'), 'The workflow to launch.'),
    inputs: flag(
      'inputs',
      nonEmptyText('json|@file'),
      'The run inputs: a JSON object, or @<path> to a file holding one (relative to the current directory).',
    ).pipe(Flag.optional),
    worktreePlacement: flag(
      'worktree-placement',
      worktreePlacement,
      'current | existing:<worktreeId> | create:<branch>:<fromRef>. Give with --surface-placement.',
    ).pipe(Flag.optional),
    surfacePlacement: flag(
      'surface-placement',
      surfacePlacement,
      'current | existing:<surfaceId> | create:<title>. Give with --worktree-placement.',
    ).pipe(Flag.optional),
    origin: originFlag,
  },
  requires: [
    ['worktreePlacement', 'surfacePlacement'],
    ['surfacePlacement', 'worktreePlacement'],
  ],
  /**
   * Inputs are read and checked before any request. Placement is sent only when both halves are
   * given; otherwise the workflow's own `placement` hook decides, and the placement actually used
   * is read later with `workflows runs show`.
   */
  run: Effect.fn('cli.runs.launch')(function* (args) {
    const inputs = Option.isSome(args.inputs)
      ? yield* readJsonObject('--inputs', args.inputs.value)
      : undefined;
    const placement: WorkflowPlacementRequestDto | null =
      Option.isSome(args.worktreePlacement) && Option.isSome(args.surfacePlacement)
        ? { worktree: args.worktreePlacement.value, surface: args.surfacePlacement.value }
        : null;
    const origin = yield* resolveOrigin(Option.getOrUndefined(args.origin));
    const started = yield* call(workflows.start, {
      workflowKey: args.workflowKey,
      origin,
      ...(inputs === undefined ? {} : { inputs }),
      ...(placement === null ? {} : { placement }),
    });
    return { runId: started.runId, workflowKey: started.workflowKey, origin, placement };
  }),
});

const list = clientCommand('list', {
  summary: 'List runs, newest first.',
  examples: [
    { command: 'isagi workflows runs list --json' },
    {
      command: 'isagi workflows runs list --workflow implement-story --status failed --json',
      description: 'Failed runs of one workflow',
    },
  ],
  config: {
    workflow: flag('workflow', nonEmptyText('workflowKey'), 'Only runs of this workflow key.').pipe(
      Flag.optional,
    ),
    status: flag('status', runStatus, 'Only runs in this status.').pipe(Flag.optional),
    cursor: cursorFlag,
    limit: limitFlag,
  },
  run: (args) =>
    call(
      workflows.listRuns,
      compact({
        workflowKey: Option.getOrUndefined(args.workflow),
        status: Option.getOrUndefined(args.status),
        cursor: Option.getOrUndefined(args.cursor),
        limit: Option.getOrUndefined(args.limit),
      }),
    ),
});

const structure = clientCommand('structure', {
  summary: "Show a run's declared workflow structure, at its current build or at one it used.",
  examples: [
    { command: 'isagi workflows runs structure 42 --json' },
    { command: 'isagi workflows runs structure 42 --artifact-hash sha256:abc --json' },
  ],
  config: {
    runId,
    artifactHash: flag(
      'artifact-hash',
      nonEmptyText('hash'),
      'A build the run used, instead of its current one.',
    ).pipe(Flag.optional),
  },
  run: (args) =>
    call(
      workflows.getStructure,
      { runId: args.runId },
      compact({ artifactHash: Option.getOrUndefined(args.artifactHash) }),
    ),
});

const events = clientCommand('events', {
  summary: "List a run's event log: node steps, waits, pauses, code reloads, retries, logs.",
  examples: [
    { command: 'isagi workflows runs events 42 --json' },
    { command: 'isagi workflows runs events 42 --cursor 120 --json', description: 'The next page' },
  ],
  config: { runId, cursor: cursorFlag, limit: limitFlag },
  run: (args) =>
    call(
      workflows.listEvents,
      { runId: args.runId },
      compact({
        cursor: Option.getOrUndefined(args.cursor),
        limit: Option.getOrUndefined(args.limit),
      }),
    ),
});

const advance = clientCommand('advance', {
  summary: 'Answer a user_continue or user_input wait on a workflow run.',
  examples: [
    {
      command: 'isagi workflows runs advance 42 --execution 137 --json',
      description: 'Advance a user_continue wait',
    },
    {
      command: `isagi workflows runs advance 42 --execution 137 --answers '{"approve":true}' --json`,
      description: 'Answer a user_input wait',
    },
  ],
  config: {
    runId,
    execution: flag(
      'execution',
      positiveInteger('executionId'),
      'The waiting execution ID (from run.current.executionId).',
    ),
    answers: flag(
      'answers',
      nonEmptyText('json|@file'),
      'Answers for a user_input wait: a JSON object, or @<path> to a file holding one.',
    ).pipe(Flag.optional),
  },
  run: Effect.fn('cli.runs.advance')(function* (args) {
    let answers: typeof workflowUserInputAnswersSchema.Type | undefined;
    if (Option.isSome(args.answers)) {
      const parsed = yield* readJsonObject('--answers', args.answers.value);
      const decoded = Schema.decodeUnknownResult(workflowUserInputAnswersSchema)(parsed);
      if (Result.isFailure(decoded)) {
        return yield* CliFailure.of(
          'cli_usage_invalid',
          `--answers is not valid user input answers: ${decoded.failure.message}`,
          {
            context: { flag: '--answers' },
            recovery:
              'Pass a JSON object mapping question keys to strings, string arrays, or booleans, or @<path>.',
          },
        );
      }
      answers = decoded.success;
    }
    return yield* call(
      workflows.advance,
      { runId: args.runId },
      {
        executionId: args.execution,
        ...(answers === undefined ? {} : { answers }),
      },
    );
  }),
});

const wait = clientCommand('wait', {
  summary:
    'Poll a workflow run until it finishes, pauses, needs user action, or reaches --timeout.',
  examples: [
    { command: 'isagi workflows runs wait 42 --json' },
    {
      command: 'isagi workflows runs wait 42 --timeout 300 --json',
      description: 'Stop with outcome "timeout" after 300 seconds',
    },
  ],
  config: {
    runId,
    timeout: flag(
      'timeout',
      positiveInteger('seconds'),
      'Maximum seconds to wait before returning outcome "timeout".',
    ).pipe(Flag.optional),
  },
  run: Effect.fn('cli.runs.wait')(function* (args) {
    const startMs = yield* Clock.currentTimeMillis;
    const timeoutSeconds = Option.getOrUndefined(args.timeout);
    const deadlineMs = timeoutSeconds === undefined ? null : startMs + timeoutSeconds * 1_000;

    while (true) {
      const detail = yield* call(workflows.getRun, { runId: args.runId });
      const outcome = classifyWaitRun(detail.run);
      if (outcome !== null) {
        return { outcome, run: detail.run };
      }
      if (deadlineMs !== null) {
        const nowMs = yield* Clock.currentTimeMillis;
        const remainingMs = deadlineMs - nowMs;
        if (remainingMs <= 0) {
          return { outcome: 'timeout' as const, run: detail.run };
        }
        yield* Effect.sleep(Duration.millis(Math.min(waitPollIntervalMs, remainingMs)));
      } else {
        yield* Effect.sleep(Duration.millis(waitPollIntervalMs));
      }
    }
  }),
});

export const runsGroup = group('runs', {
  summary: 'Launch, inspect and control workflow runs.',
  examples: [
    { command: 'isagi workflows runs list --json' },
    { command: 'isagi workflows runs show 42 --json' },
    { command: 'isagi workflows runs wait 42 --timeout 300 --json' },
  ],
  commands: [
    launch,
    list,
    runAction(
      'show',
      'Show a run: its summary, inputs, and every graph invocation and execution.',
      workflows.getRun,
    ),
    structure,
    events,
    wait,
    advance,
    runAction('pause', 'Pause a run.', workflows.pause),
    runAction(
      'resume',
      'Resume a paused run on the latest verified build of its workflow.',
      workflows.resume,
    ),
    runAction(
      'retry',
      'Retry a failed run on the latest verified build of its workflow.',
      workflows.retry,
    ),
    runAction('cancel', 'Cancel a run.', workflows.cancel),
    runAction(
      'dismiss',
      'Dismiss a finished or cancelled run from its surface.',
      workflows.dismiss,
    ),
  ],
});
