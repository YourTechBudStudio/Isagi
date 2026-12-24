import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import test from 'node:test';

import { Effect, Layer, Schema, type Scope } from 'effect';

import type { PtyStreamOutputMessageSet } from '@isagi/shared/contracts';

import { CliAccessNone } from '../../cli-access/testing.js';
import type { InternalEvent } from '../../platform/events/index.js';
import { publishOnlyRecordingEventBus } from '../../platform/events/testing.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { UserShell } from '../../platform/process/index.js';
import { NodePtyBackend } from '../adapters/node-pty.js';
import { PtyBackendCatalog } from '../backend.js';
import { PtyForegroundState } from '../foreground-state.js';
import { programStatusLineSchema, type ProgramStatusLine } from '../index.js';
import { LaunchEnvironment } from '../launch-environment.js';
import { PtyRepository } from '../repository.js';
import { PtyService } from '../service.js';
import { fakeBackendCatalog, ptyTestRuntimeConfig } from '../testing.js';

// The generic OSC 7501 capability end to end, under the real node-pty backend: the support query is answered,
// reports are recorded raw with the runtime's receipt time and left in the output, input is never recorded, and a
// conditional write refuses once the capture has moved on.

const ESC = '\x1b';
const BEL = '\x07';
const support = `${ESC}]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth${BEL}`;

// Asks the support query, prints the reply, reports two states around plain text, then echoes each input chunk as
// JSON until it reads `q`. Raw mode keeps the TTY from echoing input or the reply back as output.
const reporterScript = `
process.stdin.setRawMode(true);
let reply = '';
let replied = false;
process.stdin.on('data', (chunk) => {
  const text = chunk.toString('latin1');
  if (!replied) {
    reply += text;
    if (!reply.endsWith('\\x07')) return;
    replied = true;
    process.stdout.write('reply:' + JSON.stringify(reply) + '\\r\\n');
    process.stdout.write('\\x1b]7501;state=idle:app=probe\\x07plain\\x1b]7501;state=working\\x1b\\\\done\\r\\n');
    return;
  }
  process.stdout.write('got:' + JSON.stringify(text) + '\\r\\n');
  if (text.includes('q')) process.exit(0);
});
process.stdout.write('\\x1b]7501;?\\x07');
`;

const envScript = `process.stdout.write('env:' + JSON.stringify(process.env.PTY_TEST_REMOVED ?? null) + '\\n');`;

function testUserShell(baseline: NodeJS.ProcessEnv): UserShell['Service'] {
  return {
    environment: {
      _tag: 'Available' as const,
      values: {
        HOME: process.env.HOME ?? '/tmp',
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ...baseline,
      },
    },
    run: () => Effect.die('PTY program-status tests do not run user-shell commands.'),
  };
}

const realNodePtyCatalog = Layer.effect(
  PtyBackendCatalog,
  Effect.gen(function* () {
    const nodePty = yield* NodePtyBackend;
    return fakeBackendCatalog({ nodePty });
  }),
).pipe(Layer.provide(NodePtyBackend.layer));

async function withService<A>(
  body: (input: {
    readonly dataRoot: string;
    readonly events: readonly InternalEvent[];
  }) => Effect.Effect<A, unknown, PtyService | Scope.Scope>,
  baseline: NodeJS.ProcessEnv = {},
): Promise<A> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-pty-program-status-'));
  const bus = publishOnlyRecordingEventBus('the PTY service does not subscribe');
  const directory = Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot));
  const database = RuntimeDatabase.layer.pipe(Layer.provide(directory));
  const persistence = Layer.mergeAll(
    directory,
    database,
    PtyRepository.layer.pipe(Layer.provide(database)),
  );
  const userShell = Layer.succeed(UserShell, testUserShell(baseline));
  const layer = PtyService.layerNoDeps.pipe(
    Layer.provide([
      realNodePtyCatalog,
      LaunchEnvironment.layerNoDeps.pipe(Layer.provide([CliAccessNone, userShell])),
      PtyForegroundState.layer,
      ptyTestRuntimeConfig('light'),
      bus.layer,
      userShell,
    ]),
    Layer.provide(persistence),
  );
  try {
    return await Effect.runPromise(
      body({ dataRoot, events: bus.events }).pipe(Effect.scoped, Effect.provide(layer)),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
}

function reporterLaunch(recordPath: string) {
  return {
    command: process.execPath,
    args: ['-e', reporterScript],
    cwd: process.cwd(),
    launchMode: 'direct' as const,
    programStatus: { recordPath },
  };
}

function readText(path: string | null) {
  assert.ok(path);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

function recordLines(path: string): ProgramStatusLine[] {
  return readText(path)
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => Schema.decodeUnknownSync(programStatusLineSchema)(JSON.parse(line)));
}

const waitUntil = Effect.fnUntraced(function* (label: string, done: () => boolean) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (done()) return;
    yield* Effect.sleep('20 millis');
  }
  assert.fail(`timed out waiting for ${label}`);
});

function liveOutput(messages: readonly PtyStreamOutputMessageSet[]) {
  return messages.flatMap((message) => (message.type === 'output' ? [message.data] : [])).join('');
}

test('the support query is answered and reports are recorded raw, left in the output, and published', () =>
  withService(({ dataRoot, events }) =>
    Effect.gen(function* () {
      const pty = yield* PtyService;
      const recordPath = join(dataRoot, 'program-status.jsonl');
      const before = new Date().toISOString();
      const launched = yield* pty.launch(reporterLaunch(recordPath));
      yield* waitUntil('both reports', () => recordLines(recordPath).length === 2);
      const log = readText(launched.logPath);
      assert.ok(
        log.includes(`reply:${JSON.stringify(support)}`),
        'the program read the fixed reply',
      );
      // Reports are observed, never stripped: the log carries them byte for byte.
      assert.ok(
        log.includes(
          `${ESC}]7501;state=idle:app=probe${BEL}plain${ESC}]7501;state=working${ESC}\\done`,
        ),
      );
      assert.equal(log.includes(`${ESC}]7501;?`), false, 'the answered query leaves the log');

      const lines = recordLines(recordPath);
      assert.deepEqual(
        lines.map((line) => ('report' in line ? line.report : null)),
        ['state=idle:app=probe', 'state=working'],
      );
      for (const line of lines) {
        assert.equal(line.ptyProcessId, launched.ptyProcessId);
        assert.ok(line.receivedAt >= before);
      }
      yield* waitUntil(
        'the recorded events',
        () => events.filter((event) => event.type === 'pty_program_status_recorded').length === 2,
      );
      const snapshot = yield* pty.programStatusSnapshot({ ptyProcessId: launched.ptyProcessId });
      assert.equal(snapshot?.version, 2);
      assert.equal(snapshot?.pendingLoss, 0);
      assert.equal(snapshot?.durableBytes, readText(recordPath).length);

      // Input reaches the program on both paths and is never recorded.
      const messages: PtyStreamOutputMessageSet[] = [];
      const attachment = yield* pty.attach({
        ptyProcessId: launched.ptyProcessId,
        mode: 'interactive',
        send: (message) => messages.push(message),
      });
      yield* pty.write({
        ptyProcessId: launched.ptyProcessId,
        attachmentId: attachment.attachmentId,
        data: 'a',
      });
      // Wait for each input separately so the PTY byte stream does not coalesce 'a' and 'b' into one chunk.
      yield* waitUntil('first input echoed', () => liveOutput(messages).includes('got:"a"'));
      yield* pty.writeInput({ ptyProcessId: launched.ptyProcessId, data: 'b' });
      yield* waitUntil('second input echoed', () => liveOutput(messages).includes('got:"b"'));
      assert.equal(recordLines(recordPath).length, 2);
      yield* pty.writeInput({ ptyProcessId: launched.ptyProcessId, data: 'q' });
    }),
  ));

test('an unwritable record path still lets input through and publishes the capture failure', () =>
  withService(({ dataRoot, events }) =>
    Effect.gen(function* () {
      const pty = yield* PtyService;
      const recordPath = join(dataRoot, 'missing-directory', 'program-status.jsonl');
      const launched = yield* pty.launch(reporterLaunch(recordPath));
      yield* waitUntil(
        'both capture failures',
        () =>
          events.filter((event) => event.type === 'pty_program_status_capture_failed').length === 2,
      );
      const failure = events.find((event) => event.type === 'pty_program_status_capture_failed');
      assert.ok(failure?.type === 'pty_program_status_capture_failed');
      assert.equal(failure.ptyProcessId, launched.ptyProcessId);
      const snapshot = yield* pty.programStatusSnapshot({ ptyProcessId: launched.ptyProcessId });
      assert.equal(snapshot?.pendingLoss, 2);
      assert.equal(existsSync(recordPath), false);

      yield* pty.writeInput({ ptyProcessId: launched.ptyProcessId, data: 'x' });
      yield* waitUntil('the input echoed', () => readText(launched.logPath).includes('got:"x"'));
      yield* pty.writeInput({ ptyProcessId: launched.ptyProcessId, data: 'q' });
    }),
  ));

test('a conditional write on a stale snapshot is refused as capture_advanced and writes nothing', () =>
  withService(({ dataRoot }) =>
    Effect.gen(function* () {
      const pty = yield* PtyService;
      const recordPath = join(dataRoot, 'program-status.jsonl');
      const launched = yield* pty.launch(reporterLaunch(recordPath));
      const stale = yield* pty.programStatusSnapshot({ ptyProcessId: launched.ptyProcessId });
      assert.equal(stale?.version, 0);
      assert.ok(stale);
      yield* waitUntil('both reports', () => recordLines(recordPath).length === 2);

      const refused = yield* pty
        .writeInput({ ptyProcessId: launched.ptyProcessId, data: 'z', ifCaptureAt: stale })
        .pipe(Effect.flip);
      assert.equal(refused._tag, 'PtyWriteError');
      assert.equal(refused._tag === 'PtyWriteError' ? refused.reason : null, 'capture_advanced');

      const current = yield* pty.programStatusSnapshot({ ptyProcessId: launched.ptyProcessId });
      assert.ok(current);
      yield* pty.writeInput({
        ptyProcessId: launched.ptyProcessId,
        data: 'y',
        ifCaptureAt: current,
      });
      yield* waitUntil('the accepted input echoed', () =>
        readText(launched.logPath).includes('got:"y"'),
      );
      assert.equal(
        readText(launched.logPath).includes('got:"z"'),
        false,
        'the refused input never arrived',
      );
      yield* pty.writeInput({ ptyProcessId: launched.ptyProcessId, data: 'q' });
    }),
  ));

test('a process launched without programStatus has no snapshot and its query is not answered', () =>
  withService(() =>
    Effect.gen(function* () {
      const pty = yield* PtyService;
      const launched = yield* pty.launch({
        command: process.execPath,
        args: [
          '-e',
          `process.stdout.write('\\x1b]7501;?\\x07ready\\n'); setTimeout(() => {}, 200);`,
        ],
        cwd: process.cwd(),
        launchMode: 'direct',
      });
      yield* waitUntil('the program to print', () => readText(launched.logPath).includes('ready'));
      assert.equal(yield* pty.programStatusSnapshot({ ptyProcessId: launched.ptyProcessId }), null);
      assert.ok(
        readText(launched.logPath).includes(`${ESC}]7501;?${BEL}`),
        'the query passes through',
      );
    }),
  ));

test('envRemove deletes a variable that both the baseline and an override set', () =>
  withService(
    () =>
      Effect.gen(function* () {
        const pty = yield* PtyService;
        const launch = (envRemove: readonly string[] | undefined) =>
          pty.launch({
            command: process.execPath,
            args: ['-e', envScript],
            cwd: process.cwd(),
            launchMode: 'direct',
            envOverrides: { PTY_TEST_REMOVED: 'override' },
            envRemove,
          });
        const kept = yield* launch(undefined);
        yield* waitUntil('the kept value', () => readText(kept.logPath).includes('env:'));
        assert.ok(readText(kept.logPath).includes('env:"override"'));
        const removed = yield* launch(['PTY_TEST_REMOVED']);
        yield* waitUntil('the removed value', () => readText(removed.logPath).includes('env:'));
        assert.ok(readText(removed.logPath).includes('env:null'));
      }),
    { PTY_TEST_REMOVED: 'baseline' },
  ));
