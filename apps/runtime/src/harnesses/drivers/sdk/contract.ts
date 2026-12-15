import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import type {
  Modifier,
  Skill,
  SkillsUnavailable,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import type { Effect, Scope, Stream } from 'effect';

import type {
  AgentHarness,
  ApprovalModeCapabilityWire,
  ApprovalModeId,
  ApprovalOptionWire,
  ApprovedPlanWire,
  AttachmentRefWire,
  ChecklistStepStateWire,
  ChecklistStepWire,
  DynamicWorkflowStateWire,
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
  PromptDeliveryModeWire,
  QuestionItemWire,
  QuestionOptionWire,
  SessionContextUsageWire,
  SessionSettingsWire,
  SpawnKindWire,
  SpawnRecordWire,
  SpawnStatusWire,
  ToolCategoryWire,
  ToolResultDetailWire,
  WorkflowAgentRecordWire,
  WorkflowPhaseRecordWire,
  WorkflowViewTabWire,
} from '@isagi/shared/contracts';

import type { LaunchablePlan, Observe, ObservedSession } from '../../contract.js';
import type { HarnessAdapterError } from '../../types.js';
import type { WorkerSetupError } from './shared.js';

// Single source of truth: alias wire-identical DTOs directly from `@isagi/shared/contracts`
// so runtime driver contracts cannot drift from the GUI SSE/HTTP schemas.
export type ModelCapability = ModelCapabilityWire;
export type ApprovalModeCapability = ApprovalModeCapabilityWire;
export type PlanCapability = PlanCapabilityWire;
export type SessionSettings = SessionSettingsWire;
export type SessionContextUsage = SessionContextUsageWire;
export type AttachmentRef = AttachmentRefWire;
export type PromptDeliveryMode = PromptDeliveryModeWire;
export type ToolCategory = ToolCategoryWire;
export type ToolResultDetail = ToolResultDetailWire;
export type LiveSdkTurnOutcome = LiveSdkTurnOutcomeWire;
export type ChecklistStepState = ChecklistStepStateWire;
export type ChecklistStep = ChecklistStepWire;
export type SpawnKind = SpawnKindWire;
export type SpawnStatus = SpawnStatusWire;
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
export type HarnessCapabilities = HarnessCapabilitiesWire;
export type LiveSdkEntry = LiveSdkEntryWire;
export type SpawnRecord = SpawnRecordWire;
export type LiveSdkSnapshot = LiveSdkSnapshotWire;
export type LiveSdkEvent = LiveSdkEventWire;
export type LiveSdkObservation = LiveSdkObservationWire;

// Compile-time invariants ensuring Fluidcast 0.3.0 `Skill`/`Modifier` stay assignable to wire schemas.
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
  readonly interrupt: Effect.Effect<void, ToolFault>;
  readonly respondToPrompt: (
    requestId: string,
    response: InteractionResponse,
  ) => Effect.Effect<void, ToolFault>;
  readonly setModel: (modelId: string) => Effect.Effect<void, ToolFault>;
  readonly setEffort: (effort: string | null) => Effect.Effect<void, ToolFault>;
  readonly setApprovalMode: (modeId: ApprovalModeId) => Effect.Effect<void, ToolFault>;
  readonly setPlan: (on: boolean) => Effect.Effect<void, ToolFault>;
  readonly messageSubagent: (spawnId: string, text: string) => Effect.Effect<void, ToolFault>;
  readonly stopSpawn: (spawnId: string) => Effect.Effect<void, ToolFault>;
  readonly readWorkflowAgentTranscript: (
    spawnId: string,
    agentId: string,
  ) => Effect.Effect<readonly LiveSdkEntry[], ToolFault>;
  readonly capabilities: Effect.Effect<HarnessCapabilities>;
  readonly skills: Effect.Effect<readonly Skill[], SkillsUnavailable>;
  readonly snapshot: Effect.Effect<LiveSdkSnapshot, ToolFault>;
  /** Resolves only on genuine in-session fault (never on normal scope close). */
  readonly fault: Effect.Effect<ToolFault>;
}

export interface LiveSdkSourceCommand {
  readonly id: string;
  readonly prompt: string;
  readonly modifiers: readonly Modifier[];
  readonly attachments: readonly ResolvedAttachment[];
  readonly delivery: PromptDeliveryMode;
}

export interface LiveSdkSettingsUpdate {
  readonly settings: SessionSettings;
  readonly capabilities?: HarnessCapabilities | undefined;
}

/**
 * Per-harness SDK session source returned by `SdkDriver.openSession` inside one Effect `Scope`.
 *
 * Pre-connect settings: `makeLiveSdkSession` stages `setModel` / `setEffort` / `setApprovalMode` /
 * `setPlan` calls made before Phase 2 `connect` and passes them as `initialSettings` to `connect`
 * without calling `source.set*` beforehand. Once `connect` has started, setters invoke `source.set*`
 * first and commit local state only after the source succeeds.
 */
export interface LiveSdkSessionSource {
  readonly initialSessionId: string | null;
  readonly initialHistory: readonly LiveSdkEntry[];
  readonly initialSpawns: readonly SpawnRecord[];
  /** Phase 1 zero-session capability handshake (creates NO native session, emits NO SessionStarted). */
  readonly handshake: Effect.Effect<
    {
      readonly capabilities: HarnessCapabilities;
      readonly settings: SessionSettings;
      readonly context: SessionContextUsage | null;
    },
    ToolFault
  >;
  readonly connect: (
    input: Stream.Stream<LiveSdkSourceCommand>,
    initialSettings: SessionSettings,
  ) => Stream.Stream<LiveSdkEvent, ToolFault>;
  readonly interrupt: Effect.Effect<void, ToolFault>;
  readonly respondToPrompt: (
    requestId: string,
    response: InteractionResponse,
  ) => Effect.Effect<void, ToolFault>;
  readonly cancelActivePrompt: (requestId: string) => Effect.Effect<void, ToolFault>;
  readonly setModel: (modelId: string) => Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault>;
  readonly setEffort: (
    effort: string | null,
  ) => Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault>;
  readonly setApprovalMode: (
    modeId: ApprovalModeId,
  ) => Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault>;
  readonly setPlan: (on: boolean) => Effect.Effect<LiveSdkSettingsUpdate | void, ToolFault>;
  readonly messageSubagent: (spawnId: string, text: string) => Effect.Effect<void, ToolFault>;
  readonly stopSpawn: (spawnId: string) => Effect.Effect<void, ToolFault>;
  readonly readWorkflowAgentTranscript: (
    spawnId: string,
    agentId: string,
  ) => Effect.Effect<readonly LiveSdkEntry[], ToolFault>;
  readonly skills: Effect.Effect<readonly Skill[], SkillsUnavailable>;
}

export interface SdkSessionContext {
  readonly resume: LaunchablePlan;
  readonly environment: NodeJS.ProcessEnv;
  readonly initialSettings?:
    | {
        readonly model?: string | undefined;
        readonly effort?: string | undefined;
        readonly approvalMode?: ApprovalModeId | null | undefined;
      }
    | undefined;
  readonly cachedCapabilities: HarnessCapabilities | null;
  readonly onCapabilitiesRefreshed: (capabilities: HarnessCapabilities) => Effect.Effect<void>;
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

export interface ResumableSessionsUnavailable {
  readonly _tag: 'ResumableSessionsUnavailable';
  readonly reason: ResumableSessionsUnavailableReason;
  readonly diagnostic: string;
}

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
  ) => Effect.Effect<readonly ResumableSessionSummary[], ResumableSessionsUnavailable>;
}
