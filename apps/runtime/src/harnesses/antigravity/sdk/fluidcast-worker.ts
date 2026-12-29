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
import {
  Deferred,
  Effect,
  Exit,
  FiberHandle,
  Queue,
  Scope,
  Semaphore,
  Stream,
  type Cause,
} from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import {
  boundedListing,
  commandRejectionEvents,
  COMPACTION_NOTICE_CODES,
  RewindRefusedError,
  WorkerSetupError,
  type CompactionEntry,
  type DriverCapabilities,
  type DriverInteractionResponse,
  type LastUsedSettings,
  type LiveSdkEntry,
  type LiveSdkPromptCommand,
  type LiveSdkSessionSource,
  type LiveSdkSourceCommand,
  type LiveSdkSourceEvent,
  type PendingInteraction,
  type PlanRevisionOutcome,
  type RewindSourcePreview,
  type RewindSessionInput,
  type RewindSourceResult,
  type SessionSettings,
  type SpawnRecord,
  type Swarm,
} from '../../drivers/sdk/index.js';
import { readAgyTranscript } from '../transcript.js';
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
  buildAntigravityApprovalModeGroup,
  buildAntigravityApprovalModes,
  parseAgyModelsTsv,
  parseAntigravityApprovalModeId,
  type AntigravityApprovalModeId,
} from './approval-modes.js';
import {
  currentParentStepIndex,
  hasPendingHighPriorityWake,
  readAntigravitySubagents,
  readAntigravitySubagentStates,
  readAntigravitySwarm,
  readBackgroundTaskRecords,
  readParentErrorAfterStep,
  subagentStepCursor,
  swarmMemberStepCursor,
  watchAntigravityBrain,
  type AgyBrainEvent,
  type AgySubagent,
} from './brain-watch.js';
import { alignAntigravityReplayWithSteps } from './compaction-align.js';
import {
  childStepsToEntries,
  extractReplayTurnAnchors,
  firstSwarmAnchorToolUseId,
  initialChildSteps,
  latestTranscriptModel,
  replayToHistory,
  replayToSpawns,
  subagentAnchor,
  type ChildStepsState,
  type ReplayTurnAnchor,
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
import { resolveAgyRewindCut, type AgyRewindCut } from './rewind-cut.js';
import { swarmObservationToWire, type AgySwarmObservation } from './swarm.js';

export {
  buildAgyElicitationAcceptContent,
  composeAntigravityMessage,
  extractAgyConfigCapabilities,
  mapAgyElicitationRequest,
  mapAgyPermissionRequest,
} from './interactions.js';

const dormantSubagentCursors = (
  subagents: readonly AgySubagent[],
  cursor: ReadonlyMap<string, number>,
): ReadonlyMap<string, number> => {
  const dormant = new Map<string, number>();
  for (const sub of subagents) {
    if (sub.status === 'running') {
      dormant.set(sub.conversationId, cursor.get(sub.conversationId) ?? -1);
    }
  }
  return dormant;
};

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
        readonly options?: Readonly<Record<string, string>> | undefined;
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
  readonly timing?: Partial<TurnTiming> | undefined;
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
    const timing: TurnTiming = { ...defaultTurnTiming, ...options.timing };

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
    let initialSwarm: Swarm | null = null;
    let initialSwarmAnchor: string | null = null;
    let initialSwarmObservation: AgySwarmObservation | null = null;
    let initialSwarmMemberCursor: ReadonlyMap<string, number> = new Map();
    let initialSwarmLastBoardSeq = -1;
    let initialSwarmChildStepsMap: ReadonlyMap<string, ChildStepsState> = new Map();
    let initialReplayAnchors: readonly ReplayTurnAnchor[] = [];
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
          const swarmAnchor = firstSwarmAnchorToolUseId(loaded.replay);
          const swarmRead = yield* readAntigravitySwarm(options.sessionId!, {
            home: brainRoot,
            anchorToolUseId: swarmAnchor,
            alive: false,
          });
          const backgroundTasks = yield* readBackgroundTaskRecords(options.sessionId!, {
            home: brainRoot,
          });
          const rootSteps = yield* readAgyTranscript({
            conversation: options.sessionId!,
            home: brainRoot,
            annotations: { harness: 'antigravity', phase: 'attach' },
          });
          const alignmentCheck =
            rootSteps.length > 0 ? alignAntigravityReplayWithSteps(loaded.replay, rootSteps) : null;
          if (alignmentCheck?.status === 'ambiguous') {
            yield* Effect.logWarning(
              'Antigravity replay could not be aligned with transcript.jsonl; falling back to unmodified replay',
            ).pipe(
              Effect.annotateLogs({
                harness: 'antigravity',
                sessionId: options.sessionId,
                reason: alignmentCheck.reason,
              }),
            );
          }
          const entries = replayToHistory({
            rootSessionId: options.sessionId!,
            updates: loaded.replay,
            subagents,
            rootSteps,
            ...(swarmRead !== null ? { swarmMembers: swarmRead.membersWithSteps } : {}),
          });
          const subagentCursor = subagentStepCursor(subagents);
          const childStepsMap = new Map<string, ChildStepsState>();
          const subagentModels = new Map<string, string>();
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
          }
          const swarmChildStepsMap = new Map<string, ChildStepsState>();
          for (const member of swarmRead?.membersWithSteps ?? []) {
            const [memberState] = childStepsToEntries(initialChildSteps, member.steps, {
              conversationId: member.conversationId,
              parentToolUseId: member.conversationId,
              swarmMember: true,
            });
            swarmChildStepsMap.set(member.conversationId, memberState);
          }
          const swarmMemberCursor = swarmRead
            ? swarmMemberStepCursor(swarmRead.membersWithSteps)
            : new Map<string, number>();
          const swarmLastBoardSeq =
            swarmRead && swarmRead.observation.messages.length > 0
              ? swarmRead.observation.messages[swarmRead.observation.messages.length - 1]!.seq
              : -1;
          const dormant = dormantSubagentCursors(subagents, subagentCursor);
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
            replayAnchors: extractReplayTurnAnchors(loaded.replay, rootSteps),
            spawns: replayToSpawns(loaded.replay, {
              rootSessionId: options.sessionId!,
              subagents,
              dormantSubagents: dormant,
              parentSettings: attachParentSettings,
              backgroundTasks,
              rootSteps,
            }),
            subagentCursor,
            rootStepCursor:
              backgroundTasks.highestStepIndex >= 0 ? backgroundTasks.highestStepIndex : undefined,
            announcedSubagents: new Set(subagents.map((sub) => sub.conversationId)),
            childStepsMap,
            subagentModels,
            dormant,
            swarm: swarmRead ? swarmObservationToWire(swarmRead.observation) : null,
            swarmAnchor,
            swarmObservation: swarmRead?.observation ?? null,
            swarmMemberCursor,
            swarmLastBoardSeq,
            swarmChildStepsMap,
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
      initialReplayAnchors = attached.replayAnchors;
      initialSubagentCursor = attached.subagentCursor;
      initialRootStepCursor = attached.rootStepCursor;
      initialAnnouncedSubagents = attached.announcedSubagents;
      initialChildStepsMap = attached.childStepsMap;
      initialSubagentModels = attached.subagentModels;
      initialDormantSubagents = attached.dormant;
      initialSwarm = attached.swarm;
      initialSwarmAnchor = attached.swarmAnchor;
      initialSwarmObservation = attached.swarmObservation;
      initialSwarmMemberCursor = attached.swarmMemberCursor;
      initialSwarmLastBoardSeq = attached.swarmLastBoardSeq;
      initialSwarmChildStepsMap = attached.swarmChildStepsMap;
    }

    const idleDrainLock = yield* Semaphore.make(1);
    const prewarmLock = yield* Semaphore.make(1);
    const pendingResponders = new Map<string, PendingAgyResponder>();
    const sideEvents = yield* Queue.unbounded<LiveSdkSourceEvent, Cause.Done>();
    const queuedCommands: LiveSdkSourceCommand[] = [];
    const updatesHandle = yield* FiberHandle.make<void, never>();
    const connectReady = yield* Deferred.make<void>();
    const initialSkillsDeferred = yield* Deferred.make<readonly Skill[]>();

    let attachConnUpdates: ((conn: AcpConnection) => Effect.Effect<void>) | null = null;
    let dispatchFollowUpPrompt: ((command: LiveSdkSourceCommand) => Effect.Effect<void>) | null =
      null;
    let failOutEvents: ((fault: ToolFault) => Effect.Effect<void>) | null = null;
    let runIdleDrain: (() => Effect.Effect<void>) | null = null;
    let brainWatcherPaused = false;
    let bufferedBrainEvents: Array<{
      readonly sessionId: string;
      readonly event: AgyBrainEvent;
    }> = [];
    let releaseBrainWatcherPause: ((replay: boolean) => Effect.Effect<void>) | null = null;
    let deferredPostRelaunchPrompt: LiveSdkSourceCommand | null = null;
    let resetAfterRewind:
      | ((nextSessionId: string | null, nextSpawns: readonly SpawnRecord[]) => Effect.Effect<void>)
      | null = null;
    let currentProcessStartedAtMs = Date.now();

    let currentSessionId: string | null = options.sessionId ?? null;
    let supportsFork = false;
    let trackedHistory: LiveSdkEntry[] = [...initialHistory];
    let trackedSpawns: SpawnRecord[] = [...initialSpawns];
    interface AgyTurnAnchor {
      readonly promptId: string;
      lastAgentMessageId: string | null;
      readonly historyStartIndex: number;
      readonly spawnCountBefore: number | null;
    }
    let turnAnchors: AgyTurnAnchor[] = initialReplayAnchors.flatMap((anchor) => {
      const historyStartIndex = initialHistory.findIndex(
        (entry) =>
          entry._tag === 'prompt' && entry.parentToolUseId === null && entry.id === anchor.promptId,
      );
      return historyStartIndex >= 0
        ? [
            {
              promptId: anchor.promptId,
              lastAgentMessageId: anchor.lastAgentMessageId,
              historyStartIndex,
              spawnCountBefore: null,
            },
          ]
        : [];
    });
    const filterSpawnsByHistory = (
      history: readonly LiveSdkEntry[],
      spawns: readonly SpawnRecord[],
    ): SpawnRecord[] => {
      if (history.length === 0) return [];
      const referencedIds = new Set<string>();
      for (const entry of history) {
        if (entry._tag === 'toolCall') referencedIds.add(entry.toolUseId);
        if (entry.parentToolUseId !== null) referencedIds.add(entry.parentToolUseId);
      }
      return spawns.filter((spawn) => referencedIds.has(spawn.id));
    };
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
    let swarmWorking = false;
    let hasSwarm = initialSwarm !== null;
    let swarmMemberNames: ReadonlyMap<string, string> =
      initialSwarmObservation?.memberNameByConversationId ?? new Map();
    const initialMode = parseAntigravityApprovalModeId(
      options.initialSettings?.options?.approvalMode,
    );
    let heldApprovalMode: AntigravityApprovalModeId | null = initialMode;
    let pendingPlan: PendingAgyPlan | null = null;
    let lastTurnText = '';
    let planFileWrittenPath: string | null = null;
    let nextPlanSeq = 0;

    let approvalModes = buildAntigravityApprovalModes();
    let capabilities: DriverCapabilities = {
      harness: 'antigravity',
      protocolLabel: 'Antigravity ACP',
      models: [],
      optionGroups: [buildAntigravityApprovalModeGroup(approvalModes)],
      plan: { supported: true, applies: 'now' },
      rewind: { conversation: false, files: false },
      compact: { supported: true, supportsInstructions: false },
      supportsSteer: true,
      supportsInterrupt: true,
      supportsImages: true,
      updatedAt: new Date().toISOString(),
    };

    let settings: SessionSettings = {
      model: options.initialSettings?.model ?? null,
      effort: options.initialSettings?.effort ?? null,
      options: initialMode !== null ? { approvalMode: initialMode } : {},
      effectiveOptions: initialMode === 'bypass' ? {} : { approvalMode: initialMode ?? 'ask' },
      pendingOptions: initialMode === 'bypass' ? { approvalMode: 'bypass' } : {},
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
        // Resolve newest-first so queued requests leave without promotion and the active head goes last.
        const snapshot = [...pendingResponders.values()].reverse();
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
          const interaction = mapAgyPermissionRequest(
            requestId,
            request.params,
            Date.now(),
            (convId) => swarmMemberNames.get(convId),
          );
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
        approvalModes = buildAntigravityApprovalModes(extracted.modes.available);
        capabilities = {
          ...capabilities,
          ...(extracted.models.length > 0 ? { models: extracted.models } : {}),
          optionGroups: [buildAntigravityApprovalModeGroup(approvalModes)],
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
              ? {
                  effectiveOptions: { ...settings.effectiveOptions, approvalMode: effective },
                  plan: false,
                  pendingPlan: null,
                }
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
      onInitialized: (init) =>
        Effect.sync(() => {
          supportsFork = init.sessionCapabilities.fork;
          capabilities = {
            ...capabilities,
            rewind: { conversation: supportsFork, files: false },
            updatedAt: new Date().toISOString(),
          };
        }),
      onConnectionAttached: (conn) =>
        Effect.sync(() => {
          currentProcessStartedAtMs = Date.now();
        }).pipe(Effect.andThen(attachConnUpdates !== null ? attachConnUpdates(conn) : Effect.void)),
      onFatalDisconnect: (fault) => (failOutEvents !== null ? failOutEvents(fault) : Effect.void),
    });

    yield* Effect.addFinalizer(() =>
      connManager.close().pipe(Effect.andThen(Queue.end(sideEvents)), Effect.asVoid),
    );

    const applySettingsToSession = (
      targetConn: AcpConnection,
      targetSessionId: string,
      targetSettings: SessionSettings,
      opts?: {
        readonly wantBypass?: boolean | undefined;
        readonly onlyIfDifferentFrom?: readonly unknown[] | undefined;
      },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const reported =
          opts?.onlyIfDifferentFrom && opts.onlyIfDifferentFrom.length > 0
            ? extractAgyConfigCapabilities(opts.onlyIfDifferentFrom)
            : null;
        const reportedMode =
          reported !== null
            ? antigravityModeFromNative(reported.currentModeId, connManager.isBypassLaunched())
            : null;

        if (
          targetSettings.model &&
          (reported === null || reported.currentModel !== targetSettings.model)
        ) {
          const nextOpts = yield* targetConn
            .setConfigOption({
              sessionId: targetSessionId,
              configId: 'model',
              value: targetSettings.model,
            })
            .pipe(
              Effect.catch((err) =>
                Effect.logWarning('Antigravity setConfigOption(model) failed').pipe(
                  Effect.annotateLogs({ sessionId: targetSessionId, error: String(err) }),
                  Effect.as([] as readonly unknown[]),
                ),
              ),
            );
          if (nextOpts.length > 0) yield* refreshCapabilitiesFromConfigOptions(nextOpts);
        }
        if (
          targetSettings.effort &&
          (reported === null || reported.currentEffort !== targetSettings.effort)
        ) {
          const nextOpts = yield* targetConn
            .setConfigOption({
              sessionId: targetSessionId,
              configId: 'thought_level',
              value: targetSettings.effort,
            })
            .pipe(
              Effect.catch((err) =>
                Effect.logWarning('Antigravity setConfigOption(thought_level) failed').pipe(
                  Effect.annotateLogs({ sessionId: targetSessionId, error: String(err) }),
                  Effect.as([] as readonly unknown[]),
                ),
              ),
            );
          if (nextOpts.length > 0) yield* refreshCapabilitiesFromConfigOptions(nextOpts);
        }
        if (targetSettings.plan) {
          if (reported === null || reportedMode !== 'plan') {
            const planRes = yield* targetConn
              .setConfigOption({
                sessionId: targetSessionId,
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
              yield* Effect.logWarning('Antigravity setConfigOption(mode=plan) failed').pipe(
                Effect.annotateLogs({
                  sessionId: targetSessionId,
                  error: String(planRes.failure),
                }),
              );
            }
          }
        } else {
          const targetMode = parseAntigravityApprovalModeId(targetSettings.options.approvalMode);
          if (targetMode !== null && targetMode !== 'bypass' && !connManager.isBypassLaunched()) {
            heldApprovalMode = targetMode;
            if (reported === null || reportedMode !== targetMode) {
              const modeRes = yield* targetConn
                .setConfigOption({
                  sessionId: targetSessionId,
                  configId: 'mode',
                  value: antigravityNativeMode(targetMode),
                })
                .pipe(Effect.result);
              if (modeRes._tag === 'Success') {
                if (modeRes.success.length > 0) {
                  yield* refreshCapabilitiesFromConfigOptions(modeRes.success);
                }
                const { approvalMode: _clearedPending, ...restPending } = settings.pendingOptions;
                settings = {
                  ...settings,
                  options: { ...settings.options, approvalMode: targetMode },
                  effectiveOptions: { ...settings.effectiveOptions, approvalMode: targetMode },
                  pendingOptions: restPending,
                };
              } else {
                yield* Effect.logWarning('Antigravity setConfigOption(mode) failed').pipe(
                  Effect.annotateLogs({
                    sessionId: targetSessionId,
                    error: String(modeRes.failure),
                  }),
                );
              }
            }
          } else if (opts?.wantBypass) {
            heldApprovalMode = 'bypass';
            const { approvalMode: _clearedPending, ...restPending } = settings.pendingOptions;
            settings = {
              ...settings,
              options: { ...settings.options, approvalMode: 'bypass' },
              effectiveOptions: { ...settings.effectiveOptions, approvalMode: 'bypass' },
              pendingOptions: restPending,
            };
          }
        }
      });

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
              effectiveOptions: { ...settings.effectiveOptions, approvalMode: effective },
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
            approvalModes = buildAntigravityApprovalModes(opened.success.modes.available);
            capabilities = {
              ...capabilities,
              optionGroups: [buildAntigravityApprovalModeGroup(approvalModes)],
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
          approvalModes,
          acpDefaultModel: settings.model,
          acpDefaultEffort: settings.effort,
          acpDefaultApprovalMode: parseAntigravityApprovalModeId(
            settings.effectiveOptions.approvalMode,
          ),
          fixedModel: options.initialSettings?.model ?? null,
          fixedEffort: options.initialSettings?.effort ?? null,
          fixedApprovalMode: parseAntigravityApprovalModeId(
            options.initialSettings?.options?.approvalMode,
          ),
        });
        settings = {
          ...settings,
          model: resolved.model,
          effort: resolved.effort,
          options:
            resolved.approvalMode !== null
              ? { ...settings.options, approvalMode: resolved.approvalMode }
              : settings.options,
          effectiveOptions:
            resolved.effectiveApprovalMode !== null
              ? { ...settings.effectiveOptions, approvalMode: resolved.effectiveApprovalMode }
              : settings.effectiveOptions,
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

          let wantBypass = initialSettings.options.approvalMode === 'bypass';
          let conn: AcpConnection;
          const existingConn = connManager.getConnection();
          if (existingConn !== null && connManager.isBypassLaunched() === wantBypass) {
            conn = existingConn;
          } else {
            const openAttempt = yield* connManager.openConnection(wantBypass).pipe(Effect.result);
            if (openAttempt._tag === 'Success') {
              conn = openAttempt.success;
            } else if (wantBypass) {
              // Fall back cleanly to non-bypass on initial Bypass launch failure and clear pending approvalMode
              wantBypass = false;
              conn = yield* connManager.openConnection(false);
              heldApprovalMode = 'ask';
              const { approvalMode: _clearedPending, ...restPending } = settings.pendingOptions;
              settings = {
                ...settings,
                options: { ...settings.options, approvalMode: 'ask' },
                effectiveOptions: { ...settings.effectiveOptions, approvalMode: 'ask' },
                pendingOptions: restPending,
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
            approvalModes = buildAntigravityApprovalModes(session.modes.available);
            capabilities = {
              ...capabilities,
              optionGroups: [buildAntigravityApprovalModeGroup(approvalModes)],
              updatedAt: new Date().toISOString(),
            };
          }

          // Apply staged initialSettings onto the newly opened session
          yield* applySettingsToSession(conn, session.sessionId, initialSettings, { wantBypass });
          yield* emitSideEvent({ _tag: 'SettingsChanged', settings, capabilities });

          const turnInputs = yield* Queue.unbounded<TurnInput>();
          const outEvents = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
          const brainHandle = yield* FiberHandle.make<void, never>();
          const graceHandle = yield* FiberHandle.make<void, never>();
          const wakeGraceHandle = yield* FiberHandle.make<void, never>();
          const silenceHandle = yield* FiberHandle.make<void, never>();
          const closedHandle = yield* FiberHandle.make<void, never>();

          const deliverBrainEvent = (
            targetSessionId: string,
            event: AgyBrainEvent,
          ): Effect.Effect<void> => {
            if (currentSessionId !== targetSessionId) return Effect.void;
            if (event._tag === 'SwarmSnapshot') {
              hasSwarm = event.observation !== null;
              swarmMemberNames = event.observation?.memberNameByConversationId ?? new Map();
            }
            return Queue.offer(turnInputs, {
              _tag: 'Brain',
              sessionId: targetSessionId,
              event,
            });
          };

          releaseBrainWatcherPause = (replay: boolean): Effect.Effect<void> =>
            Effect.gen(function* () {
              const pending = bufferedBrainEvents;
              bufferedBrainEvents = [];
              brainWatcherPaused = false;
              if (!replay) return;
              for (const item of pending) {
                yield* deliverBrainEvent(item.sessionId, item.event);
              }
            });

          const startBrainWatcher = (
            targetSessionId: string,
            cursors?: {
              readonly resumeAfter?: ReadonlyMap<string, number> | undefined;
              readonly rootResumeAfter?: number | undefined;
              readonly swarmResumeAfter?: ReadonlyMap<string, number> | undefined;
              readonly swarmLastBoardSeq?: number | undefined;
            },
          ): Effect.Effect<void> =>
            FiberHandle.run(
              brainHandle,
              watchAntigravityBrain(targetSessionId, {
                home: brainRoot,
                getProcessStartedAtMs: () => currentProcessStartedAtMs,
                ...(cursors?.resumeAfter !== undefined ? { resumeAfter: cursors.resumeAfter } : {}),
                ...(cursors?.rootResumeAfter !== undefined
                  ? { rootResumeAfter: cursors.rootResumeAfter }
                  : {}),
                ...(cursors?.swarmResumeAfter !== undefined
                  ? { swarmResumeAfter: cursors.swarmResumeAfter }
                  : {}),
                ...(cursors?.swarmLastBoardSeq !== undefined
                  ? { swarmLastBoardSeq: cursors.swarmLastBoardSeq }
                  : {}),
              }).pipe(
                Stream.runForEach((event) => {
                  if (brainWatcherPaused) {
                    bufferedBrainEvents.push({ sessionId: targetSessionId, event });
                    return Effect.void;
                  }
                  return deliverBrainEvent(targetSessionId, event);
                }),
                Effect.catch((err) =>
                  Effect.logWarning('Antigravity brain watcher stopped').pipe(
                    Effect.annotateLogs({ sessionId: targetSessionId, error: String(err) }),
                  ),
                ),
              ),
            );

          failOutEvents = (fault: ToolFault) => Queue.fail(outEvents, fault).pipe(Effect.asVoid);

          // Route live ACP updates into turnInputs & watch unexpected connection close;
          // re-attached automatically whenever Bypass relaunches `agy acp`.
          const subscribeConnection = (targetConn: AcpConnection): Effect.Effect<void> =>
            Effect.gen(function* () {
              prewarmTargetSessionId = null;
              onSessionUpdate = (n) =>
                Effect.gen(function* () {
                  if (currentSessionId === null || n.sessionId !== currentSessionId) return;
                  const u = n.update;
                  if (yield* applySessionMetaUpdate(u, true)) return;
                  if (
                    (u.kind === 'agent_message_chunk' || u.kind === 'agent_thought_chunk') &&
                    u.messageId !== undefined &&
                    turnAnchors.length > 0
                  ) {
                    turnAnchors[turnAnchors.length - 1]!.lastAgentMessageId = u.messageId;
                  }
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

          let activeCompactRun: { readonly startedAt: number; readonly parentStep: number } | null =
            null;
          let lastKnownMaxTokens: number | null = null;
          let pendingCompactionAfterUpdate: {
            readonly entry: CompactionEntry;
            readonly checkpointStepIndex: number;
          } | null = null;
          let autoCompactBaselineStep: number | null = null;
          const endedOnCompactionAtAttach =
            trackedHistory.length > 0 &&
            trackedHistory[trackedHistory.length - 1]?._tag === 'compaction';
          let suppressStaleAttachContext = endedOnCompactionAtAttach;

          const sendPromptOnConnection = (
            targetConn: AcpConnection,
            sessionId: string,
            command: LiveSdkPromptCommand,
            isCompact = false,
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
              let parentStepLookupFailed = false;
              const parentStep = yield* currentParentStepIndex(sessionId, { home: brainRoot }).pipe(
                Effect.catch((err) => {
                  parentStepLookupFailed = true;
                  return Effect.logWarning('Antigravity parent step index lookup failed').pipe(
                    Effect.annotateLogs({ sessionId, error: String(err) }),
                    Effect.as(-1),
                  );
                }),
              );
              if (isCompact) {
                activeCompactRun = { startedAt: Date.now(), parentStep };
              } else if (!turnBusy) {
                // Seed automatic-compaction detection from the current turn's `parentStep` (not
                // a monotonic session-wide counter), and skip detection if lookup failed or
                // returned -1 on a non-empty conversation.
                autoCompactBaselineStep =
                  parentStepLookupFailed || (parentStep < 0 && trackedHistory.length > 0)
                    ? null
                    : parentStep;
              }
              const beginRes = yield* targetConn
                .beginPrompt({ sessionId, text, ...(images.length > 0 ? { images } : {}) })
                .pipe(Effect.result);
              if (beginRes._tag === 'Failure') {
                if (isCompact) {
                  activeCompactRun = null;
                  yield* Effect.logWarning('Antigravity compact prompt rejected').pipe(
                    Effect.annotateLogs({ sessionId, error: String(beginRes.failure) }),
                  );
                  yield* emitSideEvent({ _tag: 'CompactionState', compacting: false });
                  yield* emitSideEvent({
                    _tag: 'Notice',
                    tone: 'warn',
                    code: COMPACTION_NOTICE_CODES.failed,
                    text: '',
                    at: Date.now(),
                  });
                  yield* emitSideEvent({ _tag: 'Settled' });
                  return;
                }
                if (beginRes.failure instanceof AcpRpcFailure) {
                  return yield* new ToolFault({ reason: 'AntigravityPromptRejected' });
                }
                return yield* new ToolFault({ reason: 'AntigravityPromptFailed' });
              }

              if (!isCompact) {
                suppressStaleAttachContext = false;
                if (!turnBusy) {
                  turnAnchors.push({
                    promptId: command.id,
                    lastAgentMessageId: null,
                    historyStartIndex: trackedHistory.length,
                    spawnCountBefore: trackedSpawns.length,
                  });
                }
                trackedHistory.push({
                  _tag: 'prompt',
                  id: command.id,
                  parentToolUseId: null,
                  isMeta: false,
                  text: command.prompt,
                  ...(command.modifiers.length > 0 ? { modifiers: command.modifiers } : {}),
                  ...(command.attachments.length > 0 ? { attachments: command.attachments } : {}),
                  ...(command.delivery !== 'send' ? { delivery: command.delivery } : {}),
                });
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
                    let effectiveStopReason = res.stopReason;
                    if (isCompact) {
                      const run = activeCompactRun;
                      yield* emitSideEvent({ _tag: 'CompactionState', compacting: false });
                      if (res.stopReason === 'cancelled') {
                        activeCompactRun = null;
                        yield* emitSideEvent({
                          _tag: 'Notice',
                          tone: 'info',
                          code: COMPACTION_NOTICE_CODES.interrupted,
                          text: '',
                          at: Date.now(),
                        });
                      } else {
                        const steps = yield* readAgyTranscript({
                          conversation: sessionId,
                          home: brainRoot,
                          annotations: { harness: 'antigravity', phase: 'compact' },
                        }).pipe(Effect.catch(() => Effect.succeed([])));
                        const newCheckpoints = steps.filter(
                          (step) =>
                            step.type === 'CHECKPOINT' &&
                            step.status === 'DONE' &&
                            step.stepIndex !== null &&
                            step.stepIndex > (run?.parentStep ?? -1),
                        );
                        const cp = newCheckpoints[newCheckpoints.length - 1];
                        if (cp !== undefined && cp.stepIndex !== null) {
                          suppressStaleAttachContext = true;
                          activeCompactRun = null;
                          const nowMs = Date.now();
                          const beforeTokens = (cp.inputTokens ?? 0) + (cp.cacheReadTokens ?? 0);
                          const entry: CompactionEntry = {
                            _tag: 'compaction',
                            parentToolUseId: null,
                            id: `checkpoint-${cp.stepIndex}`,
                            trigger: 'manual',
                            before:
                              beforeTokens > 0
                                ? { tokens: beforeTokens, estimated: false, groups: null }
                                : null,
                            after: null,
                            durationMs: run !== null ? Math.max(0, nowMs - run.startedAt) : null,
                            instructions: null,
                            completedAt: nowMs,
                          };
                          trackedHistory.push(entry);
                          pendingCompactionAfterUpdate = {
                            entry,
                            checkpointStepIndex: cp.stepIndex,
                          };
                          yield* emitSideEvent({ _tag: 'Entry', entry });
                          if (lastKnownMaxTokens !== null && lastKnownMaxTokens > 0) {
                            yield* emitSideEvent({
                              _tag: 'ContextUpdated',
                              context: {
                                usedTokens: null,
                                estimated: false,
                                maxTokens: lastKnownMaxTokens,
                                percentage: null,
                                groups: null,
                                autoCompactAtTokens: null,
                                mayCompactSooner: true,
                                inputTokens: null,
                                cachedTokens: null,
                                outputTokens: null,
                              },
                              sessionCostUsd: null,
                              cacheHitRate: null,
                            });
                          }
                        } else {
                          activeCompactRun = null;
                          effectiveStopReason = 'AntigravityCompactionFailed';
                          yield* emitSideEvent({
                            _tag: 'Notice',
                            tone: 'warn',
                            code: COMPACTION_NOTICE_CODES.failed,
                            text: '',
                            at: Date.now(),
                          });
                        }
                      }
                    }
                    yield* Queue.offer(turnInputs, {
                      _tag: 'PromptAnswered',
                      stopReason: effectiveStopReason,
                    });
                  }),
                ),
                Effect.catch((err) =>
                  Effect.gen(function* () {
                    if (connManager.isRelaunching() || connManager.getConnection() !== targetConn) {
                      return;
                    }
                    if (isCompact) {
                      activeCompactRun = null;
                      yield* Effect.logWarning('Antigravity compaction failed').pipe(
                        Effect.annotateLogs({ sessionId, error: String(err) }),
                      );
                      yield* emitSideEvent({ _tag: 'CompactionState', compacting: false });
                      yield* emitSideEvent({
                        _tag: 'Notice',
                        tone: 'warn',
                        code: COMPACTION_NOTICE_CODES.failed,
                        text: '',
                        at: Date.now(),
                      });
                      yield* Queue.offer(turnInputs, {
                        _tag: 'PromptAnswered',
                        stopReason: 'AntigravityCompactionFailed',
                      });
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
              if (!activeConn) {
                if (connManager.isRelaunching()) {
                  queuedCommands.push(command);
                  return;
                }
                yield* handlePromptCommandError(
                  new ToolFault({ reason: 'AntigravityDisconnected' }),
                );
                return;
              }
              if (currentSessionId === null) {
                // After a turn-1 rewind reset, lazily start a fresh native session on the next prompt.
                const freshRes = yield* activeConn
                  .newSession({ cwd: resolvedCwd })
                  .pipe(Effect.result);
                if (freshRes._tag === 'Failure') {
                  yield* handlePromptCommandError(new ToolFault({ reason: 'AntigravityStartup' }));
                  return;
                }
                const fresh = freshRes.success;
                const desiredSettings = settings;
                connManager.setOpenedSession(fresh);
                currentSessionId = fresh.sessionId;
                if (fresh.configOptions && fresh.configOptions.length > 0) {
                  yield* refreshCapabilitiesFromConfigOptions(fresh.configOptions);
                }
                yield* applySettingsToSession(activeConn, fresh.sessionId, desiredSettings, {
                  onlyIfDifferentFrom: fresh.configOptions,
                });
                yield* emitSideEvent({ _tag: 'SettingsChanged', settings, capabilities });
                if (resetAfterRewind !== null) {
                  yield* resetAfterRewind(fresh.sessionId, []);
                }
                yield* emitSideEvent({ _tag: 'SessionStarted', sessionId: fresh.sessionId });
              }
              const isCompact = command.kind === 'compact';
              const promptCommand: LiveSdkPromptCommand = isCompact
                ? {
                    id: command.id,
                    prompt: '/compact',
                    modifiers: [],
                    attachments: [],
                    delivery: 'send',
                  }
                : command;
              yield* sendPromptOnConnection(
                activeConn,
                currentSessionId,
                promptCommand,
                isCompact,
              ).pipe(Effect.catch(handlePromptCommandError));
            });

          dispatchFollowUpPrompt = dispatchCommand;

          // Serialized, decoupled idle drain: runs deferred Bypass relaunch when idle and swarm quiet,
          // then drains queued prompts whenever chat is idle (never gating prompt queue on swarmWorking).
          const maybeRunDeferredIdleWork = (): Effect.Effect<void> =>
            idleDrainLock.withPermits(1)(
              Effect.gen(function* () {
                if (turnBusy || pendingResponders.size > 0 || pendingPlan !== null) {
                  return;
                }

                const pendingMode = parseAntigravityApprovalModeId(
                  settings.pendingOptions.approvalMode,
                );
                if (pendingMode !== null && !swarmWorking) {
                  const relaunchRes = yield* connManager
                    .performBypassRelaunch(pendingMode === 'bypass', pendingMode)
                    .pipe(Effect.result);
                  if (relaunchRes._tag === 'Failure') {
                    yield* Effect.logWarning('Deferred Antigravity Bypass relaunch failed').pipe(
                      Effect.annotateLogs({
                        sessionId: currentSessionId,
                        target: pendingMode,
                        reason: relaunchRes.failure.reason,
                      }),
                    );
                    if (deferredPostRelaunchPrompt !== null) {
                      deferredPostRelaunchPrompt = null;
                      yield* emitSideEvent({
                        _tag: 'Notice',
                        tone: 'warn',
                        code: 'plan_build_not_started',
                        text: 'Approved plan build did not start because switching approval mode failed.',
                        at: Date.now(),
                      });
                    }
                  } else if (deferredPostRelaunchPrompt !== null) {
                    const buildPrompt = deferredPostRelaunchPrompt;
                    deferredPostRelaunchPrompt = null;
                    yield* dispatchCommand(buildPrompt);
                    return;
                  }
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
                  const nextToRun: LiveSdkSourceCommand =
                    nextCmd.kind === 'compact' ? nextCmd : { ...nextCmd, delivery: 'send' };
                  yield* dispatchCommand(nextToRun);
                }
              }),
            );

          runIdleDrain = maybeRunDeferredIdleWork;

          // Watch brain/ for subagents, swarm and background command events (skipping steps already attached)
          yield* startBrainWatcher(session.sessionId, {
            resumeAfter: initialSubagentCursor,
            rootResumeAfter: initialRootStepCursor,
            swarmResumeAfter: initialSwarmMemberCursor,
            swarmLastBoardSeq: initialSwarmLastBoardSeq,
          });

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
            swarmAnchorToolUseId: initialSwarmAnchor,
            initialSwarmObservation,
            swarmChildSteps: initialSwarmChildStepsMap,
          });
          resetAfterRewind = (nextSessionId, nextSpawns) =>
            Effect.gen(function* () {
              yield* FiberHandle.clear(graceHandle);
              yield* FiberHandle.clear(wakeGraceHandle);
              yield* FiberHandle.clear(silenceHandle);
              swarmWorking = false;
              hasSwarm = false;
              swarmMemberNames = new Map();
              deferredPostRelaunchPrompt = null;
              activeCompactRun = null;
              pendingCompactionAfterUpdate = null;
              suppressStaleAttachContext = false;
              autoCompactBaselineStep = null;
              // Clear any stale `SwarmUpdated` already sitting in `outEvents` from before rewind.
              yield* Queue.offer(outEvents, { _tag: 'SwarmUpdated', swarm: null });
              if (releaseBrainWatcherPause !== null) {
                yield* releaseBrainWatcherPause(false);
              } else {
                bufferedBrainEvents = [];
                brainWatcherPaused = false;
              }
              if (nextSessionId === null) {
                trackerState = initialTurnState({
                  rootSessionId: '',
                  timing,
                  initialSpawns: nextSpawns,
                  parentSettings: { model: settings.model, effort: settings.effort },
                  settled: true,
                });
                yield* FiberHandle.clear(brainHandle);
              } else {
                const [subagents, backgroundTasks] = yield* Effect.all([
                  readAntigravitySubagents(nextSessionId, { home: brainRoot }).pipe(
                    Effect.catch((err) =>
                      Effect.logWarning('Antigravity post-rewind subagent cursor read failed').pipe(
                        Effect.annotateLogs({ sessionId: nextSessionId, error: String(err) }),
                        Effect.as(
                          [] as Awaited<
                            Effect.Success<ReturnType<typeof readAntigravitySubagents>>
                          >,
                        ),
                      ),
                    ),
                  ),
                  readBackgroundTaskRecords(nextSessionId, { home: brainRoot }).pipe(
                    Effect.catch((err) =>
                      Effect.logWarning(
                        'Antigravity post-rewind background task cursor read failed',
                      ).pipe(
                        Effect.annotateLogs({ sessionId: nextSessionId, error: String(err) }),
                        Effect.as(null),
                      ),
                    ),
                  ),
                ]);
                const cursor = subagentStepCursor(subagents);
                const dormant = dormantSubagentCursors(subagents, cursor);
                trackerState = initialTurnState({
                  rootSessionId: nextSessionId,
                  timing,
                  initialSpawns: nextSpawns,
                  dormantSubagents: dormant,
                  parentSettings: { model: settings.model, effort: settings.effort },
                  settled: true,
                });
                yield* startBrainWatcher(nextSessionId, {
                  resumeAfter: cursor,
                  rootResumeAfter:
                    backgroundTasks !== null && backgroundTasks.highestStepIndex >= 0
                      ? backgroundTasks.highestStepIndex
                      : undefined,
                });
              }
            });

          const runCommand = (cmd: TurnCommand): Effect.Effect<void> => {
            switch (cmd._tag) {
              case 'CheckUpstream': {
                const targetId = currentSessionId;
                return Effect.sleep(`${cmd.delayMs} millis`).pipe(
                  Effect.andThen(
                    targetId === null
                      ? Effect.succeed(null)
                      : readParentErrorAfterStep(targetId, cmd.afterStep, {
                          home: brainRoot,
                        }).pipe(
                          Effect.catch((err) =>
                            Effect.logWarning('Antigravity upstream error check failed').pipe(
                              Effect.annotateLogs({ sessionId: targetId, error: String(err) }),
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
              }
              case 'StartGrace': {
                const targetId = currentSessionId;
                return FiberHandle.run(
                  graceHandle,
                  Effect.sleep(`${cmd.delayMs} millis`).pipe(
                    Effect.andThen(
                      targetId === null
                        ? Effect.succeed([false, [] as readonly string[]] as [
                            boolean,
                            readonly string[],
                          ])
                        : Effect.all([
                            hasPendingHighPriorityWake(targetId, { home: brainRoot }).pipe(
                              Effect.catch((err) =>
                                Effect.logWarning('Antigravity grace wake check failed').pipe(
                                  Effect.annotateLogs({
                                    sessionId: targetId,
                                    error: String(err),
                                  }),
                                  Effect.as(false),
                                ),
                              ),
                            ),
                            readAntigravitySubagentStates(targetId, { home: brainRoot }).pipe(
                              Effect.map((list) =>
                                list
                                  .filter((s) => s.status === 'running')
                                  .map((s) => s.conversationId),
                              ),
                              Effect.catch((err) =>
                                Effect.logWarning(
                                  'Antigravity grace subagent state read failed',
                                ).pipe(
                                  Effect.annotateLogs({
                                    sessionId: targetId,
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
              }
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
              case 'StartWakeGrace':
                return FiberHandle.run(
                  wakeGraceHandle,
                  Effect.sleep(`${cmd.delayMs} millis`).pipe(
                    Effect.andThen(
                      Queue.offer(turnInputs, {
                        _tag: 'WakeGraceElapsed',
                        wakeGrace: cmd.wakeGrace,
                      }),
                    ),
                    Effect.asVoid,
                  ),
                );
              case 'CancelWakeGrace':
                return FiberHandle.clear(wakeGraceHandle);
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
                    output._tag === 'CancelSilence' ||
                    output._tag === 'StartWakeGrace' ||
                    output._tag === 'CancelWakeGrace'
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

                  if (output._tag === 'Entry') {
                    trackedHistory.push(output.entry);
                  } else if (output._tag === 'SpawnUpserted') {
                    const existingIdx = trackedSpawns.findIndex((s) => s.id === output.spawn.id);
                    if (existingIdx >= 0) {
                      trackedSpawns[existingIdx] = output.spawn;
                    } else {
                      trackedSpawns.push(output.spawn);
                    }
                  }

                  if (output._tag === 'ContextUpdated') {
                    lastKnownMaxTokens = output.context.maxTokens;
                    if (activeCompactRun !== null || suppressStaleAttachContext) {
                      yield* Queue.offer(outEvents, {
                        ...output,
                        context: {
                          ...output.context,
                          usedTokens: null,
                          percentage: null,
                        },
                      });
                      continue;
                    }
                    // Automatic Antigravity compaction: agy writes a `CHECKPOINT` step and emits
                    // a mid-turn `usage_update` (with the summarising request's stale token count)
                    // before streaming `agent_message_chunk`. Detect it here so the live entry
                    // lands before the reply and the stale size is suppressed.
                    if (turnBusy && currentSessionId !== null && autoCompactBaselineStep !== null) {
                      const baselineStep = autoCompactBaselineStep;
                      const findNewCheckpoint = () =>
                        readAgyTranscript({
                          conversation: currentSessionId!,
                          home: brainRoot,
                          annotations: { harness: 'antigravity', phase: 'auto-compact' },
                        }).pipe(
                          Effect.catch(() => Effect.succeed([])),
                          Effect.map((steps) => {
                            const found = steps.filter(
                              (s) =>
                                s.type === 'CHECKPOINT' &&
                                s.status === 'DONE' &&
                                s.stepIndex !== null &&
                                s.stepIndex > baselineStep,
                            );
                            return found[found.length - 1] ?? null;
                          }),
                        );
                      let autoCp = yield* findNewCheckpoint();
                      if (autoCp === null && lastTurnText === '') {
                        yield* Effect.sleep('30 millis');
                        autoCp = yield* findNewCheckpoint();
                      }
                      if (autoCp !== null && autoCp.stepIndex !== null) {
                        autoCompactBaselineStep = autoCp.stepIndex;
                        const beforeTokens =
                          (autoCp.inputTokens ?? 0) + (autoCp.cacheReadTokens ?? 0);
                        const autoEntry: CompactionEntry = {
                          _tag: 'compaction',
                          parentToolUseId: null,
                          id: `checkpoint-${autoCp.stepIndex}`,
                          trigger: 'auto',
                          before:
                            beforeTokens > 0
                              ? { tokens: beforeTokens, estimated: false, groups: null }
                              : null,
                          after: null,
                          durationMs: null,
                          instructions: null,
                          completedAt: autoCp.createdAt ?? Date.now(),
                        };
                        trackedHistory.push(autoEntry);
                        pendingCompactionAfterUpdate = {
                          entry: autoEntry,
                          checkpointStepIndex: autoCp.stepIndex,
                        };
                        yield* Queue.offer(outEvents, { _tag: 'Entry', entry: autoEntry });
                        yield* Queue.offer(outEvents, {
                          ...output,
                          context: {
                            ...output.context,
                            usedTokens: null,
                            percentage: null,
                          },
                        });
                        continue;
                      }
                    }
                    yield* Queue.offer(outEvents, output);
                    if (
                      pendingCompactionAfterUpdate !== null &&
                      output.context.usedTokens !== null
                    ) {
                      const pending = pendingCompactionAfterUpdate;
                      pendingCompactionAfterUpdate = null;
                      // Match restored history's `input_tokens + cache_read_tokens` basis on the
                      // next `PLANNER_RESPONSE` step (marked estimated, since it includes the next prompt).
                      let afterTokens = output.context.usedTokens;
                      if (currentSessionId !== null) {
                        const steps = yield* readAgyTranscript({
                          conversation: currentSessionId,
                          home: brainRoot,
                          annotations: { harness: 'antigravity', phase: 'compact-after' },
                        }).pipe(Effect.catch(() => Effect.succeed([])));
                        for (const step of steps) {
                          if (
                            step.stepIndex === null ||
                            step.stepIndex <= pending.checkpointStepIndex
                          ) {
                            continue;
                          }
                          if (step.type === 'CHECKPOINT' && step.status === 'DONE') break;
                          if (step.type !== 'PLANNER_RESPONSE') continue;
                          const total = (step.inputTokens ?? 0) + (step.cacheReadTokens ?? 0);
                          if (total > 0) {
                            afterTokens = total;
                            break;
                          }
                        }
                      }
                      const updatedEntry: CompactionEntry = {
                        ...pending.entry,
                        after: {
                          tokens: afterTokens,
                          estimated: true,
                          groups: null,
                        },
                      };
                      const trackedIdx = trackedHistory.findIndex(
                        (e) => e._tag === 'compaction' && e.id === updatedEntry.id,
                      );
                      if (trackedIdx >= 0) {
                        trackedHistory[trackedIdx] = updatedEntry;
                      }
                      yield* Queue.offer(outEvents, {
                        _tag: 'CompactionUpdated',
                        compaction: updatedEntry,
                      });
                    }
                    continue;
                  }

                  yield* Queue.offer(outEvents, output);

                  if (output._tag === 'SwarmUpdated') {
                    const wasWorking = swarmWorking;
                    hasSwarm = output.swarm !== null;
                    swarmWorking = output.swarm?.working ?? false;
                    if (wasWorking && !swarmWorking) {
                      yield* maybeRunDeferredIdleWork();
                    }
                  }

                  if (output._tag === 'Settled') {
                    turnBusy = false;

                    // Capture 2: Plan-mode turn ended -> read implementation_plan.md (fallback to final text)
                    if (
                      settings.plan &&
                      (planFileWrittenPath !== null || lastTurnText.trim().length > 0)
                    ) {
                      let markdown = '';
                      const defaultPlanPath =
                        currentSessionId !== null
                          ? join(
                              brainRoot,
                              '.gemini',
                              'antigravity-cli',
                              'brain',
                              currentSessionId,
                              'implementation_plan.md',
                            )
                          : null;
                      const candidatePath = planFileWrittenPath ?? defaultPlanPath;
                      if (candidatePath !== null && existsSync(candidatePath)) {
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
                            buildModes: [...antigravityBuildModes(heldApprovalMode, approvalModes)],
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

          yield* Deferred.succeed(connectReady, undefined);
          return Stream.concat(
            started,
            Stream.merge(Stream.fromQueue(outEvents), Stream.fromQueue(sideEvents)),
          );
        }),
      );

    const respondToPrompt = (
      requestId: string,
      response: DriverInteractionResponse,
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
            const buildMode = parseAntigravityApprovalModeId(response.buildMode);
            if (buildMode === null) {
              return yield* new ToolFault({
                reason: `InvalidInteractionResponse: Unknown build mode '${response.buildMode}'.`,
              });
            }
            const needsRelaunch =
              (buildMode === 'bypass' && !bypassNow) || (buildMode !== 'bypass' && bypassNow);
            let deferBuildUntilRelaunch = false;
            if (needsRelaunch && swarmWorking) {
              // Hold the Bypass relaunch until the working swarm goes quiet so we don't kill running agents.
              // When leaving Bypass, also defer the build prompt until the non-Bypass relaunch completes so
              // the build never runs without permission prompts.
              if (buildMode !== 'bypass' && bypassNow) {
                deferBuildUntilRelaunch = true;
              }
              if (activeConn && currentSessionId) {
                const fallbackMode =
                  !bypassNow && heldApprovalMode && heldApprovalMode !== 'bypass'
                    ? antigravityNativeMode(heldApprovalMode)
                    : 'default';
                const nextOpts = yield* activeConn
                  .setConfigOption({
                    sessionId: currentSessionId,
                    configId: 'mode',
                    value: fallbackMode,
                  })
                  .pipe(
                    Effect.mapError(() => new ToolFault({ reason: 'AntigravitySetModeFailed' })),
                  );
                if (nextOpts.length > 0) {
                  yield* refreshCapabilitiesFromConfigOptions(nextOpts);
                }
              }
              settings = {
                ...settings,
                options: { ...settings.options, approvalMode: buildMode },
                pendingOptions: { ...settings.pendingOptions, approvalMode: buildMode },
                plan: false,
                pendingPlan: null,
              };
              yield* emitSideEvent({ _tag: 'SettingsChanged', settings });
            } else if (buildMode === 'bypass' && !bypassNow) {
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
              const { approvalMode: _clearedPending, ...restPending } = settings.pendingOptions;
              settings = {
                ...settings,
                options: { ...settings.options, approvalMode: 'bypass' },
                effectiveOptions: { ...settings.effectiveOptions, approvalMode: 'bypass' },
                pendingOptions: restPending,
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
              const { approvalMode: _clearedPending, ...restPending } = settings.pendingOptions;
              settings = {
                ...settings,
                options: { ...settings.options, approvalMode: nonBypassMode },
                effectiveOptions: { ...settings.effectiveOptions, approvalMode: nonBypassMode },
                pendingOptions: restPending,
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
            const buildPrompt: LiveSdkSourceCommand = {
              id: `plan-build-${Date.now()}`,
              prompt: 'Proceed with implementing the approved plan.',
              modifiers: [],
              attachments: [],
              delivery: 'send',
            };
            if (deferBuildUntilRelaunch) {
              deferredPostRelaunchPrompt = buildPrompt;
            } else if (dispatchFollowUpPrompt) {
              yield* dispatchFollowUpPrompt(buildPrompt);
            }
            if (runIdleDrain) yield* runIdleDrain();
          }
          return;
        }

        if (response.kind === 'plan') {
          return yield* new ToolFault({ reason: 'InvalidInteractionResponse' });
        }
      });

    const revisePlan = (
      requestId: string,
      feedback: LiveSdkPromptCommand,
    ): Effect.Effect<PlanRevisionOutcome, ToolFault> =>
      Effect.gen(function* () {
        if (pendingPlan?.requestId !== requestId || dispatchFollowUpPrompt === null) {
          return yield* new ToolFault({ reason: 'InteractionNotFound' });
        }
        pendingPlan = null;
        yield* emitSideEvent({
          _tag: 'InteractionResolved',
          requestId,
          kind: 'plan',
          outcome: 'revised',
          summary: feedback.prompt,
        });
        yield* dispatchFollowUpPrompt(feedback);
        return 'opened_turn' as const;
      });

    /**
     * Finds the turn a rewind target opened and where agy can cut for it. The cut may drop more than the target, so
     * preview and rewind share this and the preview reports it.
     */
    const locateRewind = (
      targetPromptId: string,
    ): Effect.Effect<
      {
        readonly cut: Exclude<AgyRewindCut, { readonly _tag: 'NoForkPoint' }>;
        readonly targetTurn: number;
      },
      RewindRefusedError
    > =>
      Effect.gen(function* () {
        const targetTurn = turnAnchors.findIndex((anchor) => anchor.promptId === targetPromptId);
        if (targetTurn < 0) {
          return yield* new RewindRefusedError({
            reason: 'invalid_target',
            diagnostic: `Prompt ${targetPromptId} is not an eligible Antigravity turn opener.`,
          });
        }
        const resolve = (steps: Parameters<typeof resolveAgyRewindCut>[0]['steps']) =>
          resolveAgyRewindCut({ turns: turnAnchors, history: trackedHistory, targetTurn, steps });
        let cut = resolve([]);
        if (cut._tag === 'NoForkPoint' && currentSessionId !== null) {
          cut = resolve(
            yield* readAgyTranscript({
              conversation: currentSessionId,
              home: brainRoot,
              annotations: { harness: 'antigravity', phase: 'rewind' },
            }),
          );
        }
        if (cut._tag === 'NoForkPoint') {
          return yield* new RewindRefusedError({
            reason: 'legacy_history',
            diagnostic: 'Preceding turn has no Antigravity step to fork after.',
          });
        }
        return { cut, targetTurn };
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

    const cancelRootSession = Effect.gen(function* () {
      yield* abortPendingResponders();
      const activeConn = connManager.getConnection();
      if (!activeConn || !currentSessionId) return;
      yield* activeConn.cancel(currentSessionId);
    });

    /** Unlike an interrupt, a Stop that reached no agy says so: its agents may still be running. */
    const stopSwarm = Effect.gen(function* () {
      const reachable = connManager.getConnection() !== null && currentSessionId !== null;
      yield* cancelRootSession;
      if (!reachable) return yield* new ToolFault({ reason: 'AntigravityNotConnected' });
    });

    return {
      initialSessionId: options.sessionId ?? null,
      initialHistory,
      initialSpawns,
      initialSwarm,
      handshake,
      skillRefresh: 'push',
      discoverSkills,
      connect,
      ready: Deferred.await(connectReady),
      interrupt: cancelRootSession,
      stopSwarm,
      respondToPrompt,
      revisePlan,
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
      setOption: (key, id) =>
        Effect.gen(function* () {
          if (key !== 'approvalMode') {
            return yield* new ToolFault({ reason: 'OptionUnavailable' });
          }
          const modeId = parseAntigravityApprovalModeId(id);
          if (modeId === null) {
            return yield* new ToolFault({ reason: 'OptionUnavailable' });
          }
          const bypassNow = connManager.isBypassLaunched();
          const needsRelaunch =
            (modeId === 'bypass' && !bypassNow) || (modeId !== 'bypass' && bypassNow);
          if (needsRelaunch) {
            if (turnBusy || swarmWorking || pendingResponders.size > 0 || pendingPlan !== null) {
              settings = {
                ...settings,
                options: { ...settings.options, approvalMode: modeId },
                pendingOptions: { ...settings.pendingOptions, approvalMode: modeId },
              };
              return { settings };
            }
            yield* connManager.performBypassRelaunch(modeId === 'bypass', modeId);
            // Drain any prompts queued while the immediate idle relaunch was running
            if (runIdleDrain) yield* runIdleDrain();
            return { settings, capabilities };
          }
          if (settings.plan) {
            heldApprovalMode = modeId;
            settings = {
              ...settings,
              options: { ...settings.options, approvalMode: modeId },
            };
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
          const { approvalMode: _clearedPending, ...restPending } = settings.pendingOptions;
          settings = {
            ...settings,
            options: { ...settings.options, approvalMode: modeId },
            effectiveOptions: { ...settings.effectiveOptions, approvalMode: modeId },
            pendingOptions: restPending,
          };
          // If the user switched back to Bypass while a leave-Bypass plan build was held,
          // release the held build once in the Bypass mode they just explicitly chose.
          if (modeId === 'bypass' && deferredPostRelaunchPrompt !== null) {
            const buildPrompt = deferredPostRelaunchPrompt;
            deferredPostRelaunchPrompt = null;
            if (dispatchFollowUpPrompt) {
              yield* dispatchFollowUpPrompt(buildPrompt);
            }
          }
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
      previewRewind: (targetPromptId): Effect.Effect<RewindSourcePreview, RewindRefusedError> =>
        Effect.gen(function* () {
          if (!supportsFork) {
            return yield* new RewindRefusedError({
              reason: 'unsupported',
              diagnostic: 'Antigravity ACP server does not advertise session/fork.',
            });
          }
          if (turnBusy || swarmWorking || pendingResponders.size > 0 || pendingPlan !== null) {
            return yield* new RewindRefusedError({
              reason: 'busy',
              diagnostic: 'Antigravity session is busy.',
            });
          }
          const { cut, targetTurn } = yield* locateRewind(targetPromptId);
          const alsoRemoved = trackedHistory.slice(
            turnAnchors[cut.firstRemovedTurn]!.historyStartIndex,
            turnAnchors[targetTurn]!.historyStartIndex,
          );
          return {
            canRewind: true,
            alsoRemovedPromptIds: alsoRemoved.flatMap((entry) =>
              entry._tag === 'prompt' && entry.id !== undefined ? [entry.id] : [],
            ),
            filesStatus: 'unsupported',
            files: null,
          };
        }),
      rewind: ({
        targetPromptId,
        revertFiles,
      }: RewindSessionInput): Effect.Effect<RewindSourceResult, RewindRefusedError | ToolFault> =>
        Effect.gen(function* () {
          if (!supportsFork) {
            return yield* new RewindRefusedError({
              reason: 'unsupported',
              diagnostic: 'Antigravity ACP server does not advertise session/fork.',
            });
          }
          if (revertFiles) {
            return yield* new RewindRefusedError({
              reason: 'files_unsupported',
              diagnostic: 'Antigravity session/fork only rewinds conversation history.',
            });
          }
          if (turnBusy || swarmWorking || pendingResponders.size > 0 || pendingPlan !== null) {
            return yield* new RewindRefusedError({
              reason: 'busy',
              diagnostic: 'Antigravity session is busy.',
            });
          }
          const { cut } = yield* locateRewind(targetPromptId);

          if (cut._tag === 'Reset') {
            // Pause & buffer the old watcher BEFORE cancelling; always release on failure/interruption.
            brainWatcherPaused = true;
            yield* Effect.gen(function* () {
              if (hasSwarm) {
                const prevConn = connManager.getConnection();
                const prevId = currentSessionId;
                if (prevConn && prevId) {
                  yield* prevConn.cancel(prevId).pipe(Effect.ignore);
                }
              }
            }).pipe(
              Effect.onExit((exit) =>
                Exit.isSuccess(exit)
                  ? Effect.void
                  : releaseBrainWatcherPause !== null
                    ? releaseBrainWatcherPause(true)
                    : Effect.sync(() => {
                        bufferedBrainEvents = [];
                        brainWatcherPaused = false;
                      }),
              ),
            );
            currentSessionId = null;
            connManager.setOpenedSession(null);
            queuedCommands.length = 0;
            pendingPlan = null;
            lastTurnText = '';
            planFileWrittenPath = null;
            turnAnchors = [];
            trackedHistory = [];
            trackedSpawns = [];
            if (resetAfterRewind !== null) {
              yield* resetAfterRewind(null, []);
            } else {
              bufferedBrainEvents = [];
              brainWatcherPaused = false;
            }
            return {
              sessionId: null,
              history: [],
              spawns: [],
              swarm: null,
              filesReverted: 0,
            };
          }

          const activeConn = connManager.getConnection();
          if (!activeConn || !currentSessionId) {
            return yield* new RewindRefusedError({
              reason: connManager.isRelaunching() ? 'busy' : 'invalid_target',
              diagnostic: connManager.isRelaunching()
                ? 'Antigravity session is relaunching.'
                : 'Antigravity session is not connected.',
            });
          }
          const oldSessionId = currentSessionId;
          // Pause & buffer watcher events before cancelling; replay them on refusal OR interruption.
          brainWatcherPaused = true;
          const forked = yield* Effect.gen(function* () {
            if (hasSwarm) {
              yield* activeConn.cancel(oldSessionId).pipe(Effect.ignore);
            }
            return yield* activeConn.forkSession({
              sessionId: oldSessionId,
              cwd: resolvedCwd,
              messageId: cut.messageId,
            });
          }).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit)
                ? Effect.void
                : releaseBrainWatcherPause !== null
                  ? releaseBrainWatcherPause(true)
                  : Effect.sync(() => {
                      bufferedBrainEvents = [];
                      brainWatcherPaused = false;
                    }),
            ),
            Effect.mapError((error): RewindRefusedError | ToolFault => {
              if (error instanceof AcpSessionNotFound) {
                return new RewindRefusedError({
                  reason: 'invalid_target',
                  diagnostic: `Antigravity session ${currentSessionId} was not found.`,
                });
              }
              if (error instanceof AcpRpcFailure) {
                return new RewindRefusedError({
                  reason: error.code === -32602 ? 'invalid_target' : 'provider_failed',
                  diagnostic: `Antigravity session/fork rejected (code ${error.code}).`,
                });
              }
              return new ToolFault({ reason: 'AntigravityRewindOutcomeUnknown' });
            }),
          );

          const firstRemoved = turnAnchors[cut.firstRemovedTurn]!;
          const desiredSettings = settings;
          currentSessionId = forked.sessionId;
          connManager.setOpenedSession(forked);
          if (forked.configOptions && forked.configOptions.length > 0) {
            yield* refreshCapabilitiesFromConfigOptions(forked.configOptions);
          }
          yield* applySettingsToSession(activeConn, forked.sessionId, desiredSettings, {
            onlyIfDifferentFrom: forked.configOptions,
          });
          yield* emitSideEvent({ _tag: 'SettingsChanged', settings, capabilities });

          queuedCommands.length = 0;
          pendingPlan = null;
          lastTurnText = '';
          planFileWrittenPath = null;
          const nextHistory = trackedHistory.slice(0, firstRemoved.historyStartIndex);
          const nextSpawns =
            firstRemoved.spawnCountBefore !== null
              ? trackedSpawns.slice(0, firstRemoved.spawnCountBefore)
              : filterSpawnsByHistory(nextHistory, trackedSpawns);
          trackedHistory = nextHistory;
          trackedSpawns = nextSpawns;
          turnAnchors = turnAnchors.slice(0, cut.firstRemovedTurn);

          if (resetAfterRewind !== null) {
            yield* resetAfterRewind(forked.sessionId, nextSpawns);
          }

          return {
            sessionId: forked.sessionId,
            history: [...nextHistory],
            spawns: [...nextSpawns],
            swarm: null,
            filesReverted: 0,
          };
        }),
    };
  });
