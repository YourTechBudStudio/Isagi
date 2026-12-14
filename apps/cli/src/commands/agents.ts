import { Clock, Duration, Effect, Option, Schema } from 'effect';
import { Argument, Flag } from 'effect/cli';

import {
  agentConversationUnavailableReasonSchema,
  apiEndpoints,
  type AgentSessionInteractionOrigin,
  type AgentBlockedKind,
  type AgentConversationUnavailableReason,
  type AgentLatestTurn,
  type AgentPromptModifier,
  type AgentSessionStatusOutput,
  type AgentSessionTurn,
} from '@isagi/shared/contracts';
import type { RuntimeClient } from '@isagi/shared/runtime-client';

import { CliFailure } from '../errors.js';
import { runtimeRecovery } from '../recovery.js';
import { call } from '../runtime-api.js';
import { clientCommand, group } from './define.js';
import { readPromptText } from './prompt-input.js';
import { compact } from './query.js';
import {
  argument,
  attentionState,
  flag,
  interactionMode,
  isoTimestamp,
  nonEmptyText,
  positiveInteger,
} from './values.js';

const agentSessions = apiEndpoints.agentSessions;
const surfaces = apiEndpoints.surfaces;

export const agentWaitPollIntervalMs = 500;

export type AgentWaitResult =
  | {
      readonly outcome: 'ended';
      readonly agentSessionId: number;
      readonly since: string | null;
      readonly turn: AgentSessionTurn;
      readonly reply: string;
      readonly status: AgentSessionStatusOutput;
    }
  | {
      readonly outcome: 'ended';
      readonly agentSessionId: number;
      readonly since: string | null;
      readonly turn: AgentSessionTurn;
      readonly reply: null;
      readonly replyUnavailable: AgentConversationUnavailableReason;
      readonly status: AgentSessionStatusOutput;
    }
  | {
      readonly outcome: 'failed';
      readonly agentSessionId: number;
      readonly since: string | null;
      readonly reason: 'harness_error' | 'new_start_supersedes';
      readonly turn: AgentSessionTurn;
      readonly status: AgentSessionStatusOutput;
    }
  | {
      readonly outcome: 'interrupted';
      readonly agentSessionId: number;
      readonly since: string | null;
      readonly reason: 'user_interrupt' | 'session_died';
      readonly turn: AgentSessionTurn | null;
      readonly status: AgentSessionStatusOutput;
    }
  | {
      readonly outcome: 'blocked';
      readonly agentSessionId: number;
      readonly since: string | null;
      readonly blockedKind: AgentBlockedKind;
      readonly turn: AgentSessionTurn | null;
      readonly status: AgentSessionStatusOutput;
    }
  | {
      readonly outcome: 'timeout';
      readonly agentSessionId: number;
      readonly since: string | null;
      readonly turn: AgentSessionTurn | null;
      readonly status: AgentSessionStatusOutput;
    };

export type AgentWaitDecision =
  | { readonly kind: 'ended'; readonly turn: AgentSessionTurn }
  | {
      readonly kind: 'settled';
      readonly result: Exclude<AgentWaitResult, { readonly outcome: 'ended' | 'timeout' }>;
    };

/**
 * Interactive CLI wait policy over a server-derived status snapshot.
 *
 * Checks settled/interrupted `latestTurn` states before `live && activity === 'blocked'`, and
 * inspects `latestTurn.turn.interrupted` rather than session-wide `status.activity === 'interrupted'`
 * so follow-up `agents send --wait` calls never inherit a prior turn's interrupt.
 */
export function classifyAgentWait(
  status: AgentSessionStatusOutput,
  since: string | null,
): AgentWaitDecision | null {
  const { agentSessionId, latestTurn } = status;
  switch (latestTurn.status) {
    case 'ended':
      return { kind: 'ended', turn: latestTurn.turn };
    case 'died_before_start':
      return {
        kind: 'settled',
        result: {
          outcome: 'interrupted',
          agentSessionId,
          since,
          reason: 'session_died',
          turn: null,
          status,
        },
      };
    case 'failed':
      if (latestTurn.reason === 'session_died') {
        return {
          kind: 'settled',
          result: {
            outcome: 'interrupted',
            agentSessionId,
            since,
            reason: 'session_died',
            turn: latestTurn.turn,
            status,
          },
        };
      }
      return {
        kind: 'settled',
        result: {
          outcome: 'failed',
          agentSessionId,
          since,
          reason: latestTurn.reason,
          turn: latestTurn.turn,
          status,
        },
      };
    case 'open':
      if (latestTurn.turn.interrupted) {
        return {
          kind: 'settled',
          result: {
            outcome: 'interrupted',
            agentSessionId,
            since,
            reason: 'user_interrupt',
            turn: latestTurn.turn,
            status,
          },
        };
      }
      break;
    case 'none':
    case 'gapped':
    case 'ambiguous':
      break;
  }

  if (status.live && status.activity === 'blocked' && status.blockedKind !== null) {
    return {
      kind: 'settled',
      result: {
        outcome: 'blocked',
        agentSessionId,
        since,
        blockedKind: status.blockedKind,
        turn: turnOf(latestTurn),
        status,
      },
    };
  }

  return null;
}

function turnOf(latestTurn: AgentLatestTurn): AgentSessionTurn | null {
  return 'turn' in latestTurn ? latestTurn.turn : null;
}

const finishEndedWait = Effect.fn('cli.agents.finishEndedWait')(function* (input: {
  readonly agentSessionId: number;
  readonly since: string | null;
  readonly turn: AgentSessionTurn;
  readonly status: AgentSessionStatusOutput;
}): Effect.fn.Return<
  Extract<AgentWaitResult, { readonly outcome: 'ended' }>,
  CliFailure,
  RuntimeClient
> {
  const { agentSessionId, since, turn, status } = input;
  const query =
    since === null ? ({ scope: 'latest' } as const) : ({ scope: 'latest', since } as const);

  return yield* call(agentSessions.getConversation, { agentSessionId }, query).pipe(
    Effect.flatMap((conversation) => {
      if (conversation.scope !== 'latest') {
        return Effect.fail(
          CliFailure.of(
            'runtime_response_invalid',
            `Expected scope "latest" from ${agentSessions.getConversation.id}, got "${conversation.scope}".`,
            { context: { endpointId: agentSessions.getConversation.id } },
          ),
        );
      }
      return Effect.succeed({
        outcome: 'ended' as const,
        agentSessionId,
        since,
        turn,
        reply: conversation.reply,
        status,
      });
    }),
    Effect.catch((failure) => {
      if (
        failure.document.code === 'conversation_unavailable' &&
        Schema.is(agentConversationUnavailableReasonSchema)(failure.document.reason)
      ) {
        return Effect.succeed({
          outcome: 'ended' as const,
          agentSessionId,
          since,
          turn,
          reply: null,
          replyUnavailable: failure.document.reason,
          status,
        });
      }
      return Effect.fail(failure);
    }),
  );
});

const runAgentWaitLoop = Effect.fn('cli.agents.waitLoop')(function* (
  agentSessionId: number,
  options: {
    readonly since: string | undefined;
    readonly timeoutSeconds: number | undefined;
  },
): Effect.fn.Return<AgentWaitResult, CliFailure, RuntimeClient> {
  const startMs = yield* Clock.currentTimeMillis;
  const deadlineMs =
    options.timeoutSeconds === undefined ? null : startMs + options.timeoutSeconds * 1_000;
  const since = options.since ?? null;
  const statusQuery = options.since === undefined ? {} : { since: options.since };

  while (true) {
    const snapshot = yield* call(agentSessions.getStatus, { agentSessionId }, statusQuery);
    const decision = classifyAgentWait(snapshot, since);
    if (decision !== null) {
      if (decision.kind === 'ended') {
        return yield* finishEndedWait({
          agentSessionId,
          since,
          turn: decision.turn,
          status: snapshot,
        });
      }
      return decision.result;
    }

    if (deadlineMs !== null) {
      const nowMs = yield* Clock.currentTimeMillis;
      const remainingMs = deadlineMs - nowMs;
      if (remainingMs <= 0) {
        return {
          outcome: 'timeout',
          agentSessionId,
          since,
          turn: turnOf(snapshot.latestTurn),
          status: snapshot,
        };
      }
      yield* Effect.sleep(Duration.millis(Math.min(agentWaitPollIntervalMs, remainingMs)));
    } else {
      yield* Effect.sleep(Duration.millis(agentWaitPollIntervalMs));
    }
  }
});

const agentSessionIdArg = argument(positiveInteger('agentSessionId'), 'The agent session ID.');

const sinceFlag = flag(
  'since',
  isoTimestamp,
  'ISO-8601 timestamp with UTC or offset designator (for example sentAt from `agents send`).',
).pipe(Flag.optional);

const timeoutFlag = flag(
  'timeout',
  positiveInteger('seconds'),
  'Maximum seconds to wait before returning outcome "timeout".',
).pipe(Flag.optional);

const list = clientCommand('list', {
  summary:
    'List every agent session a pane holds: placement, harness and native session ID, controller mode, activity and attention.',
  examples: [
    { command: 'isagi agents list --json' },
    {
      command: 'isagi agents list --attention waiting --json',
      description: 'Only the agents waiting on a person',
    },
    { command: 'isagi agents list --worktree 3 --surface 7 --json' },
  ],
  config: {
    worktree: flag('worktree', positiveInteger('worktreeId'), 'Only agents in this worktree.').pipe(
      Flag.optional,
    ),
    surface: flag('surface', positiveInteger('surfaceId'), 'Only agents on this surface.').pipe(
      Flag.optional,
    ),
    attention: flag(
      'attention',
      attentionState,
      'Only agents in this attention state (idle, working, waiting, error).',
    ).pipe(Flag.optional),
  },
  run: (args) =>
    call(
      agentSessions.list,
      compact({
        worktreeId: Option.getOrUndefined(args.worktree),
        surfaceId: Option.getOrUndefined(args.surface),
        attention: Option.getOrUndefined(args.attention),
      }),
    ),
});

const status = clientCommand('status', {
  summary:
    'Show live status, placement, turns, and latest-turn classification for an agent session.',
  examples: [{ command: 'isagi agents status 7 --json' }],
  config: { agentSessionId: agentSessionIdArg },
  run: (args) => call(agentSessions.getStatus, { agentSessionId: args.agentSessionId }, {}),
});

const send = clientCommand('send', {
  summary:
    'Send a prompt (inline text, @<path>, or `-` for stdin) and/or --skill / --command modifiers to a running terminal or GUI agent session. Place `--` before an inline prompt starting with `-`.',
  examples: [
    {
      command: 'isagi agents send 7 "Summarize the diff" --wait --json',
      description: 'Send inline text and wait for the turn to settle',
    },
    {
      command: 'isagi agents send 7 @prompt.md --skill review --json',
      description: 'Send a prompt from a file with a skill modifier',
    },
    {
      command: 'isagi agents send 7 - --wait --timeout 300 --json',
      description: 'Read prompt text from stdin and wait up to 300 seconds',
    },
    {
      command: 'isagi agents send 7 --json -- "-list the failing checks"',
      description: 'Use `--` before an inline prompt that starts with `-`',
    },
  ],
  config: {
    agentSessionId: agentSessionIdArg,
    prompt: Argument.String('prompt').pipe(
      Argument.withDescription(
        'Prompt text, @<path> to a UTF-8 file, or `-` to read stdin. Omit for modifiers-only sends; place `--` before an inline prompt starting with `-`.',
      ),
      Argument.optional,
    ),
    skill: flag(
      'skill',
      nonEmptyText('name'),
      'Skill modifier name (repeatable, without sigil).',
    ).pipe(Flag.atLeast(0)),
    command: flag(
      'command',
      nonEmptyText('name'),
      'Command modifier name (at most once, without sigil; mutually exclusive with --skill).',
    ).pipe(Flag.atMost(1)),
    wait: Flag.Boolean('wait').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Wait for the submitted turn to settle, interrupt, block, or time out.'),
    ),
    timeout: flag(
      'timeout',
      positiveInteger('seconds'),
      'Maximum seconds to wait for turn settlement (requires --wait).',
    ).pipe(Flag.optional),
  },
  requires: [['timeout', 'wait']],
  mutuallyExclusive: [['skill', 'command']],
  run: Effect.fn('cli.agents.send')(function* (args) {
    const prompt = yield* readPromptText(args.prompt);
    let modifiers: readonly AgentPromptModifier[] | undefined;
    if (args.skill.length > 0) {
      modifiers = args.skill.map((name) => ({ kind: 'skill' as const, name }));
    } else if (args.command.length === 1) {
      modifiers = [{ kind: 'command' as const, name: args.command[0]! }];
    }

    const sent = yield* call(
      agentSessions.sendPrompt,
      { agentSessionId: args.agentSessionId },
      {
        ...(prompt === undefined ? {} : { prompt }),
        ...(modifiers === undefined ? {} : { modifiers }),
      },
    );

    if (!args.wait) return sent;
    return yield* runAgentWaitLoop(args.agentSessionId, {
      since: sent.sentAt,
      timeoutSeconds: Option.getOrUndefined(args.timeout),
    });
  }),
});

const wait = clientCommand('wait', {
  summary:
    'Poll an agent session until its latest turn ends, fails, is interrupted, becomes blocked, or reaches --timeout.',
  examples: [
    { command: 'isagi agents wait 7 --json' },
    {
      command: 'isagi agents wait 7 --since 2026-12-05T20:00:00.000Z --timeout 300 --json',
      description: 'Wait for a turn started at or after sentAt with a 300-second deadline',
    },
  ],
  config: {
    agentSessionId: agentSessionIdArg,
    since: sinceFlag,
    timeout: timeoutFlag,
  },
  run: (args) =>
    runAgentWaitLoop(args.agentSessionId, {
      since: Option.getOrUndefined(args.since),
      timeoutSeconds: Option.getOrUndefined(args.timeout),
    }),
});

const reply = clientCommand('reply', {
  summary: 'Read the latest assistant reply for an agent session (optionally anchored to --since).',
  examples: [
    { command: 'isagi agents reply 7 --json' },
    { command: 'isagi agents reply 7 --since 2026-12-05T20:00:00.000Z --json' },
  ],
  config: {
    agentSessionId: agentSessionIdArg,
    since: sinceFlag,
  },
  run: (args) => {
    const since = Option.getOrUndefined(args.since);
    return call(
      agentSessions.getConversation,
      { agentSessionId: args.agentSessionId },
      since === undefined ? { scope: 'latest' } : { scope: 'latest', since },
    );
  },
});

const history = clientCommand('history', {
  summary: 'Read the full flattened conversation history for an agent session.',
  examples: [{ command: 'isagi agents history 7 --json' }],
  config: { agentSessionId: agentSessionIdArg },
  run: (args) =>
    call(agentSessions.getConversation, { agentSessionId: args.agentSessionId }, { scope: 'all' }),
});

const interrupt = clientCommand('interrupt', {
  summary:
    "Send the harness's clean interrupt sequence to an active terminal or GUI agent session without exiting it.",
  examples: [{ command: 'isagi agents interrupt 7 --json' }],
  config: { agentSessionId: agentSessionIdArg },
  run: (args) => call(agentSessions.interrupt, { agentSessionId: args.agentSessionId }),
});

/**
 * The controller the pane shows now, as the switch's compare-and-set origin. An agent no pane holds
 * has none, and the runtime would refuse it as not found, so the CLI does the same.
 */
const currentController = Effect.fn('cli.agents.currentController')(function* (
  agentSessionId: number,
) {
  const placement = yield* call(agentSessions.getStatus, { agentSessionId }, {});
  const detail =
    placement.surfaceId === null
      ? null
      : yield* call(surfaces.get, { surfaceId: placement.surfaceId });
  const pane = detail?.panes.find(
    (candidate) =>
      candidate.session?.kind === 'agent_session' &&
      candidate.session.agentSession.id === agentSessionId,
  );
  if (pane?.session?.kind !== 'agent_session') {
    return yield* new CliFailure({
      document: {
        code: 'agent_session_not_found',
        message: `No pane holds agent session ${agentSessionId}.`,
        recovery: runtimeRecovery({ code: 'agent_session_not_found' }),
        context: { agentSessionId },
      },
      raw: false,
    });
  }
  const agent = pane.session.agentSession;
  return {
    generation: agent.interaction.generation,
    fluidcastSessionId:
      agent.interaction.mode === 'fluidcast' ? agent.interaction.fluidcastSessionId : null,
    processIncarnation: agent.processIncarnation,
  } satisfies AgentSessionInteractionOrigin;
});

const mode = clientCommand('mode', {
  summary:
    'Switch an agent between terminal, GUI chat, and Fluidcast voice mode; `gui` <-> `fluidcast` keeps the live SDK process running, while `terminal` <-> `gui|fluidcast` hands off via its resume plan.',
  examples: [
    {
      command: 'isagi agents mode 7 gui --json',
      description: 'Switch the agent pane to GUI chat mode',
    },
    {
      command: 'isagi agents mode 7 gui --default --json',
      description: 'Switch to GUI chat mode and save it as the default interface for this harness',
    },
    {
      command: 'isagi agents mode 7 fluidcast --json',
      description: 'Hand the agent to Fluidcast voice mode',
    },
    {
      command: 'isagi agents mode 7 terminal --json',
      description: 'Return to the terminal, or restart a stopped terminal agent',
    },
  ],
  config: {
    agentSessionId: agentSessionIdArg,
    mode: argument(interactionMode, 'The controller to switch to: terminal, gui, or fluidcast.'),
    default: Flag.Boolean('default').pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        'Also persist this non-voice interface (terminal or gui) as the harness default in config.yaml.',
      ),
    ),
  },
  run: Effect.fn('cli.agents.mode')(function* (args) {
    if (args.default && args.mode === 'fluidcast') {
      return yield* CliFailure.of(
        'cli_usage_invalid',
        '--default can only be used with "terminal" or "gui", not "fluidcast".',
      );
    }
    const from = yield* currentController(args.agentSessionId);
    const switched = yield* call(
      agentSessions.setInteractionMode,
      { agentSessionId: args.agentSessionId },
      { mode: args.mode, from, ...(args.default ? { persistDefault: true } : {}) },
    );
    return { agentSessionId: args.agentSessionId, ...switched };
  }),
});

export const agentsGroup = group('agents', {
  summary:
    'List, inspect, prompt, await, read, interrupt, and switch the controller of interactive agent sessions.',
  examples: [
    { command: 'isagi agents list --attention waiting --json' },
    { command: 'isagi agents status 7 --json' },
    { command: 'isagi agents send 7 "Summarize the diff" --wait --json' },
    { command: 'isagi agents wait 7 --timeout 300 --json' },
    { command: 'isagi agents interrupt 7 --json' },
  ],
  commands: [list, status, send, wait, reply, history, interrupt, mode],
});
