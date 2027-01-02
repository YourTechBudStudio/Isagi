import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import { chromiumManifest, chromiumManifestSource } from '../../chromium-tool.js';
import { BrowserHostSetupRequired, BrowserLaunchFailed } from '../../errors.js';
import { diagnoseChromiumLaunchFailure, type HostDiagnosticsProbeShape } from '../diagnostics.js';
import { PopupGateStateMachine, type AttachedPageInfo } from '../popup-gate.js';
import {
  buildChromiumLaunchArgs,
  CHROMIUM_OWNER_FILE,
  commandLineMatchesOwnedChromium,
  reapOrphanedChromium,
  type ProcessInspectorShape,
} from '../process.js';

function makeProbe(overrides: Partial<HostDiagnosticsProbeShape>): HostDiagnosticsProbeShape {
  return {
    platform: 'linux',
    geteuid: () => 1000,
    runCommand: () => Effect.succeed({ stdout: '', stderr: '' }),
    readTextFile: () => Effect.succeed(null),
    ...overrides,
  };
}

test('chromium manifest source matches the synced runtime asset and ships all 3 platforms', () => {
  const sourcePath = resolve(import.meta.dirname, '../../chrome-headless-shell.manifest.json');
  assert.equal(chromiumManifestSource, readFileSync(sourcePath, 'utf8'));
  assert.equal(chromiumManifest.version, '159.0.8154.112');
  assert.deepEqual(Object.keys(chromiumManifest.artifacts).sort(), [
    'darwin-arm64',
    'darwin-x64',
    'linux-x64',
  ]);
});

test('launch arguments use the GPU on Linux and macOS, unless it is turned off', () => {
  const gpuArgs = (platform: NodeJS.Platform, setting?: string) =>
    buildChromiumLaunchArgs('/tmp/isagi-profile/default', platform, setting).filter((arg) =>
      /angle|gpu/.test(arg),
    );
  assert.deepEqual(gpuArgs('linux', ''), ['--use-angle=gl-egl']);
  assert.deepEqual(gpuArgs('linux', 'off'), ['--disable-gpu']);
  assert.deepEqual(gpuArgs('darwin', ''), ['--use-angle=metal']);
  assert.deepEqual(gpuArgs('darwin', 'off'), ['--disable-gpu']);
  assert.deepEqual(gpuArgs('win32', ''), ['--disable-gpu']);
});

test('launch arguments never include --remote-allow-origins=* and pin the profile directory', () => {
  const args = buildChromiumLaunchArgs('/tmp/isagi-profile/default');
  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.ok(args.includes('--user-data-dir=/tmp/isagi-profile/default'));
  assert.ok(args.includes('--force-device-scale-factor=2'));
  assert.ok(!args.some((arg) => arg.includes('--remote-allow-origins')));
});

test('Linux diagnostics precedence: root sandbox > missing libraries > sandbox blocked > fallback', async () => {
  // 1. Root without --no-sandbox wins even when missing libraries or AppArmor are present.
  const rootResult = await Effect.runPromise(
    diagnoseChromiumLaunchFailure({
      probe: makeProbe({
        geteuid: () => 0,
        runCommand: () => Effect.succeed({ stdout: 'libatk-1.0.so.0 => not found\n', stderr: '' }),
      }),
      executablePath: '/opt/chrome-headless-shell',
      stderr: 'Running as root without --no-sandbox is not supported.',
    }),
  );
  assert.ok(rootResult instanceof BrowserHostSetupRequired);
  assert.equal(rootResult.reason, 'root_sandbox_unsupported');

  // 2. Missing shared libraries checked BEFORE AppArmor userns on Linux.
  const missingLibsResult = await Effect.runPromise(
    diagnoseChromiumLaunchFailure({
      probe: makeProbe({
        runCommand: (cmd) =>
          cmd === 'ldd'
            ? Effect.succeed({
                stdout: '\tlibnss3.so => not found\n\tlibgbm.so.1 => not found\n',
                stderr: '',
              })
            : Effect.succeed({
                stdout: '',
                stderr: 'error while loading shared libraries: libatk-1.0.so.0: cannot open',
              }),
        readTextFile: () => Effect.succeed('1\n'),
      }),
      executablePath: '/opt/chrome-headless-shell',
      stderr: 'No usable sandbox!',
    }),
  );
  assert.ok(missingLibsResult instanceof BrowserHostSetupRequired);
  assert.equal(missingLibsResult.reason, 'missing_libraries');
  assert.deepEqual(missingLibsResult.missingLibraries, [
    'libatk-1.0.so.0',
    'libgbm.so.1',
    'libnss3.so',
  ]);

  // 3. Sandbox blocked when libraries are present; AppArmor userns is corroboration only.
  const sandboxResult = await Effect.runPromise(
    diagnoseChromiumLaunchFailure({
      probe: makeProbe({
        readTextFile: () => Effect.succeed('1\n'),
      }),
      executablePath: '/opt/chrome-headless-shell',
      stderr: 'No usable sandbox! Update your kernel.',
    }),
  );
  assert.ok(sandboxResult instanceof BrowserHostSetupRequired);
  assert.equal(sandboxResult.reason, 'sandbox_blocked');
  assert.ok(sandboxResult.diagnostic?.includes('apparmor_restrict_unprivileged_userns=1'));

  // AppArmor=1 alone WITHOUT sandbox stderr signature must NOT trigger sandbox_blocked.
  const fallbackResult = await Effect.runPromise(
    diagnoseChromiumLaunchFailure({
      probe: makeProbe({
        readTextFile: () => Effect.succeed('1\n'),
      }),
      executablePath: '/opt/chrome-headless-shell',
      stderr: 'Fatal error: segmentation fault',
    }),
  );
  assert.ok(fallbackResult instanceof BrowserLaunchFailed);
  assert.equal(fallbackResult.reason, 'launch_failed');
  assert.equal(fallbackResult.diagnostic, 'Fatal error: segmentation fault');
});

test('orphan reaping requires matching binary AND exact --user-data-dir profile path', async () => {
  const profileA = mkdtempSync(join(tmpdir(), 'isagi-reap-a-'));
  const profileB = `${profileA}-other`;
  try {
    assert.equal(
      commandLineMatchesOwnedChromium(
        `/tools/chrome-headless-shell --remote-debugging-port=0 --user-data-dir=${profileA} --disable-gpu`,
        profileA,
      ),
      true,
    );
    assert.equal(
      commandLineMatchesOwnedChromium(
        `/tools/chrome-headless-shell --remote-debugging-port=0 --user-data-dir=${profileB} --disable-gpu`,
        profileA,
      ),
      false,
      'prefix-matching a different profile must fail',
    );
    assert.equal(
      commandLineMatchesOwnedChromium(`/usr/bin/node server.js`, profileA),
      false,
      'recycled PID running another binary must not match',
    );

    // Case 1: Matching orphan is reaped via SIGTERM
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let alive = true;
    const ownerPath = join(profileA, CHROMIUM_OWNER_FILE);
    writeFileSync(
      ownerPath,
      JSON.stringify({ pid: 42424, startedAt: '2026-01-01T00:00:00Z', executablePath: '/bin/chs' }),
    );
    const inspector: ProcessInspectorShape = {
      isAlive: () => alive,
      readCommandLine: () =>
        Effect.succeed(`/bin/chrome-headless-shell --user-data-dir=${profileA} --disable-gpu`),
      signal: (pid, signal) => {
        signals.push({ pid, signal });
        if (signal === 'SIGTERM') alive = false;
      },
    };
    const reaped = await Effect.runPromise(
      reapOrphanedChromium({ inspector, profilePath: profileA }),
    );
    assert.equal(reaped, true);
    assert.deepEqual(signals, [{ pid: 42424, signal: 'SIGTERM' }]);

    // Case 2: Live chrome-headless-shell on a DIFFERENT profile is left untouched
    const signalsOther: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    writeFileSync(
      ownerPath,
      JSON.stringify({ pid: 51515, startedAt: '2026-01-01T00:00:00Z', executablePath: '/bin/chs' }),
    );
    const otherProfileInspector: ProcessInspectorShape = {
      isAlive: () => true,
      readCommandLine: () =>
        Effect.succeed(`/bin/chrome-headless-shell --user-data-dir=${profileB} --disable-gpu`),
      signal: (pid, signal) => {
        signalsOther.push({ pid, signal });
      },
    };
    const reapedOther = await Effect.runPromise(
      reapOrphanedChromium({ inspector: otherProfileInspector, profilePath: profileA }),
    );
    assert.equal(reapedOther, false);
    assert.deepEqual(signalsOther, []);
  } finally {
    rmSync(profileA, { recursive: true, force: true });
  }
});

test('PopupGateStateMachine recognizes own targets by id in both orders and discards popups', () => {
  const released: string[] = [];
  const discarded: string[] = [];
  const machine = new PopupGateStateMachine({
    release: (info) => released.push(info.targetId),
    discard: (info) => discarded.push(info.targetId),
  });
  const page = (targetId: string, openerId: string | null = null): AttachedPageInfo => ({
    targetId,
    sessionId: `sess-${targetId}`,
    openerId,
    waitingForDebugger: true,
  });

  // 1. Attach BEFORE createTarget reply
  machine.beginOwnCreate();
  machine.onPageAttached(page('own-1'));
  assert.deepEqual(released, []);
  assert.deepEqual(discarded, []);
  machine.finishOwnCreate('own-1');
  assert.deepEqual(released, ['own-1']);
  assert.deepEqual(discarded, []);

  // 2. Reply BEFORE attach
  machine.beginOwnCreate();
  machine.finishOwnCreate('own-2');
  machine.onPageAttached(page('own-2'));
  assert.deepEqual(released, ['own-1', 'own-2']);
  assert.deepEqual(discarded, []);

  // 3. Page WITH openerId arriving during an in-flight create is discarded IMMEDIATELY
  machine.beginOwnCreate();
  machine.onPageAttached(page('popup-with-opener', 'own-1'));
  assert.deepEqual(discarded, ['popup-with-opener']);
  machine.finishOwnCreate('own-3');
  machine.onPageAttached(page('own-3'));
  assert.deepEqual(released, ['own-1', 'own-2', 'own-3']);

  // 4. noopener popup arriving during an in-flight create stays held until create finishes, then discarded
  machine.beginOwnCreate();
  machine.onPageAttached(page('noopener-popup', null));
  machine.onPageAttached(page('own-4', null));
  assert.deepEqual(released, ['own-1', 'own-2', 'own-3']);
  assert.deepEqual(discarded, ['popup-with-opener']);
  machine.finishOwnCreate('own-4');
  assert.deepEqual(released, ['own-1', 'own-2', 'own-3', 'own-4']);
  assert.deepEqual(discarded, ['popup-with-opener', 'noopener-popup']);

  // 5. noopener popup with no create in flight is discarded immediately
  machine.onPageAttached(page('stray-noopener', null));
  assert.deepEqual(discarded, ['popup-with-opener', 'noopener-popup', 'stray-noopener']);
});
