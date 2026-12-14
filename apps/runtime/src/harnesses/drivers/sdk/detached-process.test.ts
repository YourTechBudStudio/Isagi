import assert from 'node:assert/strict';
import process from 'node:process';
import { describe, it } from 'node:test';

import { Effect, Exit, Scope } from 'effect';

import { openAcpProcess } from '../../antigravity/sdk/acp-process.js';
import { spawnDetachedClaudeProcess } from '../../claude/sdk/connect.js';
import { openProcess } from '../../codex/sdk/process.js';

const stdinEofScript = `
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
process.stdout.write(JSON.stringify({ pid: process.pid }) + '\\n');
setTimeout(() => {}, 30000);
`;

describe('Detached SDK process groups (ADR 0012)', () => {
  it('Claude detached process survives in its own process group and exits cleanly on stdin EOF', async () => {
    const proc = spawnDetachedClaudeProcess({
      command: process.execPath,
      args: ['-e', stdinEofScript],
      cwd: '/tmp',
      env: process.env,
      signal: new AbortController().signal,
    });
    const exited = new Promise<number | null>((resolve) =>
      proc.once('exit', (code) => resolve(code)),
    );
    proc.stdin.end();
    assert.equal(await exited, 0);
  });

  it('Codex detached openProcess exits cleanly on stdin EOF when scope closes', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        yield* openProcess({
          command: process.execPath,
          args: ['-e', stdinEofScript],
          environment: process.env,
          exitWait: 2000,
        }).pipe(Scope.provide(scope));
        yield* Scope.close(scope, Exit.void);
      }),
    );
  });

  it('Antigravity detached openAcpProcess exits cleanly on stdin EOF when scope closes', async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const proc = yield* openAcpProcess({
          environment: process.env,
          launch: { command: process.execPath, args: ['-e', stdinEofScript] },
          exitWaitMs: 2000,
        }).pipe(Scope.provide(scope));
        yield* Scope.close(scope, Exit.void);
        const exit = yield* proc.exit;
        assert.equal(exit.exitCode, 0);
      }),
    );
  });
});
