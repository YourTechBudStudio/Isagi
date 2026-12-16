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
import { Effect, Queue, type Scope, Stream, type Cause } from 'effect';

import type { ApprovalModeId } from '@isagi/shared/contracts';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import {
  boundedListing,
  commandRejectionEvents,
  type DriverCapabilities,
  type InteractionResponse,
  type LastUsedSettings,
  type LiveSdkSessionSource,
  type LiveSdkSettingsUpdate,
  type LiveSdkSourceEvent,
  maxSpawnOutputBytes,
  type PendingInteraction,
  type SessionContextUsage,
  type SessionSettings,
  type WorkerSetupError,
} from '../../drivers/sdk/index.js';
import {
  buildClaudeApprovalModes,
  claudeApprovalModeFromNative,
  claudeBuildModes,
  claudeModeLabel,
  claudeNativePermissionMode,
  markClaudeModeUnavailable,
  nextSaferClaudeMode,
} from './approval-modes.js';
import { attachWith, type SessionStore } from './attach.js';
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
import {
  readClaudeNativeLastUsed,
  resolveClaudeStartupSettings,
  type ClaudeNativeLastUsed,
} from './last-used.js';
import { claudeSkillOf } from './skills.js';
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

    const attached =
      options.sessionId === undefined
        ? {
            cwd: options.cwd,
            history: [],
            spawns: [],
            workflowMeta: [],
            tasks: makeClaudeTaskTracker(),
          }
        : yield* attachWith(store, options.cwd, env)(options.sessionId);

    const workflowTracker = new ClaudeWorkflowTracker(attached.spawns, attached.workflowMeta);
    const backgroundWork = new ClaudeBackgroundWork();
    for (const spawn of attached.spawns) backgroundWork.register(spawn);
    const toolMeta = new Map<string, TrackedToolCallMeta>();
    const tasks = attached.tasks;
    for (const entry of attached.history) {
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
    const pendingResponders = new Map<string, PendingResponder>();

    // Bridge queue for pushing user messages into the single long-lived `query()` process.
    const messageQueue = yield* Queue.unbounded<SDKUserMessage, Cause.Done>();
    // Side-channel queue for events produced outside frame iteration (canUseTool, notices, etc.).
    const sideEvents = yield* Queue.unbounded<LiveSdkSourceEvent, Cause.Done>();

    let openedQuery: ClaudeQueryHandle | null = null;
    let currentSessionId: string | null = options.sessionId ?? null;
    let interruptedCurrentTurn = false;
    let turnBusy = false;
    let heldApprovalMode: ApprovalModeId | null = options.initialSettings?.approvalMode ?? null;
    let nextRequestSeq = 0;

    let capabilities: DriverCapabilities = {
      harness: 'claude',
      protocolLabel: 'Claude Agent SDK',
      models: [],
      approvalModes: buildClaudeApprovalModes(),
      plan: { supported: true, applies: 'now' },
      supportsSteer: true,
      supportsInterrupt: true,
      supportsImages: true,
      updatedAt: new Date().toISOString(),
    };

    let settings: SessionSettings = {
      model: options.initialSettings?.model ?? null,
      effort: options.initialSettings?.effort ?? null,
      approvalMode: options.initialSettings?.approvalMode ?? null,
      effectiveApprovalMode: options.initialSettings?.approvalMode ?? 'ask',
      pendingApprovalMode: null,
      plan: false,
      pendingPlan: null,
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
            buildModes: [...claudeBuildModes(heldApprovalMode, capabilities.approvalModes)],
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

    const ensureQueryStarted = (): Effect.Effect<ClaudeQueryHandle, ToolFault> =>
      Effect.sync(() => openedQuery).pipe(
        Effect.flatMap((existing) => {
          if (existing !== null) return Effect.succeed(existing);
          const promptIterable = Stream.toAsyncIterable(Stream.fromQueue(messageQueue));
          return Effect.try({
            try: () => {
              const handle = queryFn({
                prompt: promptIterable,
                options: queryOptions(connectOptions, {
                  cwd: attached.cwd,
                  resume: options.sessionId,
                }),
              });
              openedQuery = handle;
              return handle;
            },
            catch: () => new ToolFault({ reason: 'ClaudeStartup' }),
          });
        }),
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
      requestedMode: ApprovalModeId,
      isPlan: boolean,
    ): Effect.Effect<LiveSdkSettingsUpdate, ToolFault> =>
      Effect.gen(function* () {
        if (!handle.setPermissionMode) {
          settings = {
            ...settings,
            approvalMode: requestedMode,
            effectiveApprovalMode: requestedMode,
            pendingApprovalMode: null,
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
            approvalMode: isPlan ? settings.approvalMode : requestedMode,
            effectiveApprovalMode: isPlan ? settings.effectiveApprovalMode : requestedMode,
            pendingApprovalMode: null,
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
        capabilities = {
          ...capabilities,
          approvalModes: markClaudeModeUnavailable(
            capabilities.approvalModes,
            requestedMode,
            reason,
          ),
          updatedAt: new Date().toISOString(),
        };
        const fallbackMode = nextSaferClaudeMode(capabilities.approvalModes, requestedMode);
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
          approvalMode: fallbackMode,
          effectiveApprovalMode: fallbackMode,
          pendingApprovalMode: null,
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
        handle.getContextUsage
          ? Effect.tryPromise({
              try: () => handle.getContextUsage!({ detail: 'summary' }),
              catch: () => null,
            }).pipe(Effect.catch(() => Effect.succeed(null)))
          : Effect.succeed(null),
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
          approvalModes: capabilities.approvalModes,
          fixedModel: settings.model,
          fixedEffort: settings.effort,
          fixedApprovalMode: settings.approvalMode,
        });
        settings = {
          ...settings,
          model: resolved.model,
          effort: resolved.effort,
          approvalMode: resolved.approvalMode,
          effectiveApprovalMode: resolved.approvalMode ?? settings.effectiveApprovalMode,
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
          if (initialSettings.approvalMode) {
            heldApprovalMode = initialSettings.approvalMode;
            const update = yield* applyPermissionModeWithFallback(
              handle,
              initialSettings.approvalMode,
              false,
            );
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
            Stream.runForEach((cmd) =>
              encodeClaudeUserMessageEffect(cmd).pipe(
                Effect.flatMap((msg) =>
                  Effect.gen(function* () {
                    turnBusy = true;
                    yield* Queue.offer(messageQueue, msg);
                  }),
                ),
                Effect.catch((fault) =>
                  Effect.gen(function* () {
                    for (const ev of commandRejectionEvents({
                      turnRunning: turnBusy,
                      code: fault.reason,
                      text: `Could not deliver message (${fault.reason}).`,
                    })) {
                      yield* emitSideEvent(ev);
                    }
                  }),
                ),
              ),
            ),
            Effect.forkScoped,
          );

          const exited = () => new ToolFault({ reason: 'ClaudeExited' });
          const frameStream = runTracker(
            Stream.fromAsyncIterable(readOnlyIterable(handle), exited).pipe(
              Stream.concat(Stream.fail(exited())),
            ),
            initialTurnState(options.sessionId === undefined),
            {
              toolMeta,
              tasks,
              wasInterrupted: () => interruptedCurrentTurn,
              onFrame: (frame) =>
                Effect.gen(function* () {
                  const extra: LiveSdkSourceEvent[] = [];
                  const raw = frame as unknown as Readonly<Record<string, unknown>>;

                  if (frame.type === 'system' && frame.subtype === 'init') {
                    currentSessionId = frame.session_id;
                    const initModel =
                      typeof raw['model'] === 'string' && raw['model'].length > 0
                        ? raw['model']
                        : null;
                    const mode = claudeApprovalModeFromNative(
                      typeof raw['permissionMode'] === 'string' ? raw['permissionMode'] : undefined,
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
                        effectiveApprovalMode: mode,
                        pendingApprovalMode: null,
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
                    const mode = claudeApprovalModeFromNative(
                      typeof raw['permissionMode'] === 'string' ? raw['permissionMode'] : undefined,
                    );
                    if (mode === 'plan') {
                      settings = { ...settings, plan: true, pendingPlan: null };
                      extra.push({ _tag: 'SettingsChanged', settings });
                    } else if (mode !== null) {
                      heldApprovalMode = mode;
                      settings = {
                        ...settings,
                        effectiveApprovalMode: mode,
                        pendingApprovalMode: null,
                        plan: false,
                        pendingPlan: null,
                      };
                      extra.push({ _tag: 'SettingsChanged', settings });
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
                    const costUsd =
                      typeof raw['total_cost_usd'] === 'number' ? raw['total_cost_usd'] : null;
                    const modelUsage = raw['modelUsage'] as
                      | Readonly<Record<string, Readonly<Record<string, unknown>>>>
                      | undefined;
                    let inputTokens = 0;
                    let cacheRead = 0;
                    let cacheCreation = 0;
                    let outputTokens = 0;
                    let contextWindow = 200_000;
                    if (modelUsage && typeof modelUsage === 'object') {
                      for (const usage of Object.values(modelUsage)) {
                        if (typeof usage['inputTokens'] === 'number')
                          inputTokens += usage['inputTokens'];
                        if (typeof usage['cacheReadInputTokens'] === 'number')
                          cacheRead += usage['cacheReadInputTokens'];
                        if (typeof usage['cacheCreationInputTokens'] === 'number')
                          cacheCreation += usage['cacheCreationInputTokens'];
                        if (typeof usage['outputTokens'] === 'number')
                          outputTokens += usage['outputTokens'];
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
                    if (handle.getContextUsage) {
                      const summary = yield* Effect.tryPromise({
                        try: () => handle.getContextUsage!({ detail: 'summary' }),
                        catch: () => null,
                      }).pipe(Effect.catch(() => Effect.succeed(null)));
                      if (summary !== null) {
                        context = {
                          ...mapClaudeContextUsage(summary),
                          inputTokens: totalInput > 0 ? inputTokens : null,
                          cachedTokens: cacheRead > 0 ? cacheRead : null,
                          outputTokens: outputTokens > 0 ? outputTokens : null,
                        };
                      }
                    }
                    if (context === null && totalInput > 0) {
                      const usedTokens = totalInput + outputTokens;
                      context = {
                        usedTokens,
                        maxTokens: contextWindow,
                        percentage: Math.min(100, Math.round((usedTokens / contextWindow) * 100)),
                        autoCompactAtPercent: null,
                        inputTokens,
                        cachedTokens: cacheRead,
                        outputTokens,
                      };
                    }
                    if (context !== null) {
                      extra.push({
                        _tag: 'ContextUpdated',
                        context,
                        sessionCostUsd: costUsd,
                        cacheHitRate,
                      });
                    }
                  }

                  return extra;
                }),
            },
          );

          return Stream.merge(
            frameStream.pipe(
              Stream.tap((ev) =>
                Effect.sync(() => {
                  if (ev._tag === 'Settled') {
                    turnBusy = false;
                  }
                  if (ev._tag === 'SpawnUpserted' && ev.spawn.kind !== 'workflow') {
                    backgroundWork.register(ev.spawn);
                  }
                }),
              ),
            ),
            Stream.fromQueue(sideEvents),
          );
        }),
      );

    const respondToPrompt = (
      requestId: string,
      response: InteractionResponse,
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
            if (openedQuery) {
              const update = yield* applyPermissionModeWithFallback(
                openedQuery,
                response.buildMode,
                false,
              );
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
          } else {
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'plan',
              outcome: 'revised',
              summary: response.feedback,
            });
            pending.resolve({ behavior: 'deny', message: response.feedback });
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
      respondToPrompt,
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
      setApprovalMode: (modeId) =>
        Effect.gen(function* () {
          // While Plan mode is active, hold the requested approval mode without dropping out of Plan.
          if (!openedQuery || settings.plan) {
            heldApprovalMode = modeId;
            settings = { ...settings, approvalMode: modeId };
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
