import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import { makeLogCapture } from '../../../test/test-support.js';
import type { AgentSessionHarnessJsonlRecord } from '../ledger.js';
import {
  nativeClaudeTranscriptPath,
  parseClaudeTranscript,
  readClaudeLatestConversation,
  readClaudeTranscriptLeafUuid,
  readClaudeTurnReply,
} from './conversation.js';

test('Claude transcript parser skips tool-result user carriers and merges assistant text per turn', () => {
  const raw = [
    entry({
      uuid: 'user-1',
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: 'first prompt' },
    }),
    entry({
      uuid: 'assistant-1a',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'first ' }] },
    }),
    entry({
      uuid: 'tool-result-1',
      type: 'user',
      promptSource: null,
      message: { role: 'user', content: [{ type: 'tool_result', content: 'tool noise' }] },
    }),
    entry({
      uuid: 'assistant-1b',
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hidden' },
          { type: 'text', text: 'answer' },
          { type: 'tool_use', name: 'Read' },
        ],
      },
    }),
    entry({
      uuid: 'user-2',
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: 'second prompt' },
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(raw), [
    { role: 'user', parts: [{ type: 'text', text: 'first prompt' }] },
    {
      role: 'assistant',
      parts: [
        { type: 'text', text: 'first ' },
        { type: 'text', text: 'answer' },
      ],
    },
    { role: 'user', parts: [{ type: 'text', text: 'second prompt' }] },
  ]);
});

test('Claude transcript parser follows the active leaf parent chain', () => {
  const raw = [
    entry({
      uuid: 'system-1',
      type: 'system',
      parentUuid: null,
      content: 'system noise',
    }),
    entry({
      uuid: 'user-1',
      parentUuid: 'system-1',
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: 'first prompt' },
    }),
    entry({
      uuid: 'assistant-1',
      parentUuid: 'user-1',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
    }),
    entry({
      uuid: 'inactive-user',
      parentUuid: 'assistant-1',
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: 'inactive prompt' },
    }),
    entry({
      uuid: 'inactive-assistant',
      parentUuid: 'inactive-user',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'inactive answer' }] },
    }),
    entry({
      uuid: 'active-user',
      parentUuid: 'assistant-1',
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: 'active prompt' },
    }),
    entry({
      uuid: 'active-assistant',
      parentUuid: 'active-user',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'active answer' }] },
    }),
    entry({
      type: 'last-prompt',
      leafUuid: 'active-assistant',
      sessionId: 'claude-session-1',
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(raw), [
    { role: 'user', parts: [{ type: 'text', text: 'first prompt' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'first answer' }] },
    { role: 'user', parts: [{ type: 'text', text: 'active prompt' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'active answer' }] },
  ]);
});

test('Claude transcript parser includes the assistant tail appended after a last-prompt marker', () => {
  const raw = [
    entry({
      uuid: 'root',
      type: 'system',
      parentUuid: null,
    }),
    entry({
      uuid: 'user-1',
      parentUuid: 'root',
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: 'fix the bug' },
    }),
    entry({
      uuid: 'prompt-attachment',
      parentUuid: 'user-1',
      type: 'attachment',
    }),
    entry({
      type: 'last-prompt',
      leafUuid: 'prompt-attachment',
      sessionId: 'claude-session-1',
    }),
    entry({
      uuid: 'assistant-progress',
      parentUuid: 'prompt-attachment',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] },
    }),
    entry({
      uuid: 'tool-result',
      parentUuid: 'assistant-progress',
      type: 'user',
      promptSource: null,
      message: { role: 'user', content: [{ type: 'tool_result', content: 'done' }] },
    }),
    entry({
      uuid: 'assistant-final',
      parentUuid: 'tool-result',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'fixed' }] },
    }),
    entry({
      uuid: 'stop-summary',
      parentUuid: 'assistant-final',
      type: 'system',
      subtype: 'stop_hook_summary',
    }),
    entry({
      uuid: 'turn-duration',
      parentUuid: 'stop-summary',
      type: 'system',
      subtype: 'turn_duration',
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(raw), [
    { role: 'user', parts: [{ type: 'text', text: 'fix the bug' }] },
    {
      role: 'assistant',
      parts: [
        { type: 'text', text: 'working' },
        { type: 'text', text: 'fixed' },
      ],
    },
  ]);
});

test('Claude transcript parser ignores an unrelated untyped fork after a last-prompt marker', () => {
  const raw = [
    entry({
      uuid: 'root',
      type: 'system',
      parentUuid: null,
    }),
    entry({
      uuid: 'active-user',
      parentUuid: 'root',
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: 'active prompt' },
    }),
    entry({
      uuid: 'active-assistant',
      parentUuid: 'active-user',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'active answer' }] },
    }),
    entry({
      type: 'last-prompt',
      leafUuid: 'active-assistant',
      sessionId: 'claude-session-1',
    }),
    entry({
      uuid: 'local-command',
      parentUuid: 'root',
      type: 'user',
      promptSource: null,
      message: { role: 'user', content: '<command-name>/copy</command-name>' },
    }),
    entry({
      uuid: 'local-command-output',
      parentUuid: 'local-command',
      type: 'user',
      promptSource: null,
      message: { role: 'user', content: '<local-command-stdout>Copied</local-command-stdout>' },
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(raw), [
    { role: 'user', parts: [{ type: 'text', text: 'active prompt' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'active answer' }] },
  ]);
});

test('Claude transcript parser follows a typed branch appended after a stale last-prompt marker', () => {
  const raw = [
    entry({
      uuid: 'root',
      type: 'system',
      parentUuid: null,
    }),
    entry({
      uuid: 'first-user',
      parentUuid: 'root',
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: 'first prompt' },
    }),
    entry({
      uuid: 'first-assistant',
      parentUuid: 'first-user',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
    }),
    entry({
      uuid: 'old-user',
      parentUuid: 'first-assistant',
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: 'old prompt' },
    }),
    entry({
      uuid: 'old-assistant',
      parentUuid: 'old-user',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] },
    }),
    entry({
      type: 'last-prompt',
      leafUuid: 'old-assistant',
      sessionId: 'claude-session-1',
    }),
    entry({
      type: 'file-history-snapshot',
      messageId: 'new-user',
    }),
    entry({
      uuid: 'new-user',
      parentUuid: 'first-assistant',
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: 'new prompt' },
    }),
    entry({
      uuid: 'new-assistant',
      parentUuid: 'new-user',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'new answer' }] },
    }),
    entry({
      uuid: 'new-turn-duration',
      parentUuid: 'new-assistant',
      type: 'system',
      subtype: 'turn_duration',
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(raw), [
    { role: 'user', parts: [{ type: 'text', text: 'first prompt' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'first answer' }] },
    { role: 'user', parts: [{ type: 'text', text: 'new prompt' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'new answer' }] },
  ]);
});

test('Claude transcript parser falls back to linear parsing when the active leaf is unavailable', () => {
  const raw = [
    entry({
      uuid: 'user-1',
      type: 'user',
      promptSource: 'typed',
      message: { role: 'user', content: 'first prompt' },
    }),
    entry({
      uuid: 'assistant-1',
      parentUuid: 'user-1',
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
    }),
    entry({
      type: 'last-prompt',
      leafUuid: 'missing-leaf',
      sessionId: 'claude-session-1',
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(raw), [
    { role: 'user', parts: [{ type: 'text', text: 'first prompt' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'first answer' }] },
  ]);
});

test("Claude's latest conversation reads only the current conversation's hook transcript paths", async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-claude-transcript-'));
  try {
    const first = join(root, 'first.jsonl');
    const second = join(root, 'second.jsonl');
    writeFileSync(
      first,
      [
        entry({
          uuid: 'user-1',
          type: 'user',
          promptSource: 'typed',
          message: { role: 'user', content: 'first prompt' },
        }),
        entry({
          uuid: 'assistant-1',
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
        }),
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      second,
      [
        entry({
          uuid: 'user-1',
          type: 'user',
          promptSource: 'typed',
          message: { role: 'user', content: 'first prompt copy' },
        }),
        entry({
          uuid: 'user-2',
          type: 'user',
          promptSource: 'typed',
          message: { role: 'user', content: 'second prompt' },
        }),
        entry({
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'kept without uuid' }] },
        }),
      ].join('\n'),
      'utf8',
    );

    const history = await Effect.runPromise(
      readLatest({
        agentSessionId: 10,
        streams: [
          ['claude-1', [stopRecord(0, first)]],
          ['claude-2', [stopRecord(1, second)]],
        ],
      }),
    );

    // The identity tracker's latest conversation is `claude-2`; an earlier conversation's transcript is not read.
    assert.equal(
      history.some((message) => message.parts.some((part) => part.text === 'first answer')),
      false,
    );
    assert.deepEqual(history.at(-1), {
      role: 'assistant',
      parts: [{ type: 'text', text: 'kept without uuid' }],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude conversation prefers native session transcript over stale hook transcript paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-claude-native-transcript-'));
  try {
    const claudeDirectory = join(root, '.claude');
    const native = nativeClaudeTranscriptPath({
      claudeDirectory,
      cwd: '/repo/isagi',
      harnessSessionId: 'claude-session-1',
    });
    const stale = join(root, 'stale.jsonl');
    mkdirSync(dirname(native), { recursive: true });
    writeFileSync(
      native,
      [
        entry({
          uuid: 'native-user',
          type: 'user',
          promptSource: 'typed',
          message: { role: 'user', content: 'native prompt' },
        }),
        entry({
          uuid: 'native-assistant',
          parentUuid: 'native-user',
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'native answer' }] },
        }),
        entry({
          type: 'last-prompt',
          leafUuid: 'native-assistant',
          sessionId: 'claude-session-1',
        }),
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      stale,
      [
        entry({
          uuid: 'stale-user',
          type: 'user',
          promptSource: 'typed',
          message: { role: 'user', content: 'stale prompt' },
        }),
      ].join('\n'),
      'utf8',
    );

    const history = await Effect.runPromise(
      readLatest({
        agentSessionId: 10,
        cwd: '/repo/isagi',
        harnessSessionId: 'claude-session-1',
        claudeDirectory,
        streams: [['claude-session-1', [stopRecord(0, stale)]]],
      }),
    );

    assert.deepEqual(history, [
      { role: 'user', parts: [{ type: 'text', text: 'native prompt' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'native answer' }] },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude conversation appends the terminal Stop message when the native transcript is behind', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-claude-terminal-message-'));
  try {
    const transcript = join(root, 'transcript.jsonl');
    writeFileSync(
      transcript,
      [
        entry({
          uuid: 'user-1',
          type: 'user',
          promptSource: 'typed',
          message: { role: 'user', content: 'revise the artifact' },
        }),
        entry({
          uuid: 'assistant-progress',
          parentUuid: 'user-1',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'One final consistency fix:' }],
          },
        }),
      ].join('\n'),
      'utf8',
    );

    const history = await Effect.runPromise(
      readLatest({
        agentSessionId: 10,
        streams: [
          [
            'claude-1',
            [
              promptRecord(0, transcript),
              stopRecord(1, transcript, {
                background_tasks: [],
                last_assistant_message: 'The artifact is complete and ready for review.',
              }),
            ],
          ],
        ],
      }),
    );

    assert.deepEqual(history, [
      { role: 'user', parts: [{ type: 'text', text: 'revise the artifact' }] },
      {
        role: 'assistant',
        parts: [
          { type: 'text', text: 'One final consistency fix:' },
          { type: 'text', text: 'The artifact is complete and ready for review.' },
        ],
      },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude conversation does not duplicate a terminal message already in the transcript', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-claude-terminal-dedupe-'));
  try {
    const transcript = join(root, 'transcript.jsonl');
    writeFileSync(
      transcript,
      [
        entry({
          uuid: 'user-1',
          type: 'user',
          promptSource: 'typed',
          message: { role: 'user', content: 'finish the artifact' },
        }),
        entry({
          uuid: 'assistant-final',
          parentUuid: 'user-1',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'The artifact is ready.' }],
          },
        }),
      ].join('\n'),
      'utf8',
    );

    const history = await Effect.runPromise(
      readLatest({
        agentSessionId: 10,
        streams: [
          [
            'claude-1',
            [
              promptRecord(0, transcript),
              stopRecord(1, transcript, {
                background_tasks: [],
                last_assistant_message: 'The artifact is ready.',
              }),
            ],
          ],
        ],
      }),
    );

    assert.deepEqual(history, [
      { role: 'user', parts: [{ type: 'text', text: 'finish the artifact' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'The artifact is ready.' }] },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude conversation does not attach a prior terminal message to a newer active turn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-claude-active-turn-'));
  try {
    const transcript = join(root, 'transcript.jsonl');
    writeFileSync(
      transcript,
      [
        entry({
          uuid: 'user-1',
          type: 'user',
          promptSource: 'typed',
          message: { role: 'user', content: 'first prompt' },
        }),
        entry({
          uuid: 'assistant-1',
          parentUuid: 'user-1',
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
        }),
        entry({
          uuid: 'user-2',
          parentUuid: 'assistant-1',
          type: 'user',
          promptSource: 'typed',
          message: { role: 'user', content: 'second prompt' },
        }),
        entry({
          uuid: 'assistant-progress',
          parentUuid: 'user-2',
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] },
        }),
      ].join('\n'),
      'utf8',
    );

    const history = await Effect.runPromise(
      readLatest({
        agentSessionId: 10,
        streams: [
          [
            'claude-1',
            [
              promptRecord(0, transcript),
              stopRecord(1, transcript, {
                background_tasks: [],
                last_assistant_message: 'first answer',
              }),
              promptRecord(2, transcript),
            ],
          ],
        ],
      }),
    );

    assert.deepEqual(history, [
      { role: 'user', parts: [{ type: 'text', text: 'first prompt' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'first answer' }] },
      { role: 'user', parts: [{ type: 'text', text: 'second prompt' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'working' }] },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude conversation does not reconcile a non-terminal background-work Stop', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-claude-background-stop-'));
  try {
    const transcript = join(root, 'transcript.jsonl');
    writeFileSync(
      transcript,
      entry({
        uuid: 'user-1',
        type: 'user',
        promptSource: 'typed',
        message: { role: 'user', content: 'run the review' },
      }),
      'utf8',
    );

    const history = await Effect.runPromise(
      readLatest({
        agentSessionId: 10,
        streams: [
          [
            'claude-1',
            [
              promptRecord(0, transcript),
              stopRecord(1, transcript, {
                background_tasks: [{ task_id: 'reviewer' }],
                last_assistant_message: 'The reviewer is still running.',
              }),
            ],
          ],
        ],
      }),
    );

    assert.deepEqual(history, [
      { role: 'user', parts: [{ type: 'text', text: 'run the review' }] },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude conversation finds native transcript by session id when stored under a different cwd directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-claude-discovered-transcript-'));
  try {
    const claudeDirectory = join(root, '.claude');
    const discovered = nativeClaudeTranscriptPath({
      claudeDirectory,
      cwd: '/repo/actual-cwd',
      harnessSessionId: 'claude-session-1',
    });
    mkdirSync(dirname(discovered), { recursive: true });
    writeFileSync(
      discovered,
      [
        entry({
          uuid: 'discovered-user',
          type: 'user',
          promptSource: 'typed',
          message: { role: 'user', content: 'discovered prompt' },
          sessionId: 'claude-session-1',
        }),
        entry({
          uuid: 'discovered-assistant',
          parentUuid: 'discovered-user',
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'discovered answer' }] },
          sessionId: 'claude-session-1',
        }),
        entry({
          type: 'last-prompt',
          leafUuid: 'discovered-assistant',
          sessionId: 'claude-session-1',
        }),
      ].join('\n'),
      'utf8',
    );

    const history = await Effect.runPromise(
      readLatest({
        agentSessionId: 10,
        cwd: '/repo/stale-cwd',
        harnessSessionId: 'claude-session-1',
        claudeDirectory,
        streams: [],
      }),
    );

    assert.deepEqual(history, [
      { role: 'user', parts: [{ type: 'text', text: 'discovered prompt' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'discovered answer' }] },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude conversation warns and returns empty for unreadable transcript paths', async () => {
  const logs = makeLogCapture();
  const history = await Effect.runPromise(
    Effect.scoped(
      readLatest({
        agentSessionId: 10,
        streams: [['claude-1', [stopRecord(0, '/missing/transcript.jsonl')]]],
      }).pipe(Effect.provide(logs.layer)),
    ),
  );

  assert.deepEqual(history, []);
  assert.deepEqual(
    logs.lines.map((line) => [line.level, line.message, line.annotations.transcriptPath]),
    [['Warn', 'Claude transcript could not be read', '/missing/transcript.jsonl']],
  );
});

test('Claude conversation reads raw Stop transcript_path records', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-claude-raw-hook-transcript-'));
  try {
    const transcript = join(root, 'transcript.jsonl');
    writeFileSync(
      transcript,
      entry({
        uuid: 'user-1',
        type: 'user',
        promptSource: 'typed',
        message: { role: 'user', content: 'raw hook fallback' },
      }),
      'utf8',
    );
    const history = await Effect.runPromise(
      readLatest({
        agentSessionId: 10,
        streams: [
          [
            'claude-1',
            [
              {
                ...stopRecord(0, transcript),
                event: { hook_event_name: 'Stop', transcript_path: transcript },
              },
            ],
          ],
        ],
      }),
    );
    assert.deepEqual(history, [
      { role: 'user', parts: [{ type: 'text', text: 'raw hook fallback' }] },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude transcript readers follow parallel tool_use sibling branches past stale last-prompt and read SDK turnOrigin prompts', async () => {
  const sessionId = 'a49b60d1-f8bf-448e-aa88-6651c251a5bb';
  const cwd = '/repo/worktree-7';
  const promptText =
    '<command-message>perform-code-review</command-message>\n<command-name>/perform-code-review</command-name>\n<command-args>Review the changes.</command-args>';
  const reviewText = '## Standards Applied\n\n- Goal Alignment: 1 Nit';
  const raw = [
    entry({
      type: 'user',
      uuid: 'u-prompt',
      parentUuid: null,
      isSidechain: false,
      sessionId,
      timestamp: '2026-12-25T22:11:53.571Z',
      rowSource: 'local',
      turnOrigin: 'sdk',
      message: { role: 'user', content: promptText },
    }),
    entry({
      type: 'user',
      uuid: 'u-meta',
      parentUuid: 'u-prompt',
      isSidechain: false,
      isMeta: true,
      turnCompanion: true,
      rowSource: 'local',
      sessionId,
      timestamp: '2026-12-25T22:11:53.572Z',
      message: { role: 'user', content: [{ type: 'text', text: 'Skill expansion' }] },
    }),
    entry({
      type: 'assistant',
      uuid: 'a-tool-1',
      parentUuid: 'u-meta',
      isSidechain: false,
      sessionId,
      timestamp: '2026-12-25T22:14:01.000Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash' }] },
    }),
    entry({
      type: 'assistant',
      uuid: 'a-tool-2',
      parentUuid: 'a-tool-1',
      isSidechain: false,
      sessionId,
      timestamp: '2026-12-25T22:14:01.001Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-2', name: 'Bash' }] },
    }),
    entry({
      type: 'assistant',
      uuid: 'a-tool-3',
      parentUuid: 'a-tool-2',
      isSidechain: false,
      sessionId,
      timestamp: '2026-12-25T22:14:01.002Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-3', name: 'Bash' }] },
    }),
    entry({
      type: 'user',
      uuid: 'u-res-1',
      parentUuid: 'a-tool-1',
      isSidechain: false,
      sessionId,
      timestamp: '2026-12-25T22:14:05.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok1' }],
      },
    }),
    entry({
      type: 'user',
      uuid: 'u-res-2',
      parentUuid: 'a-tool-2',
      isSidechain: false,
      sessionId,
      timestamp: '2026-12-25T22:14:06.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-2', content: 'ok2' }],
      },
    }),
    entry({
      type: 'last-prompt',
      leafUuid: 'u-res-2',
      sessionId,
    }),
    entry({
      type: 'user',
      uuid: 'u-res-3',
      parentUuid: 'a-tool-3',
      isSidechain: false,
      sessionId,
      timestamp: '2026-12-25T22:14:07.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu-3', content: 'ok3' }],
      },
    }),
    entry({
      type: 'assistant',
      uuid: 'a-review',
      parentUuid: 'u-res-3',
      isSidechain: false,
      sessionId,
      timestamp: '2026-12-25T22:15:18.570Z',
      message: { role: 'assistant', content: [{ type: 'text', text: reviewText }] },
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(raw), [
    { role: 'user', parts: [{ type: 'text', text: promptText }] },
    { role: 'assistant', parts: [{ type: 'text', text: reviewText }] },
  ]);

  const root = mkdtempSync(join(tmpdir(), 'isagi-claude-parallel-'));
  try {
    const claudeDirectory = join(root, '.claude');
    const transcriptPath = nativeClaudeTranscriptPath({
      claudeDirectory,
      cwd,
      harnessSessionId: sessionId,
    });
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(transcriptPath, raw, 'utf8');

    const latest = await Effect.runPromise(
      readClaudeLatestConversation({
        agentSessionId: 1773,
        cwd,
        conversation: sessionId,
        records: [],
        claudeDirectory,
      }),
    );
    assert.deepEqual(latest, [
      { role: 'user', parts: [{ type: 'text', text: promptText }] },
      { role: 'assistant', parts: [{ type: 'text', text: reviewText }] },
    ]);

    const reply = await Effect.runPromise(
      readClaudeTurnReply({
        agentSessionId: 1773,
        cwd,
        conversation: sessionId,
        records: [],
        window: {
          lo: '2026-12-25T22:11:50.000Z',
          hi: '2026-12-25T22:15:30.000Z',
          loInclusive: true,
          hiInclusive: true,
        },
        endedAt: '2026-12-25T22:15:20.000Z',
        claudeDirectory,
      }),
    );
    assert.deepEqual(reply, [{ role: 'assistant', parts: [{ type: 'text', text: reviewText }] }]);

    const leafUuid = await Effect.runPromise(
      readClaudeTranscriptLeafUuid({
        agentSessionId: 1773,
        cwd,
        harnessSessionId: sessionId,
        claudeDirectory,
      }),
    );
    assert.equal(leafUuid, 'a-review');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Claude transcript parser follows logicalParentUuid across compaction boundaries', () => {
  const raw = [
    entry({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      turnOrigin: 'sdk',
      message: { role: 'user', content: 'before compact' },
    }),
    entry({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'first reply' }] },
    }),
    entry({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'cb1',
      parentUuid: null,
      logicalParentUuid: 'a1',
    }),
    entry({
      type: 'user',
      uuid: 'u2',
      parentUuid: 'cb1',
      turnOrigin: 'sdk',
      message: { role: 'user', content: 'after compact' },
    }),
    entry({
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'u2',
      message: { role: 'assistant', content: [{ type: 'text', text: 'second reply' }] },
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(raw), [
    { role: 'user', parts: [{ type: 'text', text: 'before compact' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'first reply' }] },
    { role: 'user', parts: [{ type: 'text', text: 'after compact' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'second reply' }] },
  ]);
});

test('Claude transcript parser ignores full /compact local-command envelopes both inline and forked after last-prompt', () => {
  const compactEnvelope =
    '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>keep BANANA</command-args>';
  const inlineRaw = [
    entry({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      promptSource: 'typed',
      message: { role: 'user', content: 'one' },
    }),
    entry({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'A1' }] },
    }),
    entry({
      type: 'user',
      uuid: 'cmd-1',
      parentUuid: 'a1',
      rowSource: 'local',
      message: { role: 'user', content: compactEnvelope },
    }),
    entry({
      type: 'user',
      uuid: 'out-1',
      parentUuid: 'cmd-1',
      rowSource: 'local',
      message: { role: 'user', content: '<local-command-stdout>Compacted</local-command-stdout>' },
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(inlineRaw), [
    { role: 'user', parts: [{ type: 'text', text: 'one' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'A1' }] },
  ]);

  const forkedRaw = [
    entry({ type: 'system', uuid: 'root', parentUuid: null }),
    entry({
      type: 'user',
      uuid: 'u1',
      parentUuid: 'root',
      promptSource: 'typed',
      message: { role: 'user', content: 'one' },
    }),
    entry({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'A1' }] },
    }),
    entry({ type: 'last-prompt', leafUuid: 'a1', sessionId: 's1' }),
    entry({
      type: 'user',
      uuid: 'cmd-fork',
      parentUuid: 'root',
      rowSource: 'local',
      message: { role: 'user', content: compactEnvelope },
    }),
    entry({
      type: 'user',
      uuid: 'out-fork',
      parentUuid: 'cmd-fork',
      rowSource: 'local',
      message: { role: 'user', content: '<local-command-stdout>Compacted</local-command-stdout>' },
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(forkedRaw), [
    { role: 'user', parts: [{ type: 'text', text: 'one' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'A1' }] },
  ]);
});

test('Claude transcript parser ignores a local-command fork appended after a post-marker assistant row', () => {
  const raw = [
    entry({ type: 'system', uuid: 'root', parentUuid: null }),
    entry({
      type: 'user',
      uuid: 'u1',
      parentUuid: 'root',
      promptSource: 'typed',
      message: { role: 'user', content: 'one' },
    }),
    entry({ type: 'last-prompt', leafUuid: 'u1', sessionId: 's1' }),
    entry({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'A1' }] },
    }),
    entry({
      type: 'user',
      uuid: 'copy-cmd',
      parentUuid: 'root',
      promptSource: null,
      message: { role: 'user', content: '<command-name>/copy</command-name>' },
    }),
    entry({
      type: 'user',
      uuid: 'copy-out',
      parentUuid: 'copy-cmd',
      promptSource: null,
      message: { role: 'user', content: '<local-command-stdout>Copied</local-command-stdout>' },
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(raw), [
    { role: 'user', parts: [{ type: 'text', text: 'one' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'A1' }] },
  ]);
});

test('Claude transcript parser preserves turn boundaries for image prompts and ignores array-form interrupt markers', () => {
  const typedAndSdkRaw = [
    entry({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      promptSource: 'typed',
      message: { role: 'user', content: 'one' },
    }),
    entry({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'A1' }] },
    }),
    entry({
      type: 'user',
      uuid: 'u2',
      parentUuid: 'a1',
      promptSource: 'typed',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
          { type: 'text', text: 'look' },
        ],
      },
    }),
    entry({
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'u2',
      message: { role: 'assistant', content: [{ type: 'text', text: 'A2' }] },
    }),
    entry({
      type: 'user',
      uuid: 'u3',
      parentUuid: 'a2',
      rowSource: 'local',
      turnOrigin: 'sdk',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'def' } },
        ],
      },
    }),
    entry({
      type: 'assistant',
      uuid: 'a3',
      parentUuid: 'u3',
      message: { role: 'assistant', content: [{ type: 'text', text: 'A3' }] },
    }),
    entry({
      type: 'user',
      uuid: 'int-array',
      parentUuid: 'a3',
      rowSource: 'local',
      message: {
        role: 'user',
        content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }],
      },
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(typedAndSdkRaw), [
    { role: 'user', parts: [{ type: 'text', text: 'one' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'A1' }] },
    { role: 'user', parts: [{ type: 'text', text: 'look' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'A2' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'A3' }] },
  ]);
});

test('Claude transcript parser falls back to linear rows when a markerless transcript has a missing parent', () => {
  const raw = [
    entry({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      promptSource: 'typed',
      message: { role: 'user', content: 'one' },
    }),
    entry({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'A1' }] },
    }),
    entry({
      type: 'user',
      uuid: 'u2',
      parentUuid: 'missing-parent',
      promptSource: 'typed',
      message: { role: 'user', content: 'two' },
    }),
    entry({
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'u2',
      message: { role: 'assistant', content: [{ type: 'text', text: 'A2' }] },
    }),
  ].join('\n');

  assert.deepEqual(parseClaudeTranscript(raw), [
    { role: 'user', parts: [{ type: 'text', text: 'one' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'A1' }] },
    { role: 'user', parts: [{ type: 'text', text: 'two' }] },
    { role: 'assistant', parts: [{ type: 'text', text: 'A2' }] },
  ]);
});

function stopRecord(
  seq: number,
  transcriptPath: string,
  event: Record<string, unknown> = {},
): TestRecord {
  return {
    recordedAt: `2026-06-18T00:00:0${seq}.000Z`,
    seq,
    incarnation: 'pty:20' as const,
    harness: 'claude',
    nativeEvent: 'Stop',
    event: {
      hook_event_name: 'Stop',
      transcript_path: transcriptPath,
      ...event,
    },
  };
}

function promptRecord(seq: number, transcriptPath: string): TestRecord {
  return {
    recordedAt: `2026-06-18T00:00:0${seq}.000Z`,
    seq,
    incarnation: 'pty:20' as const,
    harness: 'claude',
    nativeEvent: 'UserPromptSubmit',
    event: {
      hook_event_name: 'UserPromptSubmit',
      transcript_path: transcriptPath,
    },
  };
}

function entry(value: Record<string, unknown>) {
  return JSON.stringify(value);
}

type TestRecord = Pick<
  AgentSessionHarnessJsonlRecord,
  'recordedAt' | 'harness' | 'nativeEvent' | 'event'
> & {
  readonly seq: number;
  readonly incarnation: 'pty:20';
};

/**
 * The latest-conversation read, fed the way these cases describe it: hook records per native ID. The conversation is
 * `harnessSessionId`, or the last stream's (the identity tracker's latest), and only its records count.
 */
function readLatest(input: {
  readonly agentSessionId: number;
  readonly cwd?: string | null | undefined;
  readonly harnessSessionId?: string | null | undefined;
  readonly claudeDirectory?: string | undefined;
  readonly streams: readonly (readonly [string, readonly TestRecord[]])[];
}) {
  return readClaudeLatestConversation({
    agentSessionId: input.agentSessionId,
    cwd: input.cwd ?? '/repo/isagi',
    conversation: input.harnessSessionId ?? input.streams.at(-1)?.[0] ?? null,
    claudeDirectory: input.claudeDirectory,
    records: input.streams.flatMap(([harnessSessionId, records]) =>
      records.map((record): AgentSessionHarnessJsonlRecord => ({
        schemaVersion: 1,
        recordedAt: record.recordedAt,
        agentSessionId: input.agentSessionId,
        harnessSessionId,
        ptyProcessId: 20,
        sdkExecutionId: null,
        harness: record.harness,
        nativeEvent: record.nativeEvent,
        event: record.event,
      })),
    ),
  });
}
