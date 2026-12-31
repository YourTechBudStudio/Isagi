import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import { decodePak, withPakResource } from '../chromium-pak.js';
import { chromiumManifest } from '../chromium-tool.js';
import { inspectorOverlayChromiumVersion, installInspectorOverlay } from '../inspector-overlay.js';

/** Resources 10 ("ten") and 60000 ("last"), with 11 as an alias of 60000. */
function samplePak() {
  const head = Buffer.alloc(12 + 6 * 3 + 4);
  head.writeUInt32LE(5, 0);
  head.writeUInt8(1, 4);
  head.writeUInt16LE(2, 8);
  head.writeUInt16LE(1, 10);
  [
    [10, head.length],
    [60000, head.length + 3],
    [0, head.length + 7],
  ].forEach(([id, offset], index) => {
    head.writeUInt16LE(id!, 12 + 6 * index);
    head.writeUInt32LE(offset!, 14 + 6 * index);
  });
  head.writeUInt16LE(11, 30);
  head.writeUInt16LE(1, 32);
  return Buffer.concat([head, Buffer.from('tenlast')]);
}

test('the highlight script is recorded for the pinned Chromium version', () => {
  assert.equal(
    inspectorOverlayChromiumVersion,
    chromiumManifest.version,
    'Run pnpm -C apps/runtime refresh:inspector-overlay after changing the Chromium pin (ADR 0014).',
  );
});

test('adding a resource keeps every other resource and alias', () => {
  const added = withPakResource(samplePak(), { id: 500, data: Buffer.from('new') })!;
  const pak = decodePak(added);
  assert.equal(pak.encoding, 1);
  assert.deepEqual(
    pak.resources.map(({ id, data }) => [id, data.toString()]),
    [
      [10, 'ten'],
      [500, 'new'],
      [60000, 'last'],
    ],
  );
  assert.deepEqual(pak.aliases, [{ id: 11, targetId: 60000 }]);

  const replaced = withPakResource(added, { id: 500, data: Buffer.from('newer') })!;
  assert.equal(decodePak(replaced).resources[1]!.data.toString(), 'newer');
});

test('an install is patched once, then left untouched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-overlay-'));
  const pakPath = join(root, 'headless_lib_data.pak');
  try {
    writeFileSync(pakPath, samplePak());
    await Effect.runPromise(installInspectorOverlay(root));
    assert.equal(decodePak(readFileSync(pakPath)).resources.length, 3);
    const { ino } = statSync(pakPath);
    await Effect.runPromise(installInspectorOverlay(root));
    assert.equal(statSync(pakPath).ino, ino);
    assert.deepEqual(readdirSync(root), ['headless_lib_data.pak']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an unreadable resource file fails preparation and is not modified', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-overlay-'));
  const pakPath = join(root, 'headless_lib_data.pak');
  try {
    writeFileSync(pakPath, 'not a pak file');
    const error = await Effect.runPromise(Effect.flip(installInspectorOverlay(root)));
    assert.equal(error._tag, 'ToolPrepareError');
    assert.equal(
      describeOperationalCause(error.cause),
      'Chromium resource file: unsupported version',
    );
    assert.equal(readFileSync(pakPath, 'utf8'), 'not a pak file');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
