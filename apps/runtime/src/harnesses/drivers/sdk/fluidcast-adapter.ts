/**
 * Strict two-level narrowing projection from host-owned `LiveSdkSession` to Fluidcast 0.3.0 `Worker`.
 *
 * Enforces all four invariants verified against `@yourtechbudstudio/fluidcast-tool-agent@0.3.0`:
 * 1. `session.js:applyEvent` has no default branch -> only the 5 `WorkerEvent` tags pass through.
 * 2. `fluidcast/api.ts` encodes `TranscriptMessage` via `Effect.orDie` -> only the 7 `WorkerEntry`
 *    tags and their exact schema fields pass through, with `capped(4000)` on tool strings.
 * 3. `worker.js:turnTexts` slices after the last top-level non-meta `prompt` -> preserve `prompt`
 *    verbatim (with `isMeta` and `id`).
 * 4. `session.js` calls `worker.send` while busy -> delegate to `session.sendAutoDelivery`.
 */
import type {
  Worker,
  WorkerEntry,
  WorkerEvent,
  WorkerObservation,
  WorkerSnapshot,
} from '@yourtechbudstudio/fluidcast-tool-agent';
import { Effect, Stream } from 'effect';

import type { LiveSdkEntry, LiveSdkObservation, LiveSdkSession } from './contract.js';
import { capped } from './shared.js';

export function projectEntryForFluidcast(entry: LiveSdkEntry): WorkerEntry {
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

export function projectObservationForFluidcast(
  observation: LiveSdkObservation,
): WorkerObservation | null {
  switch (observation._tag) {
    case 'Snapshot': {
      const snapshot: WorkerSnapshot = {
        _tag: 'Snapshot',
        sessionId: observation.sessionId,
        busy: observation.busy,
        backgroundTasks: observation.backgroundTasks,
        history: observation.history.map(projectEntryForFluidcast),
      };
      return snapshot;
    }
    case 'Entry': {
      const event: WorkerEvent = {
        _tag: 'Entry',
        entry: projectEntryForFluidcast(observation.entry),
      };
      return event;
    }
    case 'Consumed':
      return { _tag: 'Consumed', ids: observation.ids };
    case 'Settled':
      return { _tag: 'Settled' };
    case 'BackgroundTasks':
      return { _tag: 'BackgroundTasks', count: observation.count };
    case 'SessionStarted':
      return { _tag: 'SessionStarted', sessionId: observation.sessionId };
    default:
      return null;
  }
}

export function asFluidcastWorker(session: LiveSdkSession): Worker {
  return {
    observe: session.observe.pipe(
      Stream.map(projectObservationForFluidcast),
      Stream.filter((obs): obs is WorkerObservation => obs !== null),
    ),
    send: (message) =>
      session
        .sendAutoDelivery({
          id: message.id,
          prompt: message.prompt,
          modifiers: message.modifiers,
        })
        .pipe(Effect.asVoid),
    skills: session.skills,
  };
}
