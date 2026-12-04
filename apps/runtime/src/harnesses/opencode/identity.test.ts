/**
 * OpenCode identity (program design §4.8) and the ledger reader it shares with the observer (§4.6), over captured
 * plugin ledgers installed in a temporary session folder. Records labelled synthetic are hand-built.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect } from 'effect';

import {
  appendHookRecord,
  installFixtureLedger,
  temporarySessionFolder,
} from '../capture-fixtures.js';
import type { IdentityInput } from '../contract.js';
import type { AgentSessionHarnessJsonlRecord, SessionFolder } from '../ledger.js';
import { nativeValue } from '../native-ref.js';
import { openCodeIdentityTracker } from './identity.js';
import { readOpenCodeLedger } from './ledger.js';

const session = { id: 1, harness: 'opencode' as const, cwd: '/capture' };
const noInput: IdentityInput = { legacySeed: null, sdk: [] };

function withFolder<T>(run: (folder: SessionFolder) => T): T {
  const { folder, cleanup } = temporarySessionFolder();
  try {
    return run(folder);
  } finally {
    cleanup();
  }
}

function read(folder: SessionFolder, input: IdentityInput = noInput) {
  const tracker = openCodeIdentityTracker(session, folder);
  Effect.runSync(tracker.poll);
  return tracker.read(input);
}

const changes = (folder: SessionFolder) => {
  const identity = read(folder);
  return ['2026-11-30T22:59:30.000Z', '2026-11-30T22:59:40.000Z', '2026-11-30T22:59:50.000Z'].map(
    (at) => {
      const native = identity.conversationAt(at);
      return native === null ? null : nativeValue(native);
    },
  );
};

test('identity is the root session of the latest execution; children are never identity', () =>
  withFolder((folder) => {
    installFixtureLedger(folder, 'opencode', 'subagent');
    const identity = read(folder);
    assert.equal(
      identity.latest && nativeValue(identity.latest.native),
      'ses_dc287a134ffe7w4LjNiKLi47r0',
    );
    assert.equal(identity.latest?.at, '2026-12-03T19:53:48.564Z');
    assert.equal(identity.current, true);
  }));

test('wake-up executions collapse into the conversation they continue', () =>
  withFolder((folder) => {
    installFixtureLedger(folder, 'opencode', 'background-shell');
    const identity = read(folder);
    assert.equal(identity.latest?.at, '2026-12-03T19:54:40.857Z');
    assert.equal(identity.conversationSince, '2026-12-03T19:54:40.857Z');
  }));

test('switching sessions shows up as the next root execution with another ID; no reset', () =>
  withFolder((folder) => {
    installFixtureLedger(folder, 'opencode', 'undo-commit');
    assert.deepEqual(changes(folder), [
      'ses_dd150d2d4ffe47J3UGSckq5j0X',
      'ses_dd1509104ffeBuV12GFnGWFpVp',
      'ses_dd150d2d4ffe47J3UGSckq5j0X',
    ]);
    assert.equal(read(folder).resetSinceLatest, false);
  }));

test('a legacy seed is the identity until a 2.x execution is recorded', () =>
  withFolder((folder) => {
    const seeded = read(folder, { legacySeed: 'ses_legacy', sdk: [] });
    assert.equal(seeded.latest && nativeValue(seeded.latest.native), 'ses_legacy');
    installFixtureLedger(folder, 'opencode', 'plain');
    const later = read(folder, { legacySeed: 'ses_legacy', sdk: [] });
    assert.equal(
      later.latest && nativeValue(later.latest.native),
      'ses_dd14a3edbffeg7GdDNH7piQW1v',
    );
  }));

test('synthetic 1.x-shaped records contribute nothing', () =>
  withFolder((folder) => {
    // 1.x `session.created` carried `info`, not `data.sessionID`/`data.parentID`; its other names do not overlap.
    appendHookRecord(folder, {
      harness: 'opencode',
      harnessSessionId: 'ses_v1',
      nativeEvent: 'session.created',
      recordedAt: '2026-01-01T00:00:00.000Z',
      event: { type: 'session.created', properties: { info: { id: 'ses_v1' } } },
    });
    appendHookRecord(folder, {
      harness: 'opencode',
      harnessSessionId: 'ses_v1',
      nativeEvent: 'session.idle',
      recordedAt: '2026-01-01T00:00:01.000Z',
      event: { type: 'session.idle', properties: { sessionID: 'ses_v1' } },
    });
    assert.equal(read(folder).latest, null);
  }));

const record = (
  harnessSessionId: string,
  nativeEvent: string,
  recordedAt: string,
  data: unknown,
  ptyProcessId: number | null = 1,
): AgentSessionHarnessJsonlRecord => ({
  schemaVersion: 1,
  recordedAt,
  agentSessionId: 1,
  harnessSessionId,
  ptyProcessId,
  sdkExecutionId: null,
  harness: 'opencode',
  nativeEvent,
  event: { type: nativeEvent, data },
});

test('synthetic: the ledger reader keeps root facts with their incarnation and drops malformed ones', () => {
  const ledger = readOpenCodeLedger([
    record('ses_root', 'session.created', '2026-01-01T00:00:00.000Z', { sessionID: 'ses_root' }),
    record('ses_child', 'session.created', '2026-01-01T00:00:01.000Z', {
      sessionID: 'ses_child',
      parentID: 'ses_root',
    }),
    record('ses_root', 'session.execution.started', '2026-01-01T00:00:02.000Z', {
      sessionID: 'ses_root',
    }),
    record('ses_child', 'session.execution.succeeded', '2026-01-01T00:00:03.000Z', {
      sessionID: 'ses_child',
    }),
    record('ses_root', 'experimental.job.updated', '2026-01-01T00:00:04.000Z', {
      info: { id: 'job_1', status: 'running', sessionID: 'ses_child' },
    }),
    record(
      'ses_root',
      'session.execution.failed',
      '2026-01-01T00:00:05.000Z',
      { sessionID: 'ses_root' },
      2,
    ),
    record('ses_root', 'session.execution.succeeded', '2026-01-01T00:00:06.000Z', {}),
    record('ses_root', 'experimental.job.updated', '2026-01-01T00:00:07.000Z', {
      info: { id: 'job_2' },
    }),
  ]);
  assert.deepEqual([...ledger.children], ['ses_child']);
  assert.deepEqual(ledger.executionStarts, [
    { at: '2026-01-01T00:00:02.000Z', incarnation: 'pty:1', sessionId: 'ses_root' },
  ]);
  assert.deepEqual(ledger.outcomes, [
    { at: '2026-01-01T00:00:05.000Z', incarnation: 'pty:2', sessionId: 'ses_root', kind: 'failed' },
  ]);
  assert.deepEqual(ledger.jobUpdates, [
    {
      at: '2026-01-01T00:00:04.000Z',
      incarnation: 'pty:1',
      sessionId: 'ses_root',
      jobId: 'job_1',
      status: 'running',
    },
  ]);
});
