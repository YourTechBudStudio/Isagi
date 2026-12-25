/**
 * When the main agent's stored tool calls ran. `session/load` replays the calls without times; agy keeps them only
 * in the root transcript, which in turn names no call IDs. Pure.
 */
import { toolCompletedAt, type AgyTranscriptStep } from '../transcript.js';
import { isUiOnlyStep } from './swarm.js';

export interface AgyCallTimes {
  readonly startedAt: number | null;
  readonly endedAt: number | null;
}

/** The transcript's calls in order. Each `GENERIC` step answers the oldest waiting call of the planner step before it. */
function transcriptCallTimes(
  steps: readonly AgyTranscriptStep[],
): readonly (AgyCallTimes & { readonly name: string })[] {
  const calls: { name: string; startedAt: number | null; endedAt: number | null }[] = [];
  let waiting: (typeof calls)[number][] = [];
  for (const step of steps) {
    if (isUiOnlyStep(step)) continue;
    if (step.type === 'GENERIC') {
      const call = waiting.shift();
      if (call === undefined) continue;
      call.startedAt = step.createdAt ?? call.startedAt;
      call.endedAt = toolCompletedAt(step);
      continue;
    }
    waiting =
      step.type === 'PLANNER_RESPONSE'
        ? step.toolCalls.map(({ name }) => ({ name, startedAt: step.createdAt, endedAt: null }))
        : [];
    calls.push(...waiting);
  }
  return calls;
}

/**
 * Times by ACP call ID. The nth replayed call of a tool is the nth one in the transcript, but only when both hold the
 * same number of them; otherwise nothing says which is which and those calls are left out.
 */
export function replayCallTimes(
  calls: readonly { readonly id: string; readonly name: string }[],
  rootSteps: readonly AgyTranscriptStep[],
): ReadonlyMap<string, AgyCallTimes> {
  const recorded = Map.groupBy(transcriptCallTimes(rootSteps), (call) => call.name);
  const times = new Map<string, AgyCallTimes>();
  for (const [name, replayed] of Map.groupBy(calls, (call) => call.name)) {
    const known = recorded.get(name);
    if (known?.length !== replayed.length) continue;
    replayed.forEach(({ id }, index) => {
      const { startedAt, endedAt } = known[index]!;
      times.set(id, { startedAt, endedAt });
    });
  }
  return times;
}
