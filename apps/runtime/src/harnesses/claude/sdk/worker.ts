/**
 * Isagi's Claude Code `LiveSdkSessionSource`, over `@anthropic-ai/claude-agent-sdk`.
 *
 * `ClaudeWorkerOptions` and test seams stay strictly private inside `harnesses/claude/sdk/`.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import process from 'node:process';

import {
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  listSubagents,
  query,
  type CanUseTool,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type { Skill, SkillsUnavailable } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Deferred, Effect, Queue, type Scope, Stream, type Cause } from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import {
  boundedListing,
  commandRejectionEvents,
  type DriverCapabilities,
  type DriverInteractionResponse,
  type LastUsedSettings,
  type LiveSdkSessionSource,
  type LiveSdkSettingsUpdate,
  type LiveSdkSourceEvent,
  maxSpawnOutputBytes,
  type PendingInteraction,
  RewindRefusedError,
  type RewindSourcePreview,
  type RewindSessionInput,
  type RewindSourceResult,
  type SessionContextUsage,
  type SessionSettings,
  type WorkerSetupError,
} from '../../drivers/sdk/index.js';
import {
  buildClaudeApprovalModeGroup,
  buildClaudeApprovalModes,
  claudeApprovalModeFromNative,
  claudeBuildModes,
  claudeModeLabel,
  claudeNativePermissionMode,
  markClaudeModeUnavailable,
  nextSaferClaudeMode,
  parseClaudeApprovalModeId,
  type ClaudeApprovalModeId,
} from './approval-modes.js';
import {
  attachWith,
  projectClaudeSession,
  readRawClaudeJsonl,
  type SessionStore,
} from './attach.js';
import { ClaudeBackgroundWork, type ReadOutputTail } from './background-work.js';
import {
  buildClaudeQuestionAllowResult,
  type ClaudeQueryHandle,
  type ConnectOptions,
  encodeClaudeUserMessageEffect,
  mapClaudeApprovalInteraction,
  mapClaudeAskUserQuestion,
  mapClaudeContextUsage,
  mapClaudeModels,
  type QueryFunction,
  queryOptions,
  readOnlyIterable,
  rewritePermissionsToSessionOnly,
  runTracker,
} from './connect.js';
import { stitchClaudeSessionJsonl } from './history-jsonl.js';
import {
  readClaudeNativeLastUsed,
  resolveClaudeStartupSettings,
  type ClaudeNativeLastUsed,
} from './last-used.js';
import {
  clearClaudeRewindPoint,
  readClaudeRewindPointResult,
  resolveClaudeRewindCut,
  writeClaudeRewindPoint,
} from './rewind-state.js';
import { claudeSkillOf } from './skills.js';
import { readClaudeSubagentRun, type ReadSubagentRun } from './subagent-run.js';
import { makeClaudeTaskTracker } from './tasks.js';
import type { TrackedToolCallMeta } from './transcript.js';
import { initialTurnState } from './turn.js';
import { ClaudeWorkflowTracker } from './workflow-tracker.js';

export { composeClaudeMessage } from './connect.js';

/** Private options for constructing a Claude `LiveSdkSessionSource` (never exported from `harnesses/contract.ts`). */
export interface ClaudeWorkerOptions {
  readonly cwd: string;
  readonly executable: string;
  readonly sessionId?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  /** Optional runtime-owned sidecar path persisting an active `resumeSessionAt` rewind point. */
  readonly rewindStatePath?: string | undefined;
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
        readonly harness: 'claude';
        readonly rejected: boolean;
        readonly resetsAt: number | null;
      }) => Effect.Effect<void>)
    | undefined;
  /** Test seams. */
  readonly queryFn?: QueryFunction | undefined;
  readonly sessionStore?: SessionStore | undefined;
  readonly readNativeLastUsed?: (() => ClaudeNativeLastUsed) | undefined;
}

const defaultStore: SessionStore = {
  getSessionInfo,
  getSessionMessages,
  listSubagents,
  getSubagentMessages,
};

interface PendingResponder {
  readonly kind: PendingInteraction['kind'];
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly suggestions?: readonly PermissionUpdate[] | undefined;
  readonly planTitle?: string | undefined;
  readonly planMarkdown?: string | undefined;
  readonly resolve: (result: PermissionResult) => void;
}

function extractPlanTitle(markdown: string): string {
  for (const line of markdown.split('\n')) {
    const match = /^#{1,3}\s+(.+)$/.exec(line.trim());
    if (match?.[1]) return match[1].trim();
  }
  return 'Implementation Plan';
}

function summarizeQuestionAnswers(answers: Readonly<Record<string, readonly string[]>>): string {
  const parts = Object.values(answers)
    .flat()
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  return parts.join(', ');
}

/** What fills the window now, or `null` when Claude cannot say. A failed read is logged. */
const readContextUsage = (handle: Pick<ClaudeQueryHandle, 'getContextUsage'>) =>
  handle.getContextUsage === undefined
    ? Effect.succeed(null)
    : Effect.tryPromise({
        try: () => handle.getContextUsage!({ detail: 'summary' }),
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Claude context usage read failed').pipe(
            Effect.annotateLogs({ cause: describeOperationalCause(error) }),
            Effect.as(null),
          ),
        ),
      );

/**
 * Builds a scope-owned Claude `LiveSdkSessionSource` supporting Phase 1 zero-session capability
 * handshake, Phase 2 first-prompt / resume on the same `query()` process, live settings/approval
 * mode control with refusal fallback, interactive `canUseTool` routing, and workflow tracking.
 */
export const claudeWorkerSource = (
  options: ClaudeWorkerOptions,
): Effect.Effect<LiveSdkSessionSource, WorkerSetupError, Scope.Scope> =>
  Effect.gen(function* () {
    const queryFn = options.queryFn ?? (query as unknown as QueryFunction);
    const store = options.sessionStore ?? defaultStore;
    const env = options.environment ?? process.env;
    const initialRewindRead = readClaudeRewindPointResult(
      options.rewindStatePath,
      options.sessionId,
    );
    if (initialRewindRead._tag === 'Corrupt') {
      yield* Effect.logWarning('Claude SDK worker found corrupt rewind sidecar').pipe(
        Effect.annotateLogs({ sessionId: options.sessionId, error: initialRewindRead.error }),
      );
    }
    const initialRewindPoint =
      initialRewindRead._tag === 'Ok' ? initialRewindRead.point : undefined;

    const attached =
      options.sessionId === undefined
        ? {
            cwd: options.cwd,
            history: [],
            spawns: [],
            spawnIdByTaskId: new Map<string, string>(),
            workflowMeta: [],
            tasks: makeClaudeTaskTracker(),
          }
        : yield* attachWith(store, options.cwd, env, initialRewindPoint)(options.sessionId);

    let activeResumeSessionAt: string | undefined = attached.supersededRewindPoint
      ? undefined
      : initialRewindPoint?.resumeSessionAt;
    let activeRewindTailUuid: string | undefined = attached.supersededRewindPoint
      ? undefined
      : initialRewindPoint?.tailUuid;
    if (attached.supersededRewindPoint) {
      yield* Effect.try({
        try: () => clearClaudeRewindPoint(options.rewindStatePath),
        catch: (error) => (error instanceof Error ? error.message : String(error)),
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Claude SDK worker could not remove superseded rewind sidecar').pipe(
            Effect.annotateLogs({ sessionId: options.sessionId, error }),
          ),
        ),
      );
    }

    const initialMode = parseClaudeApprovalModeId(options.initialSettings?.options?.approvalMode);
    let settings: SessionSettings = {
      model: options.initialSettings?.model ?? null,
      effort: options.initialSettings?.effort ?? null,
      options: initialMode !== null ? { approvalMode: initialMode } : {},
      effectiveOptions: { approvalMode: initialMode ?? 'ask' },
      pendingOptions: {},
      plan: false,
      pendingPlan: null,
    };

    const toolMeta = new Map<string, TrackedToolCallMeta>();
    let workflowTracker = new ClaudeWorkflowTracker(attached.spawns, attached.workflowMeta);
    const readSubagentRun: ReadSubagentRun = (agentId) =>
      currentSessionId === null
        ? null
        : readClaudeSubagentRun({
            sessionId: currentSessionId,
            agentId,
            cwd: attached.cwd,
            environment: env,
          });
    let backgroundWork = new ClaudeBackgroundWork(toolMeta, readSubagentRun);
    for (const spawn of attached.spawns) backgroundWork.register(spawn);
    backgroundWork.hydrateTaskBindings(attached.spawnIdByTaskId);
    backgroundWork.hydrateParents(attached.history);
    let tasks = attached.tasks;
    const seedToolMeta = (entries: readonly { readonly _tag: string }[]) => {
      toolMeta.clear();
      for (const entry of entries as typeof attached.history) {
        if (entry._tag === 'toolCall') {
          let rawInput: Record<string, unknown> = {};
          try {
            const parsed: unknown = JSON.parse(entry.input);
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              rawInput = parsed as Record<string, unknown>;
            }
          } catch {
            rawInput = {};
          }
          toolMeta.set(entry.toolUseId, {
            name: entry.name,
            category: entry.category ?? 'explore',
            rawInput,
          });
        }
      }
    };
    seedToolMeta(attached.history);
    const pendingResponders = new Map<string, PendingResponder>();

    // Bridge queue for pushing user messages into the active `query()` process (replaced on rewind).
    let messageQueue = yield* Queue.unbounded<SDKUserMessage, Cause.Done>();
    // Side-channel queue for events produced outside frame iteration (canUseTool, notices, etc.).
    const sideEvents = yield* Queue.unbounded<LiveSdkSourceEvent, Cause.Done>();
    // Per-handle hand-off map: when `rewind` supersedes an older query handle, its stream awaits
    // the replacement handle here instead of racing on shared mutable flags (fixes B2).
    const replacedBy = new WeakMap<
      ClaudeQueryHandle,
      Deferred.Deferred<ClaudeQueryHandle, ToolFault>
    >();

    let openedQuery: ClaudeQueryHandle | null = null;
    let currentSessionId: string | null = options.sessionId ?? null;
    let interruptedCurrentTurn = false;
    let turnBusy = false;
    let manualCompactInFlight = false;
    let pendingCompactionUpdate: {
      readonly id: string;
      readonly trigger: 'manual' | 'auto' | null;
      readonly durationMs: number | null;
      readonly completedAt: number;
    } | null = null;
    let heldApprovalMode: ClaudeApprovalModeId | null = initialMode;
    let nextRequestSeq = 0;

    let approvalModes = buildClaudeApprovalModes();
    let capabilities: DriverCapabilities = {
      harness: 'claude',
      protocolLabel: 'Claude Agent SDK',
      models: [],
      optionGroups: [buildClaudeApprovalModeGroup(approvalModes)],
      plan: { supported: true, applies: 'now' },
      rewind: { conversation: true, files: true },
      compact: { supported: true, supportsInstructions: true },
      supportsSteer: true,
      supportsInterrupt: true,
      supportsImages: true,
      updatedAt: new Date().toISOString(),
    };

    const emitSideEvent = (event: LiveSdkSourceEvent): Effect.Effect<void> =>
      Queue.offer(sideEvents, event).pipe(Effect.asVoid);

    // Callback-edge helper strictly for the external `canUseTool` Promise callback.
    const emitFromCallback = (event: LiveSdkSourceEvent): void => {
      Queue.offerUnsafe(sideEvents, event);
    };

    const canUseTool: CanUseTool = (toolName, input, opts) =>
      new Promise<PermissionResult>((resolve) => {
        const requestId = `claude-req-${++nextRequestSeq}`;
        const nowMs = Date.now();
        let settled = false;
        let onAbort: (() => void) | null = null;
        const finish = (result: PermissionResult) => {
          if (settled) return;
          settled = true;
          if (onAbort !== null) opts.signal.removeEventListener('abort', onAbort);
          pendingResponders.delete(requestId);
          resolve(result);
        };

        let interaction: PendingInteraction;
        let planTitle: string | undefined;
        let planMarkdown: string | undefined;

        if (toolName === 'AskUserQuestion') {
          interaction = mapClaudeAskUserQuestion(requestId, opts.toolUseID ?? null, input, nowMs);
        } else if (toolName === 'ExitPlanMode') {
          planMarkdown = typeof input['plan'] === 'string' ? input['plan'] : '';
          planTitle = extractPlanTitle(planMarkdown);
          interaction = {
            kind: 'plan',
            requestId,
            plan: { title: planTitle, markdown: planMarkdown, version: 1 },
            buildModes: [...claudeBuildModes(heldApprovalMode, approvalModes)],
            requestedAt: nowMs,
          };
        } else {
          interaction = mapClaudeApprovalInteraction(
            requestId,
            toolName,
            input,
            {
              ...(opts.title !== undefined ? { title: opts.title } : {}),
              ...(opts.decisionReason !== undefined ? { decisionReason: opts.decisionReason } : {}),
              ...(opts.suggestions !== undefined ? { suggestions: opts.suggestions } : {}),
            },
            nowMs,
          );
        }

        pendingResponders.set(requestId, {
          kind: interaction.kind,
          toolName,
          input,
          suggestions: opts.suggestions,
          planTitle,
          planMarkdown,
          resolve: finish,
        });

        emitFromCallback({ _tag: 'InteractionRequested', interaction });

        onAbort = () => {
          if (settled) return;
          emitFromCallback({
            _tag: 'InteractionResolved',
            requestId,
            kind: interaction.kind,
            outcome: 'aborted',
          });
          finish({ behavior: 'deny', message: 'Request aborted.' });
        };

        if (opts.signal.aborted) {
          onAbort();
        } else {
          opts.signal.addEventListener('abort', onAbort, { once: true });
        }
      });

    const connectOptions: ConnectOptions = {
      executable: options.executable,
      environment: env,
      canUseTool,
    };

    const startQuery = (
      resume: string | undefined,
      resumeSessionAt?: string | undefined,
      permissionMode?: PermissionMode | undefined,
    ): Effect.Effect<ClaudeQueryHandle, ToolFault> =>
      Effect.try({
        try: () => {
          const promptIterable = Stream.toAsyncIterable(Stream.fromQueue(messageQueue));
          const handle = queryFn({
            prompt: promptIterable,
            options: queryOptions(
              permissionMode === undefined ? connectOptions : { ...connectOptions, permissionMode },
              {
                cwd: attached.cwd,
                resume,
                ...(resumeSessionAt !== undefined ? { resumeSessionAt } : {}),
              },
            ),
          });
          openedQuery = handle;
          return handle;
        },
        catch: () => new ToolFault({ reason: 'ClaudeStartup' }),
      });

    const ensureQueryStarted = (): Effect.Effect<ClaudeQueryHandle, ToolFault> =>
      Effect.sync(() => openedQuery).pipe(
        Effect.flatMap((existing) =>
          existing !== null
            ? Effect.succeed(existing)
            : startQuery(currentSessionId ?? undefined, activeResumeSessionAt),
        ),
      );

    // Close the query process and clear any pending responders on scope exit.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const [, pending] of pendingResponders) {
          pending.resolve({ behavior: 'deny', message: 'Session closed.' });
        }
        pendingResponders.clear();
        if (openedQuery !== null) {
          openedQuery.close();
          openedQuery = null;
        }
      }).pipe(
        Effect.andThen(Queue.end(messageQueue)),
        Effect.andThen(Queue.end(sideEvents)),
        Effect.asVoid,
      ),
    );

    const applyPermissionModeWithFallback = (
      handle: ClaudeQueryHandle,
      requestedMode: ClaudeApprovalModeId,
      isPlan: boolean,
    ): Effect.Effect<LiveSdkSettingsUpdate, ToolFault> =>
      Effect.gen(function* () {
        if (!handle.setPermissionMode) {
          settings = {
            ...settings,
            options: { ...settings.options, approvalMode: requestedMode },
            effectiveOptions: { ...settings.effectiveOptions, approvalMode: requestedMode },
            pendingOptions: {},
            plan: isPlan,
            pendingPlan: null,
          };
          return { settings };
        }

        const targetNative: PermissionMode = isPlan
          ? 'plan'
          : claudeNativePermissionMode(requestedMode);

        const attempt = yield* Effect.tryPromise({
          try: () => handle.setPermissionMode!(targetNative),
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }).pipe(Effect.result);

        if (attempt._tag === 'Success') {
          if (!isPlan) heldApprovalMode = requestedMode;
          settings = {
            ...settings,
            options: isPlan
              ? settings.options
              : { ...settings.options, approvalMode: requestedMode },
            effectiveOptions: isPlan
              ? settings.effectiveOptions
              : { ...settings.effectiveOptions, approvalMode: requestedMode },
            pendingOptions: {},
            plan: isPlan,
            pendingPlan: null,
          };
          return { settings };
        }

        // Refusal fallback
        if (isPlan) {
          yield* emitSideEvent({
            _tag: 'Notice',
            tone: 'warn',
            code: 'approval_mode_refused',
            text: `Claude refused Plan mode (${attempt.failure}).`,
            at: Date.now(),
          });
          settings = { ...settings, plan: false, pendingPlan: null };
          return { settings };
        }

        // If we were exiting Plan mode and Claude refused, keep plan: true and don't disable held mode
        if (settings.plan) {
          yield* emitSideEvent({
            _tag: 'Notice',
            tone: 'warn',
            code: 'approval_mode_refused',
            text: `Claude refused to exit Plan mode (${attempt.failure}).`,
            at: Date.now(),
          });
          return { settings };
        }

        const reason = attempt.failure;
        approvalModes = markClaudeModeUnavailable(approvalModes, requestedMode, reason);
        capabilities = {
          ...capabilities,
          optionGroups: [buildClaudeApprovalModeGroup(approvalModes)],
          updatedAt: new Date().toISOString(),
        };
        const fallbackMode = nextSaferClaudeMode(approvalModes, requestedMode);
        const fallbackResult = yield* Effect.tryPromise({
          try: () => handle.setPermissionMode!(claudeNativePermissionMode(fallbackMode)),
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }).pipe(Effect.result);

        if (fallbackResult._tag === 'Failure') {
          yield* Effect.logWarning('Claude fallback setPermissionMode also failed').pipe(
            Effect.annotateLogs({ fallbackMode, reason: fallbackResult.failure }),
          );
          yield* emitSideEvent({
            _tag: 'Notice',
            tone: 'warn',
            code: 'approval_mode_refused',
            text: `Claude refused ${claudeModeLabel(requestedMode)} (${reason}), and fallback ${claudeModeLabel(fallbackMode)} also failed.`,
            at: Date.now(),
          });
          return { settings, capabilities };
        }

        heldApprovalMode = fallbackMode;
        settings = {
          ...settings,
          options: { ...settings.options, approvalMode: fallbackMode },
          effectiveOptions: { ...settings.effectiveOptions, approvalMode: fallbackMode },
          pendingOptions: {},
          plan: false,
          pendingPlan: null,
        };
        yield* emitSideEvent({
          _tag: 'Notice',
          tone: 'warn',
          code: 'approval_mode_refused',
          text: `Claude refused ${claudeModeLabel(requestedMode)} (${reason}). Running in ${claudeModeLabel(fallbackMode)}.`,
          at: Date.now(),
        });
        return { settings, capabilities };
      });

    const handshake: LiveSdkSessionSource['handshake'] = Effect.gen(function* () {
      const handle = yield* ensureQueryStarted();
      const [modelsRaw, contextRaw] = yield* Effect.all([
        handle.supportedModels
          ? Effect.tryPromise({
              try: () => handle.supportedModels!(),
              catch: () => [],
            }).pipe(Effect.catch(() => Effect.succeed([])))
          : Effect.succeed([]),
        readContextUsage(handle),
      ]);

      const models = mapClaudeModels(modelsRaw);
      capabilities = {
        ...capabilities,
        models: models.length > 0 ? models : capabilities.models,
        updatedAt: new Date().toISOString(),
      };
      if (options.sessionId === undefined) {
        const nativeLastUsed = yield* Effect.try(() =>
          options.readNativeLastUsed
            ? options.readNativeLastUsed()
            : readClaudeNativeLastUsed({ cwd: options.cwd, environment: env }),
        ).pipe(
          Effect.catch((error) =>
            Effect.logDebug('Failed to read Claude native last-used settings').pipe(
              Effect.annotateLogs({ cause: describeOperationalCause(error) }),
              Effect.as<ClaudeNativeLastUsed>({ settingsModelEfforts: {} }),
            ),
          ),
        );
        const resolved = resolveClaudeStartupSettings({
          isagiLastUsed: options.lastUsedSettings,
          nativeLastUsed,
          modelsRaw,
          models: capabilities.models,
          approvalModes,
          fixedModel: settings.model,
          fixedEffort: settings.effort,
          fixedApprovalMode: parseClaudeApprovalModeId(settings.options.approvalMode),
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
            resolved.approvalMode !== null
              ? { ...settings.effectiveOptions, approvalMode: resolved.approvalMode }
              : settings.effectiveOptions,
        };
        if (resolved.approvalMode !== null) {
          heldApprovalMode = resolved.approvalMode;
        }
      } else {
        const defaultModel = capabilities.models[0];
        if (settings.model === null && defaultModel !== undefined) {
          settings = {
            ...settings,
            model: defaultModel.id,
            effort: settings.effort ?? defaultModel.defaultEffort ?? null,
          };
        }
      }
      const context: SessionContextUsage | null =
        contextRaw !== null ? mapClaudeContextUsage(contextRaw) : null;
      return { capabilities, settings, context };
    });

    const discoverSkills: Effect.Effect<readonly Skill[], SkillsUnavailable> = boundedListing(
      Effect.gen(function* () {
        const handle = yield* ensureQueryStarted();
        if (!handle.supportedCommands) return [] as readonly Skill[];
        const commandsRaw = yield* Effect.tryPromise({
          try: () => handle.supportedCommands!(),
          catch: (error) => error,
        });
        return commandsRaw.flatMap((cmd) => (cmd.builtin === true ? [] : [claudeSkillOf(cmd)]));
      }),
      (error) =>
        Effect.logWarning('Claude SDK worker skills unavailable').pipe(
          Effect.annotateLogs({
            error: error instanceof Error ? error.name : typeof error,
          }),
        ),
    );

    const connectReady = yield* Deferred.make<void>();
    const connect: LiveSdkSessionSource['connect'] = (input, initialSettings) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const handle = yield* ensureQueryStarted();

          // Apply staged pre-connect settings on the live handle only when explicitly chosen
          if (initialSettings.model && handle.setModel) {
            const res = yield* Effect.tryPromise({
              try: () => handle.setModel!(initialSettings.model!),
              catch: (error) => (error instanceof Error ? error.message : String(error)),
            }).pipe(Effect.result);
            if (res._tag === 'Success') {
              settings = { ...settings, model: initialSettings.model };
            } else {
              yield* Effect.logWarning('Claude initial setModel failed').pipe(
                Effect.annotateLogs({ model: initialSettings.model, error: res.failure }),
              );
              settings = { ...settings, model: null };
              yield* emitSideEvent({
                _tag: 'Notice',
                tone: 'warn',
                code: 'set_model_failed',
                text: `Claude refused model ${initialSettings.model} (${res.failure}).`,
                at: Date.now(),
              });
              yield* emitSideEvent({ _tag: 'SettingsChanged', settings });
            }
          }
          if (initialSettings.effort && handle.applyFlagSettings) {
            const res = yield* Effect.tryPromise({
              try: () => handle.applyFlagSettings!({ effortLevel: initialSettings.effort! }),
              catch: (error) => (error instanceof Error ? error.message : String(error)),
            }).pipe(Effect.result);
            if (res._tag === 'Success') {
              settings = { ...settings, effort: initialSettings.effort };
            } else {
              yield* Effect.logWarning('Claude initial applyFlagSettings(effort) failed').pipe(
                Effect.annotateLogs({ effort: initialSettings.effort, error: res.failure }),
              );
              settings = { ...settings, effort: null };
              yield* emitSideEvent({
                _tag: 'Notice',
                tone: 'warn',
                code: 'set_effort_failed',
                text: `Claude refused effort ${initialSettings.effort} (${res.failure}).`,
                at: Date.now(),
              });
              yield* emitSideEvent({ _tag: 'SettingsChanged', settings });
            }
          }
          const connectMode = parseClaudeApprovalModeId(initialSettings.options.approvalMode);
          if (connectMode !== null) {
            heldApprovalMode = connectMode;
            const update = yield* applyPermissionModeWithFallback(handle, connectMode, false);
            yield* emitSideEvent({
              _tag: 'SettingsChanged',
              settings: update.settings,
              ...(update.capabilities ? { capabilities: update.capabilities } : {}),
            });
          }
          if (initialSettings.plan) {
            const update = yield* applyPermissionModeWithFallback(
              handle,
              heldApprovalMode ?? 'ask',
              true,
            );
            yield* emitSideEvent({
              _tag: 'SettingsChanged',
              settings: update.settings,
              ...(update.capabilities ? { capabilities: update.capabilities } : {}),
            });
          }

          // Pipe incoming commands into the query's prompt queue; handle per-command encoding
          // errors (e.g. missing attachment) without killing the pump or inventing a turn end.
          yield* input.pipe(
            Stream.runForEach((cmd) => {
              const promptCmd =
                cmd.kind === 'compact'
                  ? {
                      id: cmd.id,
                      prompt: cmd.instructions ? `/compact ${cmd.instructions}` : '/compact',
                      modifiers: [] as const,
                      attachments: [] as const,
                      delivery: 'send' as const,
                    }
                  : cmd;
              return encodeClaudeUserMessageEffect(promptCmd).pipe(
                Effect.flatMap((msg) =>
                  Effect.gen(function* () {
                    turnBusy = true;
                    if (cmd.kind === 'compact') {
                      manualCompactInFlight = true;
                    }
                    yield* Queue.offer(messageQueue, msg);
                  }),
                ),
                Effect.catch((fault) =>
                  Effect.gen(function* () {
                    if (cmd.kind === 'compact') {
                      manualCompactInFlight = false;
                      yield* emitSideEvent({ _tag: 'CompactionState', compacting: false });
                    }
                    for (const ev of commandRejectionEvents({
                      turnRunning: turnBusy,
                      code: fault.reason,
                      text: `Could not deliver message (${fault.reason}).`,
                    })) {
                      yield* emitSideEvent(ev);
                    }
                  }),
                ),
              );
            }),
            Effect.forkScoped,
          );

          const initialRanSinceCompaction = (() => {
            for (let i = attached.history.length - 1; i >= 0; i -= 1) {
              const entry = attached.history[i]!;
              if (entry.parentToolUseId !== null) continue;
              if (entry._tag === 'compaction') return false;
              if (entry._tag === 'text' || entry._tag === 'toolCall') return true;
            }
            return true;
          })();
          const exited = () => new ToolFault({ reason: 'ClaudeExited' });
          const streamForHandle = (
            activeHandle: ClaudeQueryHandle,
            isNewSession: boolean,
          ): Stream.Stream<LiveSdkSourceEvent, ToolFault> =>
            runTracker(
              Stream.fromAsyncIterable(readOnlyIterable(activeHandle), exited),
              initialTurnState(isNewSession, initialRanSinceCompaction),
              {
                toolMeta,
                tasks,
                wasInterrupted: () => interruptedCurrentTurn,
                isManualCompactRun: () => manualCompactInFlight,
                onSpawn: (spawn) => {
                  if (spawn.kind !== 'workflow') backgroundWork.register(spawn);
                },
                onFrame: (frame) =>
                  Effect.gen(function* () {
                    const extra: LiveSdkSourceEvent[] = [];
                    const raw = frame as unknown as Readonly<Record<string, unknown>>;

                    if (
                      activeHandle === openedQuery &&
                      activeResumeSessionAt !== undefined &&
                      frame.type !== 'system'
                    ) {
                      // First non-system frame of the new turn: Claude has now appended the new
                      // branch to the JSONL, so clear the durable rewind point.
                      const clearAttempt = yield* Effect.try({
                        try: () => clearClaudeRewindPoint(options.rewindStatePath),
                        catch: (error) => (error instanceof Error ? error.message : String(error)),
                      }).pipe(Effect.result);
                      if (clearAttempt._tag === 'Success') {
                        activeResumeSessionAt = undefined;
                        activeRewindTailUuid = undefined;
                      } else {
                        yield* Effect.logWarning('Clearing Claude rewind point failed').pipe(
                          Effect.annotateLogs({
                            sessionId: currentSessionId,
                            error: clearAttempt.failure,
                          }),
                        );
                        extra.push({
                          _tag: 'Notice',
                          tone: 'warn',
                          code: 'rewind_state_clear_failed',
                          text: `Could not clear persisted rewind point (${clearAttempt.failure}).`,
                          at: Date.now(),
                        });
                      }
                    }

                    if (frame.type === 'system' && frame.subtype === 'init') {
                      currentSessionId = frame.session_id;
                      const initModel =
                        typeof raw['model'] === 'string' && raw['model'].length > 0
                          ? raw['model']
                          : null;
                      const mode = claudeApprovalModeFromNative(
                        typeof raw['permissionMode'] === 'string'
                          ? raw['permissionMode']
                          : undefined,
                      );
                      let settingsChanged = false;
                      if (initModel !== null && settings.model === null) {
                        settings = { ...settings, model: initModel };
                        settingsChanged = true;
                      }
                      if (mode === 'plan') {
                        settings = { ...settings, plan: true, pendingPlan: null };
                        settingsChanged = true;
                      } else if (mode !== null) {
                        heldApprovalMode = mode;
                        settings = {
                          ...settings,
                          effectiveOptions: { ...settings.effectiveOptions, approvalMode: mode },
                          pendingOptions: {},
                          plan: false,
                          pendingPlan: null,
                        };
                        settingsChanged = true;
                      }
                      if (settingsChanged) {
                        extra.push({ _tag: 'SettingsChanged', settings });
                      }
                    }

                    if (frame.type === 'system' && frame.subtype === 'status') {
                      if (frame.status === null && frame.compact_result === 'failed') {
                        const compactError =
                          typeof frame.compact_error === 'string' ? frame.compact_error.trim() : '';
                        yield* Effect.logWarning('Claude compaction failed').pipe(
                          Effect.annotateLogs({
                            sessionId: currentSessionId,
                            manual: manualCompactInFlight,
                            interrupted: interruptedCurrentTurn,
                            compactError,
                          }),
                        );
                      }
                      const mode = claudeApprovalModeFromNative(
                        typeof raw['permissionMode'] === 'string'
                          ? raw['permissionMode']
                          : undefined,
                      );
                      if (mode === 'plan') {
                        settings = { ...settings, plan: true, pendingPlan: null };
                        extra.push({ _tag: 'SettingsChanged', settings });
                      } else if (mode !== null) {
                        heldApprovalMode = mode;
                        settings = {
                          ...settings,
                          effectiveOptions: { ...settings.effectiveOptions, approvalMode: mode },
                          pendingOptions: {},
                          plan: false,
                          pendingPlan: null,
                        };
                        extra.push({ _tag: 'SettingsChanged', settings });
                      }
                    }

                    if (frame.type === 'system' && frame.subtype === 'compact_boundary') {
                      const meta =
                        raw['compact_metadata'] !== null &&
                        typeof raw['compact_metadata'] === 'object'
                          ? (raw['compact_metadata'] as Record<string, unknown>)
                          : null;
                      const rawTrigger = meta?.['trigger'];
                      const trigger =
                        rawTrigger === 'manual' || rawTrigger === 'auto' ? rawTrigger : null;
                      const durationMs =
                        typeof meta?.['duration_ms'] === 'number' &&
                        Number.isFinite(meta['duration_ms'])
                          ? meta['duration_ms']
                          : null;
                      const uuid =
                        typeof raw['uuid'] === 'string' && raw['uuid'].length > 0
                          ? raw['uuid']
                          : null;
                      if (uuid !== null) {
                        pendingCompactionUpdate = {
                          id: uuid,
                          trigger,
                          durationMs,
                          completedAt: Date.now(),
                        };
                      }
                    }

                    if (frame.type === 'rate_limit_event' && options.onQuotaObserved) {
                      yield* options
                        .onQuotaObserved({
                          harness: 'claude',
                          rejected: frame.rate_limit_info.status === 'rejected',
                          resetsAt: frame.rate_limit_info.resetsAt ?? null,
                        })
                        .pipe(Effect.catch(() => Effect.void));
                    }

                    const workflowEvent = workflowTracker.onFrame(frame);
                    if (workflowEvent !== null) extra.push(workflowEvent);
                    extra.push(...backgroundWork.onFrame(frame, readBackgroundOutputTail));

                    if (frame.type === 'result') {
                      interruptedCurrentTurn = false;
                      manualCompactInFlight = false;
                      const pendingUpdate = pendingCompactionUpdate;
                      pendingCompactionUpdate = null;
                      const costUsd =
                        typeof raw['total_cost_usd'] === 'number' ? raw['total_cost_usd'] : null;
                      const modelUsage = raw['modelUsage'] as
                        | Readonly<Record<string, Readonly<Record<string, unknown>>>>
                        | undefined;
                      let inputTokens = 0;
                      let cacheRead = 0;
                      let cacheCreation = 0;
                      let contextWindow = 200_000;
                      if (modelUsage && typeof modelUsage === 'object') {
                        for (const usage of Object.values(modelUsage)) {
                          if (typeof usage['inputTokens'] === 'number')
                            inputTokens += usage['inputTokens'];
                          if (typeof usage['cacheReadInputTokens'] === 'number')
                            cacheRead += usage['cacheReadInputTokens'];
                          if (typeof usage['cacheCreationInputTokens'] === 'number')
                            cacheCreation += usage['cacheCreationInputTokens'];
                          if (
                            typeof usage['contextWindow'] === 'number' &&
                            usage['contextWindow'] > 0
                          ) {
                            contextWindow = usage['contextWindow'];
                          }
                        }
                      }
                      const totalInput = inputTokens + cacheRead + cacheCreation;
                      const cacheHitRate = totalInput > 0 ? cacheRead / totalInput : null;

                      let context: SessionContextUsage | null = null;
                      let contextFromControlRead = false;
                      const summary = yield* readContextUsage(activeHandle);
                      if (summary !== null) {
                        contextFromControlRead = true;
                        context = mapClaudeContextUsage(summary);
                      }
                      if (context === null && (pendingUpdate !== null || totalInput > 0)) {
                        // Never fall back to `result.modelUsage` for a size: it sums every turn,
                        // subagent and compaction so far, not what is in the window now.
                        context = {
                          usedTokens: null,
                          estimated: false,
                          maxTokens: contextWindow,
                          percentage: null,
                          groups: null,
                          autoCompactAtTokens: null,
                          mayCompactSooner: false,
                          inputTokens: null,
                          cachedTokens: null,
                          outputTokens: null,
                        };
                      }
                      if (context !== null) {
                        extra.push({
                          _tag: 'ContextUpdated',
                          context,
                          sessionCostUsd: costUsd,
                          cacheHitRate,
                        });
                        if (
                          pendingUpdate !== null &&
                          contextFromControlRead &&
                          context.usedTokens !== null
                        ) {
                          extra.push({
                            _tag: 'CompactionUpdated',
                            compaction: {
                              _tag: 'compaction',
                              parentToolUseId: null,
                              id: pendingUpdate.id,
                              trigger: pendingUpdate.trigger,
                              before: null,
                              after: {
                                tokens: context.usedTokens,
                                estimated: false,
                                groups: context.groups !== null ? [...context.groups.items] : null,
                              },
                              durationMs: pendingUpdate.durationMs,
                              instructions: null,
                              completedAt: pendingUpdate.completedAt,
                            },
                          });
                        }
                      }
                    }

                    return extra;
                  }),
              },
            ).pipe(
              Stream.concat(
                Stream.unwrap(
                  Effect.gen(function* () {
                    const wait = replacedBy.get(activeHandle);
                    if (wait === undefined) {
                      return Stream.fail(exited());
                    }
                    const replacement = yield* Deferred.await(wait);
                    return streamForHandle(replacement, currentSessionId === null);
                  }),
                ),
              ),
            );

          const frameStream = streamForHandle(handle, options.sessionId === undefined);

          yield* Deferred.succeed(connectReady, undefined);
          return Stream.merge(
            frameStream.pipe(
              Stream.tap((ev) =>
                Effect.sync(() => {
                  if (ev._tag === 'Settled') {
                    turnBusy = false;
                  }
                }),
              ),
            ),
            Stream.fromQueue(sideEvents),
          );
        }),
      );

    /** Claude takes plan feedback as the denial of its `ExitPlanMode` call, inside the turn that is still running. */
    const revisePlan: LiveSdkSessionSource['revisePlan'] = (requestId, feedback) =>
      Effect.gen(function* () {
        const pending = pendingResponders.get(requestId);
        if (pending?.kind !== 'plan') {
          return yield* new ToolFault({ reason: 'InteractionNotFound' });
        }
        yield* emitSideEvent({
          _tag: 'InteractionResolved',
          requestId,
          kind: 'plan',
          outcome: 'revised',
          summary: feedback.prompt,
        });
        pending.resolve({ behavior: 'deny', message: feedback.prompt });
        return 'joined_turn' as const;
      });

    const respondToPrompt = (
      requestId: string,
      response: DriverInteractionResponse,
    ): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        const pending = pendingResponders.get(requestId);
        if (!pending) return;

        if (response.kind === 'approval' && pending.kind === 'approval') {
          if (response.optionId === 'allow_once') {
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'approval',
              outcome: 'approved',
            });
            pending.resolve({ behavior: 'allow', updatedInput: pending.input });
          } else if (response.optionId === 'allow_always') {
            const sessionPermissions = rewritePermissionsToSessionOnly(pending.suggestions);
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'approval',
              outcome: 'approved',
            });
            pending.resolve({
              behavior: 'allow',
              updatedInput: pending.input,
              ...(sessionPermissions.length > 0 ? { updatedPermissions: sessionPermissions } : {}),
            });
          } else {
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'approval',
              outcome: 'denied',
            });
            pending.resolve({ behavior: 'deny', message: 'User denied permission.' });
          }
          return;
        }

        if (response.kind === 'question' && pending.kind === 'question') {
          if (response.cancelled) {
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'question',
              outcome: 'cancelled',
            });
            pending.resolve({ behavior: 'deny', message: 'User cancelled question.' });
          } else {
            const summary = summarizeQuestionAnswers(response.answers);
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'question',
              outcome: 'answered',
              ...(summary.length > 0 ? { summary } : {}),
            });
            pending.resolve(buildClaudeQuestionAllowResult(pending.input, response.answers));
          }
          return;
        }

        if (response.kind === 'plan' && pending.kind === 'plan') {
          if (response.decision === 'build') {
            const buildMode = parseClaudeApprovalModeId(response.buildMode);
            if (buildMode === null) {
              return yield* new ToolFault({
                reason: `InvalidInteractionResponse: Unknown build mode '${response.buildMode}'.`,
              });
            }
            if (openedQuery) {
              const update = yield* applyPermissionModeWithFallback(openedQuery, buildMode, false);
              yield* emitSideEvent({
                _tag: 'SettingsChanged',
                settings: update.settings,
                ...(update.capabilities ? { capabilities: update.capabilities } : {}),
              });
            }
            yield* emitSideEvent({
              _tag: 'PlanApproved',
              plan: {
                title: pending.planTitle ?? 'Implementation Plan',
                markdown: pending.planMarkdown ?? '',
                version: 1,
                nativeSessionId: currentSessionId ?? '',
                buildMode: response.buildMode,
                approvedAt: Date.now(),
              },
            });
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'plan',
              outcome: 'approved',
            });
            pending.resolve({ behavior: 'allow', updatedInput: pending.input });
          }
          return;
        }

        return yield* new ToolFault({ reason: 'InvalidInteractionResponse' });
      });

    const cancelActivePrompt = (requestId: string): Effect.Effect<void, ToolFault> =>
      Effect.sync(() => {
        const pending = pendingResponders.get(requestId);
        if (!pending) return;
        pending.resolve({ behavior: 'deny', message: 'Skipped by user.' });
      });

    return {
      initialSessionId: options.sessionId ?? null,
      initialHistory: attached.history,
      initialSpawns: attached.spawns,
      handshake,
      skillRefresh: 'pull',
      discoverSkills,
      connect,
      interrupt: Effect.gen(function* () {
        if (!openedQuery?.interrupt || !turnBusy) return;
        interruptedCurrentTurn = true;
        yield* Effect.tryPromise({
          try: () => openedQuery!.interrupt!(),
          catch: () => new ToolFault({ reason: 'ClaudeInterruptFailed' }),
        });
      }),
      ready: Deferred.await(connectReady),
      respondToPrompt,
      revisePlan,
      cancelActivePrompt,
      setModel: (modelId) =>
        Effect.gen(function* () {
          if (openedQuery?.setModel) {
            yield* Effect.tryPromise({
              try: () => openedQuery!.setModel!(modelId),
              catch: () => new ToolFault({ reason: 'ClaudeSetModelFailed' }),
            });
          }
          settings = { ...settings, model: modelId };
          return { settings };
        }),
      setEffort: (effort) =>
        Effect.gen(function* () {
          if (openedQuery?.applyFlagSettings) {
            yield* Effect.tryPromise({
              try: () =>
                openedQuery!.applyFlagSettings!({
                  ...(effort !== null ? { effortLevel: effort } : {}),
                }),
              catch: () => new ToolFault({ reason: 'ClaudeSetEffortFailed' }),
            });
          }
          settings = { ...settings, effort };
          return { settings };
        }),
      setOption: (key, id) =>
        Effect.gen(function* () {
          if (key !== 'approvalMode') {
            return yield* new ToolFault({ reason: 'OptionUnavailable' });
          }
          const modeId = parseClaudeApprovalModeId(id);
          if (modeId === null) {
            return yield* new ToolFault({ reason: 'OptionUnavailable' });
          }
          // While Plan mode is active, hold the requested approval mode without dropping out of Plan.
          if (!openedQuery || settings.plan) {
            heldApprovalMode = modeId;
            settings = {
              ...settings,
              options: { ...settings.options, approvalMode: modeId },
            };
            return { settings };
          }
          return yield* applyPermissionModeWithFallback(openedQuery, modeId, false);
        }),
      setPlan: (on) =>
        Effect.gen(function* () {
          if (!openedQuery) {
            settings = { ...settings, plan: on };
            return { settings };
          }
          return yield* applyPermissionModeWithFallback(openedQuery, heldApprovalMode ?? 'ask', on);
        }),
      messageSubagent: () => Effect.fail(new ToolFault({ reason: 'SubagentReplyUnsupported' })),
      stopSwarm: Effect.fail(new ToolFault({ reason: 'StopSwarmUnsupported' })),
      stopSpawn: (spawnId) =>
        Effect.gen(function* () {
          if (!openedQuery?.stopTask) {
            return yield* new ToolFault({ reason: 'StopSpawnUnsupported' });
          }
          const taskId =
            workflowTracker.taskIdForSpawn(spawnId) ??
            backgroundWork.taskIdForSpawn(spawnId) ??
            spawnId;
          yield* Effect.tryPromise({
            try: () => openedQuery!.stopTask!(taskId),
            catch: () => new ToolFault({ reason: 'ClaudeStopTaskFailed' }),
          });
        }),
      readWorkflowAgentTranscript: (spawnId, agentId) =>
        workflowTracker.readAgentTranscript(spawnId, agentId),
      previewRewind: (targetPromptId): Effect.Effect<RewindSourcePreview, RewindRefusedError> =>
        Effect.gen(function* () {
          if (turnBusy) {
            return yield* new RewindRefusedError({
              reason: 'busy',
              diagnostic: 'Claude session is busy.',
            });
          }
          const sessionId = currentSessionId;
          if (!sessionId) {
            return yield* new RewindRefusedError({
              reason: 'invalid_target',
              diagnostic: 'Claude session has no recorded session ID yet.',
            });
          }
          const allMessages = yield* Effect.tryPromise({
            try: () => store.getSessionMessages(sessionId, { dir: attached.cwd }),
            catch: (error) =>
              new RewindRefusedError({
                reason: 'provider_failed',
                diagnostic: error instanceof Error ? error.message : String(error),
              }),
          });
          const rawJsonl = yield* readRawClaudeJsonl(store, sessionId, attached.cwd, env);
          const stitched =
            rawJsonl !== null ? stitchClaudeSessionJsonl(rawJsonl, allMessages) : null;
          const cut = resolveClaudeRewindCut(
            allMessages,
            targetPromptId,
            activeResumeSessionAt,
            stitched?.ok
              ? { rowKinds: stitched.rowKinds, preBoundaryUuids: stitched.preBoundaryUuids }
              : undefined,
          );
          if (!cut.ok) {
            return yield* new RewindRefusedError({
              reason: 'invalid_target',
              diagnostic: `Prompt ${targetPromptId} is not an eligible rewind target.`,
            });
          }
          if (!openedQuery?.rewindFiles) {
            return {
              canRewind: true,
              filesStatus: 'unknown',
              files: null,
            };
          }
          const dryRun = yield* Effect.tryPromise({
            try: () => openedQuery!.rewindFiles!(targetPromptId, { dryRun: true }),
            catch: () => null,
          }).pipe(Effect.catch(() => Effect.succeed(null)));
          if (dryRun === null || !dryRun.canRewind) {
            return {
              canRewind: true,
              filesStatus: 'unknown',
              files: null,
            };
          }
          return {
            canRewind: true,
            filesStatus: 'checked',
            files: {
              count: dryRun.filesChanged?.length ?? 0,
              insertions: dryRun.insertions ?? 0,
              deletions: dryRun.deletions ?? 0,
            },
          };
        }),
      rewind: ({
        targetPromptId,
        revertFiles,
      }: RewindSessionInput): Effect.Effect<RewindSourceResult, RewindRefusedError | ToolFault> =>
        Effect.gen(function* () {
          if (turnBusy) {
            return yield* new RewindRefusedError({
              reason: 'busy',
              diagnostic: 'Claude session is busy.',
            });
          }
          const sessionId = currentSessionId;
          if (!sessionId) {
            return yield* new RewindRefusedError({
              reason: 'invalid_target',
              diagnostic: 'Claude session has no recorded session ID yet.',
            });
          }
          const allMessages = yield* Effect.tryPromise({
            try: () => store.getSessionMessages(sessionId, { dir: attached.cwd }),
            catch: (error) =>
              new RewindRefusedError({
                reason: 'provider_failed',
                diagnostic: error instanceof Error ? error.message : String(error),
              }),
          });
          const rawJsonl = yield* readRawClaudeJsonl(store, sessionId, attached.cwd, env);
          const stitched =
            rawJsonl !== null ? stitchClaudeSessionJsonl(rawJsonl, allMessages) : null;
          const cut = resolveClaudeRewindCut(
            allMessages,
            targetPromptId,
            activeResumeSessionAt,
            stitched?.ok
              ? { rowKinds: stitched.rowKinds, preBoundaryUuids: stitched.preBoundaryUuids }
              : undefined,
          );
          if (!cut.ok) {
            return yield* new RewindRefusedError({
              reason: 'invalid_target',
              diagnostic: `Prompt ${targetPromptId} is not an eligible rewind target.`,
            });
          }

          // Project the kept prefix using the exact same shared projection as `attachWith`
          // BEFORE mutating files or replacing the query, so a store failure refuses cleanly.
          const rebuilt =
            cut.keptMessages.length === 0
              ? {
                  cwd: attached.cwd,
                  history: [],
                  spawns: [],
                  spawnIdByTaskId: new Map<string, string>(),
                  workflowMeta: [],
                  tasks: makeClaudeTaskTracker(),
                }
              : yield* projectClaudeSession(
                  store,
                  sessionId,
                  attached.cwd,
                  cut.keptMessages,
                  env,
                ).pipe(
                  Effect.mapError(
                    () =>
                      new RewindRefusedError({
                        reason: 'provider_failed',
                        diagnostic: 'Could not read Claude subagent history for rewind.',
                      }),
                  ),
                );

          // Persist the rewind point BEFORE mutating files or replacing the query (R-B1 / R13).
          // Recording `tailUuid` (the transcript's current leaf message UUID) lets both SDK and
          // terminal launches self-invalidate and remove the sidecar as soon as new entries land.
          const previousResumeSessionAt = activeResumeSessionAt;
          const previousRewindTailUuid = activeRewindTailUuid;
          const currentTailUuid = allMessages.at(-1)?.uuid;
          if (cut.resumeSessionAt !== undefined) {
            yield* Effect.try({
              try: () =>
                writeClaudeRewindPoint(options.rewindStatePath, {
                  sessionId,
                  resumeSessionAt: cut.resumeSessionAt!,
                  ...(currentTailUuid !== undefined ? { tailUuid: currentTailUuid } : {}),
                }),
              catch: (error) =>
                new RewindRefusedError({
                  reason: 'provider_failed',
                  diagnostic: `Could not persist Claude rewind point: ${error instanceof Error ? error.message : String(error)}`,
                }),
            });
          } else {
            yield* Effect.try({
              try: () => clearClaudeRewindPoint(options.rewindStatePath),
              catch: (error) =>
                new RewindRefusedError({
                  reason: 'provider_failed',
                  diagnostic: `Could not clear Claude rewind point: ${error instanceof Error ? error.message : String(error)}`,
                }),
            });
          }

          // Single rollback helper for the rewind-point sidecar if pre-commit steps refuse (R10).
          const rollbackRewindPoint = (previousPoint: string | undefined): Effect.Effect<void> =>
            Effect.try({
              try: () => {
                if (previousPoint !== undefined) {
                  writeClaudeRewindPoint(options.rewindStatePath, {
                    sessionId,
                    resumeSessionAt: previousPoint,
                    ...(previousRewindTailUuid !== undefined
                      ? { tailUuid: previousRewindTailUuid }
                      : {}),
                  });
                } else {
                  clearClaudeRewindPoint(options.rewindStatePath);
                }
              },
              catch: (error) => (error instanceof Error ? error.message : String(error)),
            }).pipe(
              Effect.catch((error) =>
                Effect.logWarning('Rolling back Claude rewind point failed').pipe(
                  Effect.annotateLogs({ sessionId, error }),
                  Effect.andThen(
                    emitSideEvent({
                      _tag: 'Notice',
                      tone: 'warn',
                      code: 'rewind_state_rollback_failed',
                      text: `Could not restore previous rewind point (${error}).`,
                      at: Date.now(),
                    }),
                  ),
                ),
              ),
            );

          let filesReverted = 0;
          if (revertFiles) {
            if (!openedQuery?.rewindFiles) {
              yield* rollbackRewindPoint(previousResumeSessionAt);
              return yield* new RewindRefusedError({
                reason: 'files_unsupported',
                diagnostic: 'Claude query handle does not support rewindFiles.',
              });
            }
            const fileResult = yield* Effect.tryPromise({
              try: () => openedQuery!.rewindFiles!(targetPromptId),
              catch: (error) =>
                new RewindRefusedError({
                  reason: 'files_failed',
                  diagnostic: error instanceof Error ? error.message : String(error),
                }),
            }).pipe(Effect.tapError(() => rollbackRewindPoint(previousResumeSessionAt)));
            if (!fileResult.canRewind) {
              yield* rollbackRewindPoint(previousResumeSessionAt);
              return yield* new RewindRefusedError({
                reason: 'files_failed',
                diagnostic: fileResult.error ?? 'Claude could not rewind files to this turn.',
              });
            }
            filesReverted = fileResult.filesChanged?.length ?? 0;
          }

          // Pass the held approval mode / plan directly to `startQuery` so the replacement CLI
          // boots in the exact right permission mode from byte 0 (R5).
          const targetPermissionMode: PermissionMode | undefined = settings.plan
            ? 'plan'
            : heldApprovalMode !== null
              ? claudeNativePermissionMode(heldApprovalMode)
              : undefined;

          // Uninterruptible hand-off (R4): once `replacedBy` is registered for `previousQuery`,
          // we MUST settle `ready` (succeed or fail) so the old stream continuation never wedges.
          // State resets happen BEFORE `Deferred.succeed` (R9), and post-start control RPCs are
          // bounded by a timeout (R11).
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const ready = yield* Deferred.make<ClaudeQueryHandle, ToolFault>();
              const previousQuery = openedQuery;
              const previousQueue = messageQueue;
              if (previousQuery !== null) {
                replacedBy.set(previousQuery, ready);
              }
              messageQueue = yield* Queue.unbounded<SDKUserMessage, Cause.Done>();
              openedQuery = null;
              if (previousQuery !== null) {
                previousQuery.close();
              }
              yield* Queue.end(previousQueue);

              const nextResume = cut.resumeSessionAt !== undefined ? sessionId : undefined;
              const replacementResult = yield* startQuery(
                nextResume,
                cut.resumeSessionAt,
                targetPermissionMode,
              ).pipe(Effect.result);
              if (replacementResult._tag === 'Failure') {
                const fault = new ToolFault({
                  reason:
                    filesReverted > 0
                      ? 'ClaudeRewindRestartFailedAfterFileRevert'
                      : 'ClaudeRewindRestartFailed',
                });
                yield* Deferred.fail(ready, fault);
                return yield* fault;
              }
              const nextHandle = replacementResult.success;

              // Apply model/effort with a 5s bound (R11) so a stalled CLI cannot wedge the lock.
              if (settings.model && nextHandle.setModel) {
                const res = yield* Effect.tryPromise({
                  try: () => nextHandle.setModel!(settings.model!),
                  catch: (error) => (error instanceof Error ? error.message : String(error)),
                }).pipe(
                  Effect.timeoutOption('5 seconds'),
                  Effect.flatMap((opt) =>
                    opt._tag === 'Some' ? Effect.void : Effect.fail('timed out'),
                  ),
                  Effect.result,
                );
                if (res._tag === 'Failure') {
                  const refusedModel = settings.model;
                  settings = { ...settings, model: null };
                  yield* emitSideEvent({
                    _tag: 'Notice',
                    tone: 'warn',
                    code: 'set_model_failed',
                    text: `Claude refused model ${refusedModel} (${res.failure}).`,
                    at: Date.now(),
                  });
                  yield* emitSideEvent({ _tag: 'SettingsChanged', settings });
                }
              }
              if (settings.effort && nextHandle.applyFlagSettings) {
                const res = yield* Effect.tryPromise({
                  try: () => nextHandle.applyFlagSettings!({ effortLevel: settings.effort! }),
                  catch: (error) => (error instanceof Error ? error.message : String(error)),
                }).pipe(
                  Effect.timeoutOption('5 seconds'),
                  Effect.flatMap((opt) =>
                    opt._tag === 'Some' ? Effect.void : Effect.fail('timed out'),
                  ),
                  Effect.result,
                );
                if (res._tag === 'Failure') {
                  const refusedEffort = settings.effort;
                  settings = { ...settings, effort: null };
                  yield* emitSideEvent({
                    _tag: 'Notice',
                    tone: 'warn',
                    code: 'set_effort_failed',
                    text: `Claude refused effort ${refusedEffort} (${res.failure}).`,
                    at: Date.now(),
                  });
                  yield* emitSideEvent({ _tag: 'SettingsChanged', settings });
                }
              }

              // Reset all worker state BEFORE waking the stream continuation via `Deferred.succeed`
              // so `streamForHandle` sees the fresh `currentSessionId`, `tasks`, and trackers (R9).
              if (cut.resumeSessionAt !== undefined) {
                activeResumeSessionAt = cut.resumeSessionAt;
                activeRewindTailUuid = currentTailUuid;
              } else {
                activeResumeSessionAt = undefined;
                activeRewindTailUuid = undefined;
                currentSessionId = null;
              }
              workflowTracker = new ClaudeWorkflowTracker(rebuilt.spawns, rebuilt.workflowMeta);
              seedToolMeta(rebuilt.history);
              backgroundWork = new ClaudeBackgroundWork(toolMeta, readSubagentRun);
              for (const spawn of rebuilt.spawns) backgroundWork.register(spawn);
              backgroundWork.hydrateTaskBindings(rebuilt.spawnIdByTaskId);
              backgroundWork.hydrateParents(rebuilt.history);
              tasks = rebuilt.tasks;
              interruptedCurrentTurn = false;

              yield* Deferred.succeed(ready, nextHandle);
            }),
          );

          return {
            sessionId: currentSessionId,
            history: rebuilt.history,
            spawns: rebuilt.spawns,
            filesReverted,
          };
        }),
    };
  });

/** The last `maxSpawnOutputBytes` of a background task's output file, which Claude Code writes and names. */
const readBackgroundOutputTail: ReadOutputTail = (path) => {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxSpawnOutputBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};
