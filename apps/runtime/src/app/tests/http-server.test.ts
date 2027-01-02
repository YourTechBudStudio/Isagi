import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Cause, ConfigProvider, Effect, Exit, Layer } from 'effect';

import type { PtyWebSocketOutputMessage } from '@isagi/shared/contracts';

import { expectNoNewHandles, makeLogCapture } from '../../../test/test-support.js';
import { CliAccess } from '../../cli-access/index.js';
import { noCliAccess } from '../../cli-access/testing.js';
import { WebRootUnusable, webUiContentSecurityPolicy } from '../../web-ui/index.js';
import { HttpServerLayer } from '../http-server.js';
import { launchInputsLayer } from '../launch.js';
import {
  bootRuntime,
  testAppLayer,
  testRuntimeLaunch,
  type BootedRuntime,
} from './runtime-harness.js';

test('runtime server registers PTY routes after the websocket plugin is ready', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-ws-'));
  let runtime: BootedRuntime | undefined;

  try {
    runtime = await bootRuntime({ dataDirectory: dataRoot });
    const socket = new WebSocket(agentSessionPtyWebSocketUrl(runtime.url, 1));
    try {
      await waitForSocketOpen(socket);
      const message = await waitForSocketMessage(socket);

      // The runtime emits a stable error code; user-facing wording lives in web copy.
      assert.equal(message.type, 'error');
      assert.equal(message.type === 'error' ? message.code : undefined, 'attach_token_missing');
    } finally {
      socket.close();
    }
  } finally {
    await runtime?.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('runtime HTTP CORS emits an allow origin only for the exact configured origin', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-origin-'));
  let runtime: BootedRuntime | undefined;

  try {
    runtime = await bootRuntime({
      dataDirectory: dataRoot,
      allowedOrigins: ['http://127.0.0.1:43129'],
    });
    const server = runtime.server;
    const allowed = await server.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { origin: 'http://127.0.0.1:43129' },
    });
    const rejected = await server.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { origin: 'http://127.0.0.1:43130' },
    });
    assert.equal(allowed.headers['access-control-allow-origin'], 'http://127.0.0.1:43129');
    assert.equal(rejected.headers['access-control-allow-origin'], undefined);
  } finally {
    await runtime?.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('the Host guard refuses an unlisted host on every route, upgrade and preflight', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-host-'));
  let runtime: BootedRuntime | undefined;

  try {
    runtime = await bootRuntime({
      dataDirectory: dataRoot,
      allowedOrigins: ['http://127.0.0.1:43129'],
    });
    const server = runtime.server;

    const refused = await server.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { host: 'evil.test' },
    });
    assert.equal(refused.statusCode, 403);
    const { error } = refused.json<{ error: { code: string; data: unknown } }>();
    assert.equal(error.code, 'api_host_not_allowed');
    assert.deepEqual(error.data, { host: 'evil.test' });

    // Unknown routes too: the guard reaches the not-found context, so a refused host never learns what exists.
    const unknown = await server.inject({
      method: 'GET',
      url: '/nope',
      headers: { host: 'evil.test' },
    });
    assert.equal(unknown.statusCode, 403);
    assert.equal(unknown.json<{ error: { code: string } }>().error.code, 'api_host_not_allowed');

    // A preflight from a refused host is refused before CORS can answer it.
    const preflight = await server.inject({
      method: 'OPTIONS',
      url: '/api/v1/health',
      headers: {
        host: 'evil.test',
        origin: 'http://127.0.0.1:43129',
        'access-control-request-method': 'GET',
      },
    });
    assert.equal(preflight.statusCode, 403);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);

    const loopback = await server.inject({ method: 'GET', url: '/api/v1/health' });
    assert.equal(loopback.statusCode, 200);

    // `injectWS` sends no Host of its own, so each upgrade names the one under test.
    await assert.rejects(
      server.injectWS('/api/v1/events', { headers: { host: 'evil.test' } }),
      /403/,
    );
    const socket = await server.injectWS('/api/v1/events', { headers: { host: '127.0.0.1' } });
    socket.terminate();
  } finally {
    await runtime?.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

/** A real upgrade to the listening runtime: `injectWS` has no socket for the editor proxy to pipe. */
function rawUpgrade(url: string, path: string, host: string) {
  const { port } = new URL(url);
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      path,
      agent: false,
      headers: {
        host,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': randomBytes(16).toString('base64'),
      },
    });
    request.on('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new Error('Unexpected upgrade'));
    });
    request.on('response', (response) => {
      let body = '';
      response.on('data', (chunk: Buffer) => (body += chunk.toString()));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on('error', reject);
    request.end();
  });
}

test('the editor proxy is admitted only through the Host guard', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-editor-proxy-'));
  let runtime: BootedRuntime | undefined;
  try {
    writeFileSync(
      join(dataRoot, 'config.yaml'),
      'server:\n  allowedHosts:\n    - vm.example.test\n',
    );
    runtime = await bootRuntime({ dataDirectory: dataRoot });

    const refused = await rawUpgrade(runtime.url, '/editor/1/x', 'evil.test');
    assert.equal(refused.status, 403);
    assert.equal(
      (JSON.parse(refused.body) as { error: { code: string } }).error.code,
      'api_host_not_allowed',
    );
    for (const host of ['vm.example.test', '127.0.0.1']) {
      const admitted = await rawUpgrade(runtime.url, '/editor/1/x', host);
      assert.equal(admitted.status, 503, host);
      const { error } = JSON.parse(admitted.body) as { error: { code: string; data: unknown } };
      assert.equal(error.code, 'editor_proxy_unavailable');
      assert.deepEqual(error.data, { reason: 'not_running', editorContextId: 1 });
    }

    const plain = await runtime.server.inject({
      method: 'GET',
      url: '/editor/1/x',
      headers: { host: 'evil.test' },
    });
    assert.equal(plain.statusCode, 403);
  } finally {
    await runtime?.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test("the runtime's own non-loopback address is refused until it is listed (D1)", async () => {
  // What a PTY's ISAGI_RUNTIME_URL produces under `--host 192.168.1.20`, sent to a loopback-bound runtime, so the
  // rule is exercised without binding a LAN address.
  for (const [allowedHosts, expected] of [
    [undefined, 403],
    [['192.168.1.20', 'VM.Example.test'], 200],
  ] as const) {
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-d1-'));
    let runtime: BootedRuntime | undefined;
    try {
      if (allowedHosts !== undefined) {
        writeFileSync(
          join(dataRoot, 'config.yaml'),
          `server:\n  allowedHosts:\n${allowedHosts.map((entry) => `    - ${entry}\n`).join('')}`,
          'utf8',
        );
      }
      const booted = await bootRuntime({ dataDirectory: dataRoot });
      runtime = booted;
      const port = new URL(booted.url).port;
      for (const host of [`192.168.1.20:${port}`, 'vm.example.test']) {
        const response = await booted.server.inject({
          method: 'GET',
          url: '/api/v1/health',
          headers: { host },
        });
        assert.equal(response.statusCode, expected, `${host} with ${JSON.stringify(allowedHosts)}`);
      }
    } finally {
      await runtime?.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }
});

test('the web build is served with the CSP, documents are rendered with the theme and never cached, and page misses fall back to them', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-ui-on-'));
  const webRoot = join(dataRoot, 'web');
  const sourceDocument = '<!doctype html><html lang="en"><title>Isagi</title></html>';
  const documentBody =
    '<!doctype html><html data-theme="dark" lang="en"><title>Isagi</title></html>';
  let runtime: BootedRuntime | undefined;
  try {
    mkdirSync(join(webRoot, 'assets'), { recursive: true });
    writeFileSync(join(webRoot, 'index.html'), sourceDocument);
    writeFileSync(join(webRoot, 'assets', 'a.js'), 'export {};');
    writeFileSync(
      join(dataRoot, 'config.yaml'),
      'appearance:\n  theme: dark\nserver:\n  allowedHosts:\n    - vm.example.test\n',
    );
    runtime = await bootRuntime({
      dataDirectory: dataRoot,
      webRoot: { value: webRoot, source: 'flag', name: '--web-root' },
    });
    const server = runtime.server;

    // The raw index.html is never sent: `/` and `/index.html` are the rendered document too.
    for (const url of ['/', '/?x=1', '/index.html', '/deep/path', '/apiary?x=1']) {
      const page = await server.inject({ method: 'GET', url });
      assert.equal(page.statusCode, 200, url);
      assert.equal(page.body, documentBody, url);
      assert.equal(page.headers['content-security-policy'], webUiContentSecurityPolicy, url);
      assert.equal(page.headers['cache-control'], 'no-store', url);
      assert.match(String(page.headers['content-type']), /^text\/html/, url);
    }
    const asset = await server.inject({ method: 'GET', url: '/assets/a.js' });
    assert.equal(asset.statusCode, 200);
    assert.equal(asset.body, 'export {};');
    assert.equal(asset.headers['content-security-policy'], webUiContentSecurityPolicy);
    assert.notEqual(asset.headers['cache-control'], 'no-store');
    writeFileSync(join(webRoot, 'assets', 'large.js'), 'export const a = 1;\n'.repeat(500));
    const largeAsset = await server.inject({
      method: 'GET',
      url: '/assets/large.js',
      headers: { 'accept-encoding': 'gzip' },
    });
    assert.equal(largeAsset.headers['content-encoding'], 'gzip');
    assert.equal(largeAsset.headers['content-security-policy'], webUiContentSecurityPolicy);
    assert.ok(largeAsset.rawPayload.byteLength < 1_000);
    for (const url of ['/', '/deep/path']) {
      const head = await server.inject({ method: 'HEAD', url });
      assert.equal(head.statusCode, 200, url);
      assert.equal(head.headers['content-security-policy'], webUiContentSecurityPolicy, url);
      assert.equal(head.headers['cache-control'], 'no-store', url);
    }

    // API, editor and missing-file misses, and anything but GET/HEAD, stay contract errors: never HTML.
    for (const [method, url] of [
      ['GET', '/api/v1/nope'],
      ['GET', '/api'],
      ['GET', '/editor/1'],
      ['GET', '/assets/missing.js'],
      ['GET', '/favicon.ico'],
      ['POST', '/x'],
    ] as const) {
      const miss = await server.inject({ method, url });
      assert.equal(miss.statusCode, 404, `${method} ${url}`);
      assert.equal(miss.json<{ error: { code: string } }>().error.code, 'api_route_not_found');
      assert.equal(miss.headers['content-security-policy'], undefined, `${method} ${url}`);
    }
    assert.equal((await server.inject({ method: 'GET', url: '/api/v1/health' })).statusCode, 200);

    // One admission path: the Host guard covers the static files and the fallback too.
    for (const url of ['/', '/deep/path', '/assets/a.js']) {
      const refused = await server.inject({ method: 'GET', url, headers: { host: 'evil.test' } });
      assert.equal(refused.statusCode, 403, url);
      assert.equal(refused.json<{ error: { code: string } }>().error.code, 'api_host_not_allowed');
    }
    const listed = await server.inject({
      method: 'GET',
      url: '/',
      headers: { host: 'vm.example.test' },
    });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.body, documentBody);

    // Rebuilding the web root updates the served document without restarting the runtime.
    writeFileSync(
      join(webRoot, 'index.html'),
      '<!doctype html><html lang="en"><script src="./assets/b.js"></script></html>',
    );
    writeFileSync(join(webRoot, 'assets', 'b.js'), 'export const v = 2;');
    rmSync(join(webRoot, 'assets', 'a.js'));
    const rebuiltBody =
      '<!doctype html><html data-theme="dark" lang="en"><script src="./assets/b.js"></script></html>';
    for (const url of ['/', '/index.html', '/deep/path']) {
      const page = await server.inject({ method: 'GET', url });
      assert.equal(page.statusCode, 200, url);
      assert.equal(page.body, rebuiltBody, url);
    }
    assert.equal((await server.inject({ method: 'GET', url: '/assets/b.js' })).statusCode, 200);
    assert.equal((await server.inject({ method: 'GET', url: '/assets/a.js' })).statusCode, 404);
  } finally {
    await runtime?.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('a missing or broken index.html after startup answers 503 web_ui_unavailable without leaking paths, logs the detail, and recovers', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-ui-unavailable-'));
  const webRoot = join(dataRoot, 'web');
  const logs = makeLogCapture();
  let runtime: BootedRuntime | undefined;
  try {
    mkdirSync(webRoot, { recursive: true });
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><html><title>v1</title></html>');
    runtime = await bootRuntime({
      dataDirectory: dataRoot,
      webRoot: { value: webRoot, source: 'flag', name: '--web-root' },
      extraLayer: logs.layer,
    });
    const server = runtime.server;

    // Mid-rebuild: index.html temporarily removed.
    rmSync(join(webRoot, 'index.html'));
    for (const url of ['/', '/index.html', '/deep/path']) {
      const response = await server.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 503, url);
      assert.equal(response.headers['cache-control'], 'no-store', url);
      const body = response.json<{ error: { code: string; status: number; message: string } }>();
      assert.equal(body.error.code, 'web_ui_unavailable', url);
      assert.equal(body.error.status, 503, url);
      assert.ok(!response.body.includes(webRoot), `response must not leak path: ${response.body}`);
      assert.ok(!response.body.includes(dataRoot), `response must not leak path: ${response.body}`);
    }
    const missingLog = logs.lines.find(
      (entry) => entry.level === 'Warn' && entry.message === 'Web UI document unavailable',
    );
    assert.ok(missingLog, 'expected a WARN log for the missing document');
    assert.equal(missingLog.annotations.webRoot, webRoot);
    assert.match(String(missingLog.annotations.detail), /ENOENT/);

    // Partial/corrupted write: index.html present but without <html>.
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><body>partial</body>');
    const broken = await server.inject({ method: 'GET', url: '/' });
    assert.equal(broken.statusCode, 503);
    assert.equal(broken.json<{ error: { code: string } }>().error.code, 'web_ui_unavailable');
    assert.ok(!broken.body.includes(webRoot));

    // Rebuild finishes: serving recovers immediately.
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><html><title>v2</title></html>');
    for (const url of ['/', '/index.html', '/deep/path']) {
      const recovered = await server.inject({ method: 'GET', url });
      assert.equal(recovered.statusCode, 200, url);
      assert.equal(
        recovered.body,
        '<!doctype html><html data-theme="light"><title>v2</title></html>',
        url,
      );
    }
  } finally {
    await runtime?.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('the document carries each configured theme, and the default without a config', async () => {
  for (const [config, theme] of [
    ['appearance:\n  theme: light\n', 'light'],
    ['appearance:\n  theme: dark\n', 'dark'],
    [undefined, 'light'],
  ] as const) {
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-ui-theme-'));
    let runtime: BootedRuntime | undefined;
    try {
      if (config !== undefined) writeFileSync(join(dataRoot, 'config.yaml'), config);
      runtime = await bootRuntime({ dataDirectory: dataRoot });
      for (const url of ['/', '/index.html', '/deep/path']) {
        const page = await runtime.server.inject({ method: 'GET', url });
        assert.match(page.body, new RegExp(`<html data-theme="${theme}"`), `${theme} ${url}`);
      }
    } finally {
      await runtime?.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }
});

test('a legacy server.serveWebUi key, true or false, still starts and the UI is served', async () => {
  for (const value of ['true', 'false']) {
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-ui-legacy-'));
    let runtime: BootedRuntime | undefined;
    try {
      writeFileSync(join(dataRoot, 'config.yaml'), `server:\n  serveWebUi: ${value}\n`);
      runtime = await bootRuntime({ dataDirectory: dataRoot });
      const page = await runtime.server.inject({ method: 'GET', url: '/' });
      assert.equal(page.statusCode, 200, value);
      assert.match(page.body, /<html data-theme=/, value);
    } finally {
      await runtime?.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }
});

test('an unusable or missing web root fails startup with WebRootUnusable', async () => {
  for (const webRoot of [undefined, 'absent'] as const) {
    const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-ui-bad-'));
    try {
      await assert.rejects(
        bootRuntime({
          dataDirectory: dataRoot,
          webRoot:
            webRoot === undefined
              ? undefined
              : { value: join(dataRoot, webRoot), source: 'flag', name: '--web-root' },
        }),
        (error: unknown) => {
          assert.ok(error instanceof WebRootUnusable, String(error));
          assert.match(error.message, /web root/);
          return true;
        },
      );
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  }
});

test('with login off, auth.session reports none, login and logout do not exist, and the log says so', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-auth-off-'));
  const logs = makeLogCapture();
  let runtime: BootedRuntime | undefined;
  try {
    runtime = await bootRuntime({ dataDirectory: dataRoot, extraLayer: logs.layer });
    const server = runtime.server;
    const session = await server.inject({ method: 'GET', url: '/api/v1/auth/session' });
    assert.equal(session.statusCode, 200);
    assert.deepEqual(session.json<{ data: unknown }>().data, { credential: 'none' });
    for (const url of ['/api/v1/auth/login', '/api/v1/auth/logout']) {
      const missing = await server.inject({ method: 'POST', url, payload: {} });
      assert.equal(missing.statusCode, 404, url);
      assert.equal(missing.json<{ error: { code: string } }>().error.code, 'api_route_not_found');
    }
    assert.equal(
      (await server.inject({ method: 'GET', url: '/api/v1/workspace' })).statusCode,
      200,
    );
    assert.ok(logs.lines.some((line) => line.message === 'Runtime login is off'));
  } finally {
    await runtime?.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('a loopback runtime logs no exposure warning', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-warnings-'));
  const logs = makeLogCapture();
  let runtime: BootedRuntime | undefined;

  try {
    runtime = await bootRuntime({ dataDirectory: dataRoot, extraLayer: logs.layer });
    assert.ok(logs.lines.some((line) => line.message === 'Runtime listen settings'));
    assert.deepEqual(
      logs.lines.filter((line) => line.message.includes('beyond loopback')),
      [],
    );
  } finally {
    await runtime?.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('a route handler log reaches the runtime logger with the request annotations', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-logger-'));
  const previousDebug = process.env.ISAGI_RUNTIME_DEBUG;
  process.env.ISAGI_RUNTIME_DEBUG = '1';
  // `RuntimeLogger` writes `Debug` entries through `console.debug`; record them instead of printing.
  const originalDebug = console.debug;
  const lines: string[] = [];
  console.debug = (...args: ReadonlyArray<unknown>) => {
    lines.push(args.map(String).join(' '));
  };
  let runtime: BootedRuntime | undefined;

  try {
    runtime = await bootRuntime({ dataDirectory: dataRoot });
    const server = runtime.server;
    // A base directory that does not exist: the handler logs why the listing is empty and still answers.
    const response = await server.inject({
      method: 'POST',
      url: '/api/v1/paths/suggestions',
      payload: { input: `${join(dataRoot, 'no-such-directory')}/` },
    });
    const payload = response.json() as { meta?: { requestId?: string } };
    assert.equal(response.statusCode, 200);

    const line = lines.find((entry) => entry.includes('message=paths.listing_failed'));
    assert.ok(line, 'the handler log reached the runtime logger');
    assert.match(line, /^timestamp=\S+ level=DEBUG /, 'as one logfmt line at Debug');
    assert.match(line, /endpointId=paths\.suggestions/);
    assert.ok(line.includes(`requestId=${payload.meta?.requestId}`), line);
  } finally {
    console.debug = originalDebug;
    restoreEnvironment('ISAGI_RUNTIME_DEBUG', previousDebug);
    await runtime?.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('startup failure after listen closes Fastify and disposes the runtime', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-server-startup-failure-'));
  const released: string[] = [];
  let listeningUrl: string | undefined;
  // The first startup step after `listen` fails. Its service is provided around the server, beside the app layer, so
  // its release shows the runtime's services were released too.
  const failingStartupStep = Layer.effect(
    CliAccess,
    Effect.acquireRelease(
      Effect.succeed(
        CliAccess.of({
          ...noCliAccess,
          publishRuntimeUrl: (url) =>
            Effect.sync(() => {
              listeningUrl = url;
            }).pipe(Effect.andThen(Effect.die(new Error('startup step failed')))),
        }),
      ),
      () => Effect.sync(() => released.push('runtime services')),
    ),
  );
  const server = HttpServerLayer.pipe(
    Layer.provide(failingStartupStep),
    Layer.provide(testAppLayer()),
    Layer.provide(launchInputsLayer(testRuntimeLaunch({ dataDirectory: dataRoot }))),
  );
  const logs = makeLogCapture();

  try {
    const exit = await Effect.runPromise(
      expectNoNewHandles(Effect.exit(Effect.scoped(Layer.build(server)))).pipe(
        Effect.provide(logs.layer),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
      ),
    );

    assert.ok(Exit.isFailure(exit), 'startup fails');
    assert.match(Cause.pretty(exit.cause), /startup step failed/);
    assert.ok(listeningUrl, 'the server was listening when startup failed');
    await assert.rejects(fetch(`${listeningUrl}/api/v1/health`), 'Fastify no longer listens');
    assert.deepEqual(released, ['runtime services']);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

function restoreEnvironment(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

test('closing HttpServerLayer during a long HTTP commands/stop escalates inside the shutdown budget', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-http-stop-shutdown-'));
  const projectRoot = mkdtempSync(join(tmpdir(), 'isagi-runtime-http-stop-project-'));
  let runtime: BootedRuntime | undefined;

  try {
    mkdirSync(join(projectRoot, '.isagi'), { recursive: true });
    writeFileSync(
      join(projectRoot, '.isagi', 'config.yaml'),
      'commands:\n  - name: slow-stop\n    command: trap "" TERM; sleep 30\n    gracePeriod: 30s\n',
    );
    runtime = await bootRuntime({ dataDirectory: dataRoot });

    const added = await runtime.server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: projectRoot },
    });
    assert.equal(added.statusCode, 200);
    const workspace = await runtime.server.inject({ method: 'GET', url: '/api/v1/workspace' });
    assert.equal(workspace.statusCode, 200);
    const worktreeId = workspace.json<{
      data: { projects: ReadonlyArray<{ worktrees: ReadonlyArray<{ id: number }> }> };
    }>().data.projects[0]?.worktrees[0]?.id;
    assert.ok(worktreeId, 'expected project root worktree');

    const started = await runtime.server.inject({
      method: 'POST',
      url: `/api/v1/worktrees/${worktreeId}/commands/run`,
      payload: { commandName: 'slow-stop' },
    });
    assert.equal(started.statusCode, 200);

    // Give the shell time to install `trap "" TERM`, then issue a real HTTP stop
    // so the request fiber is actively waiting inside the 30s graceful timeout.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const stopRequest = fetch(`${runtime.url}/api/v1/worktrees/${worktreeId}/commands/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandName: 'slow-stop' }),
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));

    const closeStartedAt = Date.now();
    await runtime.close();
    const closeElapsedMs = Date.now() - closeStartedAt;
    runtime = undefined;
    await stopRequest;

    assert.ok(
      closeElapsedMs < 2_500,
      `expected runtime shutdown during 30s HTTP stop to finish within budget, took ${closeElapsedMs}ms`,
    );
  } finally {
    await runtime?.close();
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

function agentSessionPtyWebSocketUrl(runtimeUrl: string, agentSessionId: number) {
  const url = new URL(`/api/v1/agent-sessions/${agentSessionId}/attach`, runtimeUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

function waitForSocketOpen(socket: WebSocket) {
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Timed out waiting for PTY websocket open.')),
      1_000,
    );
    socket.addEventListener(
      'open',
      () => {
        clearTimeout(timeout);
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      'error',
      () => {
        clearTimeout(timeout);
        reject(new Error('PTY websocket errored before opening.'));
      },
      { once: true },
    );
  });
}

function waitForSocketMessage(socket: WebSocket) {
  return new Promise<PtyWebSocketOutputMessage>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Timed out waiting for PTY websocket message.')),
      1_000,
    );
    socket.addEventListener(
      'message',
      (event) => {
        clearTimeout(timeout);
        resolve(JSON.parse(String(event.data)) as PtyWebSocketOutputMessage);
      },
      { once: true },
    );
  });
}
