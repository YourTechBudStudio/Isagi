import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import { DOWNLOAD_GRACE_MS, makeBrowserDownloadsStore } from '../session/downloads-gc.js';

function makeTempRoot() {
  return mkdtempSync(join(tmpdir(), 'isagi-downloads-gc-'));
}

function writeAgedFile(filePath: string, content: string, ageMs: number, nowMs: number) {
  writeFileSync(filePath, content, 'utf8');
  const mtime = new Date(nowMs - ageMs);
  utimesSync(filePath, mtime, mtime);
}

test('downloads GC removes old orphans and notifies expired completed downloads while keeping active, recent, streaming, and unsafe entries', async () => {
  const root = makeTempRoot();
  try {
    const store = makeBrowserDownloadsStore(root);
    store.service.ensureDirectory();
    const dir = store.service.downloadsDir;
    const nowMs = Date.now();
    const oldAge = DOWNLOAD_GRACE_MS + 60_000;
    const youngAge = 60_000;

    const expiredGuid = '11111111-1111-4111-8111-111111111111';
    const orphanCrdownload = '22222222-2222-4222-8222-222222222222.crdownload';
    const activeGuid = '33333333-3333-4333-8333-333333333333';
    const recentGuid = '44444444-4444-4444-8444-444444444444';
    const streamingGuid = '55555555-5555-4555-8555-555555555555';
    const unrelatedFile = 'README.txt';
    const symlinkGuid = '66666666-6666-4666-8666-666666666666';
    const externalTarget = join(root, 'outside.txt');

    writeFileSync(externalTarget, 'outside', 'utf8');
    writeAgedFile(join(dir, expiredGuid), 'expired', oldAge, nowMs);
    writeAgedFile(join(dir, orphanCrdownload), 'orphan', oldAge, nowMs);
    writeAgedFile(join(dir, `${activeGuid}.crdownload`), 'active', oldAge, nowMs);
    writeAgedFile(join(dir, recentGuid), 'recent', youngAge, nowMs);
    writeAgedFile(join(dir, streamingGuid), 'streaming', oldAge, nowMs);
    writeAgedFile(join(dir, unrelatedFile), 'keep-me', oldAge, nowMs);
    symlinkSync(externalTarget, join(dir, symlinkGuid));

    store.service.markStarted(activeGuid);
    store.service.markCompleted(recentGuid, nowMs - youngAge);
    store.service.markCompleted(expiredGuid, nowMs - oldAge);
    store.service.markCompleted(streamingGuid, nowMs - oldAge);

    const expiredNotifications: string[] = [];
    store.service.onExpired((ids) => {
      expiredNotifications.push(...ids);
    });

    // Open a stream on `streamingGuid` so it is actively held during the sweep.
    const opened = await Effect.runPromise(store.service.openForStreaming(streamingGuid));
    assert.equal(opened.byteSize, Buffer.byteLength('streaming'));

    const stats = await Effect.runPromise(store.collectGarbage({ nowMs }));

    assert.deepEqual(stats.deleted.slice().sort(), [expiredGuid, orphanCrdownload].sort());
    assert.equal(existsSync(join(dir, expiredGuid)), false);
    assert.equal(existsSync(join(dir, orphanCrdownload)), false);

    // Active, recent, currently streaming, unrelated, and symlink targets stay untouched.
    assert.equal(existsSync(join(dir, `${activeGuid}.crdownload`)), true);
    assert.equal(existsSync(join(dir, recentGuid)), true);
    assert.equal(existsSync(join(dir, streamingGuid)), true);
    assert.equal(existsSync(join(dir, unrelatedFile)), true);
    assert.equal(existsSync(externalTarget), true);

    assert.deepEqual(expiredNotifications, [expiredGuid]);

    // Close the stream, then verify a subsequent sweep removes `streamingGuid` and notifies expiry.
    opened.stream.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stats2 = await Effect.runPromise(store.collectGarbage({ nowMs: nowMs + 1_000 }));
    assert.deepEqual(stats2.deleted, [streamingGuid]);
    assert.equal(existsSync(join(dir, streamingGuid)), false);
    assert.deepEqual(expiredNotifications, [expiredGuid, streamingGuid]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('downloads GC handles absent downloads directory cleanly', async () => {
  const root = makeTempRoot();
  try {
    mkdirSync(join(root, 'browsers'), { recursive: true });
    const store = makeBrowserDownloadsStore(root);
    const stats = await Effect.runPromise(store.collectGarbage({ nowMs: Date.now() }));
    assert.equal(stats.inspected, 0);
    assert.deepEqual(stats.deleted, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
