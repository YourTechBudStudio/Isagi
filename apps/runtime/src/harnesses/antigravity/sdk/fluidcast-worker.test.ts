import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { Deferred, Effect, Fiber, Queue, Stream } from 'effect';

import type { LiveSdkSourceCommand, LiveSdkSourceEvent } from '../../drivers/sdk/index.js';
import { AcpSpawnFailed } from './acp-process.js';
import { makeFakeAcpPeer, type FakeAcpPeer } from './acp-testing.js';
import { mergeToolCall, toolCallSpawn } from './fluidcast-transcript.js';
import {
  antigravityWorkerSource,
  buildAgyElicitationAcceptContent,
  composeAntigravityMessage,
  mapAgyElicitationRequest,
  mapAgyPermissionRequest,
} from './fluidcast-worker.js';

const sessionId = 'd5241f2a-19da-4647-b8a9-f8ee6006eb3d';

describe('Antigravity pure helpers', () => {
  it('composes single and multiple /skill modifiers', () => {
    assert.equal(composeAntigravityMessage('Go.', []), 'Go.');
    assert.equal(composeAntigravityMessage('Go.', [{ name: 'plan' }]), '/plan Go.');
    assert.equal(
      composeAntigravityMessage('Go.', [{ name: 'plan' }, { name: 'review' }]),
      '/plan /review\nGo.',
    );
  });

  it('mergeToolCall preserves non-empty known.rawInput on empty {} partial updates', () => {
    const first = mergeToolCall(undefined, {
      toolCallId: 'c1',
      name: 'write_file',
      rawInput: { Path: '/repo/a.ts', Content: 'hello' },
    });
    const merged = mergeToolCall(first, {
      toolCallId: 'c1',
      status: 'completed',
      rawInput: {},
    });
    assert.deepEqual(merged.rawInput, { Path: '/repo/a.ts', Content: 'hello' });
    assert.equal(merged.status, 'completed');
  });

  it('extracts run_workflow Script-only workflow spawn', () => {
    const spawn = toolCallSpawn(
      {
        toolCallId: 'wf-1',
        name: 'run_workflow',
        rawInput: { Description: 'Audit files', Script: 'print("hello")' },
      },
      null,
      1000,
    );
    assert.ok(spawn !== null);
    assert.equal(spawn.kind, 'workflow');
    assert.deepEqual(spawn.workflow?.tabs, ['script']);
    assert.equal(spawn.workflow?.script, 'print("hello")');
    assert.equal(spawn.workflow?.scriptLanguage, 'python');
  });

  it('maps session/request_permission and elicitation/create (single, multi, free-text, qN_other, isSecret)', () => {
    const perm = mapAgyPermissionRequest('perm-1', {
      toolCall: { name: 'run_command', title: 'Run tests', rawInput: { CommandLine: 'pnpm test' } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'allow_always', kind: 'allow_always' },
        { optionId: 'reject_once', kind: 'reject_once' },
        { optionId: 'reject_always', kind: 'reject_always' },
      ],
    });
    assert.equal(perm.kind, 'approval');
    assert.equal(perm.command, 'pnpm test');
    assert.deepEqual(
      perm.options.map((o) => [o.id, o.kind, o.shortcutDigit]),
      [
        ['allow_once', 'allow_once', 1],
        ['reject_once', 'deny', 2],
      ],
    );

    const elic = mapAgyElicitationRequest('el-1', {
      mode: 'form',
      toolCallId: 'call_ask_1',
      message: 'Need details',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            title: 'Target env',
            oneOf: [
              { const: 'dev', title: 'Dev (Recommended)' },
              { const: 'prod', title: 'Prod' },
            ],
          },
          q1_other: { type: 'string', title: 'Other' },
          q2: {
            title: 'Features',
            type: 'array',
            items: {
              anyOf: [
                { const: 'a', title: 'Alpha' },
                { const: 'b', title: 'Beta' },
              ],
            },
          },
          q3: { type: 'string', title: 'API key', format: 'password' },
        },
      },
    });
    assert.ok(elic !== null);
    assert.equal(elic.interaction.toolUseId, 'call_ask_1');
    assert.equal(elic.interaction.questions.length, 3);
    assert.equal(elic.interaction.questions[0]?.allowCustomAnswer, true);
    assert.equal(elic.interaction.questions[0]?.options[0]?.recommended, true);
    assert.equal(elic.interaction.questions[0]?.options[0]?.label, 'Dev');
    assert.equal(elic.interaction.questions[0]?.options[0]?.id, 'dev');
    assert.equal(elic.interaction.questions[1]?.multiSelect, true);
    assert.equal(elic.interaction.questions[2]?.isSecret, true);
    assert.deepEqual(elic.interaction.questions[2]?.options, []);

    const content = buildAgyElicitationAcceptContent(
      elic.interaction,
      elic.otherFieldByQuestionId,
      {
        q1: ['staging'],
        q2: ['a', 'b'],
        q3: ['super-secret'],
      },
    );
    assert.deepEqual(content, {
      q1_other: 'staging',
      q2: ['a', 'b'],
      q3: 'super-secret',
    });
  });
});

describe('Antigravity LiveSdkSessionSource', () => {
  it('pre-warms Phase 1 session/new to surface skills before connect, reuses it on connect, handles Bypass relaunch + failure fallback, and Capture 2 Plan hand-off', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-worker-'));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const launchedBypassFlags: boolean[] = [];
            let failNextBypass = false;
            const peers: FakeAcpPeer[] = [];
            let newSessionCalls = 0;

            const openTransport = ({ bypass }: { readonly bypass: boolean }) =>
              Effect.gen(function* () {
                launchedBypassFlags.push(bypass);
                if (bypass && failNextBypass) {
                  failNextBypass = false;
                  return yield* new AcpSpawnFailed({
                    command: 'agy',
                    systemErrorCode: 'ENOENT',
                    cause: new Error('bypass launch failed'),
                  });
                }
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                  }),
                );
                peer.on('session/new', (req) =>
                  Effect.gen(function* () {
                    newSessionCalls += 1;
                    yield* peer.reply(req.id, {
                      sessionId,
                      configOptions: [
                        {
                          id: 'mode',
                          category: 'mode',
                          currentValue: 'default',
                          options: [
                            { value: 'default', name: 'Ask', description: 'Ask first' },
                            {
                              value: 'accept-edits',
                              name: 'Auto-edit',
                              description: 'Auto edits',
                            },
                            { value: 'auto', name: 'Auto', description: 'Auto mode' },
                            { value: 'plan', name: 'Plan', description: 'Plan mode' },
                          ],
                        },
                      ],
                    });
                    yield* peer.update(sessionId, {
                      sessionUpdate: 'available_commands_update',
                      availableCommands: [{ name: 'initial-skill', description: 'From Phase 1' }],
                    });
                  }),
                );
                peer.on('session/load', (req) => peer.reply(req.id, { sessionId }));
                peer.on('session/resume', (req) =>
                  peer.reply(req.id, {
                    sessionId,
                    configOptions: [
                      {
                        id: 'mode',
                        category: 'mode',
                        currentValue: 'default',
                        options: [{ value: 'default', name: 'Ask' }],
                      },
                    ],
                  }),
                );
                peer.on('session/set_config_option', (req) =>
                  peer.reply(req.id, { configOptions: [] }),
                );
                peer.on('session/prompt', (req) =>
                  Effect.gen(function* () {
                    yield* peer.update(sessionId, {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: 'Wrote implementation_plan.md.' },
                    });
                    yield* peer.reply(req.id, { stopReason: 'end_turn' });
                  }),
                );
                peers.push(peer as never);
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () =>
                Effect.succeed(
                  'gemini-3-pro-low\tGemini 3 Pro (Low)\ngemini-3-pro-high\tGemini 3 Pro (High)\n',
                ),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            // Phase 1 handshake pre-warms session/new and discoverSkills surfaces skills BEFORE connect!
            const hs = yield* source.handshake;
            assert.equal(newSessionCalls, 1);
            assert.equal(hs.capabilities.models.length, 1);
            assert.equal(hs.capabilities.models[0]?.id, 'gemini-3-pro');
            assert.deepEqual(hs.capabilities.models[0]?.supportedEfforts, ['low', 'high']);
            const initialSkills = yield* source.discoverSkills;
            assert.deepEqual(initialSkills, [
              { name: 'initial-skill', description: 'From Phase 1' },
            ]);

            // Phase 2 connect reuses the pre-warmed session (still 1 session/new total)
            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source.connect(Stream.fromQueue(inbox), hs.settings).pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                }),
              ),
              Effect.forkScoped,
            );
            yield* Effect.sleep('30 millis');
            assert.equal(newSessionCalls, 1);

            // Bypass relaunch failure falls back cleanly to non-bypass with warn notice
            failNextBypass = true;
            const failedBypass = yield* source.setApprovalMode('bypass');
            assert.equal(failedBypass?.settings.effectiveApprovalMode, 'ask');
            yield* Effect.sleep('15 millis');
            assert.ok(events.some((e) => e._tag === 'Notice' && e.tone === 'warn'));

            // Bypass relaunch succeeds when idle -> sets effectiveApprovalMode = 'bypass' & emits relaunched_bypass
            const okBypass = yield* source.setApprovalMode('bypass');
            assert.equal(okBypass?.settings.effectiveApprovalMode, 'bypass');
            yield* Effect.sleep('15 millis');
            assert.ok(events.some((e) => e._tag === 'Notice' && e.code === 'relaunched_bypass'));
            assert.ok(launchedBypassFlags.includes(true));

            // Capture 2 Plan hand-off: write implementation_plan.md in brain dir, enable Plan, send prompt
            const planDir = join(homeDir, '.gemini', 'antigravity-cli', 'brain', sessionId);
            mkdirSync(planDir, { recursive: true });
            writeFileSync(
              join(planDir, 'implementation_plan.md'),
              '# Agy Plan\nFull details here.',
            );
            yield* source.setPlan(true);
            yield* Queue.offer(inbox, {
              id: 'p1',
              prompt: 'Plan the feature',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* Effect.sleep('60 millis');
            const planReq = events.find(
              (e): e is Extract<LiveSdkSourceEvent, { _tag: 'InteractionRequested' }> =>
                e._tag === 'InteractionRequested' && e.interaction.kind === 'plan',
            );
            assert.ok(planReq !== undefined);
            assert.equal(
              planReq.interaction.kind === 'plan' && planReq.interaction.plan.title,
              'Agy Plan',
            );
            assert.ok(
              planReq.interaction.kind === 'plan' &&
                planReq.interaction.plan.markdown.includes('Full details here.'),
            );

            // Approving plan with buildMode='auto-edit' while bypassLaunched must relaunch WITHOUT bypass
            const relaunchesBefore = launchedBypassFlags.length;
            yield* source.respondToPrompt(planReq.interaction.requestId, {
              kind: 'plan',
              decision: 'build',
              buildMode: 'auto-edit',
            });
            yield* Effect.sleep('40 millis');
            assert.equal(launchedBypassFlags.length, relaunchesBefore + 1);
            assert.equal(launchedBypassFlags.at(-1), false);
            assert.ok(
              events.some((e) => e._tag === 'PlanApproved' && e.plan.buildMode === 'auto-edit'),
            );

            // Live available_commands_update emits SkillsUpdated & updates discoverSkills
            const activePeer = peers.at(-1)!;
            yield* activePeer.update(sessionId, {
              sessionUpdate: 'available_commands_update',
              availableCommands: [{ name: 'audit', description: 'Run audit' }],
            });
            yield* activePeer.update(sessionId, {
              sessionUpdate: 'current_mode_update',
              currentModeId: 'auto',
            });
            yield* Effect.sleep('25 millis');
            const liveSkills = yield* source.discoverSkills;
            assert.deepEqual(liveSkills, [{ name: 'audit', description: 'Run audit' }]);
            assert.ok(
              events.some(
                (e) =>
                  e._tag === 'SkillsUpdated' &&
                  e.skills.length === 1 &&
                  e.skills[0]?.name === 'audit',
              ),
            );
            assert.ok(
              events.some(
                (e) => e._tag === 'SettingsChanged' && e.settings.effectiveApprovalMode === 'auto',
              ),
            );

            yield* Fiber.interrupt(fiber);
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('defers Bypass relaunch while busy and drains queued prompts after relaunch, and faults with AntigravityExited on unexpected close', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-worker-2-'));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const launchedBypassFlags: boolean[] = [];
            const promptsSeen: string[] = [];
            let resolveFirstPrompt: (() => void) | null = null;
            const peers: FakeAcpPeer[] = [];

            const openTransport = ({ bypass }: { readonly bypass: boolean }) =>
              Effect.gen(function* () {
                launchedBypassFlags.push(bypass);
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                  }),
                );
                peer.on('session/new', (req) =>
                  peer.reply(req.id, {
                    sessionId,
                    configOptions: [
                      {
                        id: 'mode',
                        category: 'mode',
                        currentValue: 'default',
                        options: [{ value: 'default', name: 'Ask' }],
                      },
                    ],
                  }),
                );
                peer.on('session/load', (req) => peer.reply(req.id, { sessionId }));
                peer.on('session/resume', (req) => peer.reply(req.id, { sessionId }));
                peer.on('session/set_config_option', (req) =>
                  peer.reply(req.id, { configOptions: [] }),
                );
                peer.on('session/prompt', (req) =>
                  Effect.gen(function* () {
                    const promptText = JSON.stringify(req.params);
                    promptsSeen.push(promptText);
                    if (promptsSeen.length === 1) {
                      yield* Effect.callback<void>((resume) => {
                        resolveFirstPrompt = () => resume(Effect.void);
                      });
                    }
                    yield* peer.reply(req.id, { stopReason: 'end_turn' });
                  }),
                );
                peers.push(peer as never);
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source
              .connect(Stream.fromQueue(inbox), {
                model: null,
                effort: null,
                approvalMode: null,
                effectiveApprovalMode: 'ask',
                pendingApprovalMode: null,
                plan: false,
                pendingPlan: null,
              })
              .pipe(
                Stream.runForEach((ev) =>
                  Effect.sync(() => {
                    events.push(ev);
                  }),
                ),
                Effect.result,
                Effect.forkScoped,
              );
            yield* Effect.sleep('25 millis');

            // Start turn 1 (blocks until resolveFirstPrompt)
            yield* Queue.offer(inbox, {
              id: 'm1',
              prompt: 'First turn',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* Effect.sleep('25 millis');

            // Request Bypass while busy -> deferred
            const deferred = yield* source.setApprovalMode('bypass');
            assert.equal(deferred?.settings.pendingApprovalMode, 'bypass');
            assert.deepEqual(launchedBypassFlags, [false]);

            // Queue a second prompt while busy
            yield* Queue.offer(inbox, {
              id: 'm2',
              prompt: 'Queued after relaunch',
              modifiers: [],
              attachments: [],
              delivery: 'queue',
            });
            yield* Effect.sleep('15 millis');
            assert.equal(promptsSeen.length, 1);

            // Finish turn 1 -> relaunches in Bypass AND drains m2 on the new connection!
            (resolveFirstPrompt as (() => void) | null)?.();
            yield* Effect.sleep('80 millis');
            assert.deepEqual(launchedBypassFlags, [false, true]);
            assert.equal(promptsSeen.length, 2);
            assert.match(promptsSeen[1] ?? '', /Queued after relaunch/);

            // Unexpectedly closing the active peer must fault the stream with AntigravityExited
            yield* peers.at(-1)!.close;
            const exitResult = yield* Fiber.join(fiber);
            assert.equal(exitResult._tag, 'Failure');
            assert.equal(exitResult.failure.reason, 'AntigravityExited');
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('queues prompts arriving mid-relaunch until session/resume completes, and faults with AntigravityExited when leaving Bypass fails and cannot restore', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-worker-3-'));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let resumeCalls = 0;
            let releaseResume: (() => void) | null = null;
            let failAllSpawns = false;
            const promptOrder: string[] = [];

            const openTransport = ({ bypass }: { readonly bypass: boolean }) =>
              Effect.gen(function* () {
                if (failAllSpawns) {
                  return yield* new AcpSpawnFailed({
                    command: 'agy',
                    systemErrorCode: 'ENOENT',
                    cause: new Error('spawn failed'),
                  });
                }
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                  }),
                );
                peer.on('session/new', (req) =>
                  peer.reply(req.id, {
                    sessionId,
                    configOptions: [
                      {
                        id: 'mode',
                        category: 'mode',
                        currentValue: 'default',
                        options: [{ value: 'default', name: 'Ask' }],
                      },
                    ],
                  }),
                );
                peer.on('session/load', (req) => peer.reply(req.id, { sessionId }));
                peer.on('session/resume', (req) =>
                  Effect.gen(function* () {
                    resumeCalls += 1;
                    if (bypass && resumeCalls === 1) {
                      // Hold session/resume open while a prompt arrives mid-relaunch
                      yield* Effect.callback<void>((resume) => {
                        releaseResume = () => resume(Effect.void);
                      });
                    }
                    promptOrder.push('resumed');
                    yield* peer.reply(req.id, { sessionId });
                  }),
                );
                peer.on('session/set_config_option', (req) =>
                  peer.reply(req.id, { configOptions: [] }),
                );
                peer.on('session/prompt', (req) =>
                  Effect.gen(function* () {
                    promptOrder.push('prompt');
                    yield* peer.reply(req.id, { stopReason: 'end_turn' });
                  }),
                );
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const streamFiber = yield* source
              .connect(Stream.fromQueue(inbox), {
                model: null,
                effort: null,
                approvalMode: null,
                effectiveApprovalMode: 'ask',
                pendingApprovalMode: null,
                plan: false,
                pendingPlan: null,
              })
              .pipe(Stream.runDrain, Effect.result, Effect.forkScoped);
            yield* Effect.sleep('20 millis');

            // Start immediate idle Bypass relaunch in background; it pauses inside session/resume
            const relaunchFiber = yield* source.setApprovalMode('bypass').pipe(Effect.forkScoped);
            yield* Effect.sleep('25 millis');

            // User sends a prompt WHILE relaunch is still in session/resume: must NOT hit unloaded session!
            yield* Queue.offer(inbox, {
              id: 'mid-relaunch',
              prompt: 'Sent during relaunch',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* Effect.sleep('15 millis');
            assert.deepEqual(promptOrder, []);

            // Finish session/resume -> relaunch completes and drains the queued prompt in order!
            (releaseResume as (() => void) | null)?.();
            yield* Fiber.join(relaunchFiber);
            yield* Effect.sleep('40 millis');
            assert.deepEqual(promptOrder, ['resumed', 'prompt']);

            // Leaving Bypass fails AND restore fails -> session must fault with AntigravityExited
            failAllSpawns = true;
            const leaveResult = yield* source.setApprovalMode('ask').pipe(Effect.result);
            assert.equal(leaveResult._tag, 'Failure');
            const streamExit = yield* Fiber.join(streamFiber);
            assert.equal(streamExit._tag, 'Failure');
            assert.equal(streamExit.failure.reason, 'AntigravityExited');
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('remains usable and still faults on crash after a failed relaunch that restores Bypass (Effect.ensuring clears relaunching)', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-worker-4-'));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let failNonBypass = false;
            const promptsSeen: string[] = [];
            const peers: FakeAcpPeer[] = [];

            const openTransport = ({ bypass }: { readonly bypass: boolean }) =>
              Effect.gen(function* () {
                if (!bypass && failNonBypass) {
                  return yield* new AcpSpawnFailed({
                    command: 'agy',
                    systemErrorCode: 'ENOENT',
                    cause: new Error('non-bypass spawn failed'),
                  });
                }
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                  }),
                );
                peer.on('session/new', (req) => peer.reply(req.id, { sessionId }));
                peer.on('session/load', (req) => peer.reply(req.id, { sessionId }));
                peer.on('session/resume', (req) => peer.reply(req.id, { sessionId }));
                peer.on('session/set_config_option', (req) =>
                  peer.reply(req.id, { configOptions: [] }),
                );
                peer.on('session/prompt', (req) =>
                  Effect.gen(function* () {
                    promptsSeen.push(JSON.stringify(req.params));
                    yield* peer.reply(req.id, { stopReason: 'end_turn' });
                  }),
                );
                peers.push(peer as never);
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const streamFiber = yield* source
              .connect(Stream.fromQueue(inbox), {
                model: null,
                effort: null,
                approvalMode: 'bypass',
                effectiveApprovalMode: 'bypass',
                pendingApprovalMode: null,
                plan: false,
                pendingPlan: null,
              })
              .pipe(Stream.runDrain, Effect.result, Effect.forkScoped);
            yield* Effect.sleep('25 millis');

            // Leaving Bypass fails, restore-Bypass succeeds -> setApprovalMode returns Failure,
            // AND `relaunching` MUST be reset to false via Effect.ensuring!
            failNonBypass = true;
            const leaveRes = yield* source.setApprovalMode('ask').pipe(Effect.result);
            assert.equal(leaveRes._tag, 'Failure');

            // Session must STILL deliver prompts on the restored Bypass connection
            yield* Queue.offer(inbox, {
              id: 'after-failed-relaunch',
              prompt: 'Still works!',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* Effect.sleep('40 millis');
            assert.equal(promptsSeen.length, 1);
            assert.match(promptsSeen[0] ?? '', /Still works!/);

            // And unexpected crash of the restored peer must STILL fault with AntigravityExited
            yield* peers.at(-1)!.close;
            const exitResult = yield* Fiber.join(streamFiber);
            assert.equal(exitResult._tag, 'Failure');
            assert.equal(exitResult.failure.reason, 'AntigravityExited');
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('handles Bypass plan-build reset to default, both Bypass plan-build failure branches, and prompt-response RPC errors without killing the stream', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-worker-5-'));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let failBypassSpawn = false;
            let failSetMode = false;
            let failNextPrompt = false;
            const modeSets: string[] = [];
            const promptsSeen: string[] = [];

            const openTransport = ({ bypass }: { readonly bypass: boolean }) =>
              Effect.gen(function* () {
                if (bypass && failBypassSpawn) {
                  return yield* new AcpSpawnFailed({
                    command: 'agy',
                    systemErrorCode: 'ENOENT',
                    cause: new Error('bypass spawn failed'),
                  });
                }
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                  }),
                );
                peer.on('session/new', (req) => peer.reply(req.id, { sessionId }));
                peer.on('session/load', (req) => peer.reply(req.id, { sessionId }));
                peer.on('session/resume', (req) => peer.reply(req.id, { sessionId }));
                peer.on('session/set_config_option', (req) => {
                  const params = req.params as Record<string, unknown>;
                  if (params['configId'] === 'mode' && typeof params['value'] === 'string') {
                    modeSets.push(params['value']);
                    if (failSetMode) {
                      return peer.fail(req.id, -32000, 'mode rejected');
                    }
                  }
                  return peer.reply(req.id, { configOptions: [] });
                });
                peer.on('session/prompt', (req) =>
                  Effect.gen(function* () {
                    promptsSeen.push(JSON.stringify(req.params));
                    if (failNextPrompt) {
                      failNextPrompt = false;
                      yield* peer.fail(req.id, -32000, 'prompt rejected');
                      return;
                    }
                    yield* peer.update(sessionId, {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: '# Plan\nSteps.' },
                    });
                    yield* peer.reply(req.id, { stopReason: 'end_turn' });
                  }),
                );
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source
              .connect(Stream.fromQueue(inbox), {
                model: null,
                effort: null,
                approvalMode: null,
                effectiveApprovalMode: 'ask',
                pendingApprovalMode: null,
                plan: false,
                pendingPlan: null,
              })
              .pipe(
                Stream.runForEach((ev) =>
                  Effect.sync(() => {
                    events.push(ev);
                  }),
                ),
                Effect.forkScoped,
              );
            const waitFor = (predicate: () => boolean) =>
              Effect.gen(function* () {
                for (let attempt = 0; attempt < 200; attempt += 1) {
                  if (predicate()) return;
                  yield* Effect.sleep('5 millis');
                }
              });

            yield* waitFor(() => events.some((e) => e._tag === 'SessionStarted'));

            // 1. Prompt-response RPC failure settles turn with error Notice without killing the stream
            failNextPrompt = true;
            yield* Queue.offer(inbox, {
              id: 'p-err',
              prompt: 'Reject me',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* waitFor(
              () =>
                events.some((e) => e._tag === 'Notice' && e.code === 'AntigravityPromptRejected') &&
                events.some((e) => e._tag === 'Settled'),
            );
            assert.ok(
              events.some((e) => e._tag === 'Notice' && e.code === 'AntigravityPromptRejected'),
            );
            assert.ok(events.some((e) => e._tag === 'Settled'));

            // 2. Plan turn -> Build in Bypass when Bypass spawn FAILS: fallback must clear plan=false and apply 'default'
            yield* source.setPlan(true);
            yield* Queue.offer(inbox, {
              id: 'p-plan-1',
              prompt: 'Make plan 1',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* waitFor(() =>
              events.some(
                (e) => e._tag === 'InteractionRequested' && e.interaction.kind === 'plan',
              ),
            );
            const plan1 = events.findLast(
              (e): e is Extract<LiveSdkSourceEvent, { _tag: 'InteractionRequested' }> =>
                e._tag === 'InteractionRequested' && e.interaction.kind === 'plan',
            );
            assert.ok(plan1 !== undefined);

            failBypassSpawn = true;
            modeSets.length = 0;
            yield* source.respondToPrompt(plan1.interaction.requestId, {
              kind: 'plan',
              decision: 'build',
              buildMode: 'bypass',
            });
            yield* waitFor(
              () =>
                modeSets.includes('default') &&
                events.findLast((e) => e._tag === 'SettingsChanged')?.settings
                  .effectiveApprovalMode === 'ask',
            );
            assert.ok(modeSets.includes('default'));
            const latestAfterFallback = events.findLast(
              (e): e is Extract<LiveSdkSourceEvent, { _tag: 'SettingsChanged' }> =>
                e._tag === 'SettingsChanged',
            );
            assert.equal(latestAfterFallback?.settings.plan, false);
            assert.equal(latestAfterFallback?.settings.effectiveApprovalMode, 'ask');

            // 3. Plan turn -> Build in Bypass when Bypass spawn SUCCEEDS but setConfigOption('mode','default') FAILS:
            // must publish effectiveApprovalMode='bypass' matching the real launch state!
            failBypassSpawn = false;
            yield* source.setPlan(true);
            const planCountBefore2 = events.filter(
              (e) => e._tag === 'InteractionRequested' && e.interaction.kind === 'plan',
            ).length;
            yield* Queue.offer(inbox, {
              id: 'p-plan-2',
              prompt: 'Make plan 2',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* waitFor(
              () =>
                events.filter(
                  (e) => e._tag === 'InteractionRequested' && e.interaction.kind === 'plan',
                ).length > planCountBefore2,
            );
            const plan2 = events.findLast(
              (e): e is Extract<LiveSdkSourceEvent, { _tag: 'InteractionRequested' }> =>
                e._tag === 'InteractionRequested' && e.interaction.kind === 'plan',
            );
            assert.ok(plan2 !== undefined);

            failSetMode = true;
            modeSets.length = 0;
            const setModeFailRes = yield* source
              .respondToPrompt(plan2.interaction.requestId, {
                kind: 'plan',
                decision: 'build',
                buildMode: 'bypass',
              })
              .pipe(Effect.result);
            assert.equal(setModeFailRes._tag, 'Failure');
            assert.equal(setModeFailRes.failure.reason, 'AntigravitySetModeFailed');
            yield* Effect.sleep('25 millis');
            assert.ok(modeSets.includes('default'));
            const latestAfterModeFail = events.findLast(
              (e): e is Extract<LiveSdkSourceEvent, { _tag: 'SettingsChanged' }> =>
                e._tag === 'SettingsChanged',
            );
            assert.equal(latestAfterModeFail?.settings.effectiveApprovalMode, 'bypass');

            yield* Fiber.interrupt(fiber);
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('settles the first prompt on a reused non-Bypass pre-warmed connection and serializes concurrent handshake + discoverSkills', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-prewarm-reuse-'));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let newSessionCalls = 0;

            const openTransport = () =>
              Effect.gen(function* () {
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                  }),
                );
                peer.on('session/new', (req) =>
                  Effect.gen(function* () {
                    newSessionCalls += 1;
                    yield* peer.reply(req.id, {
                      sessionId,
                      configOptions: [
                        {
                          id: 'model',
                          category: 'model',
                          currentValue: 'gemini-4-neon',
                          options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
                        },
                      ],
                    });
                    // Pre-warm listener consumes these 2 updates on the same connection
                    yield* peer.update(sessionId, {
                      sessionUpdate: 'available_commands_update',
                      availableCommands: [{ name: 'prewarm-skill', description: 'Ready early' }],
                    });
                    yield* peer.update(sessionId, {
                      sessionUpdate: 'current_mode_update',
                      currentModeId: 'accept-edits',
                    });
                  }),
                );
                peer.on('session/set_config_option', (req) =>
                  peer.reply(req.id, { configOptions: [] }),
                );
                peer.on('session/prompt', (req) =>
                  Effect.gen(function* () {
                    yield* peer.update(sessionId, {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: 'Hello from reused pre-warmed session.' },
                    });
                    yield* peer.reply(req.id, { stopReason: 'end_turn' });
                  }),
                );
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () =>
                Effect.die(
                  new Error('should not spawn agy models when session/new returns models'),
                ),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            // Concurrent handshake + discoverSkills must serialize to a single session/new
            const [hs, skills] = yield* Effect.all([source.handshake, source.discoverSkills], {
              concurrency: 'unbounded',
            });
            assert.equal(newSessionCalls, 1);
            assert.deepEqual(skills, [{ name: 'prewarm-skill', description: 'Ready early' }]);

            // Connect on the SAME non-Bypass connection and send a prompt -> must settle promptly!
            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source.connect(Stream.fromQueue(inbox), hs.settings).pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                }),
              ),
              Effect.forkScoped,
            );
            yield* Queue.offer(inbox, {
              id: 'p-reused',
              prompt: 'Say hi',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* Effect.sleep('50 millis');
            assert.equal(newSessionCalls, 1);
            assert.ok(events.some((e) => e._tag === 'Settled'));

            yield* Fiber.interrupt(fiber);
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('handles pre-warm session/new failure fallback, Bypass before first send, and resumed session skill discovery', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-prewarm-edges-'));
    try {
      // 1. Pre-warm session/new failure falls back to agy models and connect() creates session cleanly
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let newCalls = 0;
            const openTransport = () =>
              Effect.gen(function* () {
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, { protocolVersion: 1, agentCapabilities: {} }),
                );
                peer.on('session/new', (req) => {
                  newCalls += 1;
                  if (newCalls === 1) {
                    return peer.fail(req.id, -32603, 'transient prewarm failure');
                  }
                  return peer.reply(req.id, { sessionId });
                });
                peer.on('session/set_config_option', (req) =>
                  peer.reply(req.id, { configOptions: [] }),
                );
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () => Effect.succeed('gemini-4-neon-medium\tGemini 4 Neon\n'),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            const hs = yield* source.handshake;
            assert.equal(newCalls, 1);
            assert.equal(hs.capabilities.models[0]?.id, 'gemini-4-neon');

            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source.connect(Stream.fromQueue(inbox), hs.settings).pipe(
              Stream.runForEach((ev) =>
                Effect.sync(() => {
                  events.push(ev);
                }),
              ),
              Effect.forkScoped,
            );
            yield* Effect.sleep('25 millis');
            assert.equal(newCalls, 2);
            assert.ok(events.some((e) => e._tag === 'SessionStarted' && e.sessionId === sessionId));
            yield* Fiber.interrupt(fiber);
          }),
        ),
      );

      // 2. Bypass toggled before first send: tries load+resume on Bypass process, falls back to newSession if load fails
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const bypassFlags: boolean[] = [];
            let loadAttempts = 0;
            let newCalls = 0;
            const openTransport = ({ bypass }: { readonly bypass: boolean }) =>
              Effect.gen(function* () {
                bypassFlags.push(bypass);
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                  }),
                );
                peer.on('session/new', (req) => {
                  newCalls += 1;
                  return peer.reply(req.id, { sessionId: `${sessionId}-${newCalls}` });
                });
                peer.on('session/load', (req) => {
                  loadAttempts += 1;
                  return peer.fail(req.id, -32002, 'not persisted');
                });
                peer.on('session/set_config_option', (req) =>
                  peer.reply(req.id, { configOptions: [] }),
                );
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            const hs = yield* source.handshake;
            assert.equal(newCalls, 1);

            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source
              .connect(Stream.fromQueue(inbox), { ...hs.settings, approvalMode: 'bypass' })
              .pipe(
                Stream.runForEach((ev) =>
                  Effect.sync(() => {
                    events.push(ev);
                  }),
                ),
                Effect.forkScoped,
              );
            yield* Effect.sleep('30 millis');
            assert.deepEqual(bypassFlags, [false, true]);
            assert.equal(loadAttempts, 1);
            assert.equal(newCalls, 2);
            assert.ok(
              events.some((e) => e._tag === 'SessionStarted' && e.sessionId === `${sessionId}-2`),
            );
            yield* Fiber.interrupt(fiber);
          }),
        ),
      );

      // 3. Resumed session resolves discoverSkills from connect()'s session/load available_commands_update
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const openTransport = () =>
              Effect.gen(function* () {
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: {
                      loadSession: true,
                      sessionCapabilities: { resume: {}, list: {} },
                    },
                  }),
                );
                peer.on('session/list', (req) =>
                  peer.reply(req.id, { sessions: [{ sessionId, cwd: '/repo' }] }),
                );
                peer.on('session/load', (req) =>
                  Effect.gen(function* () {
                    yield* peer.reply(req.id, { sessionId });
                    yield* peer.update(sessionId, {
                      sessionUpdate: 'available_commands_update',
                      availableCommands: [{ name: 'resumed-skill', description: 'On resume' }],
                    });
                  }),
                );
                peer.on('session/resume', (req) => peer.reply(req.id, { sessionId }));
                peer.on('session/set_config_option', (req) =>
                  peer.reply(req.id, { configOptions: [] }),
                );
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              sessionId,
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            const hs = yield* source.handshake;
            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const fiber = yield* source
              .connect(Stream.fromQueue(inbox), hs.settings)
              .pipe(Stream.runDrain, Effect.forkScoped);
            const skills = yield* source.discoverSkills;
            assert.deepEqual(skills, [{ name: 'resumed-skill', description: 'On resume' }]);
            yield* Fiber.interrupt(fiber);
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('serializes connect() with an in-flight pre-warm session/new and settles a prompt after a burst of pre-warm updates', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-prewarm-race-'));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const newSessionStarted = yield* Deferred.make<void>();
            const releaseNewSession = yield* Deferred.make<void>();
            let newSessionCalls = 0;

            const openTransport = () =>
              Effect.gen(function* () {
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                  }),
                );
                peer.on('session/new', (req) =>
                  Effect.gen(function* () {
                    newSessionCalls += 1;
                    yield* Deferred.succeed(newSessionStarted, undefined);
                    yield* Deferred.await(releaseNewSession);
                    yield* peer.reply(req.id, { sessionId });
                    // Emit a multi-update burst right after session/new
                    yield* peer.update(sessionId, {
                      sessionUpdate: 'available_commands_update',
                      availableCommands: [{ name: 'burst-skill', description: 'In burst' }],
                    });
                    yield* peer.update(sessionId, {
                      sessionUpdate: 'config_option_update',
                      configOptions: [],
                    });
                    yield* peer.update(sessionId, {
                      sessionUpdate: 'current_mode_update',
                      currentModeId: 'accept-edits',
                    });
                  }),
                );
                peer.on('session/set_config_option', (req) =>
                  peer.reply(req.id, { configOptions: [] }),
                );
                peer.on('session/prompt', (req) =>
                  Effect.gen(function* () {
                    yield* peer.update(sessionId, {
                      sessionUpdate: 'agent_message_chunk',
                      content: { type: 'text', text: 'Answered after race.' },
                    });
                    yield* peer.reply(req.id, { stopReason: 'end_turn' });
                  }),
                );
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            // Start Phase 1 handshake so ensurePrewarmedFreshSession is blocked on session/new
            const handshakeFiber = yield* Effect.forkScoped(source.handshake);
            yield* Deferred.await(newSessionStarted);

            // While session/new is still pending, connect() starts and a prompt is queued immediately
            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const connectFiber = yield* source
              .connect(Stream.fromQueue(inbox), {
                model: null,
                effort: null,
                approvalMode: null,
                effectiveApprovalMode: 'ask',
                pendingApprovalMode: null,
                plan: false,
                pendingPlan: null,
              })
              .pipe(
                Stream.runForEach((ev) =>
                  Effect.sync(() => {
                    events.push(ev);
                  }),
                ),
                Effect.forkScoped,
              );
            yield* Queue.offer(inbox, {
              id: 'p-race',
              prompt: 'Go right away',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });

            // Release the in-flight pre-warm session/new
            yield* Deferred.succeed(releaseNewSession, undefined);
            yield* Fiber.join(handshakeFiber);
            yield* Effect.sleep('60 millis');

            // Connect adopted the single pre-warmed session, burst updates were not lost, and turn settled!
            assert.equal(newSessionCalls, 1);
            assert.ok(events.some((e) => e._tag === 'Settled'));
            const skills = yield* source.discoverSkills;
            assert.deepEqual(skills, [{ name: 'burst-skill', description: 'In burst' }]);

            yield* Fiber.interrupt(connectFiber);
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
