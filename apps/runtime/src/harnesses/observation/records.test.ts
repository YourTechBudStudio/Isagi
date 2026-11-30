import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import { sessionFolder } from '../ledger.js';
import { programStatusTail, readAllSdkLines } from './records.js';

const withDirectory = async (run: (directory: string) => Promise<void>) => {
  const directory = mkdtempSync(join(tmpdir(), 'isagi-records-'));
  try {
    await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const report = (ptyProcessId: number, payload: string) =>
  `${JSON.stringify({ schemaVersion: 1, receivedAt: '2026-11-29T21:00:01.000Z', ptyProcessId, report: payload })}\n`;

test('a program-status tail returns appended lines once, grouped by incarnation', () =>
  withDirectory(async (directory) => {
    const path = join(directory, 'program-status.jsonl');
    const tail = programStatusTail(path);
    assert.deepEqual((await Effect.runPromise(tail.read())).appended, []);
    appendFileSync(path, report(4, 'state=idle'));
    appendFileSync(path, report(5, 'state=working'));
    const first = await Effect.runPromise(tail.read());
    assert.deepEqual(
      first.appended.map((line) => [line.incarnation, line.line]),
      [
        ['pty:4', { _tag: 'Report', payload: 'state=idle' }],
        ['pty:5', { _tag: 'Report', payload: 'state=working' }],
      ],
    );
    assert.deepEqual((await Effect.runPromise(tail.read())).appended, []);
  }));

test('a partial trailing line waits for its newline', () =>
  withDirectory(async (directory) => {
    const path = join(directory, 'program-status.jsonl');
    const tail = programStatusTail(path);
    const line = report(1, 'state=done');
    appendFileSync(path, line.slice(0, 20));
    assert.deepEqual((await Effect.runPromise(tail.read())).appended, []);
    appendFileSync(path, line.slice(20));
    assert.equal((await Effect.runPromise(tail.read())).appended.length, 1);
  }));

test('a malformed line is skipped and reported once with its byte offset', () =>
  withDirectory(async (directory) => {
    const path = join(directory, 'program-status.jsonl');
    const good = report(1, 'state=idle');
    writeFileSync(path, `${good}not json\n${report(1, 'state=done')}`);
    const read = await Effect.runPromise(programStatusTail(path).read());
    assert.equal(read.appended.length, 2);
    assert.deepEqual(read.degraded, [
      {
        code: 'unrecognised_record',
        source: path,
        detail: `malformed line at byte ${Buffer.byteLength(good)}`,
      },
    ]);
  }));

test('a replaced file is rebased and read again from the start', () =>
  withDirectory(async (directory) => {
    const path = join(directory, 'program-status.jsonl');
    const tail = programStatusTail(path);
    appendFileSync(path, report(1, 'state=idle') + report(1, 'state=working'));
    await Effect.runPromise(tail.read());
    writeFileSync(path, report(2, 'state=idle'));
    const read = await Effect.runPromise(tail.read());
    assert.equal(read.rebased, true);
    assert.deepEqual(
      read.appended.map((line) => line.incarnation),
      ['pty:2'],
    );
  }));

test('readAllSdkLines decodes events and gaps; a missing file reads as empty', () =>
  withDirectory(async (directory) => {
    const folder = sessionFolder({ directory, metadataPath: join(directory, 'harness.json') });
    assert.deepEqual(await Effect.runPromise(readAllSdkLines(folder)), {
      lines: [],
      unreadable: [],
    });
    appendFileSync(
      folder.sdkEventsPath,
      `${JSON.stringify({ schemaVersion: 1, receivedAt: 'a', sdkExecutionId: 'x', event: { _tag: 'Settled' } })}\n` +
        `${JSON.stringify({ schemaVersion: 1, receivedAt: 'b', sdkExecutionId: 'x', gap: { lost: 2, reason: 'append_failed' } })}\n`,
    );
    const read = await Effect.runPromise(readAllSdkLines(folder));
    assert.deepEqual(read.lines, [
      {
        incarnation: 'sdk:x',
        receivedAt: 'a',
        line: { _tag: 'Event', event: { _tag: 'Settled' } },
      },
      { incarnation: 'sdk:x', receivedAt: 'b', line: { _tag: 'Gap', lost: 2 } },
    ]);
  }));
