/**
 * Shared host-owned `LiveSdkSession` runtime for all SDK drivers.
 *
 * Implements two-phase eager connect (Phase 1 zero-session capability handshake + Phase 2 native
 * session on first prompt or immediate resume), idempotent `send`, atomic `Skip & Send`, `isSecret`
 * answer and echoed `toolResult` redaction, 256 KiB / 128 KiB presentation bounds, per-native-session
 * `ApprovedPlan` persistence, transcript markers that a relaunch re-places (`transcript-markers.ts`),
 * the person's chosen model/effort/approval mode kept for the next launch (`chosen-settings.ts`),
 * unified `onEvent` recording sink, and in-session `fault` reporting.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type { Skill, SkillsUnavailable } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import {
  type Cause,
  Deferred,
  type Duration,
  Effect,
  Exit,
  Fiber,
  Queue,
  Schedule,
  Schema,
  type Scope,
  Semaphore,
  Stream,
} from 'effect';

import {
  approvedPlanSchema,
  type AgentHarness,
  type ArtifactDescriptorWire,
  type ComposerOptionId,
  type ComposerOptionKey,
  type QueuedPromptWire,
} from '@isagi/shared/contracts';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import {
  type ChosenSettingField,
  type ChosenSettings,
  type OptionSource,
  type ResolvedLaunchSettings,
  writeChosenSettings,
} from './chosen-settings.js';
import {
  CompactRefusedError,
  QueuedPromptNotFoundError,
  RewindRefusedError,
  type ApprovedPlan,
  type AttachmentRef,
  type BackgroundTaskBreakdown,
  type CompactSdkInput,
  type CompactSdkReceipt,
  type CompactionEntry,
  type ComposerOptionGroup,
  type ContextSize,
  type DriverCapabilities,
  type HarnessCapabilities,
  type LiveSdkEntry,
  type LiveSdkEvent,
  type LiveSdkObservation,
  type LiveSdkSession,
  type LiveSdkSessionSource,
  type LiveSdkSettingsUpdate,
  type LiveSdkSnapshot,
  type LiveSdkSourceCommand,
  type LiveSdkSourceEvent,
  type LiveSdkTurnOutcome,
  type PendingInteraction,
  type PromptDeliveryMode,
  type ResolvedAttachment,
  type RewindPreview,
  type RewindSessionInput,
  type RewindSessionResult,
  type SendSdkPromptInput,
  type SendSdkPromptReceipt,
  type SessionContextUsage,
  type SessionTokens,
  type SessionSettings,
  type SpawnRecord,
  type Swarm,
  type ToolResultDetail,
} from './contract.js';
import { readOpenedArtifacts, upsertOpenedArtifact } from './opened-artifacts.js';
import {
  boundStart,
  boundTail,
  COMPACTION_NOTICE_CODES,
  isCompactionNoticeCode,
  maxPresentationBytes,
  maxSpawnOutputBytes,
  normalizeSkills,
  scaleContextGroups,
  writeJsonFileAtomically,
} from './shared.js';
import {
  anchorKeyAt,
  appendTranscriptMark,
  compactionAnchorKey,
  compactionMarkOf,
  markerOf,
  maxTranscriptMarkers,
  readTranscriptMarks,
  restoreTranscriptMarks,
  rewriteTranscriptMarksAfterRewind,
  type TranscriptMark,
  type TranscriptMarker,
} from './transcript-markers.js';

const MAX_ACCEPTED_PROMPT_IDS = 512;
const REDACTED_SECRET = '••••••••';
/** How long a fresh session's first send waits for Phase 1 handshake before connecting with fallback settings. */
const DEFAULT_HANDSHAKE_WAIT_TIMEOUT: Duration.Input = '10 seconds';

export interface MakeLiveSdkSessionInput {
  readonly executionId: string;
  readonly harness: AgentHarness;
  readonly source: LiveSdkSessionSource;
  /** Owned by the harness driver (`sdk.listResumableSessions !== undefined`), not the worker handshake. */
  readonly supportsResume?: boolean | undefined;
  readonly initialSettings?: ResolvedLaunchSettings | undefined;
  /** Max wait for Phase 1 handshake before a fresh session's first send connects (defaults to 10s). */
  readonly handshakeWaitTimeout?: Duration.Input | undefined;
  /** Path to `config.yaml`, used only for structured warning logs when a config option falls back. */
  readonly configPath?: string | undefined;
  readonly approvedPlanPath?: string | null | undefined;
  /** The session's `opened-artifacts.json`: per-native-session Overview artifact ledger. */
  readonly openedArtifactsPath?: string | null | undefined;
  /** The session's `gui-settings.json`: each model, effort or composer option the person sets is kept there. */
  readonly chosenSettingsPath?: string | null | undefined;
  /** What that file held at launch, so a later write keeps the fields this session did not touch. */
  readonly chosenSettings?: ChosenSettings | undefined;
  /** The session's `transcript-markers.jsonl`: read to re-place a resumed session's markers, appended to live. */
  readonly transcriptMarksPath?: string | null | undefined;
  /** Optional hook called whenever the person sets `model` or `effort` (never `plan`). */
  readonly onChosenSetting?:
    | ((field: ChosenSettingField, value: string | null) => Effect.Effect<void>)
    | undefined;
  /** Optional hook called whenever the person sets a composer option whose group has `rememberLastUsed: true`. */
  readonly onChosenOption?:
    | ((key: ComposerOptionKey, id: ComposerOptionId) => Effect.Effect<void>)
    | undefined;
  readonly onEvent?: ((event: LiveSdkEvent) => Effect.Effect<void>) | undefined;
  /** Called when an in-place rewind resets to a fresh conversation (`sessionId === null`, e.g. turn 1). */
  readonly onConversationReset?: (() => Effect.Effect<void, ToolFault>) | undefined;
  /** Called when a fork-based rewind switches to a new non-null native `sessionId`. */
  readonly onSessionReplaced?: ((sessionId: string) => Effect.Effect<void, ToolFault>) | undefined;
}

type Subscriber = Queue.Queue<LiveSdkObservation, ToolFault | Cause.Done>;

type SkillsState =
  | { readonly _tag: 'Pending' }
  | { readonly _tag: 'Loaded' }
  | { readonly _tag: 'Failed'; readonly error: SkillsUnavailable };

type HandshakeState =
  | { readonly _tag: 'Pending' }
  | { readonly _tag: 'Loaded' }
  | { readonly _tag: 'Failed' };

type StoredQueuedPrompt =
  | {
      readonly kind: 'prompt';
      readonly id: string;
      readonly prompt: string;
      readonly modifiers: SendSdkPromptInput['modifiers'];
      readonly attachments: readonly ResolvedAttachment[];
      readonly queuedAt: number;
    }
  | {
      readonly kind: 'compact';
      readonly id: string;
      readonly prompt: string;
      readonly instructions?: string | undefined;
      readonly asPromptTurn?: boolean | undefined;
      readonly queuedAt: number;
    };

interface PendingCompactionFacts {
  readonly trigger: 'manual';
  readonly instructions: string | null;
  readonly startedAt: number;
  readonly before: ContextSize | null;
}

interface PromptedCompactionState {
  readonly id: string;
  readonly outcome: LiveSdkTurnOutcome | null;
  readonly sawTurnEnd: boolean;
}

interface LiveSessionState {
  sessionId: string | null;
  busy: boolean;
  backgroundTasks: number;
  backgroundTasksByKind: BackgroundTaskBreakdown | undefined;
  backgroundTasksStartedAt: number | null;
  history: LiveSdkEntry[];
  queuedPrompts: StoredQueuedPrompt[];
  driverCapabilities: DriverCapabilities;
  skills: readonly Skill[];
  skillsState: SkillsState;
  skillsGeneration: number;
  skillsRefreshInFlight: Deferred.Deferred<readonly Skill[], SkillsUnavailable> | null;
  handshakeState: HandshakeState;
  handshakeInFlight: Deferred.Deferred<void> | null;
  settings: SessionSettings;
  context: SessionContextUsage | null;
  spawns: SpawnRecord[];
  activeInteraction: PendingInteraction | null;
  interactionQueue: PendingInteraction[];
  swarm: Swarm | null;
  lastOutcome: LiveSdkTurnOutcome | null;
  lastError: { readonly code: string; readonly diagnostic: string } | null;
  usageLimitResetsAt: number | null;
  sessionCostUsd: number | null;
  sessionTokens: SessionTokens | null;
  cacheHitRate: number | null;
  thinkingStartedAt: number | null;
  compactingStartedAt: number | null;
  pendingCompaction: PendingCompactionFacts | null;
  promptedCompaction: PromptedCompactionState | null;
  ordinaryCompactionActive: boolean;
  ordinaryCompactionReported: boolean;
  threadThinkingStartedAt: Record<string, number>;
  approvedPlan: ApprovedPlan | null;
  openedArtifacts: ArtifactDescriptorWire[];
  markers: TranscriptMarker[];
  nextMarkerSeq: number;
  fault: ToolFault | undefined;
  closing: boolean;
  connected: boolean;
  sourceReportedSettings: boolean;
  sourceReportedCapabilities: boolean;
  connectFiber: Fiber.Fiber<void, never> | null;
  readonly userTouchedSettings: Set<'model' | 'effort' | 'plan'>;
  readonly userTouchedOptions: Set<string>;
  /** What `gui-settings.json` holds: the fields chosen at an earlier launch or in this one. */
  chosen: ChosenSettings;
  readonly acceptedPrompts: Map<string, string>;
  readonly secretRequestIds: Set<string>;
  readonly skippedRequestIds: Set<string>;
  readonly redactedToolUseIds: Map<string, string>;
  readonly subscribers: Set<Subscriber>;
}

function emptyDriverCapabilities(harness: AgentHarness): DriverCapabilities {
  return {
    harness,
    protocolLabel: harness,
    models: [],
    optionGroups: [],
    plan: { supported: false, applies: 'now' },
    rewind: { conversation: false, files: false },
    compact: { supported: false, supportsInstructions: false },
    supportsSteer: false,
    supportsInterrupt: true,
    supportsImages: false,
    updatedAt: new Date(0).toISOString(),
  };
}

function skillsEqual(a: readonly Skill[], b: readonly Skill[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.name !== right.name ||
      left.description !== right.description ||
      left.argumentHint !== right.argumentHint
    ) {
      return false;
    }
  }
  return true;
}

function readApprovedPlan(
  path: string | null | undefined,
  sessionId: string | null,
): ApprovedPlan | null {
  if (!path || !sessionId) return null;
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const decoded = Schema.decodeUnknownExit(approvedPlanSchema)(parsed);
    if (decoded._tag !== 'Success') return null;
    return decoded.value.nativeSessionId === sessionId ? decoded.value : null;
  } catch {
    return null;
  }
}

function stripDiskPaths(
  attachments: readonly ResolvedAttachment[] | undefined,
): readonly AttachmentRef[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map(({ id, filename, mimeType, byteSize, previewUrl }) => ({
    id,
    filename,
    mimeType,
    byteSize,
    previewUrl,
  }));
}

function boundDetail(detail: ToolResultDetail | undefined): ToolResultDetail | undefined {
  if (!detail) return undefined;
  switch (detail.kind) {
    case 'diff':
      return {
        ...detail,
        ...(detail.before !== undefined ? { before: boundStart(detail.before).text } : {}),
        ...(detail.after !== undefined ? { after: boundStart(detail.after).text } : {}),
        ...(detail.unified !== undefined ? { unified: boundStart(detail.unified).text } : {}),
      };
    case 'command':
      return {
        ...detail,
        ...(detail.stdout !== undefined ? { stdout: boundStart(detail.stdout).text } : {}),
        ...(detail.stderr !== undefined ? { stderr: boundStart(detail.stderr).text } : {}),
      };
    case 'output':
      return {
        ...detail,
        text: boundStart(detail.text).text,
      };
  }
}

function boundEntry(entry: LiveSdkEntry): LiveSdkEntry {
  switch (entry._tag) {
    case 'toolCall': {
      const bounded = boundStart(entry.input, maxPresentationBytes);
      return {
        ...entry,
        input: bounded.text,
        truncated: entry.truncated || bounded.truncated,
      };
    }
    case 'toolResult': {
      const bounded = boundStart(entry.content, maxPresentationBytes);
      return {
        ...entry,
        content: bounded.text,
        truncated: entry.truncated || bounded.truncated,
        ...(entry.detail !== undefined ? { detail: boundDetail(entry.detail) } : {}),
      };
    }
    default:
      return entry;
  }
}

function stampEntry(entry: LiveSdkEntry, now: number): LiveSdkEntry {
  switch (entry._tag) {
    case 'prompt':
      return entry.createdAt === undefined ? { ...entry, createdAt: now } : entry;
    case 'text':
      return entry.createdAt === undefined ? { ...entry, createdAt: now } : entry;
    case 'toolCall':
      return entry.startedAt === undefined ? { ...entry, startedAt: now } : entry;
    case 'toolResult':
      return entry.finishedAt === undefined ? { ...entry, finishedAt: now } : entry;
    case 'thinking':
      return entry.startedAt === undefined ? { ...entry, startedAt: now } : entry;
    case 'status':
      return entry.createdAt === undefined ? { ...entry, createdAt: now } : entry;
    case 'checklist':
      return entry.createdAt === undefined ? { ...entry, createdAt: now } : entry;
    case 'turnEnd':
      return entry.createdAt === undefined ? { ...entry, createdAt: now } : entry;
    case 'compaction':
      return entry.completedAt === null ? { ...entry, completedAt: now } : entry;
  }
}

function boundSpawn(spawn: SpawnRecord): SpawnRecord {
  return {
    ...spawn,
    ...(spawn.outputTail !== undefined
      ? { outputTail: boundTail(spawn.outputTail, maxSpawnOutputBytes) }
      : {}),
    ...(spawn.entries !== undefined ? { entries: spawn.entries.map(boundEntry) } : {}),
  };
}

function recordAcceptedPrompt(map: Map<string, string>, id: string, acceptedAt: string): void {
  map.set(id, acceptedAt);
  if (map.size > MAX_ACCEPTED_PROMPT_IDS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

/** Merges driver capabilities preferring non-empty `primary` lists while falling back to `fallback`. */
function mergeDriverCapabilities(
  primary: DriverCapabilities,
  fallback: DriverCapabilities,
): DriverCapabilities {
  return {
    ...fallback,
    ...primary,
    models: primary.models.length > 0 ? primary.models : fallback.models,
    optionGroups: primary.optionGroups.length > 0 ? primary.optionGroups : fallback.optionGroups,
  };
}

/**
 * Option-group key that carries Plan hand-off `buildMode` ids for harnesses that support Plan.
 * Kept as a single named constant so the host/Plan coupling is explicit until Plan capabilities
 * declare a target option key.
 */
const PLAN_BUILD_OPTION_KEY: ComposerOptionKey = 'approvalMode';

export interface HandshakeOptionFallback {
  readonly key: string;
  readonly source: 'config' | 'chosen';
  readonly text: string;
}

export interface ResolveHandshakeOptionsInput {
  readonly harness: AgentHarness;
  readonly optionGroups: readonly ComposerOptionGroup[];
  readonly initialOptions?: Readonly<Record<string, string>> | undefined;
  readonly optionSources?: Readonly<Record<string, OptionSource>> | undefined;
  readonly currentSettings: Pick<
    SessionSettings,
    'options' | 'effectiveOptions' | 'pendingOptions'
  >;
  readonly handshakeSettings: Pick<
    SessionSettings,
    'options' | 'effectiveOptions' | 'pendingOptions'
  >;
  readonly userTouchedOptions: ReadonlySet<string>;
  readonly liveSourceReported: boolean;
  readonly connected: boolean;
}

export interface ResolvedHandshakeOptions {
  readonly options: Readonly<Record<string, string>>;
  readonly effectiveOptions: Readonly<Record<string, string>>;
  readonly pendingOptions: Readonly<Record<string, string>>;
  readonly invalidInitialKeys: ReadonlySet<string>;
  readonly fallbackNotices: readonly HandshakeOptionFallback[];
}

/**
 * Pure handshake option-group reconciliation. Validates `'config'` and `'chosen'` startup options
 * against the driver's declared `optionGroups`; when a requested option is undeclared or
 * unavailable, falls back to an available driver-supplied alternative (differing from the rejected
 * id) or the group's harness default — never keeping an unavailable value echoed back by a driver.
 */
export function resolveHandshakeOptions(
  input: ResolveHandshakeOptionsInput,
): ResolvedHandshakeOptions {
  const groupsByKey = new Map(input.optionGroups.map((group) => [group.key, group]));
  const invalidInitialKeys = new Set<string>();
  const rejectedIdsByKey = new Map<string, string>();
  const fallbackNotices: HandshakeOptionFallback[] = [];

  if (input.initialOptions !== undefined) {
    for (const [key, requestedId] of Object.entries(input.initialOptions)) {
      if (input.userTouchedOptions.has(key)) continue;
      const source = input.optionSources?.[key];
      if (source !== 'config' && source !== 'chosen') continue;
      const group = groupsByKey.get(key);
      const matched = group?.options.find((opt) => opt.id === requestedId);
      if (group === undefined || matched === undefined || !matched.available) {
        invalidInitialKeys.add(key);
        rejectedIdsByKey.set(key, requestedId);
        fallbackNotices.push({
          key,
          source,
          text:
            group === undefined
              ? `Option '${key}' is not supported by ${input.harness}; using default.`
              : `Option '${key}' value '${requestedId}' is unavailable for ${input.harness}; using default.`,
        });
      }
    }
  }

  const optionKeys = new Set<string>([
    ...Object.keys(input.currentSettings.options),
    ...Object.keys(input.handshakeSettings.options),
    ...groupsByKey.keys(),
  ]);
  const options: Record<string, string> = {};
  const effectiveOptions: Record<string, string> = {};
  const pendingOptions: Record<string, string> = {};

  for (const key of optionKeys) {
    const keyFixed = input.liveSourceReported || input.userTouchedOptions.has(key);
    const group = groupsByKey.get(key);
    const groupDefault =
      group?.options.find((o) => o.isHarnessDefault && o.available)?.id ??
      group?.options.find((o) => o.available)?.id;
    const isUsableDriverFallback = (candidate: string | undefined): candidate is string =>
      candidate !== undefined &&
      group !== undefined &&
      candidate !== rejectedIdsByKey.get(key) &&
      group.options.some((o) => o.id === candidate && o.available);

    const isInvalid = invalidInitialKeys.has(key);
    const resolvedOption = keyFixed
      ? input.currentSettings.options[key]
      : isInvalid
        ? isUsableDriverFallback(input.handshakeSettings.options[key])
          ? input.handshakeSettings.options[key]
          : groupDefault
        : (input.currentSettings.options[key] ?? input.handshakeSettings.options[key]);
    if (resolvedOption !== undefined) {
      options[key] = resolvedOption;
    }

    const resolvedEffective = keyFixed
      ? input.currentSettings.effectiveOptions[key]
      : isInvalid
        ? (resolvedOption ??
          (isUsableDriverFallback(input.handshakeSettings.effectiveOptions[key])
            ? input.handshakeSettings.effectiveOptions[key]
            : groupDefault))
        : (resolvedOption ??
          input.currentSettings.effectiveOptions[key] ??
          input.handshakeSettings.effectiveOptions[key]);
    if (resolvedEffective !== undefined) {
      effectiveOptions[key] = resolvedEffective;
    }

    const resolvedPending = keyFixed
      ? input.currentSettings.pendingOptions[key]
      : input.connected
        ? (input.currentSettings.pendingOptions[key] ?? input.handshakeSettings.pendingOptions[key])
        : undefined;
    if (resolvedPending !== undefined) {
      pendingOptions[key] = resolvedPending;
    }
  }

  return {
    options,
    effectiveOptions,
    pendingOptions,
    invalidInitialKeys,
    fallbackNotices,
  };
}

export const makeLiveSdkSession = (
  input: MakeLiveSdkSessionInput,
): Effect.Effect<LiveSdkSession, never, Scope.Scope> =>
  Effect.gen(function* () {
    const sessionScope = yield* Effect.scope;
    const lock = yield* Semaphore.make(1);
    const inbox = yield* Queue.unbounded<LiveSdkSourceCommand, Cause.Done>();
    const faultDeferred = yield* Deferred.make<ToolFault>();
    const closingDeferred = yield* Deferred.make<void>();

    const initialAccepted = new Map<string, string>();
    for (const entry of input.source.initialHistory) {
      if (entry._tag === 'prompt' && entry.id) {
        const at =
          typeof entry.createdAt === 'number'
            ? new Date(entry.createdAt).toISOString()
            : new Date(0).toISOString();
        recordAcceptedPrompt(initialAccepted, entry.id, at);
      }
    }

    const restoredMarks =
      input.transcriptMarksPath && input.source.initialSessionId !== null
        ? restoreTranscriptMarks(
            input.source.initialHistory,
            readTranscriptMarks(input.transcriptMarksPath, input.source.initialSessionId),
          )
        : { history: input.source.initialHistory, markers: [] };

    const state: LiveSessionState = {
      sessionId: input.source.initialSessionId,
      busy: false,
      backgroundTasks: 0,
      backgroundTasksByKind: undefined,
      backgroundTasksStartedAt: null,
      history: restoredMarks.history.map(boundEntry),
      queuedPrompts: [],
      driverCapabilities: emptyDriverCapabilities(input.harness),
      skills: [],
      skillsState: { _tag: 'Pending' },
      skillsGeneration: 0,
      skillsRefreshInFlight: null,
      handshakeState: { _tag: 'Pending' },
      handshakeInFlight: null,
      settings: {
        model: input.initialSettings?.model ?? null,
        effort: input.initialSettings?.effort ?? null,
        options: { ...(input.initialSettings?.options ?? {}) },
        effectiveOptions: { ...(input.initialSettings?.options ?? {}) },
        pendingOptions: {},
        plan: false,
        pendingPlan: null,
      },
      context: null,
      spawns: input.source.initialSpawns.map(boundSpawn),
      activeInteraction: null,
      interactionQueue: [],
      swarm: input.source.initialSwarm ?? null,
      lastOutcome: null,
      lastError: null,
      usageLimitResetsAt: null,
      sessionCostUsd: null,
      sessionTokens: null,
      cacheHitRate: null,
      thinkingStartedAt: null,
      compactingStartedAt: null,
      pendingCompaction: null,
      promptedCompaction: null,
      ordinaryCompactionActive: false,
      ordinaryCompactionReported: false,
      threadThinkingStartedAt: {},
      approvedPlan: readApprovedPlan(input.approvedPlanPath, input.source.initialSessionId),
      openedArtifacts: [
        ...(yield* readOpenedArtifacts(input.openedArtifactsPath, input.source.initialSessionId)),
      ],
      markers: [...restoredMarks.markers],
      nextMarkerSeq: restoredMarks.markers.length,
      fault: undefined,
      closing: false,
      connected: false,
      sourceReportedSettings: false,
      sourceReportedCapabilities: false,
      connectFiber: null,
      userTouchedSettings: new Set(),
      userTouchedOptions: new Set(),
      chosen: input.chosenSettings ?? {},
      acceptedPrompts: initialAccepted,
      secretRequestIds: new Set(),
      skippedRequestIds: new Set(),
      redactedToolUseIds: new Map(),
      subscribers: new Set(),
    };

    const currentCapabilities = (): HarnessCapabilities => ({
      ...state.driverCapabilities,
      supportsResume: Boolean(input.supportsResume),
      skills: state.skills,
    });

    const wireQueuedPrompts = (queued: readonly StoredQueuedPrompt[]): QueuedPromptWire[] =>
      queued.map((item) =>
        item.kind === 'compact'
          ? {
              id: item.id,
              kind: 'compact',
              prompt: item.prompt,
              modifiers: [],
              attachments: [],
              queuedAt: item.queuedAt,
            }
          : {
              id: item.id,
              kind: 'prompt',
              prompt: item.prompt,
              modifiers: [...item.modifiers],
              attachments: [...(stripDiskPaths(item.attachments) ?? [])],
              queuedAt: item.queuedAt,
            },
      );

    const emitQueueChanged = () =>
      emitEvent({
        _tag: 'QueuedPromptsChanged',
        queuedPrompts: wireQueuedPrompts(state.queuedPrompts),
      });

    const currentSnapshot = (): LiveSdkSnapshot => ({
      _tag: 'Snapshot',
      sessionId: state.sessionId,
      busy: state.busy,
      backgroundTasks: state.backgroundTasks,
      ...(state.backgroundTasksByKind !== undefined
        ? { backgroundTasksByKind: state.backgroundTasksByKind }
        : {}),
      backgroundTasksStartedAt: state.backgroundTasksStartedAt,
      history: [...state.history],
      queuedPrompts: wireQueuedPrompts(state.queuedPrompts),
      capabilities: currentCapabilities(),
      settings: state.settings,
      context: state.context,
      spawns: [...state.spawns],
      activeInteraction: state.activeInteraction,
      ...(state.interactionQueue.length > 0
        ? { waitingInteractions: state.interactionQueue.length }
        : {}),
      ...(state.swarm !== null ? { swarm: state.swarm } : {}),
      lastOutcome: state.lastOutcome,
      lastError: state.lastError,
      usageLimitResetsAt: state.usageLimitResetsAt,
      sessionCostUsd: state.sessionCostUsd,
      sessionTokens: state.sessionTokens,
      cacheHitRate: state.cacheHitRate,
      thinkingStartedAt: state.thinkingStartedAt,
      compactingStartedAt: state.compactingStartedAt,
      ...(state.compactingStartedAt !== null
        ? {
            compactingTrigger: state.pendingCompaction?.trigger ?? null,
            compactingInstructions: state.pendingCompaction?.instructions ?? null,
          }
        : {}),
      threadThinkingStartedAt: { ...state.threadThinkingStartedAt },
      approvedPlan: state.approvedPlan,
      openedArtifacts: [...state.openedArtifacts],
      markers: [...state.markers],
    });

    const emitEvent = (event: LiveSdkEvent) =>
      Effect.gen(function* () {
        if (input.onEvent) {
          yield* input.onEvent(event).pipe(Effect.catch(() => Effect.void));
        }
        yield* Effect.forEach([...state.subscribers], (queue) => Queue.offer(queue, event), {
          discard: true,
        });
      });

    const registerInteractionSecrets = (interaction: PendingInteraction): void => {
      if (interaction.kind === 'question' && interaction.questions.some((q) => q.isSecret)) {
        state.secretRequestIds.add(interaction.requestId);
        if (interaction.toolUseId) {
          state.redactedToolUseIds.set(interaction.toolUseId, REDACTED_SECRET);
        }
      }
    };

    const resolveInteractionLocked = (params: {
      readonly requestId: string;
      readonly kind: PendingInteraction['kind'];
      readonly outcome: Extract<LiveSdkEvent, { readonly _tag: 'InteractionResolved' }>['outcome'];
      readonly summary?: string | undefined;
    }): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (state.activeInteraction?.requestId === params.requestId) {
          const sanitizedSummary =
            state.secretRequestIds.has(params.requestId) && params.summary !== undefined
              ? REDACTED_SECRET
              : params.summary;
          state.activeInteraction = null;
          state.secretRequestIds.delete(params.requestId);
          yield* recordMark({
            kind: 'interactionResolved',
            interaction: params.kind,
            outcome: params.outcome,
            summary: sanitizedSummary ?? null,
          });
          yield* emitEvent({
            _tag: 'InteractionResolved',
            requestId: params.requestId,
            kind: params.kind,
            outcome: params.outcome,
            ...(sanitizedSummary !== undefined ? { summary: sanitizedSummary } : {}),
          });
          if (state.interactionQueue.length > 0) {
            const [next, ...rest] = state.interactionQueue;
            if (next !== undefined) {
              state.interactionQueue = rest;
              state.activeInteraction = next;
              state.thinkingStartedAt = null;
              yield* emitEvent({ _tag: 'InteractionRequested', interaction: next });
              yield* emitEvent({
                _tag: 'InteractionQueueChanged',
                waiting: state.interactionQueue.length,
              });
            }
          }
          return true;
        }
        const queuedIndex = state.interactionQueue.findIndex(
          (item) => item.requestId === params.requestId,
        );
        if (queuedIndex >= 0) {
          state.interactionQueue = [
            ...state.interactionQueue.slice(0, queuedIndex),
            ...state.interactionQueue.slice(queuedIndex + 1),
          ];
          state.secretRequestIds.delete(params.requestId);
          yield* emitEvent({
            _tag: 'InteractionQueueChanged',
            waiting: state.interactionQueue.length,
          });
          return true;
        }
        if (state.skippedRequestIds.delete(params.requestId)) {
          return false;
        }
        // Unpaired resolution (e.g., synthetic or harness-emitted without a prior request):
        // preserve existing marker/event behavior when not already handled by `skipActivePrompt`.
        const sanitizedSummary =
          state.secretRequestIds.has(params.requestId) && params.summary !== undefined
            ? REDACTED_SECRET
            : params.summary;
        state.secretRequestIds.delete(params.requestId);
        yield* recordMark({
          kind: 'interactionResolved',
          interaction: params.kind,
          outcome: params.outcome,
          summary: sanitizedSummary ?? null,
        });
        yield* emitEvent({
          _tag: 'InteractionResolved',
          requestId: params.requestId,
          kind: params.kind,
          outcome: params.outcome,
          ...(sanitizedSummary !== undefined ? { summary: sanitizedSummary } : {}),
        });
        return false;
      });

    const sanitizeEvent = (event: LiveSdkEvent): LiveSdkEvent => {
      if (event._tag === 'Entry') {
        if (event.entry._tag === 'toolResult') {
          const redacted = state.redactedToolUseIds.get(event.entry.toolUseId);
          if (redacted !== undefined) {
            return {
              _tag: 'Entry',
              entry: {
                _tag: 'toolResult',
                parentToolUseId: event.entry.parentToolUseId,
                toolUseId: event.entry.toolUseId,
                content: redacted,
                truncated: false,
                isError: event.entry.isError,
                ...(event.entry.finishedAt !== undefined
                  ? { finishedAt: event.entry.finishedAt }
                  : {}),
              },
            };
          }
        }
        return { _tag: 'Entry', entry: boundEntry(event.entry) };
      }
      if (event._tag === 'SpawnUpserted') {
        return { _tag: 'SpawnUpserted', spawn: boundSpawn(event.spawn) };
      }
      if (
        event._tag === 'InteractionResolved' &&
        state.secretRequestIds.has(event.requestId) &&
        event.summary !== undefined
      ) {
        return { ...event, summary: REDACTED_SECRET };
      }
      return event;
    };

    const bestEffort = (label: string, thunk: () => void) =>
      Effect.try(thunk).pipe(
        Effect.catch((error) =>
          Effect.logWarning(label).pipe(
            Effect.annotateLogs({
              executionId: input.executionId,
              cause: describeOperationalCause(error),
            }),
          ),
        ),
      );

    const persistApprovedPlan = (plan: ApprovedPlan) => {
      if (!input.approvedPlanPath) return Effect.void;
      const targetPath = input.approvedPlanPath;
      return bestEffort('Failed to persist approved-plan.json', () =>
        writeJsonFileAtomically(targetPath, plan),
      );
    };

    /**
     * Keeps a mark: a marker in memory at the current end of history (a prompt tag already lives on
     * its prompt), and a line in `transcript-markers.jsonl` once the native session is known.
     */
    const recordMark = (mark: TranscriptMark) =>
      Effect.gen(function* () {
        const anchor = state.history.length;
        const marker = markerOf(mark, `m${state.nextMarkerSeq}`, anchor);
        if (marker !== null) {
          state.nextMarkerSeq += 1;
          state.markers = [...state.markers, marker].slice(-maxTranscriptMarkers);
        }
        if (!input.transcriptMarksPath || state.sessionId === null) return;
        const path = input.transcriptMarksPath;
        const line = {
          schemaVersion: 1 as const,
          nativeSessionId: state.sessionId,
          after: anchorKeyAt(state.history, anchor),
          mark,
        };
        yield* bestEffort('Failed to append transcript-markers.jsonl', () =>
          appendTranscriptMark(path, line),
        );
      });

    /**
     * Persists a compaction entry's observed facts anchored directly on its compaction id, without
     * creating a `TranscriptMarker` or consuming a marker sequence number.
     */
    const recordCompactionMark = (entry: CompactionEntry) =>
      Effect.gen(function* () {
        if (!input.transcriptMarksPath || state.sessionId === null) return;
        const path = input.transcriptMarksPath;
        const line = {
          schemaVersion: 1 as const,
          nativeSessionId: state.sessionId,
          after: compactionAnchorKey(entry.id),
          mark: compactionMarkOf(entry),
        };
        yield* bestEffort('Failed to append compaction mark to transcript-markers.jsonl', () =>
          appendTranscriptMark(path, line),
        );
      });

    /** Rewrites `gui-settings.json` with `field` set to its value in `settings`; other fields keep theirs. */
    const keepChosenSetting = (
      field: ChosenSettingField,
      settings: Pick<SessionSettings, ChosenSettingField>,
    ) =>
      Effect.gen(function* () {
        const value = settings[field];
        if (input.chosenSettingsPath) {
          const path = input.chosenSettingsPath;
          state.chosen = { ...state.chosen, [field]: value };
          const kept = state.chosen;
          yield* bestEffort('Failed to persist gui-settings.json', () =>
            writeChosenSettings(path, kept),
          );
        }
        if (input.onChosenSetting !== undefined) {
          yield* input.onChosenSetting(field, value);
        }
      });

    /**
     * Rewrites `gui-settings.json` with `options[key] = id`, and records it in global last-used
     * settings only when the declared option group opts into `rememberLastUsed: true`.
     */
    const keepChosenOption = (key: ComposerOptionKey, id: ComposerOptionId) =>
      Effect.gen(function* () {
        if (input.chosenSettingsPath) {
          const path = input.chosenSettingsPath;
          state.chosen = {
            ...state.chosen,
            options: { ...state.chosen.options, [key]: id },
          };
          const kept = state.chosen;
          yield* bestEffort('Failed to persist gui-settings.json', () =>
            writeChosenSettings(path, kept),
          );
        }
        const group = state.driverCapabilities.optionGroups.find((g) => g.key === key);
        if (input.onChosenOption !== undefined && group?.rememberLastUsed === true) {
          yield* input.onChosenOption(key, id);
        }
      });

    /**
     * Single skills-commit reducer with monotonic generation ordering:
     * - A push (`expectedGeneration === undefined`) always wins and bumps `skillsGeneration`.
     * - A pull/discovery passes the generation it started at; if a newer push or discovery
     *   committed while it was in flight, the stale result is dropped and the current skills win.
     */
    const commitSkills = (
      skills: readonly Skill[],
      expectedGeneration?: number,
    ): Effect.Effect<readonly Skill[]> =>
      Effect.gen(function* () {
        if (expectedGeneration !== undefined && state.skillsGeneration !== expectedGeneration) {
          return state.skills;
        }
        const normalized = normalizeSkills(skills);
        state.skillsGeneration += 1;
        const changed = !skillsEqual(state.skills, normalized);
        state.skills = normalized;
        state.skillsState = { _tag: 'Loaded' };
        if (changed && !state.closing && state.fault === undefined) {
          yield* emitEvent({
            _tag: 'SettingsChanged',
            settings: state.settings,
            capabilities: currentCapabilities(),
          });
        }
        return state.skills;
      });

    /** Merges `driverCapabilities` (if given) and emits `SettingsChanged`. */
    const commitDriverCapabilities = (
      nextCapabilities: DriverCapabilities | undefined,
      options?: { readonly preferExisting?: boolean; readonly replace?: boolean },
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (nextCapabilities !== undefined) {
          state.driverCapabilities = options?.replace
            ? nextCapabilities
            : options?.preferExisting
              ? mergeDriverCapabilities(state.driverCapabilities, nextCapabilities)
              : mergeDriverCapabilities(nextCapabilities, state.driverCapabilities);
        }
        yield* emitEvent({
          _tag: 'SettingsChanged',
          settings: state.settings,
          ...(nextCapabilities !== undefined ? { capabilities: currentCapabilities() } : {}),
        });
      });

    const runHandshake = (options?: { readonly retry?: boolean }): Effect.Effect<void> =>
      Effect.gen(function* () {
        const joinOrStart = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (
              state.closing ||
              state.fault !== undefined ||
              state.handshakeState._tag === 'Loaded'
            ) {
              return { _tag: 'Skip' as const };
            }
            if (state.handshakeInFlight !== null) {
              return { _tag: 'Join' as const, deferred: state.handshakeInFlight };
            }
            const deferred = yield* Deferred.make<void>();
            state.handshakeInFlight = deferred;
            return { _tag: 'Start' as const, deferred };
          }),
        );
        if (joinOrStart._tag === 'Skip') return;
        if (joinOrStart._tag === 'Join') {
          yield* Deferred.await(joinOrStart.deferred);
          return;
        }
        const { deferred } = joinOrStart;
        const handshakeEffect =
          options?.retry === false
            ? input.source.handshake
            : input.source.handshake.pipe(
                Effect.retry({ times: 2, schedule: Schedule.exponential('250 millis') }),
              );
        yield* handshakeEffect.pipe(
          Effect.matchEffect({
            onSuccess: (result) =>
              lock.withPermits(1)(
                Effect.gen(function* () {
                  if (state.handshakeInFlight === deferred) {
                    state.handshakeInFlight = null;
                  }
                  if (state.closing || state.fault !== undefined) {
                    yield* Deferred.succeed(deferred, undefined);
                    return;
                  }
                  state.handshakeState = { _tag: 'Loaded' };
                  const liveSourceReported = state.sourceReportedSettings;
                  const modelFixed =
                    liveSourceReported ||
                    state.userTouchedSettings.has('model') ||
                    input.initialSettings?.model !== undefined;
                  const effortFixed =
                    liveSourceReported ||
                    state.userTouchedSettings.has('effort') ||
                    state.userTouchedSettings.has('model') ||
                    input.initialSettings?.effort !== undefined;
                  const planFixed = liveSourceReported || state.userTouchedSettings.has('plan');
                  const {
                    options: nextOptions,
                    effectiveOptions: nextEffectiveOptions,
                    pendingOptions: nextPendingOptions,
                    invalidInitialKeys,
                    fallbackNotices,
                  } = resolveHandshakeOptions({
                    harness: input.harness,
                    optionGroups: result.capabilities.optionGroups,
                    initialOptions: input.initialSettings?.options,
                    optionSources: input.initialSettings?.optionSources,
                    currentSettings: state.settings,
                    handshakeSettings: result.settings,
                    userTouchedOptions: state.userTouchedOptions,
                    liveSourceReported,
                    connected: state.connected,
                  });

                  state.settings = {
                    model: modelFixed
                      ? state.settings.model
                      : (result.settings.model ?? state.settings.model),
                    effort: effortFixed
                      ? state.settings.effort
                      : (result.settings.effort ?? state.settings.effort),
                    options: nextOptions,
                    effectiveOptions: nextEffectiveOptions,
                    pendingOptions: nextPendingOptions,
                    plan: planFixed ? state.settings.plan : result.settings.plan,
                    pendingPlan: planFixed
                      ? state.settings.pendingPlan
                      : state.connected
                        ? (state.settings.pendingPlan ?? result.settings.pendingPlan)
                        : null,
                  };
                  if (result.context !== null && state.context === null) {
                    state.context = result.context;
                  }
                  if (result.sessionUsage !== undefined) {
                    state.sessionCostUsd ??= result.sessionUsage.costUsd;
                    state.sessionTokens ??= result.sessionUsage.tokens;
                    state.cacheHitRate ??= result.sessionUsage.cacheHitRate;
                  }
                  // Keep handshake-resolved startup settings in this session's `gui-settings.json`
                  // so a later terminal↔GUI switch or runtime restart preserves them (and keeps
                  // this existing session pinned even if `config.yaml` changes later), without
                  // calling `onChosenSetting` / `onChosenOption` (which record explicit user choices).
                  if (input.chosenSettingsPath) {
                    const prevChosenOptions = state.chosen.options ?? {};
                    const nextChosenOptions: Record<string, string> = {};
                    for (const [key, val] of Object.entries(prevChosenOptions)) {
                      if (!invalidInitialKeys.has(key)) nextChosenOptions[key] = val;
                    }
                    for (const [key, val] of Object.entries(state.settings.options)) {
                      if (nextChosenOptions[key] === undefined) {
                        nextChosenOptions[key] = val;
                      }
                    }
                    const optionsChanged =
                      Object.keys(nextChosenOptions).length !==
                        Object.keys(prevChosenOptions).length ||
                      Object.entries(nextChosenOptions).some(
                        ([key, val]) => prevChosenOptions[key] !== val,
                      );
                    const nextChosen: ChosenSettings = {
                      ...state.chosen,
                      ...(state.chosen.model === undefined && state.settings.model !== null
                        ? { model: state.settings.model }
                        : {}),
                      ...(state.chosen.effort === undefined && state.settings.effort !== null
                        ? { effort: state.settings.effort }
                        : {}),
                      ...(Object.keys(nextChosenOptions).length > 0
                        ? { options: nextChosenOptions }
                        : {}),
                    };
                    if (
                      nextChosen.model !== state.chosen.model ||
                      nextChosen.effort !== state.chosen.effort ||
                      optionsChanged
                    ) {
                      state.chosen = nextChosen;
                      const path = input.chosenSettingsPath;
                      yield* bestEffort('Failed to persist handshake gui-settings.json', () =>
                        writeChosenSettings(path, nextChosen),
                      );
                    }
                  }
                  yield* commitDriverCapabilities(
                    result.capabilities,
                    state.sourceReportedCapabilities ? { preferExisting: true } : { replace: true },
                  );
                  for (const fallback of fallbackNotices) {
                    yield* Effect.logWarning('Falling back from unavailable composer option').pipe(
                      Effect.annotateLogs({
                        harness: input.harness,
                        key: fallback.key,
                        source: fallback.source,
                        ...(fallback.source === 'config' && input.configPath !== undefined
                          ? { configPath: input.configPath }
                          : {}),
                      }),
                    );
                    yield* emitEvent({
                      _tag: 'Notice',
                      tone: 'warn',
                      code: 'option_fallback',
                      text: fallback.text,
                      at: Date.now(),
                    });
                  }
                  yield* Deferred.succeed(deferred, undefined);
                }),
              ),
            onFailure: (error) =>
              lock.withPermits(1)(
                Effect.gen(function* () {
                  if (state.handshakeInFlight === deferred) {
                    state.handshakeInFlight = null;
                  }
                  if (state.handshakeState._tag !== 'Loaded') {
                    state.handshakeState = { _tag: 'Failed' };
                  }
                  yield* Effect.logWarning('SDK Phase 1 capability handshake failed').pipe(
                    Effect.annotateLogs({
                      executionId: input.executionId,
                      harness: input.harness,
                      reason: error.reason,
                    }),
                  );
                  yield* Deferred.succeed(deferred, undefined);
                }),
              ),
          }),
          Effect.onInterrupt(() =>
            lock.withPermits(1)(
              Effect.gen(function* () {
                if (state.handshakeInFlight === deferred) {
                  state.handshakeInFlight = null;
                }
                yield* Deferred.succeed(deferred, undefined);
              }),
            ),
          ),
        );
      });

    const runSkillDiscovery = (options?: {
      readonly retry?: boolean;
    }): Effect.Effect<readonly Skill[], SkillsUnavailable> =>
      Effect.gen(function* () {
        const joinOrStart = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.skillsRefreshInFlight !== null) {
              return { _tag: 'Join' as const, deferred: state.skillsRefreshInFlight };
            }
            const deferred = yield* Deferred.make<readonly Skill[], SkillsUnavailable>();
            state.skillsRefreshInFlight = deferred;
            return {
              _tag: 'Start' as const,
              deferred,
              startGeneration: state.skillsGeneration,
            };
          }),
        );
        if (joinOrStart._tag === 'Join') {
          return yield* Deferred.await(joinOrStart.deferred);
        }
        const { deferred, startGeneration } = joinOrStart;
        const discoveryEffect = options?.retry
          ? input.source.discoverSkills.pipe(
              Effect.retry({ times: 2, schedule: Schedule.exponential('250 millis') }),
            )
          : input.source.discoverSkills;

        return yield* discoveryEffect.pipe(
          Effect.matchEffect({
            onSuccess: (discovered) =>
              lock.withPermits(1)(
                Effect.gen(function* () {
                  if (state.skillsRefreshInFlight === deferred) {
                    state.skillsRefreshInFlight = null;
                  }
                  const effective = yield* commitSkills(discovered, startGeneration);
                  yield* Deferred.succeed(deferred, effective);
                  return effective;
                }),
              ),
            onFailure: (error) =>
              lock.withPermits(1)(
                Effect.gen(function* () {
                  if (state.skillsRefreshInFlight === deferred) {
                    state.skillsRefreshInFlight = null;
                  }
                  if (state.skillsState._tag !== 'Loaded') {
                    state.skillsState = { _tag: 'Failed', error };
                  }
                  yield* Effect.logWarning('SDK skill discovery failed').pipe(
                    Effect.annotateLogs({
                      executionId: input.executionId,
                      harness: input.harness,
                      reason: error.reason,
                    }),
                  );
                  yield* Deferred.fail(deferred, error);
                  return yield* error;
                }),
              ),
          }),
          Effect.onInterrupt(() =>
            lock.withPermits(1)(
              Effect.gen(function* () {
                if (state.skillsRefreshInFlight === deferred) {
                  state.skillsRefreshInFlight = null;
                }
                yield* Deferred.interrupt(deferred);
              }),
            ),
          ),
        );
      });

    const handleEvent = (rawEvent: LiveSdkSourceEvent) =>
      Effect.gen(function* () {
        let shouldPullRefreshSkills = false;
        yield* lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.closing || state.fault !== undefined) return;
            if (rawEvent._tag === 'SkillsUpdated') {
              yield* commitSkills(rawEvent.skills);
              return;
            }
            if (rawEvent._tag === 'SettingsChanged') {
              state.sourceReportedSettings = true;
              if (rawEvent.capabilities !== undefined) {
                state.sourceReportedCapabilities = true;
              }
              state.settings = rawEvent.settings;
              yield* commitDriverCapabilities(rawEvent.capabilities);
              return;
            }
            const event = sanitizeEvent(rawEvent);
            let broadcastEvent: LiveSdkEvent | null = event;
            let openedArtifactsChanged: ArtifactDescriptorWire[] | null = null;
            switch (event._tag) {
              case 'SessionStarted': {
                const sessionChanged = state.sessionId !== event.sessionId;
                if (
                  state.approvedPlan !== null &&
                  state.approvedPlan.nativeSessionId !== event.sessionId
                ) {
                  state.approvedPlan = null;
                }
                state.sessionId = event.sessionId;
                if (sessionChanged) {
                  const reloaded = [
                    ...(yield* readOpenedArtifacts(input.openedArtifactsPath, event.sessionId)),
                  ];
                  state.openedArtifacts = reloaded;
                  openedArtifactsChanged = reloaded;
                }
                break;
              }
              case 'BackgroundTasks': {
                const prevCount = state.backgroundTasks;
                state.backgroundTasks = event.count;
                state.backgroundTasksByKind = event.byKind;
                if (event.count !== 1) {
                  state.backgroundTasksStartedAt = null;
                } else if (prevCount === 0) {
                  state.backgroundTasksStartedAt = event.startedAt ?? Date.now();
                }
                broadcastEvent =
                  state.backgroundTasksStartedAt !== null
                    ? { ...event, startedAt: state.backgroundTasksStartedAt }
                    : event.startedAt !== undefined
                      ? {
                          _tag: 'BackgroundTasks',
                          count: event.count,
                          ...(event.byKind !== undefined ? { byKind: event.byKind } : {}),
                        }
                      : event;
                break;
              }
              case 'Entry': {
                const now = Date.now();
                const entry = stampEntry(event.entry, now);
                broadcastEvent = { _tag: 'Entry', entry };
                const isSwarmMemberEntry =
                  entry.parentToolUseId !== null &&
                  state.swarm !== null &&
                  state.swarm.members.some(
                    (member) => member.conversationId === entry.parentToolUseId,
                  );
                if (!isSwarmMemberEntry) {
                  state.busy = true;
                }
                if (entry._tag === 'thinking') {
                  const startedAt = entry.startedAt ?? now;
                  if (entry.parentToolUseId === null) {
                    if (state.thinkingStartedAt === null) {
                      state.thinkingStartedAt = startedAt;
                    }
                  } else if (state.threadThinkingStartedAt[entry.parentToolUseId] === undefined) {
                    state.threadThinkingStartedAt = {
                      ...state.threadThinkingStartedAt,
                      [entry.parentToolUseId]: startedAt,
                    };
                  }
                } else if (
                  entry._tag === 'text' ||
                  entry._tag === 'toolCall' ||
                  entry._tag === 'toolResult' ||
                  entry._tag === 'checklist' ||
                  entry._tag === 'turnEnd'
                ) {
                  if (entry.parentToolUseId === null) {
                    state.thinkingStartedAt = null;
                  } else if (state.threadThinkingStartedAt[entry.parentToolUseId] !== undefined) {
                    const next = { ...state.threadThinkingStartedAt };
                    delete next[entry.parentToolUseId];
                    state.threadThinkingStartedAt = next;
                  }
                }
                let suppressEntry = false;
                if (entry._tag === 'turnEnd' && entry.parentToolUseId === null) {
                  state.lastOutcome = entry.outcome;
                  if (entry.resetsAt !== undefined) {
                    state.usageLimitResetsAt = entry.resetsAt;
                  }
                  if (state.promptedCompaction !== null) {
                    state.promptedCompaction = {
                      ...state.promptedCompaction,
                      sawTurnEnd: true,
                    };
                  } else if (state.ordinaryCompactionActive) {
                    const carriesExtraInfo =
                      entry.outcome === 'usage_limit' ||
                      entry.outcome === 'api_error' ||
                      (entry.message !== undefined && entry.message.length > 0) ||
                      entry.resetsAt !== undefined;
                    if (!carriesExtraInfo) {
                      suppressEntry = true;
                      if (
                        !state.ordinaryCompactionReported &&
                        (entry.outcome === 'interrupted' || entry.outcome === 'error')
                      ) {
                        state.ordinaryCompactionReported = true;
                        broadcastEvent = {
                          _tag: 'Notice',
                          tone: entry.outcome === 'interrupted' ? 'info' : 'warn',
                          code:
                            entry.outcome === 'interrupted'
                              ? COMPACTION_NOTICE_CODES.interrupted
                              : COMPACTION_NOTICE_CODES.failed,
                          text: '',
                          at: now,
                        };
                      } else {
                        broadcastEvent = null;
                      }
                    }
                  }
                }
                if (entry._tag === 'compaction') {
                  const pending = state.pendingCompaction;
                  const elapsed =
                    pending !== null
                      ? Math.max(0, now - pending.startedAt)
                      : state.compactingStartedAt !== null
                        ? Math.max(0, now - state.compactingStartedAt)
                        : null;
                  const mergedBefore =
                    entry.before !== null
                      ? entry.before.groups === null &&
                        pending?.before?.groups !== null &&
                        pending?.before?.groups !== undefined
                        ? {
                            ...entry.before,
                            groups: scaleContextGroups(pending.before.groups, entry.before.tokens),
                          }
                        : entry.before
                      : (pending?.before ?? null);
                  const enriched: CompactionEntry = {
                    ...entry,
                    trigger: entry.trigger ?? pending?.trigger ?? null,
                    before: mergedBefore,
                    instructions: entry.instructions ?? pending?.instructions ?? null,
                    durationMs: entry.durationMs ?? elapsed,
                  };
                  state.pendingCompaction = null;
                  if (state.ordinaryCompactionActive) {
                    state.ordinaryCompactionReported = true;
                  }
                  if (
                    state.promptedCompaction !== null &&
                    state.promptedCompaction.outcome === null
                  ) {
                    state.promptedCompaction = {
                      ...state.promptedCompaction,
                      outcome: 'success',
                    };
                  }
                  broadcastEvent = { _tag: 'Entry', entry: enriched };
                  state.history = [...state.history, enriched];
                  yield* recordCompactionMark(enriched);
                } else if (!suppressEntry) {
                  state.history = [...state.history, entry];
                }
                break;
              }
              case 'CompactionUpdated': {
                const idx = state.history.findIndex(
                  (existing) =>
                    existing._tag === 'compaction' && existing.id === event.compaction.id,
                );
                if (idx < 0) return;
                const existing = state.history[idx]!;
                if (existing._tag !== 'compaction') return;
                const merged: CompactionEntry = {
                  ...event.compaction,
                  trigger: event.compaction.trigger ?? existing.trigger,
                  before: event.compaction.before ?? existing.before,
                  after: event.compaction.after ?? existing.after,
                  durationMs: event.compaction.durationMs ?? existing.durationMs,
                  instructions: event.compaction.instructions ?? existing.instructions,
                  completedAt: event.compaction.completedAt ?? existing.completedAt,
                };
                broadcastEvent = { _tag: 'CompactionUpdated', compaction: merged };
                state.history = [
                  ...state.history.slice(0, idx),
                  merged,
                  ...state.history.slice(idx + 1),
                ];
                yield* recordCompactionMark(merged);
                break;
              }
              case 'TextDelta':
              case 'ToolCallDelta':
                if (event._tag === 'ToolCallDelta' && event.startedAt === undefined) {
                  broadcastEvent = { ...event, startedAt: Date.now() };
                }
                if (event.parentToolUseId === null) {
                  state.thinkingStartedAt = null;
                } else if (state.threadThinkingStartedAt[event.parentToolUseId] !== undefined) {
                  const next = { ...state.threadThinkingStartedAt };
                  delete next[event.parentToolUseId];
                  state.threadThinkingStartedAt = next;
                }
                break;
              case 'Consumed':
                break;
              case 'Settled':
                if (state.compactingStartedAt !== null) {
                  state.compactingStartedAt = null;
                  yield* emitEvent({ _tag: 'CompactionState', compacting: false });
                }
                state.pendingCompaction = null;
                state.ordinaryCompactionActive = false;
                state.ordinaryCompactionReported = false;
                if (state.promptedCompaction !== null) {
                  const prompted = state.promptedCompaction;
                  state.promptedCompaction = null;
                  if (!prompted.sawTurnEnd) {
                    let outcome: LiveSdkTurnOutcome;
                    if (prompted.outcome !== null) {
                      outcome = prompted.outcome;
                    } else {
                      yield* Effect.logWarning(
                        'Prompted compaction settled without a compaction entry or notice; treating as error',
                      ).pipe(
                        Effect.annotateLogs({
                          executionId: input.executionId,
                          harness: input.harness,
                          promptId: prompted.id,
                        }),
                      );
                      outcome = 'error';
                    }
                    const turnEndEntry: LiveSdkEntry = {
                      _tag: 'turnEnd',
                      parentToolUseId: null,
                      outcome,
                      createdAt: Date.now(),
                    };
                    state.lastOutcome = outcome;
                    state.history = [...state.history, turnEndEntry];
                    yield* emitEvent({ _tag: 'Entry', entry: turnEndEntry });
                  }
                }
                state.busy = false;
                state.thinkingStartedAt = null;
                if (input.source.skillRefresh === 'pull') {
                  shouldPullRefreshSkills = true;
                }
                break;
              case 'CompactionState':
                if (event.compacting) {
                  state.busy = true;
                  if (state.compactingStartedAt === null) {
                    state.compactingStartedAt = event.startedAt ?? Date.now();
                  }
                  broadcastEvent = {
                    _tag: 'CompactionState',
                    compacting: true,
                    startedAt: state.compactingStartedAt,
                    trigger: state.pendingCompaction?.trigger ?? null,
                    instructions: state.pendingCompaction?.instructions ?? null,
                  };
                } else {
                  state.compactingStartedAt = null;
                }
                break;
              case 'SpawnUpserted': {
                const idx = state.spawns.findIndex((s) => s.id === event.spawn.id);
                if (idx >= 0) {
                  state.spawns = [
                    ...state.spawns.slice(0, idx),
                    event.spawn,
                    ...state.spawns.slice(idx + 1),
                  ];
                } else {
                  state.spawns = [...state.spawns, event.spawn];
                }
                if (event.spawn.status !== 'running') {
                  const keysToClear = new Set<string>([event.spawn.id]);
                  if (event.spawn.toolUseId !== undefined) keysToClear.add(event.spawn.toolUseId);
                  for (const entry of state.history) {
                    if (entry._tag === 'toolCall' && entry.spawnId === event.spawn.id) {
                      keysToClear.add(entry.toolUseId);
                    }
                  }
                  let changed = false;
                  const next = { ...state.threadThinkingStartedAt };
                  for (const key of keysToClear) {
                    if (next[key] !== undefined) {
                      delete next[key];
                      changed = true;
                    }
                  }
                  if (changed) state.threadThinkingStartedAt = next;
                }
                break;
              }
              case 'SpawnOutputDelta': {
                const idx = state.spawns.findIndex((s) => s.id === event.spawnId);
                if (idx >= 0) {
                  const existing = state.spawns[idx]!;
                  const nextTail = boundTail(
                    `${existing.outputTail ?? ''}${event.delta}`,
                    maxSpawnOutputBytes,
                  );
                  state.spawns = [
                    ...state.spawns.slice(0, idx),
                    { ...existing, outputTail: nextTail },
                    ...state.spawns.slice(idx + 1),
                  ];
                }
                break;
              }
              case 'WorkflowUpdated': {
                const idx = state.spawns.findIndex((s) => s.id === event.spawnId);
                if (idx >= 0) {
                  const existing = state.spawns[idx]!;
                  state.spawns = [
                    ...state.spawns.slice(0, idx),
                    {
                      ...existing,
                      status: event.status,
                      stretches: event.stretches,
                      workflow: event.workflow,
                    },
                    ...state.spawns.slice(idx + 1),
                  ];
                }
                break;
              }
              case 'InteractionRequested':
                registerInteractionSecrets(event.interaction);
                if (state.activeInteraction === null) {
                  state.activeInteraction = event.interaction;
                  state.thinkingStartedAt = null;
                } else {
                  state.interactionQueue = [...state.interactionQueue, event.interaction];
                  yield* emitEvent({
                    _tag: 'InteractionQueueChanged',
                    waiting: state.interactionQueue.length,
                  });
                  return;
                }
                break;
              case 'InteractionResolved':
                yield* resolveInteractionLocked({
                  requestId: event.requestId,
                  kind: event.kind,
                  outcome: event.outcome,
                  summary: event.summary,
                });
                return;
              case 'InteractionQueueChanged':
                break;
              case 'SwarmUpdated':
                state.swarm =
                  event.swarm === null
                    ? null
                    : { ...event.swarm, messages: state.swarm?.messages ?? [] };
                break;
              case 'SwarmMessages': {
                if (state.swarm === null || event.messages.length === 0) return;
                const seen = new Set(state.swarm.messages.map((message) => message.seq));
                const added = event.messages.filter((message) => !seen.has(message.seq));
                if (added.length === 0) return;
                state.swarm = {
                  ...state.swarm,
                  messages: [...state.swarm.messages, ...added],
                };
                broadcastEvent = { _tag: 'SwarmMessages', messages: added };
                break;
              }
              case 'ContextUpdated':
                state.context = event.context;
                state.sessionCostUsd = event.sessionCostUsd;
                state.sessionTokens = event.sessionTokens ?? null;
                state.cacheHitRate = event.cacheHitRate;
                break;
              case 'PlanApproved': {
                const previousVersion =
                  state.approvedPlan?.nativeSessionId === event.plan.nativeSessionId
                    ? state.approvedPlan.version
                    : 0;
                const normalizedPlan: ApprovedPlan = {
                  ...event.plan,
                  version: Math.max(event.plan.version, previousVersion + 1),
                };
                state.approvedPlan = normalizedPlan;
                broadcastEvent = { _tag: 'PlanApproved', plan: normalizedPlan };
                yield* persistApprovedPlan(normalizedPlan);
                yield* recordMark({ kind: 'planApproved', plan: normalizedPlan });
                break;
              }
              case 'Notice':
                if (isCompactionNoticeCode(event.code)) {
                  state.pendingCompaction = null;
                  if (state.ordinaryCompactionActive) {
                    state.ordinaryCompactionReported = true;
                  }
                  if (event.code === COMPACTION_NOTICE_CODES.interrupted) {
                    state.lastOutcome = 'interrupted';
                  }
                  if (
                    state.promptedCompaction !== null &&
                    state.promptedCompaction.outcome === null
                  ) {
                    const outcome: LiveSdkTurnOutcome =
                      event.code === COMPACTION_NOTICE_CODES.nothingToCompact
                        ? 'success'
                        : event.code === COMPACTION_NOTICE_CODES.interrupted
                          ? 'interrupted'
                          : 'error';
                    state.promptedCompaction = { ...state.promptedCompaction, outcome };
                  }
                }
                break;
              case 'ToolOutputDelta':
              case 'QueuedPromptsChanged':
              case 'OpenedArtifactsChanged':
              case 'SessionFaulted':
                break;
            }
            if (broadcastEvent !== null) {
              yield* emitEvent(broadcastEvent);
            }
            if (openedArtifactsChanged !== null) {
              yield* emitEvent({
                _tag: 'OpenedArtifactsChanged',
                artifacts: [...openedArtifactsChanged],
              });
            }
            if (
              event._tag === 'Settled' &&
              state.queuedPrompts.length > 0 &&
              state.activeInteraction === null &&
              (state.lastOutcome === null || state.lastOutcome === 'success')
            ) {
              const [nextQueued, ...restQueued] = state.queuedPrompts;
              if (nextQueued !== undefined) {
                state.queuedPrompts = restQueued;
                yield* emitQueueChanged();
                if (nextQueued.kind === 'compact') {
                  yield* dispatchCompactLocked(
                    nextQueued.id,
                    nextQueued.instructions,
                    nextQueued.asPromptTurn === true,
                    Date.now(),
                  );
                } else {
                  yield* dispatchPromptLocked(nextQueued, 'send', false, Date.now());
                }
              }
            }
          }),
        );
        if (shouldPullRefreshSkills && !state.closing && state.fault === undefined) {
          yield* runSkillDiscovery({ retry: false }).pipe(
            Effect.ignore,
            Effect.forkIn(sessionScope),
          );
        }
      });

    const applyFaultLocked = (fault: ToolFault) =>
      Effect.gen(function* () {
        // Graceful scope teardown must never report a fault.
        if (state.closing || state.fault !== undefined) return;
        state.fault = fault;
        state.busy = false;
        state.backgroundTasks = 0;
        state.backgroundTasksByKind = undefined;
        state.thinkingStartedAt = null;
        state.compactingStartedAt = null;
        state.pendingCompaction = null;
        state.promptedCompaction = null;
        state.ordinaryCompactionActive = false;
        state.ordinaryCompactionReported = false;
        state.threadThinkingStartedAt = {};
        state.lastError = { code: fault.reason, diagnostic: fault.reason };
        const faultFrame: LiveSdkEvent = {
          _tag: 'SessionFaulted',
          code: fault.reason,
          diagnostic: fault.reason,
        };
        const subscribers = [...state.subscribers];
        state.subscribers.clear();
        yield* Effect.forEach(
          subscribers,
          (queue) => Queue.offer(queue, faultFrame).pipe(Effect.andThen(Queue.fail(queue, fault))),
          { discard: true },
        );
        yield* Deferred.succeed(faultDeferred, fault);
      });

    const handleFault = (fault: ToolFault) => lock.withPermits(1)(applyFaultLocked(fault));

    const isBusyForRewind = (): boolean =>
      state.busy ||
      state.activeInteraction !== null ||
      state.backgroundTasks > 0 ||
      state.spawns.some((spawn) => spawn.status === 'running') ||
      state.swarm?.working === true;

    const ensureConnected = Effect.gen(function* () {
      if (state.connected) return;
      state.connected = true;
      const stagedSettings = state.settings;
      const fiber = yield* input.source.connect(Stream.fromQueue(inbox), stagedSettings).pipe(
        Stream.runForEach(handleEvent),
        Effect.andThen(Effect.fail(new ToolFault({ reason: 'WorkerEnded' }))),
        Effect.catch(handleFault),
        Effect.catchDefect((defect) =>
          Effect.logWarning('SDK session connection defected').pipe(
            Effect.annotateLogs({
              executionId: input.executionId,
              harness: input.harness,
              cause: describeOperationalCause(defect),
            }),
            Effect.andThen(handleFault(new ToolFault({ reason: 'WorkerDefect' }))),
          ),
        ),
        Effect.forkIn(sessionScope),
      );
      state.connectFiber = fiber;
      if (state.handshakeState._tag === 'Failed') {
        yield* runHandshake({ retry: false }).pipe(Effect.forkIn(sessionScope));
      }
      if (state.skillsState._tag === 'Failed') {
        yield* runSkillDiscovery({ retry: false }).pipe(Effect.ignore, Effect.forkIn(sessionScope));
      }
    });

    const freshConnectGate = yield* Deferred.make<void>();
    // Non-barging FIFO turn chain for `sendPrompt`: keeps concurrent sends in strict arrival order
    // while leaving `lock` free for handshake, snapshots, and setting changes during the wait.
    let sendTurnTail = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(sendTurnTail, Exit.void);
    const withSendTurn = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const prev = sendTurnTail;
          const next = Deferred.makeUnsafe<void>();
          sendTurnTail = next;
          let prevDone = false;
          return yield* restore(
            Deferred.await(prev).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  prevDone = true;
                }),
              ),
              Effect.andThen(effect),
            ),
          ).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                prevDone
                  ? Deferred.succeed(next, undefined)
                  : Deferred.await(prev).pipe(
                      Effect.ensuring(Deferred.succeed(next, undefined)),
                      Effect.forkIn(sessionScope),
                      Effect.asVoid,
                    ),
              ),
            ),
          );
        }),
      );
    const handshakeWaitTimeout = input.handshakeWaitTimeout ?? DEFAULT_HANDSHAKE_WAIT_TIMEOUT;
    const awaitFreshConnectGate: Effect.Effect<void> =
      input.source.initialSessionId !== null
        ? Effect.void
        : Effect.gen(function* () {
            if (state.connected || state.closing || state.fault !== undefined) return;
            const completed = yield* Deferred.await(freshConnectGate).pipe(
              Effect.as(true),
              Effect.timeoutOrElse({
                duration: handshakeWaitTimeout,
                orElse: () => Effect.succeed(false),
              }),
            );
            if (!completed) {
              const openedByTimeout = yield* Deferred.succeed(freshConnectGate, undefined);
              if (openedByTimeout && !state.closing && state.fault === undefined) {
                yield* Effect.logWarning(
                  'Timed out waiting for SDK Phase 1 capability handshake before connect; proceeding with fallback settings',
                ).pipe(
                  Effect.annotateLogs({
                    executionId: input.executionId,
                    harness: input.harness,
                  }),
                );
              }
            }
          });

    /**
     * Runs a rewind step once the source's connection has settled. Waits outside `lock`, which the connecting
     * stream needs, and gives up as `busy` so a harness that never finishes connecting cannot hang the request.
     */
    const whenRewindReady = <A, E>(
      step: Effect.Effect<A, E>,
    ): Effect.Effect<A, E | RewindRefusedError | ToolFault> =>
      Effect.gen(function* () {
        if (state.connected && state.fault === undefined && !state.closing) {
          yield* input.source.ready.pipe(
            Effect.raceFirst(Deferred.await(faultDeferred)),
            Effect.raceFirst(Deferred.await(closingDeferred)),
            Effect.timeoutOrElse({
              duration: handshakeWaitTimeout,
              orElse: () =>
                Effect.fail(
                  new RewindRefusedError({
                    reason: 'busy',
                    diagnostic: `Harness ${input.harness} is still connecting.`,
                  }),
                ),
            }),
          );
        }
        if (state.closing) return yield* new ToolFault({ reason: 'SessionClosed' });
        return yield* lock.withPermits(1)(step);
      });

    // Register teardown finalizer BEFORE forking Phase 1 / Phase 2 fibers so normal scope close
    // marks `closing = true` and interrupts `connectFiber` before ending `inbox`.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        state.closing = true;
        yield* Deferred.succeed(closingDeferred, undefined);
        yield* Deferred.succeed(freshConnectGate, undefined);
        if (state.connectFiber !== null) {
          yield* Fiber.interrupt(state.connectFiber);
          state.connectFiber = null;
        }
        yield* lock.withPermits(1)(
          Effect.gen(function* () {
            yield* Queue.end(inbox);
            const subscribers = [...state.subscribers];
            state.subscribers.clear();
            yield* Effect.forEach(subscribers, (queue) => Queue.end(queue), { discard: true });
          }),
        );
      }),
    );

    // Phase 1: Eager capability handshake followed by required workspace skill discovery
    // (non-blocking; never emits SessionStarted; handshake failure does not block skill discovery).
    yield* Effect.gen(function* () {
      yield* runHandshake({ retry: true }).pipe(
        Effect.ensuring(Deferred.succeed(freshConnectGate, undefined)),
      );
      if (state.closing || state.fault !== undefined) return;
      yield* runSkillDiscovery({ retry: true }).pipe(Effect.ignore);
    }).pipe(Effect.forkIn(sessionScope));

    // Phase 2 for Resume: attach immediately; for Fresh, defer until first send().
    if (input.source.initialSessionId !== null) {
      yield* lock.withPermits(1)(ensureConnected);
    }

    const observe: Stream.Stream<LiveSdkObservation, ToolFault> = Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<LiveSdkObservation, ToolFault | Cause.Done>();
        const initial = yield* lock.withPermits(1)(
          Effect.sync(() => {
            if (state.fault !== undefined) {
              return { _tag: 'Faulted' as const, fault: state.fault };
            }
            const snapshot = currentSnapshot();
            state.subscribers.add(queue);
            return { _tag: 'Subscribed' as const, snapshot };
          }),
        );
        if (initial._tag === 'Faulted') return Stream.fail(initial.fault);
        yield* Effect.addFinalizer(() =>
          lock.withPermits(1)(
            Effect.sync(() => {
              state.subscribers.delete(queue);
            }).pipe(Effect.andThen(Queue.end(queue)), Effect.asVoid),
          ),
        );
        return Stream.concat(Stream.make(initial.snapshot), Stream.fromQueue(queue));
      }),
    );

    const dispatchPromptLocked = (
      cmd: {
        readonly id: string;
        readonly prompt: string;
        readonly modifiers: SendSdkPromptInput['modifiers'];
        readonly attachments?: readonly ResolvedAttachment[] | undefined;
      },
      delivery: Exclude<PromptDeliveryMode, 'queue'>,
      skippedPrompt: boolean,
      nowMs: number,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const entry: LiveSdkEntry = {
          _tag: 'prompt',
          parentToolUseId: null,
          text: cmd.prompt,
          isMeta: false,
          id: cmd.id,
          ...(cmd.modifiers.length > 0 ? { modifiers: cmd.modifiers } : {}),
          delivery,
          ...(cmd.attachments && cmd.attachments.length > 0
            ? { attachments: stripDiskPaths(cmd.attachments) }
            : {}),
          ...(skippedPrompt ? { skippedPrompt: true } : {}),
          createdAt: nowMs,
        };
        state.busy = true;
        state.lastOutcome = null;
        state.ordinaryCompactionActive = false;
        state.ordinaryCompactionReported = false;
        state.history = [...state.history, entry];
        if (delivery !== 'send' || skippedPrompt) {
          yield* recordMark({ kind: 'promptTag', delivery, skippedPrompt });
        }
        yield* emitEvent({ _tag: 'Entry', entry });
        yield* Queue.offer(inbox, {
          id: cmd.id,
          prompt: cmd.prompt,
          modifiers: cmd.modifiers,
          attachments: cmd.attachments ?? [],
          delivery,
        });
      });

    const dispatchCompactLocked = (
      id: string,
      instructions: string | undefined,
      asPromptTurn: boolean,
      nowMs: number,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* ensureConnected;
        state.busy = true;
        state.lastOutcome = null;
        state.ordinaryCompactionActive = !asPromptTurn;
        state.ordinaryCompactionReported = false;
        state.thinkingStartedAt = null;
        state.compactingStartedAt = nowMs;
        state.pendingCompaction = {
          trigger: 'manual',
          instructions: instructions ?? null,
          startedAt: nowMs,
          before:
            state.context !== null && state.context.usedTokens !== null
              ? {
                  tokens: state.context.usedTokens,
                  estimated: state.context.estimated,
                  groups: state.context.groups !== null ? [...state.context.groups.items] : null,
                }
              : null,
        };
        if (asPromptTurn) {
          state.promptedCompaction = { id, outcome: null, sawTurnEnd: false };
          yield* emitEvent({ _tag: 'Consumed', ids: [id] });
        }
        yield* emitEvent({
          _tag: 'CompactionState',
          compacting: true,
          startedAt: nowMs,
          trigger: 'manual',
          instructions: instructions ?? null,
        });
        yield* Queue.offer(inbox, {
          kind: 'compact',
          id,
          ...(instructions !== undefined ? { instructions } : {}),
        });
      });

    const sendPrompt = (
      cmd: SendSdkPromptInput,
      autoDelivery: boolean,
    ): Effect.Effect<SendSdkPromptReceipt, ToolFault> =>
      withSendTurn(
        Effect.gen(function* () {
          yield* awaitFreshConnectGate;
          return yield* lock.withPermits(1)(
            Effect.gen(function* () {
              if (state.fault !== undefined) return yield* state.fault;
              if (state.closing) return yield* new ToolFault({ reason: 'SessionClosed' });
              const existingAcceptedAt = state.acceptedPrompts.get(cmd.id);
              if (existingAcceptedAt !== undefined) {
                return { id: cmd.id, acceptedAt: existingAcceptedAt };
              }

              if (state.activeInteraction?.kind === 'plan') {
                const active = state.activeInteraction;
                const nowMs = Date.now();
                const acceptedAt = new Date(nowMs).toISOString();
                const attachments = cmd.attachments ?? [];
                const outcome = yield* input.source.revisePlan(active.requestId, {
                  id: cmd.id,
                  prompt: cmd.prompt,
                  modifiers: cmd.modifiers,
                  attachments,
                  delivery: 'send',
                });
                recordAcceptedPrompt(state.acceptedPrompts, cmd.id, acceptedAt);
                // Feedback that joined the running turn arrived as text only: the transcript must not
                // show skills or attachments the harness did not receive.
                const whole = outcome === 'opened_turn';
                const delivery = whole ? 'send' : 'steer';
                const entry: LiveSdkEntry = {
                  _tag: 'prompt',
                  parentToolUseId: null,
                  text: cmd.prompt,
                  isMeta: false,
                  id: cmd.id,
                  ...(whole && cmd.modifiers.length > 0 ? { modifiers: cmd.modifiers } : {}),
                  delivery,
                  ...(whole && attachments.length > 0
                    ? { attachments: stripDiskPaths(attachments) }
                    : {}),
                  createdAt: nowMs,
                };
                state.busy = true;
                state.history = [...state.history, entry];
                yield* emitEvent({ _tag: 'Entry', entry });
                return { id: cmd.id, acceptedAt };
              }

              let skippedPrompt = false;
              if (cmd.skipActivePrompt && state.activeInteraction !== null) {
                const active = state.activeInteraction;
                state.skippedRequestIds.add(active.requestId);
                yield* input.source.cancelActivePrompt(active.requestId);
                skippedPrompt = yield* resolveInteractionLocked({
                  requestId: active.requestId,
                  kind: active.kind,
                  outcome: 'skipped',
                });
              }

              const requestedDelivery = autoDelivery
                ? state.busy
                  ? state.driverCapabilities.supportsSteer
                    ? 'steer'
                    : 'queue'
                  : 'send'
                : cmd.delivery;
              // Never steer into an active compaction; queue so compaction can finish cleanly.
              const delivery =
                state.compactingStartedAt !== null && requestedDelivery === 'steer'
                  ? 'queue'
                  : requestedDelivery;

              const nowMs = Date.now();
              const acceptedAt = new Date(nowMs).toISOString();
              recordAcceptedPrompt(state.acceptedPrompts, cmd.id, acceptedAt);

              if (delivery === 'queue' && (state.busy || state.queuedPrompts.length > 0)) {
                state.queuedPrompts = [
                  ...state.queuedPrompts,
                  {
                    kind: 'prompt',
                    id: cmd.id,
                    prompt: cmd.prompt,
                    modifiers: cmd.modifiers,
                    attachments: cmd.attachments ?? [],
                    queuedAt: nowMs,
                  },
                ];
                yield* emitQueueChanged();
                return { id: cmd.id, acceptedAt };
              }

              const effectiveDelivery: Exclude<PromptDeliveryMode, 'queue'> =
                delivery === 'queue' ? 'send' : delivery;
              yield* ensureConnected;
              yield* dispatchPromptLocked(cmd, effectiveDelivery, skippedPrompt, nowMs);
              return { id: cmd.id, acceptedAt };
            }),
          );
        }),
      );

    const commitSettingUpdate = (
      field: 'model' | 'effort' | 'plan',
      fallbackSettings: SessionSettings,
      updated: LiveSdkSettingsUpdate | void,
    ) =>
      Effect.gen(function* () {
        state.userTouchedSettings.add(field);
        if (updated !== undefined) {
          state.sourceReportedSettings = true;
          if (updated.capabilities !== undefined) {
            state.sourceReportedCapabilities = true;
          }
          state.settings = updated.settings;
          yield* commitDriverCapabilities(updated.capabilities);
        } else {
          state.settings = fallbackSettings;
          yield* emitEvent({ _tag: 'SettingsChanged', settings: state.settings });
        }
        if (field !== 'plan') yield* keepChosenSetting(field, state.settings);
      });

    return {
      executionId: input.executionId,
      harness: input.harness,
      observe,
      send: (cmd) => sendPrompt(cmd, false),
      sendAutoDelivery: (cmd) => sendPrompt({ ...cmd, delivery: 'send' }, true),
      updateQueuedPrompt: (promptId, prompt) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.fault !== undefined) return yield* state.fault;
            const index = state.queuedPrompts.findIndex((item) => item.id === promptId);
            if (index < 0) return yield* new QueuedPromptNotFoundError({ promptId });
            const existing = state.queuedPrompts[index]!;
            if (existing.kind === 'compact') {
              return yield* new QueuedPromptNotFoundError({ promptId });
            }
            state.queuedPrompts = [
              ...state.queuedPrompts.slice(0, index),
              { ...existing, prompt },
              ...state.queuedPrompts.slice(index + 1),
            ];
            yield* emitQueueChanged();
            return { id: promptId, updatedAt: new Date().toISOString() };
          }),
        ),
      deleteQueuedPrompt: (promptId) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.fault !== undefined) return yield* state.fault;
            const index = state.queuedPrompts.findIndex((item) => item.id === promptId);
            if (index < 0) return yield* new QueuedPromptNotFoundError({ promptId });
            state.queuedPrompts = [
              ...state.queuedPrompts.slice(0, index),
              ...state.queuedPrompts.slice(index + 1),
            ];
            yield* emitQueueChanged();
            return { id: promptId, deletedAt: new Date().toISOString() };
          }),
        ),
      sendNextQueuedPrompt: lock.withPermits(1)(
        Effect.gen(function* () {
          if (state.fault !== undefined) return yield* state.fault;
          if (state.busy || state.activeInteraction !== null || state.queuedPrompts.length === 0) {
            return yield* new QueuedPromptNotFoundError({ promptId: 'next' });
          }
          const [nextQueued, ...restQueued] = state.queuedPrompts;
          if (nextQueued === undefined) {
            return yield* new QueuedPromptNotFoundError({ promptId: 'next' });
          }
          yield* ensureConnected;
          state.queuedPrompts = restQueued;
          yield* emitQueueChanged();
          const nowMs = Date.now();
          if (nextQueued.kind === 'compact') {
            yield* dispatchCompactLocked(
              nextQueued.id,
              nextQueued.instructions,
              nextQueued.asPromptTurn === true,
              nowMs,
            );
          } else {
            yield* dispatchPromptLocked(nextQueued, 'send', false, nowMs);
          }
          return { id: nextQueued.id, dispatchedAt: new Date(nowMs).toISOString() };
        }),
      ),
      interrupt: lock.withPermits(1)(
        Effect.gen(function* () {
          if (state.fault !== undefined) return yield* state.fault;
          yield* input.source.interrupt;
        }),
      ),
      compact: (
        compactInput?: CompactSdkInput,
      ): Effect.Effect<CompactSdkReceipt, CompactRefusedError | ToolFault> =>
        withSendTurn(
          Effect.gen(function* () {
            yield* awaitFreshConnectGate;
            return yield* lock.withPermits(1)(
              Effect.gen(function* () {
                if (state.fault !== undefined) return yield* state.fault;
                if (state.closing) return yield* new ToolFault({ reason: 'SessionClosed' });
                const compactCap = currentCapabilities().compact;
                if (!compactCap?.supported) {
                  return yield* new CompactRefusedError({
                    reason: 'unsupported',
                    diagnostic: `Harness ${input.harness} does not support /compact.`,
                  });
                }
                const trimmed = compactInput?.instructions?.trim();
                const instructions = trimmed && trimmed.length > 0 ? trimmed : undefined;
                if (instructions !== undefined && !compactCap.supportsInstructions) {
                  return yield* new CompactRefusedError({
                    reason: 'instructions_unsupported',
                    diagnostic: `Harness ${input.harness} does not accept instructions for /compact.`,
                  });
                }
                const hasConversation =
                  state.busy ||
                  state.history.some(
                    (entry) =>
                      entry.parentToolUseId === null &&
                      (entry._tag === 'prompt' ||
                        entry._tag === 'text' ||
                        entry._tag === 'compaction'),
                  );
                if (!hasConversation) {
                  return yield* new CompactRefusedError({
                    reason: 'empty_session',
                    diagnostic: 'Nothing to compact yet.',
                  });
                }
                const nowMs = Date.now();
                const acceptedAt = new Date(nowMs).toISOString();
                const id =
                  compactInput?.id ?? `compact-${nowMs}-${Math.random().toString(36).slice(2, 8)}`;
                const asPromptTurn = compactInput?.asPromptTurn === true;
                const existingAcceptedAt = state.acceptedPrompts.get(id);
                if (existingAcceptedAt !== undefined) {
                  return { id, acceptedAt: existingAcceptedAt, queued: false };
                }
                recordAcceptedPrompt(state.acceptedPrompts, id, acceptedAt);

                if (
                  state.busy ||
                  state.activeInteraction !== null ||
                  state.queuedPrompts.length > 0
                ) {
                  state.queuedPrompts = [
                    ...state.queuedPrompts,
                    {
                      kind: 'compact',
                      id,
                      prompt: instructions ? `/compact ${instructions}` : '/compact',
                      ...(instructions !== undefined ? { instructions } : {}),
                      ...(asPromptTurn ? { asPromptTurn: true } : {}),
                      queuedAt: nowMs,
                    },
                  ];
                  yield* emitQueueChanged();
                  return { id, acceptedAt, queued: true };
                }

                yield* dispatchCompactLocked(id, instructions, asPromptTurn, nowMs);
                return { id, acceptedAt, queued: false };
              }),
            );
          }),
        ),
      respondToPrompt: (requestId, response) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.fault !== undefined) return yield* state.fault;
            const active = state.activeInteraction;
            if (
              active !== null &&
              active.requestId === requestId &&
              active.kind === 'question' &&
              active.questions.some((q) => q.isSecret)
            ) {
              state.secretRequestIds.add(requestId);
              if (active.toolUseId) {
                state.redactedToolUseIds.set(active.toolUseId, REDACTED_SECRET);
              }
            }
            if (response.kind === 'plan' && response.decision === 'revise') {
              // Feedback from the plan card is shown on the resolved plan, not as a prompt of its own.
              yield* input.source.revisePlan(requestId, {
                id: `plan-revise-${randomUUID()}`,
                prompt: response.feedback,
                modifiers: [],
                attachments: [],
                delivery: 'send',
              });
              return;
            }
            yield* input.source.respondToPrompt(requestId, response);
            // Building a plan picks the mode the session continues in, as choosing it would.
            if (response.kind === 'plan' && response.decision === 'build') {
              yield* keepChosenOption(PLAN_BUILD_OPTION_KEY, response.buildMode);
            }
          }),
        ),
      setModel: (modelId) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.fault !== undefined) return yield* state.fault;
            const updated = state.connected ? yield* input.source.setModel(modelId) : undefined;
            let nextEffort = state.settings.effort;
            if (!state.connected) {
              const matched = state.driverCapabilities.models.find((m) => m.id === modelId);
              if (matched !== undefined) {
                const effortStillValid =
                  nextEffort !== null && matched.supportedEfforts.includes(nextEffort);
                if (!state.userTouchedSettings.has('effort') || !effortStillValid) {
                  nextEffort = matched.defaultEffort ?? null;
                }
              }
            }
            const prevEffort = state.settings.effort;
            yield* commitSettingUpdate(
              'model',
              { ...state.settings, model: modelId, effort: nextEffort },
              updated,
            );
            if (state.settings.effort !== prevEffort) {
              yield* keepChosenSetting('effort', state.settings);
            }
          }),
        ),
      setEffort: (effort) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.fault !== undefined) return yield* state.fault;
            const updated = state.connected ? yield* input.source.setEffort(effort) : undefined;
            yield* commitSettingUpdate('effort', { ...state.settings, effort }, updated);
          }),
        ),
      setOption: (key, id) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.fault !== undefined) return yield* state.fault;
            const updated = state.connected ? yield* input.source.setOption(key, id) : undefined;
            state.userTouchedOptions.add(key);
            if (updated !== undefined) {
              state.sourceReportedSettings = true;
              if (updated.capabilities !== undefined) {
                state.sourceReportedCapabilities = true;
              }
              state.settings = updated.settings;
              yield* commitDriverCapabilities(updated.capabilities);
            } else {
              const { [key]: _removedPending, ...restPending } = state.settings.pendingOptions;
              state.settings = {
                ...state.settings,
                options: { ...state.settings.options, [key]: id },
                effectiveOptions: { ...state.settings.effectiveOptions, [key]: id },
                pendingOptions: restPending,
              };
              yield* emitEvent({ _tag: 'SettingsChanged', settings: state.settings });
            }
            yield* keepChosenOption(key, state.settings.options[key] ?? id);
          }),
        ),
      setPlan: (on) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.fault !== undefined) return yield* state.fault;
            const updated = state.connected ? yield* input.source.setPlan(on) : undefined;
            yield* commitSettingUpdate(
              'plan',
              { ...state.settings, plan: on, pendingPlan: null },
              updated,
            );
          }),
        ),
      messageSubagent: (spawnId, text) => input.source.messageSubagent(spawnId, text),
      stopSpawn: (spawnId) => input.source.stopSpawn(spawnId),
      stopSwarm: lock.withPermits(1)(
        Effect.gen(function* () {
          if (state.fault !== undefined) return yield* state.fault;
          yield* input.source.stopSwarm;
        }),
      ),
      readWorkflowAgentTranscript: (spawnId, agentId) =>
        input.source.readWorkflowAgentTranscript(spawnId, agentId),
      previewRewind: (
        targetPromptId,
      ): Effect.Effect<RewindPreview, RewindRefusedError | ToolFault> =>
        whenRewindReady(
          Effect.gen(function* () {
            if (state.fault !== undefined) return yield* state.fault;
            const rewindCap = currentCapabilities().rewind;
            if (!rewindCap?.conversation || !input.source.previewRewind) {
              return yield* new RewindRefusedError({
                reason: 'unsupported',
                diagnostic: `Harness ${input.harness} does not support rewind.`,
              });
            }
            if (isBusyForRewind()) {
              return yield* new RewindRefusedError({
                reason: 'busy',
                diagnostic: 'Session is busy.',
              });
            }
            const { alsoRemovedPromptIds = [], ...preview } =
              yield* input.source.previewRewind(targetPromptId);
            // A driver may count prompts it sent on its own, which this history never showed.
            const shown = new Set(
              state.history.flatMap((entry) =>
                entry._tag === 'prompt' && entry.parentToolUseId === null && !entry.isMeta
                  ? [entry.id]
                  : [],
              ),
            );
            return {
              ...preview,
              firstRemovedPromptId:
                alsoRemovedPromptIds.find((id) => shown.has(id)) ?? targetPromptId,
            };
          }),
        ),
      rewind: (
        rewindInput: RewindSessionInput,
      ): Effect.Effect<RewindSessionResult, RewindRefusedError | ToolFault> =>
        whenRewindReady(
          Effect.gen(function* () {
            if (state.fault !== undefined) return yield* state.fault;
            const rewindCap = currentCapabilities().rewind;
            if (!rewindCap?.conversation || !input.source.rewind) {
              return yield* new RewindRefusedError({
                reason: 'unsupported',
                diagnostic: `Harness ${input.harness} does not support rewind.`,
              });
            }
            if (rewindInput.revertFiles && !rewindCap.files) {
              return yield* new RewindRefusedError({
                reason: 'files_unsupported',
                diagnostic: `Harness ${input.harness} does not support file rewind.`,
              });
            }
            if (isBusyForRewind()) {
              return yield* new RewindRefusedError({
                reason: 'busy',
                diagnostic: 'Session is busy.',
              });
            }
            const result = yield* input.source
              .rewind(rewindInput)
              .pipe(
                Effect.tapError((error) =>
                  error._tag === 'ToolFault' ? applyFaultLocked(error) : Effect.void,
                ),
              );
            const prevSessionId = state.sessionId;
            const boundedHistory = result.history.map(boundEntry);
            state.sessionId = result.sessionId;
            state.spawns = [...result.spawns];
            // Rewrite `transcript-markers.jsonl` using key-based survival, then rebuild live
            // history promptTags and markers through `restoreTranscriptMarks` so live state and
            // relaunch state agree identically (R12).
            if (input.transcriptMarksPath && prevSessionId !== null) {
              const marksPath = input.transcriptMarksPath;
              yield* bestEffort('Failed to rewrite transcript-markers.jsonl after rewind', () =>
                rewriteTranscriptMarksAfterRewind(
                  marksPath,
                  prevSessionId,
                  boundedHistory,
                  result.sessionId === null,
                  result.sessionId ?? undefined,
                ),
              );
            }
            if (result.sessionId === null) {
              state.history = boundedHistory;
              state.markers = [];
            } else if (input.transcriptMarksPath) {
              const restored = restoreTranscriptMarks(
                boundedHistory,
                readTranscriptMarks(input.transcriptMarksPath, result.sessionId),
              );
              state.history = [...restored.history];
              state.markers = [...restored.markers];
            } else {
              state.history = boundedHistory;
              state.markers = state.markers.filter((m) => m.anchor <= boundedHistory.length);
            }
            // Sync `approvedPlan` both in memory and on disk from the freshly restored markers (R6).
            const survivingPlanMarker = [...state.markers]
              .reverse()
              .find((m) => m.kind === 'planApproved');
            if (result.sessionId === null || survivingPlanMarker === undefined) {
              state.approvedPlan = null;
              if (input.approvedPlanPath) {
                const planPath = input.approvedPlanPath;
                yield* bestEffort('Failed to remove approved-plan.json after rewind', () =>
                  rmSync(planPath, { force: true }),
                );
              }
            } else {
              state.approvedPlan = survivingPlanMarker.plan;
              yield* persistApprovedPlan(survivingPlanMarker.plan);
            }
            if (result.sessionId === null) {
              state.openedArtifacts = [];
            } else if (result.sessionId !== prevSessionId) {
              state.openedArtifacts = [
                ...(yield* readOpenedArtifacts(input.openedArtifactsPath, result.sessionId)),
              ];
            }
            state.activeInteraction = null;
            state.interactionQueue = [];
            state.secretRequestIds.clear();
            state.skippedRequestIds.clear();
            state.swarm = result.swarm ?? null;
            state.lastOutcome = null;
            state.lastError = null;
            state.thinkingStartedAt = null;
            state.threadThinkingStartedAt = {};
            state.busy = false;
            state.backgroundTasks = 0;
            state.backgroundTasksByKind = undefined;
            if (result.sessionId === null && input.onConversationReset !== undefined) {
              yield* input
                .onConversationReset()
                .pipe(Effect.tapError((fault) => applyFaultLocked(fault)));
            } else if (
              result.sessionId !== null &&
              result.sessionId !== prevSessionId &&
              input.onSessionReplaced !== undefined
            ) {
              yield* input
                .onSessionReplaced(result.sessionId)
                .pipe(Effect.tapError((fault) => applyFaultLocked(fault)));
            }
            const snapshot = currentSnapshot();
            yield* Effect.forEach([...state.subscribers], (queue) => Queue.offer(queue, snapshot), {
              discard: true,
            });
            return { filesReverted: result.filesReverted };
          }),
        ),
      openArtifact: (artifact) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            if (state.fault !== undefined) {
              return yield* Effect.fail(state.fault);
            }
            if (state.sessionId === null) {
              return [];
            }
            const next = yield* upsertOpenedArtifact({
              path: input.openedArtifactsPath,
              sessionId: state.sessionId,
              current: state.openedArtifacts,
              artifact,
              now: Date.now(),
            });
            state.openedArtifacts = [...next];
            yield* emitEvent({
              _tag: 'OpenedArtifactsChanged',
              artifacts: [...next],
            });
            return next;
          }),
        ),
      capabilities: lock.withPermits(1)(Effect.sync(() => currentCapabilities())),
      skills: lock
        .withPermits(1)(
          Effect.sync(() =>
            state.skillsState._tag === 'Loaded'
              ? { _tag: 'Loaded' as const, skills: state.skills }
              : { _tag: state.skillsState._tag },
          ),
        )
        .pipe(
          Effect.flatMap((current) =>
            current._tag === 'Loaded'
              ? Effect.succeed(current.skills)
              : runSkillDiscovery({ retry: current._tag === 'Pending' }),
          ),
        ),
      snapshot: lock.withPermits(1)(
        Effect.suspend(() =>
          state.fault !== undefined ? Effect.fail(state.fault) : Effect.succeed(currentSnapshot()),
        ),
      ),
      fault: Deferred.await(faultDeferred),
    };
  });
