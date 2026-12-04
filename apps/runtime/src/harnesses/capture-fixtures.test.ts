import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { installLedgerFile, temporarySessionFolder } from './capture-fixtures.js';

const envelope = (harnessSessionId: string, nativeEvent: string) =>
  JSON.stringify({
    schemaVersion: 1,
    recordedAt: '2026-12-03T10:00:00.000Z',
    agentSessionId: 1,
    harnessSessionId,
    ptyProcessId: 1,
    sdkExecutionId: null,
    harness: 'claude',
    nativeEvent,
    event: {},
  });
const ledgerName = (id: string) => `${Buffer.from(id, 'utf8').toString('hex')}.harness.jsonl`;

test('installLedgerFile appends each envelope, unchanged and in order, to its native ID ledger', (t) => {
  const { folder, cleanup } = temporarySessionFolder();
  t.after(cleanup);
  // Synthetic: two sessions interleaved, as a fixture captured from one run would hold them.
  const lines = [envelope('ses-a', 'one'), envelope('ses-b', 'two'), envelope('ses-a', 'three')];
  const fixture = join(folder.directory, 'synthetic.fixture.jsonl');
  writeFileSync(fixture, `${lines.join('\n')}\n\n`);

  installLedgerFile(folder, fixture);

  assert.deepEqual(
    readdirSync(folder.directory)
      .filter((name) => name.endsWith('.harness.jsonl'))
      .sort(),
    [ledgerName('ses-a'), ledgerName('ses-b')].sort(),
  );
  assert.equal(
    readFileSync(join(folder.directory, ledgerName('ses-a')), 'utf8'),
    `${lines[0]}\n${lines[2]}\n`,
  );
  assert.equal(readFileSync(join(folder.directory, ledgerName('ses-b')), 'utf8'), `${lines[1]}\n`);
});

test('installLedgerFile refuses a line with no harnessSessionId', (t) => {
  const { folder, cleanup } = temporarySessionFolder();
  t.after(cleanup);
  const fixture = join(folder.directory, 'synthetic.fixture.jsonl');
  writeFileSync(fixture, `${JSON.stringify({ schemaVersion: 1 })}\n`);
  assert.throws(() => installLedgerFile(folder, fixture), /no harnessSessionId/);
});
