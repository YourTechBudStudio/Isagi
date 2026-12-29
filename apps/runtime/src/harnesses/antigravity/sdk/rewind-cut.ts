/**
 * Where an Antigravity rewind can cut. Pure.
 *
 * agy forks a conversation after an answered turn, addressed by one of that turn's steps. It cannot keep a prompt that
 * was never answered (one interrupted before any output) once another prompt follows it, so rewinding to the prompt
 * after such a turn cuts further back and drops the unanswered prompt too.
 */
import type { LiveSdkEntry } from '../../drivers/sdk/index.js';
import type { AgyTranscriptStep } from '../transcript.js';
import { extractAgyUserRequest } from './compaction-align.js';
import { composeAntigravityMessage } from './interactions.js';

export interface AgyRewindTurn {
  readonly promptId: string;
  /** The last `messageId` agy reported on this turn's text or thoughts; tool calls carry none. */
  readonly lastAgentMessageId: string | null;
  /** Where the turn's opening prompt sits in the tracked history. */
  readonly historyStartIndex: number;
}

export type AgyRewindCut =
  /** Fork after the turn holding `messageId`; turns from `firstRemovedTurn` on go. */
  | { readonly _tag: 'Fork'; readonly messageId: string; readonly firstRemovedTurn: number }
  /** Nothing answered comes before the target: start over with an empty conversation. */
  | { readonly _tag: 'Reset'; readonly firstRemovedTurn: 0 }
  /** The turn to keep did work, but nothing identifies a step in it to fork after. */
  | { readonly _tag: 'NoForkPoint' };

/** Only prompts and the turn's end: agy recorded nothing that a fork would have to keep. */
function isUnanswered(entries: readonly LiveSdkEntry[]): boolean {
  return entries.every((entry) => entry._tag === 'prompt' || entry._tag === 'turnEnd');
}

export function resolveAgyRewindCut(input: {
  readonly turns: readonly AgyRewindTurn[];
  readonly history: readonly LiveSdkEntry[];
  readonly targetTurn: number;
  /** agy's step log for the conversation; only turns whose output carried no `messageId` need it. */
  readonly steps: readonly AgyTranscriptStep[];
}): AgyRewindCut {
  const { turns, history, targetTurn, steps } = input;
  for (let index = targetTurn - 1; index >= 0; index -= 1) {
    const turn = turns[index]!;
    const firstRemovedTurn = index + 1;
    if (turn.lastAgentMessageId !== null) {
      return { _tag: 'Fork', messageId: turn.lastAgentMessageId, firstRemovedTurn };
    }
    const end = turns[firstRemovedTurn]!.historyStartIndex;
    if (isUnanswered(history.slice(turn.historyStartIndex, end))) continue;
    const step = findToolStep(history, turn.historyStartIndex, end, steps);
    return step === null
      ? { _tag: 'NoForkPoint' }
      : { _tag: 'Fork', messageId: `step-${step}`, firstRemovedTurn };
  }
  return { _tag: 'Reset', firstRemovedTurn: 0 };
}

interface ToolRun {
  /** The prompt the call followed, as agy received it. */
  readonly prompt: string;
  readonly tool: string;
}

const sameRun = (a: ToolRun, b: ToolRun) => a.prompt === b.prompt && a.tool === b.tool;

/** The first main-thread tool call after each prompt, steers included. */
function toolRunsInHistory(
  history: readonly LiveSdkEntry[],
): Array<ToolRun & { readonly index: number }> {
  const runs: Array<ToolRun & { readonly index: number }> = [];
  let prompt: string | null = null;
  history.forEach((entry, index) => {
    if (entry.parentToolUseId !== null) return;
    if (entry._tag === 'prompt') {
      prompt = composeAntigravityMessage(entry.text, entry.modifiers ?? []).trim();
    } else if (entry._tag === 'toolCall' && prompt !== null) {
      runs.push({ prompt, tool: entry.name, index });
      prompt = null;
    }
  });
  return runs;
}

function toolRunsInSteps(
  steps: readonly AgyTranscriptStep[],
): Array<ToolRun & { readonly stepIndex: number }> {
  const runs: Array<ToolRun & { readonly stepIndex: number }> = [];
  let prompt: string | null = null;
  for (const step of steps) {
    if (step.type === 'USER_INPUT') {
      prompt = extractAgyUserRequest(step.content);
    } else if (step.type === 'PLANNER_RESPONSE' && prompt !== null && step.stepIndex !== null) {
      const tool = step.toolCalls[0]?.name;
      if (tool === undefined) continue;
      runs.push({ prompt, tool, stepIndex: step.stepIndex });
      prompt = null;
    }
  }
  return runs;
}

/**
 * A step inside a turn whose only output was tool calls. The step log carries no call IDs, so the call is matched by
 * its prompt and tool, and by its order among identical ones. The log can lack older turns (a forked session's starts
 * empty) or quickly cancelled prompts; unless both sides hold the same number of matches the answer is null, because
 * forking after the wrong turn would silently lose or resurrect work.
 */
function findToolStep(
  history: readonly LiveSdkEntry[],
  start: number,
  end: number,
  steps: readonly AgyTranscriptStep[],
): number | null {
  const inHistory = toolRunsInHistory(history);
  const run = inHistory.filter((r) => r.index >= start && r.index < end).at(-1);
  if (run === undefined) return null;
  const alike = inHistory.filter((r) => sameRun(r, run));
  const logged = toolRunsInSteps(steps).filter((r) => sameRun(r, run));
  if (alike.length !== logged.length) return null;
  return logged[alike.indexOf(run)]!.stepIndex;
}
