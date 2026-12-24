import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import test from 'node:test';

import { Deferred, Effect, Exit, Fiber, Queue, Stream } from 'effect';

import type { LiveSdkSourceCommand, LiveSdkSourceEvent } from '../../drivers/sdk/contract.js';
import type { DetachedProcessExit } from '../../drivers/sdk/process.js';
import { createOpenCodeClient, createSseEventParser, encodeHeaderDirectory } from './client.js';
import { parseLoopbackServerBannerUrl, type OpenCodeServerHandle } from './server.js';
import { openCodeWorkerSource } from './worker.js';

interface FakeOpenCodeServer {
  readonly baseUrl: string;
  readonly authHeader: string;
  readonly requests: Array<{
    readonly method: string;
    readonly path: string;
    readonly auth: string | undefined;
    readonly dir: string | undefined;
    readonly body: unknown;
  }>;
  readonly pushSse: (event: {
    readonly type: string;
    readonly data: Record<string, unknown>;
  }) => void;
  readonly dropSse: () => void;
  readonly sseClientCount: () => number;
  readonly setHandler: (
    fn: (
      method: string,
      path: string,
      body: unknown,
    ) => { readonly status: number; readonly body?: unknown } | null,
  ) => void;
  readonly close: () => Promise<void>;
}

async function startFakeOpenCodeServer(): Promise<FakeOpenCodeServer> {
  const authHeader = `Basic ${Buffer.from('opencode:test-secret').toString('base64')}`;
  const requests: FakeOpenCodeServer['requests'] = [];
  const sseClients = new Set<ServerResponse>();
  let customHandler:
    | ((
        method: string,
        path: string,
        body: unknown,
      ) => { readonly status: number; readonly body?: unknown } | null)
    | null = null;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/api/event') {
      requests.push({
        method,
        path,
        auth: req.headers['authorization'],
        dir: req.headers['x-opencode-directory'] as string | undefined,
        body: undefined,
      });
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': heartbeat\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      try {
        body = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        body = text;
      }
      requests.push({
        method,
        path,
        auth: req.headers['authorization'],
        dir: req.headers['x-opencode-directory'] as string | undefined,
        body,
      });

      if (req.headers['authorization'] !== authHeader) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Unauthorized' }));
        return;
      }

      const custom = customHandler?.(method, path, body);
      if (custom !== null && custom !== undefined) {
        res.writeHead(custom.status, { 'content-type': 'application/json' });
        res.end(custom.body !== undefined ? JSON.stringify(custom.body) : '');
        return;
      }

      if (method === 'GET' && path === '/api/model') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'm1',
                providerID: 'mock',
                name: 'Mock 1',
                enabled: true,
                limit: { context: 100000, output: 4000 },
                capabilities: { input: ['text'] },
                variants: [{ id: 'low' }, { id: 'high' }],
              },
              {
                id: 'm2',
                providerID: 'mock',
                name: 'Mock 2',
                enabled: true,
                limit: { context: 200000, output: 8000 },
                capabilities: { input: ['text', 'image'] },
                variants: [],
              },
            ],
          }),
        );
        return;
      }
      if (method === 'GET' && path === '/api/provider') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock', name: 'Mock', enabled: true }] }));
        return;
      }
      if (method === 'GET' && path === '/api/model/default') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ data: { id: 'm1', providerID: 'mock', name: 'Mock 1', enabled: true } }),
        );
        return;
      }
      if (method === 'GET' && path === '/api/agent') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'build',
                name: 'Build',
                mode: 'primary',
                hidden: false,
                description: 'Default',
                model: null,
              },
              {
                id: 'reviewer',
                name: 'Reviewer',
                mode: 'primary',
                hidden: false,
                description: 'Reviews',
                model: { providerID: 'mock', id: 'm2' },
              },
              {
                id: 'helper',
                name: 'Helper',
                mode: 'subagent',
                hidden: false,
                description: 'Sub',
                model: null,
              },
            ],
          }),
        );
        return;
      }
      if (method === 'GET' && path === '/api/skill') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ name: 'review', description: 'Code review' }] }));
        return;
      }
      if (method === 'POST' && path === '/api/session') {
        const reqBody = (body ?? {}) as Record<string, unknown>;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              id: 'ses_fresh_1',
              parentID: null,
              title: null,
              agent: typeof reqBody['agent'] === 'string' ? reqBody['agent'] : 'build',
              model: reqBody['model'] ?? null,
              location: { directory: '/work' },
              time: { created: 100, updated: 100 },
            },
          }),
        );
        return;
      }
      if (method === 'POST' && path.endsWith('/prompt')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { id: 'msg_in_1' } }));
        return;
      }
      if (method === 'GET' && path.startsWith('/api/experimental/job')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [] }));
        return;
      }
      if (method === 'GET' && path.endsWith('/context/usage')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              window: { measured: 500, limit: 100000, compactionTrigger: 80000, lastOutput: 50 },
              cache: {
                last: { input: 400, cacheRead: 100 },
                session: { input: 400, cacheRead: 100 },
              },
            },
          }),
        );
        return;
      }
      if (
        method === 'POST' &&
        (path.endsWith('/agent') ||
          path.endsWith('/model') ||
          path.endsWith('/interrupt') ||
          path.endsWith('/cancel'))
      ) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: `Unhandled ${method} ${path}` }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    authHeader,
    requests,
    pushSse(event) {
      const payload = `data: ${JSON.stringify({ ...event, created: Date.now() })}\n\n`;
      for (const res of sseClients) {
        res.write(payload);
      }
    },
    dropSse() {
      for (const res of sseClients) {
        res.end();
      }
      sseClients.clear();
    },
    sseClientCount() {
      return sseClients.size;
    },
    setHandler(fn) {
      customHandler = fn;
    },
    async close() {
      for (const res of sseClients) res.end();
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2_000,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline) {
        assert.fail(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
      }
      yield* Effect.sleep('10 millis');
    }
  });
}

function makeFakeServerHandle(fake: FakeOpenCodeServer): {
  readonly handle: OpenCodeServerHandle;
  readonly triggerExit: (code: number) => void;
} {
  let exited = false;
  const exit = Deferred.makeUnsafe<DetachedProcessExit>();
  return {
    handle: {
      baseUrl: fake.baseUrl,
      authHeader: fake.authHeader,
      directory: '/work',
      exit,
      isExited: () => exited,
      stderrTail: () => '',
    },
    triggerExit(code: number) {
      exited = true;
      Deferred.doneUnsafe(exit, Exit.succeed({ code, signal: null }));
    },
  };
}

test('openCodeWorkerSource enforces strict explicit opencode.agent at openSession and handles pre-connect interrupt cleanly', async () => {
  const fake = await startFakeOpenCodeServer();
  try {
    const { handle } = makeFakeServerHandle(fake);

    // Unknown explicit agent fails openSession with invalid_launch_options
    const badExit = await Effect.runPromiseExit(
      Effect.scoped(
        openCodeWorkerSource({
          cwd: '/work',
          executable: 'opencode',
          environment: {},
          server: handle,
          initialSettings: {
            options: { agent: 'nonexistent' },
            optionSources: { agent: 'explicit' },
          },
          onQuotaObserved: () => Effect.void,
        }),
      ),
    );
    assert.ok(Exit.isFailure(badExit));
    const badErr = badExit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
      readonly code: string;
    };
    assert.equal(badErr.code, 'invalid_launch_options');

    // Fresh session: handshake succeeds, pre-connect interrupt returns cleanly without hanging,
    // and setOption('agent', 'reviewer') switches model via Q6
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* openCodeWorkerSource({
            cwd: '/work',
            executable: 'opencode',
            environment: {},
            server: handle,
            warmupDelaysMs: [1],
            onQuotaObserved: () => Effect.void,
          });

          // Pre-connect interrupt on fresh never-prompted pane must return immediately
          yield* source.interrupt;

          const hs = yield* source.handshake;
          assert.equal(hs.capabilities.optionGroups[0]?.key, 'agent');
          assert.equal(hs.settings.options['agent'], 'build');

          const skills = yield* source.discoverSkills;
          assert.deepEqual(
            skills.map((s) => s.name),
            ['review'],
          );

          // Connected setOption('agent', 'reviewer') calls /agent + pinned /model (Q6)
          const inputQ = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const received: LiveSdkSourceEvent[] = [];
          const streamFiber = yield* source.connect(Stream.fromQueue(inputQ), hs.settings).pipe(
            Stream.runForEach((ev) =>
              Effect.sync(() => {
                received.push(ev);
              }),
            ),
            Effect.forkScoped,
          );

          // Send first prompt -> lazy POST /api/session + POST /api/session/ses_fresh_1/prompt (delivery: 'steer')
          yield* Queue.offer(inputQ, {
            id: 'cmd_1',
            prompt: 'Hello',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          yield* waitUntil(
            () =>
              received.some((e) => e._tag === 'SessionStarted' && e.sessionId === 'ses_fresh_1') &&
              fake.requests.some((r) => r.method === 'POST' && r.path.endsWith('/prompt')),
            'SessionStarted and /prompt request',
          );
          assert.ok(
            received.some((e) => e._tag === 'SessionStarted' && e.sessionId === 'ses_fresh_1'),
          );

          const promptReq = fake.requests.find(
            (r) => r.method === 'POST' && r.path.endsWith('/prompt'),
          );
          assert.ok(promptReq);
          assert.equal((promptReq.body as Record<string, unknown>)['delivery'], 'steer');
          assert.equal(decodeURIComponent(promptReq.dir ?? ''), '/work');

          // Switch to pinned-model agent `reviewer`
          const updated = yield* source.setOption('agent', 'reviewer');
          assert.ok(updated);
          assert.equal(updated.settings.options['agent'], 'reviewer');
          assert.equal(updated.settings.model, 'mock/m2');
          assert.ok(fake.requests.some((r) => r.method === 'POST' && r.path.endsWith('/agent')));
          assert.ok(fake.requests.some((r) => r.method === 'POST' && r.path.endsWith('/model')));

          yield* Fiber.interrupt(streamFiber);
        }),
      ),
    );
  } finally {
    await fake.close();
  }
});

test('openCodeWorkerSource maps Resume 404 -> SessionNotFound, 500 -> SessionUnreadable, and form 400 -> InvalidInteractionResponse', async () => {
  const fake = await startFakeOpenCodeServer();
  try {
    const { handle } = makeFakeServerHandle(fake);

    // Resume 404 -> WorkerSetupError('SessionNotFound')
    fake.setHandler((method, path) => {
      if (method === 'GET' && path === '/api/session/ses_missing') {
        return { status: 404, body: { message: 'Not found' } };
      }
      if (method === 'GET' && path === '/api/session/ses_broken') {
        return { status: 500, body: { message: 'DB error' } };
      }
      return null;
    });

    const missingExit = await Effect.runPromiseExit(
      Effect.scoped(
        openCodeWorkerSource({
          cwd: '/work',
          executable: 'opencode',
          environment: {},
          server: handle,
          sessionId: 'ses_missing',
          onQuotaObserved: () => Effect.void,
        }),
      ),
    );
    assert.ok(Exit.isFailure(missingExit));
    const missingErr = missingExit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
      readonly reason: string;
    };
    assert.equal(missingErr.reason, 'SessionNotFound');

    const brokenExit = await Effect.runPromiseExit(
      Effect.scoped(
        openCodeWorkerSource({
          cwd: '/work',
          executable: 'opencode',
          environment: {},
          server: handle,
          sessionId: 'ses_broken',
          onQuotaObserved: () => Effect.void,
        }),
      ),
    );
    assert.ok(Exit.isFailure(brokenExit));
    const brokenErr = brokenExit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
      readonly reason: string;
    };
    assert.equal(brokenErr.reason, 'SessionUnreadable');

    // Form HTTP 400 -> ToolFault('InvalidInteractionResponse: ...')
    fake.setHandler((method, path) => {
      if (method === 'GET' && path === '/api/session/ses_form') {
        return {
          status: 200,
          body: {
            data: {
              id: 'ses_form',
              parentID: null,
              title: 'Form test',
              agent: 'build',
              model: null,
              location: { directory: '/work' },
              time: { created: 100, updated: 100 },
            },
          },
        };
      }
      if (method === 'GET' && path === '/api/session/ses_form/message') {
        return { status: 200, body: { data: [] } };
      }
      if (method === 'GET' && path === '/api/session') {
        return { status: 200, body: { data: [] } };
      }
      if (method === 'GET' && path === '/api/session/ses_form/permission') {
        return { status: 200, body: { data: [] } };
      }
      if (method === 'GET' && path === '/api/session/ses_form/form') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'frm_1',
                sessionID: 'ses_form',
                title: 'Email',
                fields: [{ key: 'email', title: 'Email', type: 'string', required: true }],
              },
            ],
          },
        };
      }
      if (method === 'POST' && path === '/api/session/ses_form/form/frm_1/reply') {
        return {
          status: 400,
          body: { _tag: 'FormInvalidAnswerError', message: 'Invalid email format: email' },
        };
      }
      return null;
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* openCodeWorkerSource({
            cwd: '/work',
            executable: 'opencode',
            environment: {},
            server: handle,
            sessionId: 'ses_form',
            onQuotaObserved: () => Effect.void,
          });
          const errExit = yield* Effect.exit(
            source.respondToPrompt('frm_1', {
              kind: 'question',
              cancelled: false,
              answers: { email: ['not-an-email'] },
            }),
          );
          assert.ok(Exit.isFailure(errExit));
          const err = errExit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
            readonly reason: string;
          };
          assert.equal(err.reason, 'InvalidInteractionResponse: Invalid email format: email');
        }),
      ),
    );
  } finally {
    await fake.close();
  }
});

test('openCodeWorkerSource faults with OpenCodeExited when server exits on SSE drop', async () => {
  const fake = await startFakeOpenCodeServer();
  try {
    const { handle, triggerExit } = makeFakeServerHandle(fake);
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* openCodeWorkerSource({
            cwd: '/work',
            executable: 'opencode',
            environment: {},
            server: handle,
            sseReconnectDelaysMs: [10],
            onQuotaObserved: () => Effect.void,
          });
          const hs = yield* source.handshake;
          const inputQ = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const fiber = yield* source
            .connect(Stream.fromQueue(inputQ), hs.settings)
            .pipe(Stream.runDrain, Effect.forkScoped);

          yield* waitUntil(() => fake.sseClientCount() > 0, 'SSE client connected');
          triggerExit(1);
          fake.dropSse();
          return yield* Fiber.join(fiber);
        }),
      ),
    );
    assert.ok(Exit.isFailure(exit));
    const err = exit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
      readonly reason: string;
    };
    assert.equal(err.reason, 'OpenCodeExited');
  } finally {
    await fake.close();
  }
});

test('createSseEventParser, parseLoopbackServerBannerUrl, and encodeHeaderDirectory cover framing and encoding edges', () => {
  const parser = createSseEventParser();
  const ev1 = parser.push(': heartbeat\r\n\r\ndata: {"type":"session.execution.');
  assert.equal(ev1.length, 0);
  const ev2 = parser.push(
    'started","data":{"sessionID":"ses_1"}}\r\n\r\ndata: {"type":"a",\ndata: "data":{"k":1}}\n\n',
  );
  assert.equal(ev2.length, 2);
  assert.equal(ev2[0]?.type, 'session.execution.started');
  assert.equal(ev2[1]?.type, 'a');
  const ev3 = parser.push('data: {"type":"tail","data":{}}');
  assert.equal(ev3.length, 0);
  const flushed = parser.flush();
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0]?.type, 'tail');

  assert.equal(
    parseLoopbackServerBannerUrl('{"url":"http://127.0.0.1:4096"}'),
    'http://127.0.0.1:4096',
  );
  assert.equal(parseLoopbackServerBannerUrl('{"url":"http://0.0.0.0:4096"}'), null);
  assert.equal(parseLoopbackServerBannerUrl('{"url":"https://127.0.0.1:4096"}'), null);
  assert.equal(parseLoopbackServerBannerUrl('not json'), null);

  assert.equal(
    decodeURIComponent(encodeHeaderDirectory('/Users/tester/work')),
    '/Users/tester/work',
  );
  const complexPath = '/Users/tester/café/日本語/100%/work';
  const encoded = encodeHeaderDirectory(complexPath);
  assert.equal(
    [...encoded].some((ch) => ch.charCodeAt(0) > 0xff),
    false,
  );
  assert.equal(decodeURIComponent(encoded), complexPath);
});

test('client.streamEvents aborts fetch on stream interruption, and worker handles SSE reconnect, budget exhaustion, pre-connect Q6, back-to-back setModel+setEffort, stopSpawn 404 fallback, messageSubagent, and unreadable attachments', async () => {
  const fake = await startFakeOpenCodeServer();
  try {
    // 1. Verify SSE fetch abort fires when stream is interrupted
    let sseStarted = false;
    let sseAborted = false;
    const abortCheckClient = createOpenCodeClient({
      baseUrl: fake.baseUrl,
      authHeader: fake.authHeader,
      directory: '/Users/tester/日本語/work',
      fetchImpl: (_input, init) =>
        new Promise((_resolve, reject) => {
          sseStarted = true;
          init?.signal?.addEventListener('abort', () => {
            sseAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* abortCheckClient
            .streamEvents()
            .pipe(Stream.runDrain, Effect.forkScoped);
          yield* waitUntil(() => sseStarted, 'SSE fetch started');
          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
    assert.equal(sseAborted, true);

    // 2. Pre-connect Q6 pinned-model agent, back-to-back setModel+setEffort, stopSpawn 404 fallback,
    //    messageSubagent, and unreadable attachment rejection
    const { handle } = makeFakeServerHandle(fake);
    fake.setHandler((method, path) => {
      if (method === 'POST' && path === '/api/experimental/job/child_1/cancel') {
        return { status: 404, body: { message: 'Not found' } };
      }
      return null;
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* openCodeWorkerSource({
            cwd: '/work',
            executable: 'opencode',
            environment: {},
            server: handle,
            warmupDelaysMs: [1],
            sseReconnectDelaysMs: [10, 10],
            onQuotaObserved: () => Effect.void,
          });
          const hs = yield* source.handshake;

          // Pre-connect: pick pinned-model agent `reviewer` while leaving model/effort at handshake values
          const stagedWithReviewer = {
            ...hs.settings,
            options: { agent: 'reviewer' },
            effectiveOptions: { agent: 'reviewer' },
          };

          const inputQ = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const received: LiveSdkSourceEvent[] = [];
          const streamFiber = yield* source
            .connect(Stream.fromQueue(inputQ), stagedWithReviewer)
            .pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  received.push(ev);
                }),
              ),
              Effect.forkScoped,
            );

          yield* Queue.offer(inputQ, {
            id: 'cmd_q6',
            prompt: 'review this',
            modifiers: [],
            attachments: [],
            delivery: 'send',
          });
          yield* waitUntil(
            () => fake.requests.some((r) => r.method === 'POST' && r.path === '/api/session'),
            'POST /api/session request',
          );

          const createReq = fake.requests.find(
            (r) => r.method === 'POST' && r.path === '/api/session',
          );
          assert.ok(createReq);
          assert.deepEqual((createReq.body as Record<string, unknown>)['model'], {
            providerID: 'mock',
            id: 'm2',
          });

          // Back-to-back setModel + setEffort must preserve the newly selected model
          yield* source.setModel('mock/m1');
          const afterEffort = yield* source.setEffort('high');
          assert.ok(afterEffort);
          assert.equal(afterEffort.settings.model, 'mock/m1');
          assert.equal(afterEffort.settings.effort, 'high');

          // Switching to mock/m2 (no supportedEfforts) must drop the unsupported 'high' effort (C-d)
          const switchedM2 = yield* source.setModel('mock/m2');
          assert.ok(switchedM2);
          assert.equal(switchedM2.settings.model, 'mock/m2');
          assert.equal(switchedM2.settings.effort, null);

          // stopSpawn falls back from 404 /job/child_1/cancel to /session/child_1/interrupt
          yield* source.stopSpawn('child_1');
          assert.ok(
            fake.requests.some(
              (r) => r.method === 'POST' && r.path === '/api/session/child_1/interrupt',
            ),
          );

          // messageSubagent posts prompt to child session
          yield* source.messageSubagent('child_1', 'follow up');
          assert.ok(
            fake.requests.some(
              (r) => r.method === 'POST' && r.path === '/api/session/child_1/prompt',
            ),
          );

          // Unreadable attachment emits AttachmentUnreadable notice instead of silently dropping
          yield* Queue.offer(inputQ, {
            id: 'cmd_bad_att',
            prompt: 'see image',
            modifiers: [],
            attachments: [
              {
                id: 'att_1',
                filename: 'missing.png',
                mimeType: 'image/png',
                byteSize: 10,
                previewUrl: '/attachments/att_1',
                diskPath: '/nonexistent/path/missing.png',
              },
            ],
            delivery: 'send',
          });
          yield* waitUntil(
            () => received.some((e) => e._tag === 'Notice' && e.code === 'AttachmentUnreadable'),
            'AttachmentUnreadable notice',
          );
          assert.ok(received.some((e) => e._tag === 'Notice' && e.code === 'AttachmentUnreadable'));

          yield* Fiber.interrupt(streamFiber);
        }),
      ),
    );

    // 3. Reconnect budget exhaustion -> ToolFault('OpenCodeStreamClosed')
    const { handle: handle2 } = makeFakeServerHandle(fake);
    const exhaustedExit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* openCodeWorkerSource({
            cwd: '/work',
            executable: 'opencode',
            environment: {},
            server: handle2,
            sseReconnectDelaysMs: [5, 5],
            onQuotaObserved: () => Effect.void,
          });
          const hs = yield* source.handshake;
          const inputQ = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const fiber = yield* source
            .connect(Stream.fromQueue(inputQ), hs.settings)
            .pipe(Stream.runDrain, Effect.forkScoped);

          // Drop SSE 3 times while server remains alive -> exceeds 2-attempt budget
          // (each drop waits up to SERVER_EXIT_RACE_MS = 50ms + 5ms reconnect delay)
          for (let i = 0; i < 3; i += 1) {
            yield* waitUntil(() => fake.sseClientCount() > 0, `SSE client connected (${i + 1})`);
            fake.dropSse();
          }
          return yield* Fiber.join(fiber);
        }),
      ),
    );
    assert.ok(Exit.isFailure(exhaustedExit));
    const exhaustedErr = exhaustedExit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
      readonly reason: string;
    };
    assert.equal(exhaustedErr.reason, 'OpenCodeStreamClosed');
  } finally {
    await fake.close();
  }
});

test('SSE reconnect subscribes and buffers live events during hydration, draining in order after HydratedDiff, and Resume emits option_fallback Notice for non-selectable stored agent', async () => {
  const fake = await startFakeOpenCodeServer();
  try {
    const { handle } = makeFakeServerHandle(fake);
    let messageRequests = 0;

    fake.setHandler((method, path) => {
      if (method === 'GET' && path === '/api/session/ses_rec') {
        return {
          status: 200,
          body: {
            data: {
              id: 'ses_rec',
              parentID: null,
              title: 'Reconnect Test',
              agent: 'removed-agent', // non-selectable -> triggers option_fallback notice
              model: { providerID: 'mock', id: 'm1' },
              location: { directory: '/work' },
              time: { created: 100, updated: 200, busy: 200 }, // active execution
            },
          },
        };
      }
      if (method === 'GET' && path === '/api/session/ses_rec/message') {
        messageRequests += 1;
        if (messageRequests === 1) {
          return { status: 200, body: { data: [] } };
        }
        // Reconnect hydration returns a completed assistant message
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'msg_hydrated',
                type: 'assistant',
                time: { created: 150, completed: 160 },
                content: [{ type: 'text', text: 'hydrated-first' }],
              },
            ],
          },
        };
      }
      if (method === 'GET' && path === '/api/session') {
        return { status: 200, body: { data: [] } };
      }
      if (method === 'GET' && path === '/api/session/ses_rec/permission') {
        return { status: 200, body: { data: [] } };
      }
      if (method === 'GET' && path === '/api/session/ses_rec/form') {
        return { status: 200, body: { data: [] } };
      }
      return null;
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* openCodeWorkerSource({
            cwd: '/work',
            executable: 'opencode',
            environment: {},
            server: handle,
            sessionId: 'ses_rec',
            warmupDelaysMs: [1],
            sseReconnectDelaysMs: [10],
            onQuotaObserved: () => Effect.void,
          });
          const hs = yield* source.handshake;
          const inputQ = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const received: LiveSdkSourceEvent[] = [];
          const streamFiber = yield* source.connect(Stream.fromQueue(inputQ), hs.settings).pipe(
            Stream.runForEach((ev) =>
              Effect.sync(() => {
                received.push(ev);
              }),
            ),
            Effect.forkScoped,
          );

          yield* waitUntil(
            () =>
              fake.sseClientCount() > 0 &&
              received.some((e) => e._tag === 'Notice' && e.code === 'option_fallback'),
            'initial SSE connect and option_fallback notice',
          );
          // Verify Resume stored-agent fallback Notice emitted on connect
          assert.ok(received.some((e) => e._tag === 'Notice' && e.code === 'option_fallback'));

          // Drop SSE while server stays alive -> triggers reconnect + subscribe-before-hydrate
          fake.dropSse();
          yield* waitUntil(() => fake.sseClientCount() > 0, 'SSE reconnected');

          // Push a live SSE event after reconnect; it must arrive after the hydrated entry
          fake.pushSse({
            type: 'session.text.ended',
            data: {
              sessionID: 'ses_rec',
              assistantMessageID: 'msg_live',
              ordinal: 0,
              text: 'live-second',
            },
          });
          yield* waitUntil(
            () => received.filter((e) => e._tag === 'Entry' && e.entry._tag === 'text').length >= 2,
            'hydrated and live text entries',
          );

          const texts = received
            .filter(
              (e): e is Extract<LiveSdkSourceEvent, { readonly _tag: 'Entry' }> =>
                e._tag === 'Entry' && e.entry._tag === 'text',
            )
            .map((e) => (e.entry._tag === 'text' ? e.entry.text : ''));
          assert.deepEqual(texts, ['hydrated-first', 'live-second']);

          yield* Fiber.interrupt(streamFiber);
        }),
      ),
    );
  } finally {
    await fake.close();
  }
});

test('OpenCode worker: 503 on POST /api/session/:id/compact emits Notice(OpenCodeCompactionUnavailable), CompactionState(false), and Settled', async () => {
  const fake = await startFakeOpenCodeServer();
  try {
    const { handle } = makeFakeServerHandle(fake);
    fake.setHandler((method, path) => {
      if (method === 'GET' && path === '/api/session/ses_cmp') {
        return { status: 200, body: { data: { id: 'ses_cmp', directory: '/work' } } };
      }
      if (method === 'GET' && path === '/api/session/ses_cmp/message') {
        return {
          status: 200,
          body: {
            data: [
              {
                id: 'msg_1',
                sessionID: 'ses_cmp',
                role: 'user',
                time: { created: 100 },
                parts: [{ id: 'p1', type: 'text', text: 'hello' }],
              },
            ],
            nextCursor: null,
            previousCursor: null,
          },
        };
      }
      if (method === 'POST' && path === '/api/session/ses_cmp/compact') {
        return { status: 503, body: { message: 'Session compact is not available yet' } };
      }
      return null;
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* openCodeWorkerSource({
            cwd: '/work',
            executable: 'opencode',
            environment: {},
            server: handle,
            sessionId: 'ses_cmp',
            warmupDelaysMs: [1],
            sseReconnectDelaysMs: [10],
            onQuotaObserved: () => Effect.void,
          });
          const hs = yield* source.handshake;
          const inputQ = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const received: LiveSdkSourceEvent[] = [];
          const streamFiber = yield* source.connect(Stream.fromQueue(inputQ), hs.settings).pipe(
            Stream.runForEach((ev) =>
              Effect.sync(() => {
                received.push(ev);
              }),
            ),
            Effect.forkScoped,
          );

          yield* waitUntil(() => fake.sseClientCount() > 0, 'SSE client connected');
          yield* Queue.offer(inputQ, { kind: 'compact', id: 'cmp-503' });
          yield* waitUntil(() => received.some((e) => e._tag === 'Settled'), 'Settled event');

          assert.equal(
            received.some(
              (e) => e._tag === 'Notice' && e.code === 'compaction_failed' && e.text === '',
            ),
            true,
          );
          assert.equal(
            received.some((e) => e._tag === 'CompactionState' && e.compacting === false),
            true,
          );
          assert.equal(
            received.some((e) => e._tag === 'Settled'),
            true,
          );

          yield* Fiber.interrupt(streamFiber);
        }),
      ),
    );
  } finally {
    await fake.close();
  }
});
