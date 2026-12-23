import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import test from 'node:test';

import { Effect, Fiber, Queue, Stream } from 'effect';

import type { LiveSdkSourceCommand, LiveSdkSourceEvent } from '../../drivers/sdk/index.js';
import { agyBrainPaths } from '../paths.js';
import { makeFakeAcpPeer, type FakeAcpPeer } from './acp-testing.js';
import { message, spawned, steps as writeSteps, withHome, writeJson } from './brain-testing.js';
import { antigravityWorkerSource } from './fluidcast-worker.js';

const ROOT = '11111111-1111-4111-8111-111111111111';
const FORKED = '22222222-2222-4222-8222-222222222222';
const W1 = '33333333-3333-4333-8333-333333333333';

test('antigravityWorkerSource: worker approval agentName, newest-first abort, Bypass hold while swarm working, rewind guard/cancel, stopSwarm while idle, and restart rebuild', async () => {
  await withHome(async (home) => {
    const paths = agyBrainPaths(ROOT, home);
    writeJson(paths.swarmMembers, {
      title: 'Worker Swarm',
      members: {
        coordinator: { conversation_id: ROOT },
        alpha: { conversation_id: W1, model: 'gemini-pro' },
      },
    });
    mkdirSync(dirname(paths.swarmBoard), { recursive: true });
    appendFileSync(
      paths.swarmBoard,
      `${JSON.stringify({ seq: 1, agent: 'coordinator', text: '@alpha go', time: '2026-12-22 10:00:00', kind: 'brief' })}\n`,
    );
    // Worker W1 has an unended step (working)
    writeSteps(home, W1, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(Date.now() + 60_000).toISOString(),
        content: 'Working on it',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a' } }],
      },
    ]);
    writeSteps(home, ROOT, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(Date.now() - 5000).toISOString(),
        content: 'Started swarm',
        tool_calls: [],
      },
    ]);

    let bypassLaunches = 0;
    const cancelCalls: string[] = [];
    const peers: FakeAcpPeer[] = [];

    const openTransport = ({ bypass }: { readonly bypass: boolean }) =>
      Effect.gen(function* () {
        if (bypass) bypassLaunches += 1;
        const peer = yield* makeFakeAcpPeer;
        peers.push(peer);
        peer.on('initialize', (req, p) =>
          p.reply(req.id, {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
          }),
        );
        peer.on('session/list', (req, p) =>
          p.reply(req.id, { sessions: [{ sessionId: ROOT, cwd: '/tmp' }] }),
        );
        peer.on('session/load', (req, p) =>
          Effect.gen(function* () {
            yield* p.update(ROOT, {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: '/swarm test' },
            });
            yield* p.update(ROOT, {
              sessionUpdate: 'tool_call',
              toolCallId: 'swarm-anchor-1',
              name: 'swarm',
              rawInput: { action: 'title', title: 'Worker Swarm' },
              status: 'completed',
            });
            yield* p.update(ROOT, {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg-1',
              content: { type: 'text', text: 'Started swarm' },
            });
            yield* p.reply(req.id, { sessionId: ROOT, configOptions: [] });
          }),
        );
        peer.on('session/resume', (req, p) =>
          p.reply(req.id, { sessionId: ROOT, configOptions: [] }),
        );
        peer.on('session/set_config_option', (req, p) => p.reply(req.id, { configOptions: [] }));
        peer.on('session/fork', (req, p) =>
          p.reply(req.id, { sessionId: FORKED, configOptions: [] }),
        );
        peer.on('session/cancel', (req) =>
          Effect.sync(() => {
            cancelCalls.push(String(req.params.sessionId ?? ''));
          }),
        );
        return peer.transport;
      });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* antigravityWorkerSource({
            cwd: '/tmp',
            sessionId: ROOT,
            brainRoot: home,
            openTransport,
          });

          // 1. Restart/attach rebuilt initialSwarm with anchor and waiting status (alive=false)
          assert.ok(source.initialSwarm);
          assert.equal(source.initialSwarm.anchorToolUseId, 'swarm-anchor-1');
          assert.equal(source.initialSwarm.members[0]?.name, 'alpha');
          assert.equal(source.initialSwarm.members[0]?.state, 'waiting');
          assert.equal(
            source.initialHistory.some((e) => e.parentToolUseId === W1 && e._tag === 'text'),
            true,
          );

          // Before agy is connected there is nothing to cancel: Stop says so, an interrupt stays quiet.
          const tooEarly = yield* source.stopSwarm.pipe(Effect.result);
          assert.equal(tooEarly._tag, 'Failure');
          assert.equal(tooEarly.failure.reason, 'AntigravityNotConnected');
          yield* source.interrupt;
          assert.deepEqual(cancelCalls, []);

          const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
          const events: LiveSdkSourceEvent[] = [];
          const fiber = yield* source
            .connect(Stream.fromQueue(inbox), {
              model: null,
              effort: null,
              options: { approvalMode: 'ask' },
              effectiveOptions: { approvalMode: 'ask' },
              pendingOptions: {},
              plan: false,
              pendingPlan: null,
            })
            .pipe(
              Stream.runForEach((ev) => Effect.sync(() => void events.push(ev))),
              Effect.forkScoped,
            );

          // Wait until live watcher publishes swarmWorking = true
          for (let i = 0; i < 60; i++) {
            const lastSwarm = [...events].reverse().find((e) => e._tag === 'SwarmUpdated');
            if (lastSwarm?._tag === 'SwarmUpdated' && lastSwarm.swarm?.working === true) break;
            yield* Effect.sleep('25 millis');
          }

          // 2. Approval mode change to bypass is HELD while swarm.working === true
          const setOptRes = yield* source.setOption('approvalMode', 'bypass');
          assert.equal(bypassLaunches, 0);
          assert.equal(setOptRes?.settings.pendingOptions.approvalMode, 'bypass');

          // 3. Rewind is REFUSED with busy while swarm.working === true
          const previewBusy = yield* source.previewRewind!('agy-replay-1').pipe(Effect.result);
          assert.equal(previewBusy._tag, 'Failure');
          assert.equal(previewBusy.failure.reason, 'busy');

          // 4. Two concurrent worker approvals get agentName='alpha' and stopSwarm aborts newest-first
          const livePeer = peers.at(-1)!;
          yield* livePeer.send({
            id: 101,
            method: 'session/request_permission',
            params: {
              toolCall: { toolCallId: `${W1}:c1`, name: 'run_command', title: 'Run 1' },
              options: [{ optionId: 'a', kind: 'allow_once', name: 'Allow' }],
            },
          });
          yield* livePeer.send({
            id: 102,
            method: 'session/request_permission',
            params: {
              toolCall: { toolCallId: `${W1}:c2`, name: 'run_command', title: 'Run 2' },
              options: [{ optionId: 'a', kind: 'allow_once', name: 'Allow' }],
            },
          });
          for (let i = 0; i < 40; i++) {
            const reqs = events.filter((e) => e._tag === 'InteractionRequested');
            if (reqs.length >= 2) break;
            yield* Effect.sleep('10 millis');
          }
          const reqs = events.filter((e) => e._tag === 'InteractionRequested');
          assert.equal(reqs.length, 2);
          assert.equal(
            reqs[0]?._tag === 'InteractionRequested' &&
              reqs[0].interaction.kind === 'approval' &&
              reqs[0].interaction.agentName,
            'alpha',
          );

          // stopSwarm works even when turnBusy is false, cancels root, and aborts newest-first (102 then 101)
          const resolvedBeforeStop = events.filter((e) => e._tag === 'InteractionResolved').length;
          yield* source.stopSwarm;
          assert.equal(
            livePeer.written.some(
              (m) =>
                m.method === 'session/cancel' &&
                (m.params as { sessionId?: string } | undefined)?.sessionId === ROOT,
            ),
            true,
          );
          for (let i = 0; i < 40; i++) {
            const resolved = events
              .filter((e) => e._tag === 'InteractionResolved')
              .slice(resolvedBeforeStop);
            if (resolved.length >= 2) break;
            yield* Effect.sleep('10 millis');
          }
          const abortedIds = events
            .filter((e) => e._tag === 'InteractionResolved')
            .slice(resolvedBeforeStop)
            .map((e) => (e._tag === 'InteractionResolved' ? e.requestId : ''));
          assert.deepEqual(abortedIds, ['102', '101']);

          // 5. Force cancellation makes worker immediately waiting -> deferred Bypass relaunch fires!
          writeJson(
            `${agyBrainPaths(ROOT, home).messages}/00000000-0000-4000-8000-000000000777.json`,
            {
              id: '00000000-0000-4000-8000-000000000777',
              recipient: ROOT,
              sender: 'system',
              priority: 'MESSAGE_PRIORITY_LOW',
              timestamp: new Date(Date.now() + 120_000).toISOString(),
              content:
                '[Notice] All your subagents and background tasks have been stopped due to user force cancellation.',
            },
          );
          for (let i = 0; i < 80; i++) {
            const bypassEffective = events.some(
              (e) =>
                e._tag === 'SettingsChanged' &&
                e.settings.effectiveOptions.approvalMode === 'bypass',
            );
            if (bypassLaunches >= 1 && bypassEffective) break;
            yield* Effect.sleep('25 millis');
          }
          assert.equal(
            bypassLaunches,
            1,
            'deferred Bypass relaunch should run when swarm goes quiet',
          );

          // 6. Now idle -> rewind cancels old root and returns swarm: null
          const activePeerAfterRelaunch = peers.at(-1)!;
          const cancelsBeforeRewind = activePeerAfterRelaunch.written.filter(
            (m) => m.method === 'session/cancel',
          ).length;
          const rewound = yield* source.rewind!({
            targetPromptId: 'agy-replay-1',
            revertFiles: false,
          });
          assert.equal(rewound.sessionId, null);
          assert.equal(rewound.swarm, null);
          assert.ok(
            activePeerAfterRelaunch.written.filter((m) => m.method === 'session/cancel').length >
              cancelsBeforeRewind,
          );

          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
  });
});

test('rewind with a delayed fork does not let an old watcher force-cancel notice resurrect the old swarm on the new conversation', async () => {
  const { makeLiveSdkSession } = await import('../../drivers/sdk/live-session.js');
  await withHome(async (home) => {
    const paths = agyBrainPaths(ROOT, home);
    writeJson(paths.swarmMembers, {
      title: 'Old Swarm',
      members: {
        coordinator: { conversation_id: ROOT },
        alpha: { conversation_id: W1 },
      },
    });
    writeSteps(home, ROOT, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(Date.now() - 10_000).toISOString(),
        content: 'Done',
        tool_calls: [],
      },
    ]);
    writeSteps(home, W1, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(Date.now() - 10_000).toISOString(),
        content: 'Done',
        tool_calls: [],
      },
    ]);

    const openTransport = () =>
      Effect.gen(function* () {
        const peer = yield* makeFakeAcpPeer;
        peer.on('initialize', (req, p) =>
          p.reply(req.id, {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
          }),
        );
        peer.on('session/list', (req, p) =>
          p.reply(req.id, { sessions: [{ sessionId: ROOT, cwd: '/tmp' }] }),
        );
        peer.on('session/load', (req, p) =>
          Effect.gen(function* () {
            yield* p.update(ROOT, {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: 'first' },
            });
            yield* p.update(ROOT, {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg-1',
              content: { type: 'text', text: 'first reply' },
            });
            yield* p.reply(req.id, { sessionId: ROOT, configOptions: [] });
          }),
        );
        peer.on('session/resume', (req, p) =>
          p.reply(req.id, { sessionId: ROOT, configOptions: [] }),
        );
        peer.on('session/set_config_option', (req, p) => p.reply(req.id, { configOptions: [] }));
        peer.on('session/prompt', (req, p) =>
          Effect.gen(function* () {
            yield* p.update(ROOT, {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'msg-2',
              content: { type: 'text', text: 'second reply' },
            });
            yield* p.reply(req.id, { stopReason: 'end_turn' });
          }),
        );
        peer.on('session/fork', (req, p) =>
          Effect.gen(function* () {
            // Simulate agy writing its force-cancel notice right after cancel while fork is in flight
            writeJson(`${paths.messages}/00000000-0000-4000-8000-000000000888.json`, {
              id: '00000000-0000-4000-8000-000000000888',
              recipient: ROOT,
              sender: 'system',
              priority: 'MESSAGE_PRIORITY_LOW',
              timestamp: new Date(Date.now() + 1000).toISOString(),
              content:
                '[Notice] All your subagents and background tasks have been stopped due to user force cancellation.',
            });
            yield* Effect.sleep('700 millis');
            yield* p.reply(req.id, { sessionId: FORKED, configOptions: [] });
          }),
        );
        return peer.transport;
      });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = yield* antigravityWorkerSource({
            cwd: '/tmp',
            sessionId: ROOT,
            brainRoot: home,
            timing: { graceMs: 10 },
            openTransport,
          });
          const session = yield* makeLiveSdkSession({
            executionId: 'sdk-rewind-race',
            harness: 'antigravity',
            source,
          });

          let liveSwarmUpdates = 0;
          let settledCount = 0;
          const obsFiber = yield* session.observe.pipe(
            Stream.runForEach((obs) =>
              Effect.sync(() => {
                if (obs._tag === 'SwarmUpdated' && obs.swarm !== null) liveSwarmUpdates += 1;
                if (obs._tag === 'Settled') settledCount += 1;
              }),
            ),
            Effect.forkScoped,
          );

          // Send a real prompt so the session is actively connected and watching brain/
          yield* session.send({
            id: 'p-live-2',
            prompt: 'follow up',
            modifiers: [],
            delivery: 'send',
          });
          for (let i = 0; i < 80; i++) {
            const snap = yield* session.snapshot;
            if (
              settledCount >= 1 &&
              liveSwarmUpdates >= 1 &&
              snap.capabilities.rewind?.conversation &&
              snap.swarm?.working === false
            ) {
              break;
            }
            yield* Effect.sleep('25 millis');
          }
          assert.ok(settledCount >= 1, 'prompt should settle before rewind');
          assert.ok(liveSwarmUpdates >= 1, 'live watcher should have published SwarmUpdated');

          yield* session.rewind({ targetPromptId: 'p-live-2', revertFiles: false });
          // Wait past several poll intervals to ensure no stale SwarmUpdated resurrects the old swarm
          yield* Effect.sleep('900 millis');
          const after = yield* session.snapshot;
          assert.equal(after.sessionId, FORKED);
          assert.equal(after.swarm, undefined);
          yield* Fiber.interrupt(obsFiber);
        }),
      ),
    );
  });
});

test('refused rewind (connected) preserves cursors without duplicating logs and replays events written during the fork, including on interruption', async () => {
  const { makeLiveSdkSession } = await import('../../drivers/sdk/live-session.js');
  const SUB1 = '44444444-4444-4444-8444-444444444444';

  for (const scenario of ['swarm-refused', 'subagent-refused', 'swarm-interrupted'] as const) {
    const mode = scenario === 'subagent-refused' ? 'subagent' : 'swarm';
    await withHome(async (home) => {
      const paths = agyBrainPaths(ROOT, home);
      if (mode === 'swarm') {
        writeJson(paths.swarmMembers, {
          title: 'Refused Rewind Swarm',
          members: {
            coordinator: { conversation_id: ROOT },
            alpha: { conversation_id: W1 },
          },
        });
        writeSteps(home, ROOT, [
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(Date.now() - 10_000).toISOString(),
            content: 'Done',
            tool_calls: [],
          },
        ]);
        writeSteps(home, W1, [
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(Date.now() - 10_000).toISOString(),
            content: 'Alpha step 1',
            tool_calls: [],
          },
        ]);
      } else {
        spawned(home, ROOT, SUB1, 'call-sub-1');
        const replyId = message(home, { inbox: ROOT, sender: SUB1 });
        writeJson(paths.readMarkers, { [replyId]: true });
        writeSteps(home, SUB1, [
          {
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: new Date(Date.now() - 10_000).toISOString(),
            content: 'Subagent step 1',
            tool_calls: [],
          },
        ]);
      }

      const openTransport = () =>
        Effect.gen(function* () {
          const peer = yield* makeFakeAcpPeer;
          peer.on('initialize', (req, p) =>
            p.reply(req.id, {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
            }),
          );
          peer.on('session/list', (req, p) =>
            p.reply(req.id, { sessions: [{ sessionId: ROOT, cwd: '/tmp' }] }),
          );
          peer.on('session/load', (req, p) =>
            Effect.gen(function* () {
              yield* p.update(ROOT, {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'first' },
              });
              if (mode === 'subagent') {
                yield* p.update(ROOT, {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'call-sub-1',
                  name: 'invoke_subagent',
                  rawInput: { TypeName: 'research', Role: 'Helper' },
                  status: 'completed',
                });
              }
              yield* p.update(ROOT, {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'msg-1',
                content: { type: 'text', text: 'first reply' },
              });
              yield* p.reply(req.id, { sessionId: ROOT, configOptions: [] });
            }),
          );
          peer.on('session/resume', (req, p) =>
            p.reply(req.id, { sessionId: ROOT, configOptions: [] }),
          );
          peer.on('session/set_config_option', (req, p) => p.reply(req.id, { configOptions: [] }));
          peer.on('session/prompt', (req, p) =>
            Effect.gen(function* () {
              yield* p.update(ROOT, {
                sessionUpdate: 'agent_message_chunk',
                messageId: 'msg-2',
                content: { type: 'text', text: 'second reply' },
              });
              yield* p.reply(req.id, { stopReason: 'end_turn' });
            }),
          );
          peer.on('session/fork', (req, p) =>
            Effect.gen(function* () {
              // Write a new step (and cancel notice for swarm) while the fork is in flight
              const targetConv = mode === 'swarm' ? W1 : SUB1;
              writeSteps(home, targetConv, [
                {
                  step_index: 2,
                  type: 'PLANNER_RESPONSE',
                  status: 'DONE',
                  created_at: new Date(Date.now() - 2000).toISOString(),
                  content: 'Step during fork',
                  tool_calls: [],
                },
              ]);
              if (mode === 'swarm') {
                writeJson(`${paths.messages}/00000000-0000-4000-8000-000000000889.json`, {
                  id: '00000000-0000-4000-8000-000000000889',
                  recipient: ROOT,
                  sender: 'system',
                  priority: 'MESSAGE_PRIORITY_LOW',
                  timestamp: new Date(Date.now() + 2000).toISOString(),
                  content:
                    '[Notice] All your subagents and background tasks have been stopped due to user force cancellation.',
                });
              }
              if (scenario === 'swarm-interrupted') {
                yield* Effect.sleep('2 seconds');
              } else {
                yield* Effect.sleep('700 millis');
                yield* p.fail(req.id, -32602, 'Invalid messageId');
              }
            }),
          );
          return peer.transport;
        });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const source = yield* antigravityWorkerSource({
              cwd: '/tmp',
              sessionId: ROOT,
              brainRoot: home,
              timing: { graceMs: 10 },
              openTransport,
            });
            const session = yield* makeLiveSdkSession({
              executionId: `sdk-refused-rewind-${scenario}`,
              harness: 'antigravity',
              source,
            });

            let settledCount = 0;
            let liveSwarmSeen = false;
            const obsFiber = yield* session.observe.pipe(
              Stream.runForEach((obs) =>
                Effect.sync(() => {
                  if (obs._tag === 'Settled') settledCount += 1;
                  if (obs._tag === 'SwarmUpdated' && obs.swarm !== null) liveSwarmSeen = true;
                }),
              ),
              Effect.forkScoped,
            );

            // Connect and run a live prompt so the watcher is actively polling
            yield* session.send({
              id: 'p-live-refused',
              prompt: 'hello',
              modifiers: [],
              delivery: 'send',
            });
            for (let i = 0; i < 80; i++) {
              const snap = yield* session.snapshot;
              if (
                settledCount >= 1 &&
                snap.capabilities.rewind?.conversation &&
                (mode === 'subagent' || liveSwarmSeen)
              ) {
                break;
              }
              yield* Effect.sleep('25 millis');
            }
            assert.ok(settledCount >= 1, `${scenario}: prompt should settle`);
            if (mode === 'swarm') assert.equal(liveSwarmSeen, true);

            const targetParent = mode === 'swarm' ? W1 : 'call-sub-1';
            const beforeTexts = (yield* session.snapshot).history
              .filter((e) => e.parentToolUseId === targetParent && e._tag === 'text')
              .map((e) => (e._tag === 'text' ? e.text : ''));
            assert.deepEqual(beforeTexts, [mode === 'swarm' ? 'Alpha step 1' : 'Subagent step 1']);

            if (scenario === 'swarm-interrupted') {
              const rewindFiber = yield* session
                .rewind({ targetPromptId: 'p-live-refused', revertFiles: false })
                .pipe(Effect.forkScoped);
              // Let the fork start and the watcher buffer events during pause, then interrupt
              yield* Effect.sleep('700 millis');
              yield* Fiber.interrupt(rewindFiber);
            } else {
              const res = yield* session
                .rewind({ targetPromptId: 'p-live-refused', revertFiles: false })
                .pipe(Effect.result);
              assert.equal(res._tag, 'Failure');
            }

            // Buffered events must be replayed (no lost step, no duplicate step 1, and cancel status applied)
            for (let i = 0; i < 60; i++) {
              const snap = yield* session.snapshot;
              const texts = snap.history
                .filter((e) => e.parentToolUseId === targetParent && e._tag === 'text')
                .map((e) => (e._tag === 'text' ? e.text : ''));
              if (
                texts.includes('Step during fork') &&
                (mode === 'subagent' || snap.swarm?.status === 'stopped')
              ) {
                break;
              }
              yield* Effect.sleep('25 millis');
            }
            const afterSnap = yield* session.snapshot;
            const afterTexts = afterSnap.history
              .filter((e) => e.parentToolUseId === targetParent && e._tag === 'text')
              .map((e) => (e._tag === 'text' ? e.text : ''));
            assert.deepEqual(
              afterTexts,
              [mode === 'swarm' ? 'Alpha step 1' : 'Subagent step 1', 'Step during fork'],
              `${scenario}: step 1 must not duplicate and step during fork must not be lost`,
            );
            if (mode === 'swarm') {
              assert.equal(afterSnap.swarm?.status, 'stopped');
            }

            yield* Fiber.interrupt(obsFiber);
          }),
        ),
      );
    });
  }
});

test('plan approval while swarm is working: entering Bypass holds relaunch and runs strictly; leaving Bypass defers build prompt until non-Bypass relaunch completes', async () => {
  for (const direction of ['enter-bypass', 'leave-bypass'] as const) {
    await withHome(async (home) => {
      const paths = agyBrainPaths(ROOT, home);
      writeJson(paths.swarmMembers, {
        title: 'Plan Guard Swarm',
        members: {
          coordinator: { conversation_id: ROOT },
          alpha: { conversation_id: W1 },
        },
      });
      writeSteps(home, ROOT, [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(Date.now() - 10_000).toISOString(),
          content: 'Ready',
          tool_calls: [],
        },
      ]);
      // Worker W1 is actively working
      writeSteps(home, W1, [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(Date.now() + 60_000).toISOString(),
          content: 'Still working',
          tool_calls: [{ name: 'read_file', args: {} }],
        },
      ]);

      const launchedFlags: boolean[] = [];
      const promptsByBypass: Array<{ readonly bypass: boolean; readonly text: string }> = [];

      const openTransport = ({ bypass }: { readonly bypass: boolean }) =>
        Effect.gen(function* () {
          launchedFlags.push(bypass);
          const peer = yield* makeFakeAcpPeer;
          peer.on('initialize', (req, p) =>
            p.reply(req.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } }),
          );
          peer.on('session/list', (req, p) =>
            p.reply(req.id, { sessions: [{ sessionId: ROOT, cwd: '/tmp' }] }),
          );
          peer.on('session/load', (req, p) =>
            p.reply(req.id, { sessionId: ROOT, configOptions: [] }),
          );
          peer.on('session/resume', (req, p) =>
            p.reply(req.id, { sessionId: ROOT, configOptions: [] }),
          );
          peer.on('session/set_config_option', (req, p) => p.reply(req.id, { configOptions: [] }));
          peer.on('session/prompt', (req, p) =>
            Effect.gen(function* () {
              const promptBlocks = Array.isArray(req.params.prompt) ? req.params.prompt : [];
              const text = promptBlocks
                .map((b) =>
                  typeof b === 'object' && b !== null && 'text' in b ? String(b.text) : '',
                )
                .join('');
              promptsByBypass.push({ bypass, text });
              yield* p.update(ROOT, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '# Plan\nDo the work.' },
              });
              yield* p.reply(req.id, { stopReason: 'end_turn' });
            }),
          );
          return peer.transport;
        });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const startBypass = direction === 'leave-bypass';
            const source = yield* antigravityWorkerSource({
              cwd: '/tmp',
              sessionId: ROOT,
              brainRoot: home,
              timing: { graceMs: 10 },
              openTransport,
            });

            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source
              .connect(Stream.fromQueue(inbox), {
                model: null,
                effort: null,
                options: { approvalMode: startBypass ? 'bypass' : 'ask' },
                effectiveOptions: { approvalMode: startBypass ? 'bypass' : 'ask' },
                pendingOptions: {},
                plan: true,
                pendingPlan: null,
              })
              .pipe(
                Stream.runForEach((ev) => Effect.sync(() => void events.push(ev))),
                Effect.forkScoped,
              );

            // Wait for swarmWorking === true
            for (let i = 0; i < 60; i++) {
              const last = [...events].reverse().find((e) => e._tag === 'SwarmUpdated');
              if (last?._tag === 'SwarmUpdated' && last.swarm?.working === true) break;
              yield* Effect.sleep('25 millis');
            }

            // Produce a plan interaction
            yield* Queue.offer(inbox, {
              id: 'p-plan',
              prompt: 'Plan the change',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            let planRequestId: string | null = null;
            for (let i = 0; i < 60; i++) {
              const req = events.find(
                (e) => e._tag === 'InteractionRequested' && e.interaction.kind === 'plan',
              );
              if (req?._tag === 'InteractionRequested') {
                planRequestId = req.interaction.requestId;
                break;
              }
              yield* Effect.sleep('25 millis');
            }
            assert.ok(planRequestId, `${direction}: expected plan interaction`);

            const launchesBeforeApprove = launchedFlags.length;
            const targetBuildMode = direction === 'enter-bypass' ? 'bypass' : 'ask';
            yield* source.respondToPrompt(planRequestId, {
              kind: 'plan',
              decision: 'build',
              buildMode: targetBuildMode,
            });

            // Neither direction relaunches while swarm is working
            yield* Effect.sleep('25 millis');
            assert.equal(launchedFlags.length, launchesBeforeApprove);

            const buildPromptsNow = promptsByBypass.filter((p) =>
              p.text.includes('Proceed with implementing the approved plan'),
            );
            if (direction === 'enter-bypass') {
              // Entering Bypass: build runs immediately on the stricter non-Bypass process
              assert.equal(buildPromptsNow.length, 1);
              assert.equal(buildPromptsNow[0]!.bypass, false);
            } else {
              // Leaving Bypass: build prompt MUST NOT be sent to the Bypass process!
              assert.equal(buildPromptsNow.length, 0);
            }

            // Now let the swarm stop via force cancellation -> deferred relaunch fires
            writeJson(`${paths.messages}/00000000-0000-4000-8000-000000000991.json`, {
              id: '00000000-0000-4000-8000-000000000991',
              recipient: ROOT,
              sender: 'system',
              priority: 'MESSAGE_PRIORITY_LOW',
              timestamp: new Date(Date.now() + 120_000).toISOString(),
              content:
                '[Notice] All your subagents and background tasks have been stopped due to user force cancellation.',
            });

            for (let i = 0; i < 80; i++) {
              const buildAfter = promptsByBypass.filter((p) =>
                p.text.includes('Proceed with implementing the approved plan'),
              );
              if (
                launchedFlags.length > launchesBeforeApprove &&
                (direction === 'enter-bypass' || buildAfter.length >= 1)
              ) {
                break;
              }
              yield* Effect.sleep('25 millis');
            }

            assert.equal(launchedFlags.length, launchesBeforeApprove + 1);
            assert.equal(launchedFlags.at(-1), direction === 'enter-bypass');
            if (direction === 'leave-bypass') {
              const buildAfter = promptsByBypass.filter((p) =>
                p.text.includes('Proceed with implementing the approved plan'),
              );
              assert.equal(buildAfter.length, 1);
              assert.equal(
                buildAfter[0]!.bypass,
                false,
                'build must run on the non-Bypass process',
              );
            }

            yield* Fiber.interrupt(fiber);
          }),
        ),
      );
    });
  }
});

test('held leave-Bypass plan build: switching back to Bypass dispatches once immediately; failed relaunch clears build with notice so later mode changes send nothing', async () => {
  const { AcpSpawnFailed } = await import('./acp-process.js');

  for (const outcome of ['switch-back-to-bypass', 'relaunch-failed'] as const) {
    await withHome(async (home) => {
      const paths = agyBrainPaths(ROOT, home);
      writeJson(paths.swarmMembers, {
        title: 'Held Build Lifecycle',
        members: {
          coordinator: { conversation_id: ROOT },
          alpha: { conversation_id: W1 },
        },
      });
      writeSteps(home, ROOT, [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(Date.now() - 10_000).toISOString(),
          content: 'Ready',
          tool_calls: [],
        },
      ]);
      writeSteps(home, W1, [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(Date.now() + 60_000).toISOString(),
          content: 'Working',
          tool_calls: [{ name: 'read_file', args: {} }],
        },
      ]);

      let nonBypassAttempt = 0;
      const promptsByBypass: Array<{ readonly bypass: boolean; readonly text: string }> = [];

      const openTransport = ({ bypass }: { readonly bypass: boolean }) =>
        Effect.gen(function* () {
          if (!bypass) {
            nonBypassAttempt += 1;
            // In `relaunch-failed`, fail the first non-Bypass relaunch (attempt 2, after initial attach)
            if (outcome === 'relaunch-failed' && nonBypassAttempt === 2) {
              return yield* new AcpSpawnFailed({
                command: 'agy',
                systemErrorCode: null,
                cause: new Error('spawn failed'),
              });
            }
          }
          const peer = yield* makeFakeAcpPeer;
          peer.on('initialize', (req, p) =>
            p.reply(req.id, { protocolVersion: 1, agentCapabilities: { loadSession: true } }),
          );
          peer.on('session/list', (req, p) =>
            p.reply(req.id, { sessions: [{ sessionId: ROOT, cwd: '/tmp' }] }),
          );
          peer.on('session/load', (req, p) =>
            p.reply(req.id, { sessionId: ROOT, configOptions: [] }),
          );
          peer.on('session/resume', (req, p) =>
            p.reply(req.id, { sessionId: ROOT, configOptions: [] }),
          );
          peer.on('session/set_config_option', (req, p) => p.reply(req.id, { configOptions: [] }));
          peer.on('session/prompt', (req, p) =>
            Effect.gen(function* () {
              const promptBlocks = Array.isArray(req.params.prompt) ? req.params.prompt : [];
              const text = promptBlocks
                .map((b) =>
                  typeof b === 'object' && b !== null && 'text' in b ? String(b.text) : '',
                )
                .join('');
              promptsByBypass.push({ bypass, text });
              yield* p.update(ROOT, {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '# Plan\nBuild step.' },
              });
              yield* p.reply(req.id, { stopReason: 'end_turn' });
            }),
          );
          return peer.transport;
        });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const source = yield* antigravityWorkerSource({
              cwd: '/tmp',
              sessionId: ROOT,
              brainRoot: home,
              timing: { graceMs: 10 },
              openTransport,
            });
            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source
              .connect(Stream.fromQueue(inbox), {
                model: null,
                effort: null,
                options: { approvalMode: 'bypass' },
                effectiveOptions: { approvalMode: 'bypass' },
                pendingOptions: {},
                plan: true,
                pendingPlan: null,
              })
              .pipe(
                Stream.runForEach((ev) => Effect.sync(() => void events.push(ev))),
                Effect.forkScoped,
              );

            for (let i = 0; i < 60; i++) {
              const last = [...events].reverse().find((e) => e._tag === 'SwarmUpdated');
              if (last?._tag === 'SwarmUpdated' && last.swarm?.working === true) break;
              yield* Effect.sleep('25 millis');
            }

            yield* Queue.offer(inbox, {
              id: 'p-plan',
              prompt: 'Make plan',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            let planRequestId: string | null = null;
            for (let i = 0; i < 60; i++) {
              const req = events.find(
                (e) => e._tag === 'InteractionRequested' && e.interaction.kind === 'plan',
              );
              if (req?._tag === 'InteractionRequested') {
                planRequestId = req.interaction.requestId;
                break;
              }
              yield* Effect.sleep('25 millis');
            }
            assert.ok(planRequestId);

            // Approve plan with 'ask' while running in Bypass + swarm working -> held
            yield* source.respondToPrompt(planRequestId, {
              kind: 'plan',
              decision: 'build',
              buildMode: 'ask',
            });
            yield* Effect.sleep('25 millis');
            assert.equal(
              promptsByBypass.filter((p) => p.text.includes('Proceed with implementing')).length,
              0,
            );

            if (outcome === 'switch-back-to-bypass') {
              // User switches back to Bypass -> held build dispatches once in Bypass
              yield* source.setOption('approvalMode', 'bypass');
              for (let i = 0; i < 40; i++) {
                if (
                  promptsByBypass.filter((p) => p.text.includes('Proceed with implementing'))
                    .length >= 1
                ) {
                  break;
                }
                yield* Effect.sleep('25 millis');
              }
              assert.equal(
                promptsByBypass.filter((p) => p.text.includes('Proceed with implementing')).length,
                1,
              );
              // Stop swarm, then switch to Ask later -> MUST NOT re-send the old build prompt
              writeJson(`${paths.messages}/00000000-0000-4000-8000-000000000992.json`, {
                id: '00000000-0000-4000-8000-000000000992',
                recipient: ROOT,
                sender: 'system',
                priority: 'MESSAGE_PRIORITY_LOW',
                timestamp: new Date(Date.now() + 120_000).toISOString(),
                content:
                  '[Notice] All your subagents and background tasks have been stopped due to user force cancellation.',
              });
              for (let i = 0; i < 60; i++) {
                const last = [...events].reverse().find((e) => e._tag === 'SwarmUpdated');
                if (last?._tag === 'SwarmUpdated' && last.swarm?.working === false) break;
                yield* Effect.sleep('25 millis');
              }
              yield* source.setOption('approvalMode', 'ask');
              yield* Effect.sleep('50 millis');
              assert.equal(
                promptsByBypass.filter((p) => p.text.includes('Proceed with implementing')).length,
                1,
              );
            } else {
              // Stop swarm -> deferred leave-Bypass relaunch fails -> build cleared with warning notice
              writeJson(`${paths.messages}/00000000-0000-4000-8000-000000000993.json`, {
                id: '00000000-0000-4000-8000-000000000993',
                recipient: ROOT,
                sender: 'system',
                priority: 'MESSAGE_PRIORITY_LOW',
                timestamp: new Date(Date.now() + 120_000).toISOString(),
                content:
                  '[Notice] All your subagents and background tasks have been stopped due to user force cancellation.',
              });
              for (let i = 0; i < 80; i++) {
                if (
                  events.some((e) => e._tag === 'Notice' && e.code === 'plan_build_not_started')
                ) {
                  break;
                }
                yield* Effect.sleep('25 millis');
              }
              assert.equal(
                events.some((e) => e._tag === 'Notice' && e.code === 'plan_build_not_started'),
                true,
              );
              assert.equal(
                promptsByBypass.filter((p) => p.text.includes('Proceed with implementing')).length,
                0,
              );
              // A later successful switch to Ask MUST NOT send the cleared build prompt
              yield* source.setOption('approvalMode', 'ask');
              yield* Effect.sleep('50 millis');
              assert.equal(
                promptsByBypass.filter((p) => p.text.includes('Proceed with implementing')).length,
                0,
              );
            }

            yield* Fiber.interrupt(fiber);
          }),
        ),
      );
    });
  }
});
