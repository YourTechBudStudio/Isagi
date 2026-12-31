import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { LiveSdkEntry } from '../../drivers/sdk/index.js';
import { parseAgyTranscript, type AgyTranscriptStep } from '../transcript.js';
import { resolveAgyRewindCut, type AgyRewindTurn } from './rewind-cut.js';

const main = { parentToolUseId: null } as const;
const end: LiveSdkEntry = { _tag: 'turnEnd', ...main, outcome: 'success' };
const reply: LiveSdkEntry = { _tag: 'text', ...main, text: 'Reply' };
const prompt = (text: string, steer = false): LiveSdkEntry => ({
  _tag: 'prompt',
  ...main,
  id: text,
  text,
  isMeta: false,
  ...(steer ? { delivery: 'steer' as const } : {}),
});
const tool = (name: string): LiveSdkEntry => ({
  _tag: 'toolCall',
  ...main,
  toolUseId: `call-${name}`,
  name,
  input: '{}',
  truncated: false,
  startedAt: undefined,
  category: 'cmd',
});

/** Turns as [prompt, last message ID, entries after the prompt], cut for a rewind to the last one. */
function cutForLast(
  turns: ReadonlyArray<readonly [string, string | null, readonly LiveSdkEntry[]]>,
  steps: readonly AgyTranscriptStep[] = [],
) {
  const history: LiveSdkEntry[] = [];
  const anchors: AgyRewindTurn[] = [];
  for (const [text, lastAgentMessageId, entries] of turns) {
    anchors.push({ promptId: text, lastAgentMessageId, historyStartIndex: history.length });
    history.push(prompt(text), ...entries);
  }
  return resolveAgyRewindCut({ turns: anchors, history, targetTurn: turns.length - 1, steps });
}

const stepLog = (...records: ReadonlyArray<readonly [string, string]>) =>
  parseAgyTranscript(
    records
      .map(([kind, value], index) =>
        JSON.stringify(
          kind === 'user'
            ? {
                step_index: index,
                type: 'USER_INPUT',
                content: `<USER_REQUEST>\n${value}\n</USER_REQUEST>`,
              }
            : {
                step_index: index,
                type: 'PLANNER_RESPONSE',
                tool_calls: [{ name: value, args: {} }],
              },
        ),
      )
      .join('\n'),
  );

describe('resolveAgyRewindCut', () => {
  it('forks after the preceding answered turn', () => {
    assert.deepEqual(
      cutForLast([
        ['one', 'step-1', [reply, end]],
        ['two', 'step-3', [reply, end]],
      ]),
      { _tag: 'Fork', messageId: 'step-1', firstRemovedTurn: 1 },
    );
  });

  it('walks back over every unanswered turn, steers included', () => {
    assert.deepEqual(
      cutForLast([
        ['one', 'step-1', [reply, end]],
        ['cut', null, [end]],
        ['cut again', null, [prompt('hurry', true), end]],
        ['next', 'step-6', [reply, end]],
      ]),
      { _tag: 'Fork', messageId: 'step-1', firstRemovedTurn: 1 },
    );
  });

  it('resets when nothing before the target was answered', () => {
    assert.deepEqual(cutForLast([['one', 'step-1', [reply, end]]]), {
      _tag: 'Reset',
      firstRemovedTurn: 0,
    });
    assert.deepEqual(
      cutForLast([
        ['cut', null, [end]],
        ['next', 'step-2', [reply, end]],
      ]),
      { _tag: 'Reset', firstRemovedTurn: 0 },
    );
  });

  it('refuses rather than dropping a turn that answered without an ID', () => {
    assert.deepEqual(
      cutForLast([
        ['one', 'step-1', [reply, end]],
        ['two', null, [reply, end]],
        ['next', 'step-5', [reply, end]],
      ]),
      { _tag: 'NoForkPoint' },
    );
  });

  describe('a turn whose only output was a tool call', () => {
    const turns = [
      ['go', null, [tool('run_command'), end]],
      ['go', null, [tool('run_command'), end]],
      ['next', 'step-9', [reply, end]],
    ] as const;

    it('forks after its step, telling identical turns apart by order', () => {
      const steps = stepLog(
        ['user', 'go'],
        ['tool', 'run_command'],
        ['user', 'go'],
        ['tool', 'run_command'],
        ['user', 'next'],
      );
      assert.deepEqual(cutForLast(turns, steps), {
        _tag: 'Fork',
        messageId: 'step-3',
        firstRemovedTurn: 2,
      });
    });

    it('refuses when the step log is missing or does not hold the same turns', () => {
      assert.deepEqual(cutForLast(turns), { _tag: 'NoForkPoint' });
      assert.deepEqual(cutForLast(turns, stepLog(['user', 'go'], ['tool', 'run_command'])), {
        _tag: 'NoForkPoint',
      });
    });
  });
});
