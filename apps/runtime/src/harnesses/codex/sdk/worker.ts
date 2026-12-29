/**
 * Isagi's Codex `LiveSdkSessionSource`, over `codex app-server` (JSON-RPC over stdio).
 *
 * `CodexWorkerOptions` and test seams stay strictly private inside `harnesses/codex/sdk/`.
 */
import process from 'node:process';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type { Skill, SkillsUnavailable } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import {
  Deferred,
  Effect,
  PubSub,
  Queue,
  Schema,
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
  normalizeSkills,
  type DriverCapabilities,
  type DriverInteractionResponse,
  type LastUsedSettings,
  type LiveSdkSessionSource,
  type LiveSdkSourceCommand,
  type LiveSdkSourceEvent,
  type PendingInteraction,
  RewindRefusedError,
  type RewindSourcePreview,
  type RewindSessionInput,
  type RewindSourceResult,
  type SessionSettings,
  type WorkerSetupError,
} from '../../drivers/sdk/index.js';
import {
  buildCodexApprovalModeGroup,
  buildCodexApprovalModes,
  codexBuildModes,
  matchCodexEffectiveMode,
  parseCodexApprovalModeId,
  type CodexApprovalModeId,
  type CodexConfigRequirements,
} from './approval-modes.js';
import { attachWith, readCodexThreadHistory } from './attach.js';
import {
  buildCodexUserInput,
  mapCodexApprovalRequest,
  mapCodexAsyncQuestion,
  mapCodexBlockingQuestion,
  parseCodexModelList,
  threadRequest,
  turnStartParams,
} from './connect.js';
import {
  parseCodexConfigRead,
  readCodexNativeLastUsed,
  resolveCodexStartupSettings,
  type CodexNativeLastUsed,
} from './last-used.js';
import { openAppServer, type OpenTransport } from './process.js';
import {
  errorInfoName,
  frameOf,
  SkillsListResponse,
  ThreadResponse,
  type Notification,
} from './protocol.js';
import {
  failureAnnotations,
  initialize,
  isNotSteerable,
  makeRpc,
  type Rpc,
  type ServerRequest,
  type ServerRequestReply,
} from './rpc.js';
import { emptyCodexSubagentHydration, type CodexSubagentHydration } from './transcript.js';
import { initialTurnState, step, type TurnState } from './turn.js';

export type { AttachedCodexThread } from './attach.js';
export { composeCodexMessage } from './connect.js';

/** Private options for constructing a Codex `LiveSdkSessionSource` (never in `harnesses/contract.ts`). */
export interface CodexWorkerOptions {
  readonly cwd: string;
  readonly executable?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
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
        readonly harness: 'codex';
        readonly rejected: boolean;
        readonly resetsAt: number | null;
      }) => Effect.Effect<void>)
    | undefined;
  /** Test seams. */
  readonly openTransport?: OpenTransport | undefined;
  readonly readNativeLastUsed?: (() => CodexNativeLastUsed) | undefined;
}

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripNullFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNullFields);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== null && v !== undefined) {
      out[k] = stripNullFields(v);
    }
  }
  return out;
}

function extractPlanTitle(markdown: string): string {
  for (const line of markdown.split('\n')) {
    const match = /^#{1,3}\s+(.+)$/.exec(line.trim());
    if (match?.[1]) return match[1].trim();
  }
  return 'Implementation Plan';
}

interface PendingBlockingServerRequest {
  readonly kind: 'approval' | 'question';
  readonly method: string;
  readonly requestedPermissions?: unknown;
  readonly respond: (reply: ServerRequestReply) => Effect.Effect<void>;
}

interface PendingAsyncQuestion {
  readonly requestId: string;
  readonly interaction: Extract<PendingInteraction, { readonly kind: 'question' }>;
}

interface PendingCodexPlan {
  readonly requestId: string;
  readonly title: string;
  readonly markdown: string;
}

const INTERACTIVE_APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);

function formatAsyncAnswerPrompt(
  interaction: Extract<PendingInteraction, { readonly kind: 'question' }>,
  answers: Readonly<Record<string, readonly string[]>>,
): string {
  const lines: string[] = [];
  for (const q of interaction.questions) {
    const vals = answers[q.id] ?? answers[q.question] ?? [];
    if (vals.length > 0) {
      lines.push(
        interaction.questions.length > 1 ? `${q.question}: ${vals.join(', ')}` : vals.join(', '),
      );
    }
  }
  return lines.join('\n') || 'Continue.';
}

export const codexWorkerSource = (
  options: CodexWorkerOptions,
): Effect.Effect<LiveSdkSessionSource, WorkerSetupError, Scope.Scope> =>
  Effect.gen(function* () {
    const open =
      options.openTransport ??
      openAppServer(options.environment ?? process.env, options.executable);
    const attached =
      options.sessionId === undefined
        ? {
            cwd: options.cwd,
            model: undefined,
            effort: undefined,
            history: [],
            spawns: [],
            hydration: emptyCodexSubagentHydration(),
          }
        : yield* attachWith(open)(options.sessionId);
    let resetTrackerOnRewind: ((hydration: CodexSubagentHydration) => void) | null = null;

    const skillPaths = new Map<string, string>();
    const blockingRequests = new Map<string, PendingBlockingServerRequest>();
    const sideEvents = yield* Queue.unbounded<LiveSdkSourceEvent, Cause.Done>();
    const completions = yield* PubSub.unbounded<void>();
    const dispatchLock = yield* Semaphore.make(1);
    const queuedCommands: LiveSdkSourceCommand[] = [];

    let rpc: Rpc | null = null;
    let threadId: string | null = options.sessionId ?? null;
    let activeTurnId: string | null = null;
    let turnBusy = false;
    let turnStartInFlight = false;
    let compactStartInFlight = false;
    let pendingInterrupt = false;
    const completedTurnIds = new Set<string>();
    const turnIdByPromptId = new Map<string, string>();
    const knownTurnIds = new Set<string>();
    for (const entry of attached.history) {
      if (entry._tag === 'prompt' && entry.parentToolUseId === null && entry.id !== undefined) {
        knownTurnIds.add(entry.id);
      }
    }
    const resolveCodexTargetTurnId = (targetPromptId: string): string | null => {
      const mapped = turnIdByPromptId.get(targetPromptId);
      if (mapped !== undefined) return mapped;
      if (knownTurnIds.has(targetPromptId)) return targetPromptId;
      return null;
    };
    let defaultModelId: string | null = attached.model ?? null;
    let defaultEffortByModel = new Map<string, string>();
    let savedRequirements: CodexConfigRequirements | undefined;
    const initialMode = parseCodexApprovalModeId(options.initialSettings?.options?.approvalMode);
    let heldApprovalMode: CodexApprovalModeId | null = initialMode;
    let pendingAsyncQuestion: PendingAsyncQuestion | null = null;
    let pendingPlan: PendingCodexPlan | null = null;
    let latestPlanMarkdownInTurn: string | null = null;
    let nextPlanSeq = 0;

    let approvalModes = buildCodexApprovalModes();
    let capabilities: DriverCapabilities = {
      harness: 'codex',
      protocolLabel: 'Codex App Server',
      models: [],
      optionGroups: [buildCodexApprovalModeGroup(approvalModes)],
      plan: { supported: false, applies: 'next-turn' },
      rewind: { conversation: true, files: false },
      compact: { supported: true, supportsInstructions: false },
      supportsSteer: true,
      supportsInterrupt: true,
      supportsImages: true,
      updatedAt: new Date().toISOString(),
    };

    let settings: SessionSettings = {
      model: options.initialSettings?.model ?? attached.model ?? null,
      effort: options.initialSettings?.effort ?? attached.effort ?? null,
      options: initialMode !== null ? { approvalMode: initialMode } : {},
      effectiveOptions: {},
      pendingOptions: {},
      plan: false,
      pendingPlan: null,
    };

    const emitSideEvent = (event: LiveSdkSourceEvent): Effect.Effect<void> =>
      Queue.offer(sideEvents, event).pipe(Effect.asVoid);

    const onServerRequest = (req: ServerRequest): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const requestId = String(req.id);
        if (INTERACTIVE_APPROVAL_METHODS.has(req.method)) {
          const interaction = mapCodexApprovalRequest(requestId, req.method, req.params);
          const rec = isRecord(req.params) ? req.params : {};
          blockingRequests.set(requestId, {
            kind: 'approval',
            method: req.method,
            ...(req.method === 'item/permissions/requestApproval'
              ? { requestedPermissions: isRecord(rec['permissions']) ? rec['permissions'] : {} }
              : {}),
            respond: req.respond,
          });
          yield* emitSideEvent({ _tag: 'InteractionRequested', interaction });
          return true;
        }
        if (req.method === 'item/tool/requestUserInput') {
          const interaction = mapCodexBlockingQuestion(requestId, req.params);
          blockingRequests.set(requestId, {
            kind: 'question',
            method: req.method,
            respond: req.respond,
          });
          yield* emitSideEvent({ _tag: 'InteractionRequested', interaction });
          return true;
        }
        // mcpServer/elicitation/request and unknown methods fall back to declineReply
        return false;
      });

    const rpcStartLock = yield* Semaphore.make(1);

    const ensureRpcStarted = (): Effect.Effect<Rpc, ToolFault, Scope.Scope> =>
      rpcStartLock.withPermits(1)(
        Effect.gen(function* () {
          if (rpc !== null) return rpc;
          const startup = () => new ToolFault({ reason: 'CodexStartup' });
          const transport = yield* open.pipe(Effect.mapError(startup));
          const client = yield* makeRpc(transport, { onServerRequest });
          yield* initialize(client).pipe(Effect.mapError(startup));
          rpc = client;
          return client;
        }),
      );

    // Ensure the scope holds the single app-server lifecycle
    const sourceScope = yield* Effect.scope;
    yield* Effect.addFinalizer(() => Queue.end(sideEvents).pipe(Effect.asVoid));

    const effectiveModelForTurn = (): string =>
      settings.model ?? defaultModelId ?? capabilities.models[0]?.id ?? 'gpt-5-codex';

    const effectiveEffortForTurn = (modelId: string): string =>
      settings.effort ?? defaultEffortByModel.get(modelId) ?? 'medium';

    const dispatchCommandLocked = (
      client: Rpc,
      command: LiveSdkSourceCommand,
    ): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        if (!threadId) return;

        if (command.kind === 'compact') {
          compactStartInFlight = true;
          const compactRes = yield* client
            .request('thread/compact/start', { threadId })
            .pipe(Effect.result);
          if (compactRes._tag === 'Success') return;
          compactStartInFlight = false;
          pendingInterrupt = false;
          if (compactRes.failure._tag === 'RpcClosed') return;
          yield* Effect.logWarning('Codex thread/compact/start failed').pipe(
            Effect.annotateLogs({
              threadId,
              error: compactRes.failure.message,
            }),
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

        // Resolve any pending Codex 0.177.3 async question before dispatching a user message
        if (pendingAsyncQuestion !== null) {
          const asyncQ = pendingAsyncQuestion;
          pendingAsyncQuestion = null;
          yield* emitSideEvent({
            _tag: 'InteractionResolved',
            requestId: asyncQ.requestId,
            kind: 'question',
            outcome: 'answered',
            summary: command.prompt,
          });
        }

        // Apply pending next-turn settings as this turn starts
        const activeApprovalMode = parseCodexApprovalModeId(
          settings.pendingOptions.approvalMode ?? settings.options.approvalMode,
        );
        const activePlan = settings.pendingPlan ?? settings.plan;
        if (settings.pendingOptions.approvalMode !== undefined || settings.pendingPlan !== null) {
          if (activeApprovalMode !== null) heldApprovalMode = activeApprovalMode;
          const { approvalMode: _clearedPending, ...restPending } = settings.pendingOptions;
          settings = {
            ...settings,
            options:
              activeApprovalMode !== null
                ? { ...settings.options, approvalMode: activeApprovalMode }
                : settings.options,
            effectiveOptions:
              activeApprovalMode !== null
                ? { ...settings.effectiveOptions, approvalMode: activeApprovalMode }
                : settings.effectiveOptions,
            pendingOptions: restPending,
            plan: activePlan,
            pendingPlan: null,
          };
          yield* emitSideEvent({ _tag: 'SettingsChanged', settings });
        }

        const model = effectiveModelForTurn();
        const effort = effectiveEffortForTurn(model);

        if (command.delivery === 'steer' && turnBusy && activeTurnId !== null) {
          const steerResult = yield* client
            .request('turn/steer', {
              threadId,
              expectedTurnId: activeTurnId,
              input: buildCodexUserInput(command, skillPaths),
              clientUserMessageId: command.id,
            })
            .pipe(Effect.result);
          if (steerResult._tag === 'Success') return;
          if (steerResult.failure._tag === 'RpcClosed') return;
          if (!turnBusy) {
            // Turn finished while steer was in flight (e.g. expectedTurnId mismatch): fall through to turn/start.
          } else if (isNotSteerable(steerResult.failure)) {
            queuedCommands.push(command);
            return;
          } else {
            return yield* new ToolFault({ reason: 'CodexMessageRejected' });
          }
        }

        const params = turnStartParams({
          threadId,
          cwd: attached.cwd,
          command,
          model,
          effort,
          approvalMode: activeApprovalMode,
          plan: activePlan,
          skillPaths,
        });

        turnStartInFlight = true;
        const startResult = yield* client.request('turn/start', params).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              turnStartInFlight = false;
            }),
          ),
          Effect.result,
        );
        if (startResult._tag === 'Success') {
          const res = isRecord(startResult.success) ? startResult.success : {};
          const turnObj = isRecord(res['turn']) ? res['turn'] : {};
          const startedId = typeof turnObj['id'] === 'string' ? turnObj['id'] : null;
          if (startedId !== null) {
            turnIdByPromptId.set(command.id, startedId);
            knownTurnIds.add(startedId);
          }
          if (startedId !== null && completedTurnIds.has(startedId)) {
            // Fast-failing turn already completed on the notification fiber; never stick turnBusy=true.
            pendingInterrupt = false;
            return;
          }
          turnBusy = true;
          if (startedId !== null) {
            activeTurnId = startedId;
            if (pendingInterrupt) {
              pendingInterrupt = false;
              yield* client
                .request('turn/interrupt', { threadId, turnId: startedId })
                .pipe(
                  Effect.catch((err) =>
                    Effect.logWarning('Codex deferred turn/interrupt failed').pipe(
                      Effect.annotateLogs({ threadId, turnId: startedId, error: String(err) }),
                    ),
                  ),
                );
            }
          }
          return;
        }
        pendingInterrupt = false;
        if (isNotSteerable(startResult.failure)) {
          queuedCommands.push(command);
          return;
        }
        if (startResult.failure._tag === 'RpcClosed') return;
        return yield* new ToolFault({ reason: 'CodexMessageRejected' });
      });

    const dispatchCommandNow = (
      client: Rpc,
      command: LiveSdkSourceCommand,
    ): Effect.Effect<void, ToolFault> =>
      dispatchLock.withPermits(1)(dispatchCommandLocked(client, command));

    const handleCommandRejection = (fault: ToolFault): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* Effect.logWarning('Codex command dispatch failed').pipe(
          Effect.annotateLogs({ threadId, reason: fault.reason }),
        );
        for (const ev of commandRejectionEvents({
          turnRunning: turnBusy,
          code: fault.reason,
          text: `Codex rejected message (${fault.reason}).`,
        })) {
          yield* emitSideEvent(ev);
        }
      });

    const drainQueuedCommands = (client: Rpc): Effect.Effect<void> =>
      dispatchLock.withPermits(1)(
        Effect.gen(function* () {
          if (turnBusy || queuedCommands.length === 0) return;
          const next = queuedCommands.shift()!;
          const nextCommand: LiveSdkSourceCommand =
            next.kind === 'compact' ? next : { ...next, delivery: 'send' };
          yield* dispatchCommandLocked(client, nextCommand).pipe(
            Effect.catch(handleCommandRejection),
          );
        }),
      );

    const handshake: LiveSdkSessionSource['handshake'] = Effect.gen(function* () {
      const client = yield* ensureRpcStarted().pipe(Scope.provide(sourceScope));

      const [modelsRaw, collabRaw, reqRaw, configRaw] = yield* Effect.all(
        [
          client.request('model/list', {}).pipe(Effect.catch(() => Effect.succeed(null))),
          client
            .request('collaborationMode/list', {})
            .pipe(Effect.catch(() => Effect.succeed(null))),
          client
            .request('configRequirements/read', {})
            .pipe(Effect.catch(() => Effect.succeed(null))),
          options.sessionId === undefined
            ? client.request('config/read', { includeLayers: true, cwd: attached.cwd }).pipe(
                Effect.timeoutOrElse({
                  duration: '2 seconds',
                  orElse: () => Effect.succeed(null),
                }),
                Effect.catch(() => Effect.succeed(null)),
              )
            : Effect.succeed(null),
        ],
        { concurrency: 'unbounded' },
      );

      const parsedModels = parseCodexModelList(modelsRaw);
      defaultModelId = parsedModels.defaultModelId ?? defaultModelId;
      defaultEffortByModel = new Map(
        parsedModels.models
          .filter((m) => typeof m.defaultEffort === 'string')
          .map((m) => [m.id, m.defaultEffort!]),
      );

      // Resilient Plan support check from collaborationMode/list
      let planSupported = false;
      if (isRecord(collabRaw)) {
        const list = Array.isArray(collabRaw['data'])
          ? collabRaw['data']
          : Array.isArray(collabRaw['modes'])
            ? collabRaw['modes']
            : [];
        planSupported = list.some(
          (item) => isRecord(item) && (item['mode'] === 'plan' || item['id'] === 'plan'),
        );
      }

      let requirements: CodexConfigRequirements | undefined;
      if (isRecord(reqRaw)) {
        const req =
          'requirements' in reqRaw
            ? isRecord(reqRaw['requirements'])
              ? reqRaw['requirements']
              : {}
            : reqRaw;
        const allowedApprovalPolicies = Array.isArray(req['allowedApprovalPolicies'])
          ? req['allowedApprovalPolicies'].filter((v): v is string => typeof v === 'string')
          : undefined;
        const allowedSandboxModes = Array.isArray(req['allowedSandboxModes'])
          ? req['allowedSandboxModes'].filter((v): v is string => typeof v === 'string')
          : undefined;
        requirements = {
          allowedApprovalPolicies,
          allowedSandboxModes,
        };
      }

      savedRequirements = requirements;
      approvalModes = buildCodexApprovalModes({ requirements: savedRequirements });
      capabilities = {
        ...capabilities,
        models: parsedModels.models,
        optionGroups: [buildCodexApprovalModeGroup(approvalModes)],
        plan: { supported: planSupported, applies: 'next-turn' },
        updatedAt: new Date().toISOString(),
      };

      if (options.sessionId === undefined) {
        const nativeLastUsed = yield* Effect.try(() =>
          options.readNativeLastUsed
            ? options.readNativeLastUsed()
            : readCodexNativeLastUsed({ environment: options.environment ?? process.env }),
        ).pipe(
          Effect.catch((error) =>
            Effect.logDebug('Failed to read Codex native last-used settings').pipe(
              Effect.annotateLogs({ cause: describeOperationalCause(error) }),
              Effect.as<CodexNativeLastUsed>({}),
            ),
          ),
        );
        const configRead = parseCodexConfigRead(configRaw);
        const resolved = resolveCodexStartupSettings({
          isagiLastUsed: options.lastUsedSettings,
          nativeLastUsed,
          configRead,
          models: capabilities.models,
          defaultModelId,
          defaultEffortByModel,
          approvalModes,
          fixedModel: settings.model,
          fixedEffort: settings.effort,
          fixedApprovalMode: parseCodexApprovalModeId(settings.options.approvalMode),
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
      } else {
        const defaultApprovalMode =
          parseCodexApprovalModeId(
            approvalModes.find((m) => m.isHarnessDefault && m.available)?.id ??
              approvalModes.find((m) => m.available)?.id,
          ) ?? null;
        if (settings.effectiveOptions.approvalMode === undefined) {
          const resolvedMode =
            parseCodexApprovalModeId(settings.options.approvalMode) ?? defaultApprovalMode;
          if (resolvedMode !== null) {
            settings = {
              ...settings,
              effectiveOptions: { ...settings.effectiveOptions, approvalMode: resolvedMode },
            };
          }
        }

        if (settings.model === null && defaultModelId !== null) {
          settings = {
            ...settings,
            model: defaultModelId,
            effort: settings.effort ?? defaultEffortByModel.get(defaultModelId) ?? null,
          };
        }
      }

      return { capabilities, settings, context: null };
    });

    const discoverSkills: Effect.Effect<readonly Skill[], SkillsUnavailable> = boundedListing(
      Effect.gen(function* () {
        const client = yield* ensureRpcStarted().pipe(Scope.provide(sourceScope));
        const skillsRaw = yield* client
          .request('skills/list', { cwds: [attached.cwd] })
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(SkillsListResponse)));
        const normalizedSkills = normalizeSkills(
          skillsRaw.data.flatMap((entry) =>
            entry.skills.flatMap((skill) =>
              skill.enabled
                ? [{ name: skill.name, description: skill.description, path: skill.path }]
                : [],
            ),
          ),
        );
        const skills: Skill[] = [];
        skillPaths.clear();
        for (const { name, description, path } of normalizedSkills) {
          if (path) skillPaths.set(name, path);
          skills.push({ name, description });
        }
        return skills;
      }),
      (error) =>
        Effect.logWarning('Codex SDK worker skills unavailable').pipe(
          Effect.annotateLogs(
            error instanceof ToolFault
              ? { error: error.reason }
              : failureAnnotations(error as Parameters<typeof failureAnnotations>[0]),
          ),
        ),
    );

    const connectReady = yield* Deferred.make<void>();
    const connect: LiveSdkSessionSource['connect'] = (input, initialSettings) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const client = yield* ensureRpcStarted().pipe(Scope.provide(sourceScope));

          const connectMode = parseCodexApprovalModeId(initialSettings.options.approvalMode);
          settings = {
            ...settings,
            model: initialSettings.model ?? settings.model,
            effort: initialSettings.effort ?? settings.effort,
            options: connectMode !== null ? { ...settings.options, approvalMode: connectMode } : {},
            plan: initialSettings.plan,
          };
          heldApprovalMode = connectMode ?? heldApprovalMode;

          const startup = () => new ToolFault({ reason: 'CodexStartup' });
          const [method, params] = threadRequest(
            { cwd: attached.cwd, resume: options.sessionId },
            {
              model: settings.model,
              approvalMode: parseCodexApprovalModeId(settings.options.approvalMode),
            },
          );
          const threadResRaw = yield* client.request(method, params).pipe(Effect.mapError(startup));
          const { thread } = yield* Schema.decodeUnknownEffect(ThreadResponse)(threadResRaw).pipe(
            Effect.mapError(startup),
          );
          threadId = thread.id;

          // Match effective policy returned by thread/start (preserving org configRequirements)
          if (isRecord(threadResRaw)) {
            const matched = matchCodexEffectiveMode({
              approvalPolicy: threadResRaw['approvalPolicy'],
              sandboxPolicy: threadResRaw['sandboxPolicy'],
              sandbox: threadResRaw['sandbox'],
            });
            if (matched !== null) {
              if (settings.options.approvalMode === undefined) {
                approvalModes = buildCodexApprovalModes({
                  defaultMode: matched,
                  requirements: savedRequirements,
                });
                capabilities = {
                  ...capabilities,
                  optionGroups: [buildCodexApprovalModeGroup(approvalModes)],
                  updatedAt: new Date().toISOString(),
                };
              }
              settings = {
                ...settings,
                effectiveOptions: { ...settings.effectiveOptions, approvalMode: matched },
              };
              yield* emitSideEvent({ _tag: 'SettingsChanged', settings, capabilities });
            }
          }

          // Pipe incoming commands into dispatchCommandNow; handle per-command rejections without killing the pump.
          yield* input.pipe(
            Stream.runForEach((command) =>
              dispatchCommandNow(client, command).pipe(Effect.catch(handleCommandRejection)),
            ),
            Effect.forkScoped,
          );

          const exited = new ToolFault({ reason: 'CodexExited' });
          let trackerState: TurnState = initialTurnState(thread.id, attached.hydration, {
            isNewThread: options.sessionId === undefined,
          });
          resetTrackerOnRewind = (hydration) => {
            trackerState = initialTurnState(thread.id, hydration, { isNewThread: false });
          };

          const processNotification = (
            notification: Notification,
          ): Effect.Effect<readonly LiveSdkSourceEvent[]> =>
            Effect.gen(function* () {
              const frame = frameOf(notification.method, notification.params);
              const extraBefore: LiveSdkSourceEvent[] = [];
              const extraAfter: LiveSdkSourceEvent[] = [];

              if (frame?._tag === 'TurnStarted' && frame.threadId === thread.id) {
                turnBusy = true;
                compactStartInFlight = false;
                activeTurnId = frame.turnId ?? activeTurnId;
                latestPlanMarkdownInTurn = null;
                if (pendingInterrupt && activeTurnId !== null) {
                  pendingInterrupt = false;
                  const turnToInterrupt = activeTurnId;
                  yield* client
                    .request('turn/interrupt', { threadId: thread.id, turnId: turnToInterrupt })
                    .pipe(
                      Effect.catch((err) =>
                        Effect.logWarning('Codex deferred turn/interrupt failed').pipe(
                          Effect.annotateLogs({
                            threadId: thread.id,
                            turnId: turnToInterrupt,
                            error: String(err),
                          }),
                        ),
                      ),
                    );
                }
              }

              if (frame?._tag === 'ServerRequestResolved') {
                const pending = blockingRequests.get(frame.requestId);
                if (pending) {
                  blockingRequests.delete(frame.requestId);
                  extraBefore.push({
                    _tag: 'InteractionResolved',
                    requestId: frame.requestId,
                    kind: pending.kind,
                    outcome: 'aborted',
                  });
                }
              }

              if (frame?._tag === 'ItemCompleted' && frame.threadId === thread.id) {
                if (frame.item.type === 'plan' && frame.item.text) {
                  latestPlanMarkdownInTurn = frame.item.text;
                }
                const asyncQ = mapCodexAsyncQuestion(frame.item);
                if (asyncQ !== null) {
                  pendingAsyncQuestion = { requestId: asyncQ.requestId, interaction: asyncQ };
                  extraAfter.push({ _tag: 'InteractionRequested', interaction: asyncQ });
                }
              }

              if (frame?._tag === 'RateLimits' && options.onQuotaObserved) {
                const rawReset = frame.fullResetsAt ?? frame.primaryResetsAt;
                const resetsAtMs =
                  rawReset !== null ? (rawReset < 1e12 ? rawReset * 1000 : rawReset) : null;
                yield* options
                  .onQuotaObserved({
                    harness: 'codex',
                    rejected: frame.fullResetsAt !== undefined,
                    resetsAt: resetsAtMs,
                  })
                  .pipe(Effect.catch(() => Effect.void));
              }

              if (
                frame?._tag === 'TurnCompleted' &&
                frame.threadId === thread.id &&
                errorInfoName(frame.errorInfo) === 'usageLimitExceeded' &&
                options.onQuotaObserved
              ) {
                const rawReset = trackerState.resetsAt ?? null;
                const resetsAtMs =
                  rawReset !== null ? (rawReset < 1e12 ? rawReset * 1000 : rawReset) : null;
                yield* options
                  .onQuotaObserved({
                    harness: 'codex',
                    rejected: true,
                    resetsAt: resetsAtMs,
                  })
                  .pipe(Effect.catch(() => Effect.void));
              }

              if (frame?._tag === 'TurnCompleted' && frame.threadId === thread.id) {
                const paramsRec = isRecord(notification.params) ? notification.params : {};
                const turnRec = isRecord(paramsRec['turn']) ? paramsRec['turn'] : {};
                if (typeof turnRec['id'] === 'string') {
                  completedTurnIds.add(turnRec['id']);
                }
              }

              // If turn was interrupted while an async question was pending, resolve it as aborted BEFORE turnEnd/Settled
              if (
                frame?._tag === 'TurnCompleted' &&
                frame.threadId === thread.id &&
                frame.status === 'interrupted' &&
                pendingAsyncQuestion !== null
              ) {
                const asyncQ = pendingAsyncQuestion;
                pendingAsyncQuestion = null;
                extraBefore.push({
                  _tag: 'InteractionResolved',
                  requestId: asyncQ.requestId,
                  kind: 'question',
                  outcome: 'aborted',
                });
              }

              if (
                frame?._tag === 'TurnCompleted' &&
                frame.threadId === thread.id &&
                trackerState.compacting &&
                frame.status === 'failed'
              ) {
                const paramsRec = isRecord(notification.params) ? notification.params : {};
                const turnRec = isRecord(paramsRec['turn']) ? paramsRec['turn'] : {};
                const errRec = isRecord(turnRec['error']) ? turnRec['error'] : null;
                yield* Effect.logWarning('Codex compaction turn failed').pipe(
                  Effect.annotateLogs({
                    threadId: thread.id,
                    turnId: frame.turnId ?? null,
                    errorInfo: errorInfoName(frame.errorInfo) ?? null,
                    errorMessage:
                      typeof errRec?.['message'] === 'string' ? errRec['message'] : null,
                  }),
                );
              }

              const [nextState, outputs] = step(trackerState, notification);
              trackerState = nextState;

              const completedMain = outputs.some((o) => o._tag === 'MainTurnCompleted');
              if (completedMain) {
                const succeededMain = outputs.some(
                  (o) =>
                    o._tag === 'Entry' &&
                    o.entry._tag === 'turnEnd' &&
                    o.entry.outcome === 'success',
                );
                turnBusy = false;
                compactStartInFlight = false;
                activeTurnId = null;
                yield* PubSub.publish(completions, undefined);

                // Capture 1: If Plan mode turn succeeded with a plan item, raise PendingInteraction('plan')
                if (settings.plan && succeededMain && latestPlanMarkdownInTurn !== null) {
                  const markdown = latestPlanMarkdownInTurn;
                  latestPlanMarkdownInTurn = null;
                  const title = extractPlanTitle(markdown);
                  const requestId = `codex-plan-${++nextPlanSeq}`;
                  pendingPlan = { requestId, title, markdown };
                  extraAfter.push({
                    _tag: 'InteractionRequested',
                    interaction: {
                      kind: 'plan',
                      requestId,
                      plan: { title, markdown, version: 1 },
                      buildModes: [...codexBuildModes(heldApprovalMode, approvalModes)],
                      requestedAt: Date.now(),
                    },
                  });
                } else {
                  latestPlanMarkdownInTurn = null;
                  yield* drainQueuedCommands(client);
                }
              }

              const mapped: LiveSdkSourceEvent[] = [];
              for (const o of outputs) {
                if (o._tag !== 'MainTurnCompleted') mapped.push(o);
              }
              return [...extraBefore, ...mapped, ...extraAfter];
            });

          const frameStream = client.notifications.pipe(
            Stream.concat(Stream.fail(exited)),
            Stream.mapEffect(processNotification),
            Stream.flattenIterable,
          );

          const started: Stream.Stream<LiveSdkSourceEvent> =
            options.sessionId === undefined
              ? Stream.make({ _tag: 'SessionStarted', sessionId: thread.id })
              : Stream.empty;

          yield* Deferred.succeed(connectReady, undefined);
          return Stream.concat(started, Stream.merge(frameStream, Stream.fromQueue(sideEvents)));
        }),
      );

    const respondToPrompt = (
      requestId: string,
      response: DriverInteractionResponse,
    ): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        // 1. Blocking server request
        const blocking = blockingRequests.get(requestId);
        if (blocking) {
          if (response.kind !== blocking.kind) {
            return yield* new ToolFault({ reason: 'InvalidInteractionResponse' });
          }
          blockingRequests.delete(requestId);
          if (response.kind === 'approval' && blocking.kind === 'approval') {
            if (blocking.method === 'item/permissions/requestApproval') {
              const granted =
                response.optionId === 'accept' || response.optionId === 'acceptForSession';
              const scope = response.optionId === 'acceptForSession' ? 'session' : 'turn';
              yield* blocking.respond({
                result: {
                  permissions: granted ? stripNullFields(blocking.requestedPermissions ?? {}) : {},
                  scope,
                },
              });
              yield* emitSideEvent({
                _tag: 'InteractionResolved',
                requestId,
                kind: 'approval',
                outcome: granted ? 'approved' : 'denied',
              });
              return;
            }
            const decision =
              response.optionId === 'acceptForSession'
                ? 'acceptForSession'
                : response.optionId === 'accept'
                  ? 'accept'
                  : 'decline';
            yield* blocking.respond({ result: { decision } });
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'approval',
              outcome: decision === 'decline' ? 'denied' : 'approved',
            });
            return;
          }
          if (response.kind === 'question' && blocking.kind === 'question') {
            const answersObj: Record<string, { readonly answers: readonly string[] }> = {};
            if (!response.cancelled) {
              for (const [k, v] of Object.entries(response.answers)) {
                answersObj[k] = { answers: v };
              }
            }
            yield* blocking.respond({ result: { answers: answersObj } });
            const summary = response.cancelled
              ? undefined
              : Object.values(response.answers).flat().join(', ');
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'question',
              outcome: response.cancelled ? 'cancelled' : 'answered',
              ...(summary ? { summary } : {}),
            });
            return;
          }
        }

        // 2. Codex 0.177.3 async question
        if (
          pendingAsyncQuestion &&
          pendingAsyncQuestion.requestId === requestId &&
          response.kind === 'question'
        ) {
          const asyncQ = pendingAsyncQuestion;
          pendingAsyncQuestion = null;
          if (response.cancelled) {
            yield* emitSideEvent({
              _tag: 'InteractionResolved',
              requestId,
              kind: 'question',
              outcome: 'cancelled',
            });
            return;
          }
          const text = formatAsyncAnswerPrompt(asyncQ.interaction, response.answers);
          yield* emitSideEvent({
            _tag: 'InteractionResolved',
            requestId,
            kind: 'question',
            outcome: 'answered',
            summary: text,
          });
          if (rpc && threadId) {
            yield* dispatchCommandNow(rpc, {
              id: `async-answer-${Date.now()}`,
              prompt: text,
              modifiers: [],
              attachments: [],
              delivery: turnBusy ? 'steer' : 'send',
            });
          }
          return;
        }

        // 3. Codex Capture 1 Plan hand-off
        if (pendingPlan && pendingPlan.requestId === requestId && response.kind === 'plan') {
          const plan = pendingPlan;
          pendingPlan = null;
          if (response.decision === 'build') {
            const buildMode = parseCodexApprovalModeId(response.buildMode);
            if (buildMode === null) {
              return yield* new ToolFault({
                reason: `InvalidInteractionResponse: Unknown build mode '${response.buildMode}'.`,
              });
            }
            heldApprovalMode = buildMode;
            const { approvalMode: _clearedPending, ...restPending } = settings.pendingOptions;
            settings = {
              ...settings,
              options: { ...settings.options, approvalMode: buildMode },
              effectiveOptions: { ...settings.effectiveOptions, approvalMode: buildMode },
              pendingOptions: restPending,
              plan: false,
              pendingPlan: null,
            };
            yield* emitSideEvent({ _tag: 'SettingsChanged', settings });
            yield* emitSideEvent({
              _tag: 'PlanApproved',
              plan: {
                title: plan.title,
                markdown: plan.markdown,
                version: 1,
                nativeSessionId: threadId ?? '',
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
            if (rpc && threadId) {
              yield* dispatchCommandNow(rpc, {
                id: `plan-build-${Date.now()}`,
                prompt: 'Proceed with implementing the approved plan.',
                modifiers: [],
                attachments: [],
                delivery: 'send',
              });
            }
          }
        }
      });

    const revisePlan: LiveSdkSessionSource['revisePlan'] = (requestId, feedback) =>
      Effect.gen(function* () {
        if (pendingPlan?.requestId !== requestId || !rpc || !threadId) {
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
        yield* dispatchCommandNow(rpc, feedback);
        return 'opened_turn' as const;
      });

    const cancelActivePrompt = (requestId: string): Effect.Effect<void, ToolFault> =>
      Effect.gen(function* () {
        const blocking = blockingRequests.get(requestId);
        if (blocking) {
          blockingRequests.delete(requestId);
          yield* blocking.respond(
            blocking.method === 'item/permissions/requestApproval'
              ? { result: { permissions: {}, scope: 'turn' } }
              : blocking.kind === 'approval'
                ? { result: { decision: 'decline' } }
                : { result: { answers: {} } },
          );
          return;
        }
        if (pendingAsyncQuestion?.requestId === requestId) {
          pendingAsyncQuestion = null;
        }
        if (pendingPlan?.requestId === requestId) {
          pendingPlan = null;
          if (rpc) yield* drainQueuedCommands(rpc);
        }
      });

    return {
      initialSessionId: options.sessionId ?? null,
      initialHistory: attached.history,
      initialSpawns: attached.spawns,
      handshake,
      skillRefresh: 'pull',
      discoverSkills,
      connect,
      ready: Deferred.await(connectReady),
      interrupt: Effect.gen(function* () {
        if (pendingAsyncQuestion !== null) {
          const asyncQ = pendingAsyncQuestion;
          pendingAsyncQuestion = null;
          yield* emitSideEvent({
            _tag: 'InteractionResolved',
            requestId: asyncQ.requestId,
            kind: 'question',
            outcome: 'aborted',
          });
        }
        if (!rpc || !threadId) return;
        if (activeTurnId === null) {
          if (turnStartInFlight || compactStartInFlight) {
            pendingInterrupt = true;
          }
          return;
        }
        yield* rpc
          .request('turn/interrupt', {
            threadId,
            turnId: activeTurnId,
          })
          .pipe(
            Effect.mapError(() => new ToolFault({ reason: 'CodexInterruptFailed' })),
            Effect.asVoid,
          );
      }),
      respondToPrompt,
      revisePlan,
      cancelActivePrompt,
      setModel: (modelId) =>
        Effect.sync(() => {
          settings = { ...settings, model: modelId };
          return { settings };
        }),
      setEffort: (effort) =>
        Effect.sync(() => {
          settings = { ...settings, effort };
          return { settings };
        }),
      setOption: (key, id) =>
        Effect.gen(function* () {
          if (key !== 'approvalMode') {
            return yield* new ToolFault({ reason: 'OptionUnavailable' });
          }
          const modeId = parseCodexApprovalModeId(id);
          if (modeId === null) {
            return yield* new ToolFault({ reason: 'OptionUnavailable' });
          }
          const cap = approvalModes.find((m) => m.id === modeId);
          if (!cap || !cap.available) {
            yield* emitSideEvent({
              _tag: 'Notice',
              tone: 'warn',
              code: 'approval_mode_refused',
              text: `Codex mode '${modeId}' is unavailable${cap?.disabledReason ? ` (${cap.disabledReason})` : ''}.`,
              at: Date.now(),
            });
            return { settings };
          }
          heldApprovalMode = modeId;
          settings = {
            ...settings,
            options: { ...settings.options, approvalMode: modeId },
            pendingOptions: { ...settings.pendingOptions, approvalMode: modeId },
          };
          return { settings };
        }),
      setPlan: (on) =>
        Effect.sync(() => {
          settings = {
            ...settings,
            pendingPlan: on,
          };
          return { settings };
        }),
      messageSubagent: () => Effect.fail(new ToolFault({ reason: 'SubagentReplyUnsupported' })),
      stopSpawn: () => Effect.fail(new ToolFault({ reason: 'StopSpawnUnsupported' })),
      stopSwarm: Effect.fail(new ToolFault({ reason: 'StopSwarmUnsupported' })),
      readWorkflowAgentTranscript: () =>
        Effect.fail(new ToolFault({ reason: 'WorkflowTranscriptUnsupported' })),
      previewRewind: (targetPromptId): Effect.Effect<RewindSourcePreview, RewindRefusedError> =>
        Effect.gen(function* () {
          if (turnBusy || turnStartInFlight) {
            return yield* new RewindRefusedError({
              reason: 'busy',
              diagnostic: 'Codex session is busy.',
            });
          }
          if (resolveCodexTargetTurnId(targetPromptId) === null) {
            return yield* new RewindRefusedError({
              reason: 'invalid_target',
              diagnostic: `Prompt ${targetPromptId} is not an eligible Codex turn opener.`,
            });
          }
          return {
            canRewind: true,
            filesStatus: 'unsupported',
            files: null,
          };
        }),
      rewind: ({
        targetPromptId,
        revertFiles,
      }: RewindSessionInput): Effect.Effect<RewindSourceResult, RewindRefusedError | ToolFault> =>
        dispatchLock.withPermits(1)(
          Effect.gen(function* () {
            if (revertFiles) {
              return yield* new RewindRefusedError({
                reason: 'files_unsupported',
                diagnostic: 'Codex thread/revert only rewinds conversation history.',
              });
            }
            if (turnBusy || turnStartInFlight) {
              return yield* new RewindRefusedError({
                reason: 'busy',
                diagnostic: 'Codex session is busy.',
              });
            }
            if (!rpc || !threadId) {
              return yield* new RewindRefusedError({
                reason: 'invalid_target',
                diagnostic: 'Codex thread is not loaded.',
              });
            }
            const beforeTurnId = resolveCodexTargetTurnId(targetPromptId);
            if (beforeTurnId === null) {
              return yield* new RewindRefusedError({
                reason: 'invalid_target',
                diagnostic: `Prompt ${targetPromptId} is not an eligible Codex turn opener.`,
              });
            }
            yield* rpc.request('thread/revert', { threadId, beforeTurnId }).pipe(
              Effect.mapError((error): RewindRefusedError | ToolFault => {
                // Only an explicit JSON-RPC error (`RpcFailure`) guarantees Codex rejected the
                // revert cleanly. Any transport/timeout failure leaves the outcome unknown (R8).
                if (error._tag !== 'RpcFailure') {
                  return new ToolFault({ reason: 'CodexRewindOutcomeUnknown' });
                }
                const lower = error.message.toLowerCase();
                // Codex app-server returns JSON-RPC -32602 for invalid params and -32600 for
                // invalid requests (legacy unpaginated / ephemeral threads). Never forward raw
                // provider text as user copy — emit a static diagnostic tagged by code.
                const reason =
                  error.code === -32602
                    ? 'invalid_target'
                    : error.code === -32600 && lower.includes('paginated')
                      ? 'legacy_history'
                      : error.code === -32600 && lower.includes('ephemeral')
                        ? 'ephemeral_session'
                        : lower.includes('not found') || lower.includes('unknown turn')
                          ? 'invalid_target'
                          : 'provider_failed';
                return new RewindRefusedError({
                  reason,
                  diagnostic: `Codex thread/revert rejected (code ${error.code}).`,
                });
              }),
            );
            // `thread/revert` has already committed on Codex. Any failure re-reading history
            // leaves the client out of sync and MUST fault rather than look like a refusal (B4).
            const { history, spawns, hydration } = yield* readCodexThreadHistory(
              rpc,
              threadId,
            ).pipe(Effect.mapError(() => new ToolFault({ reason: 'CodexRewindResyncFailed' })));
            resetTrackerOnRewind?.(hydration);
            // Clear stale queued/pending turn state from discarded turns (R2).
            queuedCommands.length = 0;
            pendingPlan = null;
            pendingAsyncQuestion = null;
            latestPlanMarkdownInTurn = null;
            knownTurnIds.clear();
            for (const entry of history) {
              if (
                entry._tag === 'prompt' &&
                entry.parentToolUseId === null &&
                entry.id !== undefined
              ) {
                knownTurnIds.add(entry.id);
              }
            }
            for (const [promptId, turnId] of turnIdByPromptId) {
              if (!knownTurnIds.has(turnId)) turnIdByPromptId.delete(promptId);
            }
            return {
              sessionId: threadId,
              history,
              spawns,
              filesReverted: 0,
            };
          }),
        ),
    };
  });
