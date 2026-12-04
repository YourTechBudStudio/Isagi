/** The shared transcript step parser and its hydration from `transcript_full.jsonl`. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import { agyTranscriptPaths } from './paths.js';
import {
  hydrateAgySteps,
  parseAgyTranscript,
  parseAgyTranscriptLine,
  readAgyTranscript,
} from './transcript.js';

const conversation = '0c5587cf-81fd-42ee-8037-779266a9db13';

const line = (record: Record<string, unknown>) => JSON.stringify(record);

test('a step keeps status, source, thinking, tool calls, error and truncated fields', () => {
  assert.deepEqual(
    parseAgyTranscriptLine(
      line({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-04T05:36:46Z',
        content: 'reply',
        thinking: 'plan',
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'r' } }, { args: {} }, 'bad'],
        truncated_fields: ['thinking', 7],
        model: 'ignored',
      }),
    ),
    {
      stepIndex: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      source: 'MODEL',
      createdAt: Date.parse('2026-12-04T05:36:46Z'),
      content: 'reply',
      thinking: 'plan',
      toolCalls: [{ name: 'invoke_subagent', args: { Role: 'r' } }],
      error: null,
      truncatedFields: ['thinking'],
    },
  );
  assert.equal(
    parseAgyTranscriptLine(line({ type: 'ERROR_MESSAGE', error: 'API error (attempt 1)' }))?.error,
    'API error (attempt 1)',
  );
  for (const bad of ['', 'nope', '[]', '{"type":7}', 'null']) {
    assert.equal(parseAgyTranscriptLine(bad), null);
  }
});

test('hydration restores trimmed content, thinking and tool calls by step index, keeping what full lacks', () => {
  const trimmed = parseAgyTranscript(
    [
      line({ step_index: 0, type: 'USER_INPUT', content: 'short' }),
      line({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        content: 'cut…',
        thinking: 'cut…',
        tool_calls: [],
        truncated_fields: ['content', 'thinking', 'tool_calls'],
      }),
      line({ step_index: 2, type: 'GENERIC', content: 'cut…', truncated_fields: ['content'] }),
    ].join('\n'),
  );
  const full = parseAgyTranscript(
    [
      line({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        content: 'whole content',
        thinking: 'whole thinking',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
      }),
    ].join('\n'),
  );
  const [first, second, third] = hydrateAgySteps(trimmed, full);
  assert.equal(first, trimmed[0], 'an untrimmed step is returned as is');
  assert.equal(second?.content, 'whole content');
  assert.equal(second?.thinking, 'whole thinking');
  assert.deepEqual(second?.toolCalls, [{ name: 'run_command', args: { CommandLine: 'ls' } }]);
  assert.deepEqual(second?.truncatedFields, []);
  assert.equal(third?.content, 'cut…');
  assert.deepEqual(third?.truncatedFields, ['content'], 'full has no step 2');
});

test('readAgyTranscript reads in place, hydrates, and returns nothing for a missing file or a non-ID', async () => {
  const home = mkdtempSync(join(tmpdir(), 'isagi-agy-transcript-'));
  try {
    const paths = agyTranscriptPaths(conversation, home);
    assert.deepEqual(await Effect.runPromise(readAgyTranscript({ conversation, home })), []);
    mkdirSync(dirname(paths.transcript), { recursive: true });
    writeFileSync(
      paths.transcript,
      `${line({ step_index: 0, type: 'GENERIC', content: 'cut', truncated_fields: ['content'] })}\n`,
    );
    writeFileSync(paths.full, `${line({ step_index: 0, type: 'GENERIC', content: 'whole' })}\n`);
    const steps = await Effect.runPromise(readAgyTranscript({ conversation, home }));
    assert.equal(steps[0]?.content, 'whole');
    assert.deepEqual(
      await Effect.runPromise(readAgyTranscript({ conversation: '../escape', home })),
      [],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
