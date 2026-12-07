/**
 * The harness contract (ADR 0007): what each available harness provides, and the shared vocabulary its drivers
 * observe into. Shared code (`observation/`) depends on these types and on `roster.ts` only, never on a harness
 * folder.
 */
import type { Effect, Scope, Stream } from 'effect';

import type { AgentHarness, WorkflowOperationUsage } from '@isagi/shared/contracts';

import type { LaunchPtyProcessInput } from '../pty-processes/index.js';
import type { ApprovedHostEnvironment, HarnessDocsTargetResolution } from './docs-targets.js';
import type { Incarnation } from './incarnation.js';
import type { HarnessInput } from './input.js';
import type { SessionFolder } from './ledger.js';
import type { NativeRef } from './native-ref.js';
import type { ParsedReport } from './observation/program-status.js';
import { type SdkWorkerSource, WorkerSetupError } from './sdk/index.js';
import type { ConversationMessage, HarnessAdapterError, HarnessLaunchOptions } from './types.js';

export type { Incarnation } from './incarnation.js';
export type { NativeRef } from './native-ref.js';
export { type SdkWorkerSource, WorkerSetupError };

/** The session facts every driver and tracker needs. */
export interface ObservedSession {
  readonly id: number;
  readonly harness: AgentHarness;
  readonly cwd: string;
}

// ---- Resume plans and turn references -------------------------------------------------------------------------

export type ResumePlan =
  | { readonly _tag: 'Resume'; readonly native: NativeRef }
  | { readonly _tag: 'Fresh' }
  | {
      readonly _tag: 'Unknown';
      readonly code: 'harness_metadata_missing' | 'harness_metadata_invalid';
    };
export type LaunchablePlan = Exclude<ResumePlan, { readonly _tag: 'Unknown' }>;

/** Opaque reply handle. Workflows only pass it along; observation resolves it at read time. */
export interface TurnRef {
  readonly agentSessionId: number;
  readonly seq: number;
}

// ---- Observation vocabulary -----------------------------------------------------------------------------------

export type BlockedKind = 'permission' | 'question' | 'auth';

/**
 * Per-incarnation live-state vocabulary, folded by the shared reducer. Identity is not an observation: each
 * harness's identity tracker owns it at session level.
 */
export type Observation =
  | { readonly _tag: 'Activity'; readonly at: string; readonly state: 'idle' | 'done' | 'error' }
  | {
      readonly _tag: 'Activity';
      readonly at: string;
      readonly state: 'working';
      readonly turnStart: 'eligible' | 'ineligible';
    }
  | {
      readonly _tag: 'Blocked';
      readonly at: string;
      readonly kind: BlockedKind;
    }
  | { readonly _tag: 'Ready'; readonly at: string }
  | { readonly _tag: 'Gap'; readonly at: string; readonly lost: number }
  | { readonly _tag: 'Interrupted'; readonly at: string };

export type ObservationDegradedCode =
  | 'records_unreadable'
  | 'native_source_unreadable'
  | 'unrecognised_record'
  | 'capture_gap'
  | 'program_status_unreported';

export interface Degraded {
  readonly code: ObservationDegradedCode;
  readonly source: string;
  readonly detail?: string;
}

export interface ObservationResult {
  readonly observations: readonly Observation[];
  readonly degraded: readonly Degraded[];
  readonly recheckAt?: string;
}

// ---- Runtime-written lines ------------------------------------------------------------------------------------

/** A `program-status.jsonl` line, decoded: a report payload or a gap. */
export type ProgramStatusRuntimeLine =
  | { readonly _tag: 'Report'; readonly payload: string }
  | { readonly _tag: 'Gap'; readonly lost: number };

/** An `sdk-events.jsonl` line, decoded: a raw `WorkerEvent` or a gap. */
export type SdkRuntimeLine =
  | { readonly _tag: 'Event'; readonly event: unknown }
  | { readonly _tag: 'Gap'; readonly lost: number };

export interface RecordedReport {
  readonly receivedAt: string;
  readonly line: ProgramStatusRuntimeLine;
}
export interface RecordedSdkLine {
  readonly receivedAt: string;
  readonly line: SdkRuntimeLine;
}
export type GroupedReport = { readonly incarnation: Incarnation } & RecordedReport;
export type GroupedSdkLine = { readonly incarnation: Incarnation } & RecordedSdkLine;
export type GroupedLine = GroupedReport | GroupedSdkLine;

/** The live capture's state, for a live PTY only; otherwise `{ pendingLoss: 0, capturedAt: null }`. */
export interface ProgramStatusCaptureView {
  readonly pendingLoss: number;
  readonly capturedAt: string | null;
}

export const noCapture: ProgramStatusCaptureView = { pendingLoss: 0, capturedAt: null };

export interface IncarnationSources {
  readonly programStatus: readonly RecordedReport[];
  readonly sdk: readonly RecordedSdkLine[];
  readonly live: boolean;
  readonly capture: ProgramStatusCaptureView;
  readonly folder: SessionFolder;
}

export interface SourcePoll {
  readonly changed: boolean;
  readonly unreadable: readonly string[];
  /** Pure over what the poll read plus `sources`. */
  readonly observe: (sources: IncarnationSources) => ObservationResult;
}

export interface IncarnationObserver {
  readonly poll: Effect.Effect<SourcePoll>;
  /** Fires when a native source this observer watches may have changed. Ends on a watch error. */
  readonly wake?: Stream.Stream<void>;
}

export type Observe = (
  session: ObservedSession,
  incarnation: Incarnation,
  folder: SessionFolder,
) => IncarnationObserver;

/** The one readiness answer for a terminal incarnation. `readyAt` is latched once non-null. */
export interface Readiness {
  readonly readyAt: string | null;
  readonly recheckAt?: string;
}

/** What admission needs from a terminal: is it ready, and what is it doing now. */
export interface LiveState {
  readonly ready: boolean;
  readonly activity: 'idle' | 'working' | 'blocked' | 'unknown';
}

// ---- Identity -------------------------------------------------------------------------------------------------

export interface IdentityInput {
  /** The v1 marker's native ID, if any. */
  readonly legacySeed: string | null;
  /** Every incarnation's `sdk-events.jsonl` lines, gaps included, or `'unreadable'`. */
  readonly sdk: readonly GroupedSdkLine[] | 'unreadable';
}

export interface IdentityRead {
  readonly latest: { readonly native: NativeRef; readonly at: string } | null;
  /** No later reset, no unresolved newer conversation, every identity source readable and lossless. */
  readonly current: boolean;
  /** A reset (`/clear`, `/new`) was observed after the latest identity, or with no identity at all. */
  readonly resetSinceLatest: boolean;
  readonly unreadable: readonly string[];
  /** An identity-bearing source lost records (for voice, an SDK gap in the incarnation carrying the counted ID). */
  readonly lost: boolean;
  /** The conversation in effect at a runtime time, for reply reads; null when none was known yet. */
  readonly conversationAt: (at: string) => NativeRef | null;
  /** When the current native conversation began (latest identity or reset); null when neither was observed. */
  readonly conversationSince: string | null;
}

export interface IdentityTracker {
  /** Tails the harness's identity-bearing native sources. Cheap when nothing changed. */
  readonly poll: Effect.Effect<{
    readonly changed: boolean;
    readonly unreadable: readonly string[];
  }>;
  /** Pure over what `poll` has read so far plus the input. */
  readonly read: (input: IdentityInput) => IdentityRead;
}

export interface HarnessDescription {
  readonly displayName: string;
  readonly nativeSessionId: string | null;
}

// ---- Conversation ---------------------------------------------------------------------------------------------

/** What observation resolves a `TurnRef` into for a reply read. */
export interface ConversationTurn {
  readonly incarnation: Incarnation;
  readonly startedAt: string;
  readonly endedAt: string;
  /** The previous session turn's end (or its start when it never ended), folded with the incarnation's `readyAt`. */
  readonly notBefore: string | null;
  /** The next session turn's start. */
  readonly notAfter: string | null;
  /** `identity.conversationAt(endedAt)`. */
  readonly conversation: NativeRef | null;
}

export type ConversationUnavailableReason =
  | 'harness_unavailable'
  | 'observation_unavailable'
  | 'turn_not_ended'
  | 'reply_not_found'
  | 'native_source_unreadable';

export interface ConversationUnavailable {
  readonly _tag: 'ConversationUnavailable';
  readonly reason: ConversationUnavailableReason;
}

export const conversationUnavailable = (
  reason: ConversationUnavailableReason,
): ConversationUnavailable => ({
  _tag: 'ConversationUnavailable',
  reason,
});

// ---- Drivers --------------------------------------------------------------------------------------------------

export interface TerminalLaunchContext extends HarnessLaunchOptions {
  readonly resume: LaunchablePlan;
  readonly folder: SessionFolder;
  readonly dataRoot: string;
  readonly envForProcess: (input: {
    readonly ptyProcessId: number;
  }) => Effect.Effect<NodeJS.ProcessEnv>;
}

export interface TerminalDriver {
  readonly launch: (
    session: ObservedSession,
    context: TerminalLaunchContext,
  ) => Effect.Effect<LaunchPtyProcessInput, HarnessAdapterError>;
  readonly observe: Observe;
  /** Pure. The one readiness rule: observe's `Ready`, its turn-start classification and admission all call it. */
  readonly readiness: (
    lines: readonly RecordedReport[],
    capture: ProgramStatusCaptureView,
  ) => Readiness;
  /**
   * Pure. Reports that are not the main agent's status; `observe` drops them. Admission reads the observations, so it
   * never sees them either.
   */
  readonly ignoreReport?: (report: ParsedReport) => boolean;
}

/** What the Claude Code SDK driver gives its worker source. */
export interface ClaudeWorkerOptions {
  /** Where a new worker runs. A resumed worker runs in its session's recorded directory. */
  readonly cwd: string;
  /**
   * The installed `claude` executable, as an absolute path (the SDK checks it exists). Required: the
   * worker never runs the SDK's bundled Claude Code.
   */
  readonly executable: string;
  /** Stored Claude session ID to resume; omit for a new session. */
  readonly sessionId?: string | undefined;
  /** Default `'auto'`. */
  readonly permissionMode?: 'auto' | undefined;
  /** The worker process environment. Default `process.env`. The SDK replaces, never merges. */
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
}

/** What the Codex SDK driver gives its worker source. */
export interface CodexWorkerOptions {
  /** Where a new worker runs. A resumed worker runs in its thread's recorded directory. */
  readonly cwd: string;
  /** Stored Codex thread ID to resume; omit for a new thread. */
  readonly sessionId?: string | undefined;
  /** The app-server process environment. Default `process.env`. It replaces, never merges. */
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  /** The `codex` executable, resolved on the environment's `PATH` when not absolute. Default `codex`. */
  readonly executable?: string | undefined;
}

/** What the Antigravity SDK driver gives its worker source. */
export interface AntigravityWorkerOptions {
  /** The canonical working directory. */
  readonly cwd: string;
  /** The resolved `agy` binary, run as `agy acp`. */
  readonly executable: string;
  /** Stored Antigravity conversation ID to resume; omit for a new session. */
  readonly sessionId?: string | undefined;
  /** agy's complete environment. */
  readonly environment: NodeJS.ProcessEnv;
}

/** Optional test-seam overrides for each harness's SDK worker source factory. */
export interface SdkWorkerFactories {
  /** Test seam: the Claude driver uses its own worker source unless this is given. */
  readonly claude?:
    | ((
        options: ClaudeWorkerOptions,
      ) => Effect.Effect<SdkWorkerSource, WorkerSetupError, Scope.Scope>)
    | undefined;
  /** Test seam: the Codex driver uses its own worker source unless this is given. */
  readonly codex?:
    | ((
        options: CodexWorkerOptions,
      ) => Effect.Effect<SdkWorkerSource, WorkerSetupError, Scope.Scope>)
    | undefined;
  /** Test seam: the Antigravity driver uses its own worker source unless this is given. */
  readonly antigravity?:
    | ((
        options: AntigravityWorkerOptions,
      ) => Effect.Effect<SdkWorkerSource, WorkerSetupError, Scope.Scope>)
    | undefined;
}

export interface SdkWorkerContext {
  readonly resume: LaunchablePlan;
  /** The process-token environment only; no `ISAGI_*` hook variables. */
  readonly environment: NodeJS.ProcessEnv;
  /** Optional test-seam overrides; production omits this so each driver uses its own worker. */
  readonly workers?: SdkWorkerFactories | undefined;
}

export interface SdkDriver {
  readonly worker: (
    session: ObservedSession,
    context: SdkWorkerContext,
  ) => Effect.Effect<SdkWorkerSource, HarnessAdapterError | WorkerSetupError, Scope.Scope>;
  readonly observe: Observe;
}

export interface HeadlessLaunchContext extends HarnessLaunchOptions {
  readonly cwd: string;
  readonly prompt: string;
}

export interface HeadlessParse {
  readonly reply: string;
  readonly sessionId: string | null;
  readonly usage: WorkflowOperationUsage | null;
  readonly error: string | null;
}

// ---- The harness ----------------------------------------------------------------------------------------------

export interface Harness {
  /** Narrowed by `roster.ts`. */
  readonly id: AgentHarness;
  readonly displayName: string;
  readonly detect: { readonly command: string; readonly args: readonly string[] };
  readonly docsTarget: {
    readonly resolveTarget: (environment: ApprovedHostEnvironment) => HarnessDocsTargetResolution;
    readonly resolveLegacyTargets: (
      environment: ApprovedHostEnvironment,
    ) => readonly HarnessDocsTargetResolution[];
  };
  readonly input: HarnessInput;
  /** The single authority for identity and its currency; the view and the resume plan both use it. */
  readonly identity: (session: ObservedSession, folder: SessionFolder) => IdentityTracker;
  readonly describe: (native: NativeRef | null) => HarnessDescription;
  readonly readConversation: (
    session: ObservedSession,
    folder: SessionFolder,
    turn: ConversationTurn | { readonly latest: NativeRef | null },
  ) => Effect.Effect<readonly ConversationMessage[], ConversationUnavailable>;
  readonly headless: {
    readonly launch: (
      context: HeadlessLaunchContext,
    ) => Effect.Effect<LaunchPtyProcessInput, HarnessAdapterError>;
    readonly parse: (raw: string) => HeadlessParse;
  };
  readonly drivers: { readonly terminal: TerminalDriver; readonly sdk?: SdkDriver };
  /** Generated hook and extension files, written at startup. */
  readonly runtimeArtifacts: (dataRoot: string) => readonly {
    readonly path: string;
    readonly content: string;
  }[];
}
