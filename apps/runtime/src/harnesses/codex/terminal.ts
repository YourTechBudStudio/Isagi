import { watch, type FSWatcher } from 'node:fs';

import { Effect, Queue, Stream } from 'effect';

import type {
  IncarnationSources,
  ObservationResult,
  ProgramStatusCaptureView,
  Readiness,
  RecordedReport,
  TerminalDriver,
} from '../contract.js';
import { hookLedger } from '../hook-ledger.js';
import { ledgerIncarnation } from '../incarnation.js';
import { shellQuote } from '../ledger.common.js';
import { nativeValue } from '../native-ref.js';
import { parseProgramStatusReport, reportObservations } from '../observation/program-status.js';
import { codexPreReadyInterrupt } from './interrupts.js';
import { codexHookPath } from './paths.js';
import { codexRollouts, codexThreadsOf } from './rollouts.js';

/**
 * Quiet idle (A §5.4, §13.3): Codex 0.172.0 showed a startup `idle → working → idle` blip 100–131 ms after its first
 * `idle` in all 12 captured launches, so a terminal report needs a full second of silence to count as ready.
 */
export const codexQuietIdleMs = 1000;

/**
 * Codex readiness (program design §9.3). A candidate is an `idle`, `done` or `error` report at `i`; any later line at
 * or before `i + W` breaks it; a later line after `i + W`, or a live capture read at or after `i + W` with no pending
 * loss, settles it. `readyAt` is `i + W` of the first settled candidate, so it is latched; while the latest candidate
 * is undecided, `recheckAt` is `i + W`.
 */
export function codexReadiness(
  lines: readonly RecordedReport[],
  capture: ProgramStatusCaptureView,
): Readiness {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line.line._tag !== 'Report') continue;
    const state = parseProgramStatusReport(line.line.payload)?.state;
    if (state !== 'idle' && state !== 'done' && state !== 'error') continue;
    const deadline = Date.parse(line.receivedAt) + codexQuietIdleMs;
    const deadlineAt = new Date(deadline).toISOString();
    const next = lines[index + 1];
    if (next !== undefined) {
      if (Date.parse(next.receivedAt) > deadline) return { readyAt: deadlineAt };
      continue;
    }
    if (
      capture.capturedAt !== null &&
      capture.pendingLoss === 0 &&
      Date.parse(capture.capturedAt) >= deadline
    ) {
      return { readyAt: deadlineAt };
    }
    return { readyAt: null, recheckAt: deadlineAt };
  }
  return { readyAt: null };
}

export const codexTerminalDriver: TerminalDriver = {
  launch: (session, context) =>
    Effect.gen(function* () {
      const hookPath = codexHookPath(context.dataRoot);
      yield* Effect.logInfo('Codex harness launch envelope prepared').pipe(
        Effect.annotateLogs({
          agentSessionId: session.id,
          cwd: session.cwd,
          resume: context.resume._tag,
          model: context.model,
          effort: context.effort,
          hookPath,
        }),
      );
      return {
        command: 'codex',
        args: [
          '--enable',
          'hooks',
          codexHookTrustFlag,
          '-c',
          codexSessionStartOverride(hookPath),
          ...(context.model ? ['--model', context.model] : []),
          ...(context.effort
            ? ['-c', `model_reasoning_effort=${JSON.stringify(context.effort)}`]
            : []),
          ...(context.resume._tag === 'Resume'
            ? ['resume', nativeValue(context.resume.native)]
            : []),
        ],
        cwd: session.cwd,
        launchMode: 'user_shell' as const,
        envForProcess: context.envForProcess,
        programStatus: { recordPath: context.folder.programStatusPath },
      };
    }),
  observe: (session, incarnation, folder) => {
    const ledger = hookLedger(folder);
    const rollouts = codexRollouts({ agentSessionId: session.id });
    const ownThreads = () =>
      codexThreadsOf(ledger.records(), (record) => ledgerIncarnation(record) === incarnation);
    const watchers = new Map<string, FSWatcher>();
    let notify: (() => void) | null = null;
    let fail: (() => void) | null = null;
    const watchNewPaths = () => {
      if (notify === null) return;
      let started = false;
      for (const path of rollouts.paths()) {
        if (watchers.has(path)) continue;
        try {
          const watcher = watch(path, () => notify?.());
          watcher.on('error', () => fail?.());
          watchers.set(path, watcher);
          started = true;
        } catch {
          fail?.();
          return;
        }
      }
      // A write between the last read and the watch starting raised no event: wake once to read it now, rather
      // than at the next periodic poll.
      if (started) notify();
    };

    const poll = Effect.gen(function* () {
      const hooks = yield* ledger.poll;
      const threads = ownThreads();
      const native = yield* rollouts.poll(threads);
      yield* Effect.sync(watchNewPaths);
      return {
        changed: hooks.changed || native.changed,
        unreadable: [...hooks.unreadable, ...native.unreadable],
        observe: (sources: IncarnationSources): ObservationResult => {
          const readiness = codexReadiness(sources.programStatus, sources.capture);
          const readyAt = readiness.readyAt === null ? null : Date.parse(readiness.readyAt);
          const result = reportObservations(sources.programStatus, {
            readiness,
            // No turn before `Ready`: manual pre-readiness turns are outside workflow recovery.
            classifyWorking: (_report, line) =>
              readyAt !== null && Date.parse(line.receivedAt) > readyAt ? 'eligible' : 'ineligible',
          });
          const trackedTurn = result.observations.some(
            (observation) =>
              observation._tag === 'Activity' &&
              observation.state === 'working' &&
              observation.turnStart === 'eligible',
          );
          const interrupts = codexPreReadyInterrupt({
            rollout: threads.flatMap(({ thread }) => rollouts.records(thread)),
            sessionStarts: ledger
              .records()
              .filter(
                (record) => record.harness === 'codex' && record.nativeEvent === 'SessionStart',
              )
              .map((record) => ({
                incarnation: ledgerIncarnation(record),
                recordedAt: record.recordedAt,
              })),
            incarnation,
            lines: sources.programStatus,
            trackedTurn,
          });
          return {
            observations: [...result.observations, ...interrupts],
            degraded: result.degraded,
            ...(readiness.recheckAt === undefined ? {} : { recheckAt: readiness.recheckAt }),
          };
        },
      };
    });

    // One `void` per rollout change; a watch error ends the stream and the periodic poll remains the fallback.
    const wake = Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          notify = () => Queue.offerUnsafe(queue, undefined);
          fail = () => Queue.endUnsafe(queue);
          watchNewPaths();
        }),
        () =>
          Effect.sync(() => {
            notify = null;
            fail = null;
            for (const watcher of watchers.values()) watcher.close();
            watchers.clear();
          }),
      ),
    );

    return { poll, wake };
  },
  readiness: codexReadiness,
};

/**
 * Isagi generates this command hook at runtime startup and injects only a process-scoped event token, so no persisted
 * Codex hook trust is mutated.
 */
export const codexHookTrustFlag = '--dangerously-bypass-hook-trust';

/** The `-c` value that registers Isagi's `SessionStart` hook for one invocation. */
export function codexSessionStartOverride(hookPath: string) {
  const command = `node ${shellQuote(hookPath)}`;
  const hook = `{ type = "command", command = ${JSON.stringify(command)}, timeout = 5, statusMessage = "Recording Codex session" }`;
  const sessionStartHook = `{ matcher = "startup|resume|clear", hooks = [${hook}] }`;
  return `hooks.SessionStart=[${sessionStartHook}]`;
}
