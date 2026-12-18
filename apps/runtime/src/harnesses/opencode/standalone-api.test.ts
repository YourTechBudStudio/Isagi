import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Exit } from 'effect';

import { runOpenCodeStandaloneApi, sanitizeOpenCodeChildEnv } from './standalone-api.js';

function withFakeOpencode(script: string, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-opencode-standalone-'));
  const bin = join(dir, 'opencode');
  writeFileSync(bin, `#!/usr/bin/env node\n${script}\n`);
  chmodSync(bin, 0o755);
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('sanitizeOpenCodeChildEnv strips OPENCODE_CONFIG_CONTENT, OPENCODE_CLI_CONFIG_CONTENT, and ISAGI_HOOK_*', () => {
  const cleaned = sanitizeOpenCodeChildEnv({
    PATH: '/usr/bin',
    HOME: '/home/tester',
    OPENCODE_CONFIG_CONTENT: '{"plugins":["/bad"]}',
    OPENCODE_CLI_CONFIG_CONTENT: '{"highlights":false}',
    ISAGI_HOOK_URL: 'http://127.0.0.1:9999',
    ISAGI_HOOK_TOKEN: 'secret',
  });
  assert.deepEqual(cleaned, { PATH: '/usr/bin', HOME: '/home/tester' });
});

test('runOpenCodeStandaloneApi parses JSON stdout and strips OPENCODE_CONFIG_CONTENT from child env', async () => {
  await withFakeOpencode(
    `
    const hasConfig = 'OPENCODE_CONFIG_CONTENT' in process.env;
    const hasHook = Object.keys(process.env).some((k) => k.startsWith('ISAGI_HOOK_'));
    process.stdout.write(JSON.stringify({ args: process.argv.slice(2), hasConfig, hasHook }));
    `,
    async (dir) => {
      const result = await Effect.runPromise(
        runOpenCodeStandaloneApi({
          environment: {
            PATH: `${dir}:${process.env.PATH ?? ''}`,
            OPENCODE_CONFIG_CONTENT: '{"bad":true}',
            ISAGI_HOOK_ID: '123',
          },
          method: 'GET',
          path: '/api/experimental/usage/limits',
        }),
      );
      assert.deepEqual(result, {
        args: ['api', '--standalone', 'GET', '/api/experimental/usage/limits'],
        hasConfig: false,
        hasHook: false,
      });
    },
  );
});

test('runOpenCodeStandaloneApi maps missing executable, non-zero exit, invalid JSON, and timeout', async () => {
  const missingExit = await Effect.runPromiseExit(
    runOpenCodeStandaloneApi({
      environment: { PATH: '' },
      path: '/api/session',
      resolveExecutable: () => Effect.fail(new Error('not found')),
    }),
  );
  assert.ok(Exit.isFailure(missingExit));
  const missingErr = missingExit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
    readonly reason: string;
  };
  assert.equal(missingErr.reason, 'executable_not_found');

  await withFakeOpencode(
    `process.stderr.write('HTTP 404 Not Found\\n'); process.exit(1);`,
    async (dir) => {
      const exit = await Effect.runPromiseExit(
        runOpenCodeStandaloneApi({
          environment: { PATH: `${dir}:${process.env.PATH ?? ''}` },
          path: '/api/session/missing',
        }),
      );
      assert.ok(Exit.isFailure(exit));
      const err = exit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
        readonly reason: string;
        readonly diagnostic: string;
      };
      assert.equal(err.reason, 'probe_failed');
      assert.match(err.diagnostic, /404/);
    },
  );

  await withFakeOpencode(`process.stdout.write('not-json');`, async (dir) => {
    const exit = await Effect.runPromiseExit(
      runOpenCodeStandaloneApi({
        environment: { PATH: `${dir}:${process.env.PATH ?? ''}` },
        path: '/api/experimental/usage/limits',
      }),
    );
    assert.ok(Exit.isFailure(exit));
    const err = exit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
      readonly reason: string;
    };
    assert.equal(err.reason, 'parse_failed');
  });

  await withFakeOpencode(`setTimeout(() => {}, 10_000);`, async (dir) => {
    const exit = await Effect.runPromiseExit(
      runOpenCodeStandaloneApi({
        environment: { PATH: `${dir}:${process.env.PATH ?? ''}` },
        path: '/api/experimental/usage/limits',
        timeoutMs: 80,
        exitWaitMs: 50,
      }),
    );
    assert.ok(Exit.isFailure(exit));
    const err = exit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
      readonly reason: string;
    };
    assert.equal(err.reason, 'timed_out');
  });
});
