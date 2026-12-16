/**
 * Isagi's Antigravity `LiveSdkSessionSource`, over `agy acp` and `brain/` observation.
 *
 * `AntigravityWorkerOptions` and test seams stay strictly private inside `harnesses/antigravity/sdk/`.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { type Skill, type SkillsUnavailable } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Deferred, Effect, FiberHandle, Queue, Scope, Semaphore, Stream, type Cause } from 'effect';

import type { ApprovalModeId } from '@isagi/shared/contracts';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import {
  boundedListing,
  commandRejectionEvents,
  WorkerSetupError,
  type DriverCapabilities,
  type InteractionResponse,
  type LastUsedSettings,
  type LiveSdkEntry,
  type LiveSdkSessionSource,
  type LiveSdkSourceCommand,
  type LiveSdkSourceEvent,
  type PendingInteraction,
  type SessionSettings,
  type SpawnRecord,
} from '../../drivers/sdk/index.js';
import {
  defaultAcpLaunch,
  openAcpProcess,
  type AcpLaunch,
  type AcpLineTransport,
  type AcpSpawnFailed,
} from './acp-process.js';
import {
  AcpRpcFailure,
  internalErrorReply,
  type AcpServerReply,
  type AcpServerRequest,
} from './acp-rpc.js';
import { AcpSessionNotFound, shortLivedAcp, type AcpConnection } from './acp-session.js';
import {
  type AcpCommand,
  type AcpOpenedSession,
  type AcpSessionNotification,
} from './acp-updates.js';
import {
  antigravityBuildModes,
  antigravityModeFromNative,
  antigravityNativeMode,
  buildAntigravityApprovalModes,
  parseAgyModelsTsv,
} from './approval-modes.js';
import {
  currentParentStepIndex,
  hasPendingHighPriorityWake,
  readAntigravitySubagents,
  readAntigravitySubagentStates,
  readBackgroundTaskRecords,
  readParentErrorAfterStep,
  subagentStepCursor,
  watchAntigravityBrain,
} from './brain-watch.js';
import {
  childStepsToEntries,
  initialChildSteps,
  latestTranscriptModel,
  replayToHistory,
  replayToSpawns,
  subagentAnchor,
  type ChildStepsState,
} from './fluidcast-transcript.js';
import {
  defaultTurnTiming,
  initialTurnState,
  step as stepTurn,
  type TurnCommand,
  type TurnInput,
  type TurnState,
  type TurnTiming,
} from './fluidcast-turn.js';
import {
  buildAgyElicitationAcceptContent,
  composeAntigravityMessage,
  extractAgyConfigCapabilities,
  extractPlanTitle,
  mapAgyElicitationRequest,
  mapAgyPermissionRequest,
} from './interactions.js';
import {
  readAntigravityNativeLastUsed,
  resolveAntigravityStartupSettings,
  type AntigravityNativeLastUsed,
} from './last-used.js';
import { makeAntigravityConnectionManager } from './relaunch.js';

export {
  buildAgyElicitationAcceptContent,
  composeAntigravityMessage,
  extractAgyConfigCapabilities,
  mapAgyElicitationRequest,
  mapAgyPermissionRequest,
} from './interactions.js';

/** Private options for constructing an Antigravity `LiveSdkSessionSource` (never in `harnesses/contract.ts`). */
export interface AntigravityWorkerOptions {
  readonly cwd: string;
  readonly executable?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly brainRoot?: string | undefined;
  readonly initialSettings?:
    | {
        readonly model?: string | undefined;
        readonly effort?: string | undefined;
        readonly approvalMode?: ApprovalModeId | null | undefined;
      }
    | undefined;
  readonly lastUsedSettings?: LastUsedSettings | undefined;
  readonly onQuotaObserved?:
    | ((event: {
        readonly harness: 'antigravity';
        readonly rejected: boolean;
        readonly resetsAt: number | null;
      }) => Effect.Effect<void>)
    | undefined;
  /** Test seams. */
  readonly openTransport?:
    | ((options: {
        readonly bypass: boolean;
      }) => Effect.Effect<AcpLineTransport, AcpSpawnFailed, Scope.Scope>)
    | undefined;
  readonly listModelsTsv?: (() => Effect.Effect<string, unknown>) | undefined;
  readonly timing?: TurnTiming | undefined;
  readonly readNativeLastUsed?: (() => AntigravityNativeLastUsed) | undefined;
}

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readAgyModelsTsv(
  executable: string,
  environment: NodeJS.ProcessEnv,
): Effect.Effect<string, unknown> {
  return Effect.callback<string, unknown>((resume) => {
    const child = execFile(
      executable,
      ['models'],
      {
        env: { ...environment, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        if (error) return resume(Effect.fail(error));
        resume(Effect.succeed(stdout));
      },
    );
    return Effect.sync(() => {
      child.kill('SIGTERM');
    });
  });
}

interface PendingAgyResponder {
  readonly requestId: string;
  readonly kind: 'approval' | 'question';
  readonly interaction: PendingInteraction;
  readonly otherFieldByQuestionId?: ReadonlyMap<string, string> | undefined;
  readonly deferred: Deferred.Deferred<AcpServerReply>;
}

interface PendingAgyPlan {
  readonly requestId: string;
  readonly title: string;
  readonly markdown: string;
}

export const antigravityWorkerSource = (
  options: AntigravityWorkerOptions,
): Effect.Effect<LiveSdkSessionSource, WorkerSetupError, Scope.Scope> =>
  Effect.gen(function* () {
    const sourceScope = yield* Effect.scope;
    const env = options.environment ?? process.env;
    const executable = options.executable ?? defaultAcpLaunch.command;
    const brainRoot = options.brainRoot ?? env.HOME ?? homedir();
    const timing = options.timing ?? defaultTurnTiming;

    const openTransport =
      options.openTransport ??
      (({ bypass }: { readonly bypass: boolean }) => {
        const launch: AcpLaunch = {
          command: executable,
          args: bypass ? ['acp', '--dangerously-skip-permissions'] : ['acp'],
        };
        return openAcpProcess({ environment: env, cwd: options.cwd, launch });
      });

    // For Resume, attach stored history up front via a short-lived ACP session/load
    let initialHistory: readonly LiveSdkEntry[] = [];
    let initialSpawns: readonly SpawnRecord[] = [];
    let initialSubagentCursor: ReadonlyMap<string, number> = new Map();
    let initialRootStepCursor: number | undefined;
    let initialAnnouncedSubagents: ReadonlySet<string> = new Set();
    let initialChildStepsMap: ReadonlyMap<string, ChildStepsState> = new Map();
    let initialSubagentModels: ReadonlyMap<string, string> = new Map();
    let initialDormantSubagents: ReadonlyMap<string, number> = new Map();
    let resolvedCwd = options.cwd;
    if (options.sessionId !== undefined) {
      const attached = yield* shortLivedAcp(openTransport({ bypass: false }), (conn) =>
        Effect.gen(function* () {
          const info = yield* conn
            .findSession(options.sessionId!)
            .pipe(
              Effect.catch((err) =>
                Effect.logWarning('Antigravity session/list lookup failed during attach').pipe(
                  Effect.annotateLogs({ sessionId: options.sessionId, error: String(err) }),
                  Effect.as(undefined),
                ),
              ),
            );
          const cwd = info?.cwd ?? options.cwd;
          const loaded = yield* conn.loadSession({ sessionId: options.sessionId!, cwd });
          const subagents = yield* readAntigravitySubagents(options.sessionId!, {
            home: brainRoot,
          });
          const backgroundTasks = yield* readBackgroundTaskRecords(options.sessionId!, {
            home: brainRoot,
          });
          const entries = replayToHistory({
            rootSessionId: options.sessionId!,
            updates: loaded.replay,
            subagents,
          });
          const subagentCursor = subagentStepCursor(subagents);
          const childStepsMap = new Map<string, ChildStepsState>();
          const subagentModels = new Map<string, string>();
          const dormant = new Map<string, number>();
          for (const sub of subagents) {
            // Only the pending-call state (`waiting`) is kept; entries are discarded, so the anchor is unused.
            const [childState] = childStepsToEntries(initialChildSteps, sub.steps, {
              conversationId: sub.conversationId,
              parentToolUseId: subagentAnchor(sub, options.sessionId!).parentToolUseId,
            });
            childStepsMap.set(sub.conversationId, childState);
            const transcriptModel = latestTranscriptModel(sub.steps);
            if (transcriptModel !== null) {
              subagentModels.set(sub.conversationId, transcriptModel);
            }
            if (!sub.finished) {
              dormant.set(sub.conversationId, subagentCursor.get(sub.conversationId) ?? -1);
            }
          }
          const loadedConfig = loaded.session.configOptions
            ? extractAgyConfigCapabilities(loaded.session.configOptions)
            : null;
          const attachParentSettings = {
            model: loadedConfig?.currentModel ?? options.initialSettings?.model ?? null,
            effort: loadedConfig?.currentEffort ?? options.initialSettings?.effort ?? null,
          };
          return {
            cwd,
            entries,
            spawns: replayToSpawns(loaded.replay, Date.now(), {
              rootSessionId: options.sessionId!,
              subagents,
              parentSettings: attachParentSettings,
              backgroundTasks,
            }),
            subagentCursor,
            rootStepCursor:
              backgroundTasks.highestStepIndex >= 0 ? backgroundTasks.highestStepIndex : undefined,
            announcedSubagents: new Set(subagents.map((sub) => sub.conversationId)),
            childStepsMap,
            subagentModels,
            dormant,
          };
        }),
      ).pipe(
        Effect.mapError((error) =>
          error instanceof AcpSessionNotFound
            ? new WorkerSetupError({ sessionId: options.sessionId!, reason: 'SessionNotFound' })
            : new WorkerSetupError({ sessionId: options.sessionId!, reason: 'SessionUnreadable' }),
        ),
      );
      resolvedCwd = attached.cwd;
      initialHistory = attached.entries;
      initialSpawns = attached.spawns;
      initialSubagentCursor = attached.subagentCursor;
      initialRootStepCursor = attached.rootStepCursor;
      initialAnnouncedSubagents = attached.announcedSubagents;
      initialChildStepsMap = attached.childStepsMap;
      initialSubagentModels = attached.subagentModels;
      initialDormantSubagents = attached.dormant;
    }

    const idleDrainLock = yield* Semaphore.make(1);
    const prewarmLock = yield* Semaphore.make(1);
    const pendingResponders = new Map<string, PendingAgyResponder>();
    const sideEvents = yield* Queue.unbounded<LiveSdkSourceEvent, Cause.Done>();
    const queuedCommands: LiveSdkSourceCommand[] = [];
    const updatesHandle = yield* FiberHandle.make<void, never>();
    const initialSkillsDeferred = yield* Deferred.make<readonly Skill[]>();

    let attachConnUpdates: ((conn: AcpConnection) => Effect.Effect<void>) | null = null;
    let dispatchFollowUpPrompt: ((command: LiveSdkSourceCommand) => Effect.Effect<void>) | null =
      null;
    let failOutEvents: ((fault: ToolFault) => Effect.Effect<void>) | null = null;
    let runIdleDrain: (() => Effect.Effect<void>) | null = null;

    let currentSessionId: string | null = options.sessionId ?? null;
    let connectStarted = false;
    let prewarmedSession: AcpOpenedSession | null = null;
    let prewarmedConn: AcpConnection | null = null;
    let prewarmTargetSessionId: string | null = null;
    let activeUpdatesConn: AcpConnection | null = null;
    let onSessionUpdate: ((n: AcpSessionNotification) => Effect.Effect<void>) | null = null;
    let latestSkills: readonly Skill[] | null = null;

    // Ordering barrier shared by the single per-connection consumer: ensures every update received
    // by the connection before a prompt answer is processed before `PromptAnswered` is queued.
    let updatesProcessed = 0;
    const updateWaiters: Array<{
      readonly target: number;
      readonly deferred: Deferred.Deferred<void>;
    }> = [];
    const notifyUpdateWaiters = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        for (let i = updateWaiters.length - 1; i >= 0; i -= 1) {
          const waiter = updateWaiters[i]!;
          if (updatesProcessed >= waiter.target) {
            updateWaiters.splice(i, 1);
            yield* Deferred.succeed(waiter.deferred, undefined);
          }
        }
      });
    const flushUpdateWaiters = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        const all = updateWaiters.splice(0, updateWaiters.length);
        for (const waiter of all) {
          yield* Deferred.succeed(waiter.deferred, undefined);
        }
      });
    const waitForUpdates = (target: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (updatesProcessed >= target) return;
        const deferred = yield* Deferred.make<void>();
        updateWaiters.push({ target, deferred });
        yield* Deferred.await(deferred);
      });
    let turnBusy = false;
    let heldApprovalMode: ApprovalModeId | null = options.initialSettings?.approvalMode ?? null;
    let pendingPlan: PendingAgyPlan | null = null;
    let lastTurnText = '';
    let planFileWrittenPath: string | null = null;
    let nextPlanSeq = 0;

    let capabilities: DriverCapabilities = {
      harness: 'antigravity',
      protocolLabel: 'Antigravity ACP',
      models: [],
      approvalModes: buildAntigravityApprovalModes(),
      plan: { supported: true, applies: 'now' },
      rewind: { conversation: false, files: false },
      supportsSteer: true,
      supportsInterrupt: true,
      supportsImages: true,
      updatedAt: new Date().toISOString(),
    };

    let settings: SessionSettings = {
      model: options.initialSettings?.model ?? null,
      effort: options.initialSettings?.effort ?? null,
      approvalMode: options.initialSettings?.approvalMode ?? null,
      effectiveApprovalMode:
        options.initialSettings?.approvalMode === 'bypass'
          ? null
          : (options.initialSettings?.approvalMode ?? 'ask'),
      pendingApprovalMode: options.initialSettings?.approvalMode === 'bypass' ? 'bypass' : null,
      plan: false,
      pendingPlan: null,
    };

    const emitSideEvent = (event: LiveSdkSourceEvent): Effect.Effect<void> =>
      Queue.offer(sideEvents, event).pipe(Effect.asVoid);

    const recordDiscoveredSkills = (
      commands: readonly AcpCommand[],
    ): Effect.Effect<readonly Skill[]> =>
      Effect.gen(function* () {
        const skills: Skill[] = commands.map((c: AcpCommand) => ({
          name: c.name,
          description: c.description ?? '',
        }));
        latestSkills = skills;
        yield* Deferred.succeed(initialSkillsDeferred, skills).pipe(Effect.asVoid);
        return skills;
      });

    const abortPendingResponders = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        const snapshot = [...pendingResponders.values()];
        pendingResponders.clear();
        for (const pending of snapshot) {
          yield* Deferred.succeed(
            pending.deferred,
            pending.kind === 'approval'
              ? { result: { outcome: { outcome: 'cancelled' } } }
              : { result: { action: 'cancel' } },
          );
          yield* emitSideEvent({
            _tag: 'InteractionResolved',
            requestId: pending.requestId,
            kind: pending.kind,
            outcome: 'aborted',
          });
        }
      });

    const handleServerRequest = (request: AcpServerRequest): Effect.Effect<AcpServerReply> =>
      Effect.gen(function* () {
        const requestId = String(request.id);

        if (request.method === 'session/request_permission') {
          const interaction = mapAgyPermissionRequest(requestId, request.params);
          const deferred = yield* Deferred.make<AcpServerReply>();
          pendingResponders.set(requestId, {
            requestId,
            kind: 'approval',
            interaction,
            deferred,
          });
          yield* emitSideEvent({ _tag: 'InteractionRequested', interaction });
          return yield* Deferred.await(deferred).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                if (pendingResponders.delete(requestId)) {
                  yield* emitSideEvent({
                    _tag: 'InteractionResolved',
                    requestId,
                    kind: 'approval',
                    outcome: 'aborted',
                  });
                }
              }),
            ),
          );
        }

        if (request.method === 'elicitation/create') {
          const mapped = mapAgyElicitationRequest(requestId, request.params);
          if (mapped === null) {
            return { result: { action: 'cancel' } };
          }
          const deferred = yield* Deferred.make<AcpServerReply>();
          pendingResponders.set(requestId, {
            requestId,
            kind: 'question',
            interaction: mapped.interaction,
            otherFieldByQuestionId: mapped.otherFieldByQuestionId,
            deferred,
          });
          yield* emitSideEvent({ _tag: 'InteractionRequested', interaction: mapped.interaction });
          return yield* Deferred.await(deferred).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                if (pendingResponders.delete(requestId)) {
                  yield* emitSideEvent({
                    _tag: 'InteractionResolved',
                    requestId,
                    kind: 'question',
                    outcome: 'aborted',
                  });
                }
              }),
            ),
          );
        }

        return internalErrorReply(`Unsupported ACP server request: ${request.method}`);
      });

    const refreshCapabilitiesFromConfigOptions = (
      configOptions: readonly unknown[],
    ): Effect.Effect<void> =>
      Effect.sync(() => {
        if (configOptions.length === 0) return;
        const extracted = extractAgyConfigCapabilities(configOptions);
        const approvalModes = buildAntigravityApprovalModes(extracted.modes.available);
        capabilities = {
          ...capabilities,
          ...(extracted.models.length > 0 ? { models: extracted.models } : {}),
          approvalModes,
          updatedAt: new Date().toISOString(),
        };
        const effective = antigravityModeFromNative(
          extracted.currentModeId,
          connManager.isBypassLaunched(),
        );
        settings = {
          ...settings,
          ...(extracted.currentModel ? { model: extracted.currentModel } : {}),
          ...(extracted.currentEffort !== null ? { effort: extracted.currentEffort } : {}),
          ...(effective === 'plan'
            ? { plan: true, pendingPlan: null }
            : effective !== null
              ? { effectiveApprovalMode: effective, plan: false, pendingPlan: null }
              : {}),
        };
      });

    const connManager = yield* makeAntigravityConnectionManager({
      sourceScope,
      resolvedCwd,
      openTransport,
      onServerRequest: handleServerRequest,
      abortPendingResponders,
      emitSideEvent,
      refreshCapabilitiesFromConfigOptions,
      getState: () => ({ sessionId: currentSessionId, settings, capabilities }),
      setModeState: (update) => {
        heldApprovalMode = update.heldApprovalMode;
        settings = update.settings;
      },
      onConnectionAttached: (conn) =>
        attachConnUpdates !== null ? attachConnUpdates(conn) : Effect.void,
      onFatalDisconnect: (fault) => (failOutEvents !== null ? failOutEvents(fault) : Effect.void),
    });

    yield* Effect.addFinalizer(() =>
      connManager.close().pipe(Effect.andThen(Queue.end(sideEvents)), Effect.asVoid),
    );

    const applySessionMetaUpdate = (
      u: AcpSessionNotification['update'],
      emit: boolean,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (u.kind === 'available_commands_update') {
          const skills = yield* recordDiscoveredSkills(u.commands);
          if (emit) yield* emitSideEvent({ _tag: 'SkillsUpdated', skills });
          return true;
        }
        if (u.kind === 'current_mode_update') {
          const effective = antigravityModeFromNative(
            u.currentModeId,
            connManager.isBypassLaunched(),
          );
          if (effective === 'plan') {
            settings = { ...settings, plan: true, pendingPlan: null };
          } else if (effective !== null) {
            heldApprovalMode = effective;
            settings = {
              ...settings,
              effectiveApprovalMode: effective,
              plan: false,
              pendingPlan: null,
            };
          }
          if (emit) yield* emitSideEvent({ _tag: 'SettingsChanged', settings });
          return true;
        }
        if (u.kind === 'config_option_update') {
          yield* refreshCapabilitiesFromConfigOptions(u.configOptions);
          if (emit) yield* emitSideEvent({ _tag: 'SettingsChanged', settings, capabilities });
          return true;
        }
        return false;
      });

    /**
     * Ensures exactly one consumer fiber reads `targetConn.updates` for the lifetime of that
     * connection, so `updatesProcessed` matches `targetConn.received` by construction across the
     * Phase 1 pre-warm -> Phase 2 connect handoff and never drops mid-burst updates.
     */
    const ensureUpdatesConsumer = (targetConn: AcpConnection): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (activeUpdatesConn === targetConn) return;
        activeUpdatesConn = targetConn;
        updatesProcessed = 0;
        yield* flushUpdateWaiters();
        yield* FiberHandle.run(
          updatesHandle,
          targetConn.updates.pipe(
            Stream.runForEach((n) =>
              Effect.gen(function* () {
                const handler = onSessionUpdate;
                if (handler !== null) {
                  yield* handler(n);
                } else if (n.sessionId === prewarmTargetSessionId) {
                  yield* applySessionMetaUpdate(n.update, false);
                }
                updatesProcessed += 1;
                yield* notifyUpdateWaiters();
              }),
            ),
            Effect.ensuring(flushUpdateWaiters()),
          ),
        );
      });

    const ensurePrewarmedFreshSession = (conn: AcpConnection): Effect.Effect<void> =>
      prewarmLock.withPermits(1)(
        Effect.gen(function* () {
          if (
            connectStarted ||
            options.sessionId !== undefined ||
            currentSessionId !== null ||
            prewarmedSession !== null
          ) {
            return;
          }
          const opened = yield* conn.newSession({ cwd: resolvedCwd }).pipe(Effect.result);
          if (opened._tag === 'Failure') {
            yield* Effect.logWarning('Antigravity Phase 1 pre-warm session/new failed').pipe(
              Effect.annotateLogs({ error: String(opened.failure) }),
            );
            return;
          }
          prewarmedSession = opened.success;
          prewarmedConn = conn;
          prewarmTargetSessionId = opened.success.sessionId;
          if (opened.success.configOptions) {
            yield* refreshCapabilitiesFromConfigOptions(opened.success.configOptions);
          } else if (opened.success.modes.available.length > 0) {
            capabilities = {
              ...capabilities,
              approvalModes: buildAntigravityApprovalModes(opened.success.modes.available),
              updatedAt: new Date().toISOString(),
            };
          }
          yield* ensureUpdatesConsumer(conn);
        }),
      );

    const handshake: LiveSdkSessionSource['handshake'] = Effect.gen(function* () {
      // Phase 1: open agy acp and pre-warm session/new for fresh sessions so ACP immediately
      // pushes `available_commands_update` (and configOptions) without sending any prompt.
      const conn = yield* connManager.openIfNone(false);
      yield* ensurePrewarmedFreshSession(conn);

      // Fallback only when `session/new` failed or did not include models in `configOptions`.
      if (capabilities.models.length === 0) {
        const tsv = yield* (
          options.listModelsTsv ? options.listModelsTsv() : readAgyModelsTsv(executable, env)
        ).pipe(
          Effect.catch((err) =>
            Effect.logWarning('Antigravity agy models listing failed during handshake').pipe(
              Effect.annotateLogs({ error: String(err) }),
              Effect.as(''),
            ),
          ),
        );
        const parsedModels = parseAgyModelsTsv(tsv);
        if (parsedModels.length > 0) {
          capabilities = {
            ...capabilities,
            models: parsedModels,
            updatedAt: new Date().toISOString(),
          };
        }
      }

      if (options.sessionId === undefined) {
        const nativeLastUsed = yield* Effect.try(() =>
          options.readNativeLastUsed
            ? options.readNativeLastUsed()
            : readAntigravityNativeLastUsed({
                environment: env,
                ...(options.brainRoot !== undefined ? { homeDir: options.brainRoot } : {}),
              }),
        ).pipe(
          Effect.catch((error) =>
            Effect.logDebug('Failed to read Antigravity native last-used settings').pipe(
              Effect.annotateLogs({ cause: describeOperationalCause(error) }),
              Effect.as<AntigravityNativeLastUsed>({}),
            ),
          ),
        );
        const resolved = resolveAntigravityStartupSettings({
          isagiLastUsed: options.lastUsedSettings,
          nativeLastUsed,
          models: capabilities.models,
          approvalModes: capabilities.approvalModes,
          acpDefaultModel: settings.model,
          acpDefaultEffort: settings.effort,
          acpDefaultApprovalMode: settings.effectiveApprovalMode,
          fixedModel: options.initialSettings?.model ?? null,
          fixedEffort: options.initialSettings?.effort ?? null,
          fixedApprovalMode: options.initialSettings?.approvalMode ?? null,
        });
        settings = {
          ...settings,
          model: resolved.model,
          effort: resolved.effort,
          approvalMode: resolved.approvalMode,
          effectiveApprovalMode: resolved.effectiveApprovalMode,
        };
        if (resolved.approvalMode !== null) {
          heldApprovalMode = resolved.approvalMode;
        }
      } else if (settings.model === null && capabilities.models.length > 0) {
        settings = {
          ...settings,
          model: capabilities.models[0]!.id,
          effort: settings.effort ?? capabilities.models[0]!.defaultEffort ?? null,
        };
      }

      return { capabilities, settings, context: null };
    });

    const discoverSkills: Effect.Effect<readonly Skill[], SkillsUnavailable> = Effect.suspend(() =>
      latestSkills !== null
        ? Effect.succeed(latestSkills)
        : boundedListing(
            Effect.gen(function* () {
              if (
                options.sessionId === undefined &&
                currentSessionId === null &&
                prewarmedSession === null
              ) {
                const conn = yield* connManager.openIfNone(false);
                yield* ensurePrewarmedFreshSession(conn);
              }
              return yield* Deferred.await(initialSkillsDeferred);
            }),
            (error) =>
              Effect.logWarning('Antigravity SDK worker skills unavailable').pipe(
                Effect.annotateLogs({
                  error: error instanceof ToolFault ? error.reason : String(error),
                }),
              ),
          ),
    );

    const connect: LiveSdkSessionSource['connect'] = (input, initialSettings) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Serialize with any in-flight Phase 1 pre-warm so connect adopts its session rather
          // than opening a second `session/new` or racing on `conn.updates`.
          const { stagedSession, stagedConn } = yield* prewarmLock.withPermits(1)(
            Effect.sync(() => {
              connectStarted = true;
              const result = { stagedSession: prewarmedSession, stagedConn: prewarmedConn };
              prewarmedSession = null;
              prewarmedConn = null;
              return result;
            }),
          );

          let wantBypass = initialSettings.approvalMode === 'bypass';
          let conn: AcpConnection;
          const existingConn = connManager.getConnection();
          if (existingConn !== null && connManager.isBypassLaunched() === wantBypass) {
            conn = existingConn;
          } else {
            const openAttempt = yield* connManager.openConnection(wantBypass).pipe(Effect.result);
            if (openAttempt._tag === 'Success') {
              conn = openAttempt.success;
            } else if (wantBypass) {
              // Fall back cleanly to non-bypass on initial Bypass launch failure and clear pendingApprovalMode
              wantBypass = false;
              conn = yield* connManager.openConnection(false);
              heldApprovalMode = 'ask';
              settings = {
                ...settings,
                approvalMode: 'ask',
                effectiveApprovalMode: 'ask',
                pendingApprovalMode: null,
              };
              yield* emitSideEvent({
                _tag: 'Notice',
                tone: 'warn',
                code: 'approval_mode_refused',
                text: `Antigravity failed to start in Bypass (${openAttempt.failure.reason}). Running in ask.`,
                at: Date.now(),
              });
            } else {
              return yield* openAttempt.failure;
            }
          }

          let session: AcpOpenedSession;

          if (options.sessionId === undefined) {
            if (stagedSession !== null && stagedConn === conn) {
              session = stagedSession;
            } else if (stagedSession !== null) {
              // User toggled to Bypass before first send: try resuming the pre-warmed session on
              // the new Bypass process, falling back to a fresh session/new if unavailable.
              const loadRes = yield* conn
                .loadSession({ sessionId: stagedSession.sessionId, cwd: resolvedCwd })
                .pipe(Effect.result);
              const resumeRes =
                loadRes._tag === 'Success'
                  ? yield* conn
                      .resumeSession({ sessionId: stagedSession.sessionId, cwd: resolvedCwd })
                      .pipe(Effect.result)
                  : loadRes;
              session =
                resumeRes._tag === 'Success'
                  ? resumeRes.success
                  : yield* conn
                      .newSession({ cwd: resolvedCwd })
                      .pipe(Effect.mapError(() => new ToolFault({ reason: 'AntigravityStartup' })));
            } else {
              session = yield* conn
                .newSession({ cwd: resolvedCwd })
                .pipe(Effect.mapError(() => new ToolFault({ reason: 'AntigravityStartup' })));
            }
          } else {
            const loadRes = yield* conn
              .loadSession({ sessionId: options.sessionId, cwd: resolvedCwd })
              .pipe(Effect.result);
            if (loadRes._tag === 'Failure') {
              yield* Effect.logWarning(
                'Antigravity connect session/load failed before resume',
              ).pipe(
                Effect.annotateLogs({
                  sessionId: options.sessionId,
                  error: String(loadRes.failure),
                }),
              );
            }
            session = yield* conn
              .resumeSession({ sessionId: options.sessionId, cwd: resolvedCwd })
              .pipe(Effect.mapError(() => new ToolFault({ reason: 'AntigravityStartup' })));
          }
          connManager.setOpenedSession(session);
          currentSessionId = session.sessionId;

          if (session.configOptions) {
            yield* refreshCapabilitiesFromConfigOptions(session.configOptions);
          } else if (session.modes.available.length > 0) {
            capabilities = {
              ...capabilities,
              approvalModes: buildAntigravityApprovalModes(session.modes.available),
              updatedAt: new Date().toISOString(),
            };
          }

          // Apply staged initialSettings onto the newly opened session
          if (initialSettings.model) {
            const nextOpts = yield* conn
              .setConfigOption({
                sessionId: session.sessionId,
                configId: 'model',
                value: initialSettings.model,
              })
              .pipe(
                Effect.catch((err) =>
                  Effect.logWarning('Antigravity initial setConfigOption(model) failed').pipe(
                    Effect.annotateLogs({ sessionId: session.sessionId, error: String(err) }),
                    Effect.as([] as readonly unknown[]),
                  ),
                ),
              );
            if (nextOpts.length > 0) yield* refreshCapabilitiesFromConfigOptions(nextOpts);
          }
          if (initialSettings.effort) {
            const nextOpts = yield* conn
              .setConfigOption({
                sessionId: session.sessionId,
                configId: 'thought_level',
                value: initialSettings.effort,
              })
              .pipe(
                Effect.catch((err) =>
                  Effect.logWarning(
                    'Antigravity initial setConfigOption(thought_level) failed',
                  ).pipe(
                    Effect.annotateLogs({ sessionId: session.sessionId, error: String(err) }),
                    Effect.as([] as readonly unknown[]),
                  ),
                ),
              );
            if (nextOpts.length > 0) yield* refreshCapabilitiesFromConfigOptions(nextOpts);
          }
          if (initialSettings.plan) {
            const planRes = yield* conn
              .setConfigOption({
                sessionId: session.sessionId,
                configId: 'mode',
                value: 'plan',
              })
              .pipe(Effect.result);
            if (planRes._tag === 'Success') {
              if (planRes.success.length > 0) {
                yield* refreshCapabilitiesFromConfigOptions(planRes.success);
              }
              settings = { ...settings, plan: true, pendingPlan: null };
            } else {
              yield* Effect.logWarning(
                'Antigravity initial setConfigOption(mode=plan) failed',
              ).pipe(
                Effect.annotateLogs({
                  sessionId: session.sessionId,
                  error: String(planRes.failure),
                }),
              );
            }
          } else if (initialSettings.approvalMode && initialSettings.approvalMode !== 'bypass') {
            heldApprovalMode = initialSettings.approvalMode;
            const modeRes = yield* conn
              .setConfigOption({
                sessionId: session.sessionId,
                configId: 'mode',
                value: antigravityNativeMode(initialSettings.approvalMode),
              })
              .pipe(Effect.result);
            if (modeRes._tag === 'Success') {
              if (modeRes.success.length > 0) {
                yield* refreshCapabilitiesFromConfigOptions(modeRes.success);
              }
              settings = {
                ...settings,
                approvalMode: initialSettings.approvalMode,
                effectiveApprovalMode: initialSettings.approvalMode,
                pendingApprovalMode: null,
              };
            } else {
              yield* Effect.logWarning('Antigravity initial setConfigOption(mode) failed').pipe(
                Effect.annotateLogs({
                  sessionId: session.sessionId,
                  error: String(modeRes.failure),
                }),
              );
            }
          } else if (wantBypass) {
            heldApprovalMode = 'bypass';
            settings = {
              ...settings,
              approvalMode: 'bypass',
              effectiveApprovalMode: 'bypass',
              pendingApprovalMode: null,
            };
          }

          yield* emitSideEvent({ _tag: 'SettingsChanged', settings, capabilities });

          const turnInputs = yield* Queue.unbounded<TurnInput>();
          const outEvents = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
          const graceHandle = yield* FiberHandle.make<void, never>();
          const silenceHandle = yield* FiberHandle.make<void, never>();
          const closedHandle = yield* FiberHandle.make<void, never>();

          failOutEvents = (fault: ToolFault) => Queue.fail(outEvents, fault).pipe(Effect.asVoid);

          // Route live ACP updates into turnInputs & watch unexpected connection close;
          // re-attached automatically whenever Bypass relaunches `agy acp`.
          const subscribeConnection = (targetConn: AcpConnection): Effect.Effect<void> =>
            Effect.gen(function* () {
              prewarmTargetSessionId = null;
              onSessionUpdate = (n) =>
                Effect.gen(function* () {
                  if (n.sessionId !== session.sessionId) return;
                  const u = n.update;
                  if (yield* applySessionMetaUpdate(u, true)) return;
                  if (u.kind === 'agent_message_chunk' && u.text) {
                    lastTurnText += u.text;
                  }
                  if (u.kind === 'tool_call' || u.kind === 'tool_call_update') {
                    const rawIn = isRecord(u.toolCall.rawInput) ? u.toolCall.rawInput : {};
                    const targetPath =
                      typeof rawIn['Path'] === 'string'
                        ? rawIn['Path']
                        : typeof rawIn['TargetFile'] === 'string'
                          ? rawIn['TargetFile']
                          : null;
                    if (targetPath && targetPath.endsWith('implementation_plan.md')) {
                      planFileWrittenPath = targetPath;
                    }
                  }
                  yield* Queue.offer(turnInputs, { _tag: 'Update', update: u });
                });

              yield* ensureUpdatesConsumer(targetConn);

              yield* FiberHandle.run(
                closedHandle,
                targetConn.closed.pipe(
                  Effect.andThen(
                    Effect.gen(function* () {
                      yield* flushUpdateWaiters();
                      if (
                        connManager.isRelaunching() ||
                        connManager.getConnection() !== targetConn
                      ) {
                        return;
                      }
                      yield* abortPendingResponders();
                      yield* Queue.fail(outEvents, new ToolFault({ reason: 'AntigravityExited' }));
                    }),
                  ),
                ),
              );
            });

          attachConnUpdates = subscribeConnection;
          yield* subscribeConnection(conn);

          const handlePromptCommandError = (fault: ToolFault): Effect.Effect<void> =>
            Effect.gen(function* () {
              yield* Effect.logWarning('Antigravity prompt command failed').pipe(
                Effect.annotateLogs({ sessionId: currentSessionId, reason: fault.reason }),
              );
              for (const ev of commandRejectionEvents({
                turnRunning: turnBusy,
                code: fault.reason,
                text: `Antigravity could not send message (${fault.reason}).`,
              })) {
                yield* emitSideEvent(ev);
              }
            });

          const sendPromptOnConnection = (
            targetConn: AcpConnection,
            sessionId: string,
            command: LiveSdkSourceCommand,
          ): Effect.Effect<void, ToolFault> =>
            Effect.gen(function* () {
              const text = composeAntigravityMessage(command.prompt, command.modifiers);
              const images: Array<{ readonly data: string; readonly mimeType: string }> = [];
              for (const att of command.attachments) {
                const data = yield* Effect.try({
                  try: () => readFileSync(att.diskPath).toString('base64'),
                  catch: () => new ToolFault({ reason: 'AttachmentUnreadable' }),
                });
                images.push({ data, mimeType: att.mimeType });
              }
              const parentStep = yield* currentParentStepIndex(sessionId, { home: brainRoot }).pipe(
                Effect.catch((err) =>
                  Effect.logWarning('Antigravity parent step index lookup failed').pipe(
                    Effect.annotateLogs({ sessionId, error: String(err) }),
                    Effect.as(-1),
                  ),
                ),
              );
              const beginRes = yield* targetConn
                .beginPrompt({ sessionId, text, ...(images.length > 0 ? { images } : {}) })
                .pipe(Effect.result);
              if (beginRes._tag === 'Failure') {
                if (beginRes.failure instanceof AcpRpcFailure) {
                  return yield* new ToolFault({ reason: 'AntigravityPromptRejected' });
                }
                return yield* new ToolFault({ reason: 'AntigravityPromptFailed' });
              }

              lastTurnText = '';
              planFileWrittenPath = null;
              turnBusy = true;
              yield* Queue.offer(turnInputs, { _tag: 'PromptSent', id: command.id, parentStep });

              yield* beginRes.success.pipe(
                Effect.flatMap((res) =>
                  Effect.gen(function* () {
                    const received = yield* targetConn.received;
                    yield* waitForUpdates(received);
                    yield* Queue.offer(turnInputs, {
                      _tag: 'PromptAnswered',
                      stopReason: res.stopReason,
                    });
                  }),
                ),
                Effect.catch((err) =>
                  Effect.gen(function* () {
                    if (connManager.isRelaunching() || connManager.getConnection() !== targetConn) {
                      return;
                    }
                    const reason =
                      err instanceof AcpRpcFailure
                        ? 'AntigravityPromptRejected'
                        : 'AntigravityPromptFailed';
                    yield* Effect.logWarning('Antigravity prompt response failed').pipe(
                      Effect.annotateLogs({ sessionId, reason, error: String(err) }),
                    );
                    yield* emitSideEvent({
                      _tag: 'Notice',
                      tone: 'warn',
                      code: reason,
                      text: `Antigravity prompt failed (${reason}).`,
                      at: Date.now(),
                    });
                    // Settle the in-flight prompt cleanly in the turn tracker so turnBusy cannot stick
                    yield* Queue.offer(turnInputs, {
                      _tag: 'PromptAnswered',
                      stopReason: reason,
                    });
                  }),
                ),
                Effect.forkIn(sourceScope),
              );
            });

          const dispatchCommand = (command: LiveSdkSourceCommand): Effect.Effect<void> =>
            Effect.gen(function* () {
              const activeConn = connManager.getConnection();
              if (!activeConn || !currentSessionId) {
                if (connManager.isRelaunching()) {
                  queuedCommands.push(command);
                  return;
                }
                yield* handlePromptCommandError(
                  new ToolFault({ reason: 'AntigravityDisconnected' }),
                );
                return;
              }
              if (command.delivery === 'queue' && turnBusy) {
                queuedCommands.push(command);
                return;
              }
              yield* sendPromptOnConnection(activeConn, currentSessionId, command).pipe(
                Effect.catch(handlePromptCommandError),
              );
            });

          dispatchFollowUpPrompt = dispatchCommand;

          // Serialized, decoupled idle drain: runs deferred Bypass relaunch when idle, then drains queued prompts.
          const maybeRunDeferredIdleWork = (): Effect.Effect<void> =>
            idleDrainLock.withPermits(1)(
              Effect.gen(function* () {
                if (turnBusy || pendingResponders.size > 0 || pendingPlan !== null) return;

                if (settings.pendingApprovalMode !== null) {
                  const target = settings.pendingApprovalMode;
                  yield* connManager.performBypassRelaunch(target === 'bypass', target).pipe(
                    Effect.catch((err) =>
                      Effect.logWarning('Deferred Antigravity Bypass relaunch failed').pipe(
                        Effect.annotateLogs({
                          sessionId: currentSessionId,
                          target,
                          reason: err.reason,
                        }),
                      ),
                    ),
                  );
                }

                const liveConn = connManager.getConnection();
                if (
                  !turnBusy &&
                  pendingResponders.size === 0 &&
                  pendingPlan === null &&
                  queuedCommands.length > 0 &&
                  liveConn &&
                  currentSessionId
                ) {
                  const nextCmd = queuedCommands.shift()!;
                  yield* dispatchCommand({ ...nextCmd, delivery: 'send' });
                }
              }),
            );

          runIdleDrain = maybeRunDeferredIdleWork;

          // Watch brain/ for subagents and background command events (skipping steps already attached)
          yield* watchAntigravityBrain(session.sessionId, {
            home: brainRoot,
            resumeAfter: initialSubagentCursor,
            rootResumeAfter: initialRootStepCursor,
          }).pipe(
            Stream.runForEach((event) => Queue.offer(turnInputs, { _tag: 'Brain', event })),
            Effect.catch((err) =>
              Effect.logWarning('Antigravity brain watcher stopped').pipe(
                Effect.annotateLogs({ sessionId: session.sessionId, error: String(err) }),
              ),
            ),
            Effect.forkScoped,
          );

          // Pipe incoming commands without ever letting a single command failure kill the pump
          yield* input.pipe(
            Stream.runForEach((command) => dispatchCommand(command)),
            Effect.forkScoped,
          );

          // Check whether a wake was already pending at resume (dormantSubagents come from the attach snapshot)
          let staleWake = false;
          if (options.sessionId !== undefined) {
            staleWake = yield* hasPendingHighPriorityWake(session.sessionId, {
              home: brainRoot,
            }).pipe(
              Effect.catch((err) =>
                Effect.logWarning('Antigravity resume wake check failed').pipe(
                  Effect.annotateLogs({ sessionId: session.sessionId, error: String(err) }),
                  Effect.as(false),
                ),
              ),
            );
          }

          // Turn tracker loop
          let trackerState: TurnState = initialTurnState({
            rootSessionId: session.sessionId,
            timing,
            dormantSubagents: initialDormantSubagents,
            announced: initialAnnouncedSubagents,
            childSteps: initialChildStepsMap,
            initialSpawns,
            subagentModels: initialSubagentModels,
            parentSettings: { model: settings.model, effort: settings.effort },
            staleWake,
            settled: options.sessionId !== undefined,
          });
          const runCommand = (cmd: TurnCommand): Effect.Effect<void> => {
            switch (cmd._tag) {
              case 'CheckUpstream':
                return Effect.sleep(`${cmd.delayMs} millis`).pipe(
                  Effect.andThen(
                    readParentErrorAfterStep(session.sessionId, cmd.afterStep, {
                      home: brainRoot,
                    }).pipe(
                      Effect.catch((err) =>
                        Effect.logWarning('Antigravity upstream error check failed').pipe(
                          Effect.annotateLogs({ sessionId: session.sessionId, error: String(err) }),
                          Effect.as(null),
                        ),
                      ),
                    ),
                  ),
                  Effect.flatMap((error) =>
                    Queue.offer(turnInputs, {
                      _tag: 'UpstreamChecked',
                      check: cmd.check,
                      attempt: cmd.attempt,
                      error,
                    }),
                  ),
                  Effect.forkIn(sourceScope),
                  Effect.asVoid,
                );
              case 'StartGrace':
                return FiberHandle.run(
                  graceHandle,
                  Effect.sleep(`${cmd.delayMs} millis`).pipe(
                    Effect.andThen(
                      Effect.all([
                        hasPendingHighPriorityWake(session.sessionId, { home: brainRoot }).pipe(
                          Effect.catch((err) =>
                            Effect.logWarning('Antigravity grace wake check failed').pipe(
                              Effect.annotateLogs({
                                sessionId: session.sessionId,
                                error: String(err),
                              }),
                              Effect.as(false),
                            ),
                          ),
                        ),
                        readAntigravitySubagentStates(session.sessionId, { home: brainRoot }).pipe(
                          Effect.map((list) =>
                            list.filter((s) => !s.finished).map((s) => s.conversationId),
                          ),
                          Effect.catch((err) =>
                            Effect.logWarning('Antigravity grace subagent state read failed').pipe(
                              Effect.annotateLogs({
                                sessionId: session.sessionId,
                                error: String(err),
                              }),
                              Effect.as([] as readonly string[]),
                            ),
                          ),
                        ),
                      ]),
                    ),
                    Effect.flatMap(([wakePending, unfinishedSubagents]) =>
                      Queue.offer(turnInputs, {
                        _tag: 'GraceElapsed',
                        grace: cmd.grace,
                        wakePending,
                        unfinishedSubagents,
                      }),
                    ),
                    Effect.asVoid,
                  ),
                );
              case 'CancelGrace':
                return FiberHandle.clear(graceHandle);
              case 'StartSilence':
                return FiberHandle.run(
                  silenceHandle,
                  Effect.sleep(`${cmd.delayMs} millis`).pipe(
                    Effect.andThen(
                      Queue.offer(turnInputs, { _tag: 'SilenceElapsed', silence: cmd.silence }),
                    ),
                    Effect.asVoid,
                  ),
                );
              case 'CancelSilence':
                return FiberHandle.clear(silenceHandle);
            }
          };

          yield* Stream.fromQueue(turnInputs).pipe(
            Stream.runForEach((turnInput) =>
              Effect.gen(function* () {
                if (
                  trackerState.parentSettings.model !== settings.model ||
                  trackerState.parentSettings.effort !== settings.effort
                ) {
                  trackerState = {
                    ...trackerState,
                    parentSettings: { model: settings.model, effort: settings.effort },
                  };
                }
                const [nextState, outputs] = stepTurn(trackerState, turnInput);
                trackerState = nextState;

                for (const output of outputs) {
                  if (
                    output._tag === 'CheckUpstream' ||
                    output._tag === 'StartGrace' ||
                    output._tag === 'CancelGrace' ||
                    output._tag === 'StartSilence' ||
                    output._tag === 'CancelSilence'
                  ) {
                    yield* runCommand(output);
                    continue;
                  }

                  if (
                    output._tag === 'Entry' &&
                    output.entry._tag === 'turnEnd' &&
                    output.entry.outcome === 'usage_limit' &&
                    options.onQuotaObserved
                  ) {
                    yield* options
                      .onQuotaObserved({
                        harness: 'antigravity',
                        rejected: true,
                        resetsAt: output.entry.resetsAt ?? null,
                      })
                      .pipe(
                        Effect.catch((err) =>
                          Effect.logWarning('Antigravity quota observation callback failed').pipe(
                            Effect.annotateLogs({
                              sessionId: session.sessionId,
                              error: String(err),
                            }),
                          ),
                        ),
                      );
                  }

                  yield* Queue.offer(outEvents, output);

                  if (output._tag === 'Settled') {
                    turnBusy = false;

                    // Capture 2: Plan-mode turn ended -> read implementation_plan.md (fallback to final text)
                    if (
                      settings.plan &&
                      (planFileWrittenPath !== null || lastTurnText.trim().length > 0)
                    ) {
                      let markdown = '';
                      const defaultPlanPath = join(
                        brainRoot,
                        '.gemini',
                        'antigravity-cli',
                        'brain',
                        session.sessionId,
                        'implementation_plan.md',
                      );
                      const candidatePath = planFileWrittenPath ?? defaultPlanPath;
                      if (existsSync(candidatePath)) {
                        try {
                          markdown = readFileSync(candidatePath, 'utf8');
                        } catch {
                          markdown = lastTurnText;
                        }
                      } else {
                        markdown = lastTurnText;
                      }
                      if (markdown.trim().length > 0) {
                        const title = extractPlanTitle(markdown);
                        const requestId = `agy-plan-${++nextPlanSeq}`;
                        pendingPlan = { requestId, title, markdown };
                        yield* Queue.offer(outEvents, {
                          _tag: 'InteractionRequested',
                          interaction: {
                            kind: 'plan',
                            requestId,
                            plan: { title, markdown, version: 1 },
                            buildModes: [
                              ...antigravityBuildModes(
                                heldApprovalMode,
                                capabilities.approvalModes,
                              ),
                            ],
                            requestedAt: Date.now(),
                          },
                        });
                      }
                    }

                    // Run deferred Bypass relaunch (if idle and no plan waiting) and drain queued prompts
                    yield* maybeRunDeferredIdleWork();
                  }
                }
              }),
            ),
            Effect.forkScoped,
          );

          const started: Stream.Stream<LiveSdkSourceEvent> =
            options.sessionId === undefined
              ? Stream.make({ _tag: 'SessionStarted', sessionId: session.sessionId })
              : Stream.empty;

          return Stream.concat(
            started,
            Stream.merge(Stream.fromQueue(outEvents), Stream.fromQueue(sideEvents)),
          );
        }),
      );

    const respondToPrompt = (
      requestId: string,
      response: InteractionResponse,
    ): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        const pending = pendingResponders.get(requestId);
        if (pending) {
          if (response.kind === 'approval' && pending.kind === 'approval') {
            pendingResponders.delete(requestId);
            const opt =
              pending.interaction.kind === 'approval'
                ? pending.interaction.options.find((o) => o.id === response.optionId)
                : undefined;
            const denied = opt?.kind === 'deny';
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'approval',
              outcome: denied ? 'denied' : 'approved',
            });
            yield* Deferred.succeed(pending.deferred, {
              result: { outcome: { outcome: 'selected', optionId: response.optionId } },
            });
            if (runIdleDrain) yield* runIdleDrain();
            return;
          }
          if (response.kind === 'question' && pending.kind === 'question') {
            pendingResponders.delete(requestId);
            if (response.cancelled) {
              yield* emitSideEvent({
                _tag: 'InteractionResolved',
                requestId,
                kind: 'question',
                outcome: 'cancelled',
              });
              yield* Deferred.succeed(pending.deferred, { result: { action: 'cancel' } });
            } else {
              const content =
                pending.interaction.kind === 'question'
                  ? buildAgyElicitationAcceptContent(
                      pending.interaction,
                      pending.otherFieldByQuestionId ?? new Map(),
                      response.answers,
                    )
                  : {};
              const summary = Object.values(response.answers).flat().join(', ');
              yield* emitSideEvent({
                _tag: 'InteractionResolved',
                requestId,
                kind: 'question',
                outcome: 'answered',
                ...(summary.length > 0 ? { summary } : {}),
              });
              yield* Deferred.succeed(pending.deferred, {
                result: { action: 'accept', content },
              });
            }
            if (runIdleDrain) yield* runIdleDrain();
            return;
          }
          return yield* new ToolFault({ reason: 'InvalidInteractionResponse' });
        }

        // Capture 2 Plan hand-off
        if (pendingPlan && pendingPlan.requestId === requestId && response.kind === 'plan') {
          const plan = pendingPlan;
          const activeConn = connManager.getConnection();
          const bypassNow = connManager.isBypassLaunched();
          if (response.decision === 'build') {
            const buildMode = response.buildMode;
            if (buildMode === 'bypass' && !bypassNow) {
              yield* connManager.performBypassRelaunch(true, 'bypass', { exitPlan: true });
            } else if (buildMode === 'bypass' && bypassNow) {
              if (activeConn && currentSessionId) {
                const nextOpts = yield* activeConn
                  .setConfigOption({
                    sessionId: currentSessionId,
                    configId: 'mode',
                    value: 'default',
                  })
                  .pipe(
                    Effect.mapError(() => new ToolFault({ reason: 'AntigravitySetModeFailed' })),
                  );
                if (nextOpts.length > 0) {
                  yield* refreshCapabilitiesFromConfigOptions(nextOpts);
                }
              }
              heldApprovalMode = 'bypass';
              settings = {
                ...settings,
                approvalMode: 'bypass',
                effectiveApprovalMode: 'bypass',
                pendingApprovalMode: null,
                plan: false,
                pendingPlan: null,
              };
              yield* emitSideEvent({ _tag: 'SettingsChanged', settings });
            } else if (buildMode !== 'bypass' && bypassNow) {
              // Leaving Bypass: must relaunch WITHOUT --dangerously-skip-permissions!
              yield* connManager.performBypassRelaunch(false, buildMode, { exitPlan: true });
            } else {
              const nonBypassMode = buildMode === 'bypass' ? 'ask' : buildMode;
              if (activeConn && currentSessionId) {
                const nextOpts = yield* activeConn
                  .setConfigOption({
                    sessionId: currentSessionId,
                    configId: 'mode',
                    value: antigravityNativeMode(nonBypassMode),
                  })
                  .pipe(
                    Effect.mapError(() => new ToolFault({ reason: 'AntigravitySetModeFailed' })),
                  );
                if (nextOpts.length > 0) {
                  yield* refreshCapabilitiesFromConfigOptions(nextOpts);
                }
              }
              heldApprovalMode = nonBypassMode;
              settings = {
                ...settings,
                approvalMode: nonBypassMode,
                effectiveApprovalMode: nonBypassMode,
                pendingApprovalMode: null,
                plan: false,
                pendingPlan: null,
              };
              yield* emitSideEvent({ _tag: 'SettingsChanged', settings });
            }

            pendingPlan = null;
            yield* emitSideEvent({
              _tag: 'PlanApproved',
              plan: {
                title: plan.title,
                markdown: plan.markdown,
                version: 1,
                nativeSessionId: currentSessionId ?? '',
                buildMode,
                approvedAt: Date.now(),
              },
            });
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'plan',
              outcome: 'approved',
            });
            if (dispatchFollowUpPrompt) {
              yield* dispatchFollowUpPrompt({
                id: `plan-build-${Date.now()}`,
                prompt: 'Proceed with implementing the approved plan.',
                modifiers: [],
                attachments: [],
                delivery: 'send',
              });
            }
            if (runIdleDrain) yield* runIdleDrain();
          } else {
            pendingPlan = null;
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'plan',
              outcome: 'revised',
              summary: response.feedback,
            });
            if (dispatchFollowUpPrompt) {
              yield* dispatchFollowUpPrompt({
                id: `plan-revise-${Date.now()}`,
                prompt: response.feedback,
                modifiers: [],
                attachments: [],
                delivery: 'send',
              });
            }
          }
          return;
        }

        if (response.kind === 'plan') {
          return yield* new ToolFault({ reason: 'InvalidInteractionResponse' });
        }
      });

    const cancelActivePrompt = (requestId: string): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        const pending = pendingResponders.get(requestId);
        if (pending) {
          pendingResponders.delete(requestId);
          yield* Deferred.succeed(
            pending.deferred,
            pending.kind === 'approval'
              ? { result: { outcome: { outcome: 'cancelled' } } }
              : { result: { action: 'cancel' } },
          );
          yield* emitSideEvent({
            _tag: 'InteractionResolved',
            requestId,
            kind: pending.kind,
            outcome: 'aborted',
          });
          if (runIdleDrain) yield* runIdleDrain();
          return;
        }
        if (pendingPlan?.requestId === requestId) {
          pendingPlan = null;
          yield* emitSideEvent({
            _tag: 'InteractionResolved',
            requestId,
            kind: 'plan',
            outcome: 'aborted',
          });
          if (runIdleDrain) yield* runIdleDrain();
        }
      });

    return {
      initialSessionId: options.sessionId ?? null,
      initialHistory,
      initialSpawns,
      handshake,
      skillRefresh: 'push',
      discoverSkills,
      connect,
      interrupt: Effect.gen(function* () {
        yield* abortPendingResponders();
        const activeConn = connManager.getConnection();
        if (!activeConn || !currentSessionId) return;
        yield* activeConn.cancel(currentSessionId);
      }),
      respondToPrompt,
      cancelActivePrompt,
      setModel: (modelId) =>
        Effect.gen(function* () {
          const activeConn = connManager.getConnection();
          if (activeConn && currentSessionId) {
            const nextOpts = yield* activeConn
              .setConfigOption({ sessionId: currentSessionId, configId: 'model', value: modelId })
              .pipe(Effect.mapError(() => new ToolFault({ reason: 'AntigravitySetModelFailed' })));
            if (nextOpts.length > 0) yield* refreshCapabilitiesFromConfigOptions(nextOpts);
          }
          settings = { ...settings, model: modelId };
          return { settings, capabilities };
        }),
      setEffort: (effort) =>
        Effect.gen(function* () {
          const activeConn = connManager.getConnection();
          if (activeConn && currentSessionId && effort !== null) {
            const nextOpts = yield* activeConn
              .setConfigOption({
                sessionId: currentSessionId,
                configId: 'thought_level',
                value: effort,
              })
              .pipe(Effect.mapError(() => new ToolFault({ reason: 'AntigravitySetEffortFailed' })));
            if (nextOpts.length > 0) yield* refreshCapabilitiesFromConfigOptions(nextOpts);
          }
          settings = { ...settings, effort };
          return { settings, capabilities };
        }),
      setApprovalMode: (modeId) =>
        Effect.gen(function* () {
          const bypassNow = connManager.isBypassLaunched();
          const needsRelaunch =
            (modeId === 'bypass' && !bypassNow) || (modeId !== 'bypass' && bypassNow);
          if (needsRelaunch) {
            if (turnBusy || pendingResponders.size > 0 || pendingPlan !== null) {
              settings = { ...settings, approvalMode: modeId, pendingApprovalMode: modeId };
              return { settings };
            }
            yield* connManager.performBypassRelaunch(modeId === 'bypass', modeId);
            // Drain any prompts queued while the immediate idle relaunch was running
            if (runIdleDrain) yield* runIdleDrain();
            return { settings, capabilities };
          }
          if (settings.plan) {
            heldApprovalMode = modeId;
            settings = { ...settings, approvalMode: modeId };
            return { settings, capabilities };
          }
          const activeConn = connManager.getConnection();
          if (modeId !== 'bypass' && activeConn && currentSessionId) {
            const nextOpts = yield* activeConn
              .setConfigOption({
                sessionId: currentSessionId,
                configId: 'mode',
                value: antigravityNativeMode(modeId),
              })
              .pipe(Effect.mapError(() => new ToolFault({ reason: 'AntigravitySetModeFailed' })));
            if (nextOpts.length > 0) yield* refreshCapabilitiesFromConfigOptions(nextOpts);
          }
          heldApprovalMode = modeId;
          settings = {
            ...settings,
            approvalMode: modeId,
            effectiveApprovalMode: modeId,
            pendingApprovalMode: null,
          };
          return { settings, capabilities };
        }),
      setPlan: (on) =>
        Effect.gen(function* () {
          const activeConn = connManager.getConnection();
          if (activeConn && currentSessionId) {
            const targetValue = on
              ? 'plan'
              : heldApprovalMode && heldApprovalMode !== 'bypass'
                ? antigravityNativeMode(heldApprovalMode)
                : 'default';
            const nextOpts = yield* activeConn
              .setConfigOption({
                sessionId: currentSessionId,
                configId: 'mode',
                value: targetValue,
              })
              .pipe(Effect.mapError(() => new ToolFault({ reason: 'AntigravitySetPlanFailed' })));
            if (nextOpts.length > 0) yield* refreshCapabilitiesFromConfigOptions(nextOpts);
          }
          settings = { ...settings, plan: on, pendingPlan: null };
          return { settings, capabilities };
        }),
      messageSubagent: () => Effect.fail(new ToolFault({ reason: 'SubagentReplyUnsupported' })),
      stopSpawn: () => Effect.fail(new ToolFault({ reason: 'StopSpawnUnsupported' })),
      readWorkflowAgentTranscript: () =>
        Effect.fail(new ToolFault({ reason: 'WorkflowTranscriptUnsupported' })),
    };
  });
