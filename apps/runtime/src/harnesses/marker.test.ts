import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { decodeMarker, encodeMarkerV2, readMarkerFile, sessionFolder } from './ledger.js';

test('a v2 marker decodes with no identity', () => {
  assert.deepEqual(decodeMarker(encodeMarkerV2('2026-11-29T21:00:00.000Z'), 'p'), {
    status: 'valid',
    version: 2,
  });
});

test('a v1 marker decodes with its legacy seed, null included', () => {
  const v1 = (seed: string | null) =>
    JSON.stringify({
      schemaVersion: 1,
      harnessSessionId: seed,
      updatedAt: '2026-11-29T21:00:00.000Z',
    });
  assert.deepEqual(decodeMarker(v1('s-1'), 'p'), {
    status: 'valid',
    version: 1,
    legacySeed: 's-1',
  });
  assert.deepEqual(decodeMarker(v1(null), 'p'), { status: 'valid', version: 1, legacySeed: null });
});

test('an invalid marker keeps the v1 diagnostics', () => {
  assert.deepEqual(decodeMarker('{', 'p').status, 'invalid');
  assert.deepEqual(decodeMarker(JSON.stringify({ schemaVersion: 3 }), 'p'), {
    status: 'invalid',
    path: 'p',
    diagnostic: 'Invalid harness metadata: Unsupported metadata schema version.',
  });
  assert.equal(decodeMarker(JSON.stringify({ schemaVersion: 2 }), 'p').status, 'invalid');
});

test('readMarkerFile: a missing folder or file is missing; a written one decodes', () => {
  const directory = mkdtempSync(join(tmpdir(), 'isagi-marker-'));
  try {
    const absent = sessionFolder({
      directory: join(directory, '9'),
      metadataPath: join(directory, '9', 'harness.json'),
    });
    assert.equal(readMarkerFile(absent).status, 'missing');
    const folder = sessionFolder({ directory, metadataPath: join(directory, 'harness.json') });
    assert.equal(readMarkerFile(folder).status, 'missing');
    writeFileSync(folder.markerPath, encodeMarkerV2('2026-11-29T21:00:00.000Z'));
    assert.deepEqual(readMarkerFile(folder), { status: 'valid', version: 2 });
    assert.equal(folder.programStatusPath, join(directory, 'program-status.jsonl'));
    assert.equal(folder.sdkEventsPath, join(directory, 'sdk-events.jsonl'));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
