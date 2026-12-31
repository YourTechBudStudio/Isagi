import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { Deferred, Effect, Fiber, Queue, Stream } from 'effect';

import type { LiveSdkSourceCommand, LiveSdkSourceEvent } from '../../drivers/sdk/index.js';
import { AcpSpawnFailed } from './acp-process.js';
import { makeFakeAcpPeer, type FakeAcpPeer } from './acp-testing.js';
import {
  extractReplayTurnAnchors,
  mergeToolCall,
  replayToHistory,
  toolCallSpawn,
} from './fluidcast-transcript.js';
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
            const failedBypass = yield* source.setOption('approvalMode', 'bypass');
            assert.equal(failedBypass?.settings.effectiveOptions.approvalMode, 'ask');
            yield* Effect.sleep('15 millis');
            assert.ok(events.some((e) => e._tag === 'Notice' && e.tone === 'warn'));

            // Bypass relaunch succeeds when idle -> sets effectiveApprovalMode = 'bypass' & emits relaunched_bypass
            const okBypass = yield* source.setOption('approvalMode', 'bypass');
            assert.equal(okBypass?.settings.effectiveOptions.approvalMode, 'bypass');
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
                (e) =>
                  e._tag === 'SettingsChanged' &&
                  e.settings.effectiveOptions.approvalMode === 'auto',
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
                options: {},
                effectiveOptions: { approvalMode: 'ask' },
                pendingOptions: {},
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
            const deferred = yield* source.setOption('approvalMode', 'bypass');
            assert.equal(deferred?.settings.pendingOptions.approvalMode, 'bypass');
            assert.deepEqual(launchedBypassFlags, [false]);

            // Finish turn 1 -> relaunches in Bypass, then subsequent prompt runs on the new connection!
            (resolveFirstPrompt as (() => void) | null)?.();
            yield* Effect.sleep('80 millis');
            assert.deepEqual(launchedBypassFlags, [false, true]);

            yield* Queue.offer(inbox, {
              id: 'm2',
              prompt: 'After bypass relaunch',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* Effect.sleep('40 millis');
            assert.equal(promptsSeen.length, 2);
            assert.match(promptsSeen[1] ?? '', /After bypass relaunch/);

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
                options: {},
                effectiveOptions: { approvalMode: 'ask' },
                pendingOptions: {},
                plan: false,
                pendingPlan: null,
              })
              .pipe(Stream.runDrain, Effect.result, Effect.forkScoped);
            yield* Effect.sleep('20 millis');

            // Start immediate idle Bypass relaunch in background; it pauses inside session/resume
            const relaunchFiber = yield* source
              .setOption('approvalMode', 'bypass')
              .pipe(Effect.forkScoped);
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
            // Short steps, not one long sleep: the turn must end first, or leaving Bypass is deferred instead of tried.
            yield* Effect.sleep('10 millis').pipe(Effect.repeat({ times: 9 }));
            assert.deepEqual(promptOrder, ['resumed', 'prompt']);

            // Leaving Bypass fails AND restore fails -> session must fault with AntigravityExited
            failAllSpawns = true;
            const leaveResult = yield* source.setOption('approvalMode', 'ask').pipe(Effect.result);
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
                options: { approvalMode: 'bypass' },
                effectiveOptions: { approvalMode: 'bypass' },
                pendingOptions: {},
                plan: false,
                pendingPlan: null,
              })
              .pipe(Stream.runDrain, Effect.result, Effect.forkScoped);
            yield* Effect.sleep('25 millis');

            // Leaving Bypass fails, restore-Bypass succeeds -> setApprovalMode returns Failure,
            // AND `relaunching` MUST be reset to false via Effect.ensuring!
            failNonBypass = true;
            const leaveRes = yield* source.setOption('approvalMode', 'ask').pipe(Effect.result);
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
                options: {},
                effectiveOptions: { approvalMode: 'ask' },
                pendingOptions: {},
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
                events.findLast((e) => e._tag === 'SettingsChanged')?.settings.effectiveOptions
                  .approvalMode === 'ask',
            );
            assert.ok(modeSets.includes('default'));
            const latestAfterFallback = events.findLast(
              (e): e is Extract<LiveSdkSourceEvent, { _tag: 'SettingsChanged' }> =>
                e._tag === 'SettingsChanged',
            );
            assert.equal(latestAfterFallback?.settings.plan, false);
            assert.equal(latestAfterFallback?.settings.effectiveOptions.approvalMode, 'ask');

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
            assert.equal(latestAfterModeFail?.settings.effectiveOptions.approvalMode, 'bypass');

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
              .connect(Stream.fromQueue(inbox), {
                ...hs.settings,
                options: { ...hs.settings.options, approvalMode: 'bypass' },
              })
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
                options: {},
                effectiveOptions: { approvalMode: 'ask' },
                pendingOptions: {},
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

  it('supports conversation rewind via session/fork (turn K > 1), turn-1 lazy session/new reset, and resumed replay', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-rewind-'));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const origSessionId = '11111111-1111-4111-8111-111111111111';
            const forkedSessionId = '22222222-2222-4222-8222-222222222222';
            const freshSessionId = '33333333-3333-4333-8333-333333333333';
            let newCalls = 0;
            let turnSeq = 0;
            const forkRequests: Array<Record<string, unknown>> = [];
            const promptSessionIds: string[] = [];
            const setConfigCalls: Array<Record<string, unknown>> = [];

            const openTransport = () =>
              Effect.gen(function* () {
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: {
                      loadSession: true,
                      sessionCapabilities: { resume: {}, close: {}, list: {}, fork: {} },
                    },
                  }),
                );
                peer.on('session/new', (req) =>
                  Effect.gen(function* () {
                    newCalls += 1;
                    const sid = newCalls === 1 ? origSessionId : freshSessionId;
                    yield* peer.reply(req.id, {
                      sessionId: sid,
                      configOptions: [
                        {
                          id: 'model',
                          category: 'model',
                          currentValue: 'model-default',
                          options: [
                            { value: 'model-default', name: 'Default' },
                            { value: 'model-chosen', name: 'Chosen' },
                          ],
                        },
                        {
                          id: 'mode',
                          category: 'mode',
                          currentValue: 'default',
                          options: [
                            { value: 'default', name: 'Ask' },
                            { value: 'accept-edits', name: 'Auto-edit' },
                          ],
                        },
                      ],
                    });
                    yield* peer.update(sid, {
                      sessionUpdate: 'available_commands_update',
                      availableCommands: [],
                    });
                  }),
                );
                peer.on('session/set_config_option', (req) =>
                  Effect.gen(function* () {
                    setConfigCalls.push(req.params as Record<string, unknown>);
                    yield* peer.reply(req.id, {
                      configOptions:
                        req.params.configId === 'model'
                          ? [
                              {
                                id: 'model',
                                category: 'model',
                                currentValue: req.params.value,
                                options: [
                                  { value: 'model-default', name: 'Default' },
                                  { value: 'model-chosen', name: 'Chosen' },
                                ],
                              },
                            ]
                          : [],
                    });
                  }),
                );
                peer.on('session/prompt', (req) =>
                  Effect.gen(function* () {
                    turnSeq += 1;
                    const sid = String(req.params.sessionId ?? '');
                    promptSessionIds.push(sid);
                    yield* peer.update(sid, {
                      sessionUpdate: 'agent_message_chunk',
                      messageId: `msg-turn-${turnSeq}`,
                      content: { type: 'text', text: `Reply ${turnSeq}` },
                    });
                    yield* peer.reply(req.id, { stopReason: 'end_turn' });
                  }),
                );
                peer.on('session/fork', (req) =>
                  Effect.gen(function* () {
                    forkRequests.push(req.params as Record<string, unknown>);
                    yield* peer.reply(req.id, { sessionId: forkedSessionId });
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

            const hs = yield* source.handshake;
            assert.deepEqual(hs.capabilities.rewind, { conversation: true, files: false });

            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source
              .connect(Stream.fromQueue(inbox), {
                ...hs.settings,
                model: 'model-chosen',
                options: { approvalMode: 'auto-edit' },
                effectiveOptions: { approvalMode: 'auto-edit' },
              })
              .pipe(
                Stream.runForEach((ev) =>
                  Effect.sync(() => {
                    events.push(ev);
                  }),
                ),
                Effect.forkScoped,
              );

            const waitForSettled = (count: number) =>
              Effect.gen(function* () {
                for (let i = 0; i < 100; i += 1) {
                  if (events.filter((e) => e._tag === 'Settled').length >= count) return;
                  yield* Effect.sleep('10 millis');
                }
              });

            // Turn 1 & Turn 2
            yield* Queue.offer(inbox, {
              id: 'p-1',
              prompt: 'First',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* waitForSettled(1);
            yield* Queue.offer(inbox, {
              id: 'p-2',
              prompt: 'Second',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* waitForSettled(2);

            // Preview & rewind turn 2 -> forks after turn 1's messageId
            const preview = yield* source.previewRewind!('p-2');
            assert.deepEqual(preview, {
              canRewind: true,
              alsoRemovedPromptIds: [],
              filesStatus: 'unsupported',
              files: null,
            });

            const fileRefusal = yield* source.rewind!({
              targetPromptId: 'p-2',
              revertFiles: true,
            }).pipe(Effect.flip);
            assert.equal(fileRefusal._tag, 'RewindRefused');
            if (fileRefusal._tag === 'RewindRefused') {
              assert.equal(fileRefusal.reason, 'files_unsupported');
            }

            const rewound = yield* source.rewind!({ targetPromptId: 'p-2', revertFiles: false });
            assert.equal(rewound.sessionId, forkedSessionId);
            assert.equal(rewound.filesReverted, 0);
            assert.equal(rewound.history.filter((e) => e._tag === 'prompt').length, 1);
            assert.equal(forkRequests.length, 1);
            assert.equal(forkRequests[0]?.sessionId, origSessionId);
            assert.deepEqual(forkRequests[0]?.['_meta'], {
              jetbrains: { air: { fork: { messageId: 'msg-turn-1' } } },
            });

            // Follow-up prompt after fork routes to the forked sessionId and its updates are received
            const eventsBeforeForkPrompt = events.length;
            yield* Queue.offer(inbox, {
              id: 'p-2b',
              prompt: 'Second revised',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* waitForSettled(3);
            assert.equal(promptSessionIds.at(-1), forkedSessionId);
            assert.ok(
              events
                .slice(eventsBeforeForkPrompt)
                .some((e) => e._tag === 'Entry' && e.entry._tag === 'text'),
            );

            // Turn-1 rewind resets sessionId to null and next prompt lazily opens a fresh session/new,
            // preserving user-chosen model & approval mode instead of overwriting with fresh defaults.
            const resetRes = yield* source.rewind!({ targetPromptId: 'p-1', revertFiles: false });
            assert.equal(resetRes.sessionId, null);
            assert.deepEqual(resetRes.history, []);

            setConfigCalls.length = 0;
            const eventsBeforeFresh = events.length;
            yield* Queue.offer(inbox, {
              id: 'p-fresh',
              prompt: 'Fresh start',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* waitForSettled(4);
            assert.equal(promptSessionIds.at(-1), freshSessionId);
            assert.ok(
              setConfigCalls.some(
                (c) =>
                  c.sessionId === freshSessionId &&
                  c.configId === 'model' &&
                  c.value === 'model-chosen',
              ),
            );
            assert.ok(
              setConfigCalls.some(
                (c) =>
                  c.sessionId === freshSessionId &&
                  c.configId === 'mode' &&
                  c.value === 'accept-edits',
              ),
            );
            const freshSettingsChanged = events
              .slice(eventsBeforeFresh)
              .find((e) => e._tag === 'SettingsChanged');
            assert.ok(freshSettingsChanged !== undefined);
            if (freshSettingsChanged?._tag === 'SettingsChanged') {
              assert.equal(freshSettingsChanged.settings.model, 'model-chosen');
              assert.equal(
                freshSettingsChanged.settings.effectiveOptions.approvalMode,
                'auto-edit',
              );
            }

            yield* Fiber.interrupt(fiber);
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('supports rewind on resumed Antigravity sessions from session/load replay messageIds', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-rewind-resume-'));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const resumedSessionId = '44444444-4444-4444-8444-444444444444';
            const forkedSessionId = '55555555-5555-4555-8555-555555555555';
            const forkRequests: Array<Record<string, unknown>> = [];

            const openTransport = () =>
              Effect.gen(function* () {
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: {
                      loadSession: true,
                      sessionCapabilities: { resume: {}, close: {}, list: {}, fork: {} },
                    },
                  }),
                );
                peer.on('session/list', (req) =>
                  peer.reply(req.id, {
                    sessions: [{ sessionId: resumedSessionId, cwd: '/repo', title: 'Resumed' }],
                  }),
                );
                peer.on('session/load', (req) =>
                  Effect.gen(function* () {
                    yield* peer.update(resumedSessionId, {
                      sessionUpdate: 'user_message_chunk',
                      content: { type: 'text', text: 'Replayed turn 1' },
                    });
                    yield* peer.update(resumedSessionId, {
                      sessionUpdate: 'agent_message_chunk',
                      messageId: 'replay-msg-1',
                      content: { type: 'text', text: 'Replayed reply 1' },
                    });
                    yield* peer.update(resumedSessionId, {
                      sessionUpdate: 'user_message_chunk',
                      content: { type: 'text', text: 'Replayed turn 2' },
                    });
                    yield* peer.update(resumedSessionId, {
                      sessionUpdate: 'agent_message_chunk',
                      messageId: 'replay-msg-2',
                      content: { type: 'text', text: 'Replayed reply 2' },
                    });
                    yield* peer.reply(req.id, { sessionId: resumedSessionId, configOptions: [] });
                  }),
                );
                peer.on('session/resume', (req) =>
                  peer.reply(req.id, { sessionId: resumedSessionId, configOptions: [] }),
                );
                peer.on('session/set_config_option', (req) =>
                  peer.reply(req.id, { configOptions: [] }),
                );
                peer.on('session/fork', (req) =>
                  Effect.gen(function* () {
                    forkRequests.push(req.params as Record<string, unknown>);
                    yield* peer.reply(req.id, { sessionId: forkedSessionId });
                  }),
                );
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              sessionId: resumedSessionId,
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            const replayPrompts = source.initialHistory.filter((e) => e._tag === 'prompt');
            assert.equal(replayPrompts.length, 2);
            assert.equal(replayPrompts[0]?.id, 'agy-replay-1');
            assert.equal(replayPrompts[1]?.id, 'agy-replay-2');

            const hs = yield* source.handshake;
            assert.deepEqual(hs.capabilities.rewind, { conversation: true, files: false });

            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const fiber = yield* source
              .connect(Stream.fromQueue(inbox), hs.settings)
              .pipe(Stream.runDrain, Effect.forkScoped);
            yield* Effect.sleep('30 millis');

            const rewound = yield* source.rewind!({
              targetPromptId: 'agy-replay-2',
              revertFiles: false,
            });
            assert.equal(rewound.sessionId, forkedSessionId);
            assert.equal(rewound.history.filter((e) => e._tag === 'prompt').length, 1);
            assert.deepEqual(forkRequests[0]?.['_meta'], {
              jetbrains: { air: { fork: { messageId: 'replay-msg-1' } } },
            });

            yield* Fiber.interrupt(fiber);
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('drops an unanswered prompt with the one after it, and is ready only once connect has adopted its session', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-rewind-unanswered-'));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const resumedSessionId = '44444444-4444-4444-8444-444444444444';
            const forkedSessionId = '55555555-5555-4555-8555-555555555555';
            const forkRequests: Array<Record<string, unknown>> = [];
            const resumeHeld = yield* Deferred.make<void>();
            const testScope = yield* Effect.scope;

            const openTransport = () =>
              Effect.gen(function* () {
                const peer = yield* makeFakeAcpPeer;
                peer.on('initialize', (req) =>
                  peer.reply(req.id, {
                    protocolVersion: 1,
                    agentCapabilities: {
                      loadSession: true,
                      sessionCapabilities: { resume: {}, close: {}, list: {}, fork: {} },
                    },
                  }),
                );
                peer.on('session/list', (req) =>
                  peer.reply(req.id, {
                    sessions: [{ sessionId: resumedSessionId, cwd: '/repo', title: 'Resumed' }],
                  }),
                );
                peer.on('session/load', (req) =>
                  Effect.gen(function* () {
                    yield* peer.update(resumedSessionId, {
                      sessionUpdate: 'user_message_chunk',
                      content: { type: 'text', text: 'Replayed turn 1' },
                    });
                    yield* peer.update(resumedSessionId, {
                      sessionUpdate: 'agent_message_chunk',
                      messageId: 'replay-msg-1',
                      content: { type: 'text', text: 'Replayed reply 1' },
                    });
                    for (const text of ['Interrupted', 'Next']) {
                      yield* peer.update(resumedSessionId, {
                        sessionUpdate: 'user_message_chunk',
                        content: { type: 'text', text },
                      });
                    }
                    yield* peer.update(resumedSessionId, {
                      sessionUpdate: 'agent_message_chunk',
                      messageId: 'replay-msg-2',
                      content: { type: 'text', text: 'Replayed reply 2' },
                    });
                    yield* peer.reply(req.id, { sessionId: resumedSessionId, configOptions: [] });
                  }),
                );
                peer.on('session/resume', (req) =>
                  Deferred.await(resumeHeld).pipe(
                    Effect.andThen(
                      peer.reply(req.id, { sessionId: resumedSessionId, configOptions: [] }),
                    ),
                    Effect.forkIn(testScope),
                    Effect.asVoid,
                  ),
                );
                peer.on('session/set_config_option', (req) =>
                  peer.reply(req.id, { configOptions: [] }),
                );
                peer.on('session/fork', (req) =>
                  Effect.gen(function* () {
                    forkRequests.push(req.params as Record<string, unknown>);
                    yield* peer.reply(req.id, { sessionId: forkedSessionId });
                  }),
                );
                return peer.transport;
              });

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              sessionId: resumedSessionId,
              brainRoot: homeDir,
              openTransport,
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            const replayPrompts = source.initialHistory.filter((e) => e._tag === 'prompt');
            assert.deepEqual(
              replayPrompts.map((e) => e._tag === 'prompt' && e.text),
              ['Replayed turn 1', 'Interrupted', 'Next'],
            );

            const hs = yield* source.handshake;
            assert.deepEqual(hs.capabilities.rewind, { conversation: true, files: false });

            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const fiber = yield* source
              .connect(Stream.fromQueue(inbox), hs.settings)
              .pipe(Stream.runDrain, Effect.forkScoped);
            const early = yield* source.ready.pipe(Effect.timeoutOption('40 millis'));
            assert.equal(early._tag, 'None');
            yield* Deferred.succeed(resumeHeld, undefined);
            yield* source.ready;

            const preview = yield* source.previewRewind!('agy-replay-3');
            assert.deepEqual(preview.alsoRemovedPromptIds, ['agy-replay-2']);

            const rewound = yield* source.rewind!({
              targetPromptId: 'agy-replay-3',
              revertFiles: false,
            });
            assert.equal(rewound.sessionId, forkedSessionId);
            assert.equal(rewound.history.filter((e) => e._tag === 'prompt').length, 1);
            assert.deepEqual(forkRequests[0]?.['_meta'], {
              jetbrains: { air: { fork: { messageId: 'replay-msg-1' } } },
            });

            yield* Fiber.interrupt(fiber);
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('extractReplayTurnAnchors matches replayToHistory prompt grouping across non-text agent chunks and thought messageIds', () => {
    const updates = [
      { kind: 'user_message_chunk' as const, text: 'Prompt 1', content: { type: 'text' } },
      // Prompt 1 went unanswered: agy replays Prompt 2 right after it with nothing marking the boundary
      { kind: 'agent_message_chunk' as const, text: null, content: { type: 'image' } },
      { kind: 'user_message_chunk' as const, text: 'Prompt 2', content: { type: 'text' } },
      {
        kind: 'agent_thought_chunk' as const,
        text: 'thinking',
        content: { type: 'text' },
        messageId: 'thought-1',
      },
      { kind: 'user_message_chunk' as const, text: 'Turn 2', content: { type: 'text' } },
      // Non-text agent chunk with messageId arriving before Turn 2's prompt is flushed belongs to Turn 2, not Turn 1
      {
        kind: 'agent_message_chunk' as const,
        text: null,
        content: { type: 'image' },
        messageId: 'msg-2-image',
      },
      {
        kind: 'agent_message_chunk' as const,
        text: 'Answer 2',
        content: { type: 'text' },
        messageId: 'msg-2',
      },
    ];
    const history = replayToHistory({
      rootSessionId: sessionId,
      updates,
      subagents: [],
    });
    const prompts = history.filter((e) => e._tag === 'prompt');
    const anchors = extractReplayTurnAnchors(updates);
    assert.equal(prompts.length, 3);
    assert.deepEqual(
      anchors.map((a) => a.promptId),
      prompts.map((p) => p.id),
    );
    assert.deepEqual(anchors, [
      { promptId: 'agy-replay-1', lastAgentMessageId: null },
      { promptId: 'agy-replay-2', lastAgentMessageId: 'thought-1' },
      { promptId: 'agy-replay-3', lastAgentMessageId: 'msg-2' },
    ]);
  });

  it('maps session/fork refusals, legacy_history, unsupported servers, unexpected responses, and post-fork settings reconciliation', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'isagi-agy-rewind-errors-'));
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            // 1. Server without sessionCapabilities.fork refuses with 'unsupported'
            const noForkSource = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: homeDir,
              openTransport: () =>
                Effect.gen(function* () {
                  const peer = yield* makeFakeAcpPeer;
                  peer.on('initialize', (req) =>
                    peer.reply(req.id, {
                      protocolVersion: 1,
                      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
                    }),
                  );
                  peer.on('session/new', (req) =>
                    peer.reply(req.id, { sessionId, configOptions: [] }),
                  );
                  return peer.transport;
                }),
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });
            const noForkHs = yield* noForkSource.handshake;
            assert.deepEqual(noForkHs.capabilities.rewind, { conversation: false, files: false });
            const unsupportedPreview = yield* noForkSource.previewRewind!('p-1').pipe(Effect.flip);
            assert.equal(unsupportedPreview.reason, 'unsupported');
            const unsupportedRewind = yield* noForkSource.rewind!({
              targetPromptId: 'p-1',
              revertFiles: false,
            }).pipe(Effect.flip);
            assert.equal(unsupportedRewind._tag, 'RewindRefused');
            if (unsupportedRewind._tag === 'RewindRefused') {
              assert.equal(unsupportedRewind.reason, 'unsupported');
            }

            // 2. Server with fork: test legacy_history (no messageId), RPC error mappings, unexpected response fault, and settings reconciliation
            type ForkBehavior =
              | { readonly kind: 'rpc_error'; readonly code: number; readonly message: string }
              | { readonly kind: 'malformed' }
              | { readonly kind: 'ok_reconcile'; readonly rejectSetModel: boolean };
            let forkBehavior: ForkBehavior = {
              kind: 'rpc_error',
              code: -32602,
              message: 'unknown messageId',
            };
            let includeMessageId = false;
            const setConfigCalls: Array<Record<string, unknown>> = [];

            const source = yield* antigravityWorkerSource({
              cwd: '/repo',
              brainRoot: homeDir,
              openTransport: () =>
                Effect.gen(function* () {
                  const peer = yield* makeFakeAcpPeer;
                  peer.on('initialize', (req) =>
                    peer.reply(req.id, {
                      protocolVersion: 1,
                      agentCapabilities: {
                        loadSession: true,
                        sessionCapabilities: { resume: {}, fork: {} },
                      },
                    }),
                  );
                  peer.on('session/new', (req) =>
                    Effect.gen(function* () {
                      yield* peer.reply(req.id, {
                        sessionId,
                        configOptions: [
                          {
                            id: 'model',
                            category: 'model',
                            currentValue: 'model-a',
                            options: [
                              { value: 'model-a', name: 'Model A' },
                              { value: 'model-b', name: 'Model B' },
                            ],
                          },
                          {
                            id: 'mode',
                            category: 'mode',
                            currentValue: 'default',
                            options: [
                              { value: 'default', name: 'Ask' },
                              { value: 'accept-edits', name: 'Auto-edit' },
                            ],
                          },
                        ],
                      });
                      yield* peer.update(sessionId, {
                        sessionUpdate: 'available_commands_update',
                        availableCommands: [],
                      });
                    }),
                  );
                  peer.on('session/set_config_option', (req) =>
                    Effect.gen(function* () {
                      setConfigCalls.push(req.params as Record<string, unknown>);
                      if (
                        forkBehavior.kind === 'ok_reconcile' &&
                        forkBehavior.rejectSetModel &&
                        req.params.configId === 'model'
                      ) {
                        yield* peer.fail(req.id, -32000, 'model unavailable');
                        return;
                      }
                      yield* peer.reply(req.id, { configOptions: [] });
                    }),
                  );
                  peer.on('session/prompt', (req) =>
                    Effect.gen(function* () {
                      const sid = String(req.params.sessionId ?? '');
                      yield* peer.update(sid, {
                        sessionUpdate: 'agent_message_chunk',
                        ...(includeMessageId ? { messageId: 'turn-msg-id' } : {}),
                        content: { type: 'text', text: 'reply' },
                      });
                      yield* peer.reply(req.id, { stopReason: 'end_turn' });
                    }),
                  );
                  peer.on('session/fork', (req) =>
                    Effect.gen(function* () {
                      if (forkBehavior.kind === 'rpc_error') {
                        yield* peer.fail(req.id, forkBehavior.code, forkBehavior.message);
                      } else if (forkBehavior.kind === 'malformed') {
                        yield* peer.reply(req.id, { notASessionId: true });
                      } else {
                        yield* peer.reply(req.id, {
                          sessionId: '66666666-6666-4666-8666-666666666666',
                          configOptions: [
                            {
                              id: 'model',
                              category: 'model',
                              currentValue: 'model-b',
                              options: [
                                { value: 'model-a', name: 'Model A' },
                                { value: 'model-b', name: 'Model B' },
                              ],
                            },
                            {
                              id: 'mode',
                              category: 'mode',
                              currentValue: 'default',
                              options: [
                                { value: 'default', name: 'Ask' },
                                { value: 'accept-edits', name: 'Auto-edit' },
                              ],
                            },
                          ],
                        });
                      }
                    }),
                  );
                  return peer.transport;
                }),
              listModelsTsv: () => Effect.succeed(''),
              timing: { graceMs: 5, upstreamRetryMs: 5, commandSilenceMs: 1000 },
            });

            const hs = yield* source.handshake;
            const inbox = yield* Queue.unbounded<LiveSdkSourceCommand>();
            const events: LiveSdkSourceEvent[] = [];
            const fiber = yield* source
              .connect(Stream.fromQueue(inbox), {
                ...hs.settings,
                model: 'model-a',
                options: { approvalMode: 'auto-edit' },
                effectiveOptions: { approvalMode: 'auto-edit' },
              })
              .pipe(
                Stream.runForEach((ev) =>
                  Effect.sync(() => {
                    events.push(ev);
                  }),
                ),
                Effect.forkScoped,
              );

            const waitForSettled = (count: number) =>
              Effect.gen(function* () {
                for (let i = 0; i < 100; i += 1) {
                  if (events.filter((e) => e._tag === 'Settled').length >= count) return;
                  yield* Effect.sleep('10 millis');
                }
              });

            // Turn 1 WITHOUT messageId, then Turn 2 WITH messageId, then Turn 3
            yield* Queue.offer(inbox, {
              id: 'p-1',
              prompt: 'Turn 1',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* waitForSettled(1);
            includeMessageId = true;
            yield* Queue.offer(inbox, {
              id: 'p-2',
              prompt: 'Turn 2',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* waitForSettled(2);
            yield* Queue.offer(inbox, {
              id: 'p-3',
              prompt: 'Turn 3',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            });
            yield* waitForSettled(3);

            // Rewinding to p-2 fails with legacy_history because turn 1 had no messageId
            const legacyPreview = yield* source.previewRewind!('p-2').pipe(Effect.flip);
            assert.equal(legacyPreview.reason, 'legacy_history');
            const legacyRewind = yield* source.rewind!({
              targetPromptId: 'p-2',
              revertFiles: false,
            }).pipe(Effect.flip);
            assert.equal(legacyRewind._tag, 'RewindRefused');
            if (legacyRewind._tag === 'RewindRefused') {
              assert.equal(legacyRewind.reason, 'legacy_history');
            }

            // Rewinding to p-3 tests RPC error mappings: -32602 -> invalid_target
            forkBehavior = { kind: 'rpc_error', code: -32602, message: 'bad messageId' };
            const errInvalid = yield* source.rewind!({
              targetPromptId: 'p-3',
              revertFiles: false,
            }).pipe(Effect.flip);
            assert.equal(errInvalid._tag, 'RewindRefused');
            if (errInvalid._tag === 'RewindRefused') {
              assert.equal(errInvalid.reason, 'invalid_target');
            }

            // -32002 (AcpSessionNotFound) -> invalid_target
            forkBehavior = { kind: 'rpc_error', code: -32002, message: 'session not found' };
            const errNotFound = yield* source.rewind!({
              targetPromptId: 'p-3',
              revertFiles: false,
            }).pipe(Effect.flip);
            assert.equal(errNotFound._tag, 'RewindRefused');
            if (errNotFound._tag === 'RewindRefused') {
              assert.equal(errNotFound.reason, 'invalid_target');
            }

            // -32000 -> provider_failed
            forkBehavior = { kind: 'rpc_error', code: -32000, message: 'internal failure' };
            const errProvider = yield* source.rewind!({
              targetPromptId: 'p-3',
              revertFiles: false,
            }).pipe(Effect.flip);
            assert.equal(errProvider._tag, 'RewindRefused');
            if (errProvider._tag === 'RewindRefused') {
              assert.equal(errProvider.reason, 'provider_failed');
            }

            // Malformed response (AcpUnexpectedResponse) -> ToolFault('AntigravityRewindOutcomeUnknown')
            forkBehavior = { kind: 'malformed' };
            const errFault = yield* source.rewind!({
              targetPromptId: 'p-3',
              revertFiles: false,
            }).pipe(Effect.flip);
            assert.equal(errFault._tag, 'ToolFault');
            if (errFault._tag === 'ToolFault') {
              assert.equal(errFault.reason, 'AntigravityRewindOutcomeUnknown');
            }

            // Successful fork with mismatched configOptions reconciles settings, logs model failure, and emits SettingsChanged
            setConfigCalls.length = 0;
            const eventsBeforeReconcile = events.length;
            forkBehavior = { kind: 'ok_reconcile', rejectSetModel: true };
            const reconciled = yield* source.rewind!({ targetPromptId: 'p-3', revertFiles: false });
            assert.equal(reconciled.sessionId, '66666666-6666-4666-8666-666666666666');
            assert.ok(setConfigCalls.some((c) => c.configId === 'model' && c.value === 'model-a'));
            assert.ok(
              setConfigCalls.some((c) => c.configId === 'mode' && c.value === 'accept-edits'),
            );
            yield* Effect.sleep('20 millis');
            const settingsChanged = events
              .slice(eventsBeforeReconcile)
              .find((e) => e._tag === 'SettingsChanged');
            assert.ok(settingsChanged !== undefined);
            if (settingsChanged?._tag === 'SettingsChanged') {
              // Model re-apply failed, so settings honestly reflects forked session's model-b; mode succeeded -> auto-edit
              assert.equal(settingsChanged.settings.model, 'model-b');
              assert.equal(settingsChanged.settings.effectiveOptions.approvalMode, 'auto-edit');
            }

            yield* Fiber.interrupt(fiber);
          }),
        ),
      );
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
