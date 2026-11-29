import assert from 'node:assert/strict';
import test from 'node:test';

import { Schema } from 'effect';

import {
  createProgramStatusCapture,
  maxProgramStatusCarryCodeUnits,
  programStatusLineSchema,
  scanProgramStatusReports,
  type ProgramStatusLine,
  type ProgramStatusNotice,
  type ProgramStatusScanEvent,
} from './program-status.js';

const ESC = '\x1b';
const BEL = '\x07';
const ST = `${ESC}\\`;
const report = (payload: string, terminator = BEL) => `${ESC}]7501;${payload}${terminator}`;

const diskFull = new Error('disk full');
const reports = (events: readonly ProgramStatusScanEvent[]) =>
  events.flatMap((event) => (event._tag === 'Report' ? [event.payload] : []));

/** A capture over an in-memory file whose appends can be made to fail, with a clock that ticks per call. */
function harness() {
  const lines: ProgramStatusLine[] = [];
  const notices: ProgramStatusNotice[] = [];
  let size = 0;
  let failing = false;
  let tick = 0;
  const capture = createProgramStatusCapture({
    ptyProcessId: 7,
    recordPath: '/unused',
    now: () => `t${tick++}`,
    append: (_path, line) => {
      if (failing) throw diskFull;
      lines.push(Schema.decodeUnknownSync(programStatusLineSchema)(JSON.parse(line)));
      size += line.length;
      return size;
    },
  });
  capture.listen((notice) => notices.push(notice));
  return {
    capture,
    lines,
    notices,
    fail: (value: boolean) => {
      failing = value;
    },
  };
}

test('scan finds BEL and ST terminated reports and skips the support query', () => {
  const scanned = scanProgramStatusReports(
    '',
    `a${report('state=idle')}b${report('?')}${report('state=working', ST)}c`,
  );
  assert.deepEqual(scanned, {
    events: [
      { _tag: 'Report', payload: 'state=idle' },
      { _tag: 'Report', payload: 'state=working' },
    ],
    carry: '',
  });
});

test('scan carries a report split anywhere, including inside the prefix and the ST terminator', () => {
  const whole = `x${report('state=done:app=claude-code', ST)}y`;
  for (let split = 1; split < whole.length; split++) {
    const first = scanProgramStatusReports('', whole.slice(0, split));
    const second = scanProgramStatusReports(first.carry, whole.slice(split));
    assert.deepEqual(
      [...reports(first.events), ...reports(second.events)],
      ['state=done:app=claude-code'],
      `split ${split}`,
    );
    assert.equal(second.carry, '', `split ${split}`);
  }
});

test('scan drops a report aborted by another escape sequence, as xterm does', () => {
  const scanned = scanProgramStatusReports(
    '',
    `${ESC}]7501;state=work${ESC}[0m${report('state=idle')}`,
  );
  assert.deepEqual(scanned.events, [{ _tag: 'Report', payload: 'state=idle' }]);
});

test('scan holds nothing for output that cannot become a report', () => {
  assert.deepEqual(scanProgramStatusReports('', `plain ${ESC}[0m text ${ESC}]0;title${BEL}`), {
    events: [],
    carry: '',
  });
});

test('an unterminated report past 8 KiB code units is dropped and counted as oversize', () => {
  const long = `${ESC}]7501;state=working:msg=${'x'.repeat(maxProgramStatusCarryCodeUnits)}`;
  const scanned = scanProgramStatusReports('', long);
  assert.deepEqual(scanned, { events: [{ _tag: 'Oversize' }], carry: '' });
  // The rest of the dropped report arrives with no prefix and is ignored.
  assert.deepEqual(scanProgramStatusReports(scanned.carry, `yyy${BEL}${report('state=idle')}`), {
    events: [{ _tag: 'Report', payload: 'state=idle' }],
    carry: '',
  });
});

test('reports are appended with receipt time, version bumps per line, and Recorded is notified per line', () => {
  const { capture, lines, notices } = harness();
  capture.observe(`out${report('state=idle')}${report('state=working')}`);
  assert.deepEqual(
    lines.map((line) => ('report' in line ? [line.receivedAt, line.report] : null)),
    [
      ['t0', 'state=idle'],
      ['t0', 'state=working'],
    ],
  );
  assert.deepEqual(notices, [{ _tag: 'Recorded' }, { _tag: 'Recorded' }]);
  const snapshot = capture.snapshot();
  assert.equal(snapshot.version, 2);
  assert.equal(snapshot.pendingLoss, 0);
  assert.ok(snapshot.durableBytes > 0);
  assert.equal(lines[0]?.ptyProcessId, 7);
});

test('output with no report reads no clock and changes nothing', () => {
  const { capture, lines } = harness();
  capture.observe('hello');
  capture.observe(report('?:ignored'));
  assert.equal(lines.length, 0);
  assert.equal(capture.snapshot().version, 0);
});

test('a failed append is counted, notified, not retried, and gapped before the next record', () => {
  const { capture, lines, notices, fail } = harness();
  fail(true);
  capture.observe(report('state=working'));
  capture.observe(report('state=done'));
  assert.deepEqual(notices, [
    { _tag: 'CaptureFailed', at: 't0', reason: 'append_failed', cause: diskFull, pendingLoss: 1 },
    { _tag: 'CaptureFailed', at: 't1', reason: 'append_failed', cause: diskFull, pendingLoss: 2 },
  ]);
  const failed = capture.snapshot();
  assert.equal(failed.version, 2);
  assert.equal(failed.pendingLoss, 2);
  assert.equal(failed.durableBytes, 0);

  fail(false);
  capture.observe(report('state=idle'));
  assert.deepEqual(lines, [
    {
      schemaVersion: 1,
      receivedAt: 't0',
      ptyProcessId: 7,
      gap: { lost: 2, reason: 'append_failed' },
    },
    { schemaVersion: 1, receivedAt: 't3', ptyProcessId: 7, report: 'state=idle' },
  ]);
  const recovered = capture.snapshot();
  assert.equal(recovered.version, 4);
  assert.equal(recovered.pendingLoss, 0);
});

test('a report whose gap line cannot be written is itself lost, so order is kept', () => {
  const { capture, lines, fail } = harness();
  fail(true);
  capture.observe(report('state=working'));
  capture.observe(report('state=done'));
  assert.equal(lines.length, 0);
  assert.equal(capture.snapshot().pendingLoss, 2);
});

test('an oversize loss is gapped before the next record and bumps version', () => {
  const { capture, lines, notices } = harness();
  capture.observe(`${ESC}]7501;${'x'.repeat(maxProgramStatusCarryCodeUnits + 1)}`);
  assert.equal(capture.snapshot().version, 1);
  assert.equal(capture.snapshot().pendingLoss, 1);
  assert.deepEqual(notices, [
    { _tag: 'CaptureFailed', at: 't0', reason: 'oversize', cause: null, pendingLoss: 1 },
  ]);
  capture.observe(report('state=idle'));
  assert.deepEqual(
    lines.map((line) => ('gap' in line ? line.gap : line.report)),
    [{ lost: 1, reason: 'oversize' }, 'state=idle'],
  );
});

test('close appends a pending gap line and drops an unterminated carry without counting it', () => {
  const { capture, lines, fail } = harness();
  fail(true);
  capture.observe(report('state=working'));
  fail(false);
  capture.observe(`${ESC}]7501;state=do`);
  const beforeClose = capture.snapshot();
  assert.equal(beforeClose.pendingLoss, 1);
  capture.close();
  assert.deepEqual(lines, [
    {
      schemaVersion: 1,
      receivedAt: 't0',
      ptyProcessId: 7,
      gap: { lost: 1, reason: 'append_failed' },
    },
  ]);
  assert.equal(capture.snapshot().pendingLoss, 0);
});

test('close with no pending loss writes nothing', () => {
  const { capture, lines } = harness();
  capture.observe(`${ESC}]7501;state=do`);
  capture.close();
  assert.equal(lines.length, 0);
  assert.equal(capture.snapshot().version, 0);
});

test('an oversize report with no later report notifies CaptureFailed and is gapped at close', () => {
  const { capture, lines, notices } = harness();
  capture.observe(`${ESC}]7501;${'x'.repeat(maxProgramStatusCarryCodeUnits + 1)}`);
  assert.deepEqual(notices, [
    { _tag: 'CaptureFailed', at: 't0', reason: 'oversize', cause: null, pendingLoss: 1 },
  ]);
  assert.equal(capture.snapshot().pendingLoss, 1);
  assert.equal(lines.length, 0);
  capture.close();
  assert.deepEqual(lines, [
    { schemaVersion: 1, receivedAt: 't0', ptyProcessId: 7, gap: { lost: 1, reason: 'oversize' } },
  ]);
  assert.equal(capture.snapshot().pendingLoss, 0);
});

const oversizeReport = `${ESC}]7501;state=done:msg=${'x'.repeat(maxProgramStatusCarryCodeUnits)}${BEL}`;

test('scan keeps reports and oversize losses in stream order', () => {
  assert.deepEqual(
    scanProgramStatusReports(
      '',
      `${report('state=working')}${oversizeReport}${report('state=idle')}`,
    ).events,
    [
      { _tag: 'Report', payload: 'state=working' },
      { _tag: 'Oversize' },
      { _tag: 'Report', payload: 'state=idle' },
    ],
  );
  assert.deepEqual(
    scanProgramStatusReports('', `${report('state=working')}${oversizeReport.slice(0, -1)}`).events,
    [{ _tag: 'Report', payload: 'state=working' }, { _tag: 'Oversize' }],
  );
});

test('a report before an oversize loss in one chunk is written before the gap, which waits for the next append', () => {
  const { capture, lines } = harness();
  capture.observe(`${report('state=working')}${oversizeReport}`);
  assert.deepEqual(
    lines.map((line) => ('gap' in line ? line.gap : line.report)),
    ['state=working'],
  );
  assert.equal(capture.snapshot().pendingLoss, 1);
  capture.observe(report('state=idle'));
  assert.deepEqual(
    lines.map((line) => ('gap' in line ? line.gap : line.report)),
    ['state=working', { lost: 1, reason: 'oversize' }, 'state=idle'],
  );
});

test('a report then an oversize loss in one chunk, with nothing after, is gapped at close', () => {
  const { capture, lines } = harness();
  capture.observe(`${report('state=working')}${oversizeReport}`);
  capture.close();
  assert.deepEqual(
    lines.map((line) => ('gap' in line ? line.gap : line.report)),
    ['state=working', { lost: 1, reason: 'oversize' }],
  );
});
