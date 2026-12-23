import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Effect, Layer } from 'effect';

import { apiBasePath } from '@isagi/shared/contracts';

import { GuiResumeError } from '../../environment/agent-sessions/errors.js';
import { AgentSessionService } from '../../environment/index.js';
import { AgentSessionError } from '../../environment/testing.js';
import {
  AgentConversationResetError,
  HarnessAdapterError,
  type LiveSdkSession,
} from '../../harnesses/index.js';
import { makeFakeLiveSdkSession } from '../../harnesses/testing.js';
import { withApiServer, withListeningServer } from '../../platform/http/testing.js';
import { DataDirectory } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { type HostedSdkExecution } from '../registry/index.js';
import { registerGuiRoutes } from './api.js';

function makeGuiTestLayer(input: {
  readonly dataRoot: string;
  readonly hosted?: () => HostedSdkExecution | null;
  readonly requireGuiSession?: () => Effect.Effect<LiveSdkSession, AgentSessionError>;
  readonly openGuiSession?: AgentSessionService['Service']['openGuiSession'];
  readonly listResumableGuiSessions?: AgentSessionService['Service']['listResumableGuiSessions'];
  readonly resumeGuiSession?: AgentSessionService['Service']['resumeGuiSession'];
  readonly resetGuiSession?: AgentSessionService['Service']['resetGuiSession'];
  readonly get?: AgentSessionService['Service']['get'];
}) {
  const defaultRequireGuiSession = (id: number) =>
    Effect.suspend(() => {
      const hosted = input.hosted ? input.hosted() : null;
      if (hosted === null) {
        return Effect.fail(
          new AgentSessionError(
            'gui_session_not_live',
            `Agent session ${id} does not have a live GUI session.`,
          ),
        );
      }
      if (hosted.status === 'faulted') {
        return Effect.fail(
          new AgentSessionError('gui_session_faulted', `Agent session ${id} GUI session faulted.`, {
            fault: hosted.fault,
          }),
        );
      }
      return Effect.succeed(hosted.session);
    });

  const agents = Layer.mock(AgentSessionService)({
    ...(input.openGuiSession ? { openGuiSession: input.openGuiSession } : {}),
    ...(input.listResumableGuiSessions
      ? { listResumableGuiSessions: input.listResumableGuiSessions }
      : {}),
    ...(input.resumeGuiSession ? { resumeGuiSession: input.resumeGuiSession } : {}),
    ...(input.resetGuiSession ? { resetGuiSession: input.resetGuiSession } : {}),
    requireGuiSession: input.requireGuiSession
      ? () => input.requireGuiSession!()
      : defaultRequireGuiSession,
    get:
      input.get ??
      ((id) =>
        Effect.succeed({
          id,
          worktreeId: 1,
          harness: 'claude',
          cwd: '/repo',
          interfaceMode: 'gui',
          marker: { status: 'valid', diagnostic: null },
          resumeHint: { _tag: 'fresh' },
          nativeSessionIdForDiagnostics: null,
          activePtyProcessId: null,
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString(),
          lastSeenAt: null,
          activePtyProcess: null,
        })),
  });

  return Layer.mergeAll(
    agents,
    Layer.succeed(DataDirectory, makeTestDataDirectory(input.dataRoot)),
  );
}

test('POST /gui/open is idempotent, returns 409 gui_session_faulted on faulted without relaunchFaulted, and relaunches when requested', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-open-'));
  let state: 'live' | 'faulted' = 'live';
  let executionSeq = 1;
  try {
    const layer = makeGuiTestLayer({
      dataRoot,
      openGuiSession: ({ relaunchFaulted }) => {
        if (state === 'faulted' && !relaunchFaulted) {
          return Effect.fail(
            new AgentSessionError('gui_session_faulted', 'GUI session faulted.', {
              fault: { code: 'worker_exited', detail: 'crashed' },
            }),
          );
        }
        if (state === 'faulted' && relaunchFaulted) {
          state = 'live';
          executionSeq += 1;
        }
        return Effect.succeed({
          executionId: `exec-${executionSeq}`,
          since: new Date(0).toISOString(),
          generation: 0,
        });
      },
    });

    await withApiServer(layer, registerGuiRoutes, async (fastify) => {
      const first = await fastify.inject({
        method: 'POST',
        url: `${apiBasePath}/agent-sessions/7/gui/open`,
        payload: {},
      });
      assert.equal(first.statusCode, 200);
      assert.equal(first.json().data.executionId, 'exec-1');

      const second = await fastify.inject({
        method: 'POST',
        url: `${apiBasePath}/agent-sessions/7/gui/open`,
        payload: {},
      });
      assert.equal(second.statusCode, 200);
      assert.equal(second.json().data.executionId, 'exec-1');

      state = 'faulted';
      const faulted = await fastify.inject({
        method: 'POST',
        url: `${apiBasePath}/agent-sessions/7/gui/open`,
        payload: { relaunchFaulted: false },
      });
      assert.equal(faulted.statusCode, 409);
      assert.equal(faulted.json().error.code, 'gui_session_faulted');
      assert.deepEqual(faulted.json().error.data, { code: 'worker_exited', detail: 'crashed' });

      const relaunched = await fastify.inject({
        method: 'POST',
        url: `${apiBasePath}/agent-sessions/7/gui/open`,
        payload: { relaunchFaulted: true },
      });
      assert.equal(relaunched.statusCode, 200);
      assert.equal(relaunched.json().data.executionId, 'exec-2');
    });
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('GET /gui/events is a pure read: rejects when not open without spawning, streams Snapshot, and emits terminal SessionFaulted on crash', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-events-'));
  let openCalls = 0;
  try {
    // Not open -> 409 gui_session_not_open, never calls openGuiSession.
    await withApiServer(
      makeGuiTestLayer({
        dataRoot,
        hosted: () => null,
        openGuiSession: () =>
          Effect.sync(() => {
            openCalls += 1;
            return { executionId: 'never', since: new Date(0).toISOString(), generation: 0 };
          }),
      }),
      registerGuiRoutes,
      async (fastify) => {
        const res = await fastify.inject({
          method: 'GET',
          url: `${apiBasePath}/agent-sessions/7/gui/events`,
        });
        assert.equal(res.statusCode, 409);
        assert.equal(res.json().error.code, 'gui_session_not_live');
        assert.equal(openCalls, 0);
      },
    );

    // Live session -> streams Snapshot, then emits terminal SessionFaulted on ToolFault.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* makeFakeLiveSdkSession({
            executionId: 'exec-live',
            harness: 'claude',
            sessionId: 'native-7',
          });
          const layer = makeGuiTestLayer({
            dataRoot,
            hosted: () => ({
              status: 'live',
              executionId: 'exec-live',
              since: new Date(0).toISOString(),
              session: fake.session,
            }),
          });
          yield* Effect.promise(() =>
            withListeningServer(layer, registerGuiRoutes, async (server) => {
              const response = await fetch(
                `${server.origin}${apiBasePath}/agent-sessions/7/gui/events`,
              );
              assert.equal(response.status, 200);
              const reader = response.body!.getReader();
              const decoder = new TextDecoder();
              let text = '';
              const nextEvent = async (): Promise<Record<string, unknown> | undefined> => {
                for (;;) {
                  const match = text.match(/^data: (.*)$/m);
                  if (match) {
                    text = text.slice(match.index! + match[0].length);
                    return JSON.parse(match[1]!) as Record<string, unknown>;
                  }
                  const { value, done } = await reader.read();
                  if (done) return undefined;
                  text += decoder.decode(value, { stream: true });
                }
              };

              const first = await nextEvent();
              assert.equal(first?._tag, 'Snapshot');
              assert.equal(first?.sessionId, 'native-7');

              await Effect.runPromise(fake.fail(new ToolFault({ reason: 'ProcessCrashed' })));
              const faultFrame = await nextEvent();
              assert.equal(faultFrame?._tag, 'SessionFaulted');
              assert.equal(faultFrame?.code, 'ProcessCrashed');
              assert.equal(await nextEvent(), undefined);
            }),
          );
        }),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('POST /gui/messages is idempotent on duplicate id and returns the original acceptedAt without delivering twice', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-messages-'));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* makeFakeLiveSdkSession({
            executionId: 'exec-msg',
            harness: 'claude',
            sessionId: 'native-7',
          });
          const layer = makeGuiTestLayer({
            dataRoot,
            hosted: () => ({
              status: 'live',
              executionId: 'exec-msg',
              since: new Date(0).toISOString(),
              session: fake.session,
            }),
          });
          yield* Effect.promise(() =>
            withApiServer(layer, registerGuiRoutes, async (fastify) => {
              const payload = {
                id: 'prompt-1',
                prompt: 'Explain the diff.',
                modifiers: [],
                delivery: 'send',
              };
              const first = await fastify.inject({
                method: 'POST',
                url: `${apiBasePath}/agent-sessions/7/gui/messages`,
                payload,
              });
              assert.equal(first.statusCode, 200);
              const acceptedAt = first.json().data.acceptedAt;
              assert.equal(typeof acceptedAt, 'string');

              const duplicate = await fastify.inject({
                method: 'POST',
                url: `${apiBasePath}/agent-sessions/7/gui/messages`,
                payload,
              });
              assert.equal(duplicate.statusCode, 200);
              assert.equal(duplicate.json().data.acceptedAt, acceptedAt);
              assert.equal(fake.commands.length, 1);
            }),
          );
        }),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('POST /gui/attachments validates MIME type, stores under sessions/agent-sessions/<id>/attachments/, and GET serves with immutable cache and nosniff', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-attachments-'));
  try {
    const layer = makeGuiTestLayer({ dataRoot });
    await withApiServer(layer, registerGuiRoutes, async (fastify) => {
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const upload = await fastify.inject({
        method: 'POST',
        url: `${apiBasePath}/agent-sessions/7/gui/attachments?filename=shot.png`,
        headers: { 'content-type': 'image/png' },
        payload: pngBytes,
      });
      assert.equal(upload.statusCode, 200);
      const attachment = upload.json().data;
      assert.equal(attachment.mimeType, 'image/png');
      assert.equal(attachment.filename, 'shot.png');
      assert.equal(attachment.byteSize, pngBytes.length);
      assert.ok(
        existsSync(join(dataRoot, 'sessions', 'agent-sessions', '7', 'attachments', attachment.id)),
      );

      const preview = await fastify.inject({
        method: 'GET',
        url: `${apiBasePath}/agent-sessions/7/gui/attachments/${attachment.id}`,
      });
      assert.equal(preview.statusCode, 200);
      assert.equal(preview.headers['content-type'], 'image/png');
      assert.equal(preview.headers['cache-control'], 'private, max-age=3600, immutable');
      assert.equal(preview.headers['x-content-type-options'], 'nosniff');
      assert.deepEqual(preview.rawPayload, pngBytes);

      const badMime = await fastify.inject({
        method: 'POST',
        url: `${apiBasePath}/agent-sessions/7/gui/attachments?filename=evil.svg`,
        headers: { 'content-type': 'image/svg+xml' },
        payload: Buffer.from('<svg/>'),
      });
      assert.equal(badMime.statusCode, 400);
      assert.equal(badMime.json().error.code, 'invalid_attachment');
    });
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('every GUI action route refuses with 409 gui_mode_required when voice or another controller owns the agent', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-voice-gate-'));
  try {
    const layer = makeGuiTestLayer({
      dataRoot,
      requireGuiSession: () =>
        Effect.fail(
          new AgentSessionError(
            'gui_mode_required',
            'Agent session 7 is not in GUI mode (current controller: fluidcast).',
          ),
        ),
    });

    await withApiServer(layer, registerGuiRoutes, async (fastify) => {
      const requests = [
        {
          method: 'GET' as const,
          url: `${apiBasePath}/agent-sessions/7/gui/events`,
        },
        {
          method: 'POST' as const,
          url: `${apiBasePath}/agent-sessions/7/gui/messages`,
          payload: { id: 'p1', prompt: 'Hi', modifiers: [], delivery: 'send' },
        },
        {
          method: 'POST' as const,
          url: `${apiBasePath}/agent-sessions/7/gui/interrupt`,
        },
        {
          method: 'POST' as const,
          url: `${apiBasePath}/agent-sessions/7/gui/interactions/req-1/respond`,
          payload: { kind: 'approval', optionId: 'allow_once' },
        },
        {
          method: 'PATCH' as const,
          url: `${apiBasePath}/agent-sessions/7/gui/settings`,
          payload: { plan: true },
        },
        {
          method: 'POST' as const,
          url: `${apiBasePath}/agent-sessions/7/gui/spawns/sp-1/messages`,
          payload: { text: 'Continue' },
        },
        {
          method: 'POST' as const,
          url: `${apiBasePath}/agent-sessions/7/gui/spawns/sp-1/stop`,
        },
        {
          method: 'GET' as const,
          url: `${apiBasePath}/agent-sessions/7/gui/spawns/sp-1/agents/a-1/transcript`,
        },
      ];

      for (const req of requests) {
        const res = await fastify.inject(req);
        assert.equal(res.statusCode, 409, `${req.method} ${req.url}`);
        assert.equal(res.json().error.code, 'gui_mode_required', `${req.method} ${req.url}`);
      }
    });
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('gui.list-resumable-sessions and gui.resume map domain errors to contract status codes', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-resume-api-'));
  try {
    let resumeError: AgentSessionError | GuiResumeError = new GuiResumeError(
      'gui_session_busy',
      'busy',
    );
    const layer = makeGuiTestLayer({
      dataRoot,
      listResumableGuiSessions: () =>
        Effect.fail(
          new GuiResumeError('gui_resume_listing_unavailable', 'lsof missing', {
            reason: 'probe_failed',
          }),
        ),
      resumeGuiSession: () => Effect.fail(resumeError),
    });

    await withApiServer(layer, registerGuiRoutes, async (fastify) => {
      const listRes = await fastify.inject({
        method: 'GET',
        url: `${apiBasePath}/agent-sessions/7/gui/resumable-sessions`,
      });
      assert.equal(listRes.statusCode, 503);
      assert.equal(listRes.json().error.code, 'gui_resume_listing_unavailable');
      assert.equal(listRes.json().error.data.reason, 'probe_failed');

      const cases: ReadonlyArray<{
        readonly error: AgentSessionError | GuiResumeError;
        readonly status: number;
        readonly code: string;
      }> = [
        {
          error: new AgentSessionError('interaction_changed', 'stale'),
          status: 409,
          code: 'agent_interaction_changed',
        },
        {
          error: new GuiResumeError('gui_session_busy', 'busy'),
          status: 409,
          code: 'gui_session_busy',
        },
        {
          error: new GuiResumeError('gui_resume_session_in_use', 'in use'),
          status: 409,
          code: 'gui_resume_session_in_use',
        },
        {
          error: new GuiResumeError('gui_resume_session_not_found', 'missing'),
          status: 404,
          code: 'gui_resume_session_not_found',
        },
        {
          error: new GuiResumeError('gui_resume_listing_unavailable', 'probe failed', {
            reason: 'probe_failed',
          }),
          status: 503,
          code: 'gui_resume_listing_unavailable',
        },
      ];

      for (const c of cases) {
        resumeError = c.error;
        const res = await fastify.inject({
          method: 'POST',
          url: `${apiBasePath}/agent-sessions/7/gui/resume`,
          payload: {
            token: 'tok-1',
            from: { generation: 1, fluidcastSessionId: null, processIncarnation: null },
            executionId: 'exec-1',
          },
        });
        assert.equal(res.statusCode, c.status, c.code);
        assert.equal(res.json().error.code, c.code);
      }
    });
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('POST /gui/reset forwards executionId and maps interaction_changed, gui_reset_failed, and gui_session_start_failed distinctly', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-reset-route-'));
  let mode: 'ok' | 'stale' | 'record_fail' | 'start_fail' | 'not_gui' = 'ok';
  const received: Array<{ agentSessionId: number; executionId: string | null }> = [];
  try {
    const layer = makeGuiTestLayer({
      dataRoot,
      resetGuiSession: (input) => {
        received.push(input);
        switch (mode) {
          case 'ok':
            return Effect.succeed({ executionId: 'exec-fresh', generation: 2 });
          case 'stale':
            return Effect.fail(new AgentSessionError('interaction_changed', 'stale controller'));
          case 'record_fail':
            return Effect.fail(
              new AgentConversationResetError({
                agentSessionId: input.agentSessionId,
                message: 'disk full',
                cause: new Error('ENOSPC'),
              }),
            );
          case 'start_fail':
            return Effect.fail(
              new HarnessAdapterError('sdk_start_timeout', 'fresh start timed out'),
            );
          case 'not_gui':
            return Effect.fail(new AgentSessionError('gui_mode_required', 'not in gui mode'));
        }
      },
    });
    await withApiServer(layer, registerGuiRoutes, async (fastify) => {
      const ok = await fastify.inject({
        method: 'POST',
        url: `${apiBasePath}/agent-sessions/7/gui/reset`,
        payload: { executionId: 'exec-1' },
      });
      assert.equal(ok.statusCode, 200);
      assert.deepEqual(ok.json().data, { executionId: 'exec-fresh', generation: 2 });
      assert.deepEqual(received[0], { agentSessionId: 7, executionId: 'exec-1' });

      mode = 'stale';
      const stale = await fastify.inject({
        method: 'POST',
        url: `${apiBasePath}/agent-sessions/7/gui/reset`,
        payload: { executionId: 'exec-old' },
      });
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().error.code, 'agent_interaction_changed');

      mode = 'record_fail';
      const recordFail = await fastify.inject({
        method: 'POST',
        url: `${apiBasePath}/agent-sessions/7/gui/reset`,
        payload: { executionId: 'exec-1' },
      });
      assert.equal(recordFail.statusCode, 500);
      assert.equal(recordFail.json().error.code, 'gui_reset_failed');

      mode = 'start_fail';
      const startFail = await fastify.inject({
        method: 'POST',
        url: `${apiBasePath}/agent-sessions/7/gui/reset`,
        payload: { executionId: 'exec-1' },
      });
      assert.equal(startFail.statusCode, 500);
      assert.equal(startFail.json().error.code, 'gui_session_start_failed');

      mode = 'not_gui';
      const notGui = await fastify.inject({
        method: 'POST',
        url: `${apiBasePath}/agent-sessions/7/gui/reset`,
        payload: { executionId: null },
      });
      assert.equal(notGui.statusCode, 409);
      assert.equal(notGui.json().error.code, 'gui_mode_required');
    });
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('PATCH /gui/settings validates options with 409 option_unavailable { key } and rejects empty options', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-settings-'));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* makeFakeLiveSdkSession({
            executionId: 'exec-settings',
            harness: 'claude',
            sessionId: 'native-7',
          });
          const layer = makeGuiTestLayer({
            dataRoot,
            hosted: () => ({
              status: 'live',
              executionId: 'exec-settings',
              since: new Date(0).toISOString(),
              session: fake.session,
            }),
          });
          yield* Effect.promise(() =>
            withApiServer(layer, registerGuiRoutes, async (fastify) => {
              const empty = await fastify.inject({
                method: 'PATCH',
                url: `${apiBasePath}/agent-sessions/7/gui/settings`,
                payload: { options: {} },
              });
              assert.equal(empty.statusCode, 400);
              assert.equal(empty.json().error.code, 'invalid_gui_setting');

              const unavailable = await fastify.inject({
                method: 'PATCH',
                url: `${apiBasePath}/agent-sessions/7/gui/settings`,
                payload: { options: { agent: 'build' } },
              });
              assert.equal(unavailable.statusCode, 409);
              assert.equal(unavailable.json().error.code, 'option_unavailable');
              assert.deepEqual(unavailable.json().error.data, { key: 'agent' });

              const ok = await fastify.inject({
                method: 'PATCH',
                url: `${apiBasePath}/agent-sessions/7/gui/settings`,
                payload: { options: { approvalMode: 'ask' } },
              });
              assert.equal(ok.statusCode, 200);
              assert.equal(ok.json().data.settings.options.approvalMode, 'ask');
            }),
          );
        }),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('POST /gui/interactions/:requestId/respond maps InvalidInteractionResponse to 400 and InteractionNotFound to 404', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-respond-'));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* makeFakeLiveSdkSession({
            executionId: 'exec-respond',
            harness: 'opencode',
            sessionId: 'native-7',
          });
          yield* fake.emit({
            _tag: 'InteractionRequested',
            interaction: {
              kind: 'question',
              requestId: 'form-1',
              title: 'Form',
              questions: [
                {
                  id: 'age',
                  tabLabel: 'Age',
                  question: 'Enter age',
                  multiSelect: false,
                  allowCustomAnswer: false,
                  isSecret: false,
                  options: [],
                },
              ],
              requestedAt: 1,
            },
          });
          yield* Effect.sleep('15 millis');

          let faultReason: string = 'InvalidInteractionResponse: age must be an integer';
          const wrappedSession = {
            ...fake.session,
            respondToPrompt: () => Effect.fail(new ToolFault({ reason: faultReason })),
          };
          const layer = makeGuiTestLayer({
            dataRoot,
            hosted: () => ({
              status: 'live',
              executionId: 'exec-respond',
              since: new Date(0).toISOString(),
              session: wrappedSession,
            }),
          });
          yield* Effect.promise(() =>
            withApiServer(layer, registerGuiRoutes, async (fastify) => {
              const invalid = await fastify.inject({
                method: 'POST',
                url: `${apiBasePath}/agent-sessions/7/gui/interactions/form-1/respond`,
                payload: { kind: 'question', cancelled: false, answers: { age: ['abc'] } },
              });
              assert.equal(invalid.statusCode, 400);
              assert.equal(invalid.json().error.code, 'invalid_interaction_response');
              assert.equal(invalid.json().error.message, 'age must be an integer');

              faultReason = 'InteractionNotFound';
              const missing = await fastify.inject({
                method: 'POST',
                url: `${apiBasePath}/agent-sessions/7/gui/interactions/form-1/respond`,
                payload: { kind: 'question', cancelled: false, answers: { age: ['42'] } },
              });
              assert.equal(missing.statusCode, 404);
              assert.equal(missing.json().error.code, 'interaction_not_found');
            }),
          );
        }),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('POST /gui/swarm/stop succeeds and maps StopSwarmUnsupported to 409 swarm_action_unsupported', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-gui-stop-swarm-'));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* makeFakeLiveSdkSession({ executionId: 'exec-swarm' });
          let unsupported = false;
          let stopCalls = 0;
          const wrappedSession = {
            ...fake.session,
            stopSwarm: Effect.suspend(() => {
              if (unsupported)
                return Effect.fail(new ToolFault({ reason: 'StopSwarmUnsupported' }));
              stopCalls += 1;
              return Effect.void;
            }),
          };
          const layer = makeGuiTestLayer({
            dataRoot,
            hosted: () => ({
              status: 'live',
              executionId: 'exec-swarm',
              since: new Date(0).toISOString(),
              session: wrappedSession,
            }),
          });
          yield* Effect.promise(() =>
            withApiServer(layer, registerGuiRoutes, async (fastify) => {
              const ok = await fastify.inject({
                method: 'POST',
                url: `${apiBasePath}/agent-sessions/7/gui/swarm/stop`,
              });
              assert.equal(ok.statusCode, 200);
              assert.equal(typeof ok.json().data.stoppedAt, 'string');
              assert.equal(stopCalls, 1);

              unsupported = true;
              const refused = await fastify.inject({
                method: 'POST',
                url: `${apiBasePath}/agent-sessions/7/gui/swarm/stop`,
              });
              assert.equal(refused.statusCode, 409);
              assert.equal(refused.json().error.code, 'swarm_action_unsupported');
            }),
          );
        }),
      ),
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
