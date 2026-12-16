import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import {
  appendHookRecord,
  fixturesDirectory,
  temporarySessionFolder,
  unusedFolder,
} from '../capture-fixtures.js';
import type { ConversationTurn, LaunchablePlan } from '../contract.js';
import type { AgentSessionHarnessJsonlRecord } from '../ledger.js';
import { nativeRef } from '../native-ref.js';
import { replyWindow } from '../observation/reply-window.js';
import { claudeSettings } from './artifacts.js';
import { nativeClaudeTranscriptPath, readClaudeTurnReply } from './conversation.js';
import { claudeHarness } from './harness.js';
import { readClaudeRewindPoint, writeClaudeRewindPoint } from './rewind-point.js';

const session = { id: 7, harness: 'claude' as const, cwd: '/work/repo' };
const launch = (resume: LaunchablePlan, options: { model?: string; effort?: string } = {}) =>
  Effect.runPromise(
    claudeHarness.drivers.terminal.launch(session, {
      resume,
      folder: unusedFolder,
      dataRoot: '/data',
      envForProcess: () => Effect.succeed({}),
      ...options,
    }),
  );

test('terminal launch: fresh omits --resume; resume passes the native ID; options map to flags', async () => {
  const fresh = await launch({ _tag: 'Fresh' });
  assert.deepEqual(fresh.args, ['--settings', '/data/harness-integrations/claude/settings.json']);
  assert.equal(fresh.command, 'claude');
  assert.equal(fresh.cwd, '/work/repo');
  assert.deepEqual(fresh.programStatus, { recordPath: unusedFolder.programStatusPath });
  const resumed = await launch(
    { _tag: 'Resume', native: nativeRef('c-1') },
    { model: 'haiku', effort: 'low' },
  );
  assert.deepEqual(resumed.args, [
    '--resume',
    'c-1',
    '--model',
    'haiku',
    '--effort',
    'low',
    '--settings',
    '/data/harness-integrations/claude/settings.json',
  ]);

  const directory = temporarySessionFolder();
  const prevClaudeDir = process.env['CLAUDE_CONFIG_DIR'];
  try {
    const claudeDir = join(directory.folder.directory, 'claude-home');
    process.env['CLAUDE_CONFIG_DIR'] = claudeDir;
    const transcriptPath = nativeClaudeTranscriptPath({
      claudeDirectory: claudeDir,
      cwd: session.cwd,
      harnessSessionId: 'c-1',
    });
    mkdirSync(dirname(transcriptPath), { recursive: true });
    const initialLines = [
      JSON.stringify({ type: 'user', uuid: 'uuid-u1', message: { role: 'user', content: 'Hi' } }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'uuid-a1',
        parentUuid: 'uuid-u1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'uuid-u2',
        parentUuid: 'uuid-a1',
        message: { role: 'user', content: 'Second' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'uuid-a2',
        parentUuid: 'uuid-u2',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 2' }] },
      }),
    ];
    writeFileSync(transcriptPath, `${initialLines.join('\n')}\n`, 'utf8');

    writeClaudeRewindPoint(directory.folder.rewindStatePath, {
      sessionId: 'c-1',
      resumeSessionAt: 'uuid-a1',
      tailUuid: 'uuid-a2',
    });
    const rewoundResume = await Effect.runPromise(
      claudeHarness.drivers.terminal.launch(session, {
        resume: { _tag: 'Resume', native: nativeRef('c-1') },
        folder: directory.folder,
        dataRoot: '/data',
        envForProcess: () => Effect.succeed({}),
      }),
    );
    assert.deepEqual(rewoundResume.args, [
      '--resume',
      'c-1',
      '--resume-session-at',
      'uuid-a1',
      '--settings',
      '/data/harness-integrations/claude/settings.json',
    ]);
    // Sidecar remains intact at launch so an aborted TUI exit cannot lose the rewind point.
    assert.equal(readClaudeRewindPoint(directory.folder.rewindStatePath, 'c-1'), 'uuid-a1');

    // Once the TUI appends a new turn past tailUuid, the next launch self-invalidates and clears it (R13).
    const afterTuiLines = [
      ...initialLines,
      JSON.stringify({
        type: 'user',
        uuid: 'uuid-u3',
        parentUuid: 'uuid-a1',
        message: { role: 'user', content: 'From TUI' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'uuid-a3',
        parentUuid: 'uuid-u3',
        message: { role: 'assistant', content: [{ type: 'text', text: 'TUI reply' }] },
      }),
    ];
    writeFileSync(transcriptPath, `${afterTuiLines.join('\n')}\n`, 'utf8');
    const postTuiResume = await Effect.runPromise(
      claudeHarness.drivers.terminal.launch(session, {
        resume: { _tag: 'Resume', native: nativeRef('c-1') },
        folder: directory.folder,
        dataRoot: '/data',
        envForProcess: () => Effect.succeed({}),
      }),
    );
    assert.deepEqual(postTuiResume.args, [
      '--resume',
      'c-1',
      '--settings',
      '/data/harness-integrations/claude/settings.json',
    ]);
    assert.equal(readClaudeRewindPoint(directory.folder.rewindStatePath, 'c-1'), undefined);
  } finally {
    if (prevClaudeDir === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
    else process.env['CLAUDE_CONFIG_DIR'] = prevClaudeDir;
    directory.cleanup();
  }
});

test('every Claude launch removes CLAUDE_CODE_CHILD_SESSION: terminal, headless and SDK worker', async () => {
  assert.deepEqual((await launch({ _tag: 'Fresh' })).envRemove, ['CLAUDE_CODE_CHILD_SESSION']);
  const headless = await Effect.runPromise(
    claudeHarness.headless.launch({ cwd: '/work/repo', prompt: 'hi' }),
  );
  assert.deepEqual(headless.envRemove, ['CLAUDE_CODE_CHILD_SESSION']);
});

test('SDK openSession: refuses missing executable, strips CLAUDE_CODE_CHILD_SESSION, and wires readQuota', async () => {
  const environment = { PATH: '/nonexistent-bin' };
  const missing = await Effect.runPromiseExit(
    Effect.scoped(
      claudeHarness.drivers.sdk.openSession(session, {
        resume: { _tag: 'Fresh' },
        environment,
        onQuotaObserved: () => Effect.void,
      }),
    ),
  );
  // An executable that is not on PATH is refused before any session source is built.
  assert.equal(missing._tag, 'Failure');
  assert.equal(typeof claudeHarness.readQuota, 'function');

  const directory = temporarySessionFolder();
  try {
    const bin = join(directory.folder.directory, 'bin');
    mkdirSync(bin);
    copyFileSync(process.execPath, join(bin, 'claude'));
    const fresh = await Effect.runPromise(
      Effect.scoped(
        claudeHarness.drivers.sdk.openSession(session, {
          resume: { _tag: 'Fresh' },
          environment: { PATH: bin, CLAUDE_CODE_CHILD_SESSION: '1', KEEP: 'yes' },
          onQuotaObserved: () => Effect.void,
        }),
      ),
    );
    assert.equal(fresh.initialSessionId, null);
  } finally {
    directory.cleanup();
  }
});

test('hook settings register identity, reset and reply anchors only', () => {
  assert.deepEqual(Object.keys(claudeSettings({ hookPath: '/h.mjs' }).hooks), [
    'UserPromptSubmit',
    'Stop',
    'StopFailure',
    'SessionStart',
  ]);
  const [hook, settings] = claudeHarness.runtimeArtifacts('/data');
  assert.ok(hook && settings);
  assert.equal(hook.content.includes('writeHarnessMetadata'), false);
  assert.equal(hook.content.includes('ISAGI_HARNESS_METADATA_PATH'), false);
  assert.equal(hook.content.includes('appendHarnessEvent(sessionId, nativeEvent'), true);
  assert.equal(settings.content.includes('AskUserQuestion'), false);
});

test('parse composes the reply, the session ID and the usage', () => {
  const raw = JSON.stringify({
    type: 'result',
    subtype: 'success',
    result: 'done here',
    session_id: 'c-9',
    is_error: false,
  });
  const parsed = claudeHarness.headless.parse(raw);
  assert.equal(parsed.reply, 'done here');
  assert.equal(parsed.sessionId, 'c-9');
  assert.equal(parsed.error, null);
});

test('input: text alone is one bracketed paste, 250 ms, Enter; raw newline', () => {
  assert.equal(claudeHarness.input.newline, '\n');
  assert.deepEqual(claudeHarness.input.interrupt, [{ write: '\x1b' }]);
  assert.deepEqual(claudeHarness.input.prepareInput({ modifiers: [], text: 'a\r\nb' }), [
    { write: '\x1b[200~a\nb\x1b[201~' },
    { pauseMs: 250 },
    { write: '\r' },
  ]);
});

test('input: each modifier is its own paste before the text, so a collapsed text paste leaves it intact', () => {
  const prompt = {
    modifiers: [
      { kind: 'skill', name: 'review' },
      { kind: 'skill', name: 'isagi-docs' },
    ],
    text: 'task',
  } as const;
  assert.deepEqual(claudeHarness.input.prepareInput(prompt), [
    { write: '\x1b[200~/review \x1b[201~' },
    { pauseMs: 100 },
    { write: '\x1b[200~/isagi-docs \x1b[201~' },
    { pauseMs: 100 },
    { write: '\x1b[200~task\x1b[201~' },
    { pauseMs: 250 },
    { write: '\r' },
  ]);
  assert.deepEqual(
    claudeHarness.input.prepareInput({
      modifiers: [{ kind: 'command', name: 'review' }],
      text: undefined,
    }),
    [{ write: '\x1b[200~/review \x1b[201~' }, { pauseMs: 250 }, { write: '\r' }],
  );
  assert.equal(claudeHarness.input.promptText(prompt), '/review /isagi-docs task');
  assert.equal(
    claudeHarness.input.promptText({
      modifiers: [{ kind: 'command', name: 'review' }],
      text: undefined,
    }),
    '/review',
  );
});

// ---- Reply selection ---------------------------------------------------------------------------------------------

const stops = readFileSync(join(fixturesDirectory('claude'), 'hook-payloads.stop.jsonl'), 'utf8')
  .split('\n')
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line) as { session_id: string; last_assistant_message: string });

const stopRecord = (
  sessionId: string,
  recordedAt: string,
  message: string,
): AgentSessionHarnessJsonlRecord => ({
  schemaVersion: 1,
  recordedAt,
  agentSessionId: 7,
  harnessSessionId: sessionId,
  ptyProcessId: 1,
  sdkExecutionId: null,
  harness: 'claude',
  nativeEvent: 'Stop',
  event: { last_assistant_message: message },
});

const turn = (fields: Partial<ConversationTurn>): ConversationTurn => ({
  incarnation: 'pty:1',
  startedAt: '2026-11-29T21:25:19.713Z',
  endedAt: '2026-11-29T21:25:58.776Z',
  notBefore: null,
  notAfter: null,
  conversation: nativeRef('44f383a6-1188-4f6f-a31c-0b369c2fb795'),
  ...fields,
});

test("reply: the last Stop in the window, so a monitor turn's progress Stop is not the reply", async () => {
  // Synthetic times around the captured monitor turn: the first Stop came while the monitor still ran.
  const [progress, final] = stops.filter((stop) => stop.session_id.startsWith('44f383a6'));
  assert.ok(progress && final);
  const records = [
    stopRecord(progress.session_id, '2026-11-29T21:25:23.800Z', progress.last_assistant_message),
    stopRecord(final.session_id, '2026-11-29T21:25:58.750Z', final.last_assistant_message),
    // The next turn's Stop, after its start.
    stopRecord(final.session_id, '2026-11-29T21:26:00.000Z', 'next turn'),
  ];
  const reply = await Effect.runPromise(
    readClaudeTurnReply({
      agentSessionId: 7,
      cwd: '/work/repo',
      conversation: final.session_id,
      records,
      window: replyWindow(turn({ notAfter: '2026-11-29T21:25:59.900Z' })),
      endedAt: turn({}).endedAt,
      claudeDirectory: '/nonexistent',
    }),
  );
  assert.deepEqual(reply, [
    { role: 'assistant', parts: [{ type: 'text', text: final.last_assistant_message }] },
  ]);
});

test('reply: a Stop of another conversation is never selected; with no Stop the transcript answers', async () => {
  const { folder, cleanup } = temporarySessionFolder();
  try {
    const claudeDirectory = join(folder.directory, '.claude');
    const conversation = '44f383a6-1188-4f6f-a31c-0b369c2fb795';
    const path = nativeClaudeTranscriptPath({
      claudeDirectory,
      cwd: '/work/repo',
      harnessSessionId: conversation,
    });
    mkdirSync(join(path, '..'), { recursive: true });
    copyFileSync(join(fixturesDirectory('claude'), 's9_monitor_quiet.transcript.jsonl'), path);
    const reply = await Effect.runPromise(
      readClaudeTurnReply({
        agentSessionId: 7,
        cwd: '/work/repo',
        conversation,
        records: [stopRecord('other', '2026-11-29T21:25:58.750Z', 'not this one')],
        window: replyWindow(turn({})),
        endedAt: turn({}).endedAt,
        claudeDirectory,
      }),
    );
    const text = reply?.[0]?.parts.map((part) => part.text).join('') ?? '';
    assert.equal(reply?.[0]?.role, 'assistant');
    assert.match(text, /The monitor finished/);
    // A window that excludes every entry finds nothing: reply not found.
    const none = await Effect.runPromise(
      readClaudeTurnReply({
        agentSessionId: 7,
        cwd: '/work/repo',
        conversation,
        records: [],
        window: replyWindow(
          turn({ startedAt: '2026-11-29T22:00:00.000Z', endedAt: '2026-11-29T22:00:01.000Z' }),
        ),
        endedAt: '2026-11-29T22:00:01.000Z',
        claudeDirectory,
      }),
    );
    assert.equal(none, null);
  } finally {
    cleanup();
  }
});

const hookRecord = (
  nativeEvent: string,
  recordedAt: string,
  event: Record<string, unknown> = {},
): AgentSessionHarnessJsonlRecord => ({
  ...stopRecord('c-1', recordedAt, ''),
  nativeEvent,
  event,
});

test("reply: a previous turn's late Stop never answers for a turn that ended with only a StopFailure", async () => {
  // Turn 1 ends (done) at 10.000; its Stop is recorded 100 ms later, inside turn 2's window.
  // Turn 2 starts at 10.500 and fails with an API error: StopFailure, no Stop.
  const turn2 = turn({
    startedAt: '2026-11-29T21:00:10.500Z',
    endedAt: '2026-11-29T21:00:12.000Z',
    notBefore: '2026-11-29T21:00:10.000Z',
    conversation: nativeRef('c-1'),
  });
  const records = [
    hookRecord('Stop', '2026-11-29T21:00:10.100Z', { last_assistant_message: 'turn one reply' }),
    hookRecord('UserPromptSubmit', '2026-11-29T21:00:10.450Z'),
    hookRecord('StopFailure', '2026-11-29T21:00:11.900Z', { error: 'api_error' }),
  ];
  const read = (input: { records: AgentSessionHarnessJsonlRecord[] }) =>
    Effect.runPromise(
      readClaudeTurnReply({
        agentSessionId: 7,
        cwd: '/work/repo',
        conversation: 'c-1',
        records: input.records,
        window: replyWindow(turn2),
        endedAt: turn2.endedAt,
        claudeDirectory: '/nonexistent',
      }),
    );
  // With no transcript to fall back on, the reply is not found rather than turn one's text.
  assert.equal(await read({ records }), null);
  // Without the prompt record, a StopFailure as the last completion record still falls back.
  assert.equal(await read({ records: [records[0]!, records[2]!] }), null);
  // The turn's own Stop answers.
  assert.deepEqual(
    await read({
      records: [
        ...records.slice(0, 2),
        hookRecord('Stop', '2026-11-29T21:00:11.950Z', {
          last_assistant_message: 'turn two reply',
        }),
      ],
    }),
    [{ role: 'assistant', parts: [{ type: 'text', text: 'turn two reply' }] }],
  );
});

test("reply: the next turn's prompt inside the window does not cut this turn's Stop off", async () => {
  // Turn 1 ends at 10.000 with its Stop at 10.100; turn 2's prompt is at 10.900, before turn 2 starts at 11.000.
  const turn1 = turn({
    startedAt: '2026-11-29T21:00:08.000Z',
    endedAt: '2026-11-29T21:00:10.000Z',
    notAfter: '2026-11-29T21:00:11.000Z',
    conversation: nativeRef('c-1'),
  });
  const reply = await Effect.runPromise(
    readClaudeTurnReply({
      agentSessionId: 7,
      cwd: '/work/repo',
      conversation: 'c-1',
      records: [
        hookRecord('UserPromptSubmit', '2026-11-29T21:00:07.950Z'),
        hookRecord('Stop', '2026-11-29T21:00:10.100Z', {
          last_assistant_message: 'turn one reply',
        }),
        hookRecord('UserPromptSubmit', '2026-11-29T21:00:10.900Z'),
      ],
      window: replyWindow(turn1),
      endedAt: turn1.endedAt,
      claudeDirectory: '/nonexistent',
    }),
  );
  assert.deepEqual(reply, [
    { role: 'assistant', parts: [{ type: 'text', text: 'turn one reply' }] },
  ]);
});

test('readConversation: a turn with no known conversation is reply_not_found', async () => {
  const { folder, cleanup } = temporarySessionFolder();
  try {
    appendHookRecord(folder, {
      harness: 'claude',
      harnessSessionId: 'c-1',
      nativeEvent: 'UserPromptSubmit',
      recordedAt: '2026-11-29T21:00:00.000Z',
    });
    const exit = await Effect.runPromiseExit(
      claudeHarness.readConversation(session, folder, turn({ conversation: null })),
    );
    assert.equal(exit._tag, 'Failure');
    assert.match(JSON.stringify(exit), /reply_not_found/);
    // The latest read with no conversation yet is an empty history.
    assert.deepEqual(
      await Effect.runPromise(claudeHarness.readConversation(session, folder, { latest: null })),
      [],
    );
  } finally {
    cleanup();
  }
});
