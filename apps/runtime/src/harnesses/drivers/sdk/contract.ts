import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type {
  Modifier,
  Skill,
  SkillsUnavailable,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Data, type Effect, type Scope, type Stream } from 'effect';

import type {
  AgentHarness,
  ApprovalOptionWire,
  ApprovedPlanWire,
  ArtifactDescriptorWire,
  AttachmentRefWire,
  BackgroundTaskBreakdownWire,
  ChecklistStepStateWire,
  ChecklistStepWire,
  ComposerOptionApplies,
  ComposerOptionGroupWire,
  ComposerOptionId,
  ComposerOptionKey,
  ComposerOptionTone,
  ComposerOptionWire,
  CompactCapabilityWire,
  CompactionEntryWire,
  CompactionTriggerWire,
  ContextGroupKindWire,
  ContextGroupsWire,
  ContextGroupWire,
  ContextSizeWire,
  DynamicWorkflowStateWire,
  GuiCompactRefusalReason,
  GuiRewindRefusalReason,
  HarnessCapabilitiesWire,
  InteractionResponseWire,
  LiveSdkEntryWire,
  LiveSdkEventWire,
  LiveSdkObservationWire,
  LiveSdkSnapshotWire,
  LiveSdkTurnOutcomeWire,
  ModelCapabilityWire,
  PendingInteractionWire,
  PlanCapabilityWire,
  PlanDocumentWire,
  PreviewGuiRewindOutput,
  PromptDeliveryModeWire,
  QuestionItemWire,
  QuestionOptionWire,
  RewindCapabilityWire,
  RewindFilesPreviewWire,
  SessionContextUsageWire,
  SessionTokensWire,
  SessionSettingsWire,
  SpawnKindWire,
  JobStretchWire,
  SpawnRecordWire,
  SpawnStatusWire,
  SwarmMemberRoleWire,
  SwarmMemberStateWire,
  SwarmMemberWire,
  SwarmMessageWire,
  SwarmStatusWire,
  SwarmSummaryWire,
  SwarmWire,
  ToolCategoryWire,
  ToolResultDetailWire,
  WorkflowAgentRecordWire,
  WorkflowPhaseRecordWire,
  WorkflowViewTabWire,
} from '@isagi/shared/contracts';

import type { LaunchablePlan, Observe, ObservedSession } from '../../contract.js';
import type { HarnessAdapterError } from '../../types.js';
import type { OptionSource } from './chosen-settings.js';
import type { LastUsedSettings } from './last-used-settings.js';
import type { WorkerSetupError } from './shared.js';

// Single source of truth: alias wire-identical DTOs directly from `@isagi/shared/contracts`
// so runtime driver contracts cannot drift from the GUI SSE/HTTP schemas.
export type ModelCapability = ModelCapabilityWire;
export type ComposerOption = ComposerOptionWire;
export type ComposerOptionGroup = ComposerOptionGroupWire;
export type { ComposerOptionApplies, ComposerOptionId, ComposerOptionKey, ComposerOptionTone };
export type PlanCapability = PlanCapabilityWire;
export type RewindCapability = RewindCapabilityWire;
export type CompactCapability = CompactCapabilityWire;
export type RewindFilesPreview = RewindFilesPreviewWire;
export type RewindPreview = PreviewGuiRewindOutput;
/** A driver's half of the preview. The live session, which owns what the person sees, names the first prompt to go. */
export interface RewindSourcePreview extends Omit<RewindPreview, 'firstRemovedPromptId'> {
  /** Unanswered prompts in front of the target that have to go too, oldest first. */
  readonly alsoRemovedPromptIds?: readonly string[];
}
export type RewindRefusalReason = GuiRewindRefusalReason;
export type CompactRefusalReason = GuiCompactRefusalReason;
export type SessionSettings = SessionSettingsWire;
export type SessionContextUsage = SessionContextUsageWire;
export type SessionTokens = SessionTokensWire;
export type AttachmentRef = AttachmentRefWire;
export type PromptDeliveryMode = PromptDeliveryModeWire;
export type ToolCategory = ToolCategoryWire;
export type ToolResultDetail = ToolResultDetailWire;
export type LiveSdkTurnOutcome = LiveSdkTurnOutcomeWire;
export type ChecklistStepState = ChecklistStepStateWire;
export type ChecklistStep = ChecklistStepWire;
export type ContextGroupKind = ContextGroupKindWire;
export type ContextGroup = ContextGroupWire;
export type ContextGroups = ContextGroupsWire;
export type ContextSize = ContextSizeWire;
export type CompactionTrigger = CompactionTriggerWire;
export type CompactionEntry = CompactionEntryWire;
export type SpawnKind = SpawnKindWire;
export type SpawnStatus = SpawnStatusWire;
export type SwarmStatus = SwarmStatusWire;
export type SwarmMemberRole = SwarmMemberRoleWire;
export type SwarmMemberState = SwarmMemberStateWire;
export type SwarmMember = SwarmMemberWire;
export type SwarmMessage = SwarmMessageWire;
export type SwarmSummary = SwarmSummaryWire;
export type Swarm = SwarmWire;
export type WorkflowViewTab = WorkflowViewTabWire;
export type WorkflowAgentRecord = WorkflowAgentRecordWire;
export type WorkflowPhaseRecord = WorkflowPhaseRecordWire;
export type DynamicWorkflowState = DynamicWorkflowStateWire;
export type ApprovalOption = ApprovalOptionWire;
export type QuestionOption = QuestionOptionWire;
export type QuestionItem = QuestionItemWire;
export type PlanDocument = PlanDocumentWire;
export type ApprovedPlan = ApprovedPlanWire;
export type PendingInteraction = PendingInteractionWire;
export type InteractionResponse = InteractionResponseWire;
/** Plan feedback is a prompt, so it reaches drivers through `revisePlan` instead. */
export type DriverInteractionResponse = Exclude<
  InteractionResponse,
  { readonly kind: 'plan'; readonly decision: 'revise' }
>;

/**
 * What a driver did with plan feedback:
 * - `opened_turn`: the whole prompt opened a new turn under its own ID, so it can be rewound to.
 * - `joined_turn`: only its text was handed to the turn that is still running; modifiers and attachments were not
 *   delivered, and it is not a rewind target.
 */
export type PlanRevisionOutcome = 'opened_turn' | 'joined_turn';
export type HarnessCapabilities = HarnessCapabilitiesWire;
/** Harness-global capabilities owned by `handshake` (no workspace skills or driver-owned resume support). */
export type DriverCapabilities = Omit<HarnessCapabilities, 'skills' | 'supportsResume'>;
/** How a harness surfaces mid-session skill updates: `'push'` emits `SkillsUpdated`, `'pull'` re-runs `discoverSkills`. */
export type SkillRefreshMode = 'push' | 'pull';

/**
 * A tool's timing is evidence only its driver holds, so a driver must state every part of it:
 * `undefined` says the harness recorded nothing, and leaving a key out does not compile. The wire keeps
 * the fields optional, so clients and runtimes of different versions still understand each other.
 */
type StatesToolTiming<Entry> = Entry extends { readonly _tag: 'toolCall' }
  ? Omit<Entry, 'startedAt'> & { readonly startedAt: number | undefined }
  : Entry extends { readonly _tag: 'toolResult' }
    ? Omit<Entry, 'finishedAt' | 'durationMs'> & {
        readonly finishedAt: number | undefined;
        readonly durationMs: number | undefined;
      }
    : Entry;
export type LiveSdkEntry = StatesToolTiming<LiveSdkEntryWire>;
export type SpawnRecord = Omit<SpawnRecordWire, 'entries'> & {
  readonly entries?: readonly LiveSdkEntry[] | undefined;
};
export type JobStretch = JobStretchWire;
export type BackgroundTaskBreakdown = BackgroundTaskBreakdownWire;
export type LiveSdkSnapshot = LiveSdkSnapshotWire;
export type LiveSdkEvent =
  | Exclude<LiveSdkEventWire, { readonly _tag: 'Entry' | 'SpawnUpserted' }>
  | { readonly _tag: 'Entry'; readonly entry: LiveSdkEntry }
  | { readonly _tag: 'SpawnUpserted'; readonly spawn: SpawnRecord };
export type LiveSdkObservation = LiveSdkObservationWire;

// Compile-time invariants ensuring Fluidcast `Skill`/`Modifier` stay assignable to wire schemas.
type AssertAssignable<Sub, Super> = Sub extends Super ? true : never;
const skillMatchesWire: AssertAssignable<Skill, HarnessCapabilities['skills'][number]> = true;
const modifierMatchesWire: AssertAssignable<
  Modifier,
  NonNullable<Extract<LiveSdkEntry, { readonly _tag: 'prompt' }>['modifiers']>[number]
> = true;
void skillMatchesWire;
void modifierMatchesWire;

export interface ResolvedAttachment extends AttachmentRef {
  /** Runtime-internal only; stripped before SSE/wire serialization. */
  readonly diskPath: string;
}

export interface SendSdkPromptInput {
  readonly id: string;
  readonly prompt: string;
  readonly modifiers: readonly Modifier[];
  readonly attachments?: readonly ResolvedAttachment[] | undefined;
  readonly delivery: PromptDeliveryMode;
  readonly skipActivePrompt?: boolean | undefined;
}

export interface SendSdkPromptReceipt {
  readonly id: string;
  readonly acceptedAt: string;
}

export class RewindRefusedError extends Data.TaggedError('RewindRefused')<{
  readonly reason: RewindRefusalReason;
  readonly diagnostic: string;
}> {}

export class CompactRefusedError extends Data.TaggedError('CompactRefused')<{
  readonly reason: CompactRefusalReason;
  readonly diagnostic: string;
}> {}

export interface CompactSdkInput {
  readonly id?: string | undefined;
  readonly instructions?: string | undefined;
  /**
   * Runtime-internal flag set only by `AgentSessionService.sendPrompt` when a CLI or workflow
   * prompt invokes a lone `compact` command. Causes the compaction to emit `Consumed` and a
   * closing `turnEnd` so ADR 0009's latest-turn wait settles without making ordinary `/compact`
   * runs count as agent turns. Never exposed on wire contracts or the Chat UI route.
   */
  readonly asPromptTurn?: boolean | undefined;
}

export interface CompactSdkReceipt {
  readonly id: string;
  readonly acceptedAt: string;
  readonly queued: boolean;
}

export class QueuedPromptNotFoundError extends Data.TaggedError('QueuedPromptNotFound')<{
  readonly promptId: string;
}> {}

export interface RewindSessionInput {
  readonly targetPromptId: string;
  readonly revertFiles: boolean;
}

export interface RewindSourceResult {
  readonly sessionId: string | null;
  readonly history: readonly LiveSdkEntry[];
  readonly spawns: readonly SpawnRecord[];
  readonly swarm?: Swarm | null | undefined;
  readonly filesReverted: number;
}

export interface RewindSessionResult {
  readonly filesReverted: number;
}

export interface LiveSdkSession {
  readonly executionId: string;
  readonly harness: AgentHarness;
  readonly observe: Stream.Stream<LiveSdkObservation, ToolFault>;
  /** Idempotent on `input.id`: repeated ids return the original `acceptedAt` without delivering twice. */
  readonly send: (input: SendSdkPromptInput) => Effect.Effect<SendSdkPromptReceipt, ToolFault>;
  /** Used by `asFluidcastWorker`: picks `'send'` when idle, else `'steer'` (if supported) or `'queue'`, atomically. */
  readonly sendAutoDelivery: (
    input: Omit<SendSdkPromptInput, 'delivery' | 'skipActivePrompt'>,
  ) => Effect.Effect<SendSdkPromptReceipt, ToolFault>;
  readonly updateQueuedPrompt: (
    promptId: string,
    prompt: string,
  ) => Effect.Effect<
    { readonly id: string; readonly updatedAt: string },
    QueuedPromptNotFoundError | ToolFault
  >;
  readonly deleteQueuedPrompt: (
    promptId: string,
  ) => Effect.Effect<
    { readonly id: string; readonly deletedAt: string },
    QueuedPromptNotFoundError | ToolFault
  >;
  readonly sendNextQueuedPrompt: Effect.Effect<
    { readonly id: string; readonly dispatchedAt: string },
    QueuedPromptNotFoundError | ToolFault
  >;
  readonly interrupt: Effect.Effect<void, ToolFault>;
  readonly compact: (
    input?: CompactSdkInput,
  ) => Effect.Effect<CompactSdkReceipt, CompactRefusedError | ToolFault>;
  readonly respondToPrompt: (
    requestId: string,
    response: InteractionResponse,
  ) => Effect.Effect<void, ToolFault>;
  readonly setModel: (modelId: string) => Effect.Effect<void, ToolFault>;
  readonly setEffort: (effort: string | null) => Effect.Effect<void, ToolFault>;
  readonly setOption: (
    key: ComposerOptionKey,
    id: ComposerOptionId,
  ) => Effect.Effect<void, ToolFault>;
  readonly setPlan: (on: boolean) => Effect.Effect<void, ToolFault>;
  readonly messageSubagent: (spawnId: string, text: string) => Effect.Effect<void, ToolFault>;
  readonly stopSpawn: (spawnId: string) => Effect.Effect<void, ToolFault>;
  readonly stopSwarm: Effect.Effect<void, ToolFault>;
  readonly readWorkflowAgentTranscript: (
    spawnId: string,
    agentId: string,
  ) => Effect.Effect<readonly LiveSdkEntry[], ToolFault>;
  readonly previewRewind: (
    targetPromptId: string,
  ) => Effect.Effect<RewindPreview, RewindRefusedError | ToolFault>;
  readonly rewind: (
    input: RewindSessionInput,
  ) => Effect.Effect<RewindSessionResult, RewindRefusedError | ToolFault>;
  readonly openArtifact: (
    artifact: ArtifactDescriptorWire,
  ) => Effect.Effect<readonly ArtifactDescriptorWire[], ToolFault>;
  readonly capabilities: Effect.Effect<HarnessCapabilities>;
  readonly skills: Effect.Effect<readonly Skill[], SkillsUnavailable>;
  readonly snapshot: Effect.Effect<LiveSdkSnapshot, ToolFault>;
  /** Resolves only on genuine in-session fault (never on normal scope close). */
  readonly fault: Effect.Effect<ToolFault>;
}

export interface LiveSdkPromptCommand {
  readonly kind?: 'prompt' | undefined;
  readonly id: string;
  readonly prompt: string;
  readonly modifiers: readonly Modifier[];
  readonly attachments: readonly ResolvedAttachment[];
  /** Runtime owns `'queue'`; drivers only receive immediate `'send'` or `'steer'` commands. */
  readonly delivery: Exclude<PromptDeliveryMode, 'queue'>;
}

export interface LiveSdkCompactCommand {
  readonly kind: 'compact';
  readonly id: string;
  readonly instructions?: string | undefined;
}

export type LiveSdkSourceCommand = LiveSdkPromptCommand | LiveSdkCompactCommand;

export interface LiveSdkSettingsUpdate {
  readonly settings: SessionSettings;
  readonly capabilities?: DriverCapabilities | undefined;
}

/** What a session has spent so far, for harnesses that report session totals. */
export interface SessionUsageTotals {
  readonly costUsd: number | null;
  readonly tokens: SessionTokens | null;
  readonly cacheHitRate: number | null;
}

export interface SdkHandshakeResult {
  readonly capabilities: DriverCapabilities;
  readonly settings: SessionSettings;
  readonly context: SessionContextUsage | null;
  /** What a resumed session has already spent, when the harness reports session totals. */
  readonly sessionUsage?: SessionUsageTotals | undefined;
}

/**
 * Runtime-internal source event emitted by `LiveSdkSessionSource.connect`.
 * `makeLiveSdkSession` composes `DriverCapabilities` + workspace `skills` into wire `LiveSdkEvent`.
 */
export type LiveSdkSourceEvent =
  | Exclude<LiveSdkEvent, { readonly _tag: 'SettingsChanged' }>
  | {
      readonly _tag: 'SettingsChanged';
      readonly settings: SessionSettings;
      readonly capabilities?: DriverCapabilities | undefined;
    }
  | {
      readonly _tag: 'SkillsUpdated';
      readonly skills: readonly Skill[];
    };

/**
 * Per-harness SDK session source returned by `SdkDriver.openSession` inside one Effect `Scope`.
 *
 * Pre-connect settings: `makeLiveSdkSession` stages `setModel` / `setEffort` / `setOption` /
 * `setPlan` calls made before Phase 2 `connect` and passes them as `initialSettings` to `connect`
 * without calling `source.set*` beforehand. Once `connect` has started, setters invoke `source.set*`
 * first and commit local state only after the source succeeds.
 *
 * Skill discovery: every SDK harness must implement `discoverSkills` (for Phase 1 pre-first-turn
 * discovery and Fluidcast `/worker/skills`) and declare `skillRefresh`:
 * - `'push'`: the harness emits `SkillsUpdated` events on `connect` when skills change mid-session.
 * - `'pull'`: `makeLiveSdkSession` re-invokes `discoverSkills` after completed turns (and emits
 *   `SettingsChanged` only when the skill list changes).
 *
 * Sub-agent spawns: spawns are durable entities with a cyclic lifecycle
 * (`running <-> completed|failed|stopped`, adding a stretch on revival, see `job-stretches.ts`). Drivers must
 * preserve native-ID-to-spawn bindings across settlement and session hydration (attach and rewind)
 * so follow-up turns revive and settle the original spawn instead of creating duplicates.
 */
export interface LiveSdkSessionSource {
  readonly initialSessionId: string | null;
  readonly initialHistory: readonly LiveSdkEntry[];
  readonly initialSpawns: readonly SpawnRecord[];
  readonly initialSwarm?: Swarm | null | undefined;
  /** Phase 1 harness capability handshake (models, modes, plan, default settings, context; never emits SessionStarted). */
  readonly handshake: Effect.Effect<SdkHandshakeResult, ToolFault>;
  /** How this harness surfaces mid-session skill changes. */
  readonly skillRefresh: SkillRefreshMode;
  /** Required Phase 1 workspace-scoped skill discovery (must work before the first turn). */
  readonly discoverSkills: Effect.Effect<readonly Skill[], SkillsUnavailable>;
  /**
   * Connects the live event/command stream with staged settings.
   *
   * On Fresh sessions (`initialSessionId === null`), `connect` starts on the first prompt, after
   * `handshake` has validated soft (`'config'` / `'chosen'`) options and dropped unavailable ids.
   * On Resume sessions (`initialSessionId !== null`), `connect` starts immediately in parallel
   * with `handshake`, so drivers must treat `'config'` and `'chosen'` options in `initialSettings`
   * as unvalidated at `connect` and safely ignore unknown or unavailable soft ids.
   */
  readonly connect: (
    input: Stream.Stream<LiveSdkSourceCommand>,
    initialSettings: SessionSettings,
  ) => Stream.Stream<LiveSdkSourceEvent, ToolFault>;
  /**
   * Completes once `connect` has adopted its native session and will no longer overwrite session state. The live
   * session holds rewinds until then: one that lands earlier would be undone by the rest of `connect`.
   */
  readonly ready: Effect.Effect<void>;
  readonly interrupt: Effect.Effect<void, ToolFault>;
  readonly respondToPrompt: (
    requestId: string,
    response: DriverInteractionResponse,
  ) => Effect.Effect<void, ToolFault>;
  /**
   * Sends a waiting plan back with feedback. The prompt keeps `feedback.id` in the driver, because the live session
   * records it in history under that ID.
   */
  readonly revisePlan: (
    requestId: string,
    feedback: LiveSdkPromptCommand,
  ) => Effect.Effect<PlanRevisionOutcome, ToolFault>;
  readonly cancelActivePrompt: (requestId: string) => Effect.Effect<void, ToolFault>;
  readonly setModel: (modelId: string) => Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault>;
  readonly setEffort: (
    effort: string | null,
  ) => Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault>;
  readonly setOption: (
    key: ComposerOptionKey,
    id: ComposerOptionId,
  ) => Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault>;
  readonly setPlan: (on: boolean) => Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault>;
  readonly messageSubagent: (spawnId: string, text: string) => Effect.Effect<void, ToolFault>;
  readonly stopSpawn: (spawnId: string) => Effect.Effect<void, ToolFault>;
  readonly stopSwarm: Effect.Effect<void, ToolFault>;
  readonly readWorkflowAgentTranscript: (
    spawnId: string,
    agentId: string,
  ) => Effect.Effect<readonly LiveSdkEntry[], ToolFault>;
  readonly previewRewind?: (
    targetPromptId: string,
  ) => Effect.Effect<RewindSourcePreview, RewindRefusedError>;
  readonly rewind?: (
    input: RewindSessionInput,
  ) => Effect.Effect<RewindSourceResult, RewindRefusedError | ToolFault>;
}

export interface SdkSessionContext {
  readonly resume: LaunchablePlan;
  readonly environment: NodeJS.ProcessEnv;
  /** Optional runtime-owned path for persisting a pending in-place rewind point across restarts. */
  readonly rewindStatePath?: string | undefined;
  /**
   * Startup settings merged by `launchSettings` (`explicit > chosen > config`). Drivers must treat
   * soft options (`optionSources[key] !== 'explicit'`) as unvalidated at `openSession`/`connect`
   * (especially on Resume, where `connect` starts in parallel with `handshake`) and enforce
   * strictness only when `optionSources[key] === 'explicit'`.
   */
  readonly initialSettings?:
    | {
        readonly model?: string | undefined;
        readonly effort?: string | undefined;
        readonly options?: Readonly<Record<string, string>> | undefined;
        readonly optionSources?: Readonly<Record<string, OptionSource>> | undefined;
      }
    | undefined;
  /**
   * Last-used GUI settings recorded by Isagi for this harness (present for fresh sessions only).
   * Drivers compare these by timestamp against their own native config/session state before
   * falling back to harness defaults.
   */
  readonly lastUsedSettings?: LastUsedSettings | undefined;
  readonly onQuotaObserved: (event: {
    readonly harness: AgentHarness;
    readonly rejected: boolean;
    readonly resetsAt: number | null;
  }) => Effect.Effect<void>;
}

export interface ResumableSessionSummary {
  readonly id: string;
  readonly title: string;
  readonly preview?: string;
  readonly gitBranch?: string;
  readonly updatedAt: string;
  readonly messageCount?: number;
  /** True when the harness detected this session is currently active in an external process. */
  readonly activeExternally: boolean;
}

export interface ListResumableSessionsContext {
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  /** When provided, the driver may restrict external probing to this single native ID. */
  readonly targetId?: string | undefined;
}

export type ResumableSessionsUnavailableReason =
  | 'unsupported'
  | 'probe_failed'
  | 'store_unreadable';

export class ResumableSessionsUnavailableError extends Data.TaggedError(
  'ResumableSessionsUnavailable',
)<{
  readonly reason: ResumableSessionsUnavailableReason;
  readonly diagnostic: string;
}> {}

export type ResumableSessionsUnavailable = ResumableSessionsUnavailableError;

export interface SdkDriver {
  readonly protocolLabel: string;
  readonly openSession: (
    session: ObservedSession,
    context: SdkSessionContext,
  ) => Effect.Effect<LiveSdkSessionSource, HarnessAdapterError | WorkerSetupError, Scope.Scope>;
  readonly observe: Observe;
  /** Lists native sessions started in `cwd`, marking any that are active in an external process. */
  readonly listResumableSessions?: (
    context: ListResumableSessionsContext,
  ) => Effect.Effect<readonly ResumableSessionSummary[], ResumableSessionsUnavailableError>;
}
