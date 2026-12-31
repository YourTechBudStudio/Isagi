/**
 * Strict two-level narrowing projection from host-owned `LiveSdkSession` to Fluidcast 0.3.2 `Worker`.
 *
 * Enforces all four invariants verified against `@yourtechbudstudio/fluidcast-tool-agent@0.3.2`:
 * 1. `session.js:applyEvent` has no default branch -> only the 8 `WorkerEvent` tags pass through
 *    (dropping Chat UI-only events and `'plan'` interactions).
 * 2. `fluidcast/api.ts` encodes `TranscriptMessage` via `Effect.orDie` -> only the 7 `WorkerEntry`
 *    tags and their exact schema fields pass through, with `capped(4000)` on tool strings.
 * 3. `worker.js:turnTexts` slices after the last top-level non-meta `prompt` -> preserve `prompt`
 *    verbatim (with `isMeta` and `id`).
 * 4. `session.js` calls `worker.send` while busy -> delegate to `session.sendAutoDelivery`.
 */
import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type {
  Worker,
  WorkerEntry,
  WorkerEvent,
  WorkerObservation,
  WorkerSnapshot,
} from '@yourtechbudstudio/fluidcast-tool-agent';
import {
  InteractionError,
  type WorkerInteraction,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Effect, Stream } from 'effect';

import type { LiveSdkEntryWire } from '@isagi/shared/contracts';

import type { LiveSdkObservation, LiveSdkSession, PendingInteraction } from './contract.js';
import { capped, classifyPromptFault } from './shared.js';

export function projectInteractionForFluidcast(
  interaction: PendingInteraction | null,
): WorkerInteraction | null {
  if (interaction === null || interaction.kind === 'plan') return null;
  return interaction;
}

export function projectEntryForFluidcast(entry: LiveSdkEntryWire): WorkerEntry {
  switch (entry._tag) {
    case 'prompt':
      return {
        _tag: 'prompt',
        parentToolUseId: entry.parentToolUseId,
        text: entry.text,
        isMeta: entry.isMeta,
        ...(entry.id !== undefined ? { id: entry.id } : {}),
      };
    case 'text':
      return {
        _tag: 'text',
        parentToolUseId: entry.parentToolUseId,
        text: entry.text,
      };
    case 'toolCall': {
      const c = capped(entry.input);
      return {
        _tag: 'toolCall',
        parentToolUseId: entry.parentToolUseId,
        toolUseId: entry.toolUseId,
        name: entry.name,
        input: c.text,
        truncated: entry.truncated || c.truncated,
      };
    }
    case 'toolResult': {
      const c = capped(entry.content);
      return {
        _tag: 'toolResult',
        parentToolUseId: entry.parentToolUseId,
        toolUseId: entry.toolUseId,
        content: c.text,
        truncated: entry.truncated || c.truncated,
        isError: entry.isError,
      };
    }
    case 'thinking':
      return {
        _tag: 'thinking',
        parentToolUseId: entry.parentToolUseId,
        summary: entry.summary,
      };
    case 'status':
      return {
        _tag: 'status',
        parentToolUseId: entry.parentToolUseId,
        text: entry.text,
      };
    case 'checklist':
      return {
        _tag: 'status',
        parentToolUseId: entry.parentToolUseId,
        text: [
          ...(entry.explanation ? [entry.explanation] : []),
          ...entry.steps.map((step) => `[${step.state}] ${step.title}`),
        ].join('\n'),
      };
    case 'turnEnd':
      return {
        _tag: 'turnEnd',
        parentToolUseId: entry.parentToolUseId,
        outcome: entry.outcome,
        ...(typeof entry.resetsAt === 'number' ? { resetsAt: entry.resetsAt } : {}),
      };
    case 'compaction':
      return {
        _tag: 'status',
        parentToolUseId: entry.parentToolUseId,
        text: 'Conversation compacted.',
      };
  }
}

/**
 * Stateful per-observer projection of `LiveSdkObservation` into Fluidcast `WorkerObservation`s.
 *
 * Plan prompts are invisible in Fluidcast, so while a plan is active we mask `waitingInteractions`
 * to `0` (in both `Snapshot` and `InteractionQueueChanged`) so the player never sees
 * `activeInteraction: null` with `waitingInteractions > 0`, which would silence voice speech with
 * nothing shown to answer. The real waiting count is restored once a non-plan prompt becomes active.
 */
function createObservationProjector(): (
  observation: LiveSdkObservation,
) => readonly WorkerObservation[] {
  let planActive = false;
  let actualWaiting = 0;
  let reportedWaiting = 0;

  return (observation) => {
    switch (observation._tag) {
      case 'Snapshot': {
        planActive = observation.activeInteraction?.kind === 'plan';
        actualWaiting = observation.waitingInteractions ?? 0;
        reportedWaiting = planActive ? 0 : actualWaiting;
        const snapshot: WorkerSnapshot = {
          _tag: 'Snapshot',
          sessionId: observation.sessionId,
          busy: observation.busy,
          backgroundTasks: observation.backgroundTasks,
          history: observation.history.map(projectEntryForFluidcast),
          activeInteraction: projectInteractionForFluidcast(observation.activeInteraction),
          waitingInteractions: reportedWaiting,
        };
        return [snapshot];
      }
      case 'Entry': {
        const event: WorkerEvent = {
          _tag: 'Entry',
          entry: projectEntryForFluidcast(observation.entry),
        };
        return [event];
      }
      case 'Consumed':
        return [{ _tag: 'Consumed', ids: observation.ids }];
      case 'Settled':
        return [{ _tag: 'Settled' }];
      case 'BackgroundTasks':
        return [{ _tag: 'BackgroundTasks', count: observation.count }];
      case 'SessionStarted':
        return [{ _tag: 'SessionStarted', sessionId: observation.sessionId }];
      case 'InteractionRequested': {
        if (observation.interaction.kind === 'plan') {
          planActive = true;
          if (reportedWaiting !== 0) {
            reportedWaiting = 0;
            return [{ _tag: 'InteractionQueueChanged', waiting: 0 }];
          }
          return [];
        }
        planActive = false;
        const out: WorkerObservation[] = [
          { _tag: 'InteractionRequested', interaction: observation.interaction },
        ];
        if (reportedWaiting !== actualWaiting) {
          reportedWaiting = actualWaiting;
          out.push({ _tag: 'InteractionQueueChanged', waiting: reportedWaiting });
        }
        return out;
      }
      case 'InteractionResolved': {
        if (observation.kind === 'plan') {
          planActive = false;
          return [];
        }
        return [{ _tag: 'InteractionResolved', requestId: observation.requestId }];
      }
      case 'InteractionQueueChanged': {
        actualWaiting = observation.waiting;
        if (planActive) return [];
        if (reportedWaiting !== actualWaiting) {
          reportedWaiting = actualWaiting;
          return [{ _tag: 'InteractionQueueChanged', waiting: reportedWaiting }];
        }
        return [];
      }
      default:
        return [];
    }
  };
}

export function asFluidcastWorker(session: LiveSdkSession): Worker {
  return {
    observe: Stream.suspend(() => {
      const project = createObservationProjector();
      return session.observe.pipe(Stream.flatMap((obs) => Stream.fromIterable(project(obs))));
    }),
    send: (message) =>
      session
        .sendAutoDelivery({
          id: message.id,
          prompt: message.prompt,
          modifiers: message.modifiers,
        })
        .pipe(Effect.asVoid),
    skills: session.skills,
    respondToPrompt: (requestId, response) =>
      Effect.gen(function* () {
        const snapshot = yield* session.snapshot;
        if (snapshot.activeInteraction?.requestId !== requestId) {
          return yield* Effect.fail(new InteractionError({ reason: 'StaleRequest' }));
        }
        if (snapshot.activeInteraction.kind !== response.kind) {
          return yield* Effect.fail(new InteractionError({ reason: 'InvalidResponse' }));
        }
        yield* session.respondToPrompt(requestId, response).pipe(
          Effect.catch((fault: ToolFault) => {
            const classified = classifyPromptFault(fault);
            if (classified.kind === 'stale') {
              return Effect.fail(new InteractionError({ reason: 'StaleRequest' }));
            }
            if (classified.kind === 'invalid') {
              return Effect.fail(new InteractionError({ reason: 'InvalidResponse' }));
            }
            // Only propagate `ToolFault` when the hosted session itself has faulted; a transient
            // driver reply error must not permanently end a healthy voice worker, and raw driver
            // text stays in runtime logs rather than reaching the player's user-facing copy.
            return session.snapshot.pipe(
              Effect.flatMap(() =>
                Effect.logWarning('fluidcast prompt response failed').pipe(
                  Effect.annotateLogs({
                    requestId,
                    harness: session.harness,
                    reason: fault.reason,
                  }),
                  Effect.andThen(Effect.fail(new InteractionError({ reason: 'InvalidResponse' }))),
                ),
              ),
            );
          }),
        );
      }),
  };
}
