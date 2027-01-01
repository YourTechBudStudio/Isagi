import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Stream } from 'effect';

import type { BrowserControlState, BrowserInfoOutput } from '@isagi/shared/contracts';
import { RuntimeApiError, RuntimeTransportError } from '@isagi/shared/runtime-client';

import { runtimeRecovery } from '../recovery.js';
import {
  fail,
  fakeRuntime,
  makeWarpClock,
  onlyJsonDocument,
  runIsagi,
} from '../testing/cli-harness.js';
import { buildCdpWsUrl } from './browsers.js';

const UNCLAIMED: BrowserControlState = {
  mode: 'unclaimed',
  idleExpiresAt: null,
  leaseExpiresAt: null,
  pendingRequest: null,
};

const HUMAN_HELD: BrowserControlState = {
  mode: 'human',
  idleExpiresAt: '2026-12-31T18:30:00.000Z',
  leaseExpiresAt: null,
  pendingRequest: null,
};

const AGENT_HELD: BrowserControlState = {
  mode: 'agent',
  idleExpiresAt: null,
  leaseExpiresAt: '2026-12-31T18:10:00.000Z',
  pendingRequest: null,
};

function sampleInfo(overrides: Partial<BrowserInfoOutput> = {}): BrowserInfoOutput {
  return {
    id: 7,
    worktreeId: 3,
    surfaceId: 11,
    paneId: 19,
    url: 'https://app.local/dashboard',
    title: 'Dashboard',
    status: 'ready',
    control: AGENT_HELD,
    cdp: {
      path: '/api/browsers/7/cdp',
      token: 'abcdef0123456789',
    },
    ...overrides,
  };
}

test('buildCdpWsUrl converts http/https cleanly without leaking raw path/token fields', () => {
  assert.equal(
    buildCdpWsUrl('http://127.0.0.1:4100', '/api/browsers/7/cdp', 'tok123'),
    'ws://127.0.0.1:4100/api/browsers/7/cdp?token=tok123',
  );
  assert.equal(
    buildCdpWsUrl('https://remote.example:8443/prefix?foo=1', '/api/browsers/7/cdp', 'tok123'),
    'wss://remote.example:8443/api/browsers/7/cdp?token=tok123',
  );
});

test('browsers list, open, info, release-control, and close call runtime and return lean JSON shapes', async () => {
  // list with explicit --worktree
  const listRuntime = fakeRuntime({
    'browser.list': () => ({
      worktreeId: 3,
      browsers: [
        {
          id: 7,
          worktreeId: 3,
          surfaceId: 11,
          paneId: 19,
          url: 'https://app.local/',
          title: 'App',
          status: 'ready',
          control: UNCLAIMED,
        },
      ],
    }),
  });
  const listRun = await runIsagi(['browsers', 'list', '--worktree', '3', '--json'], {
    runtime: listRuntime,
  });
  assert.equal(listRun.code, 0);
  assert.deepEqual(onlyJsonDocument(listRun.stdout), {
    worktreeId: 3,
    browsers: [
      {
        id: 7,
        worktreeId: 3,
        surfaceId: 11,
        paneId: 19,
        url: 'https://app.local/',
        title: 'App',
        status: 'ready',
        control: UNCLAIMED,
      },
    ],
  });
  assert.deepEqual(listRuntime.calls, [{ endpointId: 'browser.list', args: [{ worktreeId: 3 }] }]);

  // open -> browser.open(initialControl: 'agent') -> browser.info -> lean cdp.wsUrl (local http)
  const openRuntime = fakeRuntime({
    'browser.open': () => ({
      worktreeId: 3,
      surfaceId: 11,
      paneId: 19,
      browserSessionId: 7,
    }),
    'browser.info': () => sampleInfo(),
  });
  const openRun = await runIsagi(
    ['browsers', 'open', 'https://app.local/dashboard', '--worktree', '3', '--json'],
    {
      runtime: openRuntime,
      env: { ISAGI_RUNTIME_URL: 'http://127.0.0.1:4100' },
    },
  );
  assert.equal(openRun.code, 0);
  const openDoc = onlyJsonDocument(openRun.stdout) as Record<string, unknown>;
  assert.deepEqual(openDoc.cdp, {
    wsUrl: 'ws://127.0.0.1:4100/api/browsers/7/cdp?token=abcdef0123456789',
  });
  assert.deepEqual(openRuntime.calls, [
    {
      endpointId: 'browser.open',
      args: [
        {
          worktreeId: 3,
          placement: { kind: 'new_surface' },
          initialUrl: 'https://app.local/dashboard',
          initialControl: 'agent',
        },
      ],
    },
    { endpointId: 'browser.info', args: [{ browserSessionId: 7 }] },
  ]);

  // info against remote https runtime -> wss://
  const infoRuntime = fakeRuntime({
    'browser.info': () => sampleInfo(),
  });
  const infoRun = await runIsagi(['browsers', 'info', '7', '--json'], {
    runtime: infoRuntime,
    env: { ISAGI_RUNTIME_URL: 'https://remote.example' },
  });
  assert.equal(infoRun.code, 0);
  const infoDoc = onlyJsonDocument(infoRun.stdout) as { cdp: Record<string, unknown> };
  assert.deepEqual(infoDoc.cdp, {
    wsUrl: 'wss://remote.example/api/browsers/7/cdp?token=abcdef0123456789',
  });
  assert.equal('token' in infoDoc.cdp, false);
  assert.equal('path' in infoDoc.cdp, false);

  // release-control
  const releaseRuntime = fakeRuntime({
    'browser.releaseControl': () => ({
      browserSessionId: 7,
      released: true,
      control: UNCLAIMED,
    }),
  });
  const releaseRun = await runIsagi(['browsers', 'release-control', '7', '--json'], {
    runtime: releaseRuntime,
  });
  assert.equal(releaseRun.code, 0);
  assert.deepEqual(onlyJsonDocument(releaseRun.stdout), {
    browserSessionId: 7,
    released: true,
    control: UNCLAIMED,
  });
  assert.deepEqual(releaseRuntime.calls, [
    {
      endpointId: 'browser.releaseControl',
      args: [{ browserSessionId: 7 }, { actor: 'agent' }],
    },
  ]);

  // close
  const closeRuntime = fakeRuntime({
    'browser.close': () => ({
      browserSessionId: 7,
      surfaceId: 11,
      paneId: 19,
      closed: true,
      deletedSurface: true,
    }),
  });
  const closeRun = await runIsagi(['browsers', 'close', '7', '--json'], {
    runtime: closeRuntime,
  });
  assert.equal(closeRun.code, 0);
  assert.deepEqual(onlyJsonDocument(closeRun.stdout), {
    browserSessionId: 7,
    surfaceId: 11,
    paneId: 19,
    closed: true,
    deletedSurface: true,
  });
});

test('browsers request-control handles granted, denied, timeout, failed event, and abrupt EOF', async () => {
  for (const outcome of ['granted', 'denied', 'timeout'] as const) {
    const finalControl = outcome === 'granted' ? AGENT_HELD : HUMAN_HELD;
    const rt = fakeRuntime(
      {},
      {},
      {
        'browser.requestControl': () =>
          Stream.fromIterable([
            {
              type: 'pending',
              requestId: 'req-1',
              expiresAt: '2026-12-31T18:30:00.000Z',
              control: HUMAN_HELD,
            },
            {
              type: outcome,
              control: finalControl,
            },
          ]),
      },
    );
    const run = await runIsagi(['browsers', 'request-control', '7', '--timeout', '60', '--json'], {
      runtime: rt,
    });
    assert.equal(run.code, 0);
    assert.deepEqual(onlyJsonDocument(run.stdout), {
      outcome,
      browserSessionId: 7,
      control: finalControl,
    });
    assert.deepEqual(rt.calls, [
      {
        endpointId: 'browser.requestControl',
        args: [{ browserSessionId: 7 }, { timeoutSeconds: 60 }],
      },
    ]);
  }

  // `failed` stream event translates into standard CLI API error with recovery hint
  const failedRt = fakeRuntime(
    {},
    {},
    {
      'browser.requestControl': () =>
        Stream.make({
          type: 'failed',
          error: {
            code: 'BROWSER_CONTROL_HELD_BY_AGENT',
            status: 423,
            message: 'Browser control is currently held by an agent.',
            requestId: 'req-err-1',
            data: { browserSessionId: 7, leaseExpiresAt: '2026-12-31T18:10:00.000Z' },
          },
        }),
    },
  );
  const failedRun = await runIsagi(['browsers', 'request-control', '7', '--json'], {
    runtime: failedRt,
  });
  assert.notEqual(failedRun.code, 0);
  const failedDoc = onlyJsonDocument(failedRun.stdout) as {
    error: { code: string; recovery: string; requestId: string };
  };
  assert.equal(failedDoc.error.code, 'BROWSER_CONTROL_HELD_BY_AGENT');
  assert.equal(failedDoc.error.requestId, 'req-err-1');
  assert.match(failedDoc.error.recovery, /isagi browsers wait/u);

  // Abrupt EOF without final item -> transport error (runtime_unreachable)
  const eofRt = fakeRuntime(
    {},
    {},
    {
      'browser.requestControl': () =>
        Stream.make({
          type: 'pending',
          requestId: 'req-eof',
          expiresAt: '2026-12-31T18:30:00.000Z',
          control: HUMAN_HELD,
        }),
    },
  );
  const eofRun = await runIsagi(['browsers', 'request-control', '7', '--json'], {
    runtime: eofRt,
  });
  assert.notEqual(eofRun.code, 0);
  const eofDoc = onlyJsonDocument(eofRun.stdout) as { error: { code: string } };
  assert.equal(eofDoc.error.code, 'runtime_unreachable');

  // Stream error after `granted` is ignored because stream stops at first final item
  const postFinalErrRt = fakeRuntime(
    {},
    {},
    {
      'browser.requestControl': () =>
        Stream.make({ type: 'granted', control: AGENT_HELD }).pipe(
          Stream.concat(
            Stream.fail(
              new RuntimeTransportError({
                endpointId: 'browser.requestControl',
                cause: new Error('trailing reset'),
              }),
            ),
          ),
        ),
    },
  );
  const postFinalRun = await runIsagi(['browsers', 'request-control', '7', '--json'], {
    runtime: postFinalErrRt,
  });
  assert.equal(postFinalRun.code, 0);
  assert.deepEqual(onlyJsonDocument(postFinalRun.stdout), {
    outcome: 'granted',
    browserSessionId: 7,
    control: AGENT_HELD,
  });
});

test('browsers wait polls browser.info every 500 ms with makeWarpClock until unclaimed or timeout', async () => {
  // Transitions to unclaimed on 3rd poll
  let calls = 0;
  const warp1 = makeWarpClock(1_000);
  const rt1 = fakeRuntime({
    'browser.info': () => {
      calls += 1;
      return sampleInfo({ control: calls < 3 ? HUMAN_HELD : UNCLAIMED });
    },
  });
  const run1 = await runIsagi(['browsers', 'wait', '7', '--timeout', '10', '--json'], {
    runtime: rt1,
    clock: warp1.clock,
  });
  assert.equal(run1.code, 0);
  assert.deepEqual(onlyJsonDocument(run1.stdout), {
    outcome: 'unclaimed',
    browserSessionId: 7,
    control: UNCLAIMED,
  });
  assert.deepEqual(warp1.sleeps, [500, 500]);

  // Times out cleanly when pane stays held
  const warp2 = makeWarpClock(0);
  const rt2 = fakeRuntime({
    'browser.info': () => sampleInfo({ control: AGENT_HELD }),
  });
  const run2 = await runIsagi(['browsers', 'wait', '7', '--timeout', '2', '--json'], {
    runtime: rt2,
    clock: warp2.clock,
  });
  assert.equal(run2.code, 0);
  assert.deepEqual(onlyJsonDocument(run2.stdout), {
    outcome: 'timeout',
    browserSessionId: 7,
    control: AGENT_HELD,
  });
  assert.deepEqual(warp2.sleeps, [500, 500, 500, 500]);
});

test('recovery hints cover all browser control and host error codes', async () => {
  assert.match(runtimeRecovery({ code: 'BROWSER_CONTROL_HELD_BY_HUMAN' }), /request-control/u);
  assert.match(runtimeRecovery({ code: 'BROWSER_CONTROL_HELD_BY_AGENT' }), /browsers wait/u);
  assert.match(
    runtimeRecovery({ code: 'browser_rejected', reason: 'browser_not_running' }),
    /request-control/u,
  );
  assert.match(
    runtimeRecovery({ code: 'browser_rejected', reason: 'browser_starting' }),
    /starting/u,
  );
  assert.match(
    runtimeRecovery({ code: 'browser_rejected', reason: 'control_request_pending' }),
    /already pending/u,
  );
  assert.match(
    runtimeRecovery({ code: 'browser_rejected', reason: 'target_not_found' }),
    /browsers list/u,
  );
  assert.match(runtimeRecovery({ code: 'browser_launch_failed' }), /browserSessionId/u);
  assert.match(runtimeRecovery({ code: 'browser_host_setup_required' }), /missingLibraries/u);

  // Also verify through runIsagi error envelope
  const rt = fakeRuntime({
    'browser.releaseControl': () =>
      fail(
        new RuntimeApiError({
          endpointId: 'browser.releaseControl',
          apiError: {
            code: 'BROWSER_CONTROL_HELD_BY_HUMAN',
            status: 423,
            message: 'Browser control is currently held by a human.',
            requestId: 'req-423',
            data: { browserSessionId: 7, idleExpiresAt: '2026-12-31T18:30:00.000Z' },
          },
        }),
      ),
  });
  const res = await runIsagi(['browsers', 'release-control', '7', '--json'], { runtime: rt });
  assert.notEqual(res.code, 0);
  const doc = onlyJsonDocument(res.stdout) as { error: { code: string; recovery: string } };
  assert.equal(doc.error.code, 'BROWSER_CONTROL_HELD_BY_HUMAN');
  assert.match(doc.error.recovery, /request-control/u);
});

test('child process SIGINT (130), SIGTERM (143), SIGKILL withdraw server SSE request, and second signal force-kills', async () => {
  const processModuleUrl = new URL('../process.ts', import.meta.url).href;
  const cliRoot = fileURLToPath(new URL('../..', import.meta.url));

  let activeRequests = 0;
  let onStreamOpened: (() => void) | null = null;
  let onStreamClosed: (() => void) | null = null;

  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/v1/browser/sessions/7/control/requests') {
      activeRequests += 1;
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(
        `data: ${JSON.stringify({
          type: 'pending',
          requestId: 'req-live',
          expiresAt: '2026-12-31T18:30:00.000Z',
          control: HUMAN_HELD,
        })}\n\n`,
      );
      onStreamOpened?.();
      req.once('close', () => {
        activeRequests = Math.max(0, activeRequests - 1);
        onStreamClosed?.();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const runtimeUrl = `http://127.0.0.1:${port}`;

  const spawnRequestControl = () => {
    const opened = new Promise<void>((resolve) => {
      onStreamOpened = resolve;
    });
    const closed = new Promise<void>((resolve) => {
      onStreamClosed = resolve;
    });
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import { runCliProcess } from ${JSON.stringify(processModuleUrl)};
         runCliProcess(['browsers', 'request-control', '7', '--json'], {});`,
      ],
      {
        cwd: cliRoot,
        env: { ...process.env, ISAGI_RUNTIME_URL: runtimeUrl },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const exited = new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    return { child, opened, closed, exited, getOut: () => ({ stdout, stderr }) };
  };

  try {
    // 1. SIGINT -> exit 130, zero stdout/stderr, server SSE closed
    const s1 = spawnRequestControl();
    await s1.opened;
    assert.equal(activeRequests, 1);
    s1.child.kill('SIGINT');
    const [e1] = await Promise.all([s1.exited, s1.closed]);
    assert.equal(e1.code, 130);
    assert.equal(s1.getOut().stdout, '');
    assert.equal(s1.getOut().stderr, '');
    assert.equal(activeRequests, 0);

    // 2. SIGTERM -> exit 143, zero stdout/stderr, server SSE closed
    const s2 = spawnRequestControl();
    await s2.opened;
    s2.child.kill('SIGTERM');
    const [e2] = await Promise.all([s2.exited, s2.closed]);
    assert.equal(e2.code, 143);
    assert.equal(s2.getOut().stdout, '');
    assert.equal(s2.getOut().stderr, '');
    assert.equal(activeRequests, 0);

    // 3. SIGKILL -> server SSE closed immediately
    const s3 = spawnRequestControl();
    await s3.opened;
    s3.child.kill('SIGKILL');
    const [e3] = await Promise.all([s3.exited, s3.closed]);
    assert.equal(e3.signal, 'SIGKILL');
    assert.equal(activeRequests, 0);

    // 4. Second SIGINT force-kills immediately if cleanup hangs
    const opened4 = new Promise<void>((resolve) => {
      onStreamOpened = resolve;
    });
    const closed4 = new Promise<void>((resolve) => {
      onStreamClosed = resolve;
    });
    const hanging = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import { runCliProcess } from ${JSON.stringify(processModuleUrl)};
         // Keep process alive even after abort resolves so a second SIGINT must hit Node default termination.
         setInterval(() => {}, 10_000);
         runCliProcess(['browsers', 'request-control', '7', '--json'], {});`,
      ],
      {
        cwd: cliRoot,
        env: { ...process.env, ISAGI_RUNTIME_URL: runtimeUrl },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const hangExited = new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolve) => {
      hanging.once('exit', (code, signal) => resolve({ code, signal }));
    });
    await opened4;
    hanging.kill('SIGINT');
    await closed4;
    hanging.kill('SIGINT');
    const e4 = await hangExited;
    assert.equal(e4.signal, 'SIGINT');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
