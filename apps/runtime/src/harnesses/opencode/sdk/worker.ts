/**
 * OpenCode v2 `LiveSdkSessionSource` worker (`program-design.md` §3.3, §4.1, §4.2).
 *
 * Binds the private `opencode serve --stdio` server, the single `actionQueue` reducer fiber,
 * fallback timer fiber, SSE reconnect fiber, and prompt input fiber to `openSession`'s `Scope`.
 */
import { readFileSync } from 'node:fs';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { SkillsUnavailable } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Cause, Deferred, Effect, Exit, Fiber, Option, Queue, type Scope, Stream } from 'effect';

import type {
  DriverCapabilities,
  LiveSdkPromptCommand,
  LiveSdkSessionSource,
  LiveSdkSettingsUpdate,
  LiveSdkSourceCommand,
  LiveSdkSourceEvent,
  ModelCapability,
  ResolvedAttachment,
  SdkHandshakeResult,
  SdkSessionContext,
  SessionSettings,
} from '../../drivers/sdk/contract.js';
import type { LastUsedSettings } from '../../drivers/sdk/last-used-settings.js';
import { COMPACTION_NOTICE_CODES, type WorkerSetupError } from '../../drivers/sdk/shared.js';
import { HarnessAdapterError } from '../../types.js';
import {
  buildAgentModelMap,
  buildAgentOptionGroup,
  buildOpenCodeDriverCapabilities,
  contextFromUsageEndpoint,
  filterSelectableAgents,
  mapOpenCodeModels,
  mapOpenCodeSkills,
  normalizeStoredAliasModel,
  OPENCODE_AGENT_OPTION_KEY,
  type OpenCodeContextCalibration,
  pollOpenCodeCatalogWarmup,
  toOpenCodeModelId,
  toOpenCodeModelRef,
} from './capabilities.js';
import {
  createOpenCodeClient,
  OpenCodeHttpError,
  type OpenCodeAgentInfo,
  type OpenCodeClient,
  type OpenCodeClientError,
  type OpenCodeModelRef,
  type OpenCodePromptFileAttachment,
  type OpenCodeV2Event,
} from './client.js';
import { hydrateOpenCodeSession, type HydratedOpenCodeSession } from './hydrate.js';
import {
  coerceAndPruneFormAnswers,
  projectFormToInteraction,
  projectPermissionToInteraction,
} from './interactions.js';
import { readOpenCodeNativeLastUsed, resolveOpenCodeStartupSettings } from './last-used.js';
import { executeOpenCodeRewind, previewOpenCodeRewind } from './rewind.js';
import { openOpenCodeServer, type OpenCodeServerHandle } from './server.js';
import {
  createInitialOpenCodeTurnState,
  stepOpenCodeTurn,
  type InterruptDecision,
  type OpenCodeTurnAction,
  type OpenCodeTurnEffect,
  type OpenCodeTurnState,
} from './turn.js';

const DEFAULT_SSE_RECONNECT_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000];
const SERVER_EXIT_RACE_MS = 50;

export interface OpenCodeWorkerSourceOptions {
  readonly cwd: string;
  readonly executable: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly sessionId?: string | undefined;
  readonly initialSettings?: SdkSessionContext['initialSettings'] | undefined;
  readonly lastUsedSettings?: LastUsedSettings | undefined;
  readonly onQuotaObserved: SdkSessionContext['onQuotaObserved'];
  /** Test seam: inject a pre-started server handle instead of spawning `opencode serve`. */
  readonly server?: OpenCodeServerHandle | undefined;
  /** Test seam: inject a custom client instead of creating one over `fetch`. */
  readonly client?: OpenCodeClient | undefined;
  /** Test seam: override `/api/model` warmup poll delays. */
  readonly warmupDelaysMs?: readonly number[] | undefined;
  /** Test seam: override SSE reconnect backoff delays. */
  readonly sseReconnectDelaysMs?: readonly number[] | undefined;
  /** Test seam: override state dir for `model.json` native last-used reader. */
  readonly stateDir?: string | undefined;
  /** Test seam: override auto-compaction stored-id lookup timeout (defaults to 2000ms). */
  readonly compactionLookupTimeoutMs?: number | undefined;
}

function encodeAttachmentsToDataUris(
  attachments: readonly ResolvedAttachment[],
): Effect.Effect<readonly OpenCodePromptFileAttachment[], ToolFault> {
  return Effect.try({
    try: () => {
      const result: OpenCodePromptFileAttachment[] = [];
      for (const attachment of attachments) {
        const bytes = readFileSync(attachment.diskPath);
        const base64 = bytes.toString('base64');
        result.push({
          uri: `data:${attachment.mimeType};base64,${base64}`,
          mimeType: attachment.mimeType,
          ...(attachment.filename ? { name: attachment.filename } : {}),
        });
      }
      return result;
    },
    catch: () => new ToolFault({ reason: 'AttachmentUnreadable' }),
  });
}

function formatPromptWithModifiers(cmd: LiveSdkPromptCommand): {
  readonly text: string;
  readonly skills: readonly string[];
} {
  const skills = cmd.modifiers.map((mod) => mod.name);
  return {
    text: cmd.prompt,
    skills,
  };
}

function mapClientErrorToToolFault(prefix: string, error: OpenCodeClientError): ToolFault {
  return new ToolFault({ reason: `${prefix}: ${error.message}` });
}

export function openCodeWorkerSource(
  options: OpenCodeWorkerSourceOptions,
): Effect.Effect<LiveSdkSessionSource, HarnessAdapterError | WorkerSetupError, Scope.Scope> {
  return Effect.gen(function* () {
    const sessionScope = yield* Effect.scope;
    const server =
      options.server ??
      (yield* openOpenCodeServer({
        executable: options.executable,
        cwd: options.cwd,
        environment: options.environment,
      }));
    const client =
      options.client ??
      createOpenCodeClient({
        baseUrl: server.baseUrl,
        authHeader: server.authHeader,
        directory: server.directory,
      });

    // Strict validation of explicit workflow `opencode.agent` during `openSession` so an unknown
    // agent fails launch synchronously (caching the agent list so `handshake` reuses it).
    let cachedAgents: readonly OpenCodeAgentInfo[] | undefined;
    const explicitAgentId =
      options.initialSettings?.optionSources?.['agent'] === 'explicit'
        ? options.initialSettings.options?.['agent']
        : undefined;

    if (explicitAgentId !== undefined) {
      const fetchedAgents = yield* client
        .getAgents()
        .pipe(
          Effect.mapError(
            (err) =>
              new HarnessAdapterError(
                'unsupported_harness',
                `Failed to query OpenCode agents during launch: ${err.message}`,
              ),
          ),
        );
      cachedAgents = fetchedAgents;
      const selectable = filterSelectableAgents(fetchedAgents);
      if (!selectable.some((agent) => agent.id === explicitAgentId)) {
        return yield* new HarnessAdapterError(
          'invalid_launch_options',
          `Unknown or non-selectable OpenCode agent "${explicitAgentId}".`,
        );
      }
    }

    // Resume hydration (runs in `openSession` so `initialHistory`, `initialSpawns`, and `404` ->
    // `WorkerSetupError('SessionNotFound')` are ready before `makeLiveSdkSession` starts).
    let hydrated: HydratedOpenCodeSession | null = null;
    let resumeAgentFallbackNotice: string | null = null;
    let aliasNormalizationFailed = false;
    let aliasNormalizationNoticeEmitted = false;

    if (options.sessionId !== undefined) {
      const [hydratedSession, resumeAgents] = yield* Effect.all(
        [
          hydrateOpenCodeSession(client, options.sessionId, {
            mode: 'resume',
            normalizeAlias: true,
          }),
          cachedAgents !== undefined
            ? Effect.succeed(cachedAgents)
            : client
                .getAgents()
                .pipe(Effect.catch(() => Effect.succeed([] as readonly OpenCodeAgentInfo[]))),
        ],
        { concurrency: 'unbounded' },
      );
      hydrated = hydratedSession;
      aliasNormalizationFailed = hydratedSession.aliasNormalizationFailed;
      if (cachedAgents === undefined && resumeAgents.length > 0) {
        cachedAgents = resumeAgents;
      }
      const selectable = filterSelectableAgents(resumeAgents);
      const storedAgent = hydratedSession.sessionInfo.agent;
      if (
        selectable.length > 0 &&
        (storedAgent === null || !selectable.some((agent) => agent.id === storedAgent))
      ) {
        const fallbackAgent = selectable[0]!.id;
        resumeAgentFallbackNotice =
          storedAgent === null
            ? `Resumed OpenCode session had no saved agent; using default "${fallbackAgent}".`
            : `Saved OpenCode agent "${storedAgent}" is no longer selectable; using default "${fallbackAgent}".`;
      }
    }

    // Mutable driver state owned sequentially by the reducer fiber + control methods
    let rootSessionId: string | null = options.sessionId ?? null;
    let connected = false;
    let closing = false;
    const isClosing = () => closing;
    let selectableAgents: readonly OpenCodeAgentInfo[] = cachedAgents
      ? filterSelectableAgents(cachedAgents)
      : [];
    let agentModels: ReadonlyMap<string, OpenCodeModelRef> = buildAgentModelMap(selectableAgents);
    let defaultAgentId: string | null = selectableAgents[0]?.id ?? null;
    let catalogModels: readonly ModelCapability[] = [];
    const modelContextLimits = new Map<string, number>();

    let handshakeAgent: string | null = null;
    let handshakeModel: string | null = null;
    let handshakeEffort: string | null = null;

    let turnOpeningUserMessageIds: string[] = hydrated
      ? [...hydrated.turnOpeningUserMessageIds]
      : [];
    let allUserMessageIds: string[] = hydrated ? [...hydrated.allUserMessageIds] : [];

    const initialSessionSettings: SessionSettings = {
      model: hydrated?.normalizedModel ? toOpenCodeModelId(hydrated.normalizedModel) : null,
      effort:
        hydrated?.normalizedModel?.variant && hydrated.normalizedModel.variant !== 'default'
          ? hydrated.normalizedModel.variant
          : null,
      options: {},
      effectiveOptions: {},
      pendingOptions: {},
      plan: false,
      pendingPlan: null,
    };

    let lastContextCalibration: OpenCodeContextCalibration | null =
      hydrated?.contextCalibration ?? null;

    let turnState: OpenCodeTurnState = createInitialOpenCodeTurnState({
      rootSessionId,
      settings: initialSessionSettings,
      children: hydrated?.children,
      shells: hydrated?.shells,
      emittedEntryKeys: hydrated?.emittedEntryKeys,
      lastContext: hydrated?.context ?? null,
      lastAutoCompactAtTokens: hydrated?.autoCompactAtTokens ?? null,
      cacheHitRate: hydrated?.cacheHitRate ?? null,
      pendingPermissions: hydrated
        ? new Map(hydrated.pendingPermissions.map((p) => [p.id, p]))
        : undefined,
      pendingForms: hydrated ? new Map(hydrated.pendingForms.map((f) => [f.id, f])) : undefined,
    });

    const actionQueue = yield* Queue.unbounded<OpenCodeTurnAction>();
    const outQueueRef: { current: Queue.Queue<LiveSdkSourceEvent> | null } = { current: null };
    const fallbackFiberRef: { current: Fiber.Fiber<void> | null } = { current: null };
    const reducerFaultDeferred = yield* Deferred.make<ToolFault>();

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closing = true;
      }),
    );

    const offerOut = (event: LiveSdkSourceEvent): Effect.Effect<void> => {
      const q = outQueueRef.current;
      return q !== null ? Queue.offer(q, event).pipe(Effect.asVoid) : Effect.void;
    };

    const getCurrentSettingsFromReducer = (): Effect.Effect<SessionSettings, ToolFault> =>
      Effect.gen(function* () {
        const reply = yield* Deferred.make<SessionSettings>();
        yield* Queue.offer(actionQueue, { _tag: 'GetCurrentSettings', reply });
        return yield* Deferred.await(reply).pipe(
          Effect.timeoutOption('5 seconds'),
          Effect.flatMap((opt) =>
            Option.isSome(opt)
              ? Effect.succeed(opt.value)
              : Effect.fail(new ToolFault({ reason: 'OpenCodeReducerTimeout' })),
          ),
        );
      });

    const runTurnEffect = (effect: OpenCodeTurnEffect): Effect.Effect<void> => {
      switch (effect._tag) {
        case 'StartFallback':
          return Effect.gen(function* () {
            if (fallbackFiberRef.current !== null) {
              yield* Fiber.interrupt(fallbackFiberRef.current);
              fallbackFiberRef.current = null;
            }
            const fiber = yield* Effect.sleep(`${effect.delayMs} millis`).pipe(
              Effect.andThen(
                Queue.offer(actionQueue, {
                  _tag: 'FallbackElapsed',
                  fallbackId: effect.fallbackId,
                }),
              ),
              Effect.asVoid,
              Effect.forkIn(sessionScope),
            );
            fallbackFiberRef.current = fiber;
          });

        case 'CancelFallback':
          return Effect.gen(function* () {
            if (fallbackFiberRef.current !== null) {
              yield* Fiber.interrupt(fallbackFiberRef.current);
              fallbackFiberRef.current = null;
            }
          });

        case 'RefreshJobs':
          return client.listJobs(effect.rootSessionId, { descendants: true }).pipe(
            Effect.result,
            Effect.flatMap((res) => {
              if (res._tag === 'Failure') {
                return Effect.logWarning('Failed to refresh OpenCode descendant jobs').pipe(
                  Effect.annotateLogs({
                    harness: 'opencode',
                    sessionId: effect.rootSessionId,
                    reason: res.failure.message,
                  }),
                  Effect.andThen(
                    Queue.offer(actionQueue, {
                      _tag: 'JobsRefreshed',
                      refreshId: effect.refreshId,
                      ok: false,
                      runningJobIds: new Set<string>(),
                      nowMs: Date.now(),
                    }),
                  ),
                );
              }
              const running = new Set<string>();
              for (const job of res.success) {
                if (
                  job.status === 'running' ||
                  job.status === 'pending' ||
                  job.status === 'queued'
                ) {
                  running.add(job.id);
                }
              }
              return Queue.offer(actionQueue, {
                _tag: 'JobsRefreshed',
                refreshId: effect.refreshId,
                ok: true,
                runningJobIds: running,
                nowMs: Date.now(),
              });
            }),
            Effect.asVoid,
            Effect.forkIn(sessionScope),
            Effect.asVoid,
          );

        case 'RefreshContext':
          return client.getContextUsage(effect.rootSessionId).pipe(
            Effect.result,
            Effect.flatMap((res) => {
              if (res._tag === 'Failure') {
                return Effect.logWarning('Failed to fetch OpenCode context usage').pipe(
                  Effect.annotateLogs({
                    harness: 'opencode',
                    sessionId: effect.rootSessionId,
                    reason: res.failure.message,
                  }),
                );
              }
              const usageRaw = res.success;
              if (usageRaw === null) return Effect.void;
              const derived = contextFromUsageEndpoint(
                usageRaw,
                turnState.activeModelLimitContext,
                lastContextCalibration,
              );
              lastContextCalibration = derived.calibration;
              return Queue.offer(actionQueue, {
                _tag: 'ContextFetched',
                usage: derived.context,
                autoCompactAtTokens: derived.autoCompactAtTokens,
                cacheHitRate: derived.cacheHitRate,
              }).pipe(Effect.asVoid);
            }),
            Effect.forkIn(sessionScope),
            Effect.asVoid,
          );

        case 'RefreshAgents':
          return client.getAgents().pipe(
            Effect.result,
            Effect.flatMap((res) => {
              if (res._tag === 'Failure') {
                return Effect.logWarning('Failed to refresh OpenCode agents list').pipe(
                  Effect.annotateLogs({
                    harness: 'opencode',
                    sessionId: rootSessionId ?? 'none',
                    reason: res.failure.message,
                  }),
                );
              }
              const agents = res.success;
              // Driver-local agent catalog (deliberately outside pure turn-reducer state;
              // SettingsChanged emission itself is routed through `AgentsRefreshed` below).
              selectableAgents = filterSelectableAgents(agents);
              agentModels = buildAgentModelMap(selectableAgents);
              defaultAgentId = selectableAgents[0]?.id ?? null;
              const activeAgent = turnState.currentSettings.options[OPENCODE_AGENT_OPTION_KEY];
              const unavailableCurrent =
                activeAgent && !selectableAgents.some((a) => a.id === activeAgent)
                  ? activeAgent
                  : null;
              const agentGroup = buildAgentOptionGroup(selectableAgents, {
                defaultAgentId,
                unavailableCurrentAgentId: unavailableCurrent,
              });
              const capabilities: DriverCapabilities = buildOpenCodeDriverCapabilities(
                catalogModels,
                agentGroup,
              );
              return Queue.offer(actionQueue, {
                _tag: 'AgentsRefreshed',
                capabilities,
              }).pipe(Effect.asVoid);
            }),
            Effect.forkIn(sessionScope),
            Effect.asVoid,
          );

        case 'QuotaObserved':
          return options
            .onQuotaObserved({
              harness: 'opencode',
              rejected: effect.rejected,
              resetsAt: effect.resetsAt,
            })
            .pipe(
              Effect.catch(() => Effect.void),
              Effect.forkIn(sessionScope),
              Effect.asVoid,
            );

        case 'ResolveInterrupt':
          return Deferred.succeed(effect.reply, effect.decision).pipe(Effect.asVoid);

        case 'ResolveSettings':
          return Deferred.succeed(effect.reply, effect.settings).pipe(Effect.asVoid);

        case 'LookupAutoCompactionId': {
          const timeoutMs = options.compactionLookupTimeoutMs ?? 2_000;
          return Effect.gen(function* () {
            const lookupResult = yield* client
              .listMessages(effect.rootSessionId, { limit: 20 })
              .pipe(Effect.timeoutOption(`${timeoutMs} millis`), Effect.result);
            let compactionId: string | null = null;
            if (lookupResult._tag === 'Success' && lookupResult.success._tag === 'Some') {
              const candidates = lookupResult.success.value.data.filter((msg) => {
                if (msg['type'] !== 'compaction') return false;
                if (msg['reason'] !== 'auto') return false;
                const status = msg['status'];
                if (status !== 'running' && status !== 'completed') return false;
                const id = typeof msg['id'] === 'string' ? msg['id'] : '';
                if (id.length === 0) return false;
                return !turnState.emittedEntryKeys.has(`compaction:${id}`);
              });
              if (candidates.length === 1 && typeof candidates[0]?.['id'] === 'string') {
                compactionId = candidates[0]['id'];
              } else {
                yield* Effect.logWarning(
                  'OpenCode auto-compaction stored id lookup was not unique; using local id',
                ).pipe(
                  Effect.annotateLogs({
                    harness: 'opencode',
                    sessionId: effect.rootSessionId,
                    candidateCount: candidates.length,
                  }),
                );
              }
            } else {
              yield* Effect.logWarning(
                'OpenCode auto-compaction stored id lookup failed or timed out; using local id',
              ).pipe(
                Effect.annotateLogs({
                  harness: 'opencode',
                  sessionId: effect.rootSessionId,
                  timedOut: lookupResult._tag === 'Success',
                }),
              );
            }
            yield* Queue.offer(actionQueue, {
              _tag: 'AutoCompactionIdResolved',
              lookupId: effect.lookupId,
              compactionId,
              nowMs: Date.now(),
            });
          }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
        }

        case 'LogFallbackSettled':
          return Effect.logWarning('OpenCode turn settled via undelivered-inbox fallback').pipe(
            Effect.annotateLogs({
              harness: 'opencode',
              sessionId: effect.sessionId ?? 'unknown',
              pendingInboxIds: effect.pendingInboxIds.join(','),
            }),
          );
      }
    };

    // Start the single reducer fiber inside `openSession`'s Scope (NOT deferred to `connect`)
    // so pre-connect `interrupt` on a fresh pane returns cleanly without deadlocking.
    // Supervise unexpected defects so a dead reducer faults the session instead of hanging.
    yield* Effect.forever(
      Effect.gen(function* () {
        const action = yield* Queue.take(actionQueue);
        if (action._tag === 'SseEvent' && action.event.type === 'session.compaction.failed') {
          const data = action.event.data;
          const rawErr =
            typeof data['error'] === 'object' && data['error'] !== null
              ? (data['error'] as Record<string, unknown>)
              : null;
          const errorType = typeof rawErr?.['type'] === 'string' ? rawErr['type'] : null;
          if (errorType !== 'aborted' && errorType !== 'compaction.unavailable') {
            yield* Effect.logWarning('OpenCode compaction failed').pipe(
              Effect.annotateLogs({
                sessionId:
                  typeof data['sessionID'] === 'string' ? data['sessionID'] : rootSessionId,
                errorType,
                errorMessage: typeof rawErr?.['message'] === 'string' ? rawErr['message'] : null,
              }),
            );
          }
        }
        const result = stepOpenCodeTurn(turnState, action);
        turnState = result.state;
        for (const ev of result.events) {
          yield* offerOut(ev);
        }
        for (const eff of result.effects) {
          yield* runTurnEffect(eff);
        }
      }),
    ).pipe(
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit) || isClosing() || Cause.hasInterruptsOnly(exit.cause)) {
          return Effect.void;
        }
        return Effect.logError('OpenCode turn reducer fiber terminated unexpectedly').pipe(
          Effect.annotateLogs({
            harness: 'opencode',
            sessionId: rootSessionId ?? 'none',
            reason: Cause.pretty(exit.cause),
          }),
          Effect.andThen(
            Deferred.succeed(
              reducerFaultDeferred,
              new ToolFault({ reason: 'OpenCodeReducerFailed' }),
            ),
          ),
          Effect.asVoid,
        );
      }),
      Effect.forkIn(sessionScope),
    );

    const handshake: Effect.Effect<SdkHandshakeResult, ToolFault> = Effect.gen(function* () {
      const snapshot = yield* pollOpenCodeCatalogWarmup(client, {
        cachedAgents,
        delaysMs: options.warmupDelaysMs,
      }).pipe(Effect.mapError((err) => mapClientErrorToToolFault('OpenCodeHandshakeFailed', err)));

      if (!snapshot.warmedUp && snapshot.rawModels.length === 0) {
        yield* Effect.logInfo('OpenCode model catalog remained empty after warmup poll').pipe(
          Effect.annotateLogs({ harness: 'opencode' }),
        );
      }

      catalogModels = mapOpenCodeModels(snapshot.rawModels, snapshot.providers);
      modelContextLimits.clear();
      for (const m of snapshot.rawModels) {
        if (m.enabled && m.limitContext > 0) {
          modelContextLimits.set(toOpenCodeModelId(m), m.limitContext);
        }
      }

      selectableAgents = filterSelectableAgents(snapshot.agents);
      agentModels = buildAgentModelMap(selectableAgents);
      defaultAgentId = selectableAgents[0]?.id ?? null;

      let resolvedAgent: string | null = defaultAgentId;
      if (hydrated !== null) {
        const storedAgent = hydrated.sessionInfo.agent;
        if (storedAgent !== null && selectableAgents.some((a) => a.id === storedAgent)) {
          resolvedAgent = storedAgent;
        }
      } else {
        const requestedAgent = options.initialSettings?.options?.[OPENCODE_AGENT_OPTION_KEY];
        if (requestedAgent && selectableAgents.some((a) => a.id === requestedAgent)) {
          resolvedAgent = requestedAgent;
        }
      }

      const agentGroup = buildAgentOptionGroup(selectableAgents, {
        defaultAgentId,
      });
      const capabilities = buildOpenCodeDriverCapabilities(catalogModels, agentGroup);

      let resolvedModel: string | null = null;
      let resolvedEffort: string | null = null;

      if (hydrated !== null) {
        // Re-check stored alias normalization with the full catalog (drops unrecognized variants like TUI `thinking`).
        const norm = normalizeStoredAliasModel(hydrated.normalizedModel, catalogModels);
        if (norm !== null) {
          if (aliasNormalizationFailed && norm.wasAlias && rootSessionId !== null) {
            const retryRes = yield* client
              .setModel(rootSessionId, norm.normalized)
              .pipe(Effect.result);
            if (retryRes._tag === 'Success') {
              aliasNormalizationFailed = false;
              resolvedModel = toOpenCodeModelId(norm.normalized);
              resolvedEffort =
                norm.normalized.variant && norm.normalized.variant !== 'default'
                  ? norm.normalized.variant
                  : null;
            } else {
              // Keep the actual stored model so the picker does not claim the base model is active.
              resolvedModel =
                hydrated.normalizedModel !== null
                  ? toOpenCodeModelId(hydrated.normalizedModel)
                  : null;
              resolvedEffort =
                hydrated.normalizedModel?.variant && hydrated.normalizedModel.variant !== 'default'
                  ? hydrated.normalizedModel.variant
                  : null;
              if (!aliasNormalizationNoticeEmitted && outQueueRef.current !== null) {
                aliasNormalizationNoticeEmitted = true;
                yield* offerOut({
                  _tag: 'Notice',
                  tone: 'warn',
                  code: 'set_model_failed',
                  text: 'Failed to normalize resumed OpenCode alias model; select a model before sending.',
                  at: Date.now(),
                });
              }
            }
          } else {
            resolvedModel = toOpenCodeModelId(norm.normalized);
            resolvedEffort =
              norm.normalized.variant && norm.normalized.variant !== 'default'
                ? norm.normalized.variant
                : null;
            if (
              hydrated.normalizedModel?.variant &&
              norm.normalized.variant !== hydrated.normalizedModel.variant &&
              rootSessionId !== null
            ) {
              yield* client
                .setModel(rootSessionId, norm.normalized)
                .pipe(Effect.catch(() => Effect.void));
            }
          }
        }
      } else {
        const native = readOpenCodeNativeLastUsed({
          environment: options.environment,
          stateDir: options.stateDir,
        });
        if (native.readError !== undefined) {
          yield* Effect.logDebug('Failed reading OpenCode native last-used model.json').pipe(
            Effect.annotateLogs({
              harness: 'opencode',
              reason: native.readError,
            }),
          );
        }

        const defaultModelId = snapshot.defaultModel
          ? toOpenCodeModelId(snapshot.defaultModel)
          : null;

        const startup = resolveOpenCodeStartupSettings({
          isagiLastUsed: options.lastUsedSettings,
          native,
          models: catalogModels,
          fixedModel: options.initialSettings?.model,
          fixedEffort: options.initialSettings?.effort,
          defaultModel: defaultModelId,
        });
        resolvedModel = startup.model;
        resolvedEffort = startup.effort;
      }

      const resolvedOptions: Readonly<Record<string, string>> =
        resolvedAgent !== null ? { [OPENCODE_AGENT_OPTION_KEY]: resolvedAgent } : {};

      const settings: SessionSettings = {
        model: resolvedModel,
        effort: resolvedEffort,
        options: resolvedOptions,
        effectiveOptions: resolvedOptions,
        pendingOptions: {},
        plan: false,
        pendingPlan: null,
      };

      handshakeAgent = resolvedAgent;
      handshakeModel = resolvedModel;
      handshakeEffort = resolvedEffort;

      const limitContext =
        resolvedModel !== null ? (modelContextLimits.get(resolvedModel) ?? 0) : 0;
      yield* Queue.offer(actionQueue, { _tag: 'SetModelContextLimit', limitContext });
      yield* Queue.offer(actionQueue, { _tag: 'SetCurrentSettings', settings });

      return {
        capabilities,
        settings,
        context: hydrated?.context ?? null,
      };
    });

    const discoverSkills = client.getSkills().pipe(
      Effect.map(mapOpenCodeSkills),
      Effect.mapError(() => new SkillsUnavailable({ reason: 'Failed' })),
    );

    const connectReady = yield* Deferred.make<void>();
    const connect = (
      input: Stream.Stream<LiveSdkSourceCommand>,
      initialSettings: SessionSettings,
    ): Stream.Stream<LiveSdkSourceEvent, ToolFault> =>
      Stream.callback<LiveSdkSourceEvent, ToolFault>((emit) =>
        Effect.gen(function* () {
          const outQueue = yield* Queue.unbounded<LiveSdkSourceEvent>();
          const faultDeferred = yield* Deferred.make<ToolFault>();
          outQueueRef.current = outQueue;
          connected = true;

          // Register teardown directly on the stream's own Scope (no hand-built Scope.fork).
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              outQueueRef.current = null;
              connected = false;
            }),
          );

          const reconnectDelays = options.sseReconnectDelaysMs ?? DEFAULT_SSE_RECONNECT_DELAYS_MS;

          // Emit any pending Resume notices & interactions immediately
          if (resumeAgentFallbackNotice !== null) {
            const text = resumeAgentFallbackNotice;
            resumeAgentFallbackNotice = null;
            yield* Queue.offer(outQueue, {
              _tag: 'Notice',
              tone: 'warn',
              code: 'option_fallback',
              text,
              at: Date.now(),
            });
          }
          if (aliasNormalizationFailed && !aliasNormalizationNoticeEmitted) {
            aliasNormalizationNoticeEmitted = true;
            yield* Queue.offer(outQueue, {
              _tag: 'Notice',
              tone: 'warn',
              code: 'set_model_failed',
              text: 'Failed to normalize resumed OpenCode alias model; select a model before sending.',
              at: Date.now(),
            });
          }
          if (hydrated !== null) {
            const nowMs = Date.now();
            for (const perm of hydrated.pendingPermissions) {
              yield* Queue.offer(outQueue, {
                _tag: 'InteractionRequested',
                interaction: projectPermissionToInteraction(perm, undefined, nowMs),
              });
            }
            for (const form of hydrated.pendingForms) {
              yield* Queue.offer(outQueue, {
                _tag: 'InteractionRequested',
                interaction: projectFormToInteraction(form, nowMs),
              });
            }
          }

          // Volatile SSE loop: subscribe-before-hydrate on reconnect so zero events in the gap are lost.
          const sseFiber = Effect.gen(function* () {
            let attempt = 0;
            let needsRehydrate = false;
            while (!isClosing()) {
              let buffering = needsRehydrate && rootSessionId !== null;
              const bufferedEvents: OpenCodeV2Event[] = [];
              const openedDeferred = yield* Deferred.make<void>();
              const rehydrateDoneDeferred = yield* Deferred.make<void>();

              const streamEffect = client
                .streamEvents({
                  onOpen: () => {
                    Deferred.doneUnsafe(openedDeferred, Exit.void);
                  },
                })
                .pipe(
                  Stream.runForEach((event) => {
                    attempt = 0;
                    if (buffering) {
                      bufferedEvents.push(event);
                      return Effect.void;
                    }
                    return Queue.offer(actionQueue, {
                      _tag: 'SseEvent',
                      event,
                      nowMs: Date.now(),
                    }).pipe(Effect.asVoid);
                  }),
                  Effect.result,
                );

              let streamResult:
                | Exit.Exit<void, OpenCodeClientError>
                | { readonly _tag: 'Success' }
                | { readonly _tag: 'Failure'; readonly failure: OpenCodeClientError };
              if (buffering) {
                const sid = rootSessionId!;
                const rehydrateFiber = yield* Deferred.await(openedDeferred).pipe(
                  Effect.andThen(
                    hydrateOpenCodeSession(client, sid, {
                      mode: 'reconnect',
                      catalogModels,
                      fallbackMaxTokens: turnState.activeModelLimitContext,
                      normalizeAlias: false,
                    }).pipe(
                      Effect.result,
                      Effect.flatMap((res) => {
                        if (res._tag === 'Failure') {
                          return Effect.logWarning(
                            'Failed to re-hydrate OpenCode session after SSE reconnect',
                          ).pipe(
                            Effect.annotateLogs({
                              harness: 'opencode',
                              sessionId: sid,
                              reason: res.failure.reason,
                            }),
                          );
                        }
                        const rehydrated = res.success;
                        turnOpeningUserMessageIds = [...rehydrated.turnOpeningUserMessageIds];
                        allUserMessageIds = [...rehydrated.allUserMessageIds];
                        return Queue.offer(actionQueue, {
                          _tag: 'HydratedDiff',
                          diff: rehydrated.diff,
                          nowMs: Date.now(),
                        }).pipe(Effect.asVoid);
                      }),
                    ),
                  ),
                  Effect.andThen(
                    // Drain buffered live events and flip `buffering = false` synchronously with
                    // zero yield points so live SSE frames can never overtake buffered ones.
                    Effect.sync(() => {
                      const drained = bufferedEvents.splice(0, bufferedEvents.length);
                      const nowMs = Date.now();
                      for (const ev of drained) {
                        Queue.offerUnsafe(actionQueue, {
                          _tag: 'SseEvent',
                          event: ev,
                          nowMs,
                        });
                      }
                      buffering = false;
                    }),
                  ),
                  Effect.ensuring(Deferred.succeed(rehydrateDoneDeferred, undefined)),
                  Effect.forkScoped,
                );
                streamResult = yield* streamEffect;
                yield* Fiber.interrupt(rehydrateFiber);
                needsRehydrate = false;
              } else {
                streamResult = yield* streamEffect;
              }

              if (isClosing()) return;

              // Check if the server process exited (racing 50 ms on server.exit)
              const exitOpt = yield* Deferred.await(server.exit).pipe(
                Effect.timeoutOption(`${SERVER_EXIT_RACE_MS} millis`),
              );
              const exited = server.isExited() || Option.isSome(exitOpt);
              if (exited) {
                const exitInfo = Option.isSome(exitOpt) ? exitOpt.value : null;
                const stderrBytes = Buffer.byteLength(server.stderrTail(), 'utf8');
                yield* Effect.logWarning('OpenCode server exited unexpectedly').pipe(
                  Effect.annotateLogs({
                    harness: 'opencode',
                    sessionId: rootSessionId ?? 'none',
                    ...(exitInfo !== null
                      ? {
                          exitCode: exitInfo.code ?? 'null',
                          signal: exitInfo.signal ?? 'none',
                        }
                      : {}),
                    stderrBytes,
                  }),
                );
                yield* Deferred.succeed(faultDeferred, new ToolFault({ reason: 'OpenCodeExited' }));
                return;
              }

              if (attempt >= reconnectDelays.length) {
                yield* Effect.logWarning('OpenCode SSE reconnect budget exhausted').pipe(
                  Effect.annotateLogs({
                    harness: 'opencode',
                    sessionId: rootSessionId ?? 'none',
                    reason: streamResult._tag === 'Failure' ? streamResult.failure.message : 'eof',
                  }),
                );
                yield* Deferred.succeed(
                  faultDeferred,
                  new ToolFault({ reason: 'OpenCodeStreamClosed' }),
                );
                return;
              }

              const delayMs = reconnectDelays[attempt]!;
              attempt += 1;
              needsRehydrate = true;
              yield* Effect.logInfo('Reconnecting OpenCode SSE event stream').pipe(
                Effect.annotateLogs({
                  harness: 'opencode',
                  sessionId: rootSessionId ?? 'none',
                  attempt,
                  delayMs,
                }),
              );
              yield* Effect.sleep(`${delayMs} millis`);
              if (isClosing()) return;
            }
          });

          // Input fiber: lazy Fresh session creation + prompt delivery (`delivery: 'steer'`)
          const inputFiber = input.pipe(
            Stream.runForEach((cmd) =>
              Effect.gen(function* () {
                if (rootSessionId === null) {
                  const requestedAgent =
                    initialSettings.options[OPENCODE_AGENT_OPTION_KEY] ?? defaultAgentId;
                  const effectiveAgent =
                    requestedAgent &&
                    (selectableAgents.length === 0 ||
                      selectableAgents.some((a) => a.id === requestedAgent))
                      ? requestedAgent
                      : defaultAgentId;

                  // Pre-connect Q6: if the user picked a pinned-model agent before the first
                  // prompt and did not override model/effort since handshake, apply the pinned model.
                  const pinnedModel =
                    effectiveAgent !== null &&
                    effectiveAgent !== handshakeAgent &&
                    initialSettings.model === handshakeModel &&
                    initialSettings.effort === handshakeEffort
                      ? agentModels.get(effectiveAgent)
                      : undefined;

                  const modelRef =
                    pinnedModel ??
                    toOpenCodeModelRef(initialSettings.model, initialSettings.effort);

                  const created = yield* client
                    .createSession({
                      ...(effectiveAgent !== null && effectiveAgent !== defaultAgentId
                        ? { agent: effectiveAgent }
                        : {}),
                      ...(modelRef !== undefined ? { model: modelRef } : {}),
                      directory: server.directory,
                    })
                    .pipe(Effect.result);

                  if (created._tag === 'Failure') {
                    yield* Queue.offer(actionQueue, {
                      _tag: 'PromptRejected',
                      code: 'OpenCodeCreateSessionFailed',
                      text: created.failure.message,
                      nowMs: Date.now(),
                    });
                    return;
                  }

                  const info = created.success;
                  rootSessionId = info.id;
                  yield* Queue.offer(actionQueue, {
                    _tag: 'SetRootSessionId',
                    sessionId: info.id,
                  });
                  yield* offerOut({ _tag: 'SessionStarted', sessionId: info.id });

                  const actualAgent = info.agent ?? effectiveAgent;
                  const appliedModelId =
                    pinnedModel !== undefined
                      ? toOpenCodeModelId(pinnedModel)
                      : initialSettings.model;
                  const appliedEffort =
                    pinnedModel !== undefined
                      ? pinnedModel.variant && pinnedModel.variant !== 'default'
                        ? pinnedModel.variant
                        : null
                      : initialSettings.effort;

                  if (
                    (actualAgent !== null && actualAgent !== effectiveAgent) ||
                    pinnedModel !== undefined
                  ) {
                    const updatedOptions =
                      actualAgent !== null
                        ? { ...initialSettings.options, [OPENCODE_AGENT_OPTION_KEY]: actualAgent }
                        : initialSettings.options;
                    const updatedSettings: SessionSettings = {
                      ...initialSettings,
                      model: appliedModelId,
                      effort: appliedEffort,
                      options: updatedOptions,
                      effectiveOptions: updatedOptions,
                    };
                    const limitContext =
                      appliedModelId !== null ? (modelContextLimits.get(appliedModelId) ?? 0) : 0;
                    yield* Queue.offer(actionQueue, {
                      _tag: 'SetModelContextLimit',
                      limitContext,
                    });
                    yield* Queue.offer(actionQueue, {
                      _tag: 'SetCurrentSettings',
                      settings: updatedSettings,
                    });
                    yield* offerOut({ _tag: 'SettingsChanged', settings: updatedSettings });
                  }
                }

                const targetSessionId = rootSessionId;
                if (cmd.kind === 'compact') {
                  const compactRes = yield* client.compact(targetSessionId).pipe(Effect.result);
                  if (compactRes._tag === 'Failure') {
                    const err = compactRes.failure;
                    yield* Effect.logWarning('OpenCode compact request failed').pipe(
                      Effect.annotateLogs({
                        harness: 'opencode',
                        sessionId: targetSessionId,
                        reason: err.message,
                      }),
                    );
                    yield* offerOut({ _tag: 'CompactionState', compacting: false });
                    yield* offerOut({
                      _tag: 'Notice',
                      tone: 'warn',
                      code: COMPACTION_NOTICE_CODES.failed,
                      text: '',
                      at: Date.now(),
                    });
                    yield* offerOut({ _tag: 'Settled' });
                  }
                  return;
                }
                const { text, skills } = formatPromptWithModifiers(cmd);
                const filesResult = yield* encodeAttachmentsToDataUris(cmd.attachments).pipe(
                  Effect.result,
                );
                if (filesResult._tag === 'Failure') {
                  yield* Queue.offer(actionQueue, {
                    _tag: 'PromptRejected',
                    code: filesResult.failure.reason,
                    text: 'Failed to read prompt attachment from disk.',
                    nowMs: Date.now(),
                  });
                  return;
                }
                const files = filesResult.success;
                const wasIdleBeforePrompt = !turnState.turnOpen && !turnState.rootExecuting;

                const promptResult = yield* client
                  .prompt(targetSessionId, {
                    text,
                    delivery: 'steer',
                    ...(files.length > 0 ? { files } : {}),
                    ...(skills.length > 0 ? { skills } : {}),
                  })
                  .pipe(Effect.result);

                if (promptResult._tag === 'Failure') {
                  yield* Queue.offer(actionQueue, {
                    _tag: 'PromptRejected',
                    code: 'OpenCodePromptFailed',
                    text: promptResult.failure.message,
                    nowMs: Date.now(),
                  });
                  return;
                }

                const inboxId = promptResult.success.id;
                allUserMessageIds = [...allUserMessageIds, inboxId];
                if (wasIdleBeforePrompt) {
                  turnOpeningUserMessageIds = [...turnOpeningUserMessageIds, inboxId];
                }
                yield* Queue.offer(actionQueue, {
                  _tag: 'PromptAccepted',
                  cmdId: cmd.id,
                  inboxId,
                });
              }),
            ),
          );

          yield* Effect.forkScoped(sseFiber);
          yield* Effect.forkScoped(inputFiber);

          // Pump events to the stream consumer until either `faultDeferred` or `reducerFaultDeferred` fires
          yield* Effect.forever(
            Queue.take(outQueue).pipe(Effect.map((ev) => Queue.offerUnsafe(emit, ev))),
          ).pipe(Effect.forkScoped);

          yield* Effect.raceFirst(
            Deferred.await(faultDeferred),
            Deferred.await(reducerFaultDeferred),
          ).pipe(
            Effect.map((fault) => Queue.failCauseUnsafe(emit, Cause.fail(fault))),
            Effect.forkScoped,
          );
          yield* Deferred.succeed(connectReady, undefined);
        }),
      );

    const interrupt: Effect.Effect<void, ToolFault> = Effect.gen(function* () {
      if (!connected) return;
      const reply = yield* Deferred.make<InterruptDecision>();
      yield* Queue.offer(actionQueue, { _tag: 'InterruptRequested', reply, nowMs: Date.now() });
      const decision = yield* Deferred.await(reply).pipe(
        Effect.timeoutOption('5 seconds'),
        Effect.flatMap((opt) =>
          Option.isSome(opt)
            ? Effect.succeed(opt.value)
            : Effect.fail(new ToolFault({ reason: 'OpenCodeInterruptTimeout' })),
        ),
      );
      if (decision === 'active_execution' && rootSessionId !== null) {
        yield* client
          .interrupt(rootSessionId)
          .pipe(
            Effect.mapError((err) => mapClientErrorToToolFault('OpenCodeInterruptFailed', err)),
          );
      }
    });

    const respondToPrompt = (
      requestId: string,
      response: Parameters<LiveSdkSessionSource['respondToPrompt']>[1],
    ): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        if (rootSessionId === null) {
          return yield* new ToolFault({ reason: 'InteractionNotFound' });
        }

        if (response.kind === 'approval') {
          const perm = turnState.pendingPermissions.get(requestId);
          const targetSessionId = perm?.sessionID ?? rootSessionId;
          const decision =
            response.optionId === 'once' ||
            response.optionId === 'always' ||
            response.optionId === 'reject'
              ? response.optionId
              : 'reject';
          yield* client.replyPermission(targetSessionId, requestId, decision).pipe(
            Effect.mapError((err) => {
              if (err instanceof OpenCodeHttpError && (err.status === 404 || err.status === 409)) {
                return new ToolFault({ reason: 'InteractionNotFound' });
              }
              return mapClientErrorToToolFault('OpenCodePermissionReplyFailed', err);
            }),
          );
          return;
        }

        if (response.kind === 'question') {
          const form = turnState.pendingForms.get(requestId);
          const targetSessionId = form?.sessionID ?? rootSessionId;
          if (response.cancelled) {
            yield* client.cancelForm(targetSessionId, requestId).pipe(
              Effect.mapError((err) => {
                if (
                  err instanceof OpenCodeHttpError &&
                  (err.status === 404 || err.status === 409)
                ) {
                  return new ToolFault({ reason: 'InteractionNotFound' });
                }
                return mapClientErrorToToolFault('OpenCodeFormCancelFailed', err);
              }),
            );
            return;
          }

          if (form === undefined) {
            return yield* new ToolFault({ reason: 'InteractionNotFound' });
          }
          const coerced = coerceAndPruneFormAnswers(form, response.answers);
          if (!coerced.ok) {
            return yield* new ToolFault({
              reason: `InvalidInteractionResponse: ${coerced.message}`,
            });
          }

          yield* client.replyForm(targetSessionId, requestId, coerced.answer).pipe(
            Effect.mapError((err) => {
              if (err instanceof OpenCodeHttpError) {
                if (err.status === 400) {
                  return new ToolFault({
                    reason: `InvalidInteractionResponse: ${err.message}`,
                  });
                }
                if (err.status === 404 || err.status === 409) {
                  return new ToolFault({ reason: 'InteractionNotFound' });
                }
              }
              return mapClientErrorToToolFault('OpenCodeFormReplyFailed', err);
            }),
          );
          return;
        }

        return yield* new ToolFault({ reason: 'PlanUnsupported' });
      });

    const cancelActivePrompt = (requestId: string): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        if (rootSessionId === null) return;
        yield* Queue.offer(actionQueue, {
          _tag: 'SuppressInteractionResolution',
          requestId,
        });

        const ignoreSettled = (err: OpenCodeClientError): Effect.Effect<void, ToolFault> =>
          err instanceof OpenCodeHttpError && (err.status === 404 || err.status === 409)
            ? Effect.void
            : Effect.fail(mapClientErrorToToolFault('OpenCodeCancelInteractionFailed', err));

        const perm = turnState.pendingPermissions.get(requestId);
        if (perm !== undefined) {
          yield* client
            .replyPermission(perm.sessionID, requestId, 'reject')
            .pipe(Effect.catch(ignoreSettled));
          return;
        }
        const form = turnState.pendingForms.get(requestId);
        if (form !== undefined) {
          yield* client.cancelForm(form.sessionID, requestId).pipe(Effect.catch(ignoreSettled));
        }
      });

    const setModel = (modelId: string): Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault> =>
      Effect.gen(function* () {
        const current = yield* getCurrentSettingsFromReducer();
        const modelCap = catalogModels.find((m) => m.id === modelId);
        const nextEffort =
          current.effort !== null &&
          (modelCap === undefined || modelCap.supportedEfforts.includes(current.effort))
            ? current.effort
            : (modelCap?.defaultEffort ?? null);
        const ref = toOpenCodeModelRef(modelId, nextEffort);
        if (ref === undefined) {
          return yield* new ToolFault({ reason: 'InvalidModelId' });
        }
        if (rootSessionId !== null) {
          yield* client
            .setModel(rootSessionId, ref)
            .pipe(
              Effect.mapError((err) => mapClientErrorToToolFault('OpenCodeSetModelFailed', err)),
            );
        }
        const limitContext = modelContextLimits.get(modelId) ?? 0;
        const updatedSettings: SessionSettings = {
          ...current,
          model: modelId,
          effort: nextEffort,
        };
        yield* Queue.offer(actionQueue, { _tag: 'SetModelContextLimit', limitContext });
        yield* Queue.offer(actionQueue, { _tag: 'SetCurrentSettings', settings: updatedSettings });
        return { settings: updatedSettings };
      });

    const setEffort = (
      effort: string | null,
    ): Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault> =>
      Effect.gen(function* () {
        const current = yield* getCurrentSettingsFromReducer();
        const modelId = current.model;
        if (rootSessionId !== null && modelId !== null) {
          const ref = toOpenCodeModelRef(modelId, effort);
          if (ref !== undefined) {
            yield* client
              .setModel(rootSessionId, ref)
              .pipe(
                Effect.mapError((err) => mapClientErrorToToolFault('OpenCodeSetEffortFailed', err)),
              );
          }
        }
        const updatedSettings: SessionSettings = {
          ...current,
          effort,
        };
        yield* Queue.offer(actionQueue, { _tag: 'SetCurrentSettings', settings: updatedSettings });
        return { settings: updatedSettings };
      });

    const setOption = (
      key: string,
      id: string,
    ): Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault> =>
      Effect.gen(function* () {
        if (key !== OPENCODE_AGENT_OPTION_KEY) {
          return yield* new ToolFault({ reason: 'OptionUnavailable' });
        }
        if (!selectableAgents.some((agent) => agent.id === id)) {
          return yield* new ToolFault({ reason: 'OptionUnavailable' });
        }

        const current = yield* getCurrentSettingsFromReducer();

        if (rootSessionId !== null) {
          yield* client
            .setAgent(rootSessionId, id)
            .pipe(
              Effect.mapError((err) => mapClientErrorToToolFault('OpenCodeSetAgentFailed', err)),
            );
        }

        let nextModel = current.model;
        let nextEffort = current.effort;

        // Q6: picking an agent that pins a model also switches the session model
        const pinned = agentModels.get(id);
        if (pinned !== undefined) {
          if (rootSessionId !== null) {
            yield* client
              .setModel(rootSessionId, pinned)
              .pipe(
                Effect.mapError((err) =>
                  mapClientErrorToToolFault('OpenCodeSetPinnedModelFailed', err),
                ),
              );
          }
          nextModel = toOpenCodeModelId(pinned);
          nextEffort = pinned.variant && pinned.variant !== 'default' ? pinned.variant : null;
          const limitContext = modelContextLimits.get(nextModel) ?? 0;
          yield* Queue.offer(actionQueue, { _tag: 'SetModelContextLimit', limitContext });
        }

        const updatedOptions = { ...current.options, [key]: id };
        const updatedEffective = { ...current.effectiveOptions, [key]: id };
        const updatedSettings: SessionSettings = {
          ...current,
          model: nextModel,
          effort: nextEffort,
          options: updatedOptions,
          effectiveOptions: updatedEffective,
        };
        yield* Queue.offer(actionQueue, { _tag: 'SetCurrentSettings', settings: updatedSettings });
        return { settings: updatedSettings };
      });

    const setPlan = (): Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault> =>
      Effect.fail(new ToolFault({ reason: 'PlanUnsupported' }));

    const stopSpawn = (spawnId: string): Effect.Effect<void, ToolFault> =>
      client.cancelJob(spawnId).pipe(
        Effect.catch((err) => {
          if (err instanceof OpenCodeHttpError && err.status === 404) {
            return client
              .interrupt(spawnId)
              .pipe(
                Effect.mapError((e) => mapClientErrorToToolFault('OpenCodeStopSpawnFailed', e)),
              );
          }
          return Effect.fail(mapClientErrorToToolFault('OpenCodeStopSpawnFailed', err));
        }),
      );

    const messageSubagent = (spawnId: string, text: string): Effect.Effect<void, ToolFault> =>
      client.prompt(spawnId, { text, delivery: 'steer' }).pipe(
        Effect.mapError((err) => mapClientErrorToToolFault('OpenCodeMessageSubagentFailed', err)),
        Effect.andThen(
          Queue.offer(actionQueue, {
            _tag: 'ChildPromptSent',
            spawnId,
            text,
            nowMs: Date.now(),
          }),
        ),
        Effect.asVoid,
      );

    const readWorkflowAgentTranscript = (): Effect.Effect<readonly never[], ToolFault> =>
      Effect.fail(new ToolFault({ reason: 'WorkflowTranscriptUnsupported' }));

    const previewRewind = (targetPromptId: string) =>
      previewOpenCodeRewind(
        {
          client,
          rootSessionId,
          getTurnState: () => turnState,
          turnOpeningUserMessageIds,
          allUserMessageIds,
        },
        targetPromptId,
      );

    const rewind = (rewindInput: {
      readonly targetPromptId: string;
      readonly revertFiles: boolean;
    }) =>
      executeOpenCodeRewind({
        client,
        rootSessionId,
        getTurnState: () => turnState,
        turnOpeningUserMessageIds,
        allUserMessageIds,
        targetPromptId: rewindInput.targetPromptId,
        revertFiles: rewindInput.revertFiles,
        onRewindStarted: () =>
          Queue.offer(actionQueue, { _tag: 'RewindStarted' }).pipe(Effect.asVoid),
        onRewindFinished: (res) =>
          Effect.gen(function* () {
            turnOpeningUserMessageIds = [...res.turnOpeningUserMessageIds];
            allUserMessageIds = [...res.allUserMessageIds];
            yield* Queue.offer(actionQueue, {
              _tag: 'RewindFinished',
              survivingUserMessageIds: res.survivingUserMessageIds,
              children: res.children,
              shells: res.shells,
              emittedEntryKeys: res.emittedEntryKeys,
            });
          }),
      });

    return {
      initialSessionId: options.sessionId ?? null,
      initialHistory: hydrated?.history ?? [],
      initialSpawns: hydrated?.spawns ?? [],
      handshake,
      skillRefresh: 'pull',
      discoverSkills,
      connect,
      interrupt,
      ready: Deferred.await(connectReady),
      respondToPrompt,
      revisePlan: () => Effect.fail(new ToolFault({ reason: 'PlanUnsupported' })),
      cancelActivePrompt,
      setModel,
      setEffort,
      setOption,
      setPlan,
      messageSubagent,
      stopSpawn,
      stopSwarm: Effect.fail(new ToolFault({ reason: 'StopSwarmUnsupported' })),
      readWorkflowAgentTranscript,
      previewRewind,
      rewind,
    };
  });
}
