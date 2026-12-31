import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { LiveSdkEntryWire } from '@isagi/shared/contracts';

import { foldObservation, initialChatState } from '../../lib/chat/reducer.js';
import { prompt, snapshot, toolCall, toolResult } from '../../lib/chat/test-support.js';
import { transcriptItems, type ToolRunGroupItem } from '../../lib/chat/transcript.js';
import { ToolRunBlock } from './ToolRunBlock.js';

/** The header's right-hand note and each row's time, as read on screen, for one tool group. */
function times(
  history: readonly LiveSdkEntryWire[],
  options: { readonly busy?: boolean; readonly streamingSince?: number } = {},
) {
  let state = foldObservation(
    initialChatState,
    snapshot({ busy: options.busy ?? true, history: [prompt('go', 'p1'), ...history] }),
  );
  if (options.streamingSince !== undefined) {
    state = foldObservation(state, {
      _tag: 'ToolCallDelta',
      parentToolUseId: null,
      toolUseId: 'streaming',
      name: 'Bash',
      input: '{"command":',
      category: 'cmd',
      summary: 'typing',
      startedAt: options.streamingSince,
    });
  }
  const group = transcriptItems(state).find(
    (item): item is ToolRunGroupItem => item.kind === 'tools',
  );
  assert.ok(group);
  const html = renderToStaticMarkup(<ToolRunBlock group={group} />);
  const medium = html.slice(0, html.indexOf('</button>'));
  const visible = (markup: string) =>
    markup.replace(/<span class="sr-only">[^<]*<\/span>/g, '').replace(/<[^>]*>/g, '');
  return {
    header: visible(/margin-left:auto[^>]*>(.*)$/s.exec(medium)?.[1] ?? ''),
    rows: [...html.matchAll(/<button[^>]*class="t-row.*?<\/button>/gs)]
      .slice(0, group.rows.length)
      .map((row) => visible(/class="t-dur">(.*)$/s.exec(row[0])?.[1] ?? '')),
    html,
  };
}

const ago = (ms: number) => Date.now() - ms;
const untimed = (entry: LiveSdkEntryWire): LiveSdkEntryWire => {
  const copy: Record<string, unknown> = { ...entry };
  delete copy['startedAt'];
  delete copy['finishedAt'];
  return copy as unknown as LiveSdkEntryWire;
};

describe('tool run times', () => {
  test('a running row and its group count from the start, in whole seconds', () => {
    const seen = times([toolCall('a', 'cmd', ago(20_400))]);
    assert.deepEqual([seen.header, seen.rows], ['20s', ['20s']]);
  });

  test('a group with a finished and a running row keeps counting past the finished one', () => {
    const start = ago(30_400);
    const seen = times([
      toolCall('a', 'cmd', start),
      toolResult('a', false, start + 4_200),
      toolCall('b', 'cmd', start + 10_000),
    ]);
    assert.deepEqual([seen.header, seen.rows], ['30s', ['4.2s', '20s']]);
  });

  test('"live" stands in until there is a second to count, or when the start is unknown', () => {
    assert.deepEqual(times([toolCall('a', 'cmd', ago(0))]).header, 'live');
    const unknown = times([untimed(toolCall('a', 'cmd'))]);
    assert.deepEqual([unknown.header, unknown.rows], ['live', ['']]);
  });

  test('a call still streaming its arguments has no time and does not move the group start', () => {
    const only = times([], { streamingSince: ago(40_000) });
    assert.deepEqual([only.header, only.rows], ['live', ['']]);
    const beside = times([toolCall('a', 'cmd', ago(20_400))], { streamingSince: ago(40_000) });
    assert.equal(beside.header, '20s');
  });

  test("the harness's own measurement wins, and stands alone without timestamps", () => {
    const measured = (entry: LiveSdkEntryWire) => ({ ...entry, durationMs: 3_000 });
    const timed = times([toolCall('a'), measured(toolResult('a'))], { busy: false });
    assert.deepEqual(timed.rows, ['3.0s']);
    const alone = times([untimed(toolCall('a')), measured(untimed(toolResult('a')))], {
      busy: false,
    });
    assert.deepEqual([alone.header, alone.rows], ['', ['3.0s']]);
  });

  test('a call cut off without a result shows no time, because none was recorded', () => {
    assert.deepEqual(times([toolCall('a', 'cmd', ago(20_400))], { busy: false }).rows, ['']);
  });

  test('the ticking time stays out of the accessible name', () => {
    assert.match(
      times([toolCall('a', 'cmd', ago(20_400))]).html,
      /<span class="sr-only">live<\/span><span aria-hidden="true">20s<\/span>/,
    );
  });
});
