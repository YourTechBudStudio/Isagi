/**
 * Pi `LiveSdkSessionSource` worker (`program-design.md` §3.6, §4.1, §4.3).
 *
 * Binds the Pi RPC subprocess, `PiRpcClient`, single `actionQueue` reducer fiber (started in
 * `openSession`'s `Scope` so pre-connect `interrupt` never hangs), direct `subagent-inspect`
 * widget interception, grace timer fiber, dialog timeout fibers, and input fiber to `openSession`'s
 * `Scope`.
 */
import { readFileSync } from 'node:fs';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { type Skill, SkillsUnavailable } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Cause, Deferred, Effect, Exit, Fiber, Queue, type Scope, Stream } from 'effect';

import type {
  DriverCapabilities,
  DriverInteractionResponse,
  LiveSdkEntry,
  LiveSdkPromptCommand,
  LiveSdkSessionSource,
  LiveSdkSettingsUpdate,
  LiveSdkSourceCommand,
  LiveSdkSourceEvent,
  ModelCapability,
  ResolvedAttachment,
  SdkHandshakeResult,
  SdkSessionContext,
  SessionContextUsage,
  SessionUsageTotals,
  SessionSettings,
} from '../../drivers/sdk/contract.js';
import type { LastUsedSettings } from '../../drivers/sdk/last-used-settings.js';
import { boundedListing, type WorkerSetupError } from '../../drivers/sdk/shared.js';
import type { HarnessAdapterError } from '../../types.js';
import {
  buildPiDriverCapabilities,
  estimatePiMessagesContext,
  isPlaceholderPiModel,
  mapPiModels,
  mapPiSkills,
  parsePiAvailableModels,
  parsePiCommands,
  parsePiSessionStats,
  parsePiStateData,
  parsePiThinkingLevels,
  resolvePiStartupSettings,
  splitPiModelId,
  toPiModelId,
  type PiRawModel,
} from './capabilities.js';
import {
  hydratePiSession,
  parseGetEntriesResponse,
  projectPiMessagesToEntries,
} from './hydrate.js';
import {
  formatPiDialogCancel,
  formatPiDialogResponse,
  parsePiDialogRequest,
  PI_DIALOG_TIMEOUT_BUFFER_MS,
  type PiPendingDialog,
} from './interactions.js';
import { openPiRpcProcess } from './process.js';
import { executePiRewind, previewPiRewind } from './rewind.js';
import { createPiRpcClient, type PiRpcClient, type PiRpcEvent } from './rpc.js';
import {
  commandsIndicatePiSubagents,
  isValidPiSubagentId,
  parseSubagentInspectReply,
  PI_SUBAGENTS_INSPECT_TIMEOUT_MS,
  PI_SUBAGENT_INSPECT_WIDGET_KEY,
  type ForegroundSubagentProjection,
  type PiSubagentInspectReply,
} from './subagents.js';
import {
  createInitialPiTurnState,
  stepPiTurn,
  type PiInterruptDecision,
  type PiTurnAction,
  type PiTurnEffect,
  type PiTurnState,
} from './turn.js';

export interface PiWorkerSourceOptions {
  readonly cwd: string;
  readonly executable: string;
  readonly environment: NodeJS.ProcessEnv;
  /** Resolved absolute `.jsonl` session file path on Resume. */
  readonly sessionFilePath?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly initialSettings?: SdkSessionContext['initialSettings'] | undefined;
  readonly lastUsedSettings?: LastUsedSettings | undefined;
  readonly onQuotaObserved: SdkSessionContext['onQuotaObserved'];
  /** Test seam: inject a fake `PiRpcClient` instead of spawning `pi --mode rpc`. */
  readonly rpc?: PiRpcClient | undefined;
  /** Test seam: override `pi-subagents` async settle grace delay (default 3_500 ms). */
  readonly graceDelayMs?: number | undefined;
  /** Test seam: override `/subagents-inspect-rpc` timeout (default 5_000 ms). */
  readonly inspectTimeoutMs?: number | undefined;
  /** Test seam: override compaction entry-id lookup timeout (default 2_000 ms). */
  readonly compactionLookupTimeoutMs?: number | undefined;
}

interface PiImageAttachment {
  readonly type: 'image';
  readonly data: string;
  readonly mimeType: string;
}

function encodeImageAttachments(
  attachments: readonly ResolvedAttachment[],
): Effect.Effect<readonly PiImageAttachment[], ToolFault> {
  return Effect.try({
    try: () => {
      const images: PiImageAttachment[] = [];
      for (const att of attachments) {
        const bytes = readFileSync(att.diskPath);
        images.push({
          type: 'image',
          data: bytes.toString('base64'),
          mimeType: att.mimeType,
        });
      }
      return images;
    },
    catch: () => new ToolFault({ reason: 'AttachmentUnreadable' }),
  });
}

function formatPiPromptMessage(cmd: LiveSdkPromptCommand): string {
  const prefixes = cmd.modifiers.map((mod) => `/skill:${mod.name}`);
  if (prefixes.length === 0) return cmd.prompt;
  const trimmed = cmd.prompt.trim();
  return trimmed.length > 0 ? `${prefixes.join(' ')} ${cmd.prompt}` : prefixes.join(' ');
}

export function piWorkerSource(
  options: PiWorkerSourceOptions,
): Effect.Effect<LiveSdkSessionSource, HarnessAdapterError | WorkerSetupError, Scope.Scope> {
  return Effect.gen(function* () {
    const isResume = options.sessionId !== undefined;
    const rpc: PiRpcClient =
      options.rpc ??
      (yield* openPiRpcProcess({
        executable: options.executable,
        cwd: options.cwd,
        environment: options.environment,
        sessionFilePath: options.sessionFilePath,
      }).pipe(Effect.flatMap((proc) => createPiRpcClient(proc))));

    let resumeContext: SessionContextUsage | null = null;
    let resumeUsage: SessionUsageTotals | null = null;
    let initialHistory: readonly LiveSdkEntry[] = [];
    let initialSpawns: readonly import('../../drivers/sdk/contract.js').SpawnRecord[] = [];
    let initialPromptEntryIds: ReadonlySet<string> = new Set();
    let initialLastSeenEntryId: string | null = null;
    let initialSubagentsDetected = false;
    const foregroundTranscripts = new Map<string, ForegroundSubagentProjection['transcripts']>();

    if (isResume && options.sessionId) {
      const hydrated = yield* hydratePiSession(rpc, options.sessionId);
      initialHistory = hydrated.history;
      initialSpawns = hydrated.spawns;
      initialPromptEntryIds = hydrated.promptEntryIds;
      initialLastSeenEntryId = hydrated.lastSeenEntryId;
      resumeContext = hydrated.context;
      resumeUsage = hydrated.sessionUsage;
      initialSubagentsDetected = hydrated.piSubagentsDetected;
      for (const [spawnId, map] of hydrated.foregroundTranscripts) {
        foregroundTranscripts.set(spawnId, map);
      }
    }

    let turnState: PiTurnState = createInitialPiTurnState({
      sessionId: options.sessionId ?? null,
      isResume,
      initialContext: resumeContext,
      initialSessionUsage: resumeUsage,
      initialSpawns,
      promptEntryIds: initialPromptEntryIds,
      lastSeenEntryId: initialLastSeenEntryId,
      piSubagentsDetected: initialSubagentsDetected,
    });

    const actionQueue = yield* Queue.unbounded<PiTurnAction>();
    let outQueue: Queue.Queue<LiveSdkSourceEvent, Cause.Done | ToolFault> | null = null;
    let connected = false;
    let rawModels: readonly PiRawModel[] = [];
    let mappedModels: readonly ModelCapability[] = [];
    let currentCapabilities: DriverCapabilities = buildPiDriverCapabilities([]);
    let currentSettings: SessionSettings = {
      model: null,
      effort: null,
      options: {},
      effectiveOptions: {},
      pendingOptions: {},
      plan: false,
      pendingPlan: null,
    };

    const pendingDialogs = new Map<
      string,
      {
        readonly dialog: PiPendingDialog;
        readonly timeoutFiber?: Fiber.Fiber<void, never> | undefined;
      }
    >();

    const inspectWaiters = new Map<string, Deferred.Deferred<PiSubagentInspectReply, ToolFault>>();
    let nextInspectReqId = 0;

    let graceFiber: Fiber.Fiber<void, never> | null = null;

    const emitOut = (event: LiveSdkSourceEvent) => {
      if (outQueue) Queue.offerUnsafe(outQueue, event);
    };

    const cancelGraceFiber = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (graceFiber) {
          const fiber = graceFiber;
          graceFiber = null;
          yield* Fiber.interrupt(fiber);
        }
      });

    const failAllInspectWaiters = (fault: ToolFault) => {
      for (const [reqId, deferred] of inspectWaiters) {
        inspectWaiters.delete(reqId);
        Deferred.doneUnsafe(deferred, Exit.fail(fault));
      }
    };

    const clearDialogEntry = (requestId: string): Effect.Effect<PiPendingDialog | null> =>
      Effect.gen(function* () {
        const entry = pendingDialogs.get(requestId);
        if (!entry) return null;
        pendingDialogs.delete(requestId);
        if (entry.timeoutFiber) {
          yield* Fiber.interrupt(entry.timeoutFiber);
        }
        return entry.dialog;
      });

    const runEffect = (eff: PiTurnEffect): Effect.Effect<void, never, Scope.Scope> => {
      switch (eff._tag) {
        case 'CancelGrace':
          return cancelGraceFiber();
        case 'StartGrace':
          return Effect.gen(function* () {
            yield* cancelGraceFiber();
            const delayMs = options.graceDelayMs ?? eff.delayMs;
            const graceId = eff.graceId;
            graceFiber = yield* Effect.sleep(delayMs).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  Queue.offerUnsafe(actionQueue, { _tag: 'GraceElapsed', graceId });
                }),
              ),
              Effect.forkScoped,
            );
          });
        case 'FetchStats':
          return Effect.gen(function* () {
            const rawStats = yield* rpc.request('get_session_stats');
            const stats = parsePiSessionStats(rawStats);
            if (!stats) return;
            const rawMessages = yield* rpc
              .request('get_messages')
              .pipe(Effect.catch(() => Effect.succeed(null)));
            const messagesEstimate = estimatePiMessagesContext(rawMessages);
            Queue.offerUnsafe(actionQueue, { _tag: 'StatsFetched', stats, messagesEstimate });
          }).pipe(
            Effect.catch((fault) =>
              Effect.logDebug('Pi post-turn get_session_stats failed').pipe(
                Effect.annotateLogs({ harness: 'pi', reason: fault.reason }),
              ),
            ),
            Effect.forkScoped,
            Effect.asVoid,
          );
        case 'FetchEntries':
          return rpc.request('get_entries', eff.since ? { since: eff.since } : undefined).pipe(
            Effect.tap((raw) =>
              Effect.sync(() => {
                const { entries, leafId } = parseGetEntriesResponse(raw);
                Queue.offerUnsafe(actionQueue, {
                  _tag: 'EntriesFetched',
                  entries,
                  leafId,
                  since: eff.since,
                  promptId: eff.promptId,
                });
              }),
            ),
            Effect.catch((fault) =>
              Effect.logWarning(
                'Pi get_entries failed after user prompt; rewind target unavailable',
              ).pipe(
                Effect.annotateLogs({
                  harness: 'pi',
                  promptId: eff.promptId ?? 'none',
                  reason: fault.reason,
                }),
              ),
            ),
            Effect.forkScoped,
            Effect.asVoid,
          );
        case 'LookupCompactionEntryId': {
          const timeoutMs = options.compactionLookupTimeoutMs ?? 2_000;
          return Effect.gen(function* () {
            const rawRes = yield* rpc
              .request('get_entries')
              .pipe(Effect.timeoutOption(`${timeoutMs} millis`), Effect.result);
            let entryId: string | null = null;
            if (rawRes._tag === 'Success' && rawRes.success._tag === 'Some') {
              const { entries } = parseGetEntriesResponse(rawRes.success.value);
              const { firstKeptEntryId, tokensBefore, summary } = eff.match;
              const matches = entries.filter((entry) => {
                if (entry.type !== 'compaction' || !entry.id) return false;
                if (firstKeptEntryId !== null && entry.firstKeptEntryId !== firstKeptEntryId) {
                  return false;
                }
                if (tokensBefore !== null && entry.tokensBefore !== tokensBefore) return false;
                if (summary !== null && entry.summary !== summary) return false;
                return true;
              });
              if (matches.length === 1 && matches[0]?.id) {
                entryId = matches[0].id;
              } else {
                yield* Effect.logWarning(
                  'Pi compaction entry id lookup was not unique; using local id',
                ).pipe(
                  Effect.annotateLogs({
                    harness: 'pi',
                    candidateCount: matches.length,
                  }),
                );
              }
            } else {
              yield* Effect.logWarning(
                'Pi compaction entry id lookup failed or timed out; using local id',
              ).pipe(
                Effect.annotateLogs({
                  harness: 'pi',
                  timedOut: rawRes._tag === 'Success',
                }),
              );
            }
            Queue.offerUnsafe(actionQueue, {
              _tag: 'CompactionEntryIdResolved',
              lookupId: eff.lookupId,
              entryId,
            });
          }).pipe(Effect.forkScoped, Effect.asVoid);
        }
        case 'ResolveInterrupt':
          return Effect.sync(() => {
            Deferred.doneUnsafe(eff.reply, Exit.succeed(eff.decision));
          });
        case 'CacheForegroundTranscripts':
          return Effect.sync(() => {
            foregroundTranscripts.set(eff.spawnId, eff.transcripts);
          });
      }
    };

    // Single reducer fiber started inside `openSession`'s `Scope` (safe pre-connect `interrupt`).
    const reducerFiber = yield* Effect.forever(
      Queue.take(actionQueue).pipe(
        Effect.flatMap((action) =>
          Effect.gen(function* () {
            if (
              action._tag === 'RpcEvent' &&
              action.event.type === 'compaction_end' &&
              action.event.aborted !== true &&
              action.event.result === undefined
            ) {
              yield* Effect.logWarning('Pi compaction failed').pipe(
                Effect.annotateLogs({
                  sessionId: turnState.sessionId ?? options.sessionId ?? null,
                  errorMessage:
                    typeof action.event.errorMessage === 'string'
                      ? action.event.errorMessage
                      : null,
                }),
              );
            }
            const step = stepPiTurn(turnState, action);
            turnState = step.state;
            for (const event of step.events) {
              emitOut(event);
            }
            for (const eff of step.effects) {
              yield* runEffect(eff);
            }
          }),
        ),
      ),
    ).pipe(Effect.forkScoped);

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* cancelGraceFiber();
        failAllInspectWaiters(new ToolFault({ reason: 'PiExited' }));
        for (const requestId of [...pendingDialogs.keys()]) {
          yield* clearDialogEntry(requestId);
        }
        yield* Fiber.interrupt(reducerFiber);
      }),
    );

    const lookupContextWindow = (modelId: string | null): number => {
      if (!modelId) return 0;
      const found = rawModels.find((m) => toPiModelId(m.provider, m.id) === modelId);
      return found?.contextWindow ?? 0;
    };

    const refreshActiveThinkingLevels = (
      activeModelId: string | null,
    ): Effect.Effect<DriverCapabilities> =>
      rpc.request('get_available_thinking_levels').pipe(
        Effect.map((rawLevels) => {
          const activeLevels = parsePiThinkingLevels(rawLevels);
          mappedModels = mapPiModels(rawModels, activeModelId, activeLevels);
          currentCapabilities = buildPiDriverCapabilities(mappedModels);
          return currentCapabilities;
        }),
        Effect.catch(() => Effect.succeed(currentCapabilities)),
      );

    const applyModelAndEffort = (
      targetModel: string | null,
      targetEffort: string | null,
    ): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        if (targetModel && targetModel !== currentSettings.model) {
          const split = splitPiModelId(targetModel);
          if (split) {
            yield* rpc.request('set_model', {
              provider: split.provider,
              modelId: split.modelId,
            });
            currentSettings = { ...currentSettings, model: targetModel };
            const ctxWindow = lookupContextWindow(targetModel);
            Queue.offerUnsafe(actionQueue, {
              _tag: 'SessionInfoUpdated',
              sessionId: turnState.sessionId,
              contextWindow: ctxWindow,
            });
          }
        }
        if (targetEffort && targetEffort !== currentSettings.effort) {
          yield* rpc.request('set_thinking_level', { level: targetEffort });
          currentSettings = { ...currentSettings, effort: targetEffort };
        }
      });

    const handshake: Effect.Effect<SdkHandshakeResult, ToolFault> = Effect.gen(function* () {
      const [rawState, rawModelsRes, rawLevelsRes, rawCommandsRes] = yield* Effect.all([
        rpc.request('get_state'),
        rpc.request('get_available_models').pipe(Effect.catch(() => Effect.succeed([]))),
        rpc.request('get_available_thinking_levels').pipe(Effect.catch(() => Effect.succeed([]))),
        rpc.request('get_commands').pipe(Effect.catch(() => Effect.succeed([]))),
      ]);

      const stateData = parsePiStateData(rawState);
      rawModels = parsePiAvailableModels(rawModelsRes);
      const activeLevels = parsePiThinkingLevels(rawLevelsRes);
      const commands = parsePiCommands(rawCommandsRes);

      if (commandsIndicatePiSubagents(commands)) {
        Queue.offerUnsafe(actionQueue, { _tag: 'SubagentsDetected' });
      }

      const activeStateModelId =
        stateData.model && !isPlaceholderPiModel(stateData.model)
          ? toPiModelId(stateData.model.provider, stateData.model.id)
          : null;

      mappedModels = mapPiModels(rawModels, activeStateModelId, activeLevels);
      currentCapabilities = buildPiDriverCapabilities(mappedModels);
      currentSettings = resolvePiStartupSettings({
        isResume,
        initialSettings: options.initialSettings,
        lastUsedSettings: options.lastUsedSettings,
        state: stateData,
        models: mappedModels,
      });

      const resolvedContextWindow =
        lookupContextWindow(currentSettings.model) || stateData.model?.contextWindow || 0;

      Queue.offerUnsafe(actionQueue, {
        _tag: 'SessionInfoUpdated',
        sessionId: stateData.sessionId ?? options.sessionId ?? null,
        contextWindow: resolvedContextWindow,
      });

      return {
        capabilities: currentCapabilities,
        settings: currentSettings,
        context: resumeContext,
        ...(resumeUsage !== null ? { sessionUsage: resumeUsage } : {}),
      };
    });

    const discoverSkills: Effect.Effect<readonly Skill[], SkillsUnavailable> = boundedListing(
      rpc.request('get_commands').pipe(Effect.map((raw) => mapPiSkills(parsePiCommands(raw)))),
      (error) =>
        Effect.logWarning('Pi skill discovery failed').pipe(
          Effect.annotateLogs({ harness: 'pi', reason: String(error) }),
        ),
    );

    const handleIncomingRpcEvent = (event: PiRpcEvent): Effect.Effect<void, never, Scope.Scope> =>
      Effect.gen(function* () {
        // Direct `subagent-inspect` widget interception BEFORE `actionQueue` (prevents deadlocks).
        if (
          event.type === 'extension_ui_request' &&
          event.method === 'setWidget' &&
          event.widgetKey === PI_SUBAGENT_INSPECT_WIDGET_KEY
        ) {
          const reply = parseSubagentInspectReply(event.widgetLines);
          if (reply) {
            const waiter = inspectWaiters.get(reply.requestId);
            if (waiter) {
              inspectWaiters.delete(reply.requestId);
              Deferred.doneUnsafe(waiter, Exit.succeed(reply));
            }
          }
          return;
        }

        // Dialog `extension_ui_request` (`confirm`, `select`, `input`, `editor`).
        const parsedDialog = parsePiDialogRequest(event);
        if (parsedDialog) {
          const dialogKind = parsedDialog.dialog.method === 'confirm' ? 'approval' : 'question';
          let timeoutFiber: Fiber.Fiber<void, never> | undefined;
          if (parsedDialog.dialog.timeoutMs !== undefined) {
            const dialogId = parsedDialog.dialog.id;
            const waitMs = parsedDialog.dialog.timeoutMs + PI_DIALOG_TIMEOUT_BUFFER_MS;
            timeoutFiber = yield* Effect.sleep(waitMs).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (!pendingDialogs.has(dialogId)) return;
                  pendingDialogs.delete(dialogId);
                  emitOut({
                    _tag: 'InteractionResolved',
                    requestId: dialogId,
                    kind: dialogKind,
                    outcome: 'cancelled',
                  });
                }),
              ),
              Effect.forkScoped,
            );
          }
          pendingDialogs.set(parsedDialog.dialog.id, {
            dialog: parsedDialog.dialog,
            timeoutFiber,
          });
          emitOut({
            _tag: 'InteractionRequested',
            interaction: parsedDialog.interaction,
          });
          return;
        }

        Queue.offerUnsafe(actionQueue, {
          _tag: 'RpcEvent',
          event,
          nowMs: Date.now(),
        });
      });

    const connectReady = yield* Deferred.make<void>();
    const connect = (
      input: Stream.Stream<LiveSdkSourceCommand>,
      stagedSettings: SessionSettings,
    ): Stream.Stream<LiveSdkSourceEvent, ToolFault> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<LiveSdkSourceEvent, Cause.Done | ToolFault>();
          outQueue = queue;
          connected = true;

          // Ensure the reducer knows Pi's session ID even if the background handshake fiber failed.
          if (turnState.sessionId === null) {
            yield* rpc.request('get_state').pipe(
              Effect.tap((raw) =>
                Effect.sync(() => {
                  const stateData = parsePiStateData(raw);
                  if (stateData.sessionId) {
                    Queue.offerUnsafe(actionQueue, {
                      _tag: 'SessionInfoUpdated',
                      sessionId: stateData.sessionId,
                      contextWindow: stateData.model?.contextWindow,
                    });
                  }
                }),
              ),
              Effect.catch((fault) =>
                Effect.logDebug('Pi connect get_state fallback failed').pipe(
                  Effect.annotateLogs({ harness: 'pi', reason: fault.reason }),
                ),
              ),
            );
          }

          // Apply staged model/effort changes before first prompt (best-effort; fails only on Pi exit).
          yield* applyModelAndEffort(stagedSettings.model, stagedSettings.effort).pipe(
            Effect.catch((fault) =>
              Effect.logWarning('Pi staged settings apply failed').pipe(
                Effect.annotateLogs({ harness: 'pi', reason: fault.reason }),
              ),
            ),
          );

          // RPC event reader fiber.
          const eventFiber = yield* Stream.runForEach(rpc.events, handleIncomingRpcEvent).pipe(
            Effect.matchCauseEffect({
              onFailure: (cause) =>
                Effect.sync(() => {
                  const failure = Cause.findErrorOption(cause);
                  const fault =
                    failure._tag === 'Some' ? failure.value : new ToolFault({ reason: 'PiExited' });
                  failAllInspectWaiters(fault);
                  Queue.failCauseUnsafe(queue, Cause.fail(fault));
                }),
              onSuccess: () =>
                Effect.sync(() => {
                  const fault = new ToolFault({ reason: 'PiExited' });
                  failAllInspectWaiters(fault);
                  Queue.failCauseUnsafe(queue, Cause.fail(fault));
                }),
            }),
            Effect.forkScoped,
          );

          // Prompt input fiber.
          const inputFiber = yield* Stream.runForEach(input, (cmd) =>
            Effect.gen(function* () {
              if (cmd.kind === 'compact') {
                Queue.offerUnsafe(actionQueue, {
                  _tag: 'ManualCompactionStarted',
                  nowMs: Date.now(),
                });
                const payload =
                  cmd.instructions !== undefined && cmd.instructions.length > 0
                    ? { customInstructions: cmd.instructions }
                    : undefined;
                // Pi answers `compact` only after summarization finishes, so disable the 15s RPC timeout.
                const compactRes = yield* rpc.request('compact', payload, null).pipe(
                  Effect.match({
                    onSuccess: (data) => ({ ok: true as const, data }),
                    onFailure: (fault) => ({ ok: false as const, fault }),
                  }),
                );
                if (!compactRes.ok && compactRes.fault.reason === 'PiExited') {
                  Queue.failCauseUnsafe(queue, Cause.fail(compactRes.fault));
                  return;
                }
                if (!compactRes.ok) {
                  yield* Effect.logWarning('Pi compact RPC failed').pipe(
                    Effect.annotateLogs({ harness: 'pi', reason: compactRes.fault.reason }),
                  );
                }
                Queue.offerUnsafe(actionQueue, {
                  _tag: 'ManualCompactionFinished',
                  ok: compactRes.ok,
                  ...(compactRes.ok
                    ? { data: compactRes.data }
                    : { errorMessage: compactRes.fault.reason }),
                  nowMs: Date.now(),
                });
                return;
              }
              const images =
                cmd.attachments.length > 0 ? yield* encodeImageAttachments(cmd.attachments) : [];
              const message = formatPiPromptMessage(cmd);
              const streamingBehavior =
                cmd.delivery === 'steer' || turnState.piStreaming ? 'steer' : undefined;

              const promptParams: Record<string, unknown> = {
                message,
                ...(images.length > 0 ? { images } : {}),
                ...(streamingBehavior ? { streamingBehavior } : {}),
              };

              // Enqueue `PromptDispatched` BEFORE sending `prompt` so `actionQueue` preserves stdin
              // order even when Pi emits `message_end` ahead of the `prompt` RPC response.
              Queue.offerUnsafe(actionQueue, {
                _tag: 'PromptDispatched',
                cmdId: cmd.id,
                isSteer: streamingBehavior === 'steer',
              });

              const res = yield* rpc.request('prompt', promptParams).pipe(
                Effect.match({
                  onSuccess: (data) => ({ ok: true as const, data }),
                  onFailure: (fault) => ({ ok: false as const, fault }),
                }),
              );

              if (!res.ok) {
                if (res.fault.reason === 'PiExited') {
                  Queue.failCauseUnsafe(queue, Cause.fail(res.fault));
                  return;
                }
                Queue.offerUnsafe(actionQueue, {
                  _tag: 'PromptRejected',
                  cmdId: cmd.id,
                  code: 'prompt_failed',
                  text: res.fault.reason,
                  nowMs: Date.now(),
                });
                return;
              }

              const dataRec =
                res.data && typeof res.data === 'object'
                  ? (res.data as Record<string, unknown>)
                  : null;
              const rawDisposition = dataRec?.disposition;
              const disposition: 'started' | 'queued' | 'handled' =
                rawDisposition === 'queued' || rawDisposition === 'handled'
                  ? rawDisposition
                  : 'started';

              Queue.offerUnsafe(actionQueue, {
                _tag: 'PromptAccepted',
                cmdId: cmd.id,
                disposition,
                nowMs: Date.now(),
              });
            }).pipe(
              Effect.catch((fault) =>
                Effect.sync(() => {
                  Queue.offerUnsafe(actionQueue, {
                    _tag: 'PromptRejected',
                    code: 'attachment_unreadable',
                    text: fault.reason,
                    nowMs: Date.now(),
                  });
                }),
              ),
            ),
          ).pipe(Effect.forkScoped);

          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              connected = false;
              outQueue = null;
              Queue.endUnsafe(queue);
              yield* Fiber.interrupt(inputFiber);
              yield* Fiber.interrupt(eventFiber);
            }),
          );

          yield* Deferred.succeed(connectReady, undefined);
          return Stream.fromQueue(queue);
        }),
      );

    const interrupt: Effect.Effect<void, ToolFault> = Effect.gen(function* () {
      if (!connected) return;

      // Cancel any open dialogs first (Pi 1.10.0 `editor()` ignores abort signals).
      for (const requestId of [...pendingDialogs.keys()]) {
        const dialog = yield* clearDialogEntry(requestId);
        if (!dialog) continue;
        yield* rpc
          .sendExtensionUiResponse(formatPiDialogCancel(requestId))
          .pipe(Effect.catch(() => Effect.void));
        emitOut({
          _tag: 'InteractionResolved',
          requestId,
          kind: dialog.method === 'confirm' ? 'approval' : 'question',
          outcome: 'aborted',
        });
      }

      const reply = yield* Deferred.make<PiInterruptDecision>();
      Queue.offerUnsafe(actionQueue, { _tag: 'InterruptRequested', reply });
      const decision = yield* Deferred.await(reply);
      if (decision === 'active_execution') {
        yield* rpc.request('abort').pipe(Effect.asVoid);
      }
    });

    const respondToPrompt = (
      requestId: string,
      response: DriverInteractionResponse,
    ): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        const dialog = yield* clearDialogEntry(requestId);
        if (!dialog) {
          return yield* new ToolFault({ reason: 'InteractionNotFound' });
        }
        const wireResponse = formatPiDialogResponse(dialog, response);
        yield* rpc.sendExtensionUiResponse(wireResponse);
        const outcome =
          response.kind === 'approval'
            ? response.optionId === 'confirm'
              ? 'approved'
              : 'denied'
            : response.kind === 'question'
              ? response.cancelled
                ? 'cancelled'
                : 'answered'
              : 'cancelled';
        emitOut({
          _tag: 'InteractionResolved',
          requestId,
          kind: dialog.method === 'confirm' ? 'approval' : 'question',
          outcome,
        });
      });

    const cancelActivePrompt = (requestId: string): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        const dialog = yield* clearDialogEntry(requestId);
        if (!dialog) return;
        // Suppress duplicate `InteractionResolved`: `makeLiveSdkSession.sendLocked` emits `skipped`.
        yield* rpc
          .sendExtensionUiResponse(formatPiDialogCancel(requestId))
          .pipe(Effect.catch(() => Effect.void));
      });

    const setModel = (modelId: string): Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault> =>
      Effect.gen(function* () {
        const split = splitPiModelId(modelId);
        if (!split) {
          return yield* new ToolFault({ reason: `InvalidModelId: ${modelId}` });
        }
        yield* rpc.request('set_model', {
          provider: split.provider,
          modelId: split.modelId,
        });
        const capabilities = yield* refreshActiveThinkingLevels(modelId);
        const modelCap = capabilities.models.find((m) => m.id === modelId);
        const nextEffort =
          modelCap &&
          currentSettings.effort &&
          modelCap.supportedEfforts.includes(currentSettings.effort)
            ? currentSettings.effort
            : null;
        currentSettings = { ...currentSettings, model: modelId, effort: nextEffort };
        Queue.offerUnsafe(actionQueue, {
          _tag: 'SessionInfoUpdated',
          sessionId: turnState.sessionId,
          contextWindow: lookupContextWindow(modelId),
        });
        return { settings: currentSettings, capabilities };
      });

    const setEffort = (
      effort: string | null,
    ): Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault> =>
      Effect.gen(function* () {
        const level = effort ?? 'off';
        yield* rpc.request('set_thinking_level', { level });
        currentSettings = { ...currentSettings, effort };
        return { settings: currentSettings };
      });

    const setOption = (): Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault> =>
      Effect.fail(new ToolFault({ reason: 'OptionUnavailable' }));

    const setPlan = (): Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault> =>
      Effect.fail(new ToolFault({ reason: 'PlanUnsupported' }));

    const messageSubagent = (): Effect.Effect<void, ToolFault> =>
      Effect.fail(new ToolFault({ reason: 'SubagentReplyUnsupported' }));

    const stopSpawn = (spawnId: string): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        const spawn = turnState.spawns.get(spawnId);
        if (
          !turnState.piSubagentsDetected ||
          !spawn ||
          spawn.status !== 'running' ||
          !isValidPiSubagentId(spawnId)
        ) {
          return yield* new ToolFault({ reason: 'StopSpawnUnsupported' });
        }
        yield* rpc.request('prompt', { message: `/subagents-stop ${spawnId}` }).pipe(Effect.asVoid);
      });

    const readWorkflowAgentTranscript = (
      spawnId: string,
      agentId: string,
    ): Effect.Effect<readonly LiveSdkEntry[], ToolFault> =>
      Effect.gen(function* () {
        const cached = foregroundTranscripts.get(spawnId)?.get(agentId);
        if (cached) {
          return projectPiMessagesToEntries(
            (cached.messages ?? []).filter((m): m is Readonly<Record<string, unknown>> =>
              Boolean(m && typeof m === 'object'),
            ),
            { fallbackText: cached.fallbackText },
          ).entries;
        }

        if (!isValidPiSubagentId(spawnId) || !isValidPiSubagentId(agentId)) {
          return yield* new ToolFault({ reason: 'InvalidWorkflowAgentId' });
        }

        if (!turnState.piSubagentsDetected) {
          return yield* new ToolFault({ reason: 'WorkflowTranscriptUnavailable' });
        }

        nextInspectReqId += 1;
        const reqId = `isagi_inspect_${nextInspectReqId}`;
        const waiter = yield* Deferred.make<PiSubagentInspectReply, ToolFault>();
        inspectWaiters.set(reqId, waiter);

        const command =
          agentId === spawnId
            ? `/subagents-inspect-rpc ${reqId} ${spawnId}`
            : `/subagents-inspect-rpc ${reqId} ${spawnId} ${agentId}`;

        const dispatchExit = yield* rpc.request('prompt', { message: command }).pipe(Effect.exit);
        if (Exit.isFailure(dispatchExit)) {
          inspectWaiters.delete(reqId);
          return yield* new ToolFault({ reason: 'WorkflowTranscriptUnavailable' });
        }

        const timeoutMs = options.inspectTimeoutMs ?? PI_SUBAGENTS_INSPECT_TIMEOUT_MS;
        const reply = yield* Deferred.await(waiter).pipe(
          Effect.timeout(timeoutMs),
          Effect.catchTag('TimeoutError', () => {
            inspectWaiters.delete(reqId);
            return Effect.fail(new ToolFault({ reason: 'WorkflowTranscriptUnavailable' }));
          }),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              inspectWaiters.delete(reqId);
            }),
          ),
        );

        if (reply.error) {
          return yield* new ToolFault({
            reason: `WorkflowTranscriptUnavailable: ${reply.error.message}`,
          });
        }

        return projectPiMessagesToEntries(
          (reply.messages ?? []).filter((m): m is Readonly<Record<string, unknown>> =>
            Boolean(m && typeof m === 'object'),
          ),
          { fallbackText: reply.finalOutput },
        ).entries;
      });

    const getRewindGuard = () => ({
      piStreaming: turnState.piStreaming,
      hasOpenDialog: pendingDialogs.size > 0,
      hasActiveAsyncRuns: turnState.trackedAsyncRuns.size > 0,
      hasPendingInspectWaiters: inspectWaiters.size > 0,
      promptIdToEntryId: turnState.promptIdToEntryId,
      previousSubagentsDetected: turnState.piSubagentsDetected,
    });

    const previewRewind = (targetPromptId: string) =>
      previewPiRewind(targetPromptId, getRewindGuard());

    const rewind = (input: import('../../drivers/sdk/contract.js').RewindSessionInput) =>
      executePiRewind(rpc, input, getRewindGuard()).pipe(
        Effect.tap((outcome) =>
          Effect.sync(() => {
            foregroundTranscripts.clear();
            for (const [spawnId, map] of outcome.foregroundTranscripts) {
              foregroundTranscripts.set(spawnId, map);
            }
            Queue.offerUnsafe(actionQueue, {
              _tag: 'RewindCompleted',
              liveSessionId: outcome.liveSessionId,
              resetSessionStarted: outcome.resetSessionStarted,
              promptEntryIds: outcome.promptEntryIds,
              lastSeenEntryId: outcome.lastSeenEntryId,
              spawns: outcome.result.spawns,
              piSubagentsDetected: outcome.piSubagentsDetected,
            });
          }),
        ),
        Effect.map((outcome) => outcome.result),
      );

    return {
      initialSessionId: options.sessionId ?? null,
      initialHistory,
      initialSpawns,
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
