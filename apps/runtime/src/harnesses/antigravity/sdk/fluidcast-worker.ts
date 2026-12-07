/**
 * The Antigravity Fluidcast worker source (`SdkWorkerSource`), over `agy acp` and agy's `brain/` folders.
 * `HarnessLaunchers` wraps `connect` with the SDK recorder and turns the source into a live Fluidcast `Worker`:
 *
 * - When `options.sessionId` is set, opens a short-lived `agy acp` up front (its recorded directory from
 *   `session/list`, its history replayed by `session/load`) and reads its subagents from `brain/`, nested under the
 *   calls that started them.
 * - `connect` runs one long-lived `agy acp` in `auto` mode (required: an unattended worker must never wait on an
 *   approval), declines any approval or question agy still asks, sends each message as a `session/prompt` (a second
 *   one steers the running turn), and tracks turns, subagents and background work through `fluidcast-turn.ts`.
 * - `skills` reads `available_commands_update` from a fresh session in a short-lived `agy acp`.
 *
 * agy runs with the user's own installation, sign-in and conversation store, so a Voice session and the agy TUI
 * share conversations both ways. Nothing here writes agy's configuration or its `brain/` folders.
 */
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type { WorkerEvent } from '@yourtechbudstudio/fluidcast-tool-agent';
import {
  modifierName,
  type Modifier,
  type Skill,
  type SkillsUnavailable,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import {
  Cause,
  Data,
  Effect,
  FiberHandle,
  Option,
  Queue,
  Stream,
  SubscriptionRef,
  type Scope,
} from 'effect';

import {
  boundedListing,
  WorkerSetupError,
  type InternalMessage,
  type SdkWorkerSource,
} from '../../sdk/index.js';
import {
  defaultAcpLaunch,
  openAcpProcess,
  type AcpLineTransport,
  type AcpProcessExit,
} from './acp-process.js';
import {
  AcpRpcClosed,
  AcpRpcFailure,
  internalErrorReply,
  type AcpServerReply,
  type AcpServerRequest,
} from './acp-rpc.js';
import {
  AcpModeUnavailable,
  AcpSessionNotFound,
  makeAcpConnection,
  shortLivedAcp,
  type AcpConnection,
} from './acp-session.js';
import type { AcpCommand } from './acp-updates.js';
import {
  currentParentStepIndex,
  hasPendingHighPriorityWake,
  readAntigravitySubagents,
  readAntigravitySubagentStates,
  readParentErrorAfterStep,
  subagentStepCursor,
  watchAntigravityBrain,
} from './brain-watch.js';
import { replayToHistory } from './fluidcast-transcript.js';
import { initialTurnState, step, type TurnInput, type TurnTiming } from './fluidcast-turn.js';

/** The mode Voice requires: agy decides approvals itself. */
export const voiceMode = 'auto';
/** One skill or command per message, as Isagi's Claude Code and Codex workers. */
const maxModifiers = 1;

/** The SDK driver's options (`AntigravityWorkerOptions` in `contract.ts`), with defaults and test seams. */
export interface AntigravityWorkerSettings {
  /** Where a new worker runs. */
  readonly cwd: string;
  /** The `agy` binary to run as `agy acp`. Default: `agy` on the environment's `PATH`. */
  readonly executable?: string | undefined;
  /** Stored Antigravity conversation ID to resume; omit for a new session. */
  readonly sessionId?: string | undefined;
  /** agy's complete environment. Default: the runtime's. */
  readonly environment?: NodeJS.ProcessEnv | undefined;
  /** Test seam: opens one ACP transport for a process working in `cwd`. Default: `agy acp`. */
  readonly open?: ((cwd: string) => Effect.Effect<AcpTransport, unknown, Scope.Scope>) | undefined;
  /** Test seam: the home directory whose `.gemini/antigravity-cli/brain/` is read. */
  readonly home?: string | undefined;
  /** Test seams: the `brain/` poll interval, the tracker's delays and the skills timeout. */
  readonly brainPollMs?: number | undefined;
  readonly timing?: Partial<TurnTiming> | undefined;
  readonly listSkillsTimeoutMs?: number | undefined;
}

/**
 * agy recognises a command or skill only at the start of a message, as `/name <prompt>`: the modifier receives the
 * whole prompt as its arguments.
 */
export const composeMessage = (prompt: string, modifiers: ReadonlyArray<Modifier>): string => {
  const [modifier] = modifiers;
  if (modifier === undefined) return prompt;
  if (modifiers.length > maxModifiers) {
    throw new Error(`Antigravity takes at most ${maxModifiers} modifier, got ${modifiers.length}`);
  }
  if (!modifierName.test(modifier.name)) throw new Error('Invalid Antigravity modifier name');
  // No space before an empty prompt or one that starts on a new line.
  const separator = /^(\s|$)/.test(prompt) ? '' : ' ';
  return `/${modifier.name}${separator}${prompt}`;
};

/**
 * The answer to anything agy asks an unattended worker: a permission prompt (including `interaction_*` questions)
 * is cancelled, an elicitation (`ask_question`) is cancelled, and anything else gets JSON-RPC's internal error, so
 * agy never waits on a person who is not there.
 */
export const declineServerRequest = (request: AcpServerRequest): Effect.Effect<AcpServerReply> => {
  const reply: AcpServerReply =
    request.method === 'session/request_permission'
      ? { result: { outcome: { outcome: 'cancelled' } } }
      : request.method === 'elicitation/create'
        ? { result: { action: 'cancel' } }
        : internalErrorReply('Isagi Voice does not answer this request.');
  return Effect.logInfo('Antigravity worker declined a request').pipe(
    Effect.annotateLogs({ method: request.method }),
    Effect.as(reply),
  );
};

/** Structured, payload-free annotations for a failure: its tag, and the method and code of an RPC failure. */
const failureAnnotations = (error: unknown): Record<string, unknown> => {
  if (Cause.isTimeoutError(error)) return { failure: 'TimedOut' };
  if (typeof error !== 'object' || error === null) return { failure: 'Unknown' };
  const record = error as {
    _tag?: unknown;
    method?: unknown;
    code?: unknown;
    systemErrorCode?: unknown;
  };
  return {
    failure: typeof record._tag === 'string' ? record._tag : 'Unknown',
    ...(typeof record.method === 'string' ? { method: record.method } : {}),
    ...(typeof record.code === 'number' ? { code: record.code } : {}),
    ...(typeof record.systemErrorCode === 'string'
      ? { systemErrorCode: record.systemErrorCode }
      : {}),
  };
};

/** An ACP transport, with the process's exit when it is one: its exit code and signal are its only diagnostics. */
export type AcpTransport = AcpLineTransport & {
  readonly exit?: Effect.Effect<AcpProcessExit> | undefined;
};

/** How long a closed transport's process may take to report its exit before it is logged as unknown. */
const exitReportMs = 1000;

/** The process's exit code and signal for a log, once it has exited; `exit: 'unknown'` when it does not say. */
const exitAnnotations = (transport: AcpTransport): Effect.Effect<Record<string, unknown>> =>
  transport.exit === undefined
    ? Effect.succeed({})
    : transport.exit.pipe(
        Effect.timeoutOption(exitReportMs),
        Effect.map((exit) =>
          Option.match(exit, {
            onNone: () => ({ exit: 'unknown' }),
            onSome: ({ exitCode, signal }) => ({ exitCode, signal }),
          }),
        ),
      );

/** The commands that can be sent as modifiers: valid names, first of each, as `Skill`s. */
export const skillsOf = (commands: readonly AcpCommand[]): Skill[] => {
  const seen = new Set<string>();
  return commands.flatMap((command) => {
    if (!modifierName.test(command.name) || seen.has(command.name)) return [];
    seen.add(command.name);
    return [{ name: command.name, description: command.description ?? '' }];
  });
};

/** The process ended before agy listed its commands. */
class ListingEnded extends Data.TaggedError('ListingEnded')<{}> {}

type LoopInput = TurnInput | { readonly _tag: 'Ended'; readonly fault: ToolFault };

/** A new session holds no earlier work: no dormant subagents and no stale wake. */
const freshBaseline = { dormantSubagents: new Map<string, number>(), staleWake: false } as const;

/** Builds an Antigravity `SdkWorkerSource`. */
export const antigravityWorkerSource = (
  options: AntigravityWorkerSettings,
): Effect.Effect<SdkWorkerSource, WorkerSetupError> =>
  Effect.gen(function* () {
    const environment = options.environment ?? process.env;
    const launch = { ...defaultAcpLaunch, command: options.executable ?? defaultAcpLaunch.command };
    const open = options.open ?? ((cwd: string) => openAcpProcess({ environment, cwd, launch }));
    const brain = { home: options.home };

    const attach = (sessionId: string) =>
      Effect.gen(function* () {
        const read = yield* shortLivedAcp(open(options.cwd), (connection) =>
          Effect.gen(function* () {
            const listed = yield* connection.findSession(sessionId);
            const cwd = listed?.cwd ?? options.cwd;
            const loaded = yield* connection.loadSession({ sessionId, cwd });
            return { cwd, replay: loaded.replay };
          }),
        );
        const subagents = yield* readAntigravitySubagents(sessionId, brain);
        return {
          cwd: read.cwd,
          history: replayToHistory({ rootSessionId: sessionId, updates: read.replay, subagents }),
          /**
           * The subagent steps attach read: a resumed `connect` streams only what came after, however long
           * after the read it connects (the live worker connects lazily on its first send).
           */
          attachedCursor: subagentStepCursor(subagents),
        };
      }).pipe(
        Effect.tapError((error) =>
          Effect.logWarning('Antigravity session could not be attached').pipe(
            Effect.annotateLogs({ sessionId, ...failureAnnotations(error) }),
          ),
        ),
        Effect.mapError(
          (error) =>
            new WorkerSetupError({
              sessionId,
              reason: error instanceof AcpSessionNotFound ? 'SessionNotFound' : 'SessionUnreadable',
            }),
        ),
      );

    const attached =
      options.sessionId === undefined
        ? { cwd: options.cwd, history: [] as const, attachedCursor: undefined }
        : yield* attach(options.sessionId);

    const skills: Effect.Effect<ReadonlyArray<Skill>, SkillsUnavailable> = boundedListing(
      shortLivedAcp(open(attached.cwd), (connection) =>
        Effect.gen(function* () {
          const session = yield* connection.newSession({ cwd: attached.cwd });
          const commands = yield* connection.updates.pipe(
            Stream.filter(
              (notification) =>
                notification.sessionId === session.sessionId &&
                notification.update.kind === 'available_commands_update',
            ),
            Stream.runHead,
          );
          if (Option.isNone(commands)) return yield* Effect.fail(new ListingEnded());
          const { update } = commands.value;
          return update.kind === 'available_commands_update' ? skillsOf(update.commands) : [];
        }),
      ),
      (error) =>
        Effect.logWarning('Antigravity skills unavailable').pipe(
          Effect.annotateLogs(failureAnnotations(error)),
        ),
      options.listSkillsTimeoutMs,
    );

    /**
     * What a resumed session already holds on disk: subagents left unfinished (with their highest step index), whose
     * process may be gone with the TUI that ran them, and a wake already pending. Neither may hold this connection's
     * turns until it changes (see `dormantSubagents` and `staleWake` in the tracker).
     */
    const connectBaseline = (rootSessionId: string) =>
      Effect.gen(function* () {
        const subagents = yield* readAntigravitySubagents(rootSessionId, brain);
        const cursor = subagentStepCursor(subagents);
        const dormantSubagents = new Map(
          subagents.flatMap((subagent) =>
            subagent.finished
              ? []
              : [[subagent.conversationId, cursor.get(subagent.conversationId) ?? -1] as const],
          ),
        );
        const staleWake = yield* hasPendingHighPriorityWake(rootSessionId, brain);
        if (dormantSubagents.size > 0 || staleWake) {
          yield* Effect.logInfo('Antigravity session resumed with earlier work pending').pipe(
            Effect.annotateLogs({
              sessionId: rootSessionId,
              dormantSubagents: dormantSubagents.size,
              staleWake,
            }),
          );
        }
        return { dormantSubagents, staleWake };
      });

    /**
     * Every input through the turn tracker, one at a time, on one queue: the session's updates, prompt dispatches and
     * answers, `brain/` events and elapsed reads and timers. The end of the process fails the stream once every input
     * before it is processed; a rejected prompt fails it in order too. Interruption tears everything down.
     */
    const track = (context: {
      readonly connection: AcpConnection;
      readonly transport: AcpTransport;
      readonly rootSessionId: string;
      readonly input: Stream.Stream<InternalMessage>;
      readonly resumeAfter: ReadonlyMap<string, number> | undefined;
      readonly baseline: {
        readonly dormantSubagents: ReadonlyMap<string, number>;
        readonly staleWake: boolean;
      };
    }): Stream.Stream<WorkerEvent, ToolFault> =>
      Stream.callback<WorkerEvent, ToolFault>((events) =>
        Effect.gen(function* () {
          const { connection, rootSessionId } = context;
          const inputs = yield* Queue.unbounded<LoopInput>();
          const offer = (value: LoopInput) => Effect.asVoid(Queue.offer(inputs, value));
          const grace = yield* FiberHandle.make();
          const silence = yield* FiberHandle.make();
          const forwarded = yield* SubscriptionRef.make(0);

          // The session's updates, in order; the process's end follows the last of them.
          yield* connection.updates.pipe(
            Stream.runForEach((notification) =>
              (notification.sessionId === rootSessionId
                ? offer({ _tag: 'Update', update: notification.update })
                : Effect.void
              ).pipe(Effect.andThen(SubscriptionRef.update(forwarded, (count) => count + 1))),
            ),
            Effect.andThen(
              exitAnnotations(context.transport).pipe(
                Effect.flatMap((exited) =>
                  Effect.logWarning('Antigravity worker process ended').pipe(
                    Effect.annotateLogs({ sessionId: rootSessionId, ...exited }),
                  ),
                ),
              ),
            ),
            Effect.andThen(
              offer({ _tag: 'Ended', fault: new ToolFault({ reason: 'AntigravityExited' }) }),
            ),
            Effect.forkScoped,
          );

          yield* watchAntigravityBrain(rootSessionId, {
            ...brain,
            pollIntervalMs: options.brainPollMs,
            resumeAfter: context.resumeAfter,
          }).pipe(
            Stream.runForEach((event) => offer({ _tag: 'Brain', event })),
            Effect.forkScoped,
          );

          /** Waits until every update agy sent before now is in the queue. */
          const updatesQueued = Effect.gen(function* () {
            const received = yield* connection.received;
            yield* SubscriptionRef.changes(forwarded).pipe(
              Stream.filter((count) => count >= received),
              Stream.runHead,
            );
          });

          /**
           * Sends one message: recorded as sent before it is written (so its turn's updates follow it), written in
           * order, then answered on its own fiber, since a later message may steer the turn before it ends. A refused
           * prompt is a fault: the session would otherwise wait for its turn forever. A closed connection stops sending;
           * the updates' end reports it.
           */
          const send = (message: InternalMessage) =>
            Effect.gen(function* () {
              const parentStep = yield* currentParentStepIndex(rootSessionId, brain);
              yield* offer({ _tag: 'PromptSent', id: message.id, parentStep });
              const answer = yield* connection.beginPrompt({
                sessionId: rootSessionId,
                text: message.text,
              });
              yield* answer.pipe(
                Effect.flatMap((result) =>
                  updatesQueued.pipe(
                    Effect.andThen(
                      offer({ _tag: 'PromptAnswered', stopReason: result.stopReason }),
                    ),
                  ),
                ),
                Effect.catch((error) =>
                  error instanceof AcpRpcFailure
                    ? Effect.logWarning('Antigravity prompt rejected').pipe(
                        Effect.annotateLogs({
                          sessionId: rootSessionId,
                          ...failureAnnotations(error),
                        }),
                        // After what agy sent before refusing, as an answer is.
                        Effect.andThen(updatesQueued),
                        Effect.andThen(
                          offer({
                            _tag: 'Ended',
                            fault: new ToolFault({ reason: 'AntigravityPromptRejected' }),
                          }),
                        ),
                      )
                    : Effect.void,
                ),
                Effect.forkScoped,
              );
            });
          yield* context.input.pipe(
            Stream.runForEach(send),
            Effect.catch(() => Effect.never),
            Effect.forkScoped,
          );

          let state = initialTurnState({
            rootSessionId,
            timing: options.timing,
            dormantSubagents: context.baseline.dormantSubagents,
            staleWake: context.baseline.staleWake,
          });
          while (true) {
            const next = yield* Queue.take(inputs);
            if (next._tag === 'Ended') return yield* Queue.fail(events, next.fault);
            const [after, outputs] = step(state, next);
            state = after;
            for (const output of outputs) {
              switch (output._tag) {
                case 'CheckUpstream':
                  yield* Effect.sleep(output.delayMs).pipe(
                    Effect.andThen(
                      readParentErrorAfterStep(rootSessionId, output.afterStep, brain),
                    ),
                    Effect.flatMap((error) =>
                      offer({
                        _tag: 'UpstreamChecked',
                        check: output.check,
                        attempt: output.attempt,
                        error,
                      }),
                    ),
                    Effect.forkScoped,
                  );
                  break;
                case 'StartGrace':
                  yield* FiberHandle.run(
                    grace,
                    Effect.sleep(output.delayMs).pipe(
                      Effect.andThen(
                        Effect.all([
                          hasPendingHighPriorityWake(rootSessionId, brain),
                          readAntigravitySubagentStates(rootSessionId, brain),
                        ]),
                      ),
                      Effect.flatMap(([wakePending, subagents]) =>
                        offer({
                          _tag: 'GraceElapsed',
                          grace: output.grace,
                          wakePending,
                          unfinishedSubagents: subagents.flatMap((subagent) =>
                            subagent.finished ? [] : [subagent.conversationId],
                          ),
                        }),
                      ),
                    ),
                  );
                  break;
                case 'CancelGrace':
                  yield* FiberHandle.clear(grace);
                  break;
                case 'StartSilence':
                  yield* FiberHandle.run(
                    silence,
                    Effect.sleep(output.delayMs).pipe(
                      Effect.andThen(offer({ _tag: 'SilenceElapsed', silence: output.silence })),
                    ),
                  );
                  break;
                case 'CancelSilence':
                  yield* FiberHandle.clear(silence);
                  break;
                default:
                  yield* Queue.offer(events, output);
              }
            }
          }
        }),
      );

    const connect = (
      input: Stream.Stream<InternalMessage>,
    ): Stream.Stream<WorkerEvent, ToolFault> =>
      Stream.unwrap(
        Effect.gen(function* () {
          let transport: AcpTransport | undefined;
          const fail = (reason: string, stage: string) => (error: unknown) =>
            Effect.gen(function* () {
              // A closed connection means the process ended: its exit says why.
              const exited =
                error instanceof AcpRpcClosed && transport !== undefined
                  ? yield* exitAnnotations(transport)
                  : {};
              yield* Effect.logWarning('Antigravity worker could not start').pipe(
                Effect.annotateLogs({ stage, ...failureAnnotations(error), ...exited }),
              );
              return yield* Effect.fail(new ToolFault({ reason }));
            });
          const startup = (stage: string) => fail('AntigravityStartup', stage);
          transport = yield* open(attached.cwd).pipe(Effect.catch(startup('spawn')));
          const connection = yield* makeAcpConnection(transport, {
            onServerRequest: declineServerRequest,
          });
          yield* connection.initialize().pipe(Effect.catch(startup('initialize')));
          const resume = options.sessionId;
          const session = yield* (
            resume === undefined
              ? connection.newSession({ cwd: attached.cwd })
              : connection.resumeSession({ sessionId: resume, cwd: attached.cwd })
          ).pipe(Effect.catch(startup(resume === undefined ? 'session/new' : 'session/resume')));
          yield* connection
            .setMode(session, voiceMode)
            .pipe(
              Effect.catch((error) =>
                error instanceof AcpModeUnavailable || error instanceof AcpRpcFailure
                  ? fail('AntigravityAutoModeUnavailable', 'set_mode')(error)
                  : startup('set_mode')(error),
              ),
            );
          const rootSessionId = session.sessionId;
          const baseline =
            resume === undefined ? freshBaseline : yield* connectBaseline(rootSessionId);
          const resumeAfter = attached.attachedCursor;
          const started: Stream.Stream<WorkerEvent> =
            resume === undefined
              ? Stream.make({ _tag: 'SessionStarted', sessionId: rootSessionId })
              : Stream.empty;
          return Stream.concat(
            started,
            track({ connection, transport, rootSessionId, input, resumeAfter, baseline }),
          );
        }),
      );

    return {
      sessionId: options.sessionId ?? null,
      history: attached.history,
      composeMessage,
      connect,
      skills,
    };
  });
