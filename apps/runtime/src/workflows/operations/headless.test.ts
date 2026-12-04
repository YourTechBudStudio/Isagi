import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect } from 'effect';

import type { AgentHarness } from '@isagi/shared/contracts';

import { HarnessLaunchBlocked, type HarnessLaunchers } from '../../harnesses/index.js';
import { allowAllHarnessControlPlane } from '../../harnesses/testing.js';
import type { PtyService } from '../../pty-processes/index.js';
import { makeHeadlessPort } from './headless.js';

test('a headless start for a harness the roster does not know is refused harness_unavailable before any launch envelope, process or pin', async () => {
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
    Effect.flip(
      port.start({
        harness: 'gemini' as unknown as AgentHarness,
        cwd: '/repo',
        prompt: 'Classify.',
      }),
    ),
  );

  assert.ok(error instanceof HarnessLaunchBlocked);
  assert.equal(error.reason, 'harness_unavailable');
  // No process exists, so no headless job can be owned: the engine records one only from a started process id.
  assert.deepEqual(calls, []);
});

test('an OpenCode headless start hands its whole input, launch options included, to the launcher', async () => {
  const received: unknown[] = [];
  const launchers = {
    headless: (input: unknown) => Effect.sync(() => void received.push(input)).pipe(Effect.as({})),
  } as unknown as HarnessLaunchers['Service'];
  const pty = {
    launch: () => Effect.succeed({ ptyProcessId: 7 }),
    pin: () => Effect.void,
  } as unknown as PtyService['Service'];
  const port = makeHeadlessPort({ launchers, controlPlane: allowAllHarnessControlPlane, pty });
  const input = {
    harness: 'opencode',
    cwd: '/repo',
    prompt: 'Classify.',
    model: 'openai/gpt-5',
    effort: 'high',
    opencode: { agent: 'plan' },
  } as const;

  assert.deepEqual(await Effect.runPromise(port.start(input)), { ptyProcessId: 7 });
  assert.deepEqual(received, [input]);
});
