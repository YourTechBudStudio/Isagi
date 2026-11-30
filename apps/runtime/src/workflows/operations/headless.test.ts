import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect } from 'effect';

import { HarnessLaunchBlocked, type HarnessLaunchers } from '../../harnesses/index.js';
import { allowAllHarnessControlPlane } from '../../harnesses/testing.js';
import type { PtyService } from '../../pty-processes/index.js';
import { makeHeadlessPort } from './headless.js';

test('an OpenCode headless start is refused harness_unavailable before any launch envelope, process or pin', async () => {
  const calls: string[] = [];
  const launchers = {
    headless: () => Effect.sync(() => void calls.push('launchers.headless')).pipe(Effect.as({})),
  } as unknown as HarnessLaunchers['Service'];
  const pty = {
    launch: () => Effect.sync(() => void calls.push('pty.launch')),
    pin: () => Effect.sync(() => void calls.push('pty.pin')),
  } as unknown as PtyService['Service'];
  const port = makeHeadlessPort({ launchers, controlPlane: allowAllHarnessControlPlane, pty });

  const error = await Effect.runPromise(
    Effect.flip(port.start({ harness: 'opencode', cwd: '/repo', prompt: 'Classify.' })),
  );

  assert.ok(error instanceof HarnessLaunchBlocked);
  assert.equal(error.reason, 'harness_unavailable');
  // No process exists, so no headless job can be owned: the engine records one only from a started process id.
  assert.deepEqual(calls, []);
});
