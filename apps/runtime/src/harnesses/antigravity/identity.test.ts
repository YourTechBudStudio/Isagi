/**
 * The identity record (program design §3.5, §4.3) over real files: captured agy 1.5.20 logs written into a temporary
 * session folder's `agy.log`, the runtime clock pinned with `TestClock`, and the shared resume decision applied to
 * what the tracker reads.
 */
import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';
import { TestClock } from 'effect/testing';

import { makeLogCapture } from '../../../test/test-support.js';
import { fixturesDirectory, temporarySessionFolder } from '../capture-fixtures.js';
import type { GroupedSdkLine, IdentityInput, IdentityRead, IdentityTracker } from '../contract.js';
import { sdkIncarnation } from '../incarnation.js';
import type { SessionFolder } from '../ledger.js';
import { nativeValue } from '../native-ref.js';
import { decideResumePlan } from '../observation/resume.js';
import { sdkForward } from '../sdk-forward.js';
import {
  antigravityIdentityTracker,
  encodeIdentityRecordLine,
  parseIdentityRecordLine,
  streamingConversationId,
} from './identity.js';
import { agyIdentityRecordPath, agyLogPath } from './paths.js';

const alpha = '0c5587cf-81fd-42ee-8037-779266a9db13';
const gamma = 'ffab981b-af41-4175-82e8-464f3c4b7d9e';
const eta = '4c01cfab-3f25-48a1-9495-653752434e8f';
const theta = '02dc31c8-0441-4235-a236-1b2ace602585';

const session = { id: 1, harness: 'antigravity' as const, cwd: '/work' };
const noInput: IdentityInput = { legacySeed: null, sdk: [] };
const at = (second: number) => Date.UTC(2026, 10, 30, 22, 0, second);
const iso = (second: number) => new Date(at(second)).toISOString();

const capturedLog = (name: string) =>
  readFileSync(join(fixturesDirectory('antigravity'), 'identity', `${name}.agy.log`), 'utf8');
const logLines = (name: string) => capturedLog(name).split('\n').filter(Boolean);
/** The first `count` lines of a captured log, as agy would have written them so far. */
const logPrefix = (name: string, count: number) => `${logLines(name).slice(0, count).join('\n')}\n`;

const withFolder = async (run: (folder: SessionFolder) => Promise<void>) => {
  const { folder, cleanup } = temporarySessionFolder();
  try {
    await run(folder);
  } finally {
    cleanup();
  }
};

/** One poll at a pinned runtime time, then the read. */
async function pollAt(tracker: IdentityTracker, second: number, input: IdentityInput = noInput) {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(at(second));
      return yield* tracker.poll;
    }).pipe(Effect.provide(TestClock.layer())),
  );
  return { ...result, read: tracker.read(input) };
}

const plan = (identity: IdentityRead) =>
  decideResumePlan({ marker: { status: 'valid', version: 2 }, identity });
const latestId = (identity: IdentityRead) =>
  identity.latest === null ? null : nativeValue(identity.latest.native);
const conversationAt = (identity: IdentityRead, second: number) => {
  const native = identity.conversationAt(iso(second));
  return native === null ? null : nativeValue(native);
};
const recordLines = (folder: SessionFolder) =>
  existsSync(agyIdentityRecordPath(folder))
    ? readFileSync(agyIdentityRecordPath(folder), 'utf8').split('\n').filter(Boolean)
    : [];
/** agy rewrites its log in place: same inode, new content. */
const rewriteLog = (folder: SessionFolder, content: string) =>
  writeFileSync(agyLogPath(folder), content);

test('streamingConversationId matches only Streaming lines, glog prefix or not', () => {
  const matched = ['A1-fresh', 'A2-resume', 'A3b-random-prompt', 'B1-new-trunc-esc'].flatMap(
    (name) =>
      logLines(name).flatMap((line) => {
        const id = streamingConversationId(line);
        return id === null ? [] : [id];
      }),
  );
  assert.deepEqual(matched, [alpha, gamma, alpha, alpha, eta, theta]);
  // The fixtures keep other conversation-bearing lines, which name a conversation but switch nothing.
  const others = logLines('A1-fresh').filter(
    (line) => line.includes(alpha) && !line.includes('Streaming'),
  );
  assert.ok(others.some((line) => line.includes('Forwarding user message to conversation')));
  assert.ok(others.some((line) => line.includes('Created conversation')));
  assert.ok(others.some((line) => line.includes('trajectory_id:')));
  assert.ok(logLines('A2-resume').some((line) => line.includes('Resuming conversation')));
  assert.ok(
    logLines('A3b-random-prompt').some((line) => line.includes('ignoring --conversation flag')),
  );
  assert.equal(streamingConversationId('x] Streaming conversation ' + alpha.toUpperCase()), null);
  assert.equal(streamingConversationId(`anything] Streaming conversation ${alpha}  `), alpha);
});

test('fresh launch with no prompt: nothing recorded, Fresh', () =>
  withFolder(async (folder) => {
    const tracker = antigravityIdentityTracker(session, folder);
    const missing = await pollAt(tracker, 1);
    assert.equal(missing.read.latest, null);
    assert.deepEqual(missing.unreadable, []);
    assert.equal(plan(missing.read)._tag, 'Fresh');
    // Startup lines only (before the first prompt's Starting/Created/Streaming).
    rewriteLog(folder, logPrefix('A1-fresh', 1));
    const started = await pollAt(tracker, 2);
    assert.equal(started.read.latest, null);
    assert.equal(plan(started.read)._tag, 'Fresh');
    assert.equal(existsSync(agyIdentityRecordPath(folder)), false);
  }));

test('first prompt, /clear and /resume: only Streaming lines are copied, each stamped with the runtime clock', () =>
  withFolder(async (folder) => {
    const tracker = antigravityIdentityTracker(session, folder);
    rewriteLog(folder, logPrefix('A1-fresh', 12));
    const first = await pollAt(tracker, 5);
    assert.equal(first.changed, true);
    assert.equal(latestId(first.read), alpha);
    assert.equal(first.read.current, true);
    assert.equal(plan(first.read)._tag, 'Resume');

    rewriteLog(folder, logPrefix('A1-fresh', 22));
    const cleared = await pollAt(tracker, 12);
    assert.equal(latestId(cleared.read), gamma);

    rewriteLog(folder, capturedLog('A1-fresh'));
    const resumed = await pollAt(tracker, 23);
    assert.equal(latestId(resumed.read), alpha);
    assert.equal(conversationAt(resumed.read, 11), alpha);
    assert.equal(conversationAt(resumed.read, 20), gamma);
    assert.equal(conversationAt(resumed.read, 4), null);

    const record = recordLines(folder).map((text) => parseIdentityRecordLine(text));
    assert.deepEqual(
      record.map((entry) => [entry?.id, entry?.recordedAt]),
      [
        [alpha, iso(5)],
        [gamma, iso(12)],
        [alpha, iso(23)],
      ],
    );
    // Verbatim glog lines in Isagi's envelope; nothing else from the log.
    for (const text of recordLines(folder)) {
      const parsed = JSON.parse(text) as { schemaVersion: number; line: string };
      assert.equal(parsed.schemaVersion, 1);
      assert.match(
        parsed.line,
        /^I1130 [\d:.]+ +\d+ conversation_manager\.go:1282\] Streaming conversation /,
      );
    }
    assert.equal(statSync(agyIdentityRecordPath(folder)).mode & 0o777, 0o600);

    const again = await pollAt(tracker, 30);
    assert.equal(again.changed, false);
    assert.equal(recordLines(folder).length, 3);
  }));

test('a resume relaunch: the old log is recorded first, then agy truncates in place and the repeat adds nothing', () =>
  withFolder(async (folder) => {
    // Shorter than before: A1's log (6.8 KB) rewritten in place with A2's (4.7 KB), Streaming in its first lines.
    rewriteLog(folder, capturedLog('A1-fresh'));
    const cached = antigravityIdentityTracker(session, folder);
    await pollAt(cached, 30);
    const before = recordLines(folder).length;
    rewriteLog(folder, logPrefix('A2-resume', 3));
    await pollAt(cached, 40);
    assert.equal(recordLines(folder).length, before, 'no Streaming line yet in the new log');
    rewriteLog(folder, capturedLog('A2-resume'));
    const relaunched = await pollAt(cached, 41);
    assert.equal(recordLines(folder).length, before + 1);
    assert.equal(latestId(relaunched.read), alpha);
    assert.equal(plan(relaunched.read)._tag, 'Resume');
    // The repeat of the same conversation collapses into the conversation it continues.
    assert.equal(relaunched.read.conversationSince, iso(30));
  }));

test('a relaunch whose log regrows past the previous size still records the Streaming line in its new prefix', () =>
  withFolder(async (folder) => {
    rewriteLog(folder, capturedLog('A3b-random-prompt'));
    const tracker = antigravityIdentityTracker(session, folder);
    const first = await pollAt(tracker, 1);
    assert.equal(latestId(first.read), eta);
    const oldSize = statSync(agyLogPath(folder)).size;
    rewriteLog(folder, capturedLog('B1-new-trunc-esc'));
    assert.ok(statSync(agyLogPath(folder)).size > oldSize);
    const streamingOffset = capturedLog('B1-new-trunc-esc').indexOf('Streaming conversation');
    assert.ok(streamingOffset < oldSize, 'the new Streaming line lies inside the old size');
    const regrown = await pollAt(tracker, 2);
    assert.equal(latestId(regrown.read), theta);
    assert.deepEqual(
      recordLines(folder).map((text) => parseIdentityRecordLine(text)?.id),
      [eta, theta],
    );
  }));

test('a launch with a conversation agy does not have: no switch until the first prompt streams a new one', () =>
  withFolder(async (folder) => {
    rewriteLog(folder, capturedLog('A1-fresh'));
    const tracker = antigravityIdentityTracker(session, folder);
    await pollAt(tracker, 1);
    rewriteLog(folder, logPrefix('A3b-random-prompt', 7));
    const beforePrompt = await pollAt(tracker, 2);
    assert.equal(latestId(beforePrompt.read), alpha);
    rewriteLog(folder, capturedLog('A3b-random-prompt'));
    const prompted = await pollAt(tracker, 3);
    assert.equal(latestId(prompted.read), eta);
  }));

test('two trackers on one folder: duplicate lines in the record count once', () =>
  withFolder(async (folder) => {
    rewriteLog(folder, logPrefix('A1-fresh', 12));
    const cached = antigravityIdentityTracker(session, folder);
    const fresh = antigravityIdentityTracker(session, folder);
    await pollAt(cached, 1);
    await pollAt(fresh, 2);
    assert.equal(recordLines(folder).length, 1, 'the second tracker read the line from the record');
    // Concurrent appends of the same line (both read the record before either wrote).
    const line = logLines('A1-fresh')[5] ?? '';
    appendFileSync(agyIdentityRecordPath(folder), encodeIdentityRecordLine(iso(3), line));
    const cachedRead = await pollAt(cached, 4);
    const freshRead = await pollAt(fresh, 4);
    assert.equal(recordLines(folder).length, 2);
    for (const read of [cachedRead.read, freshRead.read]) {
      assert.equal(latestId(read), alpha);
      assert.equal(read.latest?.at, iso(1));
    }
  }));

test('malformed record lines are skipped', () =>
  withFolder(async (folder) => {
    const line = logLines('A1-fresh')[5] ?? '';
    writeFileSync(
      agyIdentityRecordPath(folder),
      [
        'not json',
        JSON.stringify({ schemaVersion: 2, recordedAt: iso(1), line }),
        JSON.stringify({ schemaVersion: 1, recordedAt: 'yesterday', line }),
        JSON.stringify({ schemaVersion: 1, recordedAt: iso(1), line: 'Forwarding user message' }),
        JSON.stringify({ schemaVersion: 1, recordedAt: iso(2), line: 42 }),
        '[]',
        encodeIdentityRecordLine(iso(3), line).trimEnd(),
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    const tracker = antigravityIdentityTracker(session, folder);
    const read = await pollAt(tracker, 4);
    assert.equal(latestId(read.read), alpha);
    assert.equal(read.read.latest?.at, iso(3));
    assert.deepEqual(read.unreadable, []);
  }));

for (const shape of ['symlink', 'directory'] as const) {
  test(`a record path that is a ${shape} is unreadable and nothing is appended until it is repaired`, () =>
    withFolder(async (folder) => {
      const recordPath = agyIdentityRecordPath(folder);
      const elsewhere = join(folder.directory, 'elsewhere.jsonl');
      if (shape === 'symlink') {
        writeFileSync(elsewhere, '');
        symlinkSync(elsewhere, recordPath);
      } else {
        mkdirSync(recordPath);
      }
      rewriteLog(folder, logPrefix('A1-fresh', 12));
      const tracker = antigravityIdentityTracker(session, folder);
      const broken = await pollAt(tracker, 1);
      assert.deepEqual(broken.unreadable, [recordPath]);
      assert.equal(broken.read.latest, null);
      assert.deepEqual(plan(broken.read), { _tag: 'Unknown', code: 'harness_metadata_invalid' });
      if (shape === 'symlink') assert.equal(readFileSync(elsewhere, 'utf8'), '');
      rmSync(recordPath, { recursive: true });
      const repaired = await pollAt(tracker, 2);
      assert.deepEqual(repaired.unreadable, []);
      assert.equal(latestId(repaired.read), alpha);
      assert.equal(plan(repaired.read)._tag, 'Resume');
    }));
}

test('a failed append keeps its lines pending, reads as Unknown, and is retried after agy wiped its log', () =>
  withFolder(async (folder) => {
    const logs = makeLogCapture();
    const recordPath = agyIdentityRecordPath(folder);
    writeFileSync(recordPath, '', { mode: 0o400 });
    rewriteLog(folder, logPrefix('A1-fresh', 12));
    const tracker = antigravityIdentityTracker(session, folder);
    const pollLogged = (second: number) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(at(second));
          return yield* tracker.poll;
        }).pipe(Effect.provide(TestClock.layer()), Effect.provide(logs.layer)),
      );
    const failing = await pollLogged(1);
    assert.deepEqual(failing.unreadable, [recordPath]);
    assert.deepEqual(plan(tracker.read(noInput)), {
      _tag: 'Unknown',
      code: 'harness_metadata_invalid',
    });
    // agy relaunched and wiped its log; the copied line exists only in `pending` now.
    rewriteLog(folder, logPrefix('A1-fresh', 1));
    await pollLogged(2);
    assert.equal(
      logs.lines.filter(
        (line) => line.message === 'Antigravity identity record could not be appended',
      ).length,
      1,
      'one warning per failure run',
    );
    chmodSync(recordPath, 0o600);
    const repaired = await pollLogged(3);
    assert.deepEqual(repaired.unreadable, []);
    assert.equal(latestId(tracker.read(noInput)), alpha);
    assert.equal(tracker.read(noInput).latest?.at, iso(3));
    assert.equal(plan(tracker.read(noInput))._tag, 'Resume');
  }));

test('an agy.log that is a symlink is unreadable; what is recorded stays, but resume is Unknown', () =>
  withFolder(async (folder) => {
    rewriteLog(folder, logPrefix('A1-fresh', 12));
    const tracker = antigravityIdentityTracker(session, folder);
    await pollAt(tracker, 1);
    const target = join(folder.directory, 'real.log');
    writeFileSync(target, capturedLog('A1-fresh'));
    rmSync(agyLogPath(folder));
    symlinkSync(target, agyLogPath(folder));
    const linked = await pollAt(tracker, 2);
    assert.deepEqual(linked.unreadable, [agyLogPath(folder)]);
    assert.equal(latestId(linked.read), alpha);
    assert.equal(recordLines(folder).length, 1, 'nothing read through the link');
    assert.deepEqual(plan(linked.read), { _tag: 'Unknown', code: 'harness_metadata_invalid' });
  }));

test('resume plan over the tracker: Fresh, Resume, Unknown while appends fail, Resume after the log is emptied', () =>
  withFolder(async (folder) => {
    const tracker = antigravityIdentityTracker(session, folder);
    assert.equal(plan((await pollAt(tracker, 1)).read)._tag, 'Fresh');
    rewriteLog(folder, logPrefix('A1-fresh', 12));
    const resumable = plan((await pollAt(tracker, 2)).read);
    assert.equal(resumable._tag === 'Resume' ? nativeValue(resumable.native) : null, alpha);
    chmodSync(agyIdentityRecordPath(folder), 0o400);
    rewriteLog(folder, logPrefix('A1-fresh', 22));
    assert.deepEqual(plan((await pollAt(tracker, 3)).read), {
      _tag: 'Unknown',
      code: 'harness_metadata_invalid',
    });
    chmodSync(agyIdentityRecordPath(folder), 0o600);
    assert.equal(latestId((await pollAt(tracker, 4)).read), gamma);
    // A launch's fresh tracker after agy emptied its log still resumes from the record.
    rewriteLog(folder, '');
    const fresh = antigravityIdentityTracker(session, folder);
    const relaunch = plan((await pollAt(fresh, 5)).read);
    assert.equal(relaunch._tag === 'Resume' ? nativeValue(relaunch.native) : null, gamma);
  }));

const sdkLine = (second: number, event: unknown): GroupedSdkLine => ({
  incarnation: sdkIncarnation('voice-1'),
  receivedAt: iso(second),
  line: { _tag: 'Event', event },
});
/** A Voice session's recorded start of `id` and its first prompt (`Consumed`). */
const voiceTurn = (id: string, second: number) => [
  sdkLine(second, { _tag: 'SessionStarted', sessionId: id }),
  sdkLine(second, { _tag: 'Consumed' }),
];
const resumed = (identity: IdentityRead) => {
  const decided = plan(identity);
  return decided._tag === 'Resume' ? nativeValue(decided.native) : decided._tag;
};

test('handoff Voice to Terminal: a Voice conversation with a turn is the one the terminal resumes', () =>
  withFolder(async (folder) => {
    const tracker = antigravityIdentityTracker(session, folder);
    const read = (await pollAt(tracker, 1, { legacySeed: null, sdk: voiceTurn(alpha, 1) })).read;
    assert.equal(resumed(read), alpha);
    // A Voice session that started but never took a prompt is no identity.
    const unused = [sdkLine(1, { _tag: 'SessionStarted', sessionId: alpha })];
    assert.equal(resumed(tracker.read({ legacySeed: null, sdk: unused })), 'Fresh');
  }));

test('handoff Terminal to Voice: the terminal conversation is resumed, and the Voice worker attaches to it', () =>
  withFolder(async (folder) => {
    const tracker = antigravityIdentityTracker(session, folder);
    rewriteLog(folder, logPrefix('A1-fresh', 12));
    const read = (await pollAt(tracker, 2)).read;
    const decided = plan(read);
    assert.equal(decided._tag === 'Resume' ? nativeValue(decided.native) : null, alpha);
    assert.ok(decided._tag === 'Resume');
    assert.deepEqual(sdkForward(decided), { session: { sessionId: alpha } });
    // Back to the terminal after a Voice turn in a new conversation: the later one wins.
    const back = tracker.read({ legacySeed: null, sdk: voiceTurn(gamma, 30) });
    assert.equal(resumed(back), gamma);
  }));
