/**
 * The three identity trackers over synthetic hook records (the captures recorded no `SessionStart` or
 * `UserPromptSubmit` payloads), with the shared resume decision applied to what they read.
 */
import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import type { AgentHarness } from '@isagi/shared/contracts';

import { appendHookRecord, temporarySessionFolder } from './capture-fixtures.js';
import { claudeIdentityTracker } from './claude/identity.js';
import { codexIdentityTracker } from './codex/identity.js';
import type { GroupedSdkLine, IdentityInput, IdentityTracker } from './contract.js';
import type { SessionFolder } from './ledger.js';
import { nativeValue } from './native-ref.js';
import { decideResumePlan } from './observation/resume.js';
import { piIdentityTracker } from './pi/identity.js';

const at = (second: number) => new Date(Date.UTC(2026, 10, 29, 21, 0, second)).toISOString();
const noInput: IdentityInput = { legacySeed: null, sdk: [] };

const withFolder = async (run: (folder: SessionFolder) => Promise<void>) => {
  const { folder, cleanup } = temporarySessionFolder();
  try {
    await run(folder);
  } finally {
    cleanup();
  }
};

async function read(tracker: IdentityTracker, input: IdentityInput = noInput) {
  await Effect.runPromise(tracker.poll);
  return tracker.read(input);
}

const plan = (identity: Awaited<ReturnType<typeof read>>) =>
  decideResumePlan({ marker: { status: 'valid', version: 2 }, identity });

const latestId = (identity: Awaited<ReturnType<typeof read>>) =>
  identity.latest === null ? null : nativeValue(identity.latest.native);

const session = (harness: AgentHarness) => ({ id: 1, harness, cwd: '/work' });

// ---- Claude -----------------------------------------------------------------------------------------------------

test('Claude: identity from the first prompt onward; a SessionStart alone confirms nothing', () =>
  withFolder(async (folder) => {
    const tracker = claudeIdentityTracker(session('claude'), folder);
    appendHookRecord(folder, {
      harness: 'claude',
      harnessSessionId: 'c-1',
      nativeEvent: 'SessionStart',
      recordedAt: at(1),
      event: { source: 'startup' },
    });
    const beforePrompt = await read(tracker);
    assert.equal(beforePrompt.latest, null);
    assert.equal(plan(beforePrompt)._tag, 'Fresh');
    appendHookRecord(folder, {
      harness: 'claude',
      harnessSessionId: 'c-1',
      nativeEvent: 'UserPromptSubmit',
      recordedAt: at(2),
    });
    appendHookRecord(folder, {
      harness: 'claude',
      harnessSessionId: 'c-1',
      nativeEvent: 'Stop',
      recordedAt: at(3),
    });
    const prompted = await read(tracker);
    assert.equal(latestId(prompted), 'c-1');
    assert.equal(prompted.current, true);
    assert.equal(prompted.conversationSince, at(2));
    assert.equal(plan(prompted)._tag, 'Resume');
  }));

test('Claude: /clear is a reset; the new ID becomes identity only with the next prompt', () =>
  withFolder(async (folder) => {
    const tracker = claudeIdentityTracker(session('claude'), folder);
    appendHookRecord(folder, {
      harness: 'claude',
      harnessSessionId: 'c-1',
      nativeEvent: 'UserPromptSubmit',
      recordedAt: at(1),
    });
    appendHookRecord(folder, {
      harness: 'claude',
      harnessSessionId: 'c-2',
      nativeEvent: 'SessionStart',
      recordedAt: at(5),
      event: { source: 'clear' },
    });
    const reset = await read(tracker);
    assert.equal(latestId(reset), 'c-1');
    assert.equal(reset.resetSinceLatest, true);
    assert.equal(reset.current, false);
    assert.equal(reset.conversationSince, at(5));
    assert.equal(plan(reset)._tag, 'Fresh');
    appendHookRecord(folder, {
      harness: 'claude',
      harnessSessionId: 'c-2',
      nativeEvent: 'UserPromptSubmit',
      recordedAt: at(6),
    });
    const confirmed = await read(tracker);
    assert.equal(latestId(confirmed), 'c-2');
    assert.equal(confirmed.resetSinceLatest, false);
    assert.equal(plan(confirmed)._tag, 'Resume');
    // A reply read takes the conversation in effect when the turn ended.
    assert.equal(nativeValue(confirmed.conversationAt(at(3)) ?? confirmed.latest!.native), 'c-1');
    assert.equal(nativeValue(confirmed.conversationAt(at(7))!), 'c-2');
    assert.equal(confirmed.conversationAt(at(0)), null);
  }));

test('Claude: an unreadable hook ledger is not current and gives Unknown', () =>
  withFolder(async (folder) => {
    appendHookRecord(folder, {
      harness: 'claude',
      harnessSessionId: 'c-1',
      nativeEvent: 'UserPromptSubmit',
      recordedAt: at(1),
    });
    const tracker = claudeIdentityTracker(session('claude'), folder);
    await read(tracker);
    // A ledger the runtime may not read.
    const blocker = join(folder.directory, `${Buffer.from('c-9').toString('hex')}.harness.jsonl`);
    writeFileSync(blocker, 'x\n');
    const { chmodSync } = await import('node:fs');
    chmodSync(blocker, 0o000);
    try {
      const identity = await read(tracker);
      if (process.getuid?.() === 0) return; // root reads anything
      assert.deepEqual(identity.unreadable, [blocker]);
      assert.equal(identity.current, false);
      assert.deepEqual(plan(identity), { _tag: 'Unknown', code: 'harness_metadata_invalid' });
    } finally {
      chmodSync(blocker, 0o600);
    }
  }));

test('Claude: a legacy v1 seed is the earliest identity and stays current', () =>
  withFolder(async (folder) => {
    const identity = await read(claudeIdentityTracker(session('claude'), folder), {
      legacySeed: 'legacy-1',
      sdk: [],
    });
    assert.equal(latestId(identity), 'legacy-1');
    assert.equal(identity.conversationSince, null);
    assert.equal(plan(identity)._tag, 'Resume');
  }));

// ---- SDK identity, shared by Claude, Codex and Antigravity -------------------------------------------------------

const sdkLine = (incarnation: `sdk:${string}`, second: number, event: unknown): GroupedSdkLine => ({
  incarnation,
  receivedAt: at(second),
  line: { _tag: 'Event', event },
});

test('SDK: SessionStarted without a turn start is no identity; with one it is the latest', () =>
  withFolder(async (folder) => {
    const tracker = claudeIdentityTracker(session('claude'), folder);
    const connectOnly = await read(tracker, {
      legacySeed: null,
      sdk: [sdkLine('sdk:a', 1, { _tag: 'SessionStarted', sessionId: 'v-1' })],
    });
    assert.equal(connectOnly.latest, null);
    const prompted = await read(tracker, {
      legacySeed: null,
      sdk: [
        sdkLine('sdk:a', 1, { _tag: 'SessionStarted', sessionId: 'v-1' }),
        sdkLine('sdk:a', 2, { _tag: 'Consumed', ids: ['m'] }),
      ],
    });
    assert.equal(latestId(prompted), 'v-1');
    assert.equal(plan(prompted)._tag, 'Resume');
  }));

test('SDK: a gap in the incarnation carrying the counted SessionStarted gives Unknown', () =>
  withFolder(async (folder) => {
    const identity = await read(codexIdentityTracker(session('codex'), folder), {
      legacySeed: null,
      sdk: [
        sdkLine('sdk:a', 1, { _tag: 'SessionStarted', sessionId: 'v-1' }),
        sdkLine('sdk:a', 2, { _tag: 'Consumed', ids: ['m'] }),
        { incarnation: 'sdk:a', receivedAt: at(3), line: { _tag: 'Gap', lost: 1 } },
      ],
    });
    assert.equal(identity.lost, true);
    assert.deepEqual(plan(identity), { _tag: 'Unknown', code: 'harness_metadata_invalid' });
  }));

// ---- Codex ------------------------------------------------------------------------------------------------------

const taskStarted = (second: number) =>
  `${JSON.stringify({ timestamp: at(second), type: 'event_msg', payload: { type: 'task_started', turn_id: `t${second}` } })}\n`;

function codexStart(
  folder: SessionFolder,
  thread: string,
  second: number,
  source: 'startup' | 'resume' | 'clear',
  ptyProcessId = 1,
) {
  const rolloutPath = join(folder.directory, `rollout-${thread}.jsonl`);
  appendHookRecord(folder, {
    ptyProcessId,
    harness: 'codex',
    harnessSessionId: thread,
    nativeEvent: 'SessionStart',
    recordedAt: at(second),
    event: { source, transcript_path: rolloutPath },
  });
  return rolloutPath;
}

test('Codex: a SessionStart becomes identity only once its rollout has a task_started after it', () =>
  withFolder(async (folder) => {
    const tracker = codexIdentityTracker(session('codex'), folder);
    const rollout = codexStart(folder, 'thread-1', 1, 'startup');
    const unprompted = await read(tracker);
    assert.equal(unprompted.latest, null);
    assert.equal(plan(unprompted)._tag, 'Fresh');
    appendFileSync(rollout, taskStarted(4));
    const prompted = await read(tracker);
    assert.equal(latestId(prompted), 'thread-1');
    // The identity's time is the task_started's, not the SessionStart's.
    assert.equal(prompted.latest?.at, at(4));
    assert.equal(plan(prompted)._tag, 'Resume');
  }));

const taskComplete = (second: number) =>
  `${JSON.stringify({ timestamp: at(second), type: 'event_msg', payload: { type: 'task_complete', turn_id: `t${second}` } })}\n`;

test('Codex: a SessionStart run inside an open turn confirms its thread at the hook time', () =>
  withFolder(async (folder) => {
    // Codex 0.172 creates the rollout at the first prompt and runs SessionStart inside that turn (phase 04 capture).
    const tracker = codexIdentityTracker(session('codex'), folder);
    const rolloutPath = join(folder.directory, 'rollout-thread-1.jsonl');
    writeFileSync(rolloutPath, taskStarted(1));
    codexStart(folder, 'thread-1', 3, 'startup');
    const confirmed = await read(tracker);
    assert.equal(latestId(confirmed), 'thread-1');
    assert.equal(confirmed.latest?.at, at(3));
    assert.equal(confirmed.current, true);
    assert.equal(plan(confirmed)._tag, 'Resume');
  }));

test('Codex: a turn that ended before the SessionStart confirms nothing', () =>
  withFolder(async (folder) => {
    const tracker = codexIdentityTracker(session('codex'), folder);
    const rolloutPath = join(folder.directory, 'rollout-thread-1.jsonl');
    writeFileSync(rolloutPath, taskStarted(1) + taskComplete(2));
    codexStart(folder, 'thread-1', 3, 'startup');
    assert.equal((await read(tracker)).latest, null);
    appendFileSync(rolloutPath, taskStarted(5));
    assert.equal((await read(tracker)).latest?.at, at(5));
  }));

test('Codex: /clear plus one prompt, with the clear hook inside that turn, resumes the new thread', () =>
  withFolder(async (folder) => {
    // Codex 0.172: the clear SessionStart runs inside the new thread's first turn, after its task_started, so one
    // record carries both the reset and the new thread's confirmation (phase 04 capture).
    const tracker = codexIdentityTracker(session('codex'), folder);
    writeFileSync(join(folder.directory, 'rollout-thread-1.jsonl'), taskStarted(1));
    codexStart(folder, 'thread-1', 2, 'startup', 1);
    appendFileSync(join(folder.directory, 'rollout-thread-1.jsonl'), taskComplete(3));
    writeFileSync(join(folder.directory, 'rollout-thread-2.jsonl'), taskStarted(10));
    codexStart(folder, 'thread-2', 11, 'clear', 1);
    appendFileSync(join(folder.directory, 'rollout-thread-2.jsonl'), taskComplete(13));
    const identity = await read(tracker);
    assert.equal(latestId(identity), 'thread-2');
    assert.equal(identity.latest?.at, at(11));
    assert.equal(identity.resetSinceLatest, false);
    assert.equal(identity.current, true);
    assert.equal(plan(identity)._tag, 'Resume');
    // The turn (program status: done at 13) ends in the current conversation, so an idle pane shows waiting.
    assert.equal(identity.conversationSince, at(11));
    assert.ok(at(13) >= identity.conversationSince!);
    assert.equal(nativeValue(identity.conversationAt(at(13))!), 'thread-2');
    // Before the hook, the earlier turn belongs to the first thread.
    assert.equal(nativeValue(identity.conversationAt(at(3))!), 'thread-1');
  }));

test('Codex: a same-process /side SessionStart still changes nothing after a lazily confirmed thread', () =>
  withFolder(async (folder) => {
    const tracker = codexIdentityTracker(session('codex'), folder);
    writeFileSync(join(folder.directory, 'rollout-thread-1.jsonl'), taskStarted(1));
    codexStart(folder, 'thread-1', 2, 'startup', 1);
    codexStart(folder, 'side-1', 8, 'startup', 1);
    const forked = await read(tracker);
    assert.equal(latestId(forked), 'thread-1');
    assert.equal(forked.current, true);
    assert.equal(plan(forked)._tag, 'Resume');
  }));

test('Codex: /clear is a reset with no identity until the new thread takes a prompt', () =>
  withFolder(async (folder) => {
    const tracker = codexIdentityTracker(session('codex'), folder);
    appendFileSync(codexStart(folder, 'thread-1', 1, 'startup'), taskStarted(2));
    const next = codexStart(folder, 'thread-2', 5, 'clear');
    const reset = await read(tracker);
    assert.equal(latestId(reset), 'thread-1');
    assert.equal(reset.resetSinceLatest, true);
    assert.equal(plan(reset)._tag, 'Fresh');
    appendFileSync(next, taskStarted(6));
    const confirmed = await read(tracker);
    assert.equal(latestId(confirmed), 'thread-2');
    assert.equal(plan(confirmed)._tag, 'Resume');
  }));

test('Codex: a later process starting a different thread with no task_started yet is unresolved (Unknown)', () =>
  withFolder(async (folder) => {
    const tracker = codexIdentityTracker(session('codex'), folder);
    appendFileSync(codexStart(folder, 'thread-1', 1, 'startup', 1), taskStarted(2));
    codexStart(folder, 'thread-2', 5, 'startup', 2);
    const unresolved = await read(tracker);
    assert.equal(latestId(unresolved), 'thread-1');
    assert.equal(unresolved.current, false);
    assert.equal(unresolved.resetSinceLatest, false);
    assert.deepEqual(plan(unresolved), { _tag: 'Unknown', code: 'harness_metadata_invalid' });
  }));

test('Codex: a same-process SessionStart for another thread (a /side fork) leaves the identity current', () =>
  withFolder(async (folder) => {
    const tracker = codexIdentityTracker(session('codex'), folder);
    appendFileSync(codexStart(folder, 'thread-1', 1, 'startup', 1), taskStarted(2));
    codexStart(folder, 'side-1', 5, 'startup', 1);
    const forked = await read(tracker);
    assert.equal(latestId(forked), 'thread-1');
    assert.equal(forked.current, true);
    assert.equal(plan(forked)._tag, 'Resume');
  }));

test('Codex: after a resume in a later process, a /side fork in that process still changes nothing', () =>
  withFolder(async (folder) => {
    const tracker = codexIdentityTracker(session('codex'), folder);
    appendFileSync(codexStart(folder, 'thread-1', 1, 'startup', 1), taskStarted(2));
    codexStart(folder, 'thread-1', 10, 'resume', 2);
    codexStart(folder, 'side-1', 12, 'startup', 2);
    assert.equal(plan(await read(tracker))._tag, 'Resume');
  }));

test('Codex: a same-process clear is still a reset (Fresh)', () =>
  withFolder(async (folder) => {
    const tracker = codexIdentityTracker(session('codex'), folder);
    appendFileSync(codexStart(folder, 'thread-1', 1, 'startup', 1), taskStarted(2));
    codexStart(folder, 'thread-2', 5, 'clear', 1);
    assert.equal(plan(await read(tracker))._tag, 'Fresh');
  }));

test('Codex: resuming the same thread keeps it current', () =>
  withFolder(async (folder) => {
    const tracker = codexIdentityTracker(session('codex'), folder);
    appendFileSync(codexStart(folder, 'thread-1', 1, 'startup'), taskStarted(2));
    codexStart(folder, 'thread-1', 10, 'resume');
    const resumed = await read(tracker);
    assert.equal(latestId(resumed), 'thread-1');
    assert.equal(resumed.current, true);
  }));

// ---- Pi ---------------------------------------------------------------------------------------------------------

test('Pi: identity from agent_start; /new is a reset; the new ID counts only after agent_start', () =>
  withFolder(async (folder) => {
    const tracker = piIdentityTracker(session('pi'), folder);
    appendHookRecord(folder, {
      harness: 'pi',
      harnessSessionId: 'p-1',
      nativeEvent: 'agent_start',
      recordedAt: at(1),
    });
    appendHookRecord(folder, {
      harness: 'pi',
      harnessSessionId: 'p-1',
      nativeEvent: 'agent_end',
      recordedAt: at(2),
    });
    assert.equal(plan(await read(tracker))._tag, 'Resume');
    appendHookRecord(folder, {
      harness: 'pi',
      harnessSessionId: 'p-2',
      nativeEvent: 'session_start',
      recordedAt: at(5),
      event: {
        nativeEvent: 'session_start',
        reason: 'new',
        previousSessionFile: '/sessions/p-1.jsonl',
      },
    });
    const reset = await read(tracker);
    assert.equal(latestId(reset), 'p-1');
    assert.equal(reset.resetSinceLatest, true);
    assert.equal(plan(reset)._tag, 'Fresh');
    appendHookRecord(folder, {
      harness: 'pi',
      harnessSessionId: 'p-2',
      nativeEvent: 'agent_start',
      recordedAt: at(8),
    });
    const confirmed = await read(tracker);
    assert.equal(latestId(confirmed), 'p-2');
    assert.equal(plan(confirmed)._tag, 'Resume');
    assert.equal(confirmed.lost, false);
  }));
