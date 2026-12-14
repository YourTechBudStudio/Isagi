import { Clock, Context, Data, Effect, Layer } from 'effect';

import type { AgentBusyReason, AgentHarness, AgentNotReadyReason } from '@isagi/shared/contracts';

import {
  HarnessLaunchers,
  harnessInput,
  ptyIncarnation,
  type AgentObservations,
  type HarnessAdapterError,
  type HarnessLaunchOptions,
  type HarnessPrompt,
  type Incarnation,
  type InputStep,
  type LaunchablePlan,
  type ObservedSession,
} from '../../harnesses/index.js';
import {
  describeOperationalCause,
  describeSafely,
  type SafeDescription,
  type SafeDiagnostic,
} from '../../platform/diagnostics/index.js';
import type { DatabaseError } from '../../platform/persistence/index.js';
import {
  PtyService,
  type PtyInputError,
  type PtyLaunchError,
} from '../../pty-processes/index.js';

/** Default wait budget for an interactive send to let a booting agent become ready. */
export const defaultSendReadyTimeoutMs = 30_000;
/** How often prompt admission re-reads observation while waiting for readiness. */
export const admissionPollMs = 100;

export type PromptAdmissionCode = 'agent_not_ready' | 'agent_busy';
export type PromptAdmissionReason = AgentNotReadyReason | AgentBusyReason;

const admissionReasonMessage: Record<PromptAdmissionReason, string> = {
  readiness_timeout: 'the agent has not become ready for input',
  program_status_unreported: 'the agent has not reported its status',
  capture_gap: "part of the agent's status was lost, so whether it is busy is unknown",
  harness_unavailable: 'its agent harness is not available in this version',
  working: 'the agent is working',
  blocked: 'the agent is waiting on a prompt',
  capture_advanced: 'the agent status changed before input was written',
};

export class PromptAdmissionError
  extends Data.TaggedError('PromptAdmissionError')<{
    readonly agentSessionId: number;
    readonly code: PromptAdmissionCode;
    readonly reason: PromptAdmissionReason;
    readonly message: string;
  }>
  implements SafeDiagnostic
{
  [describeSafely](): SafeDescription {
    return {
      label: `Agent session ${this.agentSessionId} prompt admission refused (${this.code}: ${this.reason})`,
      cause: null,
    };
  }
}

export class AgentInputWriteError extends Data.TaggedError('AgentInputWriteError')<{
  readonly agentSessionId: number;
  readonly ptyProcessId: number | null;
  /** Rendered with `describeOperationalCause`, safe to log and surface in diagnostics. */
  readonly diagnostic: string;
}> {}

export interface PromptAdmissionDeps<E = never> {
  readonly agents: {
    readonly withRunningTerminal: <A, E2, R>(
      agentSessionId: number,
      generation: number,
      use: (ptyProcessId: number) => Effect.Effect<A, E2, R>,
    ) => Effect.Effect<A, E2 | E | DatabaseError, R>;
  };
  readonly observations: Pick<AgentObservations['Service'], 'terminalAdmission'>;
  readonly pty: Pick<PtyService['Service'], 'writeInput'>;
}

export type AdmitPromptError<E = never> =
  | DatabaseError
  | E
  | PromptAdmissionError
  | PtyInputError;

function admissionError(
  agentSessionId: number,
  code: PromptAdmissionCode,
  reason: PromptAdmissionReason,
  action: 'send a prompt into' | 'interrupt' = 'send a prompt into',
): PromptAdmissionError {
  return new PromptAdmissionError({
    agentSessionId,
    code,
    reason,
    message: `Cannot ${action} agent session ${agentSessionId}: ${admissionReasonMessage[reason]} (${reason}).`,
  });
}

/** Writes a harness `InputStep[]` sequence into a running PTY. */
export function writeInputSteps(
  pty: Pick<PtyService['Service'], 'writeInput'>,
  ptyProcessId: number,
  steps: readonly InputStep[],
): Effect.Effect<void, PtyInputError> {
  return Effect.gen(function* () {
    for (const step of steps) {
      if ('pauseMs' in step) {
        yield* Effect.sleep(`${step.pauseMs} millis`);
      } else {
        yield* pty.writeInput({ ptyProcessId, data: step.write });
      }
    }
  });
}

/**
 * Shared terminal prompt admission for workflows and interactive CLI sends.
 *
 * Waits for readiness only (interruptibly, polling with the agent lock held for each short read),
 * then decides and writes in one step under the lock from the receiving PTY's own status capture.
 */
export function admitTerminalPrompt<E = never>(
  deps: PromptAdmissionDeps<E>,
  input: {
    readonly agentSessionId: number;
    readonly generation: number;
    readonly harness: AgentHarness;
    readonly cwd: string;
    readonly prompt: HarnessPrompt;
    readonly deadline: number;
  },
): Effect.Effect<{ readonly sentAt: string; readonly incarnation: Incarnation }, AdmitPromptError<E>> {
  const session = { id: input.agentSessionId, harness: input.harness, cwd: input.cwd };
  const read = (ptyProcessId: number) => deps.observations.terminalAdmission(session, ptyProcessId);

  const awaitReady = (sawReport: boolean): Effect.Effect<void, AdmitPromptError<E>> =>
    Effect.gen(function* () {
      const admission = yield* deps.agents.withRunningTerminal(
        input.agentSessionId,
        input.generation,
        read,
      );
      if (admission.live.ready) return;
      const reported = sawReport || admission.live.activity !== 'unknown';
      const now = yield* Clock.currentTimeMillis;
      if (now >= input.deadline) {
        return yield* admissionError(
          input.agentSessionId,
          'agent_not_ready',
          reported ? 'readiness_timeout' : 'program_status_unreported',
        );
      }
      yield* Effect.sleep(`${admissionPollMs} millis`);
      return yield* awaitReady(reported);
    });

  return Effect.gen(function* () {
    yield* awaitReady(false);
    return yield* deps.agents.withRunningTerminal(
      input.agentSessionId,
      input.generation,
      (ptyProcessId) =>
        Effect.gen(function* () {
          const { snapshot, live } = yield* read(ptyProcessId);
          if (snapshot === null) {
            return yield* admissionError(
              input.agentSessionId,
              'agent_not_ready',
              'program_status_unreported',
            );
          }
          if (!live.ready) {
            return yield* admissionError(
              input.agentSessionId,
              'agent_not_ready',
              'readiness_timeout',
            );
          }
          if (live.activity === 'working') {
            return yield* admissionError(input.agentSessionId, 'agent_busy', 'working');
          }
          if (live.activity === 'blocked') {
            return yield* admissionError(input.agentSessionId, 'agent_busy', 'blocked');
          }
          if (live.activity === 'unknown') {
            return yield* admissionError(input.agentSessionId, 'agent_not_ready', 'capture_gap');
          }
          const encoding = harnessInput(input.harness);
          if (encoding === null) {
            return yield* admissionError(
              input.agentSessionId,
              'agent_not_ready',
              'harness_unavailable',
            );
          }
          const [first, ...rest] = encoding.prepareInput(input.prompt);
          const sentAt = new Date(yield* Clock.currentTimeMillis).toISOString();
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              if (first !== undefined) {
                if ('write' in first) {
                  yield* deps.pty
                    .writeInput({ ptyProcessId, data: first.write, ifCaptureAt: snapshot })
                    .pipe(
                      Effect.mapError((error) =>
                        error._tag === 'PtyWriteError' && error.reason === 'capture_advanced'
                          ? admissionError(input.agentSessionId, 'agent_busy', 'capture_advanced')
                          : error,
                      ),
                    );
                } else {
                  yield* Effect.sleep(`${first.pauseMs} millis`);
                }
              }
              yield* writeInputSteps(deps.pty, ptyProcessId, rest);
            }),
          );
          return { sentAt, incarnation: ptyIncarnation(ptyProcessId) };
        }),
    );
  });
}

/**
 * Delivers the harness's clean interrupt `InputStep[]` sequence uninterruptibly under the session's
 * running terminal lock, without polling for settlement.
 */
export function interruptTerminal<E = never>(
  deps: Pick<PromptAdmissionDeps<E>, 'agents' | 'pty'>,
  input: {
    readonly agentSessionId: number;
    readonly generation: number;
    readonly harness: AgentHarness;
  },
): Effect.Effect<void, DatabaseError | E | PromptAdmissionError | PtyInputError> {
  return deps.agents.withRunningTerminal(input.agentSessionId, input.generation, (ptyProcessId) =>
    Effect.gen(function* () {
      const encoding = harnessInput(input.harness);
      if (encoding === null) {
        return yield* admissionError(
          input.agentSessionId,
          'agent_not_ready',
          'harness_unavailable',
          'interrupt',
        );
      }
      yield* Effect.uninterruptible(writeInputSteps(deps.pty, ptyProcessId, encoding.interrupt));
    }),
  );
}

/**
 * Thin terminal controller wrapping `PtyService` and `HarnessLaunchers.terminal` without weakening
 * `pty-processes/` generality.
 */
export class TerminalController extends Context.Service<
  TerminalController,
  {
    readonly launch: (input: {
      readonly session: ObservedSession;
      readonly resume: LaunchablePlan;
      readonly options?: HarnessLaunchOptions | undefined;
    }) => Effect.Effect<
      { readonly ptyProcessId: number; readonly since: string },
      HarnessAdapterError | PtyLaunchError
    >;
    readonly stopForHandoff: (
      ptyProcessId: number,
      gracefulTimeoutMs?: number,
    ) => Effect.Effect<void, Effect.Error<ReturnType<PtyService['Service']['terminate']>>>;
    readonly stopBestEffort: (
      agentSessionId: number,
      ptyProcessId: number,
      gracefulTimeoutMs?: number,
    ) => Effect.Effect<boolean>;
  }
>()('isagi/runtime/controllers/TerminalController') {
  static readonly layerNoDeps = Layer.effect(
    TerminalController,
    Effect.gen(function* () {
      const pty = yield* PtyService;
      const launchers = yield* HarnessLaunchers;
      return TerminalController.of({
        launch: Effect.fn('TerminalController.launch')(function* (input) {
          const launch = yield* launchers.terminal(input);
          const since = new Date(yield* Clock.currentTimeMillis).toISOString();
          const process = yield* pty.launch(launch);
          return { ptyProcessId: process.ptyProcessId, since };
        }),
        stopForHandoff: (ptyProcessId, gracefulTimeoutMs = 1_000) =>
          pty.terminate({ ptyProcessId, gracefulTimeoutMs }).pipe(Effect.asVoid),
        stopBestEffort: (agentSessionId, ptyProcessId, gracefulTimeoutMs = 1_000) =>
          pty.terminate({ ptyProcessId, gracefulTimeoutMs }).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning('agent session PTY not stopped').pipe(
                Effect.annotateLogs({
                  agentSessionId,
                  ptyProcessId,
                  reason: error._tag,
                  cause: describeOperationalCause(error),
                }),
                Effect.as(false),
              ),
            ),
          ),
      });
    }),
  );

  static readonly layer = TerminalController.layerNoDeps.pipe(
    Layer.provide([PtyService.layer, HarnessLaunchers.layer]),
  );
}
